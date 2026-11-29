import type { NextResponse } from "next/server";
import type { SpecBuildResult } from "@/lib/app-spec/from-report";
import { guardProjectWriteAccess } from "@/lib/auth/project-write-access";
import {
  recordProjectCodegenUsage,
  requireCodegenEntitlement,
} from "@/lib/billing/project-codegen-entitlement";
import { fingerprintAppSpec } from "@/lib/app-spec/spec-fingerprint";
import {
  tryReadLatestCompletedArtifact,
  type LatestCompletedArtifact,
} from "@/lib/codegen/latest-artifact";
import type { CodegenRunRow, CodegenTarget } from "@/lib/codegen/types";

type EffectiveArtifactResult =
  | {
      status: "ready";
      cache: "hit" | "fresh";
      artifact: LatestCompletedArtifact;
    }
  | {
      status: "active";
      run: CodegenRunRow;
    }
  | {
      status: "denied";
      response: NextResponse;
    };

async function runTarget(
  target: CodegenTarget,
  projectId: string,
  userId?: string,
): Promise<CodegenRunRow & { executionClaimed?: boolean }> {
  if (target === "flutter") {
    const { runFlutterCodegenSync } = await import("./run-flutter-sync");
    return runFlutterCodegenSync({ projectId, userId });
  }
  if (target === "wechat") {
    const { runWechatCodegenSync } = await import("./run-wechat-sync");
    return runWechatCodegenSync({ projectId, userId });
  }
  const { runHarmonyCodegenSync } = await import("./run-harmony-sync");
  return runHarmonyCodegenSync({ projectId, userId });
}

/**
 * 只复用与 effective spec 指纹一致的 completed artifact。
 * 未命中时必须先校验写权限（防止 viewer 借下载接口触发消耗配额的新生成），再经过完整 executor；
 * 并发已有 active run 时不重入也不重复扣费。
 */
export async function ensureEffectiveCodegenArtifact(input: {
  projectId: string;
  target: CodegenTarget;
  built: SpecBuildResult;
  userId?: string;
}): Promise<EffectiveArtifactResult> {
  const specFingerprint = fingerprintAppSpec(input.built.spec);
  const cached = await tryReadLatestCompletedArtifact({
    projectId: input.projectId,
    target: input.target,
    specFingerprint,
  });
  if (cached) {
    return { status: "ready", cache: "hit", artifact: cached };
  }

  const writeDenied = await guardProjectWriteAccess(input.projectId);
  if (writeDenied) {
    return { status: "denied", response: writeDenied };
  }

  const entitlement = await requireCodegenEntitlement(input.projectId);
  const run = await runTarget(input.target, input.projectId, input.userId);
  if (run.executionClaimed === false || run.status === "queued" || run.status === "running") {
    return { status: "active", run };
  }
  if (run.status === "completed") {
    await recordProjectCodegenUsage(
      entitlement,
      1,
      typeof run.id === "string" && run.id.trim().length > 0 ? [run.id] : undefined,
    );
  }

  const generated = await tryReadLatestCompletedArtifact({
    projectId: input.projectId,
    target: input.target,
    specFingerprint,
  });
  if (!generated) {
    throw new Error(
      "生成已结束，但产物与当前 effective spec 不一致；请重新生成后再下载",
    );
  }
  return { status: "ready", cache: "fresh", artifact: generated };
}
