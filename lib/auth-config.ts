/**
 * 是否启用 Auth。
 * 生产环境始终启用：缺少 Supabase 配置时后续 getter 会抛错并拒绝请求，
 * 避免因漏配环境变量退化为匿名管理员路径。
 */
export function isAuthEnabled(): boolean {
  return process.env.NODE_ENV === "production"
    || !!process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
}

export function getSupabaseUrl(): string {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  if (!url) {
    throw new Error("Missing NEXT_PUBLIC_SUPABASE_URL");
  }
  return url;
}

export function getSupabaseAnonKey(): string {
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!key) {
    throw new Error("Missing NEXT_PUBLIC_SUPABASE_ANON_KEY");
  }
  return key;
}
