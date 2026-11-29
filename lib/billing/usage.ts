// ============================================================
// 用量追踪模块
//
// 从 lib/billing/subscription-service.ts 拆分（P2-13）。
// 依赖：subscriptions.ts, pricing.ts
// ============================================================

import { getSupabaseAdmin } from "@/lib/supabase";
import { effectivePlanId, getSubscription } from "./subscriptions";
import { HARDCODED_PLANS, getPlanById, getLimitValue } from "./pricing";

export interface UsageMetrics {
  workspaceId: string;
  month: string;
  codegenCount: number;
  storageBytes: number;
  memberCount: number;
}

export interface UsageCheckResult {
  allowed: boolean;
  current: number;
  limit: number;
  reason?: string;
}

export type UsageMetric = "codegen" | "storage" | "members";

function currentMonthKey(): string {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export async function checkUsageLimit(workspaceId: string, metric: UsageMetric): Promise<UsageCheckResult> {
  const sub = await getSubscription(workspaceId);
  const plan = getPlanById(effectivePlanId(sub)) ?? HARDCODED_PLANS[0];
  const limit = getLimitValue(plan.limits, metric);
  const current = await getCurrentUsage(workspaceId, metric);
  if (limit === -1) return { allowed: true, current, limit };
  const allowed = current < limit;
  return { allowed, current, limit, reason: allowed ? undefined : `${metric} usage (${current}) exceeds plan limit (${limit})` };
}

const USAGE_REPORT_PAGE_SIZE = 1000;
const MONTH_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
/** PostgreSQL INT4 (INTEGER) 最大值：在 S2 升 BIGINT 前前置拦截溢出写入 */
export const MAX_USAGE_AMOUNT = 2_147_483_647;

export async function recordUsage(workspaceId: string, metric: UsageMetric, amount: number = 1): Promise<void> {
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > MAX_USAGE_AMOUNT) {
    throw new Error(`用量数量必须为 1 到 ${MAX_USAGE_AMOUNT} 之间的正整数`);
  }
  const supabase = getSupabaseAdmin();
  const { error } = await supabase
    .from("usage_records")
    .insert({ workspace_id: workspaceId, metric, amount });
  if (error) {
    console.error("[billing:usage] recordUsage failed:", error.message);
    throw new Error(`记录用量失败：${error.message}`);
  }
}

function isMissingMonthlyUsageRpc(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  if (error.code === "42883" || error.code === "PGRST202") return true;
  return /could not find the function|function\s+[\w."()]+\s+does not exist/i.test(error.message ?? "");
}

export async function getUsageReport(workspaceId: string, month?: string): Promise<UsageMetrics> {
  const monthKey = month ?? currentMonthKey();
  if (!MONTH_KEY_RE.test(monthKey)) {
    throw new Error(`无效月份格式：${monthKey}（需为 YYYY-MM）`);
  }
  const [year, m] = monthKey.split("-").map(Number);
  const startDate = new Date(Date.UTC(year, m - 1, 1));
  const endDate = new Date(Date.UTC(year, m, 1));
  const supabase = getSupabaseAdmin();

  // 优先走数据库 SQL SUM 聚合 RPC（单次往返、BIGINT 防溢出、不受 PostgREST 1,000 行上限影响，A-07）
  if (typeof (supabase as { rpc?: unknown }).rpc === "function") {
    const rpcRes = await (supabase as unknown as {
      rpc: (
        fn: string,
        args: Record<string, unknown>,
      ) => Promise<{ data?: unknown; error?: { code?: string; message?: string } | null }>;
    }).rpc("get_workspace_monthly_usage", {
      p_workspace_id: workspaceId,
      p_start: startDate.toISOString(),
      p_end: endDate.toISOString(),
    });

    if (rpcRes?.error) {
      if (!isMissingMonthlyUsageRpc(rpcRes.error)) {
        console.error("[billing:usage] get_workspace_monthly_usage RPC failed:", rpcRes.error.message);
        throw new Error(`获取用量报告失败：${rpcRes.error.message ?? "RPC 调用失败"}`);
      }
    } else if (rpcRes?.data) {
      const row = Array.isArray(rpcRes.data) ? rpcRes.data[0] : rpcRes.data;
      if (
        row &&
        typeof row === "object" &&
        "codegen_count" in (row as Record<string, unknown>) &&
        "storage_bytes" in (row as Record<string, unknown>)
      ) {
        const rec = row as Record<string, unknown>;
        return {
          workspaceId,
          month: monthKey,
          codegenCount: Number(rec.codegen_count ?? 0),
          storageBytes: Number(rec.storage_bytes ?? 0),
          memberCount: Number(rec.latest_member_count ?? 1),
        };
      }
    }
  }

  const allRecords: Array<{ metric?: string; amount?: number }> = [];
  let offset = 0;

  // 显式按 recorded_at ASC, id ASC 分页拉取，既防 PostgREST max_rows=1000 截断，
  // 又确保 memberCount 取到时间序最新快照且新写入行不会因随机 UUIDv4 插入前半页导致重复累加
  while (true) {
    const baseQuery = supabase
      .from("usage_records")
      .select("id, metric, amount, recorded_at")
      .eq("workspace_id", workspaceId)
      .gte("recorded_at", startDate.toISOString())
      .lt("recorded_at", endDate.toISOString());

    const canPaginate =
      typeof (baseQuery as { order?: unknown }).order === "function" &&
      typeof (baseQuery as { range?: unknown }).range === "function";

    let pageQuery: any = baseQuery;
    if (canPaginate) {
      pageQuery = pageQuery.order("recorded_at", { ascending: true });
      if (typeof pageQuery?.order === "function") {
        pageQuery = pageQuery.order("id", { ascending: true });
      }
      pageQuery = pageQuery.range(offset, offset + USAGE_REPORT_PAGE_SIZE - 1);
    }

    const { data: records, error } = await pageQuery;
    if (error) {
      console.error("[billing:usage] getUsageReport failed:", error.message);
      throw new Error(`获取用量报告失败：${error.message}`);
    }

    const batch = (records ?? []) as Array<{ metric?: string; amount?: number }>;
    allRecords.push(...batch);
    if (!canPaginate || batch.length < USAGE_REPORT_PAGE_SIZE) {
      break;
    }
    offset += USAGE_REPORT_PAGE_SIZE;
  }

  const codegenCount = allRecords
    .filter((r) => r.metric === "codegen")
    .reduce((sum, r) => sum + (r.amount ?? 0), 0);
  const storageBytes = allRecords
    .filter((r) => r.metric === "storage")
    .reduce((sum, r) => sum + (r.amount ?? 0), 0);
  const memberRecords = allRecords.filter((r) => r.metric === "members");
  const memberCount = memberRecords.length > 0 ? memberRecords[memberRecords.length - 1].amount ?? 0 : 1;
  return { workspaceId, month: monthKey, codegenCount, storageBytes, memberCount };
}

async function getCurrentUsage(workspaceId: string, metric: UsageMetric): Promise<number> {
  if (metric === "members") {
    const supabase = getSupabaseAdmin();
    const { count, error } = await supabase
      .from("workspace_members")
      .select("*", { count: "exact", head: true })
      .eq("workspace_id", workspaceId);
    if (error) {
      console.warn("[billing:usage] getCurrentUsage(members) failed:", error.message);
      return 1;
    }
    return count ?? 1;
  }
  const report = await getUsageReport(workspaceId);
  switch (metric) {
    case "codegen":
      return report.codegenCount;
    case "storage":
      return report.storageBytes;
    default:
      return 0;
  }
}
