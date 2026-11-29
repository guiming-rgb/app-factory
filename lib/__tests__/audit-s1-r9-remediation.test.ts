import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type Row = Record<string, any>;

const state = vi.hoisted(() => ({
  authEnabled: true,
  apiUser: { id: "u-owner", email: "owner@example.com" } as {
    id: string;
    email?: string;
  } | null,
  requireAdminResult: { ok: true } as { ok: true },
  tables: {} as Record<string, Row[]>,
  tableErrors: {} as Record<string, { message: string } | null>,
  mutationLog: [] as string[],
  stripeSubs: {} as Record<string, any>,
  stripeSubsUpdate: vi.fn(),
  stripeSubsCancel: vi.fn(),
  stripeCheckoutCreate: vi.fn(),
  stripeCustomersCreate: vi.fn(),
  deletedAuthUsers: [] as string[],
}));

function getTable(table: string): Row[] {
  return (state.tables[table] ??= []);
}

function makeQuery(table: string) {
  let op: "select" | "insert" | "update" | "upsert" | "delete" = "select";
  let payload: any = null;
  let conflictCol = "";
  const filters: Array<(row: Row) => boolean> = [];
  const filterCols: string[] = [];
  const sorts: Array<{ col: string; ascending: boolean }> = [];
  let limitCount: number | null = null;

  const exec = (): { data: any; error: { message: string } | null } => {
    const injectedErr = state.tableErrors[table];
    if (injectedErr) {
      return { data: null, error: injectedErr };
    }

    // 真实 schema 列名校验：share_links 无 user_id 列；user_profiles 主键为 user_id 而非 id
    if (table === "share_links" && filterCols.includes("user_id")) {
      return {
        data: null,
        error: { message: 'column share_links.user_id does not exist' },
      };
    }
    if (table === "user_profiles" && filterCols.includes("id")) {
      return {
        data: null,
        error: { message: 'column user_profiles.id does not exist' },
      };
    }

    const rows = getTable(table);

    if (op === "insert") {
      const items = Array.isArray(payload) ? payload : [payload];
      const inserted = items.map((item, idx) => {
        const row = {
          id: item.id ?? `${table}-${rows.length + idx + 1}`,
          created_at: item.created_at ?? new Date().toISOString(),
          updated_at: item.updated_at ?? new Date().toISOString(),
          ...item,
        };
        rows.push(row);
        return row;
      });
      state.mutationLog.push(`insert:${table}`);
      return { data: Array.isArray(payload) ? inserted : inserted[0], error: null };
    }

    if (op === "upsert") {
      const key = conflictCol || "id";
      const existing = rows.find((r) => r[key] === payload[key]);
      if (existing) {
        Object.assign(existing, payload);
        state.mutationLog.push(`upsert:${table}`);
        return { data: existing, error: null };
      }
      const row = { id: payload.id ?? `${table}-${rows.length + 1}`, ...payload };
      rows.push(row);
      state.mutationLog.push(`upsert:${table}`);
      return { data: row, error: null };
    }

    if (op === "update") {
      const matched = rows.filter((r) => filters.every((f) => f(r)));
      for (const r of matched) {
        Object.assign(r, payload);
        if (table === "workspace_members" && payload.role) {
          state.mutationLog.push(`role:${r.user_id}->${payload.role}`);
        }
      }
      if (table !== "workspace_members") {
        state.mutationLog.push(`update:${table}:${matched.length}`);
      }
      return { data: matched, error: null };
    }

    if (op === "delete") {
      const matched = rows.filter((r) => filters.every((f) => f(r)));
      // 模拟真实 Postgres 外键 projects_workspace_id_fkey（无 ON DELETE CASCADE）
      if (table === "workspaces" && matched.length > 0) {
        const deletingWsIds = new Set(matched.map((w) => String(w.id)));
        const stillRef = getTable("projects").find(
          (p) => p.workspace_id && deletingWsIds.has(String(p.workspace_id)),
        );
        if (stillRef) {
          return {
            data: null,
            error: {
              message: `update or delete on table "workspaces" violates foreign key constraint "projects_workspace_id_fkey" (project=${stillRef.id})`,
            },
          };
        }
      }
      state.tables[table] = rows.filter((r) => !filters.every((f) => f(r)));
      state.mutationLog.push(`delete:${table}:${matched.length}`);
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
    upsert: (p: any, opts?: { onConflict?: string }) => {
      op = "upsert";
      payload = p;
      conflictCol = opts?.onConflict ?? "";
      return q;
    },
    delete: () => {
      op = "delete";
      return q;
    },
    eq: (col: string, val: any) => {
      filterCols.push(col);
      filters.push((r) => r[col] === val);
      return q;
    },
    is: (col: string, val: any) => {
      filterCols.push(col);
      filters.push((r) => (val === null ? r[col] === null || r[col] === undefined : r[col] === val));
      return q;
    },
    in: (col: string, vals: any[]) => {
      filterCols.push(col);
      filters.push((r) => vals.includes(r[col]));
      return q;
    },
    not: (col: string, _operator: string, val: any) => {
      filterCols.push(col);
      filters.push((r) => r[col] !== val);
      return q;
    },
    order: (col: string, opts?: { ascending?: boolean }) => {
      sorts.push({ col, ascending: opts?.ascending !== false });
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
          // 模拟真实 Postgres 外键：若无级联外键列仍引用该 userId，则 deleteUser 失败
          const danglingSpec = getTable("spec_versions").find((r) => r.created_by === id);
          if (danglingSpec) {
            return {
              data: null,
              error: { message: "violates foreign key constraint spec_versions_created_by_fkey" },
            };
          }
          const danglingInvite = getTable("project_members").find((r) => r.invited_by === id);
          if (danglingInvite) {
            return {
              data: null,
              error: { message: "violates foreign key constraint project_members_invited_by_fkey" },
            };
          }
          const danglingKey = getTable("api_keys").find((r) => r.user_id === id);
          if (danglingKey) {
            return {
              data: null,
              error: { message: "violates foreign key constraint api_keys_user_id_fkey" },
            };
          }
          state.deletedAuthUsers.push(id);
          return { data: {}, error: null };
        },
      },
    },
  }),
}));

