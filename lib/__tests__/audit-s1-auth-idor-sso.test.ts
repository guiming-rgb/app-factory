import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { createHash } from "crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

const state = vi.hoisted(() => ({
  authEnabled: true,
  apiUser: { id: "u_viewer" } as { id: string } | null,
  projects: new Map<string, Record<string, any>>(),
  members: new Map<string, string>(), // `${wsId}:${userId}` -> role
  runs: new Map<string, Record<string, any>>(),
  apiKeys: new Map<string, Record<string, any>>(),
  specVersions: new Map<string, Record<string, any>>(),
  requireAdminResult: null as
    | { ok: true; user: { id: string } }
    | { ok: false; response: NextResponse }
    | null,
  cachedArtifact: null as any,
  insertProjectFails: false,
  usageLogsGteCalls: [] as Array<[string, string]>,
  markRunFailedCalls: [] as Array<[string, string]>,
  markProjectFailedCalls: [] as Array<[string, string]>,
  tryConsumeQuota: vi.fn(),
  refundQuota: vi.fn(),
  runFlutterSync: vi.fn(),
  runWechatSync: vi.fn(),
  runHarmonySync: vi.fn(),
  recordProjectCodegenUsage: vi.fn(),
  checkProjectCodegenEntitlement: vi.fn(),
  handleSSOCallback: vi.fn(),
  enforceRateLimit: vi.fn(),
  pushCodegenRunToGitHub: vi.fn(),
  prepareProjectWorkflow: vi.fn(),
  redirectMock: vi.fn((url: string) => {
    const err: any = new Error(`NEXT_REDIRECT:${url}`);
    err.redirectUrl = url;
    throw err;
  }),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => state.redirectMock(url),
}));

vi.mock("@/lib/auth-config", () => ({
  isAuthEnabled: () => state.authEnabled,
}));

vi.mock("@/lib/auth/api-user", () => ({
  getApiUser: async () => state.apiUser,
  unauthorizedResponse: () => NextResponse.json({ error: "请先登录" }, { status: 401 }),
}));

vi.mock("@/lib/auth/require-admin", () => ({
  requireAdmin: async () =>
    state.requireAdminResult ?? {
      ok: false as const,
      response: NextResponse.json({ error: "仅平台管理员" }, { status: 403 }),
    },
}));

vi.mock("@/lib/auth/rate-limit", () => ({
  enforceRateLimit: (...args: any[]) => state.enforceRateLimit(...args),
}));

vi.mock("@/lib/auth/require-project-access", () => ({
  guardProjectAccess: async () => null,
  fetchProjectWithAccess: async (id: string) => {
    const p = state.projects.get(id);
    if (!p) {
      return { ok: false as const, response: NextResponse.json({ error: "项目不存在" }, { status: 404 }) };
    }
    return { ok: true as const, user: state.apiUser, project: p };
  },
}));

