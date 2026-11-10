/**
 * Supabase 持久化限流 — 供 middleware / analytics 等使用。
 * 与 lib/auth/rate-limit.ts 互补：那个是 per-user per-action 限流。
 */
import type { NextRequest } from "next/server";

import { getClientIp } from "@/lib/auth/rate-limit";
import { getSupabaseAdmin } from "@/lib/supabase";

const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_API_LIMIT = 120;

type BucketOptions = {
  limit?: number;
  windowMs?: number;
  action?: string;
  /** 限流查询出错时拒绝（昂贵接口用）；默认放行，免得数据库抖动把整站挡住 */
  failClosed?: boolean;
};

let missingWarned = false;

function isMissingFunction(message: string): boolean {
  return /could not find the function|function .*does not exist|schema cache/i.test(message);
}

/**
 * 记一次访问并判断是否超限。计数在数据库里原子自增（rate_limit_hit），
 * 并发请求不会都读到旧值；以前先 count 再不等待地 insert，而且 action 不在
 * api_rate_limit_events 的允许值里，全局 API 和埋点的计数一条都没写进去过
 */
export async function checkSupabaseRateLimitBucket(
  bucketKey: string,
  options: BucketOptions = {},
): Promise<boolean> {
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const limit = options.limit ?? DEFAULT_API_LIMIT;
  const action = options.action ?? "api";

  try {
    const { data, error } = await getSupabaseAdmin().rpc("rate_limit_hit", {
      p_bucket: bucketKey,
      p_action: action,
      p_window_seconds: Math.max(1, Math.round(windowMs / 1000)),
      p_limit: limit,
    });
    if (error) {
      if (isMissingFunction(error.message)) {
        if (!missingWarned) {
          missingWarned = true;
          console.warn("[rate-limit] 限流函数未部署，暂不限流：请执行 supabase/migrations/20261110_audit_security.sql");
        }
        return true;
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
    const cutoff = new Date(Date.now() - 2 * DEFAULT_WINDOW_MS).toISOString();
    await supabase.from("api_rate_limit_counters").delete().lt("window_start", cutoff);
  } catch {
    // 静默忽略
  }
}
