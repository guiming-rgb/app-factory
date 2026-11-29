import { NextRequest, NextResponse } from "next/server";

import { getApiUser } from "@/lib/auth/api-user";
import { guardProjectCodegenWriteAccess } from "@/lib/auth/project-write-access";
import { enqueueCodegenJob, shouldUseAsyncFlutterCodegen } from "@/lib/codegen/enqueue";
import { runFlutterCodegenSync } from "@/lib/codegen/run-flutter-sync";
import { findActiveCodegenRuns } from "@/lib/codegen/runs";
import { enforceRateLimit } from "@/lib/auth/rate-limit";
import { guardProjectAccess } from "@/lib/auth/require-project-access";
import {
  checkProjectCodegenEntitlement,
  recordProjectCodegenUsage,
} from "@/lib/billing/project-codegen-entitlement";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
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
  const writeDenied = await guardProjectCodegenWriteAccess(projectId);
  if (writeDenied) {
    return writeDenied;
  }

  try {
    const user = await getApiUser();
    const limited = await enforceRateLimit(req, "codegen", user?.id);
    if (limited) {
      return limited;
    }

    // 幂等重入优先于配额检查：若当前已有进行中的 Flutter 任务直接返回 202，避免刷新重入误弹 402
    const activeMap = await findActiveCodegenRuns(projectId, ["flutter"]);
    if (activeMap.flutter) {
      return NextResponse.json(
        {
          success: true,
          mode:
            (activeMap.flutter.metadata as { executionMode?: string } | null)
              ?.executionMode === "inngest"
              ? "async"
              : "sync",
          target: "flutter",
          runId: activeMap.flutter.id,
          status: activeMap.flutter.status,
          message: "已有 Flutter 生成任务进行中，本次请求未重复启动 executor",
        },
        { status: 202 }
      );
    }

    const entitlement = await checkProjectCodegenEntitlement(projectId, 1);
    if (!entitlement.allowed) {
      return NextResponse.json({ error: entitlement.reason }, { status: 402 });
    }

    // 双模式路由：启用且 Inngest 就绪时走 Phase 3B 4 步异步流水线（终态幂等记账），否则保持同步兼容
    if (await shouldUseAsyncFlutterCodegen()) {
      const run = await enqueueCodegenJob({
        projectId,
        target: "flutter",
        userId: user?.id,
        entitlement,
      });
      return NextResponse.json(
        {
          success: true,
          mode: "async",
          target: "flutter",
          runId: run.id,
          status: run.status,
          message: run.executionClaimed
            ? "Flutter 后台异步生成已入队，页面将自动刷新进度"
            : "已有 Flutter 生成任务进行中，本次请求未重复启动 executor",
        },
        { status: 202 }
      );
    }

    const run = await runFlutterCodegenSync({
      projectId,
      userId: user?.id
    });

    const gha = (
      run.metadata as { desktopGha?: { status?: string; message?: string } } | null
    )?.desktopGha;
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
    const message =
      active
        ? "已有 Flutter 生成任务进行中，本次请求未重复启动 executor"
        : gha?.status === "queued" || gha?.status === "running"
        ? "Flutter 源码 ZIP 已就绪；Mac/Win 可双击包由 GitHub Actions 构建中（页面自动刷新）"
        : gha?.status === "completed"
          ? "Flutter 与 Mac/Win 可双击包均已就绪"
          : gha?.status === "failed"
            ? (gha.message ??
              "Flutter 源码 ZIP 已就绪；桌面包构建失败，见 Actions 或日志")
            : "Flutter 源码 ZIP 已就绪";

    return NextResponse.json({
      success: true,
      mode: "sync",
      target: "flutter",
      runId: run.id,
      status: run.status,
      message
    }, { status: active ? 202 : 200 });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "启动 Flutter codegen 失败";
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
