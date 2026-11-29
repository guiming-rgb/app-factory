import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  project: { workspace_id: null as string | null, owner_id: "u1" as string | null },
  invite: null as Record<string, unknown> | null,
  getUserQuota: vi.fn(),
  incrementUsage: vi.fn(),
  checkUsageLimit: vi.fn(),
  recordUsage: vi.fn(),
  memberInsert: vi.fn(),
}));

vi.mock("@/lib/supabase", () => {
  const query = (table: string) => {
    const chain: Record<string, unknown> = {};
    for (const name of ["select", "eq", "update"]) chain[name] = () => chain;
    chain.insert = (row: unknown) => {
      mocks.memberInsert(table, row);
      return chain;
    };
    chain.maybeSingle = async () => ({
      data: table === "projects" ? mocks.project : mocks.invite,
      error: null,
    });
    return chain;
  };
  return { getSupabaseAdmin: () => ({ from: query }) };
});

vi.mock("@/lib/auth/quota", () => ({
  getUserQuota: mocks.getUserQuota,
  incrementUsage: mocks.incrementUsage,
}));

vi.mock("@/lib/billing/usage", () => ({
  checkUsageLimit: mocks.checkUsageLimit,
  recordUsage: mocks.recordUsage,
}));

import {
  checkProjectCodegenEntitlement,
  CodegenQuotaError,
  recordProjectCodegenUsage,
  withCodegenEntitlement,
} from "@/lib/billing/project-codegen-entitlement";
import { acceptInviteForUser } from "@/lib/workspace/team-service";

describe("代码生成额度", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.project = { workspace_id: null, owner_id: "u1" };
  });

  it("个人项目不再无条件放行：免费额度用完就拒绝", async () => {
    mocks.getUserQuota.mockResolvedValue({ tier: "free", codegenUsed: 10, codegenLimit: 10 });
    const result = await checkProjectCodegenEntitlement("p1");
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain("配额已用完");
  });

  it("批量生成按实际次数算", async () => {
    mocks.getUserQuota.mockResolvedValue({ tier: "free", codegenUsed: 8, codegenLimit: 10 });
    expect((await checkProjectCodegenEntitlement("p1", 2)).allowed).toBe(true);
    expect((await checkProjectCodegenEntitlement("p1", 3)).allowed).toBe(false);
  });

  it("付费用户按各自档位配额上限封顶（仅 -1 显式不限），禁止无限透支", async () => {
    // Pro 用户突破免费版 10 次上限后，在 500 次档位内正常放行
    mocks.getUserQuota.mockResolvedValue({ tier: "pro", codegenUsed: 50, codegenLimit: 500 });
    expect((await checkProjectCodegenEntitlement("p1")).allowed).toBe(true);
    // 达到 Pro 上限 500 次后必须拦截，杜绝 tier !== 'free' 无限透支（H-13，用户拍板升级）
    mocks.getUserQuota.mockResolvedValue({ tier: "pro", codegenUsed: 500, codegenLimit: 500 });
    expect((await checkProjectCodegenEntitlement("p1")).allowed).toBe(false);
    // 显式配置 -1 无限额度时放行
    mocks.getUserQuota.mockResolvedValue({ tier: "enterprise", codegenUsed: 900, codegenLimit: -1 });
    expect((await checkProjectCodegenEntitlement("p1")).allowed).toBe(true);
  });

  it("工作区项目走工作区套餐", async () => {
    mocks.project = { workspace_id: "w1", owner_id: "u1" };
    mocks.checkUsageLimit.mockResolvedValue({ current: 5, limit: 5 });
    const result = await checkProjectCodegenEntitlement("p1");
    expect(result.allowed).toBe(false);
    expect(mocks.getUserQuota).not.toHaveBeenCalled();
  });

  it("用量记到正确的账上", async () => {
    await recordProjectCodegenUsage({ workspaceId: null, ownerId: "u1" }, 3);
    expect(mocks.incrementUsage).toHaveBeenCalledTimes(3);
    await recordProjectCodegenUsage({ workspaceId: "w1", ownerId: "u1" }, 2);
    expect(mocks.recordUsage).toHaveBeenCalledWith("w1", "codegen", 2);
  });

  it("额度不足时不执行生成，也不记用量", async () => {
    mocks.getUserQuota.mockResolvedValue({ tier: "free", codegenUsed: 10, codegenLimit: 10 });
    const run = vi.fn();
    await expect(withCodegenEntitlement("p1", run)).rejects.toBeInstanceOf(CodegenQuotaError);
    expect(run).not.toHaveBeenCalled();
    expect(mocks.incrementUsage).not.toHaveBeenCalled();
  });

  it("生成失败不记用量", async () => {
    mocks.getUserQuota.mockResolvedValue({ tier: "free", codegenUsed: 0, codegenLimit: 10 });
    await expect(
      withCodegenEntitlement("p1", () => Promise.reject(new Error("boom"))),
    ).rejects.toThrow("boom");
    expect(mocks.incrementUsage).not.toHaveBeenCalled();
  });
});

describe("接受工作区邀请", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.invite = {
      id: "i1",
      workspace_id: "w1",
      email: "Invitee@Example.com",
      role: "admin",
      status: "pending",
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    };
  });

  it("拿到令牌的其他账号不能加入", async () => {
    await expect(
      acceptInviteForUser("token", { id: "attacker", email: "attacker@example.com" }),
    ).rejects.toThrow("不是发给当前账号");
    expect(mocks.memberInsert).not.toHaveBeenCalled();
  });

  it("没有邮箱的账号不能加入", async () => {
    await expect(acceptInviteForUser("token", { id: "anon" })).rejects.toThrow("不是发给当前账号");
  });
});