vi.mock("@/lib/supabase", () => ({
  getSupabaseAdmin: () => ({
    from: (table: string) => {
      const filters: Array<(row: Record<string, any>) => boolean> = [];
      let op: "select" | "insert" | "update" = "select";
      let payload: any = null;

      const rows = (): Record<string, any>[] => {
        if (table === "projects") return [...state.projects.values()];
        if (table === "workspace_members") {
          return [...state.members.entries()].map(([k, role]) => {
            const [workspace_id, user_id] = k.split(":");
            return { workspace_id, user_id, role };
          });
        }
        if (table === "codegen_runs") return [...state.runs.values()];
        if (table === "api_keys") return [...state.apiKeys.values()];
        if (table === "spec_versions") return [...state.specVersions.values()];
        if (table === "usage_logs") return [];
        if (table === "memories") return [];
        return [];
      };

      const execute = () => {
        if (op === "insert") {
          if (table === "projects" && state.insertProjectFails) {
            return { data: null, error: { message: "db insert failed" } };
          }
          const created = { id: `new-${table}-1`, ...payload };
          if (table === "projects") state.projects.set(created.id, created);
          return { data: created, error: null };
        }
        if (op === "update") {
          return { data: null, error: null };
        }
        const matched = rows().filter((r) => filters.every((f) => f(r)));
        return { data: matched, count: matched.length, error: null };
      };

      const q: any = {
        select: () => q,
        insert: (p: any) => { op = "insert"; payload = p; return q; },
        update: (p: any) => { op = "update"; payload = p; return q; },
        eq: (c: string, v: any) => { filters.push((r) => r[c] === v); return q; },
        in: (c: string, vs: any[]) => { filters.push((r) => vs.includes(r[c])); return q; },
        is: (c: string, v: any) => { filters.push((r) => r[c] === v); return q; },
        gte: (c: string, v: string) => {
          if (table === "usage_logs") state.usageLogsGteCalls.push([c, v]);
          filters.push((r) => String(r[c] ?? "") >= v);
          return q;
        },
        lt: (c: string, v: string) => {
          filters.push((r) => String(r[c] ?? "") < v);
          return q;
        },
        order: () => q,
        range: () => q,
        limit: () => q,
        single: async () => {
          const res = execute();
          const row = Array.isArray(res.data) ? res.data[0] : res.data;
          return { data: row ?? null, error: res.error ?? (row ? null : { message: "not found" }) };
        },
        maybeSingle: async () => {
          const res = execute();
          const row = Array.isArray(res.data) ? res.data[0] : res.data;
          return { data: row ?? null, error: res.error };
        },
        then: (resolve: any, reject?: any) => Promise.resolve(execute()).then(resolve, reject),
      };
      return q;
    },
  }),
}));

vi.mock("@/lib/auth/quota", () => ({
  tryConsumeQuota: (...args: any[]) => state.tryConsumeQuota(...args),
  refundQuota: (...args: any[]) => state.refundQuota(...args),
  getUserQuota: vi.fn(),
  incrementUsage: vi.fn(),
}));

vi.mock("@/lib/billing/project-codegen-entitlement", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/billing/project-codegen-entitlement")>();
  return {
    ...actual,
    checkProjectCodegenEntitlement: (...args: any[]) =>
      state.checkProjectCodegenEntitlement(...args),
    requireCodegenEntitlement: async (projectId: string) => {
      const e = await state.checkProjectCodegenEntitlement(projectId, 1);
      if (!e.allowed) throw new actual.CodegenQuotaError(e.reason ?? "额度不足");
      return e;
    },
    recordProjectCodegenUsage: (...args: any[]) =>
      state.recordProjectCodegenUsage(...args),
  };
});

vi.mock("@/lib/codegen/latest-artifact", () => ({
  tryReadLatestCompletedArtifact: async () => state.cachedArtifact,
}));

vi.mock("@/lib/app-spec/resolve-spec", () => ({
  resolveSpecForCodegen: async () => ({
    source: "user-edited",
    spec: {
      specVersion: "0.1.0",
      appName: "demo_app",
      displayName: "Demo",
      screens: [],
      entities: [],
    },
  }),
}));

vi.mock("@/lib/codegen/run-flutter-sync", () => ({
  runFlutterCodegenSync: (...args: any[]) => state.runFlutterSync(...args),
}));
vi.mock("@/lib/codegen/run-wechat-sync", () => ({
  runWechatCodegenSync: (...args: any[]) => state.runWechatSync(...args),
}));
vi.mock("@/lib/codegen/run-harmony-sync", () => ({
  runHarmonyCodegenSync: (...args: any[]) => state.runHarmonySync(...args),
}));

vi.mock("@/lib/codegen/runs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/codegen/runs")>();
  return {
    ...actual,
    findActiveCodegenRuns: async () => ({}),
    getCodegenRun: async (runId: string) => (state.runs.get(runId) as any) ?? null,
    markCodegenRunFailed: async (runId: string, msg: string) => {
      state.markRunFailedCalls.push([runId, msg]);
    },
  };
});

vi.mock("@/lib/workflow", () => ({
  WORKFLOW_ERROR_ALREADY_RUNNING: "ALREADY_RUNNING",
  prepareProjectWorkflow: (...args: any[]) => state.prepareProjectWorkflow(...args),
  markProjectFailed: async (projectId: string, msg: string) => {
    state.markProjectFailedCalls.push([projectId, msg]);
  },
}));

