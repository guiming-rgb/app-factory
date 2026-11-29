import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const mocks = vi.hoisted(() => ({
  fetchProjectWithAccess: vi.fn(),
  resolveSpecForCodegen: vi.fn(),
  createSupabaseProject: vi.fn(),
  runProjectDDL: vi.fn(),
  requireProjectOwner: vi.fn(),
  checkProjectCodegenEntitlement: vi.fn(),
  recordProjectCodegenUsage: vi.fn(),
  getApiUser: vi.fn(),
  enforceRateLimit: vi.fn(),
  requireWorkspaceMember: vi.fn(),
  recordUsage: vi.fn(),
  runFlutter: vi.fn(),
  runWechat: vi.fn(),
  runHarmony: vi.fn(),
}));

vi.mock("@/lib/auth/require-project-access", () => ({
  fetchProjectWithAccess: mocks.fetchProjectWithAccess,
}));
vi.mock("@/lib/supabase", () => ({
  getSupabaseAdmin: () => ({
    from: () => {
      const chain: Record<string, unknown> = {};
      chain.select = () => chain;
      chain.update = () => chain;
      chain.eq = () => chain;
      chain.in = () => chain;
      chain.order = async () => ({ data: [], error: null });
      chain.then = (resolve: (value: { data: unknown[]; error: null }) => unknown) =>
        resolve({ data: [], error: null });
      return chain;
    },
  }),
}));
vi.mock("@/lib/auth/require-auth", () => ({
  requireProjectOwner: mocks.requireProjectOwner,
}));
vi.mock("@/lib/billing/project-codegen-entitlement", () => ({
  checkProjectCodegenEntitlement: mocks.checkProjectCodegenEntitlement,
  recordProjectCodegenUsage: mocks.recordProjectCodegenUsage,
}));
vi.mock("@/lib/app-spec/resolve-spec", () => ({
  resolveSpecForCodegen: mocks.resolveSpecForCodegen,
}));
vi.mock("@/lib/app-spec/generate-ddl", () => ({
  generateCreateTableDDL: vi.fn(() => ({ fullSql: "CREATE TABLE effective();" })),
}));
vi.mock("@/lib/supabase/provision-lock", () => ({
  claimProvision: async () => true,
  releaseProvision: async () => undefined,
}));
vi.mock("@/lib/supabase/provision", () => ({
  createSupabaseProject: mocks.createSupabaseProject,
  finishSupabaseProject: vi.fn(),
  runProjectDDL: mocks.runProjectDDL,
}));
vi.mock("@/lib/auth/api-user", () => ({
  getApiUser: mocks.getApiUser,
}));
vi.mock("@/lib/auth/rate-limit", () => ({
  enforceRateLimit: mocks.enforceRateLimit,
}));
vi.mock("@/lib/auth/require-workspace-member", () => ({
  requireWorkspaceMember: mocks.requireWorkspaceMember,
}));
vi.mock("@/lib/billing/subscription-service", () => ({
  recordUsage: mocks.recordUsage,
}));
vi.mock("@/lib/codegen/run-flutter-sync", () => ({
  runFlutterCodegenSync: mocks.runFlutter,
}));
vi.mock("@/lib/codegen/run-wechat-sync", () => ({
  runWechatCodegenSync: mocks.runWechat,
}));
vi.mock("@/lib/codegen/run-harmony-sync", () => ({
  runHarmonyCodegenSync: mocks.runHarmony,
}));
vi.mock("@/lib/logger", () => ({
  createComponentLogger: () => ({
    debug: vi.fn(),
    error: vi.fn(),
  }),
}));

describe("第二批核心交付修复", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireProjectOwner.mockResolvedValue({
      user: { id: "u1" },
      project: { id: "p1" },
      supabase: { from: () => ({ update: () => ({ eq: async () => ({ error: null }) }) }) },
    });
    mocks.checkProjectCodegenEntitlement.mockResolvedValue({
      allowed: true,
      workspaceId: null,
    });
    mocks.recordProjectCodegenUsage.mockResolvedValue(undefined);
  });

  it("provision 使用包含 spec_override 的 effective spec", async () => {
    const project = {
      id: "p1",
      title: "项目",
      idea: "idea",
      final_report: "report",
      spec_override: { appName: "effective" },
    };
    mocks.fetchProjectWithAccess.mockResolvedValue({ ok: true, project });
    mocks.resolveSpecForCodegen.mockResolvedValue({
      spec: { appName: "effective" },
      source: "user-edited",
    });
    mocks.createSupabaseProject.mockResolvedValue({
      ok: true, projectId: "ref1", url: "https://ref1.supabase.co", anonKey: "anon",
    });
    mocks.runProjectDDL.mockResolvedValue({ ok: true, tablesCreated: ["effective"] });

    const { POST } = await import("@/app/api/projects/[id]/provision/route");
    const response = await POST(
      new NextRequest("http://localhost/api/projects/p1/provision", {
        method: "POST",
      }),
      { params: { id: "p1" } },
    );

    expect(response.status).toBe(200);
    expect(mocks.resolveSpecForCodegen).toHaveBeenCalledWith(project);
  });

  it("billing usage POST 要求管理员且 viewer 不写入", async () => {
    mocks.requireWorkspaceMember.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: "forbidden" }, { status: 403 }),
    });
    const { POST } = await import("@/app/api/billing/usage/route");
    const response = await POST(new NextRequest(
      "http://localhost/api/billing/usage",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: "ws1", metric: "codegen" }),
      },
    ));

    expect(response.status).toBe(403);
    expect(mocks.requireWorkspaceMember).toHaveBeenCalledWith("ws1", {
      requireAdminRole: true,
    });
    expect(mocks.recordUsage).not.toHaveBeenCalled();
  });

  it("generate-all 复用单栈 rate limit 并透传 userId", async () => {
    mocks.fetchProjectWithAccess.mockResolvedValue({
      ok: true,
      project: { id: "p1" },
    });
    mocks.getApiUser.mockResolvedValue({ id: "u1" });
    mocks.enforceRateLimit.mockResolvedValue(null);
    for (const run of [mocks.runFlutter, mocks.runWechat, mocks.runHarmony]) {
      run.mockResolvedValue({ id: "run", status: "completed" });
    }

    const { POST } = await import(
      "@/app/api/projects/[id]/codegen/generate-all/route"
    );
    const req = new NextRequest(
      "http://localhost/api/projects/p1/codegen/generate-all",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    const response = await POST(req, { params: { id: "p1" } });

    expect(response.status).toBe(200);
    expect(mocks.enforceRateLimit).toHaveBeenCalledWith(req, "codegen", "u1");
    expect(mocks.runFlutter).toHaveBeenCalledWith({ projectId: "p1", userId: "u1" });
    expect(mocks.runWechat).toHaveBeenCalledWith({ projectId: "p1", userId: "u1" });
    expect(mocks.runHarmony).toHaveBeenCalledWith({ projectId: "p1", userId: "u1" });
  });
});