// 如果 projects-server.ts 或 memories/server.ts 仍错用旧 owner-only RLS client，立即报错暴露！
vi.mock("@/lib/supabase/request-client", () => ({
  getSupabaseForUserRead: async () => {
    throw new Error("Should not use legacy owner-only getSupabaseForUserRead here");
  },
  getSupabaseForUserRequest: async () => {
    throw new Error("Should not use legacy owner-only getSupabaseForUserRequest here");
  },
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
      cancel: (...args: any[]) => state.stripeSubsCancel(...args),
    };
  },
}));

vi.mock("@/lib/auth-config", () => ({
  isAuthEnabled: () => state.authEnabled,
}));

vi.mock("@/lib/auth/api-user", () => ({
  getApiUser: async () => state.apiUser,
  unauthorizedResponse: () =>
    new Response(JSON.stringify({ error: "请先登录" }), { status: 401 }),
}));

vi.mock("@/lib/auth/require-auth", () => ({
  requireAuth: async () =>
    state.apiUser
      ? { user: state.apiUser, error: null }
      : {
          user: null,
          error: new Response(JSON.stringify({ error: "请先登录" }), { status: 401 }),
        },
}));

vi.mock("@/lib/auth/require-admin", () => ({
  requireAdmin: async () => state.requireAdminResult,
}));

vi.mock("@/lib/usage-logs", () => ({
  getProjectUsageSummary: async () => ({
    llmCallCount: 0,
    totalTokens: 0,
    totalDurationMs: 0,
    archivedLlmCallCount: 0,
    allTimeLlmCallCount: 0,
    allTimeTotalTokens: 0,
    skillInjections: [],
  }),
}));

vi.mock("@/lib/codegen/runs", () => ({
  listCodegenRuns: async () => [],
}));

vi.mock("@/lib/codegen/run-response", () => ({
  enrichCodegenRuns: async () => [],
}));

import {
  cancelSubscription,
  changePlan,
  createSubscription,
  effectivePlanId,
} from "@/lib/billing/subscriptions";
import {
  getProjectDetailForPage,
  listProjectsForPage,
} from "@/lib/projects-server";
import {
  WorkspaceInviteNotFoundError,
  cancelInvite,
  deleteWorkspace,
  transferOwnership,
} from "@/lib/workspace/team-service";

