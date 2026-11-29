// ============================================================
// 鸿蒙 ArkTS 代码生成执行器 — 继承 BaseCodegenExecutor
//
// 平台特有：鸿蒙结构校验门禁 + bundleName / screenCount
// ============================================================

import type { AppSpec } from "@/lib/app-spec/types";
import type { CodegenOutput, CodegenGateResult, GateMetadataContext } from "@/lib/codegen/base-executor";
import { BaseCodegenExecutor, runCodegenSync } from "@/lib/codegen/base-executor";

// ============================================================
// Harmony Gate 类型
// ============================================================

export interface HarmonyGateResult extends CodegenGateResult {
  status: "passed" | "failed";
  structure: {
    status: "passed" | "failed" | "skipped";
    reason?: string;
    filesChecked?: number;
  };
  build: {
    status: "passed" | "failed" | "skipped";
    reason?: string;
    output?: string;
    artifactPath?: string;
  };
  reason?: string;
  output?: string;
  autoRepair?: { repairedFiles: number };
}

// ============================================================
// HarmonyExecutor
// ============================================================

export class HarmonyExecutor extends BaseCodegenExecutor<HarmonyGateResult> {
  readonly target = "harmony" as const;

  async generateCode(spec: AppSpec): Promise<CodegenOutput> {
    const { generateHarmonyProject } = await import(
      "@/lib/harmony-codegen/generate"
    );
    const result = await generateHarmonyProject(spec);
    return {
      outputDir: result.outputDir,
      appName: result.appName,
      displayName: result.displayName,
      bundleName: result.bundleName as string,
      screenCount: result.screenCount as number,
    };
  }

  getFileName(output: CodegenOutput): string {
    const bundle = (output as { bundleName?: string }).bundleName;
    return `${bundle || output.appName}-harmony.zip`;
  }

  async runGate(output: CodegenOutput): Promise<HarmonyGateResult> {
    const { runHarmonyStructureValidate } = await import(
      "@/lib/sandbox/harmony-structure"
    );
    const structure = runHarmonyStructureValidate({ appDir: output.outputDir });
    if (structure.status === "failed") {
      return {
        status: "failed",
        structure,
        build: {
          status: "skipped",
          reason: "结构校验未通过，未执行 HAP 构建",
        },
        reason: structure.reason,
      };
    }

    const { runHarmonyHapBuild } = await import("@/lib/sandbox/harmony-build");
    const build = runHarmonyHapBuild({ appDir: output.outputDir });
    return {
      status: build.status === "failed" ? "failed" : "passed",
      structure,
      build,
      reason: build.reason,
      output: build.output,
    };
  }

  async beforeGate(
    output: CodegenOutput,
    gate: HarmonyGateResult,
  ): Promise<HarmonyGateResult> {
    if (gate.status !== "failed") return gate;
    const { repairHarmonyProject } = await import(
      "@/lib/codegen/repair-platform-project"
    );
    let repairedFiles = 0;
    try {
      const fs = await import("fs/promises");
      await fs.access(output.outputDir);
      repairedFiles = await repairHarmonyProject(output.outputDir);
    } catch {
      return gate;
    }
    if (repairedFiles === 0) return gate;
    const retried = await this.runGate(output);
    return { ...retried, autoRepair: { repairedFiles } };
  }

  async isGateFailed(gate: HarmonyGateResult): Promise<boolean> {
    const { shouldFailCodegenOnHarmonyStructure } = await import(
      "@/lib/sandbox/harmony-structure"
    ) as {
      shouldFailCodegenOnHarmonyStructure: (s: HarmonyGateResult) => boolean;
    };
    return shouldFailCodegenOnHarmonyStructure(gate);
  }

  buildGateMetadata(
    ctx: GateMetadataContext & { gate: HarmonyGateResult },
  ): Record<string, unknown> {
    const structure: HarmonyGateResult["structure"] = ctx.gate.structure ?? {
      status: ctx.gate.status,
      reason: ctx.gate.reason,
    };
    const build: HarmonyGateResult["build"] = ctx.gate.build ?? {
      status: "skipped" as const,
      reason: "structure-only validation; compile/build skipped",
    };
    return {
      buildStatus: build.status,
      structureStatus: structure.status,
      analyzeEnvironment:
        build.status === "skipped"
          ? "harmony-structure-only"
          : "harmony-hvigor",
      ...(build.reason
        ? { buildReason: build.reason.slice(0, 200) }
        : {}),
      ...(build.output
        ? { buildOutput: build.output.slice(0, 1500) }
        : {}),
      ...(build.artifactPath
        ? { hapArtifactPath: build.artifactPath }
        : {}),
      ...(ctx.gate.autoRepair
        ? { autoRepairFiles: ctx.gate.autoRepair.repairedFiles }
        : {}),
    };
  }

  buildGateFailureMsg(gate: HarmonyGateResult): string {
    const gateName = gate.structure?.status === "failed" ? "结构门禁" : "构建门禁";
    return `鸿蒙${gateName}未通过：${gate.output?.slice(-3000) ?? gate.reason ?? "unknown"}`;
  }

  buildResult(input: {
    runId: string;
    fileName: string;
    artifact_path: string;
    spec_source: string;
    displayName: string;
    gate: HarmonyGateResult;
  }): HarmonyCodegenExecuteResult {
    return {
      runId: input.runId,
      fileName: input.fileName,
      artifact_path: input.artifact_path,
      spec_source: input.spec_source,
      displayName: input.displayName,
      structure: input.gate,
    };
  }

  protected async onError(err: unknown): Promise<void> {
    try {
      const { captureError } = await import("@/lib/monitoring");
      await captureError(err, {
        component: "HarmonyExecutor",
        target: "harmony",
      });
    } catch (reportErr) {
      console.warn("[HarmonyExecutor] telemetry report failed:", reportErr);
    }
  }
}

export type HarmonyCodegenExecuteResult = {
  runId: string;
  fileName: string;
  artifact_path: string;
  spec_source: string;
  displayName: string;
  structure: HarmonyGateResult;
};

// ============================================================
// 导出 — 兼容旧 API
// ============================================================

const harmonyExecutor = new HarmonyExecutor();

/** @deprecated 使用 HarmonyExecutor.execute() 替代 */
export async function executeHarmonyCodegen(input: {
  projectId: string;
  runId: string;
  userId?: string;
}): Promise<HarmonyCodegenExecuteResult> {
  return harmonyExecutor.execute(input) as Promise<HarmonyCodegenExecuteResult>;
}

/** 同步鸿蒙生成（兼容旧 API） */
export async function runHarmonyCodegenSync(input: {
  projectId: string;
  userId?: string;
}) {
  return runCodegenSync("harmony", harmonyExecutor, input);
}
