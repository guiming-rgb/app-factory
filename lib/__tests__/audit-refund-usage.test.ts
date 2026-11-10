import { readFileSync } from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";

const quota = vi.hoisted(() => ({ refunded: [] as string[] }));

vi.mock("@/lib/auth-config", () => ({ isAuthEnabled: () => true }));
vi.mock("@/lib/auth/api-user", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/api-user")>()),
  getApiUser: async () => ({ id: "user-1" })
}));
vi.mock("@/lib/auth/quota", () => ({
  tryConsumeQuota: async () => ({ ok: true }),
  refundQuota: async (userId: string, type: string) => { quota.refunded.push(`${userId}:${type}`); },
  incrementUsage: async () => undefined,
  getUserQuota: async () => ({})
}));
vi.mock("@/lib/supabase/request-client", () => ({
  getSupabaseForUserRequest: async () => ({
    from: () => ({ insert: () => ({ select: () => ({ single: async () => ({ data: null, error: { message: "RLS 拒绝" } }) }) }) })
  })
}));
vi.mock("@/lib/billing/usage", () => ({
  recordUsage: async () => { throw new Error("数据库不可用"); },
  checkUsageLimit: async () => ({ allowed: true, current: 0, limit: 10 })
}));

import { POST } from "@/app/api/projects/route";
import { recordProjectCodegenUsage } from "@/lib/billing/project-codegen-entitlement";

describe("quota refunds and usage recording", () => {
  it("gives the project quota back when the project could not be created", async () => {
    const response = await POST(new NextRequest("http://localhost/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ idea: "一个帮小区居民预约公共洗衣机的小程序" })
    }));
    expect(response.status).toBe(500);
    expect(quota.refunded).toEqual(["user-1:project"]);
  });

  it("does not turn a finished generation into an error when recording usage fails", async () => {
    await expect(recordProjectCodegenUsage({ workspaceId: "ws1", ownerId: null })).resolves.toBeUndefined();
  });

  it("restores the project spec before writing the history entry", () => {
    const source = readFileSync(path.join(process.cwd(), "lib/versioning/version-service.ts"), "utf8");
    const body = source.slice(source.indexOf("export async function restoreVersion"));
    expect(body.indexOf(".update({")).toBeGreaterThan(0);
    expect(body.indexOf("await saveSpecVersion(")).toBeGreaterThan(body.indexOf(".update({"));
  });
});
