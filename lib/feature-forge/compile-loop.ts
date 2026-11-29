import { fingerprintAppSpec } from "@/lib/app-spec/spec-fingerprint";
import { generateCustomFeature, repairCustomFeature } from "./generator";
import {
  ForgeSecurityPathError,
  applyFeatureBundleToDir,
  removeFeatureFromDir,
  syncCustomEntitiesDdl,
  writeCustomFeaturesRegistry,
  writeFeatureForgeReport,
} from "./overlay-flutter";
import { planCustomFeatures } from "./planner";
import { validateForgedFeatureBundle } from "./security-guard";
import {
  FEATURE_FORGE_MAX_FEATURES,
  FEATURE_FORGE_MAX_REPAIR_ROUNDS,
  type FeatureForgeItemOutcome,
  type FeatureForgePlannedItem,
  type FeatureForgeReport,
  type ForgeAnalyzer,
  type RunFlutterFeatureForgeInput,
} from "./types";

export function isFeatureForgeEnabled(): boolean {
  return process.env.CODEGEN_FEATURE_FORGE_ENABLED === "1";
}

function summarizeAnalyzeErrors(output: string | undefined): string[] {
  if (!output) return [];
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /\berror\b/i.test(line))
    .slice(0, 8);
}

/**
 * 第 3 步 Flutter 差异化功能主回路：
 *   开关检查 → 编译器存在性守卫 → 规划 → 逐功能生成/安全审查/隔离覆盖/局部修错 → 失败整项丢弃保骨架 → 终检与报告
 */
