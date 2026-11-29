import { NextRequest, NextResponse } from "next/server";

import { getApiUser } from "@/lib/auth/api-user";
import { guardProjectWriteAccess } from "@/lib/auth/project-write-access";
import { runHarmonyCodegenSync } from "@/lib/codegen/run-harmony-sync";
import { findActiveCodegenRuns } from "@/lib/codegen/runs";
import { enforceRateLimit } from "@/lib/auth/rate-limit";
import { guardProjectAccess } from "@/lib/auth/require-project-access";
import {
  checkProjectCodegenEntitlement,
  recordProjectCodegenUsage,
} from "@/lib/billing/project-codegen-entitlement";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** 与 flutter/wechat 同步 ZIP 一致，避免 Vercel 默认超时截断 */
export const maxDuration = 300;

export async function POST(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  const projectId = params.id;

  const denied = await guardProjectAccess(projectId);
  if (denied) {
    return denied;
  }
  const writeDenied = await guardProjectWriteAccess(projectId);
  if (writeDenied) {
    return writeDenied;
  }

  try {
    const user = await getApiUser();
    const limited = await enforceRateLimit(req, "codegen", user?.id);
    if (limited) {
      return limited;
    }

    const activeMap = await findActiveCodegenRuns(projectId, ["harmony"]);
    if (activeMap.harmony) {
      return NextResponse.json(
        {
          success: true,
          mode: "sync",
          target: "harmony",
          runId: activeMap.harmony.id,
          status: activeMap.harmony.status,
          message: "已有鸿蒙生成任务进行中，本次请求未重复启动 executor",
        },
        { status: 202 },
      );
    }

    const entitlement = await checkProjectCodegenEntitlement(projectId);
    if (!entitlement.allowed) {
      return NextResponse.json({ error: entitlement.reason }, { status: 402 });
    }

    const run = await runHarmonyCodegenSync({ projectId, userId: user?.id });
    const active =
      run.executionClaimed === false ||
      run.status === "queued" ||
      run.status === "running";
    if (!active && run.status === "completed") {
      await recordProjectCodegenUsage(
        entitlement,
        1,
        typeof run.id === "string" && run.id.trim().length > 0 ? [run.id] : undefined,
      );
    }

    return NextResponse.json({
      success: true,
      mode: "sync",
      target: "harmony",
      runId: run.id,
      status: run.status,
      message: active
        ? "已有鸿蒙生成任务进行中，本次请求未重复启动 executor"
        : "鸿蒙 codegen 已完成（同步生成，无需 Inngest 队列）"
    }, { status: active ? 202 : 200 });
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : "启动鸿蒙 codegen 失败";
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
