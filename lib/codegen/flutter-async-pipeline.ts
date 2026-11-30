import fs from "fs/promises";
import path from "path";
import { NonRetriableError } from "inngest";

import { resolveSpecForCodegen } from "@/lib/app-spec/resolve-spec";
import { fingerprintAppSpec } from "@/lib/app-spec/spec-fingerprint";
import type { AppSpec } from "@/lib/app-spec/types";
import { validateAppSpec } from "@/lib/app-spec/validate";
import {
  checkProjectCodegenEntitlement,
  recordCodegenRunBillingIdempotent,
  type CodegenEntitlement,
} from "@/lib/billing/project-codegen-entitlement";
import {
  packageFlutterArtifactsAndMeta,
  type FlutterPostPackageResult,
} from "@/lib/codegen/flutter-post-package";
import {
  mergeCodegenRunMetadata,
  mergeCodegenRunNestedMetadata,
} from "@/lib/codegen/merge-run-metadata";
import {
  CodegenRunCancelledError,
  CodegenRunTerminalError,
  completeCodegenRunWithLock,
  getCodegenRun,
  markCodegenRunFailed,
  markCodegenRunRunning,
  type CodegenRunRow,
} from "@/lib/codegen/runs";
import {
  FEATURE_FORGE_MAX_FEATURES,
  FEATURE_FORGE_MAX_REPAIR_ROUNDS,
  ForgeSecurityPathError,
  applyFeatureBundleToDir,
  buildForgeCacheKey,
  createForgeCandidateSignedUrl,
  defaultFlutterForgeAnalyzer,
  deleteForgeCandidateZip,
  generateCustomFeature,
  isFeatureForgeEnabled,
  loadForgeBundleStage,
  loadForgePlanStage,
  loadForgeSpecSnapshot,
  loadForgeStageManifest,
  planCustomFeatures,
  readForgeCache,
  removeFeatureFromDir,
  repairCustomFeature,
  saveForgeBundleStage,
  saveForgeCandidateZip,
  saveForgePlanStage,
  saveForgeSpecSnapshot,
  saveForgeStageManifest,
  sha256Hex,
  syncCustomEntitiesDdl,
  validateForgedFeatureBundle,
  writeCustomFeaturesRegistry,
  writeFeatureForgeReport,
  writeForgeCache,
  type FeatureForgeItemOutcome,
  type FeatureForgePlan,
  type FeatureForgePlannedItem,
  type FeatureForgeReport,
  type FeatureForgeSkipReason,
  type ForgeAnalyzer,
  type ForgeCacheStorageAdapter,
  type ForgeCompileBackend,
  type ForgeLlmCaller,
  type ForgeStageManifestDoc,
  type ForgeStageStorageAdapter,
  type ForgedFeatureBundle,
} from "@/lib/feature-forge";
import { shouldExposePrivateGhaUrls } from "@/lib/github/desktop-gha-config";
import {
  createDefaultForgeGhaClient,
  extractFailingFeatureIdsFromMachineAnalyze,
  getForgeRemoteGhaConfig,
  getForgeRemoteRepairMaxRounds,
  isForgeRemoteGhaEnabled,
  type ForgeGhaClient,
} from "@/lib/github/forge-verify-gha";
import { getSupabaseAdmin } from "@/lib/supabase";

/** 对齐 GHA timeout-minutes: 12（36 × 20s = 12 分钟） */
export const FORGE_GHA_POLL_MAX_ROUNDS = 36;
export const FORGE_GHA_POLL_INTERVAL = "20s";

export type InngestStepLike = {
  run: <T>(id: string, fn: () => Promise<T>) => Promise<T>;
  sleep: (id: string, duration: string) => Promise<void>;
};

export type FlutterAsyncPipelineDeps = {
  /** 是否开启 feature-forge（默认读 CODEGEN_FEATURE_FORGE_ENABLED === "1"） */
  forgeEnabled?: () => boolean;
  /** 解析可用编译后端（local / remote-gha / none） */
  resolveBackend?: () => ForgeCompileBackend;
  /** 最大远程修错轮次（硬上限 1） */
  maxRemoteRepairRounds?: number;
  /** 最大轮询拍数（默认 36） */
  pollMaxRounds?: number;
  /** 是否要求 GHA 一并跑 flutter build web --release */
  buildWebOnRemote?: boolean;
  /** 可注入本地分析器（默认 defaultFlutterForgeAnalyzer） */
  localAnalyzer?: ForgeAnalyzer;
  /** 可注入 LLM 调用器（测试用） */
  llmCaller?: ForgeLlmCaller;
  /** 可注入缓存存储适配器（测试用） */
  cacheStorage?: ForgeCacheStorageAdapter;
  /** 可注入跨步存储适配器（测试用） */
  stageStorage?: ForgeStageStorageAdapter;
  /** 可注入 GHA 客户端（测试用） */
  ghaClient?: ForgeGhaClient;
  /** 可注入项目读取器（测试用） */
  fetchProject?: (projectId: string) => Promise<{
    id: string;
    title: string;
    idea: string | null;
    final_report: string | null;
    spec_override: unknown;
  } | null>;
  /** 可注入产物打包器（测试用） */
  packager?: typeof packageFlutterArtifactsAndMeta;
  /** 可注入终态通知/桌面构建钩子（测试用） */
  afterCompleteHook?: (ctx: {
    projectId: string;
    runId: string;
    projectTitle: string;
    appName: string;
    spec: AppSpec;
    userId?: string;
  }) => Promise<void>;
};

type LoadedProject = {
  id: string;
  title: string;
  idea: string | null;
  final_report: string | null;
  spec_override: unknown;
};

type FinalizedCompactPayload = {
  artifactPath: string;
  fileName: string;
  specSource: string;
  appName: string;
  projectTitle: string;
  metadata: Record<string, unknown>;
};

type RemoteRoundRecord = {
  round: number;
  workflowRunId?: number;
  htmlUrl?: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "timed_out";
  dispatchedAt?: string;
  completedAt?: string;
};

export function hasLocalFlutterCompiler(): boolean {
  if (process.env.CODEGEN_DISABLE_DOCKER === "1" && process.env.CODEGEN_DISABLE_LOCAL_DART === "1") {
    return false;
  }
  if (process.env.VERCEL === "1" || process.env.AWS_LAMBDA_FUNCTION_NAME) {
    return false;
  }
  return true;
}

export function resolveForgeCompileBackend(
  deps?: Pick<FlutterAsyncPipelineDeps, "resolveBackend">
): ForgeCompileBackend {
  if (deps?.resolveBackend) return deps.resolveBackend();
  if (isForgeRemoteGhaEnabled() && (process.env.VERCEL === "1" || !hasLocalFlutterCompiler())) {
    return "remote-gha";
  }
  if (hasLocalFlutterCompiler()) {
    return "local";
  }
  if (isForgeRemoteGhaEnabled()) {
    return "remote-gha";
  }
  return "none";
}

async function defaultFetchProject(projectId: string): Promise<LoadedProject | null> {
  const { data: row, error } = await getSupabaseAdmin()
    .from("projects")
    .select("id, title, idea, final_report, spec_override")
    .eq("id", projectId)
    .maybeSingle();

  if (error) {
    throw new Error(`查询项目失败：${error.message}`);
  }
  if (!row) return null;
  return {
    id: row.id as string,
    title: (row.title as string) ?? "未命名",
    idea: row.idea as string | null,
    final_report: row.final_report as string | null,
    spec_override: row.spec_override,
  };
}

async function resolveProjectAndSpec(
  projectId: string,
  deps?: FlutterAsyncPipelineDeps
): Promise<{
  project: LoadedProject;
  spec: AppSpec;
  specSource: string;
  specWarning?: string;
}> {
  const project = await (deps?.fetchProject ?? defaultFetchProject)(projectId);
  if (!project) {
    throw new NonRetriableError("项目不存在");
  }
  const built = await resolveSpecForCodegen(project);
  const validation = validateAppSpec(built.spec);
  if (!validation.ok) {
    throw new NonRetriableError(
      `App Spec 校验失败：${validation.errors.join("; ")}`
    );
  }
  return {
    project,
    spec: validation.spec,
    specSource: built.source,
    specWarning: built.warning,
  };
}

/**
 * 优先读取 Step 1 冻结落盘的 `spec.json` 快照，防跨步期间用户修改 spec_override 造成 Spec 漂移；
 * 仅在历史/局部调用未产生快照时回退重新解析，且强制核对 specFingerprint。
 */
async function loadFrozenOrResolvedSpec(
  runId: string,
  projectId: string,
  expectedFingerprint: string,
  deps?: FlutterAsyncPipelineDeps
): Promise<{
  projectTitle: string;
  spec: AppSpec;
  specSource: string;
  specWarning?: string;
}> {
  const snapshot = await loadForgeSpecSnapshot(
    runId,
    expectedFingerprint,
    deps?.stageStorage
  );
  if (snapshot) {
    return {
      projectTitle: snapshot.projectTitle,
      spec: snapshot.spec,
      specSource: snapshot.specSource,
      specWarning: snapshot.specWarning,
    };
  }
  const resolved = await resolveProjectAndSpec(projectId, deps);
  const actualFp = fingerprintAppSpec(resolved.spec);
  if (actualFp !== expectedFingerprint) {
    throw new NonRetriableError(
      `跨步 App Spec 指纹漂移（期望 ${expectedFingerprint}，实际 ${actualFp}）`
    );
  }
  return {
    projectTitle: resolved.project.title,
    spec: resolved.spec,
    specSource: resolved.specSource,
    specWarning: resolved.specWarning,
  };
}

