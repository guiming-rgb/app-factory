import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const mocks = vi.hoisted(() => ({
  fetchProjectWithAccess: vi.fn(),
  resolveSpecForCodegen: vi.fn(),
  requireWorkspaceMember: vi.fn(),
  createSubscription: vi.fn(),
  createPortalSession: vi.fn(),
  handleSSOCallback: vi.fn(),
}));

vi.mock("@/lib/auth/require-project-access", () => ({
  fetchProjectWithAccess: mocks.fetchProjectWithAccess,
}));
vi.mock("@/lib/app-spec/resolve-spec", () => ({
  resolveSpecForCodegen: mocks.resolveSpecForCodegen,
}));
vi.mock("@/lib/app-spec/spec-quality", () => ({
  assessSpecQuality: vi.fn(() => ({ score: 90, warnings: [], suggestions: [] })),
}));
vi.mock("@/lib/auth/require-workspace-member", () => ({
  requireWorkspaceMember: mocks.requireWorkspaceMember,
}));
vi.mock("@/lib/billing/subscription-service", () => ({
  createSubscription: mocks.createSubscription,
  createPortalSession: mocks.createPortalSession,
}));
vi.mock("@/lib/enterprise/sso-service", () => ({
  handleSSOCallback: mocks.handleSSOCallback,
}));
vi.mock("@/lib/enterprise/sso-cookie", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/enterprise/sso-cookie")>()),
  buildSsoRedirectResponse: vi.fn(),
}));
vi.mock("@/lib/logger", () => ({
  createComponentLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
  }),
}));

import { qualityGateBadges } from "@/lib/codegen/format-run-quality";
import { encodeSsoStateCookieValue } from "@/lib/enterprise/sso-cookie";

