import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  jwtVerify: vi.fn(),
  from: vi.fn(),
}));

vi.mock("jose", () => ({
  createRemoteJWKSet: vi.fn(() => "jwks"),
  jwtVerify: mocks.jwtVerify,
}));

vi.mock("@/lib/supabase", () => ({
  getSupabaseAdmin: () => ({ from: mocks.from }),
}));

import { handleSSOCallback } from "@/lib/enterprise/sso-service";

function query(result: { data: unknown; error: unknown }) {
  const builder: Record<string, unknown> = {};
  builder.select = () => builder;
  builder.eq = () => builder;
  builder.maybeSingle = () => Promise.resolve(result);
  return builder;
}

describe("handleSSOCallback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ENTERPRISE_ENCRYPTION_KEY = "test-encryption-key-32-bytes-long";
    mocks.from.mockImplementation((table: string) => {
      if (table === "sso_configs") {
        return query({
          data: {
            workspace_id: "ws1",
            provider: "oidc",
            metadata_url: "https://idp.example.com/.well-known/openid-configuration",
            client_id: "client-1",
            client_secret_encrypted: null,
            domain: "example.com",
            enabled: true,
            created_at: "2026-01-01T00:00:00.000Z",
            updated_at: "2026-01-01T00:00:00.000Z",
          },
          error: null,
        });
      }
      return query({
        data: { user_id: "user-1", display_name: "Test User" },
        error: null,
      });
    });
  });

  it("仅使用验签后的 OIDC claims 创建会话", async () => {
    mocks.jwtVerify.mockResolvedValue({
      payload: {
        email: "user@example.com",
        email_verified: true,
        name: "Test User",
        nonce: "nonce-1",
      },
    });

    const result = await handleSSOCallback("ws1", "signed-id-token", "nonce-1");

    expect(mocks.jwtVerify).toHaveBeenCalledWith(
      "signed-id-token",
      "jwks",
      expect.objectContaining({ audience: "client-1" }),
    );
    expect(result.user).toMatchObject({
      id: "user-1",
      email: "user@example.com",
      workspaceId: "ws1",
    });
  });

  it("拒绝未验证 email claim", async () => {
    mocks.jwtVerify.mockResolvedValue({
      payload: {
        email: "user@example.com",
        email_verified: false,
        nonce: "nonce-1",
      },
    });

    await expect(handleSSOCallback("ws1", "signed-id-token", "nonce-1")).rejects.toThrow(
      "verified email claim is required",
    );
  });

  it("拒绝不是本次登录签发的 id_token（nonce 对不上）", async () => {
    mocks.jwtVerify.mockResolvedValue({
      payload: { email: "user@example.com", email_verified: true, nonce: "other-login" },
    });
    await expect(handleSSOCallback("ws1", "signed-id-token", "nonce-1")).rejects.toThrow("nonce");
  });

  it("别的工作区冒领同一个域名也拿不到已有用户", async () => {
    mocks.jwtVerify.mockResolvedValue({
      payload: { email: "user@example.com", email_verified: true, nonce: "nonce-1" },
    });
    const configs = mocks.from.getMockImplementation()!;
    mocks.from.mockImplementation((table: string) =>
      table === "sso_users"
        ? query({ data: { user_id: "victim", display_name: null, workspace_id: "ws-victim" }, error: null })
        : configs(table));
    await expect(handleSSOCallback("ws1", "signed-id-token", "nonce-1")).rejects.toThrow("another workspace");
  });
});
