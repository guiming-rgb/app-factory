// ============================================================
// BaseCodegenExecutor — 三平台代码生成抽象基类
//
// 使用模板方法模式提取 Flutter / WeChat / Harmony 共有的 ~80% 编排逻辑。
// 子类只需实现平台特定的生成器、门禁、元数据构建、结果类型。
//
// 公共管线：
//   1. fetchProject      — 查询项目
//   2. parseSpec         — 解析 AppSpec
//   3. validateSpec      — 校验 + 质量评估
//   4. generateCode      — 平台特定代码生成
//   5. generateSQL       — 可选：SQL DDL 生成
//   6. validateOutput    — 平台特定门禁（analyze/build/structure）
//   7. generatePreview   — HTML 预览
//   8. packageArtifact   — 打包 ZIP + 上传
//   9. buildComplete     — 标记完成 + 组装 metadata
//  10. onError           — 标记失败 + 清理
//
// 钩子方法（可覆盖）：
//   - beforeValidate()   — 门禁前的预处理（如 auto-fix 循环）
//   - afterPackaging()   — 打包后的后处理（如桌面构建、通知）
// ============================================================

import fs from "fs/promises";
import path from "path";
import os from "os";

import type { AppSpec } from "@/lib/app-spec/types";
import type { SpecBuildResult } from "@/lib/app-spec/from-report";
import type { SpecQualityReport } from "@/lib/app-spec/spec-quality";

import { resolveSpecForCodegen } from "@/lib/app-spec/resolve-spec";
import { fingerprintAppSpec } from "@/lib/app-spec/spec-fingerprint";
import { validateAppSpec } from "@/lib/app-spec/validate";
import { assessSpecQuality } from "@/lib/app-spec/spec-quality";
import { isTodoAppSpec } from "@/lib/app-spec/detect-todo-app";
import { writeArtifactFile, writePreviewHtml } from "@/lib/codegen/artifacts";
import { generateSpecPreviewHtml } from "@/lib/codegen/preview-html";
import * as codegenRuns from "@/lib/codegen/runs";
import {
  createCodegenRun,
  getCodegenRun,
  markCodegenRunRunning,
  markCodegenRunCompleted,
  markCodegenRunFailed,
} from "@/lib/codegen/runs";
import type { CodegenTarget } from "@/lib/codegen/types";
export type { CodegenTarget };
import { getCodegenStorageBucket } from "@/lib/codegen/storage";
import { zipDirectory } from "@/lib/codegen/zip";
import { verifyCodegenArtifact } from "@/lib/codegen/verify-artifact";
import { detectIndustryWithConfidence } from "@/lib/app-spec/industry";
import { getSupabaseAdmin } from "@/lib/supabase";

// ============================================================
// 类型定义
// ============================================================

/** 所有平台执行器共用的输入 */
export interface CodegenExecutorInput {
  projectId: string;
  runId: string;
  userId?: string;
}

/** 代码生成输出（平台生成器返回） */
export interface CodegenOutput {
  outputDir: string;
  appName: string;
  displayName: string;
  [key: string]: unknown; // 平台可扩展
}

/** 门禁结果基类 */
export interface CodegenGateResult {
  status: "passed" | "failed" | "skipped";
  reason?: string;
  output?: string;
  [key: string]: unknown;
}

/** 元数据构建器输入 */
export interface GateMetadataContext {
  gate: CodegenGateResult;
  specQuality: SpecQualityReport;
  extra?: Record<string, unknown>;
}

/** 抽象基类需要子类实现的契约 */
export interface PlatformCodegenContract<TGate extends CodegenGateResult> {
  /** 平台标识 */
  readonly target: CodegenTarget;

  /** 生成项目代码 */
  generateCode(spec: AppSpec): Promise<CodegenOutput>;

  /** 获取 ZIP 文件名 */
  getFileName(output: CodegenOutput, spec: AppSpec): string;

  /** 执行门禁校验 */
  runGate(output: CodegenOutput): TGate | Promise<TGate>;

  /** 门禁失败判定 */
  isGateFailed(gate: TGate): boolean | Promise<boolean>;

  /** 构建门禁失败的元数据 */
  buildGateMetadata(ctx: GateMetadataContext & { gate: TGate }): Record<string, unknown> | Promise<Record<string, unknown>>;

