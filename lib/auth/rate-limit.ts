import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import { getSupabaseAdmin } from "@/lib/supabase";

export type RateLimitAction = "generate" | "codegen";

const WINDOW_SECONDS = 60 * 60;
const WINDOW_MS = WINDOW_SECONDS * 1000;
const RETENTION_MS = 2 * WINDOW_MS;

function parseLimit(raw: string | undefined, fallback: number): number {
  if (raw === "0") {
    return 0;
  }
  if (!raw) {
    return fallback;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function getRateLimitPerHour(action: RateLimitAction): number {
  if (action === "generate") {
    return parseLimit(process.env.RATE_LIMIT_GENERATE_PER_HOUR?.trim(), 10);
  }
  return parseLimit(process.env.RATE_LIMIT_CODEGEN_PER_HOUR?.trim(), 20);
}

function isValidIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return false;
    const n = Number(part);
    if (n < 0 || n > 255) return false;
  }
  return true;
}

function stripIpDecorators(raw: string): string {
  return raw.trim().replace(/^\[|\]$/g, "").split("%")[0]?.trim() ?? "";
}

function expandIpv6ToHextets(ip: string): number[] | null {
  if (!ip.includes(":") || ip.length > 45 || !/^[0-9a-fA-F:.]+$/.test(ip)) {
    return null;
  }
  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string, allowTrailingV4: boolean): number[] | null => {
    if (!side) return [];
    const groups = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i]!;
      if (allowTrailingV4 && i === groups.length - 1 && g.includes(".")) {
        if (!isValidIpv4(g)) return null;
        const octets = g.split(".").map(Number);
        out.push(((octets[0]! << 8) | octets[1]!) >>> 0);
        out.push(((octets[2]! << 8) | octets[3]!) >>> 0);
      } else if (/^[0-9a-fA-F]{1,4}$/.test(g)) {
        out.push(Number.parseInt(g, 16));
      } else {
        return null;
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0]!, true);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parseSide(doubleColonParts[0]!, false);
  const right = parseSide(doubleColonParts[1]!, true);
  if (!left || !right || left.length + right.length >= 8) return null;
  const zeros = new Array<number>(8 - left.length - right.length).fill(0);
  return [...left, ...zeros, ...right];
}

