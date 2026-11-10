import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  authorId: null as string | null,
  updates: [] as Array<Record<string, unknown>>,
  rpc: { data: true as unknown, error: null as { message: string } | null },
  countError: null as { message: string } | null
}));
const session = vi.hoisted(() => ({ user: { id: "user-1" } as { id: string } | null }));

vi.mock("@/lib/supabase", () => ({
  getSupabaseAdmin: () => ({
    rpc: async () => db.rpc,
    from: (table: string) => {
      if (table === "marketplace_components") {
        return {
          select: () => ({ eq: () => ({ single: async () => ({ data: { author_id: db.authorId }, error: null }) }) }),
          update: (payload: Record<string, unknown>) => {
            db.updates.push(payload);
            return { eq: async () => ({ error: null }) };
          }
        };
      }
      // api_rate_limit_events：只用来测 consumeRateLimit 出错时的处理
      return {
        select: () => ({ eq: () => ({ eq: () => ({ gte: async () => ({ count: 0, error: db.countError }) }) }) }),
        insert: async () => ({ error: null }),
        delete: () => ({ lt: async () => ({ error: null }) })
      };
    }
  })
}));
vi.mock("@/lib/auth-config", () => ({ isAuthEnabled: () => true }));
vi.mock("@/lib/auth/api-user", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/api-user")>()),
  getApiUser: async () => session.user
}));

import { PUT } from "@/app/api/marketplace/components/[id]/route";
import { updateComponent } from "@/lib/marketplace/component-registry";
import { checkSupabaseRateLimitBucket } from "@/lib/auth/rate-limit-supabase";
import { consumeRateLimit, getClientIp } from "@/lib/auth/rate-limit";

const put = (body: unknown) =>
  PUT(new NextRequest("http://localhost/api/marketplace/components/c1", { method: "PUT", body: JSON.stringify(body) }), {
    params: { id: "c1" }
  });

beforeEach(() => {
  db.updates.length = 0;
  db.rpc = { data: true, error: null };
  db.countError = null;
  session.user = { id: "user-1" };
  vi.stubEnv("ADMIN_USER_IDS", "admin-1");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("marketplace components", () => {
  it("lets only a platform admin change a component whose author account is gone", async () => {
    db.authorId = null;
    expect((await put({ name: "接管" })).status).toBe(403);
    expect(db.updates).toHaveLength(0);
    session.user = { id: "admin-1" };
    expect((await put({ name: "整理" })).status).toBe(200);
  });

  it("still lets the author edit, and nobody else", async () => {
    db.authorId = "author-1";
    session.user = { id: "author-1" };
    expect((await put({ description: "更新" })).status).toBe(200);
    session.user = { id: "user-2" };
    expect((await put({ description: "篡改" })).status).toBe(403);
  });

  it("sends an edited component back to review", async () => {
    await updateComponent("c1", { files: [{ path: "lib/x.dart", content: "new" }] });
    expect(db.updates[0]).toMatchObject({ approved: false });
  });
});

describe("rate limiting", () => {
  it("follows the atomic counter and only fails closed when asked", async () => {
    db.rpc = { data: false, error: null };
    expect(await checkSupabaseRateLimitBucket("ip:1")).toBe(false);
    db.rpc = { data: null, error: { message: "Could not find the function public.rate_limit_hit" } };
    expect(await checkSupabaseRateLimitBucket("ip:1")).toBe(true);
    db.rpc = { data: null, error: { message: "canceling statement due to statement timeout" } };
    expect(await checkSupabaseRateLimitBucket("ip:1")).toBe(true);
    expect(await checkSupabaseRateLimitBucket("ip:1", { failClosed: true })).toBe(false);
  });

  it("refuses expensive work when the limiter itself errors", async () => {
    db.countError = { message: "connection reset" };
    expect(await consumeRateLimit({ bucketKey: "user:1", action: "codegen", limit: 20 })).toMatchObject({ ok: false });
  });

  it("does not let a client pick its own bucket with a forged X-Forwarded-For", () => {
    const request = (headers: Record<string, string>) => new NextRequest("http://localhost/api/x", { headers });
    expect(getClientIp(request({ "x-forwarded-for": "9.9.9.9, 203.0.113.7" }))).toBe("203.0.113.7");
    expect(getClientIp(request({ "x-forwarded-for": "1.1.1.1, 2.2.2.2, 203.0.113.7" }))).toBe("203.0.113.7");
    // 内网代理自己的地址不算客户端
    expect(getClientIp(request({ "x-forwarded-for": "9.9.9.9, 203.0.113.7, 10.0.0.1, 172.20.0.3" }))).toBe("203.0.113.7");
    expect(getClientIp(request({ "x-forwarded-for": "127.0.0.1" }))).toBe("127.0.0.1");
    // 前面还有一层公网 CDN 时配置跳过它
    vi.stubEnv("RATE_LIMIT_TRUSTED_PROXIES", "1");
    expect(getClientIp(request({ "x-forwarded-for": "9.9.9.9, 198.51.100.4, 203.0.113.7" }))).toBe("198.51.100.4");
    vi.stubEnv("VERCEL", "1");
    expect(getClientIp(request({ "x-forwarded-for": "9.9.9.9", "x-vercel-forwarded-for": "198.51.100.9" }))).toBe("198.51.100.9");
  });
});