describe("第一批核心交付修复", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("spec GET 使用与 codegen 相同的 effective spec resolver", async () => {
    const effectiveSpec = {
      specVersion: "0.1.0",
      appName: "effective",
      displayName: "Effective",
      screens: [],
    };
    mocks.fetchProjectWithAccess.mockResolvedValue({
      ok: true,
      project: {
        id: "p1",
        title: "项目",
        idea: "想法",
        final_report: "报告",
        status: "completed",
        spec_override: effectiveSpec,
      },
    });
    mocks.resolveSpecForCodegen.mockResolvedValue({
      spec: effectiveSpec,
      source: "user-edited",
    });

    const { GET } = await import("@/app/api/projects/[id]/spec/route");
    const response = await GET(
      new NextRequest("http://localhost/api/projects/p1/spec?source=title"),
      { params: { id: "p1" } },
    );
    const body = await response.json();

    expect(mocks.resolveSpecForCodegen).toHaveBeenCalledWith(
      expect.objectContaining({ spec_override: effectiveSpec }),
    );
    expect(body).toMatchObject({ spec: effectiveSpec, source: "user-edited" });
  });

  it("SSO JSON 不再接受直传 email，必须提供 id_token", async () => {
    vi.stubEnv("ENTERPRISE_SSO_ENABLED", "1");
    vi.stubEnv("SSO_STATE_SECRET", "test-sso-state-secret");
    const { POST } = await import("@/app/api/enterprise/sso/callback/route");
    const response = await POST(new NextRequest(
      "http://localhost/api/enterprise/sso/callback",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workspaceId: "ws1",
          code: "fake",
          email: "attacker@example.com",
        }),
      },
    ));

    expect(response.status).toBe(400);
    expect(mocks.handleSSOCallback).not.toHaveBeenCalled();
  });

  const ssoCookie = (login: { state: string; nonce: string; workspaceId: string }) =>
    `sso_state=${encodeSsoStateCookieValue(login)}`;
  const ssoCallback = async (body: Record<string, unknown>, cookie?: string) => {
    const { POST } = await import("@/app/api/enterprise/sso/callback/route");
    return POST(new NextRequest("http://localhost/api/enterprise/sso/callback", {
      method: "POST",
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    }));
  };

  it("SSO 将 id_token 交给验证服务，工作区和 nonce 取自本浏览器发起登录时的 cookie", async () => {
    vi.stubEnv("ENTERPRISE_SSO_ENABLED", "1");
    vi.stubEnv("SSO_STATE_SECRET", "test-sso-state-secret");
    mocks.handleSSOCallback.mockResolvedValue({
      user: { id: "u1", email: "user@example.com", name: null, workspaceId: "ws1" },
      token: "session-token",
    });
    const response = await ssoCallback(
      { workspaceId: "ws-attacker", id_token: "verified-token", state: "s1" },
      ssoCookie({ state: "s1", nonce: "n1", workspaceId: "ws1" }),
    );

    expect(response.status).toBe(200);
    expect(mocks.handleSSOCallback).toHaveBeenCalledWith("ws1", "verified-token", "n1");
    expect(response.headers.get("set-cookie")).toContain("sso_state=;");
  });

  it("SSO 回调不是从本浏览器发起的登录一律拒绝（登录 CSRF）", async () => {
    vi.stubEnv("ENTERPRISE_SSO_ENABLED", "1");
    vi.stubEnv("SSO_STATE_SECRET", "test-sso-state-secret");
    expect((await ssoCallback({ id_token: "attacker-token", state: "s1" })).status).toBe(401);
    expect((await ssoCallback(
      { id_token: "attacker-token", state: "forged" },
      ssoCookie({ state: "s1", nonce: "n1", workspaceId: "ws1" }),
    )).status).toBe(401);
    expect(mocks.handleSSOCallback).not.toHaveBeenCalled();
  });

  it.each([
    ["subscribe", () => import("@/app/api/billing/subscribe/route")],
    ["portal", () => import("@/app/api/billing/portal/route")],
  ])("billing %s 要求 owner/admin", async (route, loadRoute) => {
    mocks.requireWorkspaceMember.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: "需要工作区管理员权限" }, { status: 403 }),
    });
    const { POST } = await loadRoute();
    const body = route === "subscribe"
      ? { workspaceId: "ws1", planId: "pro" }
      : { workspaceId: "ws1", returnUrl: "http://localhost/settings" };
    const response = await POST(new NextRequest(`http://localhost/api/billing/${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }));

    expect(response.status).toBe(403);
    expect(mocks.requireWorkspaceMember).toHaveBeenCalledWith("ws1", {
      requireAdminRole: true,
    });
  });

  it("structure-only 和 compile skipped 不显示 build passed", () => {
    expect(qualityGateBadges({
      buildStatus: "passed",
      analyzeEnvironment: "harmony-structure-only",
    })).toContainEqual({
      label: "未经编译验证（仅结构校验）",
      tone: "warn",
    });
    expect(qualityGateBadges({
      buildStatus: "passed",
      compileStatus: "skipped",
    })).toContainEqual({
      label: "未经编译验证（compile skipped）",
      tone: "warn",
    });
  });

  it("真实微信 requestPayment 成功分支仍可显示支付成功", () => {
    const code = readFileSync(
      path.join(
        process.cwd(),
        "templates/wechat-miniprogram-minimal/pages/industry/payment.js.mustache",
      ),
      "utf8",
    );
    expect(code).toContain("result.errMsg === 'requestPayment:ok'");
    expect(code).toContain("title: '支付成功'");
  });

  it("19 个行业表单在演示模式诚实阻断且不返回保存成功", () => {
    const templatesRoot = path.join(process.cwd(), "templates");
    const industries = readdirSync(templatesRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("industry-"))
      .map((entry) => entry.name)
      .sort();

    expect(industries).toHaveLength(19);
    for (const directory of industries) {
      const industry = directory.slice("industry-".length);
      const code = readFileSync(
        path.join(
          templatesRoot,
          directory,
          "lib/features",
          industry,
          "pages/form_page.dart",
        ),
        "utf8",
      );
      const noClientBranch = code.match(
        /if \(client == null\) \{([\s\S]*?)return;/,
      )?.[1];

      expect(code).toContain("演示模式：未配置 Supabase，本次数据未保存");
      expect(code).not.toContain("数据本地保存成功");
      expect(noClientBranch).toBeDefined();
      expect(noClientBranch).not.toContain("Navigator.pop(context, true)");
    }
  });
});
