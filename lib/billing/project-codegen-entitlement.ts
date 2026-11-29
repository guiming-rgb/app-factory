import { getUserQuota, incrementUsage } from "@/lib/auth/quota";
import { getSupabaseAdmin } from "@/lib/supabase";
import { checkUsageLimit, recordUsage } from "./usage";

export type CodegenEntitlement = {
  allowed: boolean;
  workspaceId: string | null;
  ownerId: string | null;
  activeRuns?: number;
  reason?: string;
};

export class CodegenQuotaError extends Error {}

/**
 * 统计同计费主体（工作区或个人名下全部非工作区项目）当前正在排队/运行中的 codegen_runs 总数，
 * 防止免费/受限额度通过多项目并发点击绕过配额上限（闭环 P3B-5）。
 */
async function countActiveCodegenRunsForScope(
  workspaceId: string | null,
  ownerId: string | null,
): Promise<number> {
  if (!workspaceId && !ownerId) return 0;

  const supabase = getSupabaseAdmin();
  const projBase = supabase.from("projects").select("id");
  if (!projBase || typeof (projBase as { eq?: unknown }).eq !== "function") {
    return 0;
  }

  let projQuery: unknown;
  if (workspaceId) {
    projQuery = projBase.eq("workspace_id", workspaceId);
  } else {
    const byOwner = projBase.eq("owner_id", ownerId!);
    if (typeof (byOwner as { is?: unknown }).is !== "function") {
      // 兼容不实现 .is/.in 的最小单测桩，绝不吞掉真实 DB 错误
      return 0;
    }
    projQuery = (byOwner as { is: (col: string, val: null) => unknown }).is(
      "workspace_id",
      null,
    );
  }

  if (typeof (projQuery as { then?: unknown }).then !== "function") {
    return 0;
  }

  const { data: projectRows, error: projError } = (await projQuery) as {
    data: Array<{ id?: string }> | null;
    error: { message: string } | null;
  };
  if (projError) {
    throw new Error(`查询活跃项目范围失败：${projError.message}`);
  }

  const projectIds = (projectRows ?? [])
    .map((p) => p.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  if (projectIds.length === 0) return 0;

  // 跨项目统计活跃任务前先批量清理过期僵尸记录（闭环 R6-1），杜绝项目 A 的僵尸记录永久冻死项目 B 配额
  const { cleanupStaleCodegenRuns } = await import("@/lib/codegen/stale-runs");
  await cleanupStaleCodegenRuns({ projectIds });

  const runsBase = supabase
    .from("codegen_runs")
    .select("id", { count: "exact", head: true });
  if (!runsBase || typeof (runsBase as { in?: unknown }).in !== "function") {
    return 0;
  }

  const { count, error: runsError } = await runsBase
    .in("project_id", projectIds)
    .in("status", ["queued", "running"]);

  if (runsError) {
    throw new Error(`统计活跃代码生成数失败：${runsError.message}`);
  }
  return count ?? 0;
}

/** 工作区项目走工作区套餐，其余走项目所有者的个人配额（含跨项目并发活跃任务计数） */
export async function checkProjectCodegenEntitlement(
  projectId: string,
  requestedRuns = 1,
): Promise<CodegenEntitlement> {
  const { data: project, error } = await getSupabaseAdmin()
    .from("projects")
    .select("workspace_id, owner_id")
    .eq("id", projectId)
    .maybeSingle();
  if (error) throw new Error(`读取项目计费归属失败：${error.message}`);
  const workspaceId =
    typeof project?.workspace_id === "string" ? project.workspace_id : null;
  const ownerId = typeof project?.owner_id === "string" ? project.owner_id : null;

  if (workspaceId) {
    const [usage, activeRuns] = await Promise.all([
      checkUsageLimit(workspaceId, "codegen"),
      countActiveCodegenRunsForScope(workspaceId, null),
    ]);
    const effectiveUsed = usage.current + activeRuns;
    const allowed =
      usage.limit === -1 || effectiveUsed + requestedRuns <= usage.limit;
    return {
      allowed,
      workspaceId,
      ownerId,
      activeRuns,
      reason: allowed
        ? undefined
        : `本月代码生成额度不足（已用 ${usage.current}${activeRuns > 0 ? ` + 进行中 ${activeRuns}` : ""}/${usage.limit}）`,
    };
  }

  // 未开启登录时项目没有所有者，无从计量
  if (!ownerId) return { allowed: true, workspaceId: null, ownerId: null, activeRuns: 0 };

  const [quota, activeRuns] = await Promise.all([
    getUserQuota(ownerId),
    countActiveCodegenRunsForScope(null, ownerId),
  ]);
  const effectiveUsed = quota.codegenUsed + activeRuns;
  // 全档位均按各自上限封顶，仅限额 < 0（如 -1）时不限（H-13，用户已拍板）
  const allowed =
    quota.codegenLimit < 0 || effectiveUsed + requestedRuns <= quota.codegenLimit;
  const tierPrefix = quota.tier === "free" ? "免费版" : `${quota.tier} 档`;
  const upgradeHint = quota.tier === "free" ? "升级 Pro 解锁更多。" : "";
  return {
    allowed,
    workspaceId: null,
    ownerId,
    activeRuns,
    reason: allowed
      ? undefined
      : `${tierPrefix}代码生成配额已用完（已用 ${quota.codegenUsed}${activeRuns > 0 ? ` + 进行中 ${activeRuns}` : ""}/${quota.codegenLimit}）。${upgradeHint}`,
  };
}

function isMissingBillingLedgerRpc(
  error: { code?: string; message?: string } | null | undefined,
): boolean {
  if (!error) return false;
  if (error.code === "42883" || error.code === "PGRST202") return true;
  return /could not find the function|function\s+[\w."()]+\s+does not exist/i.test(
    error.message ?? "",
  );
}

/**
 * 数据库级按 run_id 唯一键防重入的原子计费（H-12）：
 * - 同一个 runId 无论被同步重试、Inngest 重放还是并发调用多少次，账本最多落账 1 次；
 * - 若数据库尚未部署 record_codegen_run_billing RPC（42883/PGRST202），优雅回退到 recordProjectCodegenUsageStrict。
 */
export async function recordCodegenRunBillingIdempotent(
  runId: string,
  entitlement: Pick<CodegenEntitlement, "workspaceId" | "ownerId">,
  amount = 1,
): Promise<{ billed: boolean; alreadyRecorded: boolean }> {
  if (amount <= 0) return { billed: false, alreadyRecorded: false };
  if (!entitlement.workspaceId && !entitlement.ownerId) {
    return { billed: false, alreadyRecorded: false };
  }

  const normalizedRunId = runId.trim();
  const supabase = getSupabaseAdmin();
  if (normalizedRunId && typeof (supabase as { rpc?: unknown }).rpc === "function") {
    const rpcRes = await (supabase as unknown as {
      rpc: (
        fn: string,
        args: Record<string, unknown>,
      ) => Promise<{ data?: unknown; error?: { code?: string; message?: string } | null }>;
    }).rpc("record_codegen_run_billing", {
      p_run_id: normalizedRunId,
      p_workspace_id: entitlement.workspaceId,
      p_owner_id: entitlement.ownerId,
      p_amount: amount,
    });

    if (rpcRes?.error) {
      if (!isMissingBillingLedgerRpc(rpcRes.error)) {
        throw new Error(
          `原子记录代码生成用量失败(${normalizedRunId})：${rpcRes.error.message ?? "RPC 错误"}`,
        );
      }
    } else if (rpcRes?.data) {
      const row = Array.isArray(rpcRes.data) ? rpcRes.data[0] : rpcRes.data;
      if (
        row &&
        typeof row === "object" &&
        typeof (row as Record<string, unknown>).billed === "boolean"
      ) {
        const rec = row as { billed: boolean; already_recorded?: unknown };
        return {
          billed: rec.billed,
          alreadyRecorded:
            typeof rec.already_recorded === "boolean"
              ? rec.already_recorded
              : !rec.billed,
        };
      }
    }
  }

  await recordProjectCodegenUsageStrict(entitlement, amount);
  return { billed: true, alreadyRecorded: false };
}

/** 严格记账（不吞错）：供可重试的 Inngest 终态记账子步调用，DB 抖动时抛错触发重试 */
export async function recordProjectCodegenUsageStrict(
  entitlement: Pick<CodegenEntitlement, "workspaceId" | "ownerId">,
  amount = 1,
): Promise<void> {
  if (amount <= 0) return;
  if (entitlement.workspaceId) {
    await recordUsage(entitlement.workspaceId, "codegen", amount);
    return;
  }
  const ownerId = entitlement.ownerId;
  if (!ownerId) return;
  for (let i = 0; i < amount; i++) {
    await incrementUsage(ownerId, "codegen");
  }
}

export async function recordProjectCodegenUsage(
  entitlement: Pick<CodegenEntitlement, "workspaceId" | "ownerId">,
  amount = 1,
  runIds?: string[],
): Promise<void> {
  if (amount <= 0) return;
  // 同步 HTTP 路由生成已经做完了：记账失败只记日志，不能让成功的生成返回 500、用户重试又生成一次
  try {
    const validRunIds = Array.isArray(runIds)
      ? [...new Set(runIds.map((r) => r.trim()).filter(Boolean))]
      : [];
    if (validRunIds.length > 0) {
      for (const runId of validRunIds) {
        await recordCodegenRunBillingIdempotent(runId, entitlement, 1);
      }
      return;
    }
    await recordProjectCodegenUsageStrict(entitlement, amount);
  } catch (error) {
    console.warn("[codegen] 记录生成用量失败：", error instanceof Error ? error.message : String(error));
  }
}

/** 额度不足时抛错。所有真实触发生成的路径都要过这里 */
export async function requireCodegenEntitlement(
  projectId: string,
): Promise<CodegenEntitlement> {
  const entitlement = await checkProjectCodegenEntitlement(projectId);
  if (!entitlement.allowed) {
    throw new CodegenQuotaError(entitlement.reason ?? "代码生成额度不足");
  }
  return entitlement;
}

export async function withCodegenEntitlement<T>(
  projectId: string,
  run: () => Promise<T>,
): Promise<T> {
  const entitlement = await requireCodegenEntitlement(projectId);
  const result = await run();
  const maybeRun = result as
    | { id?: unknown; executionClaimed?: unknown; status?: unknown }
    | null
    | undefined;
  const shouldBill =
    !maybeRun ||
    (maybeRun.executionClaimed !== false &&
      maybeRun.status !== "queued" &&
      maybeRun.status !== "running" &&
      maybeRun.status !== "failed");
  if (shouldBill) {
    const runId =
      typeof maybeRun?.id === "string" && maybeRun.id.trim().length > 0
        ? [maybeRun.id.trim()]
        : undefined;
    await recordProjectCodegenUsage(entitlement, 1, runId);
  }
  return result;
}
