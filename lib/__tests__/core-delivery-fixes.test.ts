import { beforeEach, describe, expect, it, vi } from "vitest";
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
vi.mock("@/lib/enterprise/sso-cookie", () => ({
  buildSsoRedirectResponse: vi.fn(),
}));
vi.mock("@/lib/logger", () => ({
  createComponentLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
  }),
}));

import { qualityGateBadges } from "@/lib/codegen/format-run-quality";
import { emitHarmonyPayment } from "@/lib/harmony-codegen/emit-extended";
import { emitWechatPaymentJs } from "@/lib/wechat-codegen/emit-extended";

describe("第一批核心交付修复", () => {
  beforeEach(() => {
    vi.clearAllMocks();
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

  it("SSO 将 id_token 交给验证服务", async () => {
    mocks.handleSSOCallback.mockResolvedValue({
      user: { id: "u1", email: "user@example.com", name: null, workspaceId: "ws1" },
      token: "session-token",
    });
    const { POST } = await import("@/app/api/enterprise/sso/callback/route");
    const response = await POST(new NextRequest(
      "http://localhost/api/enterprise/sso/callback",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: "ws1", id_token: "verified-token" }),
      },
    ));

    expect(response.status).toBe(200);
    expect(mocks.handleSSOCallback).toHaveBeenCalledWith("ws1", "verified-token");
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
      label: "build 跳过（仅结构校验）",
      tone: "muted",
    });
    expect(qualityGateBadges({
      buildStatus: "passed",
      compileStatus: "skipped",
    })).toContainEqual({
      label: "build 跳过（compile skipped）",
      tone: "muted",
    });
  });

  it("pending 支付订单不宣称支付成功", () => {
    const code = emitWechatPaymentJs();
    expect(code).toContain('status:"pending"');
    expect(code).toContain("订单已创建，待支付通道确认");
    expect(code).not.toContain('title:"支付成功"');

    const harmonyCode = emitHarmonyPayment();
    expect(harmonyCode).toContain('status: "pending"');
    expect(harmonyCode).toContain("订单已创建，待支付通道确认");
    expect(harmonyCode).not.toContain("支付成功");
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
