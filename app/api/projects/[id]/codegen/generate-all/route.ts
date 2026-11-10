import { NextRequest, NextResponse } from "next/server";

import { fetchProjectWithAccess } from "@/lib/auth/require-project-access";
import { getApiUser } from "@/lib/auth/api-user";
import { enforceRateLimit } from "@/lib/auth/rate-limit";
import { type CodegenTarget } from "@/lib/codegen/runs";
import {
  checkProjectCodegenEntitlement,
  recordProjectCodegenUsage,
} from "@/lib/billing/project-codegen-entitlement";

// 请求里同步跑完整生成或推送，和单平台生成路由一样给足 300 秒；平台中途掐断会留下一直 running 的记录
export const maxDuration = 300;

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ALL_TARGETS: CodegenTarget[] = ["flutter", "wechat", "harmony"];

/**
 * POST: 并行生成三平台代码
 * P1: 代码生成并行化
 */
export async function POST(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  const projectId = params.id;

  try {
    const access = await fetchProjectWithAccess(projectId, "id");
    if (!access.ok) return access.response;

    const user = await getApiUser();
    const limited = await enforceRateLimit(req, "codegen", user?.id);
    if (limited) return limited;

    const body = await req.json().catch(() => ({}));
    const targets = (Array.isArray(body.targets) ? body.targets : ALL_TARGETS) as CodegenTarget[];
    if (
      targets.length === 0 ||
      targets.some((target) => !ALL_TARGETS.includes(target))
    ) {
      return NextResponse.json({ error: "targets 包含不支持的平台" }, { status: 400 });
    }
    const entitlement = await checkProjectCodegenEntitlement(
      projectId,
      targets.length,
    );
    if (!entitlement.allowed) {
      return NextResponse.json({ error: entitlement.reason }, { status: 402 });
    }

    // 并行执行（各同步执行器内部自行创建 codegen_run）
    const results = await Promise.allSettled(
      targets.map(async (target) => {
        try {
          if (target === "flutter") {
            const { runFlutterCodegenSync } = await import("@/lib/codegen/run-flutter-sync");
            const result = await runFlutterCodegenSync({ projectId, userId: user?.id });
            return { target, ok: true, runId: result.id, status: result.status };
          } else if (target === "wechat") {
            const { runWechatCodegenSync } = await import("@/lib/codegen/run-wechat-sync");
            const result = await runWechatCodegenSync({ projectId, userId: user?.id });
            return { target, ok: true, runId: result.id, status: result.status };
          } else {
            const { runHarmonyCodegenSync } = await import("@/lib/codegen/run-harmony-sync");
            const result = await runHarmonyCodegenSync({ projectId, userId: user?.id });
            return { target, ok: true, runId: result.id, status: result.status };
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
    const runs = results.flatMap((result) =>
      result.status === "fulfilled" && result.value.ok ? [result.value] : [],
    );
    const hasActive = runs.some(
      (run) => run.status === "queued" || run.status === "running",
    );
    const billableRuns = runs.filter(
      (run) => run.status !== "queued" && run.status !== "running",
    ).length;
    await recordProjectCodegenUsage(entitlement, billableRuns);

    return NextResponse.json(
      {
        ok,
        runs,
        active: hasActive,
        message: hasActive
          ? "部分平台已有生成任务进行中，未重复启动 executor"
          : undefined,
        errors: errors.length ? errors : undefined,
      },
      { status: hasActive && ok ? 202 : 200 },
    );
  } catch (err: unknown) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "并行生成失败" }, { status: 500 });
  }
}