vi.mock("@/lib/github/push-token", () => ({
  isGitHubPushConfigured: () => true,
}));
vi.mock("@/lib/github/push-codegen-run", () => ({
  pushCodegenRunToGitHub: (...args: any[]) => state.pushCodegenRunToGitHub(...args),
}));
vi.mock("@/lib/enterprise/sso-service", () => ({
  handleSSOCallback: (...args: any[]) => state.handleSSOCallback(...args),
}));

import { guardProjectWriteAccess } from "@/lib/auth/project-write-access";
import {
  InngestAuthorizationError,
  assertInngestCodegenRunAccess,
  assertInngestProjectAccess,
} from "@/lib/auth/inngest-project-auth";
import { safeRedirectPath } from "@/lib/auth/safe-redirect";
import { withCodegenEntitlement } from "@/lib/billing/project-codegen-entitlement";
import { encodeSsoStateCookieValue } from "@/lib/enterprise/sso-cookie";
import { handleCodegenFailure } from "@/lib/inngest/codegen-functions";
import { generateProjectReport } from "@/lib/inngest/functions";
import { checkCodegenInngestPreflight } from "@/lib/codegen/inngest-preflight";
import { getGlobalUsageStats, loadAdminDashboardStats } from "@/lib/usage-dashboard";
import { config as middlewareConfig } from "@/middleware";

