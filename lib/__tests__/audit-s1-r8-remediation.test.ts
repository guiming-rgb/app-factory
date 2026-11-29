import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { NonRetriableError } from "inngest";

type Row = Record<string, any>;

const state = vi.hoisted(() => ({
  authEnabled: true,
  apiUser: { id: "u-owner" } as { id: string; email?: string } | null,
  requireAdminResult: { ok: true } as { ok: true } | { ok: false; response: NextResponse },
  requireWorkspaceMemberResult: { ok: true } as
    | { ok: true }
    | { ok: false; response: NextResponse },
  middlewareUser: null as { id: string } | null,
  tables: {} as Record<string, Row[]>,
  tableErrors: {} as Record<string, { message: string } | null>,
  stripeSubs: {} as Record<string, any>,
  stripeSubsUpdate: vi.fn(),
  stripeCheckoutCreate: vi.fn(),
  stripeCustomersCreate: vi.fn(),
  cleanupForgeRemoteResources: vi.fn(async (..._args: any[]) => undefined),
  deletedAuthUsers: [] as string[],
  orderCalls: [] as Array<{ table: string; col: string; ascending: boolean }>,
  rangeCalls: [] as Array<{ table: string; from: number; to: number }>,
  partnerLookup: vi.fn(),
  createSupabaseProject: vi.fn(),
  runProjectDDL: vi.fn(),
  createProjectMemory: vi.fn(async (..._args: any[]) => ({ memory: { id: "mem-1" } })),
}));

function getTable(table: string): Row[] {
  return (state.tables[table] ??= []);
}

function makeQuery(table: string) {
  let op: "select" | "insert" | "update" | "upsert" | "delete" = "select";
  let payload: any = null;
  let conflictCol = "";
  let ignoreDuplicates = false;
  const filters: Array<(row: Row) => boolean> = [];
  const sorts: Array<{ col: string; ascending: boolean }> = [];
  let rangeSlice: [number, number] | null = null;
  let limitCount: number | null = null;

  const exec = (): { data: any; error: { message: string } | null } => {
    const injectedErr = state.tableErrors[table];
    if (injectedErr) {
      return { data: null, error: injectedErr };
    }
    const rows = getTable(table);

    if (op === "insert") {
      const items = Array.isArray(payload) ? payload : [payload];
      const inserted = items.map((item, idx) => {
        const row = {
          id: item.id ?? `${table}-${rows.length + idx + 1}`,
          recorded_at: item.recorded_at ?? new Date().toISOString(),
          ...item,
        };
        rows.push(row);
        return row;
      });
      return { data: Array.isArray(payload) ? inserted : inserted[0], error: null };
    }

    if (op === "upsert") {
      const key = conflictCol || "id";
      const existing = rows.find((r) => r[key] === payload[key]);
      if (existing) {
        if (!ignoreDuplicates) {
          Object.assign(existing, payload);
        }
        return { data: existing, error: null };
      }
      const row = {
        id: payload.id ?? `${table}-${rows.length + 1}`,
        ...payload,
      };
      rows.push(row);
      return { data: row, error: null };
    }

    if (op === "update") {
      const matched = rows.filter((r) => filters.every((f) => f(r)));
      for (const r of matched) {
        Object.assign(r, payload);
      }
      return { data: matched, error: null };
    }

    if (op === "delete") {
      const matched = rows.filter((r) => filters.every((f) => f(r)));
      state.tables[table] = rows.filter((r) => !filters.every((f) => f(r)));
      return { data: matched, error: null };
    }

    let matched = rows.filter((r) => filters.every((f) => f(r)));
    if (sorts.length > 0) {
      matched = [...matched].sort((a, b) => {
        for (const s of sorts) {
          const av = String(a[s.col] ?? "");
          const bv = String(b[s.col] ?? "");
          if (av !== bv) {
            return s.ascending ? (av < bv ? -1 : 1) : av > bv ? -1 : 1;
          }
        }
        return 0;
      });
    }
    if (rangeSlice) {
      matched = matched.slice(rangeSlice[0], rangeSlice[1] + 1);
    }
    if (limitCount !== null) {
      matched = matched.slice(0, limitCount);
    }
    return { data: matched, error: null };
  };

  const q: any = {
    select: () => q,
    insert: (p: any) => {
      op = "insert";
      payload = p;
      return q;
    },
    update: (p: any) => {
      op = "update";
      payload = p;
      return q;
    },
    upsert: (p: any, opts?: { onConflict?: string; ignoreDuplicates?: boolean }) => {
      op = "upsert";
      payload = p;
      conflictCol = opts?.onConflict ?? "";
      ignoreDuplicates = Boolean(opts?.ignoreDuplicates);
      return q;
    },
    delete: () => {
      op = "delete";
      return q;
    },
    eq: (col: string, val: any) => {
      filters.push((r) => r[col] === val);
      return q;
    },
    in: (col: string, vals: any[]) => {
      filters.push((r) => vals.includes(r[col]));
      return q;
    },
    not: (col: string, _operator: string, val: any) => {
      filters.push((r) => r[col] !== val);
      return q;
    },
    gte: (col: string, val: string) => {
      filters.push((r) => String(r[col] ?? "") >= val);
      return q;
    },
    lt: (col: string, val: string) => {
      filters.push((r) => String(r[col] ?? "") < val);
      return q;
    },
    order: (col: string, opts?: { ascending?: boolean }) => {
      const ascending = opts?.ascending !== false;
      sorts.push({ col, ascending });
      state.orderCalls.push({ table, col, ascending });
      return q;
    },
    range: (from: number, to: number) => {
      rangeSlice = [from, to];
      state.rangeCalls.push({ table, from, to });
      return q;
    },
    limit: (n: number) => {
      limitCount = n;
      return q;
    },
    single: async () => {
      const res = exec();
      if (res.error) return { data: null, error: res.error };
      const row = Array.isArray(res.data) ? res.data[0] : res.data;
      return { data: row ?? null, error: row ? null : { message: "not found" } };
    },
    maybeSingle: async () => {
      const res = exec();
      if (res.error) return { data: null, error: res.error };
      const row = Array.isArray(res.data) ? res.data[0] : res.data;
      return { data: row ?? null, error: null };
    },
    then: (resolve: any, reject?: any) => Promise.resolve(exec()).then(resolve, reject),
  };
  return q;
}

