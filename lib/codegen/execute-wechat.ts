// ============================================================
// 微信小程序代码生成执行器 — 继承 BaseCodegenExecutor
//
// 平台特有：小程序结构校验 + 编译门禁
// ============================================================

import type { AppSpec } from "@/lib/app-spec/types";
import type { CodegenOutput, CodegenGateResult, GateMetadataContext } from "@/lib/codegen/base-executor";
import { BaseCodegenExecutor, runCodegenSync } from "@/lib/codegen/base-executor";

// ============================================================
// WeChat Gate 类型
// ============================================================

export interface WechatGateResult extends CodegenGateResult {
  status: "passed" | "failed" | "skipped";
  structure: { status: string };
  compile: {
    status: string;
    wxmlFiles?: number;
    wxssFiles?: number;
  };
  reason?: string;
  output?: string;
  autoRepair?: { repairedFiles: number };
}

// ============================================================
// WechatExecutor
// ============================================================

export class WechatExecutor extends BaseCodegenExecutor<WechatGateResult> {
  readonly target = "wechat" as const;

  async generateCode(spec: AppSpec): Promise<CodegenOutput> {
    const { generateWechatProject } = await import(
      "@/lib/wechat-codegen/generate"
    );
    const result = await generateWechatProject(spec);
    return {
      outputDir: result.outputDir,
      appName: result.appName,
      displayName: result.displayName,
    };
  }

  getFileName(output: CodegenOutput): string {
    return `${output.appName}-wechat.zip`;
  }

  async runGate(output: CodegenOutput): Promise<WechatGateResult> {
    const { runWechatFullBuildValidate } = await import(
      "@/lib/sandbox/wechat-build"
    ) as {
      runWechatFullBuildValidate: (opts: { appDir: string }) => WechatGateResult;
    };
    return runWechatFullBuildValidate({ appDir: output.outputDir });
  }

  async beforeGate(
    output: CodegenOutput,
    gate: WechatGateResult,
  ): Promise<WechatGateResult> {
    if (gate.status !== "failed" && gate.compile.status !== "failed") return gate;
    const { repairWechatProject } = await import(
      "@/lib/codegen/repair-platform-project"
    );
    let repairedFiles = 0;
    try {
      repairedFiles = await repairWechatProject(output.outputDir);
    } catch {
      return gate;
    }
    if (repairedFiles === 0) return gate;
    const retried = await this.runGate(output);
    return { ...retried, autoRepair: { repairedFiles } };
  }

  async isGateFailed(gate: WechatGateResult): Promise<boolean> {
    const { shouldFailCodegenOnWechatBuild } = await import(
      "@/lib/sandbox/wechat-build"
    ) as {
      shouldFailCodegenOnWechatBuild: (g: WechatGateResult) => boolean;
    };
    return shouldFailCodegenOnWechatBuild(gate);
  }

  buildGateMetadata(
    ctx: GateMetadataContext & { gate: WechatGateResult },
  ): Record<string, unknown> {
    const g = ctx.gate;
    const compileSkipped = g.compile.status === "skipped";
    return {
      buildStatus: compileSkipped ? "skipped" : g.status,
      structureStatus: g.structure.status,
      compileStatus: g.compile.status,
      ...(g.reason || compileSkipped
        ? {
            buildReason: (
              g.reason ?? "compile skipped; structure-only validation"
            ).slice(0, 200),
          }
        : {}),
      ...(g.output ? { buildOutput: g.output.slice(0, 1500) } : {}),
      ...(g.compile.wxmlFiles != null
        ? { compileWxmlFiles: g.compile.wxmlFiles }
        : {}),
      ...(g.compile.wxssFiles != null
        ? { compileWxssFiles: g.compile.wxssFiles }
        : {}),
      ...(g.autoRepair
        ? { autoRepairFiles: g.autoRepair.repairedFiles }
        : {}),
    };
  }

  buildGateFailureMsg(gate: WechatGateResult): string {
    return `小程序编译门禁未通过：${gate.output?.slice(-3000) ?? gate.reason ?? "unknown"}`;
  }

  buildResult(input: {
    runId: string;
    fileName: string;
    artifact_path: string;
    spec_source: string;
    displayName: string;
    gate: WechatGateResult;
  }): WechatCodegenExecuteResult {
    return {
      runId: input.runId,
      fileName: input.fileName,
      artifact_path: input.artifact_path,
      spec_source: input.spec_source,
      displayName: input.displayName,
      build: input.gate,
    };
  }

  protected async onError(err: unknown): Promise<void> {
    try {
      const { captureError } = await import("@/lib/monitoring");
      await captureError(err, {
        component: "WechatExecutor",
        target: "wechat",
      });
    } catch (reportErr) {
      console.warn("[WechatExecutor] telemetry report failed:", reportErr);
    }
  }
}

export type WechatCodegenExecuteResult = {
  runId: string;
  fileName: string;
  artifact_path: string;
  spec_source: string;
  displayName: string;
  build: WechatGateResult;
};

// ============================================================
// 导出 — 兼容旧 API
// ============================================================

const wechatExecutor = new WechatExecutor();

/** @deprecated 使用 WechatExecutor.execute() 替代 */
export async function executeWechatCodegen(input: {
  projectId: string;
  runId: string;
  userId?: string;
}): Promise<WechatCodegenExecuteResult> {
  return wechatExecutor.execute(input) as Promise<WechatCodegenExecuteResult>;
}

/** 同步微信生成（兼容旧 API） */
export async function runWechatCodegenSync(input: {
  projectId: string;
  userId?: string;
}) {
  return runCodegenSync("wechat", wechatExecutor, input);
}