export async function runFlutterFeatureForge(
  input: RunFlutterFeatureForgeInput
): Promise<FeatureForgeReport> {
  const specFingerprint = fingerprintAppSpec(input.spec);
  const maxFeatures = Math.max(
    1,
    Math.min(input.maxFeatures ?? FEATURE_FORGE_MAX_FEATURES, FEATURE_FORGE_MAX_FEATURES)
  );
  const maxRepairRounds = Math.max(
    0,
    Math.min(
      input.maxRepairRounds ?? FEATURE_FORGE_MAX_REPAIR_ROUNDS,
      FEATURE_FORGE_MAX_REPAIR_ROUNDS
    )
  );

  const enabled = input.enabled ?? isFeatureForgeEnabled();
  if (!enabled) {
    return {
      status: "skipped",
      skipReason: "disabled",
      specFingerprint,
      maxFeatures,
      maxRepairRounds,
      forgedCount: 0,
      droppedCount: 0,
      addedTables: [],
      items: [],
    };
  }

  const analyzer: ForgeAnalyzer | undefined = input.analyzer;
  if (!analyzer) {
    const report: FeatureForgeReport = {
      status: "skipped",
      skipReason: "no_compiler",
      specFingerprint,
      maxFeatures,
      maxRepairRounds,
      forgedCount: 0,
      droppedCount: 0,
      addedTables: [],
      items: [],
    };
    await writeFeatureForgeReport(input.appDir, report);
    return report;
  }

  // 硬前置守卫：在写入任何 LLM 代码前先探测编译器是否真实可用（绝不交付未经编译验证的 LLM 代码）
  const baselineCheck = await analyzer(input.appDir);
  if (baselineCheck.status === "skipped") {
    const report: FeatureForgeReport = {
      status: "skipped",
      skipReason: "no_compiler",
      specFingerprint,
      maxFeatures,
      maxRepairRounds,
      forgedCount: 0,
      droppedCount: 0,
      addedTables: [],
      items: [],
    };
    await writeFeatureForgeReport(input.appDir, report);
    return report;
  }
  if (baselineCheck.status === "failed") {
    const report: FeatureForgeReport = {
      status: "skipped",
      skipReason: "baseline_failed",
      specFingerprint,
      maxFeatures,
      maxRepairRounds,
      forgedCount: 0,
      droppedCount: 0,
      addedTables: [],
      items: [],
    };
    await writeFeatureForgeReport(input.appDir, report);
    return report;
  }

  let plan;
  try {
    plan = await planCustomFeatures({
      spec: input.spec,
      maxFeatures,
      llmCaller: input.llmCaller,
    });
  } catch (err: unknown) {
    const report: FeatureForgeReport = {
      status: "skipped",
      skipReason: "planner_failed",
      specFingerprint,
      maxFeatures,
      maxRepairRounds,
      forgedCount: 0,
      droppedCount: 0,
      addedTables: [],
      items: [
        {
          status: "forged_dropped",
          sourceFlowId: "planner",
          title: "差异功能规划",
          reason: `规划阶段异常，已保底交付骨架：${err instanceof Error ? err.message : String(err)}`,
        },
      ],
    };
    await writeFeatureForgeReport(input.appDir, report);
    return report;
  }

  const outcomes: FeatureForgeItemOutcome[] = [];
  for (const decision of plan.flowDecisions) {
    if (decision.disposition === "covered_by_template") {
      outcomes.push({
        status: "covered_by_template",
        sourceFlowId: decision.flowId,
        title: decision.title,
        reason: decision.reason,
      });
    } else if (decision.disposition === "unsupported_external") {
      outcomes.push({
        status: "unsupported_external",
        sourceFlowId: decision.flowId,
        title: decision.title,
        reason: decision.reason,
      });
    }
  }
  for (const overflow of plan.overflowItems) {
    outcomes.push({
      status: "forged_dropped",
      sourceFlowId: overflow.sourceFlowId,
      title: overflow.title,
      reason: overflow.reason,
    });
  }

  if (plan.items.length === 0) {
    const report: FeatureForgeReport = {
      status: "skipped",
      skipReason: "no_uncovered_flows",
      specFingerprint,
      maxFeatures,
      maxRepairRounds,
      forgedCount: 0,
      droppedCount: 0,
      addedTables: [],
      items: outcomes,
    };
    await writeFeatureForgeReport(input.appDir, report);
    return report;
  }

  const activeItems: FeatureForgePlannedItem[] = [];
  let totalAcceptedFiles = 0;

  // 单功能事务性循环：每个功能独立生成、独立审查、独立编译验证，失败彻底回滚不影响其他功能与骨架
  for (const item of plan.items) {
    let bundle;
    try {
      bundle = await generateCustomFeature({
        spec: input.spec,
        item,
        llmCaller: input.llmCaller,
      });
    } catch (err: unknown) {
      outcomes.push({
        status: "forged_dropped",
        sourceFlowId: item.sourceFlowId,
        title: item.title,
        featureId: item.featureId,
        routePath: item.routePath,
        reason: `代码生成失败，已丢弃并保留骨架：${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    let repairRounds = 0;
    let passed = false;
    let touchedDisk = false;
    let securityPathAborted = false;
    let lastSecurityErrors: string[] = [];
    let lastAnalyzeErrors: string[] = [];
    let lastReason = "";

    for (let attempt = 0; attempt <= maxRepairRounds; attempt++) {
      const security = validateForgedFeatureBundle(bundle, totalAcceptedFiles);
      if (!security.ok) {
        lastSecurityErrors = security.errors;
        lastReason = `未通过白名单安全审查：${security.errors.slice(0, 3).join("; ")}`;

        if (attempt < maxRepairRounds) {
          repairRounds++;
          try {
            const repaired = await repairCustomFeature({
              bundle,
              errorReport: `安全门禁拒绝以下问题：\n${security.errors.join("\n")}`,
              llmCaller: input.llmCaller,
            });
            if (repaired.appliedCount > 0) {
              bundle = repaired.bundle;
              continue;
            }
          } catch {
            /* 进入丢弃分支 */
          }
        }
        break;
      }

      // 安全审查通过后才接触文件系统；符号链接/路径安全异常绝不静默吞掉
      try {
        await removeFeatureFromDir(input.appDir, item.featureId);
        await applyFeatureBundleToDir(input.appDir, bundle);
        touchedDisk = true;
        await writeCustomFeaturesRegistry(input.appDir, [...activeItems, item]);
      } catch (fsErr: unknown) {
        if (fsErr instanceof ForgeSecurityPathError) {
          securityPathAborted = true;
          lastSecurityErrors = [fsErr.message];
          lastReason = `路径安全守卫拒绝：${fsErr.message}`;
          break;
        }
        throw fsErr;
      }

      const analyze = await analyzer(input.appDir);
      if (analyze.status === "passed") {
        passed = true;
        break;
      }

      if (analyze.status === "skipped") {
        // 中途编译器不可用：立刻回滚当前功能
        await removeFeatureFromDir(input.appDir, item.featureId);
        touchedDisk = false;
        await writeCustomFeaturesRegistry(input.appDir, activeItems);
        lastReason = `编译器中途不可用（${analyze.reason ?? "skipped"}），已回滚`;
        break;
      }

      lastAnalyzeErrors = summarizeAnalyzeErrors(analyze.output);
      lastReason = `编译分析未通过：${(lastAnalyzeErrors[0] ?? analyze.reason ?? "dart analyze 报错").slice(0, 200)}`;

      if (attempt < maxRepairRounds && analyze.output) {
        repairRounds++;
        try {
          const repaired = await repairCustomFeature({
            bundle,
            errorReport: analyze.output,
            llmCaller: input.llmCaller,
          });
          if (repaired.appliedCount > 0) {
            bundle = repaired.bundle;
            continue;
          }
        } catch {
          /* 进入回滚丢弃分支 */
        }
      }
      break;
    }

    if (passed) {
      activeItems.push(item);
      totalAcceptedFiles += bundle.files.length;
      outcomes.push({
        status: "forged_passed",
        sourceFlowId: item.sourceFlowId,
        title: item.title,
        featureId: item.featureId,
        routePath: item.routePath,
        files: bundle.files.map((f) => f.relativePath),
        repairRounds,
        reason:
          repairRounds > 0
            ? `已通过安全审查与编译验证（经 ${repairRounds} 轮局部修错）`
            : "已通过安全审查与编译验证",
      });
    } else {
      // 仅对本轮真实写过磁盘且未触发符号链接拒绝的目录执行回滚清理
      if (touchedDisk && !securityPathAborted) {
        await removeFeatureFromDir(input.appDir, item.featureId);
      }
      await writeCustomFeaturesRegistry(input.appDir, activeItems);
      outcomes.push({
        status: "forged_dropped",
        sourceFlowId: item.sourceFlowId,
        title: item.title,
        featureId: item.featureId,
        routePath: item.routePath,
        repairRounds,
        reason: lastReason || "未通过验证，已整项丢弃并保留骨架",
        ...(lastSecurityErrors.length > 0 ? { securityErrors: lastSecurityErrors } : {}),
        ...(lastAnalyzeErrors.length > 0 ? { analyzeErrors: lastAnalyzeErrors } : {}),
      });
    }
  }

  // 最终全工程复核与 DDL 同步：若终检意外失败，全部回滚到纯净骨架
  let addedTables: string[] = [];
  if (activeItems.length > 0) {
    const finalAnalyze = await analyzer(input.appDir);
    if (finalAnalyze.status !== "passed") {
      for (const item of activeItems) {
        await removeFeatureFromDir(input.appDir, item.featureId);
      }
      await writeCustomFeaturesRegistry(input.appDir, []);
      activeItems.length = 0;
      for (const outcome of outcomes) {
        if (outcome.status === "forged_passed") {
          outcome.status = "forged_dropped";
          outcome.reason = "整工程终检未通过，已全部回滚以保底交付骨架";
        }
      }
    } else {
      const ddlSync = await syncCustomEntitiesDdl(input.appDir, input.spec, activeItems);
      addedTables = ddlSync.addedTables;
    }
  }

  const forgedCount = outcomes.filter((o) => o.status === "forged_passed").length;
  const droppedCount = outcomes.filter((o) => o.status === "forged_dropped").length;
  const status: FeatureForgeReport["status"] =
    forgedCount > 0 && droppedCount === 0
      ? "applied"
      : forgedCount > 0 && droppedCount > 0
        ? "partial"
        : "all_dropped";

  const report: FeatureForgeReport = {
    status,
    specFingerprint,
    maxFeatures,
    maxRepairRounds,
    forgedCount,
    droppedCount,
    addedTables,
    items: outcomes,
  };

  await writeFeatureForgeReport(input.appDir, report);
  return report;
}