vi.mock("@/lib/supabase", () => ({
  getSupabaseAdmin: () => ({
    from: (table: string) => makeQuery(table),
    auth: {
      admin: {
        getUserById: async (id: string) => ({
          data: { user: { id, email: `${id}@example.com` } },
        }),
        deleteUser: async (id: string) => {
          state.deletedAuthUsers.push(id);
          return { data: {}, error: null };
        },
      },
    },
  }),
}));

vi.mock("stripe", () => ({
  default: class FakeStripe {
    customers = {
      create: (...args: any[]) => state.stripeCustomersCreate(...args),
    };
    checkout = {
      sessions: {
        create: (...args: any[]) => state.stripeCheckoutCreate(...args),
      },
    };
    subscriptions = {
      retrieve: async (id: string) => {
        if (!state.stripeSubs[id]) {
          const err: any = new Error(`No such subscription: ${id}`);
          err.statusCode = 404;
          err.code = "resource_missing";
          throw err;
        }
        return state.stripeSubs[id];
      },
      update: (...args: any[]) => state.stripeSubsUpdate(...args),
    };
    webhooks = {
      constructEvent: (rawBody: string) => JSON.parse(rawBody),
    };
  },
}));

vi.mock("@/lib/auth-config", () => ({
  isAuthEnabled: () => state.authEnabled,
}));

vi.mock("@/lib/auth/api-user", () => ({
  getApiUser: async () => state.apiUser,
  unauthorizedResponse: () => NextResponse.json({ error: "请先登录" }, { status: 401 }),
}));

vi.mock("@/lib/auth/require-auth", () => ({
  requireAuth: async () =>
    state.apiUser
      ? { user: state.apiUser, error: null }
      : { user: null, error: NextResponse.json({ error: "请先登录" }, { status: 401 }) },
}));

vi.mock("@/lib/auth/require-admin", () => ({
  requireAdmin: async () => state.requireAdminResult,
}));

vi.mock("@/lib/auth/require-workspace-member", () => ({
  requireWorkspaceMember: async () => state.requireWorkspaceMemberResult,
}));

vi.mock("@/lib/auth/rate-limit", () => ({
  enforceRateLimit: async () => null,
}));

vi.mock("@/lib/auth/rate-limit-supabase", () => ({
  checkSupabaseRateLimit: async () => true,
}));

vi.mock("@/lib/supabase/middleware", () => ({
  updateSession: async () => ({
    user: state.middlewareUser,
    response: NextResponse.next(),
  }),
}));

vi.mock("@/lib/codegen/flutter-async-pipeline", () => ({
  cleanupForgeRemoteResources: (...args: any[]) =>
    state.cleanupForgeRemoteResources(...args),
}));

vi.mock("@/lib/enterprise/partner-program", () => ({
  getPartner: (...args: any[]) => state.partnerLookup(...args),
  listPartners: async () => [],
  registerPartner: async () => ({}),
  updatePartnerStatus: async () => undefined,
  generateReferralLink: async () => "https://example.com/ref",
  calculateCommission: async () => ({ amount: 0 }),
  payoutPartner: async () => undefined,
}));

vi.mock("@/lib/app-spec/resolve-spec", () => ({
  resolveSpecForCodegen: async () => ({
    spec: { appName: "demo", targets: { backend: {} } },
    source: "user-edited",
  }),
}));

vi.mock("@/lib/app-spec/generate-ddl", () => ({
  generateCreateTableDDL: () => ({ fullSql: "CREATE TABLE t (id uuid);" }),
}));

vi.mock("@/lib/supabase/provision-lock", () => ({
  claimProvision: async () => true,
  releaseProvision: async () => undefined,
}));

vi.mock("@/lib/supabase/provision", () => ({
  createSupabaseProject: (...args: any[]) => state.createSupabaseProject(...args),
  finishSupabaseProject: vi.fn(),
  runProjectDDL: (...args: any[]) => state.runProjectDDL(...args),
}));

vi.mock("@/lib/memories/server", () => ({
  createProjectMemory: (...args: any[]) => state.createProjectMemory(...args),
}));

vi.mock("@/lib/github/connections-server", () => ({
  exchangeGitHubOAuthCode: async () => ({
    accessToken: "gho_test",
    scope: "repo",
    tokenType: "bearer",
  }),
  fetchGitHubUserProfile: async () => ({ id: 42, login: "octocat" }),
  upsertGitHubConnection: async () => undefined,
}));

