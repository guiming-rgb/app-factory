import { NextRequest, NextResponse } from "next/server";

import { fetchProjectWithAccess } from "@/lib/auth/require-project-access";
import { guardProjectCodegenWriteAccess } from "@/lib/auth/project-write-access";
import { getApiUser } from "@/lib/auth/api-user";
import { enforceRateLimit } from "@/lib/auth/rate-limit";
import { enqueueCodegenJob, shouldUseAsyncFlutterCodegen } from "@/lib/codegen/enqueue";
import { findActiveCodegenRuns, type CodegenTarget } from "@/lib/codegen/runs";
import {
  checkProjectCodegenEntitlement,
  recordProjectCodegenUsage,
  type CodegenEntitlement,
} from "@/lib/billing/project-codegen-entitlement";

// 请求里同步跑完整生成或推送，和单平台生成路由一样给足 300 秒；平台中途掐断会留下一直 running 的记录
export const maxDuration = 300;

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ALL_TARGETS: CodegenTarget[] = ["flutter", "wechat", "harmony"];

/**
 * POST: 并行生成三平台代码
 * P1: 代码生成并行化；Phase 3B: 支持写权限守卫、活跃重入免误弹 402 与 Flutter 异步入队
 */
export async function POST(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  const projectId = params.id;

  try {
    const access = await fetchProjectWithAccess(projectId, "id");
    if (!access.ok) return access.response;

    const writeDenied = await guardProjectCodegenWriteAccess(projectId);
    if (writeDenied) return writeDenied;

    const user = await getApiUser();
    const limited = await enforceRateLimit(req, "codegen", user?.id);
    if (limited) return limited;

    const body = await req.json().catch(() => ({}));
    const rawTargets = (Array.isArray(body.targets) ? body.targets : ALL_TARGETS) as CodegenTarget[];
    if (
      rawTargets.length === 0 ||
      rawTargets.some((target) => !ALL_TARGETS.includes(target))
    ) {
      return NextResponse.json({ error: "targets 包含不支持的平台" }, { status: 400 });
    }
    const targets = [...new Set(rawTargets)];

    // 活跃重入免检 402 仅针对已存在活跃 run 的平台；仅对需新建的平台数校验剩余配额
    const activeMap = await findActiveCodegenRuns(projectId, targets);
    const targetsToCreate = targets.filter((t) => !activeMap[t]);
    let entitlement: CodegenEntitlement | null = null;

    if (targetsToCreate.length > 0) {
      entitlement = await checkProjectCodegenEntitlement(
        projectId,
        targetsToCreate.length,
      );
      if (!entitlement.allowed) {
        return NextResponse.json({ error: entitlement.reason }, { status: 402 });
      }
    } else {
      const existingRuns = targets.map((t) => ({
        target: t,
        ok: true as const,
        runId: activeMap[t]!.id,
        status: activeMap[t]!.status,
      }));
      return NextResponse.json(
        {
          ok: true,
          runs: existingRuns,
          active: true,
          message: "所选平台已有生成任务进行中，未重复启动 executor",
        },
        { status: 202 },
      );
    }

    const useAsyncFlutter =
      targetsToCreate.includes("flutter") && (await shouldUseAsyncFlutterCodegen());

    // 并行执行（已有活跃 run 直接返回；异步 Flutter 走 enqueueCodegenJob，其余走同步执行器）
    const results = await Promise.allSettled(
      targets.map(async (target) => {
        try {
          if (activeMap[target]) {
            return {
              target,
              ok: true,
              runId: activeMap[target]!.id,
              status: activeMap[target]!.status,
              claimed: false,
            };
          }
          if (target === "flutter") {
            if (useAsyncFlutter) {
              const queued = await enqueueCodegenJob({
                projectId,
                target: "flutter",
                userId: user?.id,
                entitlement: entitlement ?? undefined,
              });
              return { target, ok: true, runId: queued.id, status: queued.status, claimed: false };
            }
            const { runFlutterCodegenSync } = await import("@/lib/codegen/run-flutter-sync");
            const result = await runFlutterCodegenSync({ projectId, userId: user?.id });
            return {
              target,
              ok: true,
              runId: result.id,
              status: result.status,
              claimed: result.executionClaimed !== false,
            };
          } else if (target === "wechat") {
            const { runWechatCodegenSync } = await import("@/lib/codegen/run-wechat-sync");
            const result = await runWechatCodegenSync({ projectId, userId: user?.id });
            return {
              target,
              ok: true,
              runId: result.id,
              status: result.status,
              claimed: result.executionClaimed !== false,
            };
          } else {
            const { runHarmonyCodegenSync } = await import("@/lib/codegen/run-harmony-sync");
            const result = await runHarmonyCodegenSync({ projectId, userId: user?.id });
            return {
              target,
              ok: true,
              runId: result.id,
              status: result.status,
              claimed: result.executionClaimed !== false,
            };
          }
        } catch (err: unknown) {
          return { target, ok: false, error: err instanceof Error ? err.message : "生成失败" };
        }
      })
    );

    const ok = results.every((r) => r.status === "fulfilled" && r.value.ok);
    const errors = results
      .filter((r) => r.status === "rejected" || !r.value.ok)
      .map((r) => r.status === "rejected" ? { target: "unknown", error: String(r.reason) } : { target: r.value.target, error: r.value.error ?? "unknown" });
    const rawRuns = results.flatMap((result) =>
      result.status === "fulfilled" && result.value.ok ? [result.value] : [],
    );
    const runs = rawRuns.map(({ target, ok: runOk, runId, status }) => ({
      target,
      ok: runOk,
      runId,
      status,
    }));
    const hasActive = rawRuns.some(
      (run) => run.status === "queued" || run.status === "running",
    );
    const billableRunItems = rawRuns.filter(
      (run) =>
        run.claimed !== false &&
        run.status === "completed",
    );
    const billableRunIds = billableRunItems
      .map((run) => run.runId)
      .filter((id): id is string => typeof id === "string" && id.trim().length > 0);
    if (entitlement && billableRunItems.length > 0) {
      await recordProjectCodegenUsage(
        entitlement,
        billableRunItems.length,
        billableRunIds.length === billableRunItems.length
          ? billableRunIds
          : undefined,
      );
    }

    return NextResponse.json(
      {
        ok,
        runs,
        active: hasActive,
        message: hasActive
          ? "部分平台已转入后台异步生成，页面将自动刷新进度"
          : undefined,
        errors: errors.length ? errors : undefined,
      },
      { status: hasActive && ok ? 202 : 200 },
    );
  } catch (err: unknown) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "并行生成失败" }, { status: 500 });
  }
}
