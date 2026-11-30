import { spawnSync } from "child_process";
import path from "path";
import { buildCleanToolEnv } from "@/lib/codegen/verify-artifact";
import { runDockerFlutterAnalyze } from "@/lib/sandbox/docker-analyze";
import type { ForgeAnalyzeResult, ForgeAnalyzer } from "./types";

export { isFeatureForgeEnabled, runFlutterFeatureForge } from "./compile-loop";
export { planCustomFeatures, collectCandidateFlows } from "./planner";
export { generateCustomFeature, repairCustomFeature } from "./generator";
export * from "./cache";
export * from "./stage-store";
export {
  FEATURE_FORGE_MAX_FEATURES,
  FEATURE_FORGE_MAX_FILES_PER_FEATURE,
  FEATURE_FORGE_MAX_TOTAL_FILES,
  FEATURE_FORGE_MAX_REPAIR_ROUNDS,
} from "./types";
export {
  validateForgedFeatureBundle,
  validateSingleForgedFile,
  validateFeatureFilePath,
  validateDartImports,
  lexDartSource,
  findEmptyEventHandlers,
  sanitizeCustomEntities,
  SQL_RESERVED_IDENTIFIERS,
  ALLOWED_PACKAGE_IMPORTS,
  ALLOWED_MATERIAL_ICONS,
} from "./security-guard";
export {
  ForgeSecurityPathError,
  applyFeatureBundleToDir,
  removeFeatureFromDir,
  renderFeatureForgeReportMarkdown,
  writeFeatureForgeReport,
  writeCustomFeaturesRegistry,
  syncCustomEntitiesDdl,
} from "./overlay-flutter";
export type {
  FeatureForgeCustomEntity,
  FeatureForgePlan,
  FeatureForgePlannedItem,
  FeatureForgeReport,
  FeatureForgeItemOutcome,
  FeatureForgeSkipReason,
  ForgedFeatureBundle,
  ForgedFile,
  ForgeAnalyzeResult,
  ForgeAnalyzer,
  ForgeLlmCaller,
  RunFlutterFeatureForgeInput,
} from "./types";

/**
 * 默认 Flutter 静态分析适配器（只编译分析，绝不执行不可信 Dart 代码）：
 * 优先走现有 Docker 沙箱分析；无 Docker 时尝试本机 dart analyze（若已 pub get）；
 * 两者均不可用时返回 skipped，触发 Feature Forge 硬守卫自动跳过并保底交付骨架。
 */
export const defaultFlutterForgeAnalyzer: ForgeAnalyzer = async (
  appDir: string
): Promise<ForgeAnalyzeResult> => {
  const docker = runDockerFlutterAnalyze({ outDir: appDir });
  if (docker.status === "passed" || docker.status === "failed") {
    return {
      status: docker.status,
      output: docker.output,
      reason: docker.reason,
    };
  }

  // 本机有 dart 且未禁用本地分析时，先 offline pub get 再跑 dart analyze（强制剥离宿主机密钥环境）
  const cleanEnv = buildCleanToolEnv();
  const dartCheck = spawnSync("dart", ["--version"], {
    encoding: "utf8",
    timeout: 15_000,
    env: cleanEnv,
  });
  if (dartCheck.status !== 0) {
    return {
      status: "skipped",
      reason: docker.reason ?? "未检测到可用的 Docker 或 Dart 编译器",
    };
  }

  const { existsSync } = await import("fs");
  const hasLockfile = existsSync(path.join(appDir, "pubspec.lock"));
  const opts = { cwd: appDir, encoding: "utf8" as const, timeout: 120_000, env: cleanEnv };
  const pubArgs = hasLockfile
    ? ["pub", "get", "--offline", "--enforce-lockfile"]
    : ["pub", "get", "--offline"];
  const pub = spawnSync("dart", pubArgs, opts);
  if (pub.status !== 0) {
    return {
      status: "skipped",
      reason: `本地依赖未就绪（dart pub get --offline 失败）：${(pub.stderr || pub.stdout || "").slice(-200)}`,
    };
  }

  const analyze = spawnSync("dart", ["analyze", "--no-fatal-warnings"], opts);
  const output = `${analyze.stdout ?? ""}\n${analyze.stderr ?? ""}`.trim();
  if (analyze.status === 0) {
    return { status: "passed", output };
  }
  return {
    status: "failed",
    output: output.slice(-4000),
    reason: "dart analyze 发现错误",
  };
};