describe("Stage S1 Round 10 remediation (R9-1 ~ R9-3) adversarial regressions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.authEnabled = true;
    state.apiUser = { id: "u-owner", email: "owner@example.com" };
    state.requireAdminResult = { ok: true };
    state.tables = {};
    state.tableErrors = {};
    state.mutationLog = [];
    state.stripeSubs = {};
    state.deletedAuthUsers = [];

    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_r9");
    vi.stubEnv("STRIPE_PRICE_PRO_MONTHLY", "price_pro_m");
    vi.stubEnv("STRIPE_PRICE_ENTERPRISE_MONTHLY", "price_ent_m");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");

    state.stripeCustomersCreate.mockResolvedValue({ id: "cus_r9" });
    state.stripeCheckoutCreate.mockResolvedValue({
      url: "https://checkout.stripe.com/r9",
    });
    state.stripeSubsCancel.mockResolvedValue({ id: "sub_inc", status: "canceled" });
    state.stripeSubsUpdate.mockResolvedValue({
      id: "sub_live",
      status: "active",
      cancel_at: 1893456000,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // ── R9-1 ──────────────────────────────────────────────────────
  describe("R9-1: Unblock incomplete/unpaid cancellation deadlock & prevent changePlan status washing", () => {
    it("cancelSubscription calls stripe.subscriptions.cancel on incomplete/unpaid subs, transitions to canceled, and unblocks re-subscribe & delete", async () => {
      state.tables.workspaces = [{ id: "ws-deadlock", name: "DL", owner_id: "u-owner" }];
      state.tables.workspace_subscriptions = [
        {
          id: "row-dl",
          workspace_id: "ws-deadlock",
          plan_id: "pro",
          status: "incomplete",
          stripe_subscription_id: "sub_inc",
          stripe_customer_id: "cus_r9",
          cancel_at: null,
        },
      ];

      // 取消前处于死锁阻断
      await expect(createSubscription("ws-deadlock", "pro")).rejects.toThrow(
        "already has an active subscription",
      );

      // 调 cancelSubscription → 必须走 subscriptions.cancel（而非 subscriptions.update）并落库 canceled
      await cancelSubscription("ws-deadlock");
      expect(state.stripeSubsCancel).toHaveBeenCalledWith("sub_inc");
      expect(state.stripeSubsUpdate).not.toHaveBeenCalled();
      expect(state.tables.workspace_subscriptions[0]).toMatchObject({
        status: "canceled",
        plan_id: "free",
      });

      // 死锁已解除：可以重新发起付费 Checkout 或删除工作区
      const checkout = await createSubscription("ws-deadlock", "pro");
      expect(checkout.checkoutUrl).toContain("checkout.stripe.com");

      // unpaid 且 Stripe 侧已 404 resource_missing 同样安全转 canceled 解除死锁
      state.tables.workspace_subscriptions[0].status = "unpaid";
      state.tables.workspace_subscriptions[0].stripe_subscription_id = "sub_unpaid_404";
      const err404: any = new Error("No such subscription");
      err404.statusCode = 404;
      err404.code = "resource_missing";
      state.stripeSubsCancel.mockRejectedValueOnce(err404);
      await cancelSubscription("ws-deadlock");
      expect(state.tables.workspace_subscriptions[0].status).toBe("canceled");
      await deleteWorkspace("ws-deadlock");
      expect(state.tables.workspaces).toHaveLength(0);
    });

    it("changePlan never washes Stripe unpaid/incomplete/paused status back to active and downgrades owner tier", async () => {
      state.tables.workspaces = [{ id: "ws-cp", name: "CP", owner_id: "u-owner" }];
      state.tables.workspace_subscriptions = [
        {
          id: "row-cp",
          workspace_id: "ws-cp",
          plan_id: "pro",
          status: "active",
          stripe_subscription_id: "sub_live",
          stripe_customer_id: "cus_r9",
        },
      ];
      state.tables.user_quotas = [
        { user_id: "u-owner", tier: "pro", projects_limit: 50 },
      ];
      state.stripeSubs.sub_live = {
        id: "sub_live",
        status: "active",
        items: { data: [{ id: "si_1", price: { recurring: { interval: "month" } } }] },
      };

      // 升级扣差价失败 → Stripe 返回 unpaid
      state.stripeSubsUpdate.mockResolvedValueOnce({ id: "sub_live", status: "unpaid" });
      const res = await changePlan("ws-cp", "enterprise");
      expect(res.status).toBe("unpaid");
      expect(effectivePlanId(res)).toBe("free");
      expect(state.tables.workspace_subscriptions[0].status).toBe("unpaid");
      expect(state.tables.user_quotas[0].tier).toBe("free");

      // Stripe 返回未知状态 "paused" → 按 unpaid 落库，绝不洗白为 active
      state.tables.workspace_subscriptions[0].status = "active";
      state.stripeSubsUpdate.mockResolvedValueOnce({ id: "sub_live", status: "paused" });
      const resPaused = await changePlan("ws-cp", "enterprise");
      expect(resPaused.status).toBe("unpaid");
      expect(effectivePlanId(resPaused)).toBe("free");
    });
  });

  // ── R9-2 ──────────────────────────────────────────────────────
  describe("R9-2: SSR page helpers, GET /api/projects & real memories/server.ts authoritative workspace RBAC", () => {
    it("getProjectDetailForPage & listProjectsForPage & GET /api/projects block removed ex-creator and allow active workspace viewer/editor", async () => {
      state.tables.projects = [
        {
          id: "p-ws",
          title: "Team Secret App",
          status: "completed",
          owner_id: "u-ex-creator",
          workspace_id: "ws-team",
          final_report: "CONFIDENTIAL REPORT",
          spec_override: { targets: { backend: { url: "https://x.supabase.co", anonKey: "secret-anon" } } },
          created_at: "2026-11-28T10:00:00Z",
          updated_at: "2026-11-28T10:00:00Z",
        },
        {
          id: "p-personal",
          title: "Ex Creator Personal",
          status: "completed",
          owner_id: "u-ex-creator",
          workspace_id: null,
          created_at: "2026-11-28T09:00:00Z",
          updated_at: "2026-11-28T09:00:00Z",
        },
      ];
      state.tables.workspace_members = [
        { id: "m1", workspace_id: "ws-team", user_id: "u-editor", role: "editor" },
        { id: "m2", workspace_id: "ws-team", user_id: "u-viewer", role: "viewer" },
      ];
      state.tables.agent_runs = [{ id: "ar-1", project_id: "p-ws", status: "completed" }];

      // 1) 已被踢出工作区的原创建者：SSR 详情必须返 null，列表/API 不得出现团队项目 p-ws
      expect(await getProjectDetailForPage("p-ws", "u-ex-creator")).toBeNull();
      const exList = await listProjectsForPage("u-ex-creator");
      expect(exList?.map((p) => p.id)).toEqual(["p-personal"]);

      const { GET: projectsGet } = await import("@/app/api/projects/route");
      state.apiUser = { id: "u-ex-creator" };
      const exApiRes = await projectsGet();
      expect(exApiRes.status).toBe(200);
      const exApiBody = await exApiRes.json();
      expect(exApiBody.projects.map((p: Row) => p.id)).toEqual(["p-personal"]);

      // 2) 同工作区非创建者 viewer / editor：SSR 详情与列表均可正常读取团队项目
      const viewerDetail = await getProjectDetailForPage("p-ws", "u-viewer");
      expect(viewerDetail?.project.id).toBe("p-ws");
      const editorDetail = await getProjectDetailForPage("p-ws", "u-editor");
      expect(editorDetail?.project.id).toBe("p-ws");

      state.apiUser = { id: "u-editor" };
      const editorApiRes = await projectsGet();
      const editorApiBody = await editorApiRes.json();
      expect(editorApiBody.projects.map((p: Row) => p.id)).toEqual(["p-ws"]);
    });

    it("real memories/server.ts lets non-creator workspace editor create/list/delete memories while blocking viewer write & removed ex-creator", async () => {
      state.tables.projects = [
        { id: "p-ws", owner_id: "u-ex-creator", workspace_id: "ws-team" },
      ];
      state.tables.workspace_members = [
        { id: "m1", workspace_id: "ws-team", user_id: "u-editor", role: "editor" },
        { id: "m2", workspace_id: "ws-team", user_id: "u-viewer", role: "viewer" },
      ];
      state.tables.memories = [];

      const { GET: memGet, POST: memPost } = await import(
        "@/app/api/projects/[id]/memories/route"
      );
      const { DELETE: memDelete } = await import(
        "@/app/api/projects/[id]/memories/[memoryId]/route"
      );

      // 非创建者 editor 真实走通 memories/server.ts 增/查/删（绝不撞旧 owner-only RLS）
      state.apiUser = { id: "u-editor" };
      const postRes = await memPost(
        new NextRequest("http://localhost/api/projects/p-ws/memories", {
          method: "POST",
          body: JSON.stringify({ content: "使用深蓝主题", memoryType: "constraint", importance: 4 }),
        }),
        { params: { id: "p-ws" } },
      );
      expect(postRes.status).toBe(200);
      const created = await postRes.json();
      const memId = created.memory.id as string;

      // viewer 可读（200），不可写/删（403）
      state.apiUser = { id: "u-viewer" };
      const viewerGetRes = await memGet(
        new NextRequest("http://localhost/api/projects/p-ws/memories"),
        { params: { id: "p-ws" } },
      );
      expect(viewerGetRes.status).toBe(200);
      expect((await viewerGetRes.json()).memories).toHaveLength(1);

      const viewerDelRes = await memDelete(
        new NextRequest(`http://localhost/api/projects/p-ws/memories/${memId}`, {
          method: "DELETE",
        }),
        { params: { id: "p-ws", memoryId: memId } },
      );
      expect(viewerDelRes.status).toBe(403);

      // 被移出原创建者 404
      state.apiUser = { id: "u-ex-creator" };
      const exGetRes = await memGet(
        new NextRequest("http://localhost/api/projects/p-ws/memories"),
        { params: { id: "p-ws" } },
      );
      expect(exGetRes.status).toBe(404);

      // editor 真实删除成功
      state.apiUser = { id: "u-editor" };
      const editorDelRes = await memDelete(
        new NextRequest(`http://localhost/api/projects/p-ws/memories/${memId}`, {
          method: "DELETE",
        }),
        { params: { id: "p-ws", memoryId: memId } },
      );
      expect(editorDelRes.status).toBe(200);
      expect(state.tables.memories).toHaveLength(0);
    });
  });

  // ── R9-3 ──────────────────────────────────────────────────────
  describe("R9-3: FK-safe workspace/account deletion, real column names & zero-owner-free ownership transfer", () => {
    it("deleteWorkspace & admin workspaces-all clean teammate-authored projects and child tables before deleting workspace (no 23503 FK violation)", async () => {
      state.tables.workspaces = [{ id: "ws-fk", name: "FK", owner_id: "u-owner" }];
      state.tables.workspace_members = [
        { id: "m1", workspace_id: "ws-fk", user_id: "u-owner", role: "owner" },
        { id: "m2", workspace_id: "ws-fk", user_id: "u-teammate", role: "editor" },
      ];
      state.tables.projects = [
        { id: "p-teammate", owner_id: "u-teammate", workspace_id: "ws-fk" },
      ];
      state.tables.share_links = [{ id: "sl-1", project_id: "p-teammate", token: "tok" }];
      state.tables.agent_runs = [{ id: "ar-1", project_id: "p-teammate" }];

      await deleteWorkspace("ws-fk");
      expect(state.tables.workspaces).toHaveLength(0);
      expect(state.tables.projects).toHaveLength(0);
      expect(state.tables.share_links).toHaveLength(0);
      expect(state.tables.agent_runs).toHaveLength(0);

      // admin workspaces-all delete 同样走 FK 安全清理
      state.tables.workspaces = [{ id: "ws-admin-fk", name: "AFK", owner_id: "u-owner" }];
      state.tables.projects = [
        { id: "p-admin-fk", owner_id: "u-teammate", workspace_id: "ws-admin-fk" },
      ];
      const { PATCH } = await import("@/app/api/admin/workspaces-all/route");
      const res = await PATCH(
        new NextRequest("http://localhost/api/admin/workspaces-all", {
          method: "PATCH",
          body: JSON.stringify({ workspaceId: "ws-admin-fk", action: "delete" }),
        }),
      );
      expect(res.status).toBe(200);
      expect(state.tables.workspaces).toHaveLength(0);
      expect(state.tables.projects).toHaveLength(0);
    });

    it("POST /api/user/delete cleans teammate projects in owned workspace, uses real user_profiles.user_id & share_links.project_id, nulls surviving FKs, and validates transfer atomically", async () => {
      const { POST } = await import("@/app/api/user/delete/route");
      state.apiUser = { id: "u-leaving" };

      // 1) 原子前置校验：第 2 个团队工作区无 owner 时返 409，且第 1 个团队项目绝不被部分改主
      state.tables.workspaces = [
        { id: "ws-team-ok", owner_id: "u-boss" },
      ];
      state.tables.projects = [
        { id: "p-t1", owner_id: "u-leaving", workspace_id: "ws-team-ok" },
        { id: "p-t2", owner_id: "u-leaving", workspace_id: "ws-team-missing" },
      ];
      const partialRes = await POST();
      expect(partialRes.status).toBe(409);
      expect(state.tables.projects.find((p) => p.id === "p-t1")?.owner_id).toBe("u-leaving");

      // 2) 完整真实外键场景：自有工作区含协作成员项目 + 团队项目 + share_links + user_profiles(user_id) + spec_versions(created_by) + project_members(invited_by)
      state.tables.workspaces = [
        { id: "ws-owned", owner_id: "u-leaving" },
        { id: "ws-team", owner_id: "u-team-owner" },
      ];
      state.tables.projects = [
        { id: "p-personal", owner_id: "u-leaving", workspace_id: null },
        { id: "p-in-owned-by-teammate", owner_id: "u-teammate", workspace_id: "ws-owned" },
        { id: "p-team", owner_id: "u-leaving", workspace_id: "ws-team" },
      ];
      state.tables.share_links = [
        { id: "sl-1", project_id: "p-personal", token: "t1" },
        { id: "sl-2", project_id: "p-in-owned-by-teammate", token: "t2" },
        { id: "sl-team", project_id: "p-team", token: "t3" },
      ];
      state.tables.spec_versions = [
        { id: "sv-team", project_id: "p-team", created_by: "u-leaving" },
      ];
      state.tables.project_members = [
        { id: "pm-team", project_id: "p-team", user_id: "u-other", invited_by: "u-leaving" },
      ];
      state.tables.api_keys = [{ id: "k1", user_id: "u-leaving", key_hash: "h" }];
      state.tables.user_profiles = [{ user_id: "u-leaving", display_name: "Alice" }];

      const okRes = await POST();
      expect(okRes.status).toBe(200);
      const body = await okRes.json();
      expect(body.deletedProjects).toBe(2);
      expect(body.transferredTeamProjects).toBe(1);
      expect(state.tables.workspaces.map((w) => w.id)).toEqual(["ws-team"]);
      expect(state.tables.projects).toEqual([
        { id: "p-team", owner_id: "u-team-owner", workspace_id: "ws-team" },
      ]);
      expect(state.tables.share_links.map((s) => s.id)).toEqual(["sl-team"]);
      expect(state.tables.spec_versions[0].created_by).toBeNull();
      expect(state.tables.project_members[0].invited_by).toBeNull();
      expect(state.tables.user_profiles).toHaveLength(0);
      expect(state.tables.api_keys).toHaveLength(0);
      expect(state.deletedAuthUsers).toEqual(["u-leaving"]);
    });

    it("transferOwnership rejects self-transfer, promotes new owner BEFORE demoting old owner, and cancelInvite only cancels pending invites", async () => {
      state.tables.workspaces = [{ id: "ws-tr", name: "TR", owner_id: "u-owner" }];
      state.tables.workspace_members = [
        { id: "m1", workspace_id: "ws-tr", user_id: "u-owner", role: "owner" },
        { id: "m2", workspace_id: "ws-tr", user_id: "u-next", role: "admin" },
      ];
      state.tables.workspace_invites = [
        { id: "inv-done", workspace_id: "ws-tr", status: "accepted" },
      ];

      await expect(transferOwnership("ws-tr", "u-owner", "u-owner")).rejects.toThrow(
        "已是当前工作区所有者",
      );

      await expect(cancelInvite("inv-done", "ws-tr")).rejects.toBeInstanceOf(
        WorkspaceInviteNotFoundError,
      );
      expect(state.tables.workspace_invites[0].status).toBe("accepted");

      state.mutationLog = [];
      await transferOwnership("ws-tr", "u-owner", "u-next");
      const promoteIdx = state.mutationLog.indexOf("role:u-next->owner");
      const demoteIdx = state.mutationLog.indexOf("role:u-owner->admin");
      expect(promoteIdx).toBeGreaterThanOrEqual(0);
      expect(demoteIdx).toBeGreaterThan(promoteIdx);
    });
  });
});