/**
 * 全路径清理远端编译资源（成功、超时、取消、onFailure 均调用）：
 * 1. 尽力取消所有未结束的远程 GHA workflow run（不受 CODEGEN_FORGE_REMOTE_GHA_ENABLED=0 急停开关阻断，
 *    只要具备 GHA 凭据就允许取消在途运行，防运维关闸后继续白烧私有仓库分钟数）；
 * 2. 立即删除 Storage 中的全部轮次候选包 `<runId>/forge/candidate-r*.zip`（令 15 分钟签发短链即刻 404）。
 */
export async function cleanupForgeRemoteResources(
  runId: string,
  deps?: Pick<FlutterAsyncPipelineDeps, "ghaClient" | "stageStorage">
): Promise<void> {
  try {
    const run = await getCodegenRun(runId);
    const meta = (run?.metadata ?? {}) as Record<string, unknown>;
    const remoteMeta = meta.forgeRemoteGha as
      | { rounds?: Record<string, RemoteRoundRecord> }
      | undefined;
    const rounds = remoteMeta?.rounds ?? {};
    // 急停开关 CODEGEN_FORGE_REMOTE_GHA_ENABLED=0 只阻断新派发，绝不阻断取消已有远端 GHA 运行
    const gha =
      deps?.ghaClient ??
      (getForgeRemoteGhaConfig() !== null ? createDefaultForgeGhaClient() : null);

    if (gha) {
      for (const rec of Object.values(rounds)) {
        if (
          typeof rec?.workflowRunId === "number" &&
          rec.status !== "completed" &&
          rec.status !== "cancelled"
        ) {
          await gha.cancel(rec.workflowRunId).catch(() => {});
        }
      }
    }
  } catch (err) {
    console.warn(
      `[flutter-async-pipeline] cancel remote GHA skipped (${runId}):`,
      err instanceof Error ? err.message : err
    );
  }

  await deleteForgeCandidateZip(runId, deps?.stageStorage);
}

/**
 * 公共状态守卫：每步入口与 GHA 每拍轮询强制核验。
 * - failed 终态：直接抛 NonRetriableError，绝不覆写日志、绝不白烧 LLM；
 * - completed 终态：仅在终态收口阶段允许继续衔接幂等记账，前序阶段直接退出；
 * - cancelRequested：立即清理远端 GHA 与临时候选包，标 failed 并抛 NonRetriableError。
 */
export async function assertRunActiveOrAbort(
  runId: string,
  options?: { allowCompleted?: boolean },
  deps?: Pick<FlutterAsyncPipelineDeps, "ghaClient" | "stageStorage">
): Promise<CodegenRunRow> {
  const run = await getCodegenRun(runId);
  if (!run) {
    throw new NonRetriableError(`codegen run 不存在：${runId}`);
  }
  if (run.status === "failed") {
    throw new NonRetriableError(
      `codegen run 已处于 failed 终态：${run.log ?? runId}`
    );
  }
  if (run.status === "completed") {
    if (options?.allowCompleted) return run;
    throw new NonRetriableError("codegen run 已完成，跳过重复执行");
  }

  const meta = (run.metadata ?? {}) as Record<string, unknown>;
  if (meta.cancelRequested === true) {
    await cleanupForgeRemoteResources(runId, deps);
    await markCodegenRunFailed(runId, "用户已取消代码生成任务");
    throw new NonRetriableError("用户已取消代码生成任务");
  }

  return run;
}

function summarizeReportForMetadata(
  report: FeatureForgeReport,
  extra?: { cacheHit?: boolean; compileBackend?: ForgeCompileBackend }
): Record<string, unknown> {
  return {
    status: report.status,
    ...(report.skipReason ? { skipReason: report.skipReason } : {}),
    ...(extra?.cacheHit ? { cacheHit: true } : {}),
    ...(extra?.compileBackend ? { compileBackend: extra.compileBackend } : {}),
    forgedCount: report.forgedCount,
    droppedCount: report.droppedCount,
    addedTables: report.addedTables,
    items: report.items.map((item) => ({
      sourceFlowId: item.sourceFlowId,
      title: item.title,
      status: item.status,
      ...(item.featureId ? { featureId: item.featureId } : {}),
      ...(item.routePath ? { routePath: item.routePath } : {}),
      ...(item.repairRounds ? { repairRounds: item.repairRounds } : {}),
      reason: item.reason,
    })),
  };
}

function buildSkeletonReport(input: {
  specFingerprint: string;
  maxFeatures: number;
  status: FeatureForgeReport["status"];
  skipReason?: FeatureForgeSkipReason;
  plan?: FeatureForgePlan;
  droppedReason?: string;
  droppedItems?: Array<{
    item: FeatureForgePlannedItem;
    reason: string;
    securityErrors?: string[];
    analyzeErrors?: string[];
    repairRounds?: number;
  }>;
}): FeatureForgeReport {
  const items: FeatureForgeItemOutcome[] = [];
  if (input.plan) {
    for (const d of input.plan.flowDecisions) {
      if (d.disposition === "covered_by_template") {
        items.push({
          status: "covered_by_template",
          sourceFlowId: d.flowId,
          title: d.title,
          reason: d.reason,
        });
      } else if (d.disposition === "unsupported_external") {
        items.push({
          status: "unsupported_external",
          sourceFlowId: d.flowId,
          title: d.title,
          reason: d.reason,
        });
      }
    }
    for (const ov of input.plan.overflowItems) {
      items.push({
        status: "forged_dropped",
        sourceFlowId: ov.sourceFlowId,
        title: ov.title,
        reason: ov.reason,
      });
    }
  }
  for (const drop of input.droppedItems ?? []) {
    items.push({
      status: "forged_dropped",
      sourceFlowId: drop.item.sourceFlowId,
      title: drop.item.title,
      featureId: drop.item.featureId,
      routePath: drop.item.routePath,
      reason: drop.reason,
      securityErrors: drop.securityErrors,
      analyzeErrors: drop.analyzeErrors,
      repairRounds: drop.repairRounds,
    });
  }
  const droppedCount = items.filter((i) => i.status === "forged_dropped").length;
  return {
    status: input.status,
    ...(input.skipReason ? { skipReason: input.skipReason } : {}),
    specFingerprint: input.specFingerprint,
    maxFeatures: input.maxFeatures,
    maxRepairRounds: FEATURE_FORGE_MAX_REPAIR_ROUNDS,
    forgedCount: 0,
    droppedCount,
    addedTables: [],
    items,
  };
}

async function computeSkeletonGuardHashes(appDir: string): Promise<{
  pubspecSha256: string;
  pubspecLockSha256: string;
  analysisOptionsSha256: string;
}> {
  const [pubspecBuf, analysisBuf, lockBuf] = await Promise.all([
    fs.readFile(path.join(appDir, "pubspec.yaml")),
    fs.readFile(path.join(appDir, "analysis_options.yaml")),
    fs.readFile(path.join(appDir, "pubspec.lock")).catch(() => null),
  ]);
  return {
    pubspecSha256: sha256Hex(pubspecBuf),
    pubspecLockSha256: lockBuf ? sha256Hex(lockBuf) : "",
    analysisOptionsSha256: sha256Hex(analysisBuf),
  };
}

async function assertSkeletonGuardHashesUnchanged(
  appDir: string,
  expected: { pubspecSha256: string; pubspecLockSha256: string; analysisOptionsSha256: string }
): Promise<void> {
  const after = await computeSkeletonGuardHashes(appDir);
  if (after.pubspecSha256 !== expected.pubspecSha256) {
    throw new Error("安全违约：pubspec.yaml 在差异功能覆盖后发生变更");
  }
  if (after.pubspecLockSha256 !== expected.pubspecLockSha256) {
    throw new Error("安全违约：pubspec.lock 在差异功能覆盖后发生变更");
  }
  if (after.analysisOptionsSha256 !== expected.analysisOptionsSha256) {
    throw new Error("安全违约：analysis_options.yaml 在差异功能覆盖后发生变更");
  }
}

async function generateFreshFlutterSkeleton(spec: AppSpec): Promise<{
  outputDir: string;
  cleanupRoot: string;
  appName: string;
  displayName: string;
}> {
  const { generateFlutterProject } = await import(
    "@/lib/flutter-codegen/generate"
  );
  const out = await generateFlutterProject(spec, { keepOutput: true });
  return {
    outputDir: out.outputDir,
    cleanupRoot: path.dirname(out.outputDir),
    appName: out.appName,
    displayName: out.displayName,
  };
}

/**
 * 打包最小静态验证候选包（仅含 pubspec.yaml、可选 pubspec.lock、analysis_options.yaml、lib/、web/、assets/）：
 * 彻底剥离 android/ios/macos/windows/tool/*.sh/*.bat 等原生构建脚手架，
 * 与 .github/workflows/flutter-forge-verify.yml 的严格白名单 100% 对齐。
 */