describe("Stage S1-C: Auth RBAC, twin write routes, IDOR, Dashboard, Middleware, Inngest & SSO", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.authEnabled = true;
    state.apiUser = { id: "u_viewer" };
    state.projects.clear();
    state.members.clear();
    state.runs.clear();
    state.apiKeys.clear();
    state.specVersions.clear();
    state.cachedArtifact = null;
    state.insertProjectFails = false;
    state.usageLogsGteCalls = [];
    state.markRunFailedCalls = [];
    state.markProjectFailedCalls = [];
    state.enforceRateLimit.mockResolvedValue(null);
    state.tryConsumeQuota.mockResolvedValue({ ok: true });
    state.refundQuota.mockResolvedValue(undefined);
    state.checkProjectCodegenEntitlement.mockResolvedValue({
      allowed: true,
      workspaceId: "ws1",
      ownerId: "u_creator",
    });
    state.runFlutterSync.mockResolvedValue({
      id: "r-fl",
      status: "completed",
      executionClaimed: true,
    });
    state.runWechatSync.mockResolvedValue({
      id: "r-wx",
      status: "completed",
      executionClaimed: true,
    });
    state.runHarmonySync.mockResolvedValue({
      id: "r-hm",
      status: "completed",
      executionClaimed: true,
    });

    state.projects.set("p_ws", {
      id: "p_ws",
      title: "Team App",
      idea: "Team idea",
      owner_id: "u_creator",
      workspace_id: "ws1",
      final_report: null,
      spec_override: null,
    });
    state.members.set("ws1:u_editor", "editor");
    state.members.set("ws1:u_viewer", "viewer");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("H-02: workspace_members is authoritative over owner_id — demoted or removed creator is blocked in both HTTP and Inngest", async () => {
    // 原创建者被移出工作区（不在 workspace_members 中）
    state.apiUser = { id: "u_creator" };
    const removedRes = await guardProjectWriteAccess("p_ws");
    expect(removedRes?.status).toBe(403);
    await expect(assertInngestProjectAccess("p_ws", "u_creator")).rejects.toBeInstanceOf(
      InngestAuthorizationError,
    );

    // 原创建者被降级为 viewer
    state.members.set("ws1:u_creator", "viewer");
    const demotedRes = await guardProjectWriteAccess("p_ws");
    expect(demotedRes?.status).toBe(403);
    await expect(assertInngestProjectAccess("p_ws", "u_creator")).rejects.toBeInstanceOf(
      InngestAuthorizationError,
    );

    // 同工作区 editor 正常放行
    state.apiUser = { id: "u_editor" };
    expect(await guardProjectWriteAccess("p_ws")).toBeNull();
    await expect(assertInngestProjectAccess("p_ws", "u_editor")).resolves.toBeUndefined();
  });

  it("A-02: all twin write routes block workspace viewer with 403", async () => {
    state.apiUser = { id: "u_viewer" };
    const reqJson = (url: string, method = "POST", body: unknown = {}) =>
      new NextRequest(url, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const generateRoute = await import("@/app/api/projects/[id]/generate/route");
    expect((await generateRoute.POST(reqJson("http://localhost/api/projects/p_ws/generate"), { params: { id: "p_ws" } })).status).toBe(403);

    const wechatRoute = await import("@/app/api/projects/[id]/codegen/wechat/route");
    expect((await wechatRoute.POST(reqJson("http://localhost/api/projects/p_ws/codegen/wechat"), { params: { id: "p_ws" } })).status).toBe(403);

    const harmonyRoute = await import("@/app/api/projects/[id]/codegen/harmony/route");
    expect((await harmonyRoute.POST(reqJson("http://localhost/api/projects/p_ws/codegen/harmony"), { params: { id: "p_ws" } })).status).toBe(403);

    const pushAllRoute = await import("@/app/api/projects/[id]/codegen/github-push-all/route");
    expect((await pushAllRoute.POST(reqJson("http://localhost/api/projects/p_ws/codegen/github-push-all"), { params: { id: "p_ws" } })).status).toBe(403);

    const pushRunRoute = await import("@/app/api/projects/[id]/codegen/runs/[runId]/github-push/route");
    expect((await pushRunRoute.POST(reqJson("http://localhost/api/projects/p_ws/codegen/runs/r1/github-push"), { params: { id: "p_ws", runId: "r1" } })).status).toBe(403);

    const specRoute = await import("@/app/api/projects/[id]/spec/route");
    expect((await specRoute.PUT(reqJson("http://localhost/api/projects/p_ws/spec", "PUT", { spec: {} }), { params: { id: "p_ws" } })).status).toBe(403);
    expect((await specRoute.DELETE(new NextRequest("http://localhost/api/projects/p_ws/spec", { method: "DELETE" }), { params: { id: "p_ws" } })).status).toBe(403);

    const specVersionsRoute = await import("@/app/api/projects/[id]/spec/versions/route");
    expect((await specVersionsRoute.POST(reqJson("http://localhost/api/projects/p_ws/spec/versions", "POST", { versionId: "v1" }), { params: { id: "p_ws" } })).status).toBe(403);

    const versionsRoute = await import("@/app/api/projects/[id]/versions/route");
    expect((await versionsRoute.POST(reqJson("http://localhost/api/projects/p_ws/versions"), { params: { id: "p_ws" } })).status).toBe(403);

    const versionRestoreRoute = await import("@/app/api/projects/[id]/versions/[versionId]/route");
    expect((await versionRestoreRoute.POST(reqJson("http://localhost/api/projects/p_ws/versions/v1"), { params: { id: "p_ws", versionId: "v1" } })).status).toBe(403);

    const cloneRoute = await import("@/app/api/projects/[id]/clone/route");
    expect((await cloneRoute.POST(reqJson("http://localhost/api/projects/p_ws/clone"), { params: { id: "p_ws" } })).status).toBe(403);

    const memoriesRoute = await import("@/app/api/projects/[id]/memories/route");
    expect((await memoriesRoute.POST(reqJson("http://localhost/api/projects/p_ws/memories", "POST", { content: "hi" }), { params: { id: "p_ws" } })).status).toBe(403);

    const memoryDeleteRoute = await import("@/app/api/projects/[id]/memories/[memoryId]/route");
    expect((await memoryDeleteRoute.DELETE(new NextRequest("http://localhost/api/projects/p_ws/memories/m1", { method: "DELETE" }), { params: { id: "p_ws", memoryId: "m1" } })).status).toBe(403);

    // export-* 在缓存未命中时触发生成属于写操作 → viewer 被拦 403；缓存命中时纯只读下载 → viewer 允许 200
    const exportFlutter = await import("@/app/api/projects/[id]/export-flutter/route");
    const exportWechat = await import("@/app/api/projects/[id]/export-wechat/route");
    const exportHarmony = await import("@/app/api/projects/[id]/export-harmony/route");

    state.cachedArtifact = null;
    expect((await exportFlutter.GET(new NextRequest("http://localhost/api/projects/p_ws/export-flutter"), { params: { id: "p_ws" } })).status).toBe(403);
    expect((await exportWechat.GET(new NextRequest("http://localhost/api/projects/p_ws/export-wechat"), { params: { id: "p_ws" } })).status).toBe(403);
    expect((await exportHarmony.GET(new NextRequest("http://localhost/api/projects/p_ws/export-harmony"), { params: { id: "p_ws" } })).status).toBe(403);
    expect((await exportFlutter.POST(reqJson("http://localhost/api/projects/p_ws/export-flutter"), { params: { id: "p_ws" } })).status).toBe(403);

    state.cachedArtifact = {
      buffer: Buffer.from("PK\x03\x04cached"),
      fileName: "demo.zip",
      displayName: "Demo",
    };
    expect((await exportFlutter.GET(new NextRequest("http://localhost/api/projects/p_ws/export-flutter"), { params: { id: "p_ws" } })).status).toBe(200);
  });

  it("A-02: clone charges current editor (not original creator) and refunds quota when project insert fails", async () => {
    state.apiUser = { id: "u_editor" };
    state.insertProjectFails = true;
    const { POST } = await import("@/app/api/projects/[id]/clone/route");
    const res = await POST(
      new NextRequest("http://localhost/api/projects/p_ws/clone", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "My Copy" }),
      }),
      { params: { id: "p_ws" } },
    );

    expect(res.status).toBe(500);
    expect(state.tryConsumeQuota).toHaveBeenCalledWith("u_editor", "project");
    expect(state.refundQuota).toHaveBeenCalledWith("u_editor", "project");
  });

  it("A-02 & M-01: webhook/codegen enforces API key write scopes, dedupes targets, bills only newly claimed runs, and withCodegenEntitlement skips re-entry", async () => {
    const rawReadOnlyKey = "af_ro_key";
    const rawWriteKey = "af_rw_key";
    state.apiKeys.set("k1", {
      key_hash: createHash("sha256").update(rawReadOnlyKey).digest("hex"),
      user_id: "u_editor",
      scopes: ["projects:read"],
    });
    state.apiKeys.set("k2", {
      key_hash: createHash("sha256").update(rawWriteKey).digest("hex"),
      user_id: "u_editor",
      scopes: ["codegen:write"],
    });

    const { POST } = await import("@/app/api/webhook/codegen/route");

    // 1) 无 codegen:write scope 的 API Key 被拒绝 403
    const roRes = await POST(
      new NextRequest("http://localhost/api/webhook/codegen", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": rawReadOnlyKey },
        body: JSON.stringify({ projectId: "p_ws", targets: ["flutter"] }),
      }),
    );
    expect(roRes.status).toBe(403);

    // 2) 重复 targets=['flutter','flutter'] 去重为 1 次并透传 userId
    const rwRes = await POST(
      new NextRequest("http://localhost/api/webhook/codegen", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": rawWriteKey },
        body: JSON.stringify({ projectId: "p_ws", targets: ["flutter", "flutter"] }),
      }),
    );
    expect(rwRes.status).toBe(200);
    expect(state.checkProjectCodegenEntitlement).toHaveBeenCalledWith("p_ws", 1);
    expect(state.runFlutterSync).toHaveBeenCalledTimes(1);
    expect(state.runFlutterSync).toHaveBeenCalledWith({ projectId: "p_ws", userId: "u_editor" });
    expect(state.recordProjectCodegenUsage).toHaveBeenCalledTimes(1);

    // 3) withCodegenEntitlement 遇到重入（executionClaimed=false）不重复扣费
    state.recordProjectCodegenUsage.mockClear();
    await withCodegenEntitlement("p_ws", async () => ({
      id: "r-existing",
      status: "running",
      executionClaimed: false,
    }));
    expect(state.recordProjectCodegenUsage).not.toHaveBeenCalled();
  });

  it("A-09: versions/diff blocks cross-project IDOR with 404 without leaking other project's spec", async () => {
    state.specVersions.set("v_mine", {
      id: "v_mine",
      project_id: "p_ws",
      version_number: 1,
      spec: { screens: [{ id: "home", title: "Mine" }], entities: [] },
      changelog: null,
      created_by: "u_editor",
      created_at: "2026-11-28T00:00:00Z",
    });
    state.specVersions.set("v_victim", {
      id: "v_victim",
      project_id: "p_victim_secret",
      version_number: 1,
      spec: { screens: [{ id: "secret_vault", title: "Top Secret" }], entities: [] },
      changelog: null,
      created_by: "u_victim",
      created_at: "2026-11-28T00:00:00Z",
    });

    const { GET } = await import("@/app/api/projects/[id]/versions/diff/route");
    const res = await GET(
      new NextRequest("http://localhost/api/projects/p_ws/versions/diff?from=v_mine&to=v_victim"),
      { params: { id: "p_ws" } },
    );
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain("secret_vault");
  });

  it("A-10 & M-05: middleware protects /api & /dashboard without prefetch bypass; /dashboard enforces requireAdmin; /api/dashboard sets private, no-store & applies days filter", async () => {
    // 1) middleware matcher 必须独立覆盖 /api/:path* 与 /dashboard 且不带 prefetch 跳过
    expect(middlewareConfig.matcher).toContain("/api/:path*");
    expect(middlewareConfig.matcher).toContain("/dashboard");
    expect(middlewareConfig.matcher).toContain("/projects/:path*");

    // 2) /dashboard SSR 页面必须通过 loadAdminDashboardStats（内含 requireAdmin），对非管理员返回 forbidden 且绝不查询全局用量；对未登录返回 unauthenticated
    const dashboardPageSrc = readFileSync(
      path.join(process.cwd(), "app/dashboard/page.tsx"),
      "utf8",
    );
    expect(dashboardPageSrc).toContain("loadAdminDashboardStats(");
    expect(dashboardPageSrc).not.toContain("getGlobalUsageStats(");

    state.requireAdminResult = {
      ok: false,
      response: NextResponse.json({ error: "仅管理员" }, { status: 403 }),
    };
    expect(await loadAdminDashboardStats(30)).toEqual({ status: "forbidden" });
    expect(state.usageLogsGteCalls).toHaveLength(0);

    state.requireAdminResult = {
      ok: false,
      response: NextResponse.json({ error: "请先登录" }, { status: 401 }),
    };
    expect(await loadAdminDashboardStats(30)).toEqual({ status: "unauthenticated" });
    expect(state.usageLogsGteCalls).toHaveLength(0);

    // 3) GET /api/dashboard 返回 private, no-store 且按 days 过滤 created_at
    state.requireAdminResult = { ok: true, user: { id: "admin-1" } };
    const { GET } = await import("@/app/api/dashboard/route");
    const res = await GET(new NextRequest("http://localhost/api/dashboard?days=7"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(state.usageLogsGteCalls.length).toBeGreaterThanOrEqual(1);
    expect(state.usageLogsGteCalls[0]![0]).toBe("created_at");

    // 直接调用 getGlobalUsageStats(7) 也带 gte 时间窗
    state.usageLogsGteCalls = [];
    await getGlobalUsageStats(7);
    expect(state.usageLogsGteCalls).toHaveLength(1);
  });

  it("H-01: SSO /callback defaults to 501 & clears both cookies; when enabled, rejects unsigned/forged sso_state cookies", async () => {
    const { GET, POST } = await import("@/app/api/enterprise/sso/callback/route");

    // 默认未开启 ENTERPRISE_SSO_ENABLED=1 → POST & GET 均返回 501 且清空两个 Cookie
    vi.stubEnv("ENTERPRISE_SSO_ENABLED", "");
    const postDisabled = await POST(
      new NextRequest("http://localhost/api/enterprise/sso/callback", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id_token: "tok", state: "s1" }),
      }),
    );
    expect(postDisabled.status).toBe(501);
    expect(postDisabled.headers.get("set-cookie")).toContain("sso_state=;");
    expect(postDisabled.headers.get("set-cookie")).toContain("sso_exchange=;");

    const getDisabled = await GET(
      new NextRequest("http://localhost/api/enterprise/sso/callback?id_token=tok&state=s1"),
    );
    expect(getDisabled.status).toBe(501);
    expect(state.handleSSOCallback).not.toHaveBeenCalled();

    // 显式开启后，未签名 base64url cookie 或被篡改签名的 cookie 一律被 HMAC 拒之门外（401）
    vi.stubEnv("ENTERPRISE_SSO_ENABLED", "1");
    vi.stubEnv("SSO_STATE_SECRET", "real-server-secret");

    const unsignedCookie = `sso_state=${Buffer.from(
      JSON.stringify({ state: "s1", nonce: "n1", workspaceId: "ws1" }),
      "utf8",
    ).toString("base64url")}`;
    const unsignedRes = await POST(
      new NextRequest("http://localhost/api/enterprise/sso/callback", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: unsignedCookie },
        body: JSON.stringify({ id_token: "tok", state: "s1" }),
      }),
    );
    expect(unsignedRes.status).toBe(401);
    expect(state.handleSSOCallback).not.toHaveBeenCalled();

    const validCookieVal = encodeSsoStateCookieValue({
      state: "s1",
      nonce: "n1",
      workspaceId: "ws1",
    });
    const tamperedCookie = `sso_state=${validCookieVal.slice(0, -4)}AAAA`;
    const tamperedRes = await POST(
      new NextRequest("http://localhost/api/enterprise/sso/callback", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: tamperedCookie },
        body: JSON.stringify({ id_token: "tok", state: "s1" }),
      }),
    );
    expect(tamperedRes.status).toBe(401);
    expect(state.handleSSOCallback).not.toHaveBeenCalled();
  });

  it("H-03: Inngest validates runId belongs to projectId, auth failures never corrupt target run/project, and production ignores INNGEST_DEV=1", async () => {
    state.runs.set("run-other-proj", {
      id: "run-other-proj",
      project_id: "p_other_victim",
      status: "running",
    });

    // 1) runId 与 projectId 不匹配直接抛 InngestAuthorizationError
    await expect(
      assertInngestCodegenRunAccess("p_ws", "run-other-proj", "u_editor"),
    ).rejects.toBeInstanceOf(InngestAuthorizationError);

    // 2) onFailure 收到 InngestAuthorizationError 不得把目标 run 或 project 标为 failed
    await handleCodegenFailure({
      event: { data: { event: { data: { runId: "run-other-proj", projectId: "p_ws" } } } },
      error: new InngestAuthorizationError("forbidden: workspace role lacks write permission"),
    });
    expect(state.markRunFailedCalls).toHaveLength(0);

    // 3) 即使非鉴权错误，若 runId 不属于 event.projectId，也不得把别人的 run 标为 failed
    await handleCodegenFailure({
      event: { data: { event: { data: { runId: "run-other-proj", projectId: "p_ws" } } } },
      error: new Error("transient boom"),
    });
    expect(state.markRunFailedCalls).toHaveLength(0);

    // 4) generateProjectReport onFailure 遇到 InngestAuthorizationError 不反伤目标项目
    const reportOnFailure = (generateProjectReport as any).opts.onFailure as (ctx: {
      event: any;
      error: Error;
    }) => Promise<void>;
    await reportOnFailure({
      event: { data: { event: { data: { projectId: "p_ws" } } } },
      error: new InngestAuthorizationError("forbidden: workspace role lacks write permission"),
    });
    expect(state.markProjectFailedCalls).toHaveLength(0);

    // 5) 生产环境忽略 INNGEST_DEV=1，强制要求 Cloud 密钥
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("INNGEST_DEV", "1");
    vi.stubEnv("INNGEST_EVENT_KEY", "");
    vi.stubEnv("INNGEST_SIGNING_KEY", "");
    const preflight = await checkCodegenInngestPreflight();
    expect(preflight.mode).toBe("production");
    expect(preflight.ok).toBe(false);
  });

  it("LOW-1: safeRedirectPath rejects protocol-relative, backslash, absolute URL and control chars", () => {
    expect(safeRedirectPath("//evil.com/phish")).toBe("/projects");
    expect(safeRedirectPath("/\\evil.com/phish")).toBe("/projects");
    expect(safeRedirectPath("https://evil.com")).toBe("/projects");
    expect(safeRedirectPath("javascript:alert(1)")).toBe("/projects");
    expect(safeRedirectPath("/projects\r\nX-Inject:1")).toBe("/projects");
    expect(safeRedirectPath("/projects/p1?tab=spec")).toBe("/projects/p1?tab=spec");
  });
});