function formatCanonicalIpv6(hextets: number[]): string {
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  for (let i = 0; i < 8; i++) {
    if (hextets[i] === 0) {
      if (curStart === -1) curStart = i;
      const curLen = i - curStart + 1;
      if (curLen >= 2 && curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
    }
  }
  const hex = hextets.map((h) => h.toString(16));
  if (bestStart === -1) {
    return hex.join(":");
  }
  const left = hex.slice(0, bestStart).join(":");
  const right = hex.slice(bestStart + bestLen).join(":");
  return `${left}::${right}`;
}

function isIpv4MappedHextets(hextets: number[]): boolean {
  return (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff
  );
}

function isPrivateIpv4Octets(a: number, b: number): boolean {
  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/** 严格 IPv4 / IPv6 语法校验（Edge Runtime 零 Node 依赖，去除方括号与 IPv6 zone-id），拒绝非法伪造字符 */
export function isValidIpAddress(raw: string): boolean {
  const cleaned = stripIpDecorators(raw);
  if (!cleaned) return false;
  return isValidIpv4(cleaned) || expandIpv6ToHextets(cleaned) !== null;
}

/** 将合法 IPv4 / IPv6（含方括号、zone-id、大小写、十六进制/展开形式 IPv4-mapped IPv6）规范化，防同 IP 变体分桶绕过（R11-5） */
export function normalizeIpAddress(raw: string): string | null {
  const cleaned = stripIpDecorators(raw);
  if (!cleaned) return null;
  if (isValidIpv4(cleaned)) return cleaned;
  const hextets = expandIpv6ToHextets(cleaned);
  if (!hextets) return null;
  if (isIpv4MappedHextets(hextets)) {
    const a = (hextets[6]! >> 8) & 0xff;
    const b = hextets[6]! & 0xff;
    const c = (hextets[7]! >> 8) & 0xff;
    const d = hextets[7]! & 0xff;
    return `${a}.${b}.${c}.${d}`;
  }
  return formatCanonicalIpv6(hextets);
}

/** 内网、本机、链路本地地址（完整覆盖未压缩回环与十六进制/展开形式 IPv4-mapped IPv6）：反向代理、负载均衡通常是这些 */
export function isPrivateAddress(ip: string): boolean {
  const cleaned = stripIpDecorators(ip);
  if (!cleaned) return false;
  if (isValidIpv4(cleaned)) {
    const [a, b] = cleaned.split(".").map(Number);
    return isPrivateIpv4Octets(a!, b!);
  }
  const hextets = expandIpv6ToHextets(cleaned);
  if (!hextets) return false;
  const allFirstSevenZero =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0 &&
    hextets[6] === 0;
  if (allFirstSevenZero && (hextets[7] === 0 || hextets[7] === 1)) {
    return true;
  }
  if (isIpv4MappedHextets(hextets)) {
    const a = (hextets[6]! >> 8) & 0xff;
    const b = hextets[6]! & 0xff;
    return isPrivateIpv4Octets(a, b);
  }
  // ULA fc00::/7 (fc00..fdff) 与链路本地 fe80::/10 (fe80..febf)
  return (hextets[0]! & 0xfe00) === 0xfc00 || (hextets[0]! & 0xffc0) === 0xfe80;
}

/**
 * 客户端 IP。Vercel 上用平台写入的地址，客户端改不了。
 * 其余部署从 X-Forwarded-For 右边往左找：仅接受合法 IP，跳过内网地址（自己的代理），
 * 再跳过 RATE_LIMIT_TRUSTED_PROXIES 个公网可信代理（CDN，默认 0），第一个就是客户端。
 * 若整条链路均为私网地址，回退取最右侧（离入口代理最近、客户端不可伪造的）有效 IP（H-06）。
 * 返回前统一做规范化（去方括号/%zone/小写/IPv4-mapped 归一化），防止变体分桶绕过（R11-5）。
 */
export function getClientIp(req: NextRequest): string {
  if (process.env.VERCEL === "1") {
    const platform = (req as NextRequest & { ip?: string }).ip
      ?? req.headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim();
    const normalizedPlatform = platform ? normalizeIpAddress(platform) : null;
    if (normalizedPlatform) return normalizedPlatform;
  }
  const forwarded = (req.headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((part) => normalizeIpAddress(part))
    .filter((part): part is string => part !== null);
  let trusted = Math.max(0, Math.floor(Number(process.env.RATE_LIMIT_TRUSTED_PROXIES ?? "0")) || 0);
  for (let index = forwarded.length - 1; index >= 0; index--) {
    if (isPrivateAddress(forwarded[index]!)) continue;
    if (trusted > 0) {
      trusted--;
      continue;
    }
    return forwarded[index]!;
  }
  const rightmostPrivate = forwarded[forwarded.length - 1];
  if (rightmostPrivate) return rightmostPrivate;
  const realIp = req.headers.get("x-real-ip")?.trim();
  const normalizedRealIp = realIp ? normalizeIpAddress(realIp) : null;
  if (normalizedRealIp) return normalizedRealIp;
  return "unknown";
}

export function rateLimitBucketKey(
  req: NextRequest,
  userId: string | null | undefined
): string {
  if (userId) {
    return `user:${userId}`;
  }
  return `ip:${getClientIp(req)}`;
}

function isMissingRateLimitRpc(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  if (error.code === "42883" || error.code === "PGRST202") return true;
  return /could not find the function|function\s+[\w."()]+\s+does not exist/i.test(error.message ?? "");
}

/** 仅匹配明确的 PostgreSQL 42P01 / PostgREST PGRST205 缺表错误，严禁凭裸表名/schema cache 误判放行（H-06） */
function isRateLimitTableMissing(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  if (error.code === "42P01" || error.code === "PGRST205") return true;
  const message = error.message ?? "";
  return /relation\s+["']?(?:public\.)?api_rate_limit_events["']?\s+does not exist|could not find the table\s+['"](?:public\.)?api_rate_limit_events['"]/i.test(
    message
  );
}

async function pruneOldRateLimitEvents() {
  const cutoff = new Date(Date.now() - RETENTION_MS).toISOString();
  const { error } = await getSupabaseAdmin()
    .from("api_rate_limit_events")
    .delete()
    .lt("created_at", cutoff);
  if (error && !isRateLimitTableMissing(error)) {
    console.warn("[rate-limit] prune failed:", error.message);
  }
}

type ConsumeResult =
  | { ok: true }
  | { ok: false; retryAfterSec: number; limit: number };

export async function consumeRateLimit(input: {
  bucketKey: string;
  action: RateLimitAction;
  limit: number;
}): Promise<ConsumeResult> {
  if (input.limit <= 0) {
    return { ok: true };
  }

  const admin = getSupabaseAdmin();

  // 优先走单语句原子窗口计数 RPC（rate_limit_hit_window），彻底消除 check-then-insert TOCTOU（H-06）
  if (typeof (admin as { rpc?: unknown }).rpc === "function") {
    try {
      const rpcRes = await (admin as unknown as {
        rpc: (
          fn: string,
          args: Record<string, unknown>,
        ) => Promise<{ data?: unknown; error?: { code?: string; message?: string } | null }>;
      }).rpc("rate_limit_hit_window", {
        p_bucket: input.bucketKey,
        p_action: input.action,
        p_window_seconds: WINDOW_SECONDS,
        p_limit: input.limit,
        p_cost: 1,
      });

      if (rpcRes?.error) {
        if (!isMissingRateLimitRpc(rpcRes.error)) {
          console.warn("[rate-limit] atomic rpc failed:", rpcRes.error.message);
          return { ok: false, retryAfterSec: 60, limit: input.limit };
        }
      } else if (rpcRes?.data) {
        const row = Array.isArray(rpcRes.data) ? rpcRes.data[0] : rpcRes.data;
        if (
          row &&
          typeof row === "object" &&
          typeof (row as Record<string, unknown>).allowed === "boolean"
        ) {
          const rec = row as { allowed: boolean; retry_after_sec?: unknown };
          if (rec.allowed) {
            return { ok: true };
          }
          const retryAfterSec = Math.max(1, Number(rec.retry_after_sec) || 60);
          return { ok: false, retryAfterSec, limit: input.limit };
        }
      }
    } catch (rpcErr) {
      console.warn(
        "[rate-limit] atomic rpc threw:",
        rpcErr instanceof Error ? rpcErr.message : String(rpcErr),
      );
      return { ok: false, retryAfterSec: 60, limit: input.limit };
    }
  }

  const since = new Date(Date.now() - WINDOW_MS).toISOString();

  const { count, error: countError } = await admin
    .from("api_rate_limit_events")
    .select("*", { count: "exact", head: true })
    .eq("bucket_key", input.bucketKey)
    .eq("action", input.action)
    .gte("created_at", since);

  if (countError) {
    if (isRateLimitTableMissing(countError)) {
      console.warn(
        "[rate-limit] 表未就绪，跳过限流。请执行 supabase/migrations/20261128_audit_hardening_s2.sql"
      );
      return { ok: true };
    }
    // 生成、代码生成很贵：限流查询出错时拒绝，不再放行
    console.warn("[rate-limit] count failed:", countError.message);
    return { ok: false, retryAfterSec: 60, limit: input.limit };
  }

  if ((count ?? 0) >= input.limit) {
    const { data: oldest } = await admin
      .from("api_rate_limit_events")
      .select("created_at")
      .eq("bucket_key", input.bucketKey)
      .eq("action", input.action)
      .gte("created_at", since)
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();

    const oldestMs = oldest?.created_at
      ? new Date(oldest.created_at).getTime()
      : Date.now();
    const retryAfterSec = Math.max(
      1,
      Math.ceil((WINDOW_MS - (Date.now() - oldestMs)) / 1000)
    );
    return { ok: false, retryAfterSec, limit: input.limit };
  }

  const { error: insertError } = await admin
    .from("api_rate_limit_events")
    .insert({
      bucket_key: input.bucketKey,
      action: input.action
    });

  if (insertError) {
    if (isRateLimitTableMissing(insertError)) {
      return { ok: true };
    }
    console.warn("[rate-limit] insert failed:", insertError.message);
    return { ok: false, retryAfterSec: 60, limit: input.limit };
  }

  void pruneOldRateLimitEvents();
  return { ok: true };
}

export function rateLimitResponse(
  retryAfterSec: number,
  limit: number,
  action: RateLimitAction
) {
  const minutes = Math.max(1, Math.ceil(retryAfterSec / 60));
  const label = action === "generate" ? "AI 生产" : "代码生成";
  return NextResponse.json(
    {
      error: `${label}过于频繁，请约 ${minutes} 分钟后再试（每小时最多 ${limit} 次）`,
      retryAfterSec,
      limitPerHour: limit
    },
    {
      status: 429,
      headers: { "Retry-After": String(retryAfterSec) }
    }
  );
}

/** 超限返回 429 Response，否则 null */
export async function enforceRateLimit(
  req: NextRequest,
  action: RateLimitAction,
  userId?: string | null
): Promise<NextResponse | null> {
  const limit = getRateLimitPerHour(action);
  if (limit <= 0) {
    return null;
  }

  const bucketKey = rateLimitBucketKey(req, userId);
  const result = await consumeRateLimit({ bucketKey, action, limit });
  if (result.ok) {
    return null;
  }
  return rateLimitResponse(result.retryAfterSec, result.limit, action);
}