export async function packForgeVerificationCandidateZip(
  appDir: string
): Promise<Buffer> {
  const AdmZip = (await import("adm-zip")).default;
  const zip = new AdmZip();

  for (const rootFile of ["pubspec.yaml", "analysis_options.yaml"]) {
    const full = path.join(appDir, rootFile);
    const data = await fs.readFile(full);
    zip.addFile(rootFile, data);
  }
  const lockPath = path.join(appDir, "pubspec.lock");
  const lockStat = await fs.lstat(lockPath).catch(() => null);
  if (lockStat) {
    if (lockStat.isSymbolicLink()) {
      throw new ForgeSecurityPathError("打包候选验证包时检测到符号链接：pubspec.lock");
    }
    if (lockStat.isFile()) {
      zip.addFile("pubspec.lock", await fs.readFile(lockPath));
    }
  }

  const addDirRecursive = async (relDir: string): Promise<void> => {
    const fullDir = path.join(appDir, relDir);
    let entries;
    try {
      entries = await fs.readdir(fullDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        throw new ForgeSecurityPathError(
          `打包候选验证包时检测到符号链接：${relDir}/${entry.name}`
        );
      }
      const rel = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        await addDirRecursive(rel);
      } else if (entry.isFile()) {
        const data = await fs.readFile(path.join(appDir, rel));
        zip.addFile(rel, data);
      }
    }
  };

  for (const topDir of ["lib", "web", "assets"]) {
    await addDirRecursive(topDir);
  }

  return zip.toBuffer();
}

async function defaultAfterCompleteHook(ctx: {
  projectId: string;
  runId: string;
  projectTitle: string;
  appName: string;
  spec: AppSpec;
  userId?: string;
}): Promise<void> {
  try {
    const { notifyChannel } = await import("@/lib/notifications-channel");
    const { notifyCodegenComplete } = await import("@/lib/notifications");
    await Promise.allSettled([
      notifyChannel({
        projectTitle: ctx.projectTitle,
        targets: ["flutter"],
        status: "completed",
      }),
      notifyCodegenComplete({
        email: "",
        projectTitle: ctx.projectTitle,
        targets: ["flutter"],
      }),
    ]);
  } catch (err) {
    console.warn("[flutter-async-pipeline] notify skipped:", err);
  }

  try {
    const { scheduleDesktopGhaAfterFlutter } = await import(
      "@/lib/codegen/desktop-gha-orchestrator"
    );
    await scheduleDesktopGhaAfterFlutter({
      projectId: ctx.projectId,
      runId: ctx.runId,
      appName: ctx.appName,
      spec: ctx.spec,
      userId: ctx.userId,
    });
  } catch (err) {
    console.warn("[flutter-async-pipeline] desktop GHA schedule skipped:", err);
  }
}

/**
 * Phase 3B Flutter 4 步可重试异步流水线主编排器：
 *   Step 1: forge-plan（声明 running · 查项目缓存 · 规划）
 *   Step 2: forge-gen-<featureId>（按功能拆子步受控生成 + 静态守卫，memoize 防重复计费）
 *   Step 3: assemble-and-stage（全新 /tmp 确定性骨架 · 二次安全复验 · 双哈希锁定 · 打包/暂存）
 *   Step 4: remote-compile（12m 对齐轮询 + 最多 1 轮远程修错 + 100% 确定性骨架保底）
 *        + Step 4a complete-run-atomic（updated_at 乐观锁合并 + 并发取消重查 + 重试容忍 completed）
 *        + Step 4b record-billing-once（严格不吞错记账 + 幂等 usageRecorded 标记）
 *        + Step 4c after-complete（幂等通知与可选桌面构建）
 */