import {
  INNGEST_AUTH_ERROR_CODE,
  InngestAuthorizationError,
  assertInngestCodegenRunAccess,
  assertInngestProjectAccess,
  isInngestAuthorizationError,
} from "@/lib/auth/inngest-project-auth";
import { handleCodegenFailure } from "@/lib/inngest/codegen-functions";
import {
  cancelSubscription,
  createSubscription,
  resumeSubscription,
} from "@/lib/billing/subscriptions";
import { handleStripeWebhook } from "@/lib/billing/invoicing";
import { MAX_USAGE_AMOUNT, getUsageReport, recordUsage } from "@/lib/billing/usage";
import {
  checkPermission,
  transferOwnership,
} from "@/lib/workspace/team-service";
import {
  fetchProjectWithAccess,
  guardProjectAccess,
} from "@/lib/auth/require-project-access";
import {
  createGitHubOAuthState,
  verifyGitHubOAuthState,
} from "@/lib/github/oauth-state";

describe("Stage S1 Round 9 remediation (R8-1 ~ R8-6) adversarial regressions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.authEnabled = true;
    state.apiUser = { id: "u-owner", email: "owner@example.com" };
    state.requireAdminResult = { ok: true };
    state.requireWorkspaceMemberResult = { ok: true };
    state.middlewareUser = null;
    state.tables = {};
    state.tableErrors = {};
    state.stripeSubs = {};
    state.deletedAuthUsers = [];
    state.orderCalls = [];
    state.rangeCalls = [];

    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_r8");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_test_r8");
    vi.stubEnv("STRIPE_PRICE_PRO_MONTHLY", "price_pro_m");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
    vi.stubEnv("GITHUB_OAUTH_CLIENT_ID", "gh_client_id");
    vi.stubEnv("GITHUB_OAUTH_CLIENT_SECRET", "gh_client_secret");
    vi.stubEnv("GITHUB_OAUTH_STATE_SECRET", "gh_state_secret_for_tests");

    state.stripeCustomersCreate.mockResolvedValue({ id: "cus_r8" });
    state.stripeCheckoutCreate.mockResolvedValue({
      url: "https://checkout.stripe.com/r8",
    });
    state.stripeSubsUpdate.mockResolvedValue({
      id: "sub_1",
      status: "active",
      cancel_at: 1893456000,
    });
    state.partnerLookup.mockResolvedValue({
      id: "partner-1",
      email: "partner@secret.io",
      commissionRate: 15,
    });
    state.createSupabaseProject.mockResolvedValue({
      ok: true,
      projectId: "ref-r8",
      url: "https://ref-r8.supabase.co",
      anonKey: "anon-r8",
    });
    state.runProjectDDL.mockResolvedValue({ ok: true, tablesCreated: ["t"] });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // ── R8-1 ──────────────────────────────────────────────────────
  describe("R8-1: Inngest real serializeError/deserializeError, fail-closed onFailure & retryable DB errors", () => {
    it("survives real Inngest serializeError -> JSON -> deserializeError round-trip as NonRetriableError", async () => {
      const errorsModuleUrl = pathToFileURL(
        path.resolve(process.cwd(), "node_modules/inngest/helpers/errors.js"),
      ).href;
      const inngestErrors = (await import(errorsModuleUrl)) as {
        serializeError: (err: unknown) => Record<string, unknown>;
        deserializeError: (serialized: unknown) => Error;
      };

      const original = new InngestAuthorizationError("workspace viewer denied");
      expect(original.name).toBe("NonRetriableError");
      expect(original instanceof NonRetriableError).toBe(true);
      expect(original.message).toBe("forbidden: workspace viewer denied");

      const wireJson = JSON.stringify(inngestErrors.serializeError(original));
      const deserialized = inngestErrors.deserializeError(JSON.parse(wireJson));

      expect(deserialized).toBeInstanceOf(NonRetriableError);
      expect(deserialized.name).toBe("NonRetriableError");
      expect((deserialized as { code?: string }).code).toBe(INNGEST_AUTH_ERROR_CODE);
      expect(isInngestAuthorizationError(deserialized)).toBe(true);

      // 普通 NonRetriableError（非鉴权失败）绝不被误判为鉴权错误
      const nonAuth = inngestErrors.deserializeError(
        JSON.parse(JSON.stringify(inngestErrors.serializeError(new NonRetriableError("quota exceeded")))),
      );
      expect(isInngestAuthorizationError(nonAuth)).toBe(false);
    });

    it("handleCodegenFailure is fail-closed when projectId is missing, mismatched, or error is deserialized auth error", async () => {
      const errorsModuleUrl = pathToFileURL(
        path.resolve(process.cwd(), "node_modules/inngest/helpers/errors.js"),
      ).href;
      const inngestErrors = (await import(errorsModuleUrl)) as {
        serializeError: (err: unknown) => Record<string, unknown>;
        deserializeError: (serialized: unknown) => Error;
      };

      state.tables.codegen_runs = [
        {
          id: "victim-run",
          project_id: "victim-proj",
          target: "flutter",
          status: "running",
          metadata: {},
        },
      ];

      // 攻击 1：伪造缺省 projectId 事件 + 普通错误 → 必须 Fail-Closed 不伤及 victim-run
      await handleCodegenFailure({
        event: {
          data: {
            event: { data: { runId: "victim-run" } },
          },
        },
        error: new Error("missing projectId"),
      });
      expect(state.tables.codegen_runs[0].status).toBe("running");
      expect(state.cleanupForgeRemoteResources).not.toHaveBeenCalled();

      // 攻击 2：伪造错配 projectId → 必须 Fail-Closed 跳过
      await handleCodegenFailure({
        event: {
          data: {
            event: { data: { projectId: "attacker-proj", runId: "victim-run" } },
          },
        },
        error: new Error("network boom"),
      });
      expect(state.tables.codegen_runs[0].status).toBe("running");
      expect(state.cleanupForgeRemoteResources).not.toHaveBeenCalled();

      // 攻击 3：经真实 Inngest 反序列化后的鉴权错误 → 绝不把合法 run 标败
      const wireAuthErr = inngestErrors.deserializeError(
        JSON.parse(
          JSON.stringify(
            inngestErrors.serializeError(new InngestAuthorizationError("forged userId")),
          ),
        ),
      );
      await handleCodegenFailure({
        event: {
          data: {
            event: { data: { projectId: "victim-proj", runId: "victim-run" } },
          },
        },
        error: wireAuthErr,
      });
      expect(state.tables.codegen_runs[0].status).toBe("running");
      expect(state.cleanupForgeRemoteResources).not.toHaveBeenCalled();

      // 正常归属匹配的非鉴权错误 → 正常标败并清理远程资源
      await handleCodegenFailure({
        event: {
          data: {
            event: { data: { projectId: "victim-proj", runId: "victim-run" } },
          },
        },
        error: new Error("flutter build crashed"),
      });
      expect(state.tables.codegen_runs[0].status).toBe("failed");
      expect(state.cleanupForgeRemoteResources).toHaveBeenCalledWith("victim-run");
    });

    it("throws retryable Error (NOT InngestAuthorizationError) on transient DB errors, and removes dead assertInngestProjectOwner", async () => {
      state.tableErrors.projects = { message: "502 Bad Gateway" };
      await expect(assertInngestProjectAccess("p1", "u1")).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof Error &&
          !(err instanceof NonRetriableError) &&
          !isInngestAuthorizationError(err),
      );

      state.tableErrors.projects = null;
      state.tables.projects = [{ id: "p1", owner_id: "u1", workspace_id: "ws-1" }];
      state.tableErrors.workspace_members = { message: "connection timeout" };
      await expect(assertInngestProjectAccess("p1", "u1")).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof Error &&
          !(err instanceof NonRetriableError) &&
          !isInngestAuthorizationError(err),
      );

      state.tableErrors.workspace_members = null;
      state.tables.workspace_members = [
        { workspace_id: "ws-1", user_id: "u1", role: "editor" },
      ];
      state.tableErrors.codegen_runs = { message: "read timeout" };
      await expect(assertInngestCodegenRunAccess("p1", "r1", "u1")).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof Error &&
          !(err instanceof NonRetriableError) &&
          !isInngestAuthorizationError(err),
      );

      const authMod = await import("@/lib/auth/inngest-project-auth");
      expect("assertInngestProjectOwner" in authMod).toBe(false);
    });
  });

  // ── R8-2 ──────────────────────────────────────────────────────
  describe("R8-2: Non-terminal subscriptions, DB fail-closed, resumeSubscription & invoicing takeover", () => {
    it("blocks createSubscription (paid & free) on incomplete/unpaid Stripe subs and clears stripe_subscription_id on free switch after canceled", async () => {
      state.tables.workspaces = [{ id: "ws-1", name: "Team", owner_id: "u-owner" }];
      state.tables.workspace_subscriptions = [
        {
          id: "row-1",
          workspace_id: "ws-1",
          plan_id: "pro",
          status: "incomplete",
          stripe_subscription_id: "sub_inc",
          cancel_at: null,
        },
      ];

      await expect(createSubscription("ws-1", "pro")).rejects.toThrow(
        "already has an active subscription",
      );
      await expect(createSubscription("ws-1", "free")).rejects.toThrow(
        "already has an active subscription",
      );

      state.tables.workspace_subscriptions[0].status = "unpaid";
      await expect(createSubscription("ws-1", "pro")).rejects.toThrow(
        "already has an active subscription",
      );
      await expect(createSubscription("ws-1", "free")).rejects.toThrow(
        "already has an active subscription",
      );

      // 终态 canceled 后切 free 应清空 stripe_subscription_id 与 cancel_at
      state.tables.workspace_subscriptions[0].status = "canceled";
      state.tables.workspace_subscriptions[0].cancel_at = "2026-11-01T00:00:00.000Z";
      await createSubscription("ws-1", "free");
      expect(state.tables.workspace_subscriptions[0]).toMatchObject({
        plan_id: "free",
        status: "active",
        stripe_subscription_id: null,
        cancel_at: null,
      });
    });

    it("fails closed when workspace_subscriptions DB read errors on billing write paths and admin delete", async () => {
      state.tables.workspaces = [{ id: "ws-db", name: "DB", owner_id: "u-owner" }];
      state.tableErrors.workspace_subscriptions = { message: "connection reset" };

      await expect(createSubscription("ws-db", "pro")).rejects.toThrow("读取工作区订阅失败");
      await expect(cancelSubscription("ws-db")).rejects.toThrow("读取工作区订阅失败");
      await expect(resumeSubscription("ws-db")).rejects.toThrow("读取工作区订阅失败");

      const { PATCH } = await import("@/app/api/admin/workspaces-all/route");
      const res = await PATCH(
        new NextRequest("http://localhost/api/admin/workspaces-all", {
          method: "PATCH",
          body: JSON.stringify({ workspaceId: "ws-db", action: "delete" }),
        }),
      );
      expect(res.status).toBe(500);
      expect(state.tables.workspaces).toHaveLength(1);
    });

    it("resumeSubscription blocks non-live / non-canceling subs and persists Stripe's real status; cancelSubscription short-circuits ended subs", async () => {
      state.tables.workspaces = [{ id: "ws-res", name: "Res", owner_id: "u-owner" }];
      state.tables.workspace_subscriptions = [
        {
          id: "row-res",
          workspace_id: "ws-res",
          plan_id: "pro",
          status: "incomplete",
          stripe_subscription_id: "sub_inc",
          cancel_at: "2026-12-01T00:00:00.000Z",
        },
      ];

      await expect(resumeSubscription("ws-res")).rejects.toThrow("cannot be resumed");
      expect(state.stripeSubsUpdate).not.toHaveBeenCalled();

      state.tables.workspace_subscriptions[0].status = "canceled";
      await expect(resumeSubscription("ws-res")).rejects.toThrow("cannot be resumed");
      await cancelSubscription("ws-res");
      expect(state.stripeSubsUpdate).not.toHaveBeenCalled();

      // 有效但未安排取消 → 不可恢复
      state.tables.workspace_subscriptions[0].status = "active";
      state.tables.workspace_subscriptions[0].cancel_at = null;
      await expect(resumeSubscription("ws-res")).rejects.toThrow("cannot be resumed");

      // Stripe 返回非有效状态 → 拒绝洗白
      state.tables.workspace_subscriptions[0].status = "past_due";
      state.tables.workspace_subscriptions[0].cancel_at = "2026-12-01T00:00:00.000Z";
      state.stripeSubsUpdate.mockResolvedValueOnce({ id: "sub_inc", status: "unpaid" });
      await expect(resumeSubscription("ws-res")).rejects.toThrow("cannot be resumed");
      expect(state.tables.workspace_subscriptions[0].status).toBe("past_due");

      // Stripe 返回真实 past_due → 保留 past_due 而非硬编码洗白为 active
      state.stripeSubsUpdate.mockResolvedValueOnce({ id: "sub_inc", status: "past_due" });
      await resumeSubscription("ws-res");
      expect(state.tables.workspace_subscriptions[0]).toMatchObject({
        status: "past_due",
        cancel_at: null,
      });
    });

    it("invoicing allows incoming incomplete subscription to take over when local linked sub is ended, and blocks admin delete on incomplete sub", async () => {
      state.tables.workspaces = [{ id: "ws-inv", name: "Inv", owner_id: "u-owner" }];
      state.tables.workspace_subscriptions = [
        {
          id: "row-inv",
          workspace_id: "ws-inv",
          plan_id: "free",
          status: "canceled",
          stripe_subscription_id: "sub_old",
        },
      ];
      state.stripeSubs.sub_new_inc = {
        id: "sub_new_inc",
        status: "incomplete",
        customer: "cus_1",
        metadata: { workspace_id: "ws-inv", plan_id: "pro" },
        items: { data: [{ price: { id: "price_pro_m" } }] },
      };

      await handleStripeWebhook(
        JSON.stringify({
          id: "evt_inc_1",
          type: "checkout.session.completed",
          data: {
            object: {
              id: "cs_inc",
              subscription: "sub_new_inc",
              metadata: { workspace_id: "ws-inv" },
            },
          },
        }),
        "sig",
      );

      expect(state.tables.workspace_subscriptions[0]).toMatchObject({
        stripe_subscription_id: "sub_new_inc",
        status: "incomplete",
      });

      // admin 删除该带 incomplete 订阅的工作区必须被 409 阻断
      const { PATCH } = await import("@/app/api/admin/workspaces-all/route");
      const delRes = await PATCH(
        new NextRequest("http://localhost/api/admin/workspaces-all", {
          method: "PATCH",
          body: JSON.stringify({ workspaceId: "ws-inv", action: "delete" }),
        }),
      );
      expect(delRes.status).toBe(409);
      expect(state.tables.workspaces).toHaveLength(1);
    });
  });

  // ── R8-3 ──────────────────────────────────────────────────────
  describe("R8-3: Admin delete revoked, workspace delete/transfer/account delete billing guards & invite IDOR", () => {
    it("revokes workspace:delete from admin, blocks owner delete with active Stripe sub (409), and syncs owner quota on delete & transfer", async () => {
      state.tables.workspaces = [{ id: "ws-1", name: "W1", owner_id: "u-owner" }];
      state.tables.workspace_members = [
        { id: "m1", workspace_id: "ws-1", user_id: "u-owner", role: "owner" },
        { id: "m2", workspace_id: "ws-1", user_id: "u-admin", role: "admin" },
      ];
      state.tables.workspace_subscriptions = [
        {
          id: "s1",
          workspace_id: "ws-1",
          plan_id: "pro",
          status: "active",
          stripe_subscription_id: "sub_live",
        },
      ];
      state.tables.user_quotas = [
        { user_id: "u-owner", tier: "pro", projects_limit: 50 },
        { user_id: "u-admin", tier: "free", projects_limit: 3 },
      ];

      expect(await checkPermission("ws-1", "u-admin", "workspace:delete")).toBe(false);
      expect(await checkPermission("ws-1", "u-owner", "workspace:delete")).toBe(true);

      const { DELETE } = await import("@/app/api/workspaces/[id]/route");

      // admin 删工作区 → 403
      state.apiUser = { id: "u-admin" };
      const adminRes = await DELETE(
        new NextRequest("http://localhost/api/workspaces/ws-1", { method: "DELETE" }),
        { params: { id: "ws-1" } },
      );
      expect(adminRes.status).toBe(403);

      // owner 删带活跃订阅的工作区 → 409
      state.apiUser = { id: "u-owner" };
      const activeRes = await DELETE(
        new NextRequest("http://localhost/api/workspaces/ws-1", { method: "DELETE" }),
        { params: { id: "ws-1" } },
      );
      expect(activeRes.status).toBe(409);
      expect(state.tables.workspaces).toHaveLength(1);

      // 转让所有权给 u-admin → 双 owner 同步额度（旧 owner 降 free，新 owner 升 pro）
      await transferOwnership("ws-1", "u-owner", "u-admin");
      expect(state.tables.user_quotas.find((q) => q.user_id === "u-owner")?.tier).toBe("free");
      expect(state.tables.user_quotas.find((q) => q.user_id === "u-admin")?.tier).toBe("pro");

      // 订阅终结后新 owner 删除工作区 → 200 且新 owner 额度降回 free
      state.tables.workspace_subscriptions[0].status = "canceled";
      state.apiUser = { id: "u-admin" };
      const okRes = await DELETE(
        new NextRequest("http://localhost/api/workspaces/ws-1", { method: "DELETE" }),
        { params: { id: "ws-1" } },
      );
      expect(okRes.status).toBe(200);
      expect(state.tables.workspaces).toHaveLength(0);
      expect(state.tables.user_quotas.find((q) => q.user_id === "u-admin")?.tier).toBe("free");
    });

    it("blocks cross-workspace invite cancellation IDOR with 404", async () => {
      state.tables.workspace_members = [
        { id: "m1", workspace_id: "ws-A", user_id: "u-admin-A", role: "admin" },
      ];
      state.tables.workspace_invites = [
        { id: "inv-A", workspace_id: "ws-A", status: "pending" },
        { id: "inv-B", workspace_id: "ws-B", status: "pending" },
      ];
      state.apiUser = { id: "u-admin-A" };

      const { PATCH } = await import("@/app/api/workspaces/[id]/invites/route");
      const idorRes = await PATCH(
        new NextRequest("http://localhost/api/workspaces/ws-A/invites", {
          method: "PATCH",
          body: JSON.stringify({ inviteId: "inv-B" }),
        }),
        { params: { id: "ws-A" } },
      );
      expect(idorRes.status).toBe(404);
      expect(
        state.tables.workspace_invites.find((i) => i.id === "inv-B")?.status,
      ).toBe("pending");

      const okRes = await PATCH(
        new NextRequest("http://localhost/api/workspaces/ws-A/invites", {
          method: "PATCH",
          body: JSON.stringify({ inviteId: "inv-A" }),
        }),
        { params: { id: "ws-A" } },
      );
      expect(okRes.status).toBe(200);
      expect(
        state.tables.workspace_invites.find((i) => i.id === "inv-A")?.status,
      ).toBe("cancelled");
    });

    it("POST /api/user/delete blocks when owned workspace has active Stripe sub, transfers team projects instead of deleting, and cleans api_keys", async () => {
      const { POST } = await import("@/app/api/user/delete/route");
      state.apiUser = { id: "u-departing" };
      state.tables.workspaces = [
        { id: "ws-owned", owner_id: "u-departing" },
        { id: "ws-team", owner_id: "u-team-owner" },
      ];
      state.tables.workspace_subscriptions = [
        {
          id: "sub-row",
          workspace_id: "ws-owned",
          status: "incomplete",
          stripe_subscription_id: "sub_pending",
        },
      ];
      state.tables.projects = [
        { id: "p-personal", owner_id: "u-departing", workspace_id: null },
        { id: "p-owned-ws", owner_id: "u-departing", workspace_id: "ws-owned" },
        { id: "p-team", owner_id: "u-departing", workspace_id: "ws-team" },
      ];
      state.tables.api_keys = [{ id: "k1", user_id: "u-departing", key_hash: "abc" }];
      state.tables.user_profiles = [{ id: "u-departing" }];

      // 有未终结付费订阅 → 409 且任何数据零删除
      const blocked = await POST();
      expect(blocked.status).toBe(409);
      expect(state.tables.projects).toHaveLength(3);
      expect(state.deletedAuthUsers).toHaveLength(0);

      // 订阅已终结 → 仅删个人/自有工作区项目，团队项目移交 u-team-owner，同时清理 api_keys
      state.tables.workspace_subscriptions[0].status = "canceled";
      const ok = await POST();
      expect(ok.status).toBe(200);
      const body = await ok.json();
      expect(body.deletedProjects).toBe(2);
      expect(body.transferredTeamProjects).toBe(1);
      expect(state.tables.projects).toEqual([
        { id: "p-team", owner_id: "u-team-owner", workspace_id: "ws-team" },
      ]);
      expect(state.tables.api_keys).toHaveLength(0);
      expect(state.deletedAuthUsers).toEqual(["u-departing"]);
    });
  });

  // ── R8-4 ──────────────────────────────────────────────────────
  describe("R8-4: Authoritative workspace read/write RBAC & partners admin auth", () => {
    it("blocks removed ex-creator on guardProjectAccess/fetchProjectWithAccess, enforces editor vs viewer on provision/feedback/project GET", async () => {
      state.tables.projects = [
        {
          id: "p-ws",
          title: "Team App",
          owner_id: "u-ex-creator",
          workspace_id: "ws-1",
          idea: "idea",
          final_report: "report",
          spec_override: null,
        },
      ];
      state.tables.workspace_members = [
        { id: "m1", workspace_id: "ws-1", user_id: "u-editor", role: "editor" },
        { id: "m2", workspace_id: "ws-1", user_id: "u-viewer", role: "viewer" },
      ];
      state.tables.agent_runs = [{ id: "ar-1", project_id: "p-ws" }];
      state.tables.codegen_feedback = [];

      // 被移出的原创建者 → guardProjectAccess 与 fetchProjectWithAccess 均返 404
      state.apiUser = { id: "u-ex-creator" };
      expect((await guardProjectAccess("p-ws"))?.status).toBe(404);
      const exFetch = await fetchProjectWithAccess("p-ws", "id");
      expect(exFetch.ok).toBe(false);
      if (!exFetch.ok) expect(exFetch.response.status).toBe(404);

      const { POST: provisionPost } = await import("@/app/api/projects/[id]/provision/route");
      const { POST: feedbackPost, GET: feedbackGet } = await import(
        "@/app/api/projects/[id]/feedback/route"
      );
      const { GET: projectGet } = await import("@/app/api/projects/[id]/route");

      // 被移出原创建者调 provision / feedback / project GET 全部 404
      expect(
        (
          await provisionPost(
            new NextRequest("http://localhost/api/projects/p-ws/provision", { method: "POST" }),
            { params: { id: "p-ws" } },
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await projectGet(
            new NextRequest("http://localhost/api/projects/p-ws"),
            { params: { id: "p-ws" } },
          )
        ).status,
      ).toBe(404);

      // viewer：读接口 200，写接口（provision / feedback POST）403
      state.apiUser = { id: "u-viewer" };
      expect((await guardProjectAccess("p-ws"))).toBeNull();
      expect(
        (
          await projectGet(
            new NextRequest("http://localhost/api/projects/p-ws"),
            { params: { id: "p-ws" } },
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await feedbackGet(
            new NextRequest("http://localhost/api/projects/p-ws/feedback"),
            { params: { id: "p-ws" } },
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await provisionPost(
            new NextRequest("http://localhost/api/projects/p-ws/provision", { method: "POST" }),
            { params: { id: "p-ws" } },
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await feedbackPost(
            new NextRequest("http://localhost/api/projects/p-ws/feedback", {
              method: "POST",
              body: JSON.stringify({ rating: 2, feedback: "slow" }),
            }),
            { params: { id: "p-ws" } },
          )
        ).status,
      ).toBe(403);

      // editor：provision 与 feedback POST 均放行 200
      state.apiUser = { id: "u-editor" };
      expect(
        (
          await provisionPost(
            new NextRequest("http://localhost/api/projects/p-ws/provision", { method: "POST" }),
            { params: { id: "p-ws" } },
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await feedbackPost(
            new NextRequest("http://localhost/api/projects/p-ws/feedback", {
              method: "POST",
              body: JSON.stringify({ rating: 2, feedback: "fix layout" }),
            }),
            { params: { id: "p-ws" } },
          )
        ).status,
      ).toBe(200);
    });

    it("GET /api/enterprise/partners?id= requires admin auth", async () => {
      const { GET } = await import("@/app/api/enterprise/partners/route");
      state.requireAdminResult = {
        ok: false,
        response: NextResponse.json({ error: "无管理员权限" }, { status: 403 }),
      };

      const denied = await GET(
        new NextRequest("http://localhost/api/enterprise/partners?id=partner-1"),
      );
      expect(denied.status).toBe(403);
      expect(state.partnerLookup).not.toHaveBeenCalled();

      state.requireAdminResult = { ok: true };
      const allowed = await GET(
        new NextRequest("http://localhost/api/enterprise/partners?id=partner-1"),
      );
      expect(allowed.status).toBe(200);
      expect(state.partnerLookup).toHaveBeenCalledWith("partner-1");
    });
  });

  // ── R8-5 ──────────────────────────────────────────────────────
  describe("R8-5: Chronological usage pagination & INT32 overflow guard", () => {
    it("orders usage_records by recorded_at ASC, id ASC so shuffled random UUIDs still return the chronologically latest memberCount", async () => {
      const rows: Row[] = [];
      // 最早的 members 快照故意给最大 UUID，最新的 members 快照故意给最小 UUID
      rows.push({
        id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
        workspace_id: "ws-u",
        metric: "members",
        amount: 2,
        recorded_at: "2026-11-01T00:00:00.000Z",
      });
      for (let i = 0; i < 1003; i++) {
        rows.push({
          id: `${String(10000 - i).padStart(8, "0")}-0000-4000-8000-000000000000`,
          workspace_id: "ws-u",
          metric: "codegen",
          amount: 1,
          recorded_at: `2026-11-10T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`,
        });
      }
      rows.push({
        id: "00000000-0000-4000-8000-000000000001",
        workspace_id: "ws-u",
        metric: "members",
        amount: 9,
        recorded_at: "2026-11-28T23:59:00.000Z",
      });
      state.tables.usage_records = rows;

      const report = await getUsageReport("ws-u", "2026-11");
      expect(report.codegenCount).toBe(1003);
      expect(report.memberCount).toBe(9);
      expect(state.orderCalls.slice(0, 2)).toEqual([
        { table: "usage_records", col: "recorded_at", ascending: true },
        { table: "usage_records", col: "id", ascending: true },
      ]);
      expect(state.rangeCalls).toEqual([
        { table: "usage_records", from: 0, to: 999 },
        { table: "usage_records", from: 1000, to: 1999 },
      ]);
    });

    it("rejects amount > INT32_MAX in recordUsage and POST /api/billing/usage", async () => {
      await expect(recordUsage("ws-u", "storage", MAX_USAGE_AMOUNT + 1)).rejects.toThrow(
        String(MAX_USAGE_AMOUNT),
      );
      await recordUsage("ws-u", "storage", MAX_USAGE_AMOUNT);
      expect(state.tables.usage_records).toHaveLength(1);

      const { POST } = await import("@/app/api/billing/usage/route");
      const res = await POST(
        new NextRequest("http://localhost/api/billing/usage", {
          method: "POST",
          body: JSON.stringify({
            workspaceId: "ws-u",
            metric: "storage",
            amount: MAX_USAGE_AMOUNT + 1,
          }),
        }),
      );
      expect(res.status).toBe(400);
    });
  });

  // ── R8-6 ──────────────────────────────────────────────────────
  describe("R8-6: Open redirect twins, middleware query params & webhook expires_at", () => {
    it("wires safeRedirectPath into signup/register/SignupForm and strips open redirects in GitHub OAuth start/state/callback", async () => {
      for (const rel of [
        "app/signup/page.tsx",
        "app/register/page.tsx",
        "components/SignupForm.tsx",
      ]) {
        const src = readFileSync(path.join(process.cwd(), rel), "utf8");
        expect(src).toContain("safeRedirectPath");
        expect(src).not.toContain('.startsWith("/")');
      }

      const evilState = createGitHubOAuthState({ userId: "u1", next: "//evil.com/steal" });
      expect(verifyGitHubOAuthState(evilState)?.next).toBeUndefined();

      const backslashState = createGitHubOAuthState({ userId: "u1", next: "/\\evil.com" });
      expect(verifyGitHubOAuthState(backslashState)?.next).toBeUndefined();

      const goodState = createGitHubOAuthState({
        userId: "u1",
        next: "/projects/p1?tab=spec",
      });
      expect(verifyGitHubOAuthState(goodState)?.next).toBe("/projects/p1?tab=spec");

      const { GET: oauthCallback } = await import("@/app/api/github/oauth/callback/route");
      const cbRes = await oauthCallback(
        new NextRequest(
          `http://localhost/api/github/oauth/callback?code=c1&state=${encodeURIComponent(evilState)}`,
        ),
      );
      expect(cbRes.headers.get("location")).toBe(
        "https://app.example.com/projects?github=connected",
      );

      const okCbRes = await oauthCallback(
        new NextRequest(
          `http://localhost/api/github/oauth/callback?code=c1&state=${encodeURIComponent(goodState)}`,
        ),
      );
      expect(okCbRes.headers.get("location")).toBe(
        "https://app.example.com/projects/p1?tab=spec&github=connected",
      );
    });

    it("middleware preserves query params without %3F encoding and blocks //evil.com on /login & /signup", async () => {
      const { middleware } = await import("@/middleware");
      state.middlewareUser = { id: "u1" };

      const withQuery = await middleware(
        new NextRequest(
          "http://localhost:3000/login?next=%2Fprojects%2Fp1%3Ftab%3Dspec",
        ),
      );
      expect(withQuery.status).toBe(307);
      expect(withQuery.headers.get("location")).toBe(
        "http://localhost:3000/projects/p1?tab=spec",
      );

      const evilSignup = await middleware(
        new NextRequest("http://localhost:3000/signup?next=//evil.com/phish"),
      );
      expect(evilSignup.status).toBe(307);
      expect(evilSignup.headers.get("location")).toBe("http://localhost:3000/projects");
    });

    it("POST /api/webhook/codegen rejects expired or unparseable api_keys.expires_at with 401", async () => {
      const { POST } = await import("@/app/api/webhook/codegen/route");
      const expiredKey = "af_expired_secret";
      const badDateKey = "af_baddate_secret";
      state.tables.api_keys = [
        {
          user_id: "u-owner",
          scopes: ["codegen:write"],
          key_hash: createHash("sha256").update(expiredKey).digest("hex"),
          expires_at: "2020-01-01T00:00:00.000Z",
        },
        {
          user_id: "u-owner",
          scopes: ["codegen:write"],
          key_hash: createHash("sha256").update(badDateKey).digest("hex"),
          expires_at: "not-a-timestamp",
        },
      ];

      const expiredRes = await POST(
        new NextRequest("http://localhost/api/webhook/codegen", {
          method: "POST",
          headers: { "x-api-key": expiredKey },
          body: JSON.stringify({ projectId: "p1", targets: ["flutter"] }),
        }),
      );
      expect(expiredRes.status).toBe(401);

      const badDateRes = await POST(
        new NextRequest("http://localhost/api/webhook/codegen", {
          method: "POST",
          headers: { "x-api-key": badDateKey },
          body: JSON.stringify({ projectId: "p1", targets: ["flutter"] }),
        }),
      );
      expect(badDateRes.status).toBe(401);
    });
  });
});
