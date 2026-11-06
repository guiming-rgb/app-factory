import { afterEach, describe, it, expect, vi } from "vitest";

// 单元测试：auth 模块（纯逻辑，不依赖 Supabase 连接）

describe("auth-config", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("isAuthEnabled returns false without anon key", async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "");
    const { isAuthEnabled } = await import("@/lib/auth-config");
    expect(isAuthEnabled()).toBe(false);
  });

  it("生产环境缺少 anon key 时仍启用 Auth 并 fail-closed", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "");
    const { isAuthEnabled, getSupabaseAnonKey } = await import("@/lib/auth-config");
    expect(isAuthEnabled()).toBe(true);
    expect(() => getSupabaseAnonKey()).toThrow("Missing NEXT_PUBLIC_SUPABASE_ANON_KEY");
  });

  it("getSupabaseUrl throws without URL", async () => {
    const { getSupabaseUrl } = await import("@/lib/auth-config");
    // CI 无 env，应抛出
    expect(() => getSupabaseUrl()).toThrow();
  });
});

describe("require-auth", () => {
  it("requireAuth returns error without session", async () => {
    const { requireAuth } = await import("@/lib/auth/require-auth");
    const result = await requireAuth();
    // 无 Supabase 连接时 getApiUser 返回 null → 401
    expect(result.error).toBeDefined();
    expect(result.error!.status).toBe(401);
  });

  it("requireProjectOwner returns error without session", async () => {
    const { requireProjectOwner } = await import("@/lib/auth/require-auth");
    const result = await requireProjectOwner("fake-project-id");
    expect(result.error).toBeDefined();
  });
});

describe("rate-limit-supabase", () => {
  it("checkSupabaseRateLimit degrades gracefully without DB", async () => {
    const { checkSupabaseRateLimit } = await import("@/lib/auth/rate-limit-supabase");
    const req = {
      headers: new Headers({ "x-forwarded-for": "127.0.0.1" }),
    } as Parameters<typeof checkSupabaseRateLimit>[0];
    const ok = await checkSupabaseRateLimit(req);
    expect(ok).toBe(true);
  });

  it("cleanupOldRateLimitEvents does not throw", async () => {
    const { cleanupOldRateLimitEvents } = await import("@/lib/auth/rate-limit-supabase");
    await expect(cleanupOldRateLimitEvents()).resolves.not.toThrow();
  });
});

describe("artifacts-cleanup", () => {
  it("cleanupLocalArtifacts returns valid stats", async () => {
    const { cleanupLocalArtifacts } = await import("@/lib/codegen/artifacts-cleanup");
    const result = await cleanupLocalArtifacts();
    expect(typeof result.deleted).toBe("number");
    expect(Array.isArray(result.errors)).toBe(true);
  });
});