export async function runFlutterAsyncPipeline(input: {
  projectId: string;
  runId: string;
  userId?: string;
  step: InngestStepLike;
  deps?: FlutterAsyncPipelineDeps;
}): Promise<{
  runId: string;
  projectId: string;
  fileName: string;
  artifact_path: string;
  spec_source: string;
  billed: boolean;
}> {
  const { projectId, runId, userId, step, deps } = input;
  const packager = deps?.packager ?? packageFlutterArtifactsAndMeta;
  const maxFeatures = FEATURE_FORGE_MAX_FEATURES;
  const maxRemoteRepairRounds = Math.max(
    0,
    Math.min(
      deps?.maxRemoteRepairRounds ?? getForgeRemoteRepairMaxRounds(),
      1
    )
  );
  const pollMaxRounds = deps?.pollMaxRounds ?? FORGE_GHA_POLL_MAX_ROUNDS;

  // =========================================================================
  // Step 1: forge-plan（声明 running、缓存检查与规划）
  // =========================================================================
  const planStep = await step.run("forge-plan", async () => {
    await assertRunActiveOrAbort(runId, undefined, deps);
    await markCodegenRunRunning(runId);
    await mergeCodegenRunNestedMetadata(runId, "forgePipeline", {
      stage: "planning",
      updatedAt: new Date().toISOString(),
    });

    const { project, spec, specSource, specWarning } = await resolveProjectAndSpec(
      projectId,
      deps
    );
    const specFingerprint = fingerprintAppSpec(spec);
    // Step 1 立即冻结 spec.json 快照，防止跨步期间项目 spec_override 被修改引起 Spec/骨架漂移
    await saveForgeSpecSnapshot(
      {
        runId,
        projectId,
        projectTitle: project.title,
        specFingerprint,
        specSource,
        ...(specWarning ? { specWarning } : {}),
        spec,
        createdAt: new Date().toISOString(),
      },
      deps?.stageStorage
    );
    const cacheKey = buildForgeCacheKey({
      target: "flutter",
      specFingerprint,
      maxFeatures,
    });

    const forgeEnabled = (deps?.forgeEnabled ?? isFeatureForgeEnabled)();
    const compileBackend = resolveForgeCompileBackend(deps);

    if (!forgeEnabled) {
      await saveForgePlanStage(
        {
          runId,
          projectId,
          mode: "skeleton_only",
          compileBackend,
          skipReason: "disabled",
          specFingerprint,
          specSource,
          maxFeatures,
          cacheKey,
          createdAt: new Date().toISOString(),
        },
        deps?.stageStorage
      );
      await mergeCodegenRunNestedMetadata(runId, "forgePipeline", {
        stage: "planned",
        mode: "skeleton_only",
        skipReason: "disabled",
        compileBackend,
        updatedAt: new Date().toISOString(),
      });
      return {
        mode: "skeleton_only" as const,
        compileBackend,
        skipReason: "disabled" as FeatureForgeSkipReason,
        specFingerprint,
        specSource,
        specWarning,
        cacheKey,
        featureIds: [] as string[],
      };
    }

    if (compileBackend === "none") {
      await saveForgePlanStage(
        {
          runId,
          projectId,
          mode: "skeleton_only",
          compileBackend,
          skipReason: "no_compiler",
          specFingerprint,
          specSource,
          maxFeatures,
          cacheKey,
          createdAt: new Date().toISOString(),
        },
        deps?.stageStorage
      );
      await mergeCodegenRunNestedMetadata(runId, "forgePipeline", {
        stage: "planned",
        mode: "skeleton_only",
        skipReason: "no_compiler",
        compileBackend,
        updatedAt: new Date().toISOString(),
      });
      return {
        mode: "skeleton_only" as const,
        compileBackend,
        skipReason: "no_compiler" as FeatureForgeSkipReason,
        specFingerprint,
        specSource,
        specWarning,
        cacheKey,
        featureIds: [] as string[],
      };
    }

    // 检查项目级硬隔离缓存（读时已强制执行当前版安全守卫复验）
    const cacheRead = await readForgeCache({
      projectId,
      specFingerprint,
      target: "flutter",
      maxFeatures,
      storage: deps?.cacheStorage,
    });
    if (cacheRead.hit) {
      await saveForgePlanStage(
        {
          runId,
          projectId,
          mode: "cache_hit",
          compileBackend,
          specFingerprint,
          specSource,
          maxFeatures,
          cacheKey: cacheRead.cacheKey,
          plan: cacheRead.entry.plan,
          createdAt: new Date().toISOString(),
        },
        deps?.stageStorage
      );
      await mergeCodegenRunNestedMetadata(runId, "forgePipeline", {
        stage: "planned",
        mode: "cache_hit",
        compileBackend,
        cacheKey: cacheRead.cacheKey,
        updatedAt: new Date().toISOString(),
      });
      return {
        mode: "cache_hit" as const,
        compileBackend,
        skipReason: undefined as FeatureForgeSkipReason | undefined,
        specFingerprint,
        specSource,
        specWarning,
        cacheKey: cacheRead.cacheKey,
        featureIds: [] as string[],
      };
    }

    // 规划差异化功能（最多 3 个）
    let plan: FeatureForgePlan;
    try {
      plan = await planCustomFeatures({
        spec,
        maxFeatures,
        llmCaller: deps?.llmCaller,
      });
    } catch {
      await saveForgePlanStage(
        {
          runId,
          projectId,
          mode: "skeleton_only",
          compileBackend,
          skipReason: "planner_failed",
          specFingerprint,
          specSource,
          maxFeatures,
          cacheKey,
          createdAt: new Date().toISOString(),
        },
        deps?.stageStorage
      );
      await mergeCodegenRunNestedMetadata(runId, "forgePipeline", {
        stage: "planned",
        mode: "skeleton_only",
        skipReason: "planner_failed",
        compileBackend,
        updatedAt: new Date().toISOString(),
      });
      return {
        mode: "skeleton_only" as const,
        compileBackend,
        skipReason: "planner_failed" as FeatureForgeSkipReason,
        specFingerprint,
        specSource,
        specWarning,
        cacheKey,
        featureIds: [] as string[],
      };
    }

    if (plan.items.length === 0) {
      await saveForgePlanStage(
        {
          runId,
          projectId,
          mode: "skeleton_only",
          compileBackend,
          skipReason: "no_uncovered_flows",
          specFingerprint,
          specSource,
          maxFeatures,
          cacheKey,
          plan,
          createdAt: new Date().toISOString(),
        },
        deps?.stageStorage
      );
      await mergeCodegenRunNestedMetadata(runId, "forgePipeline", {
        stage: "planned",
        mode: "skeleton_only",
        skipReason: "no_uncovered_flows",
        compileBackend,
        updatedAt: new Date().toISOString(),
      });
      return {
        mode: "skeleton_only" as const,
        compileBackend,
        skipReason: "no_uncovered_flows" as FeatureForgeSkipReason,
        specFingerprint,
        specSource,
        specWarning,
        cacheKey,
        featureIds: [] as string[],
      };
    }

    await saveForgePlanStage(
      {
        runId,
        projectId,
        mode: "forge",
        compileBackend,
        specFingerprint,
        specSource,
        maxFeatures,
        cacheKey,
        plan,
        createdAt: new Date().toISOString(),
      },
      deps?.stageStorage
    );
    await mergeCodegenRunNestedMetadata(runId, "forgePipeline", {
      stage: "planned",
      mode: "forge",
      compileBackend,
      featureCount: plan.items.length,
      updatedAt: new Date().toISOString(),
    });
    return {
      mode: "forge" as const,
      compileBackend,
      skipReason: undefined as FeatureForgeSkipReason | undefined,
      specFingerprint,
      specSource,
      specWarning,
      cacheKey,
      featureIds: plan.items.map((it) => it.featureId),
    };
  });

  // =========================================================================
  // Step 2: forge-generate（按 featureId 拆子步受控生成 + 静态安全复验）
  // =========================================================================
  if (planStep.mode === "forge" && planStep.featureIds.length > 0) {
    for (const featureId of planStep.featureIds) {
      await step.run(`forge-gen-${featureId}`, async () => {
        await assertRunActiveOrAbort(runId, undefined, deps);
        const planDoc = await loadForgePlanStage(runId, deps?.stageStorage);
        const item = planDoc?.plan?.items.find((x) => x.featureId === featureId);
        if (!planDoc || !item) {
          throw new NonRetriableError(`跨步载体 plan.json 缺少功能项：${featureId}`);
        }
        const { spec } = await loadFrozenOrResolvedSpec(
          runId,
          projectId,
          planDoc.specFingerprint,
          deps
        );

        let bundle = await generateCustomFeature({
          spec,
          item,
          llmCaller: deps?.llmCaller,
        });
        let check = validateForgedFeatureBundle(bundle, 0);
        let staticRepairRounds = 0;

        if (!check.ok) {
          staticRepairRounds = 1;
          const repaired = await repairCustomFeature({
            bundle,
            errorReport: check.errors.join("\n"),
            llmCaller: deps?.llmCaller,
          });
          bundle = repaired.bundle;
          check = validateForgedFeatureBundle(bundle, 0);
        }

        if (check.ok) {
          await saveForgeBundleStage(
            runId,
            { status: "ready", featureId, bundle, staticRepairRounds },
            deps?.stageStorage
          );
        } else {
          await saveForgeBundleStage(
            runId,
            {
              status: "forged_dropped",
              featureId,
              item,
              reason: `静态安全审查未通过（已自修 ${staticRepairRounds} 轮）`,
              securityErrors: check.errors,
            },
            deps?.stageStorage
          );
        }

        await mergeCodegenRunNestedMetadata(runId, "forgePipeline", {
          stage: "generating",
          lastFeatureId: featureId,
          lastFeatureStatus: check.ok ? "ready" : "forged_dropped",
          updatedAt: new Date().toISOString(),
        });
        return { featureId, status: check.ok ? "ready" : "forged_dropped" };
      });
    }
  }

  // =========================================================================
  // Step 3: assemble-and-stage（全新 /tmp 确定性骨架 + 二次安全复验 + 双哈希锁定）
  // =========================================================================
  const stageResult = await step.run("assemble-and-stage", async () => {
    await assertRunActiveOrAbort(runId, undefined, deps);
    await mergeCodegenRunNestedMetadata(runId, "forgePipeline", {
      stage: "assembling",
      updatedAt: new Date().toISOString(),
    });

    const planDoc = await loadForgePlanStage(runId, deps?.stageStorage);
    if (!planDoc) {
      throw new NonRetriableError("跨步载体 plan.json 缺失");
    }

    const { projectTitle, spec, specSource, specWarning } =
      await loadFrozenOrResolvedSpec(
        runId,
        projectId,
        planDoc.specFingerprint,
        deps
      );
    const project = { title: projectTitle };
    const skeleton = await generateFreshFlutterSkeleton(spec);

    try {
      const skeletonHashes = await computeSkeletonGuardHashes(skeleton.outputDir);

      // 分支 A：纯骨架模式（disabled / no_compiler / planner_failed / no_uncovered_flows）
      if (planDoc.mode === "skeleton_only") {
        const report = buildSkeletonReport({
          specFingerprint: planDoc.specFingerprint,
          maxFeatures: planDoc.maxFeatures,
          status: "skipped",
          skipReason: planDoc.skipReason,
          plan: planDoc.plan,
        });
        if (planDoc.skipReason !== "disabled") {
          await writeFeatureForgeReport(skeleton.outputDir, report);
        }
        const packaged = await packager({
          runId,
          projectId,
          userId,
          appDir: skeleton.outputDir,
          appName: skeleton.appName,
          displayName: skeleton.displayName,
          spec,
          specSource,
          specWarning,
          analyzeStatus: "skipped",
          analyzeEnvironment:
            process.env.VERCEL === "1" ? "vercel-no-docker" : "no-docker",
          analyzeReason:
            planDoc.skipReason === "no_compiler"
              ? "未检测到可用编译器，已保底交付完整骨架"
              : undefined,
          featureForgeMeta:
            planDoc.skipReason === "disabled"
              ? undefined
              : summarizeReportForMetadata(report, {
                  compileBackend: planDoc.compileBackend,
                }),
        });
        return {
          readyToFinalize: true as const,
          finalized: {
            artifactPath: packaged.artifactPath,
            fileName: packaged.fileName,
            specSource: packaged.specSource,
            appName: skeleton.appName,
            projectTitle: project.title,
            metadata: packaged.metadata,
          } satisfies FinalizedCompactPayload,
        };
      }

      // 分支 B：缓存命中（再次执行读时安全复验 + 落盘前复验 + 双哈希锁定）
      if (planDoc.mode === "cache_hit") {
        const cacheRead = await readForgeCache({
          projectId,
          specFingerprint: planDoc.specFingerprint,
          target: "flutter",
          maxFeatures: planDoc.maxFeatures,
          storage: deps?.cacheStorage,
        });
        if (cacheRead.hit) {
          const appliedItems: FeatureForgePlannedItem[] = [];
          const outcomes: FeatureForgeItemOutcome[] = [];
          let fileCount = 0;

          for (const d of cacheRead.entry.plan.flowDecisions) {
            if (d.disposition === "covered_by_template") {
              outcomes.push({
                status: "covered_by_template",
                sourceFlowId: d.flowId,
                title: d.title,
                reason: d.reason,
              });
            } else if (d.disposition === "unsupported_external") {
              outcomes.push({
                status: "unsupported_external",
                sourceFlowId: d.flowId,
                title: d.title,
                reason: d.reason,
              });
            }
          }

          for (const bundle of cacheRead.entry.bundles) {
            const recheck = validateForgedFeatureBundle(bundle, fileCount);
            if (!recheck.ok) continue;
            await applyFeatureBundleToDir(skeleton.outputDir, bundle);
            fileCount += bundle.files.length;
            appliedItems.push(bundle.item);
            outcomes.push({
              status: "forged_passed",
              sourceFlowId: bundle.item.sourceFlowId,
              title: bundle.item.title,
              featureId: bundle.item.featureId,
              routePath: bundle.item.routePath,
              files: bundle.files.map((f) => f.relativePath),
              reason: "命中项目级已验证缓存并二次通过安全守卫",
            });
          }

          await writeCustomFeaturesRegistry(skeleton.outputDir, appliedItems);
          const ddlSync = await syncCustomEntitiesDdl(
            skeleton.outputDir,
            spec,
            appliedItems
          );
          await assertSkeletonGuardHashesUnchanged(
            skeleton.outputDir,
            skeletonHashes
          );

          const report: FeatureForgeReport = {
            status: appliedItems.length > 0 ? "applied" : "all_dropped",
            specFingerprint: planDoc.specFingerprint,
            maxFeatures: planDoc.maxFeatures,
            maxRepairRounds: FEATURE_FORGE_MAX_REPAIR_ROUNDS,
            forgedCount: appliedItems.length,
            droppedCount: 0,
            addedTables: ddlSync.addedTables,
            items: outcomes,
          };
          await writeFeatureForgeReport(skeleton.outputDir, report);

          const packaged = await packager({
            runId,
            projectId,
            userId,
            appDir: skeleton.outputDir,
            appName: skeleton.appName,
            displayName: skeleton.displayName,
            spec,
            specSource,
            specWarning,
            analyzeStatus: "passed",
            analyzeEnvironment:
              planDoc.compileBackend === "remote-gha"
                ? "gha-ubuntu-remote"
                : "docker-local",
            featureForgeMeta: summarizeReportForMetadata(report, {
              cacheHit: true,
              compileBackend: planDoc.compileBackend,
            }),
          });
          return {
            readyToFinalize: true as const,
            finalized: {
              artifactPath: packaged.artifactPath,
              fileName: packaged.fileName,
              specSource: packaged.specSource,
              appName: skeleton.appName,
              projectTitle: project.title,
              metadata: packaged.metadata,
            } satisfies FinalizedCompactPayload,
          };
        }
        // 若缓存恰好在两步间过期/失效，保守回退为干净骨架交付
        const fallbackReport = buildSkeletonReport({
          specFingerprint: planDoc.specFingerprint,
          maxFeatures: planDoc.maxFeatures,
          status: "skipped",
          skipReason: "planner_failed",
          plan: planDoc.plan,
        });
        await writeFeatureForgeReport(skeleton.outputDir, fallbackReport);
        const packaged = await packager({
          runId,
          projectId,
          userId,
          appDir: skeleton.outputDir,
          appName: skeleton.appName,
          displayName: skeleton.displayName,
          spec,
          specSource,
          specWarning,
          analyzeStatus: "skipped",
          analyzeEnvironment:
            process.env.VERCEL === "1" ? "vercel-no-docker" : "no-docker",
          featureForgeMeta: summarizeReportForMetadata(fallbackReport, {
            compileBackend: planDoc.compileBackend,
          }),
        });
        return {
          readyToFinalize: true as const,
          finalized: {
            artifactPath: packaged.artifactPath,
            fileName: packaged.fileName,
            specSource: packaged.specSource,
            appName: skeleton.appName,
            projectTitle: project.title,
            metadata: packaged.metadata,
          } satisfies FinalizedCompactPayload,
        };
      }

      // 分支 C / D：从 Storage 拉取 Step 2 产出的所有 bundles 并落盘前强制二次安全复验
      const plan = planDoc.plan!;
      const activeBundles: ForgedFeatureBundle[] = [];
      const droppedItems: ForgeStageManifestDoc["droppedItems"] = [];
      let totalFileCount = 0;

      for (const item of plan.items) {
        const stored = await loadForgeBundleStage(
          runId,
          item.featureId,
          deps?.stageStorage
        );
        if (!stored || stored.status !== "ready") {
          droppedItems.push({
            item,
            reason: stored?.reason ?? "生成阶段未产出可用文件",
            securityErrors: stored?.securityErrors,
          });
          continue;
        }
        const recheck = validateForgedFeatureBundle(
          stored.bundle,
          totalFileCount
        );
        if (!recheck.ok) {
          droppedItems.push({
            item,
            reason: "落盘前二次安全复验未通过",
            securityErrors: recheck.errors,
          });
          continue;
        }
        activeBundles.push(stored.bundle);
        totalFileCount += stored.bundle.files.length;
      }

      // 若全部在静态审查中被丢弃，直接交付干净确定性骨架
      if (activeBundles.length === 0) {
        const dropReport = buildSkeletonReport({
          specFingerprint: planDoc.specFingerprint,
          maxFeatures: planDoc.maxFeatures,
          status: "all_dropped",
          plan,
          droppedItems,
        });
        await writeFeatureForgeReport(skeleton.outputDir, dropReport);
        const packaged = await packager({
          runId,
          projectId,
          userId,
          appDir: skeleton.outputDir,
          appName: skeleton.appName,
          displayName: skeleton.displayName,
          spec,
          specSource,
          specWarning,
          analyzeStatus: "passed",
          analyzeEnvironment:
            planDoc.compileBackend === "remote-gha"
              ? "gha-ubuntu-remote"
              : "docker-local",
          featureForgeMeta: summarizeReportForMetadata(dropReport, {
            compileBackend: planDoc.compileBackend,
          }),
        });
        return {
          readyToFinalize: true as const,
          finalized: {
            artifactPath: packaged.artifactPath,
            fileName: packaged.fileName,
            specSource: packaged.specSource,
            appName: skeleton.appName,
            projectTitle: project.title,
            metadata: packaged.metadata,
          } satisfies FinalizedCompactPayload,
        };
      }

      // 分支 C：local 后端（本地 Dart/Docker 快速验证 + 最多 2 轮修错 + 写缓存）
      if (planDoc.compileBackend === "local") {
        const analyzer = deps?.localAnalyzer ?? defaultFlutterForgeAnalyzer;
        const baseline = await analyzer(skeleton.outputDir);
        if (baseline.status !== "passed") {
          const skipReason: FeatureForgeSkipReason =
            baseline.status === "skipped" ? "no_compiler" : "baseline_failed";
          const skipReport = buildSkeletonReport({
            specFingerprint: planDoc.specFingerprint,
            maxFeatures: planDoc.maxFeatures,
            status: "skipped",
            skipReason,
            plan,
          });
          await writeFeatureForgeReport(skeleton.outputDir, skipReport);
          const packaged = await packager({
            runId,
            projectId,
            userId,
            appDir: skeleton.outputDir,
            appName: skeleton.appName,
            displayName: skeleton.displayName,
            spec,
            specSource,
            specWarning,
            analyzeStatus: baseline.status,
            analyzeEnvironment: "no-docker",
            analyzeReason: baseline.reason,
            featureForgeMeta: summarizeReportForMetadata(skipReport, {
              compileBackend: "local",
            }),
          });
          return {
            readyToFinalize: true as const,
            finalized: {
              artifactPath: packaged.artifactPath,
              fileName: packaged.fileName,
              specSource: packaged.specSource,
              appName: skeleton.appName,
              projectTitle: project.title,
              metadata: packaged.metadata,
            } satisfies FinalizedCompactPayload,
          };
        }

        const passedBundles: ForgedFeatureBundle[] = [];
        const passedItems: FeatureForgePlannedItem[] = [];
        const outcomes: FeatureForgeItemOutcome[] = [];
        for (const d of plan.flowDecisions) {
          if (d.disposition === "covered_by_template") {
            outcomes.push({
              status: "covered_by_template",
              sourceFlowId: d.flowId,
              title: d.title,
              reason: d.reason,
            });
          } else if (d.disposition === "unsupported_external") {
            outcomes.push({
              status: "unsupported_external",
              sourceFlowId: d.flowId,
              title: d.title,
              reason: d.reason,
            });
          }
        }
        for (const d of droppedItems) {
          outcomes.push({
            status: "forged_dropped",
            sourceFlowId: d.item.sourceFlowId,
            title: d.item.title,
            featureId: d.item.featureId,
            routePath: d.item.routePath,
            reason: d.reason,
            securityErrors: d.securityErrors,
          });
        }

        let committedFiles = 0;
        for (const initialBundle of activeBundles) {
          let bundle = initialBundle;
          let passed = false;
          let roundsUsed = 0;
          let lastAnalyzeErrs: string[] = [];
          let lastSecErrs: string[] = [];
          let touchedDisk = false;
          let securityPathAborted = false;

          for (let attempt = 0; attempt <= FEATURE_FORGE_MAX_REPAIR_ROUNDS; attempt++) {
            const check = validateForgedFeatureBundle(bundle, committedFiles);
            if (!check.ok) {
              lastSecErrs = check.errors;
              if (attempt < FEATURE_FORGE_MAX_REPAIR_ROUNDS) {
                roundsUsed = attempt + 1;
                const repaired = await repairCustomFeature({
                  bundle,
                  errorReport: check.errors.join("\n"),
                  llmCaller: deps?.llmCaller,
                });
                bundle = repaired.bundle;
                continue;
              }
              break;
            }

            try {
              // 试编译阶段仅写入 Dart 代码与注册表，不提前改写 SQL（闭环 R6-2，杜绝失败回滚残留表定义）
              await removeFeatureFromDir(skeleton.outputDir, bundle.item.featureId);
              await applyFeatureBundleToDir(skeleton.outputDir, bundle);
              touchedDisk = true;
              await writeCustomFeaturesRegistry(skeleton.outputDir, [
                ...passedItems,
                bundle.item,
              ]);
            } catch (fsErr) {
              if (fsErr instanceof ForgeSecurityPathError) {
                securityPathAborted = true;
                lastSecErrs = [fsErr.message];
                break;
              }
              throw fsErr;
            }

            const an = await analyzer(skeleton.outputDir);
            if (an.status === "passed") {
              passed = true;
              break;
            }
            lastAnalyzeErrs = (an.output ?? an.reason ?? "dart analyze 失败")
              .split("\n")
              .filter((l) => /\berror\b/i.test(l))
              .slice(0, 8);
            if (attempt < FEATURE_FORGE_MAX_REPAIR_ROUNDS) {
              roundsUsed = attempt + 1;
              const repaired = await repairCustomFeature({
                bundle,
                errorReport: (lastAnalyzeErrs.length
                  ? lastAnalyzeErrs
                  : ["dart analyze 失败"]
                ).join("\n"),
                llmCaller: deps?.llmCaller,
              });
              bundle = repaired.bundle;
            }
          }

          if (passed) {
            passedBundles.push(bundle);
            passedItems.push(bundle.item);
            committedFiles += bundle.files.length;
            outcomes.push({
              status: "forged_passed",
              sourceFlowId: bundle.item.sourceFlowId,
              title: bundle.item.title,
              featureId: bundle.item.featureId,
              routePath: bundle.item.routePath,
              files: bundle.files.map((f) => f.relativePath),
              repairRounds: roundsUsed,
              reason:
                roundsUsed > 0
                  ? `第 ${roundsUsed} 轮本地修错后通过 dart analyze`
                  : "本地首次通过安全审查与 dart analyze",
            });
          } else {
            // 与 compile-loop.ts 对齐：仅在真实落盘且未触发符号链接拒绝时清理目录
            if (touchedDisk && !securityPathAborted) {
              await removeFeatureFromDir(
                skeleton.outputDir,
                bundle.item.featureId
              );
            }
            await writeCustomFeaturesRegistry(skeleton.outputDir, passedItems);
            outcomes.push({
              status: "forged_dropped",
              sourceFlowId: bundle.item.sourceFlowId,
              title: bundle.item.title,
              featureId: bundle.item.featureId,
              routePath: bundle.item.routePath,
              repairRounds: roundsUsed,
              reason: "本地编译验证未通过，已整项丢弃保骨架",
              securityErrors: lastSecErrs.length ? lastSecErrs : undefined,
              analyzeErrors: lastAnalyzeErrs.length ? lastAnalyzeErrs : undefined,
            });
          }
        }

        // 与 compile-loop.ts 对齐：循环结束后执行整工程终检，若终检意外失败全部回滚保骨架；终检通过后统一写 DDL
        if (passedItems.length > 0) {
          const finalAnalyze = await analyzer(skeleton.outputDir);
          if (finalAnalyze.status !== "passed") {
            for (const item of passedItems) {
              await removeFeatureFromDir(skeleton.outputDir, item.featureId);
            }
            await writeCustomFeaturesRegistry(skeleton.outputDir, []);
            passedItems.length = 0;
            passedBundles.length = 0;
            for (const outcome of outcomes) {
              if (outcome.status === "forged_passed") {
                outcome.status = "forged_dropped";
                outcome.reason = "整工程终检未通过，已全部回滚以保底交付骨架";
              }
            }
          }
        }

        const ddlSync = await syncCustomEntitiesDdl(
          skeleton.outputDir,
          spec,
          passedItems
        );
        await assertSkeletonGuardHashesUnchanged(
          skeleton.outputDir,
          skeletonHashes
        );

        const droppedTotal = outcomes.filter(
          (i) => i.status === "forged_dropped"
        ).length;
        const report: FeatureForgeReport = {
          status:
            passedBundles.length === 0
              ? "all_dropped"
              : droppedTotal > 0
                ? "partial"
                : "applied",
          specFingerprint: planDoc.specFingerprint,
          maxFeatures: planDoc.maxFeatures,
          maxRepairRounds: FEATURE_FORGE_MAX_REPAIR_ROUNDS,
          forgedCount: passedBundles.length,
          droppedCount: droppedTotal,
          addedTables: ddlSync.addedTables,
          items: outcomes,
        };
        await writeFeatureForgeReport(skeleton.outputDir, report);

        const packaged = await packager({
          runId,
          projectId,
          userId,
          appDir: skeleton.outputDir,
          appName: skeleton.appName,
          displayName: skeleton.displayName,
          spec,
          specSource,
          specWarning,
          analyzeStatus: "passed",
          analyzeEnvironment: "docker-local",
          featureForgeMeta: summarizeReportForMetadata(report, {
            compileBackend: "local",
          }),
        });

        if (passedBundles.length > 0) {
          await writeForgeCache({
            projectId,
            specFingerprint: planDoc.specFingerprint,
            target: "flutter",
            maxFeatures: planDoc.maxFeatures,
            plan,
            bundles: passedBundles,
            addedTables: ddlSync.addedTables,
            storage: deps?.cacheStorage,
          }).catch((err) =>
            console.warn("[flutter-async-pipeline] writeForgeCache skipped:", err)
          );
        }

        return {
          readyToFinalize: true as const,
          finalized: {
            artifactPath: packaged.artifactPath,
            fileName: packaged.fileName,
            specSource: packaged.specSource,
            appName: skeleton.appName,
            projectTitle: project.title,
            metadata: packaged.metadata,
          } satisfies FinalizedCompactPayload,
        };
      }

      // 分支 D：remote-gha 后端 — 覆盖候选代码 + 双哈希复核 + 上传轮次不可变 candidate-r0.zip（绝不标 completed）
      const activeItems = activeBundles.map((b) => b.item);
      for (const bundle of activeBundles) {
        await applyFeatureBundleToDir(skeleton.outputDir, bundle);
      }
      await writeCustomFeaturesRegistry(skeleton.outputDir, activeItems);
      await syncCustomEntitiesDdl(skeleton.outputDir, spec, activeItems);
      await assertSkeletonGuardHashesUnchanged(
        skeleton.outputDir,
        skeletonHashes
      );

      const candidateBuf = await packForgeVerificationCandidateZip(
        skeleton.outputDir
      );
      const { key: candidateKey, sha256: candidateSha256 } =
        await saveForgeCandidateZip(runId, candidateBuf, deps?.stageStorage, 0);

      const manifest: ForgeStageManifestDoc = {
        runId,
        projectId,
        specFingerprint: planDoc.specFingerprint,
        specSource,
        appName: skeleton.appName,
        displayName: skeleton.displayName,
        cacheKey: planDoc.cacheKey!,
        maxFeatures: planDoc.maxFeatures,
        round: 0,
        candidateKey,
        candidateSha256,
        pubspecSha256: skeletonHashes.pubspecSha256,
        pubspecLockSha256: skeletonHashes.pubspecLockSha256,
        analysisOptionsSha256: skeletonHashes.analysisOptionsSha256,
        plan,
        activeBundles,
        droppedItems,
        createdAt: new Date().toISOString(),
      };
      await saveForgeStageManifest(manifest, deps?.stageStorage);
      await mergeCodegenRunNestedMetadata(runId, "forgePipeline", {
        stage: "staged_for_remote_compile",
        candidateSha256,
        updatedAt: new Date().toISOString(),
      });

      return {
        readyToFinalize: false as const,
        round: 0,
        specWarning,
      };
    } finally {
      await fs
        .rm(skeleton.cleanupRoot, { recursive: true, force: true })
        .catch(() => {});
    }
  });

  // =========================================================================
  // Step 4: remote-compile（如为 remote-gha，含 12m 对齐轮询 + 最多 1 轮远程修错 + 骨架兜底）
  // =========================================================================
  let finalized: FinalizedCompactPayload;
  if (stageResult.readyToFinalize) {
    finalized = stageResult.finalized;
  } else {
    const gha = deps?.ghaClient ?? createDefaultForgeGhaClient();
    const buildWeb =
      deps?.buildWebOnRemote ?? process.env.CODEGEN_FORGE_REMOTE_BUILD_WEB !== "0";
    let resolvedFinalized: FinalizedCompactPayload | null = null;

    for (let round = 0; round <= maxRemoteRepairRounds; round++) {
      // 4.1 派发子步（按 round 幂等：若已落库 workflowRunId 直接复用，不重复触发 GHA）
      const dispatched = await step.run(`remote-dispatch-r${round}`, async () => {
        const run = await assertRunActiveOrAbort(runId, undefined, deps);
        const existingRound = (
          (run.metadata?.forgeRemoteGha as
            | { rounds?: Record<string, RemoteRoundRecord> }
            | undefined)?.rounds ?? {}
        )[String(round)];
        if (existingRound?.workflowRunId) {
          return {
            workflowRunId: existingRound.workflowRunId,
            htmlUrl: shouldExposePrivateGhaUrls() ? (existingRound.htmlUrl ?? "") : "",
            reused: true,
          };
        }

        const manifest = await loadForgeStageManifest(
          runId,
          deps?.stageStorage,
          round
        );
        if (!manifest) {
          throw new NonRetriableError(
            `manifest-r${round}.json 缺失，无法派发远程验证`
          );
        }
        const candidateUrl = await createForgeCandidateSignedUrl(
          runId,
          900,
          deps?.stageStorage,
          round
        );
        const trig = await gha.trigger({
          runId,
          round,
          candidateUrl,
          candidateSha256: manifest.candidateSha256,
          pubspecSha256: manifest.pubspecSha256,
          pubspecLockSha256: manifest.pubspecLockSha256 ?? "",
          analysisOptionsSha256: manifest.analysisOptionsSha256,
          buildWeb,
        });

        const exposePrivateUrls = shouldExposePrivateGhaUrls();
        await mergeCodegenRunNestedMetadata(runId, "forgeRemoteGha", {
          currentRound: round,
          rounds: {
            ...((run.metadata?.forgeRemoteGha as
              | { rounds?: Record<string, RemoteRoundRecord> }
              | undefined)?.rounds ?? {}),
            [String(round)]: {
              round,
              workflowRunId: trig.workflowRunId,
              ...(exposePrivateUrls && trig.htmlUrl ? { htmlUrl: trig.htmlUrl } : {}),
              status: "queued",
              dispatchedAt: new Date().toISOString(),
            } satisfies RemoteRoundRecord,
          },
        });
        await mergeCodegenRunNestedMetadata(runId, "forgePipeline", {
          stage: "remote_compiling",
          remoteRound: round,
          workflowRunId: trig.workflowRunId,
          updatedAt: new Date().toISOString(),
        });
        return {
          workflowRunId: trig.workflowRunId,
          htmlUrl: exposePrivateUrls ? trig.htmlUrl : "",
          reused: false,
        };
      });

      // 4.2 轮询循环（36 × 20s = 12m，对齐 GHA timeout-minutes: 12）
      let pollDone = false;
      let pollConclusion: string | null = null;
      for (let p = 0; p < pollMaxRounds; p++) {
        const tick = await step.run(`poll-forge-gha-r${round}-${p}`, async () => {
          const run = await assertRunActiveOrAbort(runId, undefined, deps);
          const state = await gha.poll(dispatched.workflowRunId);
          const prevRounds =
            ((run.metadata?.forgeRemoteGha as
              | { rounds?: Record<string, RemoteRoundRecord> }
              | undefined)?.rounds ?? {});
          const done = state.status === "completed";
          const exposePrivateUrls = shouldExposePrivateGhaUrls();
          const prevRound = prevRounds[String(round)];
          const prevRoundBase: RemoteRoundRecord = prevRound
            ? {
                round: prevRound.round,
                ...(prevRound.workflowRunId !== undefined
                  ? { workflowRunId: prevRound.workflowRunId }
                  : {}),
                status: prevRound.status,
                ...(prevRound.dispatchedAt ? { dispatchedAt: prevRound.dispatchedAt } : {}),
                ...(prevRound.completedAt ? { completedAt: prevRound.completedAt } : {}),
              }
            : { round, status: "running" };
          const resolvedHtmlUrl = state.htmlUrl || dispatched.htmlUrl;
          await mergeCodegenRunNestedMetadata(runId, "forgeRemoteGha", {
            currentRound: round,
            rounds: {
              ...prevRounds,
              [String(round)]: {
                ...prevRoundBase,
                workflowRunId: dispatched.workflowRunId,
                ...(exposePrivateUrls && resolvedHtmlUrl
                  ? { htmlUrl: resolvedHtmlUrl }
                  : {}),
                status: done
                  ? state.conclusion === "success"
                    ? "completed"
                    : state.conclusion === "cancelled"
                      ? "cancelled"
                      : "failed"
                  : "running",
                ...(done ? { completedAt: new Date().toISOString() } : {}),
              } satisfies RemoteRoundRecord,
            },
          });
          await mergeCodegenRunNestedMetadata(runId, "forgePipeline", {
            stage: "remote_compiling",
            remoteRound: round,
            pollTick: p + 1,
            updatedAt: new Date().toISOString(),
          });
          return { done, conclusion: state.conclusion };
        });

        if (tick.done) {
          pollDone = true;
          pollConclusion = tick.conclusion;
          break;
        }
        await step.sleep(`wait-forge-gha-r${round}-${p}`, FORGE_GHA_POLL_INTERVAL);
      }

      // 4.3 裁决与资源回收子步（仅销毁本轮不可变候选包 candidate-r${round}.zip，防重试误删下一轮候选包）
      const verdict = await step.run(`remote-judge-r${round}`, async () => {
        await assertRunActiveOrAbort(runId, undefined, deps);
        await deleteForgeCandidateZip(runId, deps?.stageStorage, round);

        const manifest = await loadForgeStageManifest(
          runId,
          deps?.stageStorage,
          round
        );
        if (!manifest) {
          throw new NonRetriableError(`manifest-r${round}.json 缺失`);
        }
        const { projectTitle, spec, specSource, specWarning } =
          await loadFrozenOrResolvedSpec(
            runId,
            projectId,
            manifest.specFingerprint,
            deps
          );
        const project = { title: projectTitle };

        const buildDeterministicFallback = async (
          fallbackReason: string,
          extraDrops?: ForgeStageManifestDoc["droppedItems"]
        ): Promise<{ done: true; finalized: FinalizedCompactPayload }> => {
          const skel = await generateFreshFlutterSkeleton(spec);
          try {
            const allDrops: ForgeStageManifestDoc["droppedItems"] = [
              ...manifest.droppedItems,
              ...(extraDrops ??
                manifest.activeBundles.map((b) => ({
                  item: b.item,
                  reason: fallbackReason,
                }))),
            ];
            const report = buildSkeletonReport({
              specFingerprint: manifest.specFingerprint,
              maxFeatures: manifest.maxFeatures,
              status: "all_dropped",
              plan: manifest.plan,
              droppedItems: allDrops,
            });
            await writeFeatureForgeReport(skel.outputDir, report);
            const packaged = await packager({
              runId,
              projectId,
              userId,
              appDir: skel.outputDir,
              appName: skel.appName,
              displayName: skel.displayName,
              spec,
              specSource,
              specWarning,
              analyzeStatus: "skipped",
              analyzeEnvironment: "gha-ubuntu-remote",
              analyzeReason: fallbackReason,
              featureForgeMeta: summarizeReportForMetadata(report, {
                compileBackend: "remote-gha",
              }),
            });
            return {
              done: true as const,
              finalized: {
                artifactPath: packaged.artifactPath,
                fileName: packaged.fileName,
                specSource: packaged.specSource,
                appName: skel.appName,
                projectTitle: project.title,
                metadata: packaged.metadata,
              },
            };
          } finally {
            await fs
              .rm(skel.cleanupRoot, { recursive: true, force: true })
              .catch(() => {});
          }
        };

        if (!pollDone) {
          await gha.cancel(dispatched.workflowRunId).catch(() => {});
          return buildDeterministicFallback(
            "远程 Linux 编译超过 12 分钟超时，已取消远端任务并回退交付完整骨架"
          );
        }

        let reportData;
        try {
          reportData = await gha.downloadReport(
            dispatched.workflowRunId,
            runId,
            round
          );
        } catch (downloadErr) {
          return buildDeterministicFallback(
            `远程编译报告拉取失败（conclusion=${pollConclusion ?? "unknown"}）：${
              downloadErr instanceof Error ? downloadErr.message : String(downloadErr)
            }`
          );
        }

        const remotePassed =
          reportData.analyzeStatus === "passed" &&
          (!buildWeb || reportData.webBuildStatus !== "failed");

        if (remotePassed) {
          // 绝不回灌 GHA 源码：工厂在全新 /tmp 用冻结 Spec 重新确定性组装已验证 bundles 并校验双哈希一致
          const webZip = buildWeb
            ? await gha
                .downloadWebBuildZip(dispatched.workflowRunId, runId, round)
                .catch(() => null)
            : null;
          const skel = await generateFreshFlutterSkeleton(spec);
          let hashDriftDetected = false;
          try {
            const hashes = await computeSkeletonGuardHashes(skel.outputDir);
            if (
              hashes.pubspecSha256 !== manifest.pubspecSha256 ||
              (manifest.pubspecLockSha256 !== undefined &&
                hashes.pubspecLockSha256 !== manifest.pubspecLockSha256) ||
              hashes.analysisOptionsSha256 !== manifest.analysisOptionsSha256
            ) {
              hashDriftDetected = true;
            }
            if (!hashDriftDetected) {
              const appliedItems: FeatureForgePlannedItem[] = [];
              const verifiedBundles: ForgedFeatureBundle[] = [];
              let fileCount = 0;

              for (const bundle of manifest.activeBundles) {
                const check = validateForgedFeatureBundle(bundle, fileCount);
                if (!check.ok) continue;
                await applyFeatureBundleToDir(skel.outputDir, bundle);
                verifiedBundles.push(bundle);
                appliedItems.push(bundle.item);
                fileCount += bundle.files.length;
              }
              await writeCustomFeaturesRegistry(skel.outputDir, appliedItems);
              const ddlSync = await syncCustomEntitiesDdl(
                skel.outputDir,
                spec,
                appliedItems
              );
              await assertSkeletonGuardHashesUnchanged(skel.outputDir, hashes);

              const outcomes: FeatureForgeItemOutcome[] = [];
              for (const d of manifest.plan.flowDecisions) {
                if (d.disposition === "covered_by_template") {
                  outcomes.push({
                    status: "covered_by_template",
                    sourceFlowId: d.flowId,
                    title: d.title,
                    reason: d.reason,
                  });
                } else if (d.disposition === "unsupported_external") {
                  outcomes.push({
                    status: "unsupported_external",
                    sourceFlowId: d.flowId,
                    title: d.title,
                    reason: d.reason,
                  });
                }
              }
              for (const b of verifiedBundles) {
                outcomes.push({
                  status: "forged_passed",
                  sourceFlowId: b.item.sourceFlowId,
                  title: b.item.title,
                  featureId: b.item.featureId,
                  routePath: b.item.routePath,
                  files: b.files.map((f) => f.relativePath),
                  repairRounds: round,
                  reason:
                    round > 0
                      ? `第 ${round} 轮远程修错后通过 GHA Linux dart analyze`
                      : "首次通过 GHA Linux 远程编译验证",
                });
              }
              for (const d of manifest.droppedItems) {
                outcomes.push({
                  status: "forged_dropped",
                  sourceFlowId: d.item.sourceFlowId,
                  title: d.item.title,
                  featureId: d.item.featureId,
                  routePath: d.item.routePath,
                  reason: d.reason,
                  securityErrors: d.securityErrors,
                  analyzeErrors: d.analyzeErrors,
                  repairRounds: d.repairRounds,
                });
              }

              const report: FeatureForgeReport = {
                status:
                  verifiedBundles.length === 0
                    ? "all_dropped"
                    : manifest.droppedItems.length > 0
                      ? "partial"
                      : "applied",
                specFingerprint: manifest.specFingerprint,
                maxFeatures: manifest.maxFeatures,
                maxRepairRounds: maxRemoteRepairRounds,
                forgedCount: verifiedBundles.length,
                droppedCount: manifest.droppedItems.length,
                addedTables: ddlSync.addedTables,
                items: outcomes,
              };
              await writeFeatureForgeReport(skel.outputDir, report);

              const packaged = await packager({
                runId,
                projectId,
                userId,
                appDir: skel.outputDir,
                appName: skel.appName,
                displayName: skel.displayName,
                spec,
                specSource,
                specWarning,
                analyzeStatus: "passed",
                analyzeEnvironment: "gha-ubuntu-remote",
                analyzeOutput: reportData.analyzeOutput,
                remoteWebBuildZip: webZip,
                featureForgeMeta: summarizeReportForMetadata(report, {
                  compileBackend: "remote-gha",
                }),
              });

              if (verifiedBundles.length > 0) {
                await writeForgeCache({
                  projectId,
                  specFingerprint: manifest.specFingerprint,
                  target: "flutter",
                  maxFeatures: manifest.maxFeatures,
                  plan: manifest.plan,
                  bundles: verifiedBundles,
                  addedTables: ddlSync.addedTables,
                  storage: deps?.cacheStorage,
                }).catch((err) =>
                  console.warn("[flutter-async-pipeline] writeForgeCache skipped:", err)
                );
              }

              return {
                done: true as const,
                finalized: {
                  artifactPath: packaged.artifactPath,
                  fileName: packaged.fileName,
                  specSource: packaged.specSource,
                  appName: skel.appName,
                  projectTitle: project.title,
                  metadata: packaged.metadata,
                },
              };
            }
          } finally {
            await fs
              .rm(skel.cleanupRoot, { recursive: true, force: true })
              .catch(() => {});
          }
          if (hashDriftDetected) {
            return buildDeterministicFallback(
              "最终重组骨架双哈希（pubspec/analysis_options）与已验证 manifest 不一致，已安全回退交付确定性骨架"
            );
          }
        }

        // 远程编译未通过：如未超修错上限（最多 1 轮），精准修复报错功能并重打包进入 round + 1
        if (round < maxRemoteRepairRounds) {
          const failingIds = extractFailingFeatureIdsFromMachineAnalyze(
            reportData.errorLines.length > 0
              ? reportData.errorLines
              : reportData.analyzeOutput.split("\n")
          );
          const failingSet = new Set(
            failingIds.length > 0
              ? failingIds
              : manifest.activeBundles.map((b) => b.item.featureId)
          );

          const nextBundles: ForgedFeatureBundle[] = [];
          const nextDrops = [...manifest.droppedItems];
          let nextFileCount = 0;

          for (const bundle of manifest.activeBundles) {
            if (!failingSet.has(bundle.item.featureId)) {
              const okCheck = validateForgedFeatureBundle(bundle, nextFileCount);
              if (okCheck.ok) {
                nextBundles.push(bundle);
                nextFileCount += bundle.files.length;
                continue;
              }
            }
            const fallbackErrorDetail =
              reportData.webBuildError?.trim() ||
              reportData.analyzeOutput.trim().slice(-800) ||
              "remote compile failed";
            const repairedRes = await repairCustomFeature({
              bundle,
              errorReport: (reportData.errorLines.length > 0
                ? reportData.errorLines.slice(0, 10)
                : [fallbackErrorDetail]
              ).join("\n"),
              llmCaller: deps?.llmCaller,
            });
            const repaired = repairedRes.bundle;
            const check = validateForgedFeatureBundle(repaired, nextFileCount);
            if (check.ok) {
              nextBundles.push(repaired);
              nextFileCount += repaired.files.length;
            } else {
              nextDrops.push({
                item: bundle.item,
                reason: "远程修错后未通过静态安全审查，已丢弃",
                securityErrors: check.errors,
                analyzeErrors: reportData.errorLines.slice(0, 8),
                repairRounds: round + 1,
              });
            }
          }

          if (nextBundles.length > 0) {
            const skel = await generateFreshFlutterSkeleton(spec);
            try {
              const hashes = await computeSkeletonGuardHashes(skel.outputDir);
              for (const b of nextBundles) {
                await applyFeatureBundleToDir(skel.outputDir, b);
              }
              await writeCustomFeaturesRegistry(
                skel.outputDir,
                nextBundles.map((b) => b.item)
              );
              await syncCustomEntitiesDdl(
                skel.outputDir,
                spec,
                nextBundles.map((b) => b.item)
              );
              await assertSkeletonGuardHashesUnchanged(skel.outputDir, hashes);

              const candBuf = await packForgeVerificationCandidateZip(
                skel.outputDir
              );
              const { key: candidateKey, sha256: candidateSha256 } =
                await saveForgeCandidateZip(
                  runId,
                  candBuf,
                  deps?.stageStorage,
                  round + 1
                );

              await saveForgeStageManifest(
                {
                  ...manifest,
                  round: round + 1,
                  candidateKey,
                  candidateSha256,
                  pubspecSha256: hashes.pubspecSha256,
                  pubspecLockSha256: hashes.pubspecLockSha256,
                  analysisOptionsSha256: hashes.analysisOptionsSha256,
                  activeBundles: nextBundles,
                  droppedItems: nextDrops,
                  createdAt: new Date().toISOString(),
                },
                deps?.stageStorage
              );
              return { done: false as const };
            } finally {
              await fs
                .rm(skel.cleanupRoot, { recursive: true, force: true })
                .catch(() => {});
            }
          }
        }

        return buildDeterministicFallback(
          "远程编译验证未通过且修错预算已耗尽，已保底交付完整骨架",
          manifest.activeBundles.map((b) => ({
            item: b.item,
            reason: "远程编译验证未通过，已整项丢弃保骨架",
            analyzeErrors: reportData.errorLines.slice(0, 8),
            repairRounds: round,
          }))
        );
      });

      if (verdict.done) {
        resolvedFinalized = verdict.finalized;
        break;
      }
    }

    if (!resolvedFinalized) {
      throw new Error("远程编译状态机未产出终态交付包");
    }
    finalized = resolvedFinalized;
  }

  // =========================================================================
  // Step 4a: complete-run-atomic（乐观锁合并 metadata + 并发取消重查 + 重试容忍 completed）
  // =========================================================================
  await step.run("complete-run-atomic", async () => {
    try {
      const res = await completeCodegenRunWithLock(runId, {
        artifact_path: finalized.artifactPath,
        spec_source: finalized.specSource,
        metadata: {
          ...finalized.metadata,
          forgePipeline: {
            stage: "completed",
            updatedAt: new Date().toISOString(),
          },
        },
      });
      return { alreadyCompleted: res.alreadyCompleted };
    } catch (err) {
      if (
        err instanceof CodegenRunCancelledError ||
        err instanceof CodegenRunTerminalError
      ) {
        await cleanupForgeRemoteResources(runId, deps);
        throw new NonRetriableError(err.message);
      }
      throw err;
    }
  });

  // =========================================================================
  // Step 4b: record-billing-once（严格不吞错记账 + 幂等 usageRecorded 标记）
  // =========================================================================
  const billingStep = await step.run("record-billing-once", async () => {
    const run = await getCodegenRun(runId);
    if (!run || run.status !== "completed") {
      throw new NonRetriableError(
        `记账前置校验失败：run(${runId}) 状态为 ${run?.status ?? "missing"}`
      );
    }
    const meta = (run.metadata ?? {}) as Record<string, unknown>;
    if (meta.usageRecorded === true) {
      return { billed: false, alreadyRecorded: true };
    }

    const snap = meta.billingEntitlement as
      | Pick<CodegenEntitlement, "workspaceId" | "ownerId">
      | undefined;
    const entitlement =
      snap && ("workspaceId" in snap || "ownerId" in snap)
        ? snap
        : await checkProjectCodegenEntitlement(projectId, 0);

    const billingResult = await recordCodegenRunBillingIdempotent(
      runId,
      entitlement,
      1,
    );
    try {
      await mergeCodegenRunMetadata(runId, {
        usageRecorded: true,
        usageRecordedAt: new Date().toISOString(),
      });
    } catch (markErr) {
      // 计费已落库且由 DB run_id 唯一键防重入；不因回写标记失败而触发错误
      console.warn(
        `[flutter-async-pipeline] mark usageRecorded failed after billing (${runId}):`,
        markErr instanceof Error ? markErr.message : markErr
      );
    }
    return billingResult;
  });

  // =========================================================================
  // Step 4c: after-complete（幂等通知与可选桌面构建，绝不影响已完成产物与计费）
  // =========================================================================
  await step.run("after-complete", async () => {
    const run = await getCodegenRun(runId);
    if (!run || run.status !== "completed") return { skipped: true };
    const meta = (run.metadata ?? {}) as Record<string, unknown>;
    if (meta.afterCompleteRan === true) return { skipped: true };

    try {
      const { spec } = await loadFrozenOrResolvedSpec(
        runId,
        projectId,
        planStep.specFingerprint,
        deps
      );
      await (deps?.afterCompleteHook ?? defaultAfterCompleteHook)({
        projectId,
        runId,
        projectTitle: finalized.projectTitle,
        appName: finalized.appName,
        spec,
        userId,
      });
      await mergeCodegenRunMetadata(runId, {
        afterCompleteRan: true,
        afterCompleteAt: new Date().toISOString(),
      });
    } catch (err) {
      console.warn(
        "[flutter-async-pipeline] after-complete skipped:",
        err instanceof Error ? err.message : err
      );
    }
    return { skipped: false };
  });

  return {
    runId,
    projectId,
    fileName: finalized.fileName,
    artifact_path: finalized.artifactPath,
    spec_source: finalized.specSource,
    billed: billingStep.billed,
  };
}
