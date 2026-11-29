/**
 * Supabase 持久化限流 — 供 middleware / analytics 等使用。
 * 与 lib/auth/rate-limit.ts 互补：那个是 per-user per-action 限流。
 */
import type { NextRequest } from "next/server";

import { getClientIp } from "@/lib/auth/rate-limit";
import { getSupabaseAdmin } from "@/lib/supabase";

const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_API_LIMIT = 120;
/** 共享表 api_rate_limit_counters 同时承载 60 秒 API 与 3600 秒 generate/codegen 限流，清理窗口须 >= 2 小时防误删活跃长窗口（R11-5） */
const COUNTER_RETENTION_MS = 2 * 60 * 60 * 1000;

type BucketOptions = {
  limit?: number;
  windowMs?: number;
  action?: string;
  /** 本次请求消耗的配额权重（如批量上报 events.length），默认 1（M-03） */
  cost?: number;
  /** 限流查询出错时拒绝（昂贵/批量写入接口必开）；默认放行，免得数据库抖动把整站挡住 */
  failClosed?: boolean;
};

let missingWarned = false;

/** 精确判定缺函数错误码（42883/PGRST202 或确切函数不存在文案），移除宽泛 schema cache 误放行（H-06） */
function isMissingFunction(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  if (error.code === "42883" || error.code === "PGRST202") return true;
  const message = error.message ?? "";
  return /could not find the function|function\s+[\w."()]+\s+does not exist/i.test(message);
}

/**
 * 记一次访问并判断是否超限。计数在数据库里原子自增（rate_limit_hit），
 * 支持按批量 cost 原子扣减；failClosed: true 时即便函数未部署或查询异常也一律拒绝。
 */
export async function checkSupabaseRateLimitBucket(
  bucketKey: string,
  options: BucketOptions = {},
): Promise<boolean> {
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const limit = options.limit ?? DEFAULT_API_LIMIT;
  const action = options.action ?? "api";
  const cost = Math.max(1, Math.floor(options.cost ?? 1));

  try {
    const rpcParams: Record<string, unknown> = {
      p_bucket: bucketKey,
      p_action: action,
      p_window_seconds: Math.max(1, Math.round(windowMs / 1000)),
      p_limit: limit,
    };
    if (options.cost !== undefined) {
      rpcParams.p_cost = cost;
    }

    const { data, error } = await getSupabaseAdmin().rpc("rate_limit_hit", rpcParams);
    if (error) {
      if (isMissingFunction(error)) {
        if (!missingWarned) {
          missingWarned = true;
          console.warn("[rate-limit] 限流函数未部署：请执行 supabase/migrations/20261128_audit_hardening_s2.sql");
        }
        return !options.failClosed;
      }
      console.warn("[rate-limit] 限流查询失败：", error.message);
      return !options.failClosed;
    }
    return data === true;
  } catch (e) {
    console.warn("[rate-limit] 限流异常：", e instanceof Error ? e.message : String(e));
    return !options.failClosed;
  }
}

/** P2-H6: middleware 全局 API 限流 — 按 IP 分桶，避免单用户拖垮全员 */
export async function checkSupabaseRateLimit(
  request: NextRequest,
): Promise<boolean> {
  const ip = getClientIp(request);
  return checkSupabaseRateLimitBucket(`ip:${ip}`, {
    limit: DEFAULT_API_LIMIT,
    windowMs: DEFAULT_WINDOW_MS,
    action: "api",
  });
}

/** 清理过期的限流计数（每日定时任务调用） */
export async function cleanupOldRateLimitEvents(): Promise<void> {
  try {
    const supabase = getSupabaseAdmin();
    const cutoff = new Date(Date.now() - COUNTER_RETENTION_MS).toISOString();
    await supabase.from("api_rate_limit_counters").delete().lt("window_start", cutoff);
  } catch {
    // 静默忽略
  }
}