  /** 门禁失败时生成错误消息 */
  buildGateFailureMsg(gate: TGate): string;

  /** 组装最终执行结果 */
  buildResult(input: {
    runId: string;
    fileName: string;
    artifact_path: string;
    spec_source: string;
    displayName: string;
    gate: TGate;
  }): unknown;
}

// ============================================================
// 管线阶段上下文
// ============================================================

interface PipelineState<TGate extends CodegenGateResult> {
  contract: PlatformCodegenContract<TGate>;
  projectId: string;
  runId: string;
  userId?: string;
  project: {
    id: string;
    title: string;
    idea: string | null;
    final_report: string | null;
    spec_override: unknown;
  };
  built: SpecBuildResult;
  spec: AppSpec;
  quality: SpecQualityReport;
  codegen: CodegenOutput;
  sqlArtifactPath: string | null;
  gate: TGate;
  previewPath: string;
  artifactPath: string;
  fileName: string;
  storageUploaded: boolean;
  storageError?: string;
  outputRoot: string | null;
  artifactVerification?: { ok: boolean; errors: string[] };
}

// ============================================================
// BaseCodegenExecutor — 模板方法骨架
// ============================================================

export abstract class BaseCodegenExecutor<TGate extends CodegenGateResult = CodegenGateResult>
  implements PlatformCodegenContract<TGate>
{
  abstract readonly target: CodegenTarget;
  abstract generateCode(spec: AppSpec): Promise<CodegenOutput>;
  abstract getFileName(output: CodegenOutput, spec: AppSpec): string;
  abstract runGate(output: CodegenOutput): TGate | Promise<TGate>;
  abstract isGateFailed(gate: TGate): boolean | Promise<boolean>;
  abstract buildGateMetadata(
    ctx: GateMetadataContext & { gate: TGate },
  ): Record<string, unknown> | Promise<Record<string, unknown>>;
  abstract buildGateFailureMsg(gate: TGate): string;
  abstract buildResult(input: {
    runId: string;
    fileName: string;
    artifact_path: string;
    spec_source: string;
    displayName: string;
    gate: TGate;
  }): unknown;

  // ---- 钩子方法（子类可覆盖） ---- //

  /**
   * 差异化功能注入钩子（第 3 步 Feature Forge）：
   * 默认空实现；子类覆盖后只对已生成的骨架目录做受控隔离区覆盖，不改 *-codegen 确定性。
   */
  async applyCustomFeatures(
    _state: {
      spec: AppSpec;
      codegen: CodegenOutput;
      runId: string;
      projectId: string;
    },
  ): Promise<Record<string, unknown>> {
    return {};
  }

  /** 门禁前预处理：Flutter 覆盖实现 auto-fix + AI-fix 循环 */
  async beforeGate(
    _output: CodegenOutput,
    _gate: TGate,
  ): Promise<TGate> {
    return _gate;
  }

  /**
   * run 已标记完成之后的事（通知、触发桌面构建）。在这里等它们做完：
   * 以前在打包后用 void 发出，早于标记完成，Serverless 响应后可能被冻结，用户还会先收到「已完成」
   */
  async afterComplete(_state: PipelineState<TGate>): Promise<void> {}

  /** 打包后处理：Flutter 覆盖实现桌面构建 + Web 构建 + 通知 */
  async afterPackaging(
    _state: PipelineState<TGate>,
  ): Promise<Record<string, unknown>> {
    return {};
  }

  // ---- 公共管线方法 ---- //

  /** 主入口 — 执行完整管线 */
  async execute(input: CodegenExecutorInput): Promise<unknown> {
    const { projectId, runId, userId } = input;

    // 前置阶段抛错时 run 也要落到 failed，否则卡在 running，45 分钟内无法重试
    const { project, built, spec, quality, codegen } = await this.prepareRun(
      projectId,
      runId,
    ).catch(async (err: unknown) => {
      const message = err instanceof Error ? err.message : `${this.target} codegen 失败`;
      await markCodegenRunFailed(runId, message).catch((markErr) =>
        console.warn("[BaseExecutor] markCodegenRunFailed:", markErr),
      );
      await this.onError(err);
      throw err;
    });

    const state: PipelineState<TGate> = {
      contract: this,
      projectId,
      runId,
      userId,
      project,
      built,
      spec,
      quality,
      codegen,
      sqlArtifactPath: null,
      gate: {} as TGate,
      previewPath: "",
      artifactPath: "",
      fileName: "",
      storageUploaded: false,
      outputRoot: (() => {
        const parent = path.dirname(codegen.outputDir);
        const tmp = os.tmpdir();
        // 避免误删系统 temp 根目录（如 /tmp）
        if (parent === tmp || parent === "/tmp") {
          return codegen.outputDir;
        }
        return parent;
      })(),
    };

    try {
      await this.throwIfCancellationRequested(runId);

      // Stage 4.5: 可选差异化功能覆盖（默认空实现；失败绝不阻塞骨架交付）
      let forgeMeta: Record<string, unknown> = {};
      try {
        forgeMeta = await this.applyCustomFeatures({
          spec,
          codegen,
          runId,
          projectId,
        });
      } catch (forgeErr: unknown) {
        console.warn(
          `[BaseExecutor:${this.target}] applyCustomFeatures skipped:`,
          forgeErr instanceof Error ? forgeErr.message : String(forgeErr),
        );
        forgeMeta = {
          featureForge: {
            status: "skipped",
            reason:
              forgeErr instanceof Error
                ? forgeErr.message.slice(0, 300)
                : String(forgeErr).slice(0, 300),
          },
        };
      }
      await this.throwIfCancellationRequested(runId);

      // Stage 5: SQL DDL（优先复用已落盘含自定义表的迁移文件，保证 Storage 与 ZIP 一致）
      state.sqlArtifactPath = await this.generateSQL(runId, spec, codegen.outputDir);

      // Stage 6: 门禁校验
      let gate = await this.runGate(codegen);
      gate = await this.beforeGate(codegen, gate);
      state.gate = gate;
      await this.throwIfCancellationRequested(runId);

      if (await this.isGateFailed(gate)) {
        const msg = this.buildGateFailureMsg(gate);
        await markCodegenRunFailed(runId, msg.slice(0, 4000));
        throw new Error(msg);
      }

      // Stage 7: HTML 预览
      state.previewPath = await this.generatePreview(runId, spec);

      // Stage 8: 打包上传
      const pkg = await this.packageArtifact(runId, codegen, spec);
      state.fileName = pkg.fileName;
      state.artifactPath = pkg.artifactPath;
      state.storageUploaded = pkg.storageUploaded;
      state.storageError = pkg.storageError;
      await this.throwIfCancellationRequested(runId);

      // P1: 三栈产物结构校验（Flutter 含 dart analyze）
      if (state.artifactPath) {
        const verification = await verifyCodegenArtifact(state.artifactPath, this.target);
        if (!verification.ok) {
          const msg = `产物验证失败：${verification.errors.join("; ")}`;
          await markCodegenRunFailed(runId, msg);
          throw new Error(msg);
        }
        state.artifactVerification = verification;
      }

      // 钩子：平台特定后处理
      const extraMeta = {
        ...forgeMeta,
        ...(await this.afterPackaging(state)),
      };
      await this.throwIfCancellationRequested(runId);

      // Stage 9: 标记完成
      await this.completeRun(runId, state, extraMeta);
      // 完成之后的通知等：失败只记日志，不影响已完成的 run
      await this.afterComplete(state).catch((err: unknown) =>
        console.warn("[BaseExecutor] afterComplete:", err instanceof Error ? err.message : String(err)),
      );

      // 返回结果
      return this.buildResult({
        runId,
        fileName: state.fileName,
        artifact_path: state.artifactPath,
        spec_source: built.source,
        displayName: codegen.displayName,
        gate,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : `${this.target} codegen 失败`;
      await markCodegenRunFailed(runId, message).catch((err) => console.warn("[BaseExecutor] markCodegenRunFailed failed:", err));
      await this.onError(err);
      throw err;
    } finally {
      if (state.outputRoot) {
        await fs.rm(state.outputRoot, { recursive: true, force: true }).catch((err) => console.warn("[BaseExecutor] cleanup temp dir failed:", err));
      }
    }
  }

  // ---- 管线阶段方法 ---- //

  /** Stage 0-4：到代码生成为止。之后的阶段由 execute 的 try 兜底 */
  private async prepareRun(projectId: string, runId: string) {
    await this.preFlight(projectId, runId);
    await this.throwIfCancellationRequested(runId);

    const { project, built } = await this.fetchAndResolve(projectId, runId);
    await this.throwIfCancellationRequested(runId);

    const { spec, quality } = this.validateAndAssess(built, runId);
    const codegen = await this.generateCode(spec);
    return { project, built, spec, quality, codegen };
  }

  private async preFlight(projectId: string, runId: string): Promise<void> {
    const { cleanupStaleCodegenRuns } = await import("@/lib/codegen/stale-runs");
    await cleanupStaleCodegenRuns({ projectId }).catch((err) => console.warn("[BaseExecutor] cleanupStaleCodegenRuns failed:", err));
    await markCodegenRunRunning(runId);
  }

  private async throwIfCancellationRequested(runId: string): Promise<void> {
    const run = await getCodegenRun(runId);
    const metadata = (run?.metadata ?? {}) as Record<string, unknown>;
    if (run?.status !== "failed" && metadata.cancelRequested !== true) return;

    const message = "用户已取消代码生成任务";
    await markCodegenRunFailed(runId, message);
    throw new Error(message);
  }

  private async fetchAndResolve(
    projectId: string,
    runId: string,
  ): Promise<{
    project: PipelineState<CodegenGateResult>["project"];
    built: SpecBuildResult;
  }> {
    const { data: row, error } = await getSupabaseAdmin()
      .from("projects")
      .select("id, title, idea, final_report, status, spec_override")
      .eq("id", projectId)
      .single();

    if (error || !row) {
      const msg = "项目不存在";
      await markCodegenRunFailed(runId, msg);
      throw new Error(msg);
    }

    const project = {
      id: row.id as string,
      title: (row.title as string) ?? "未命名",
      idea: row.idea as string | null,
      final_report: row.final_report as string | null,
      spec_override: row.spec_override,
    };

    const built = await resolveSpecForCodegen(project);
    return { project, built };
  }

  private validateAndAssess(
    built: SpecBuildResult,
    runId: string,
  ): { spec: AppSpec; quality: SpecQualityReport } {
    const validation = validateAppSpec(built.spec);
    if (!validation.ok) {
      const msg = `App Spec 校验失败：${validation.errors.join("; ")}`;
      markCodegenRunFailed(runId, msg).catch((err) => console.warn("[BaseExecutor] markCodegenRunFailed (post-validation):", err));
      throw new Error(msg);
    }
    return {
      spec: validation.spec,
      quality: assessSpecQuality(validation.spec),
    };
  }

  private async generateSQL(
    runId: string,
    spec: AppSpec,
    outputDir?: string,
  ): Promise<string | null> {
    try {
      let fullSql: string | null = null;
      if (outputDir) {
        try {
          fullSql = await fs.readFile(
            path.join(outputDir, "supabase", "migrations", "001_create_tables.sql"),
            "utf8",
          );
        } catch {
          fullSql = null;
        }
      }
      if (!fullSql) {
        const { generateCreateTableDDL } = await import(
          "@/lib/app-spec/generate-ddl"
        );
        fullSql = generateCreateTableDDL(spec).fullSql;
      }
      const sqlBuffer = Buffer.from(fullSql, "utf8");
      const { relativePath } = await writeArtifactFile(
        runId,
        "supabase_migration.sql",
        sqlBuffer,
      );
      return relativePath;
    } catch (err: unknown) {
      console.warn(
        `[BaseExecutor:${this.target}] SQL upload skipped:`,
        err,
      );
      return null;
    }
  }

  private async generatePreview(
    runId: string,
    spec: AppSpec,
  ): Promise<string> {
    const previewHtml = generateSpecPreviewHtml(spec);
    return writePreviewHtml(runId, previewHtml);
  }

  private async packageArtifact(
    runId: string,
    codegen: CodegenOutput,
    spec: AppSpec,
  ): Promise<{
    fileName: string;
    artifactPath: string;
    storageUploaded: boolean;
    storageError?: string;
  }> {
    const buffer = await zipDirectory(codegen.outputDir);
    const fileName = this.getFileName(codegen, spec);
    const { relativePath: artifactPath, storageUploaded, storageError } =
      await writeArtifactFile(runId, fileName, buffer);
    return { fileName, artifactPath, storageUploaded, storageError };
  }

  private async completeRun(
    runId: string,
    state: PipelineState<TGate>,
    extraMeta: Record<string, unknown>,
  ): Promise<void> {
    const spec = state.spec;
    const built = state.built;
    const quality = state.quality;

    const gateMeta = await this.buildGateMetadata({
      gate: state.gate,
      specQuality: quality,
    });

    const industryDetection = detectIndustryWithConfidence(
      spec as unknown as Record<string, unknown>,
    );

    const baseMeta: Record<string, unknown> = {
      codegenTarget: this.target,
      ...(state.userId ? { requestedByUserId: state.userId } : {}),
      fileName: state.fileName,
      displayName: state.codegen.displayName,
      industryDetected: industryDetection.industry,
      industryConfidence: industryDetection.confidence,
      industrySource: industryDetection.source,
      ...(industryDetection.matchedKeywords?.length
        ? { industryMatchedKeywords: industryDetection.matchedKeywords }
        : {}),
      ...(isTodoAppSpec(spec) ? { codegenTodoMvp: true } : {}),
      storageUploaded: state.storageUploaded,
      storageMode: state.storageUploaded ? "remote" : "local-fallback",
      ...(state.storageError ? { storageError: state.storageError } : {}),
      previewPath: state.previewPath,
      ...(state.storageUploaded
        ? { storageBucket: getCodegenStorageBucket() }
        : {}),
      ...(state.artifactVerification
        ? { artifactVerified: state.artifactVerification.ok }
        : {}),
      specQualityScore: quality.score,
      specFingerprint: fingerprintAppSpec(spec),
      ...(quality.warnings.length
        ? { specQualityWarnings: quality.warnings.join(" · ") }
        : {}),
      ...(built.warning ? { specWarning: built.warning.slice(0, 500) } : {}),
      ...gateMeta,
      ...extraMeta,
    };

    const hasCompleteWithLock = Object.keys(codegenRuns).includes(
      "completeCodegenRunWithLock",
    );
    if (
      hasCompleteWithLock &&
      typeof codegenRuns.completeCodegenRunWithLock === "function"
    ) {
      await codegenRuns.completeCodegenRunWithLock(runId, {
        artifact_path: state.artifactPath,
        spec_source: built.source,
        metadata: baseMeta,
      });
      return;
    }

    await markCodegenRunCompleted(runId, {
      artifact_path: state.artifactPath,
      spec_source: built.source,
      metadata: baseMeta,
    });
  }

  /** 错误回调 — 子类可覆盖用于 Sentry 上报 */
  protected async onError(err: unknown): Promise<void> {
    try {
      const { captureError, addCodegenBreadcrumb } = await import("@/lib/monitoring");
      addCodegenBreadcrumb({
        category: "codegen",
        message: `${this.target} codegen failed`,
        level: "error",
        data: { target: this.target },
      });
      await captureError(err, {
        component: `BaseCodegenExecutor:${this.target}`,
        target: this.target,
      });
    } catch (reportErr) {
      console.warn(`[BaseExecutor:${this.target}] telemetry report failed:`, reportErr);
    }
  }
}

// ============================================================
// Sync Runner Factory — 所有平台共用
// ============================================================

import type { CodegenRunRow } from "@/lib/codegen/types";

export async function runCodegenSync(
  target: CodegenTarget,
  executor: BaseCodegenExecutor<any>,
  input: { projectId: string; userId?: string },
): Promise<CodegenRunRow & { executionClaimed?: boolean }> {
  const run = await createCodegenRun({
    projectId: input.projectId,
    target,
  });

  if (run.executionClaimed === false) {
    return run;
  }

  await executor.execute({
    projectId: input.projectId,
    runId: run.id,
    userId: input.userId,
  });

  const done = await getCodegenRun(run.id);
  if (!done || done.status !== "completed" || !done.artifact_path) {
    throw new Error(done?.log ?? `${target} 生成未完成`);
  }
  return { ...done, executionClaimed: true };
}
