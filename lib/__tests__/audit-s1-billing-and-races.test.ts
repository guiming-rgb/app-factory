import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { readFileSync } from "node:fs";
import path from "node:path";

type Row = Record<string, any>;

const store = vi.hoisted(() => ({
  workspaces: new Map<string, Row>(),
  subscriptions: new Map<string, Row>(),
  usageRecords: [] as Row[],
  userQuotas: new Map<string, Row>(),
  stripeEvents: new Map<string, Row>(),
  runs: new Map<string, Row>(),
  stripeSubs: {} as Record<string, any>,
  stripeCustomersCreate: vi.fn(),
  stripeSubsUpdate: vi.fn(),
  stripeCheckoutCreate: vi.fn(),
  requireWorkspaceMember: vi.fn(),
  requireAdmin: vi.fn(),
  apiUser: { id: "u1" } as { id: string } | null,
  authEnabled: true,
  writeDenied: null as NextResponse | null,
  projectAccessDenied: null as NextResponse | null,
  rangeCalls: [] as Array<[number, number]>,
  deletedWorkspaces: [] as string[],
}));

function makeQuery(table: string) {
  let op: "select" | "update" | "upsert" | "insert" | "delete" = "select";
  let payload: any = null;
  let ignoreDuplicates = false;
  const filters: Array<(row: Row) => boolean> = [];
  let rangeSlice: [number, number] | null = null;

  const getRows = (): Row[] => {
    if (table === "workspaces") return [...store.workspaces.values()];
    if (table === "workspace_subscriptions") return [...store.subscriptions.values()];
    if (table === "usage_records") return store.usageRecords;
    if (table === "user_quotas") return [...store.userQuotas.values()];
    if (table === "stripe_events") return [...store.stripeEvents.values()];
    if (table === "codegen_runs") return [...store.runs.values()];
    return [];
  };

  const run = (): { data: any; error: null } => {
    if (op === "insert") {
      if (table === "usage_records") {
        const rec = { id: `ur-${store.usageRecords.length + 1}`, recorded_at: new Date().toISOString(), ...payload };
        store.usageRecords.push(rec);
        return { data: rec, error: null };
      }
      return { data: payload, error: null };
    }
    if (op === "upsert") {
      if (table === "workspace_subscriptions") {
        const wsId = String(payload.workspace_id);
        const prev = store.subscriptions.get(wsId) ?? { id: `sub-row-${wsId}`, workspace_id: wsId };
        const merged = { ...prev, ...payload };
        store.subscriptions.set(wsId, merged);
        return { data: merged, error: null };
      }
      if (table === "user_quotas") {
        const uid = String(payload.user_id);
        const prev = store.userQuotas.get(uid) ?? {};
        const merged = { ...prev, ...payload };
        store.userQuotas.set(uid, merged);
        return { data: merged, error: null };
      }
      if (table === "stripe_events") {
        const eid = String(payload.stripe_event_id);
        if (!ignoreDuplicates || !store.stripeEvents.has(eid)) {
          store.stripeEvents.set(eid, { id: eid, ...payload });
        }
        return { data: store.stripeEvents.get(eid), error: null };
      }
      return { data: payload, error: null };
    }
    if (op === "delete") {
      const matched = getRows().filter((r) => filters.every((f) => f(r)));
      if (table === "workspaces") {
        for (const r of matched) {
          store.workspaces.delete(String(r.id));
          store.deletedWorkspaces.push(String(r.id));
        }
      }
      return { data: matched, error: null };
    }
    if (op === "update") {
      const matched = getRows().filter((r) => filters.every((f) => f(r)));
      for (const r of matched) {
        Object.assign(r, payload);
      }
      return { data: matched, error: null };
    }
    let matched = getRows().filter((r) => filters.every((f) => f(r)));
    if (rangeSlice) {
      matched = matched.slice(rangeSlice[0], rangeSlice[1] + 1);
    }
    return { data: matched, error: null };
  };

  const q: any = {
    select: () => q,
    insert: (p: any) => { op = "insert"; payload = p; return q; },
    update: (p: any) => { op = "update"; payload = p; return q; },
    upsert: (p: any, opts?: { ignoreDuplicates?: boolean }) => {
      op = "upsert";
      payload = p;
      ignoreDuplicates = Boolean(opts?.ignoreDuplicates);
      return q;
    },
    delete: () => { op = "delete"; return q; },
    eq: (col: string, val: any) => { filters.push((r) => r[col] === val); return q; },
    in: (col: string, vals: any[]) => { filters.push((r) => vals.includes(r[col])); return q; },
    not: (col: string, _op: string, val: any) => { filters.push((r) => r[col] !== val); return q; },
    gte: (col: string, val: string) => { filters.push((r) => String(r[col] ?? "") >= val); return q; },
    lt: (col: string, val: string) => { filters.push((r) => String(r[col] ?? "") < val); return q; },
    ilike: (col: string, pat: string) => {
      const needle = pat.replace(/%/g, "").toLowerCase();
      filters.push((r) => String(r[col] ?? "").toLowerCase().includes(needle));
      return q;
    },
    order: () => q,
    range: (from: number, to: number) => {
      store.rangeCalls.push([from, to]);
      rangeSlice = [from, to];
      return q;
    },
    single: async () => {
      const res = run();
      const row = Array.isArray(res.data) ? res.data[0] : res.data;
      return { data: row ?? null, error: row ? null : { message: "not found" } };
    },
    maybeSingle: async () => {
      const res = run();
      const row = Array.isArray(res.data) ? res.data[0] : res.data;
      return { data: row ?? null, error: null };
    },
    then: (resolve: any, reject?: any) => Promise.resolve(run()).then(resolve, reject),
  };
  return q;
}

vi.mock("@/lib/supabase", () => ({
  getSupabaseAdmin: () => ({
    from: (table: string) => makeQuery(table),
    auth: {
      admin: {
        getUserById: async () => ({ data: { user: { email: "owner@example.com" } } }),
      },
    },
  }),
}));

vi.mock("stripe", () => ({
  default: class FakeStripe {
    customers = {
      create: (...args: any[]) => store.stripeCustomersCreate(...args),
    };
    checkout = {
      sessions: {
        create: (...args: any[]) => store.stripeCheckoutCreate(...args),
      },
    };
    subscriptions = {
      retrieve: async (id: string) => {
        if (!store.stripeSubs[id]) {
          const err: any = new Error(`No such subscription: ${id}`);
          err.statusCode = 404;
          err.code = "resource_missing";
          throw err;
        }
        return store.stripeSubs[id];
      },
      update: (...args: any[]) => store.stripeSubsUpdate(...args),
    };
    webhooks = {
      constructEvent: (rawBody: string) => JSON.parse(rawBody),
    };
  },
}));

vi.mock("@/lib/auth/require-workspace-member", () => ({
  requireWorkspaceMember: (...args: any[]) => store.requireWorkspaceMember(...args),
}));

vi.mock("@/lib/auth/require-admin", () => ({
  requireAdmin: () => store.requireAdmin(),
}));

vi.mock("@/lib/auth-config", () => ({
  isAuthEnabled: () => store.authEnabled,
}));

vi.mock("@/lib/auth/api-user", () => ({
  getApiUser: async () => store.apiUser,
  unauthorizedResponse: () => NextResponse.json({ error: "请先登录" }, { status: 401 }),
}));

vi.mock("@/lib/auth/require-project-access", () => ({
  guardProjectAccess: async () => store.projectAccessDenied,
}));

vi.mock("@/lib/auth/project-write-access", () => ({
  guardProjectCodegenWriteAccess: async () => store.writeDenied,
  guardProjectWriteAccess: async () => store.writeDenied,
}));

vi.mock("@/lib/codegen/flutter-async-pipeline", () => ({
  cleanupForgeRemoteResources: vi.fn(async () => undefined),
}));

import {
  cancelSubscription,
  changePlan,
  createSubscription,
} from "@/lib/billing/subscriptions";
import { handleStripeWebhook } from "@/lib/billing/invoicing";
import { checkUsageLimit, getUsageReport, recordUsage } from "@/lib/billing/usage";
import { getLimitValue, getPlanById } from "@/lib/billing/pricing";
import { completeCodegenRunWithLock } from "@/lib/codegen/runs";
import {
  CodegenRunMetadataStatusError,
  mergeCodegenRunMetadata,
} from "@/lib/codegen/merge-run-metadata";

describe("Stage S1-A: Billing anti-double-charge, out-of-order webhooks & quota accuracy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.workspaces.clear();
    store.subscriptions.clear();
    store.usageRecords = [];
    store.userQuotas.clear();
    store.stripeEvents.clear();
    store.runs.clear();
    store.stripeSubs = {};
    store.rangeCalls = [];
    store.deletedWorkspaces = [];
    store.authEnabled = true;
    store.apiUser = { id: "u1" };
    store.writeDenied = null;
    store.projectAccessDenied = null;

    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_s1");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_test_s1");
    vi.stubEnv("STRIPE_PRICE_PRO_MONTHLY", "price_pro_m");
    vi.stubEnv("STRIPE_PRICE_PRO_YEARLY", "price_pro_y");
    vi.stubEnv("STRIPE_PRICE_ENTERPRISE_MONTHLY", "price_ent_m");
    vi.stubEnv("STRIPE_PRICE_ENTERPRISE_YEARLY", "price_ent_y");

    store.stripeCustomersCreate.mockResolvedValue({ id: "cus_new" });
    store.stripeCheckoutCreate.mockResolvedValue({ url: "https://checkout.stripe.com/s1" });
    store.stripeSubsUpdate.mockResolvedValue({
      id: "sub_1",
      cancel_at: 1893456000, // 2030-01-01T00:00:00.000Z
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("A-03: blocks createSubscription(ws, 'free') while an active Stripe subscription exists, even if local plan_id is 'free'", async () => {
    store.workspaces.set("ws1", { id: "ws1", name: "Team A", owner_id: "u1" });
    store.subscriptions.set("ws1", {
      id: "sub-row-1",
      workspace_id: "ws1",
      plan_id: "pro",
      status: "active",
      stripe_subscription_id: "sub_live_1",
      stripe_customer_id: "cus_1",
    });

    await expect(createSubscription("ws1", "free")).rejects.toThrow(
      "Workspace already has an active subscription",
    );
    expect(store.subscriptions.get("ws1")?.plan_id).toBe("pro");

    // 即使本地 plan_id 已被错写成 free，只要 stripe_subscription_id 仍活跃也必须拦住
    store.subscriptions.get("ws1")!.plan_id = "free";
    await expect(createSubscription("ws1", "pro")).rejects.toThrow(
      "Workspace already has an active subscription",
    );

    // 确认死代码 createLocalSubscription 已彻底移除
    const src = readFileSync(
      path.join(process.cwd(), "lib/billing/subscriptions.ts"),
      "utf8",
    );
    expect(src).not.toContain("createLocalSubscription");
  });

  it("A-03: passes workspace-scoped idempotencyKey when creating Stripe customer", async () => {
    store.workspaces.set("ws-idemp", { id: "ws-idemp", name: "Idemp Co", owner_id: "u1" });
    await createSubscription("ws-idemp", "pro", "monthly");

    expect(store.stripeCustomersCreate).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { workspace_id: "ws-idemp" } }),
      expect.objectContaining({ idempotencyKey: "workspace-customer:ws-idemp" }),
    );
  });

  it("H-14: cancelSubscription stores Stripe's real cancel_at; changePlan preserves yearly interval & blocks inactive subs", async () => {
    store.workspaces.set("ws-h14", { id: "ws-h14", name: "Yearly Co", owner_id: "u1" });
    store.subscriptions.set("ws-h14", {
      id: "sub-h14",
      workspace_id: "ws-h14",
      plan_id: "pro",
      status: "active",
      stripe_subscription_id: "sub_year_1",
      stripe_customer_id: "cus_y",
    });
    store.stripeSubs["sub_year_1"] = {
      id: "sub_year_1",
      status: "active",
      items: { data: [{ id: "si_year_1", price: { id: "price_pro_y", recurring: { interval: "year" } } }] },
    };

    // 年付升企业版必须沿用 yearly price，不能被强切为 monthly
    await changePlan("ws-h14", "enterprise");
    expect(store.stripeSubsUpdate).toHaveBeenCalledWith(
      "sub_year_1",
      expect.objectContaining({
        items: [{ id: "si_year_1", price: "price_ent_y" }],
      }),
    );
    expect(store.userQuotas.get("u1")?.tier).toBe("enterprise");

    // 取消时记录 Stripe 返回的真实周期结束时间，而非硬编码 +30 天
    await cancelSubscription("ws-h14");
    expect(store.subscriptions.get("ws-h14")?.cancel_at).toBe("2030-01-01T00:00:00.000Z");

    // 已取消订阅不能通过 changePlan 绕过 Checkout 升付费版
    store.subscriptions.get("ws-h14")!.status = "canceled";
    await expect(changePlan("ws-h14", "pro")).rejects.toThrow(
      "Upgrade from free or inactive subscription requires createSubscription",
    );
  });

  it("A-04: out-of-order webhook lets new live sub take over when old linked sub is canceled on Stripe, and throws (never drops) when both are live", async () => {
    store.workspaces.set("ws-ooo", { id: "ws-ooo", name: "OOO", owner_id: "u_ooo" });
    store.subscriptions.set("ws-ooo", {
      id: "row-ooo",
      workspace_id: "ws-ooo",
      plan_id: "pro",
      status: "active",
      stripe_subscription_id: "sub_old",
      stripe_customer_id: "cus_ooo",
    });

    // 场景 1：旧订阅在 Stripe 已 canceled，但 canceled webhook 晚到；新订阅 sub_new 的 checkout.session.completed 先到
    store.stripeSubs["sub_old"] = {
      id: "sub_old",
      status: "canceled",
      customer: "cus_ooo",
      metadata: { workspace_id: "ws-ooo", plan_id: "pro" },
      items: { data: [{ price: { id: "price_pro_m" } }] },
    };
    store.stripeSubs["sub_new"] = {
      id: "sub_new",
      status: "active",
      customer: "cus_ooo",
      metadata: { workspace_id: "ws-ooo", plan_id: "enterprise" },
      items: { data: [{ price: { id: "price_ent_m" } }] },
    };

    const evt1 = JSON.stringify({
      id: "evt_new_takeover",
      type: "checkout.session.completed",
      data: { object: { id: "cs_1", subscription: "sub_new", metadata: { workspace_id: "ws-ooo" } } },
    });
    await handleStripeWebhook(evt1, "sig");
    expect(store.subscriptions.get("ws-ooo")?.stripe_subscription_id).toBe("sub_new");
    expect(store.subscriptions.get("ws-ooo")?.plan_id).toBe("enterprise");
    expect(store.userQuotas.get("u_ooo")?.tier).toBe("enterprise");
    expect(store.stripeEvents.get("evt_new_takeover")?.processed).toBe(true);

    // 场景 2：真正发生并发双付费（sub_new 与 sub_double 在 Stripe 同时为 active）→ 必须报错，绝不能静默标记 processed=true
    store.stripeSubs["sub_double"] = {
      id: "sub_double",
      status: "active",
      customer: "cus_ooo",
      metadata: { workspace_id: "ws-ooo", plan_id: "pro" },
      items: { data: [{ price: { id: "price_pro_m" } }] },
    };
    const evt2 = JSON.stringify({
      id: "evt_double_live",
      type: "checkout.session.completed",
      data: { object: { id: "cs_2", subscription: "sub_double", metadata: { workspace_id: "ws-ooo" } } },
    });
    await expect(handleStripeWebhook(evt2, "sig")).rejects.toThrow(
      /Concurrent active Stripe subscriptions detected/,
    );
    expect(store.stripeEvents.get("evt_double_live")?.processed).toBe(false);
  });

  it("A-07: getUsageReport paginates beyond 1,000 rows without truncation, and POST /api/billing/usage blocks amount=0 & non-platform-admin", async () => {
    const nowIso = new Date().toISOString();
    for (let i = 0; i < 1500; i++) {
      store.usageRecords.push({
        id: `rec-${String(i).padStart(4, "0")}`,
        workspace_id: "ws-big",
        metric: "codegen",
        amount: 1,
        recorded_at: nowIso,
      });
    }

    const report = await getUsageReport("ws-big");
    expect(report.codegenCount).toBe(1500);
    expect(store.rangeCalls).toEqual([
      [0, 999],
      [1000, 1999],
    ]);

    // recordUsage 直接调用也拒绝 0 / 负数 / 小数
    await expect(recordUsage("ws-big", "codegen", 0)).rejects.toThrow("正整数");
    await expect(recordUsage("ws-big", "codegen", 1.5)).rejects.toThrow("正整数");

    // POST /api/billing/usage 对抗测试
    const { GET, POST } = await import("@/app/api/billing/usage/route");
    store.requireWorkspaceMember.mockResolvedValue({ ok: true, userId: "u_ws_admin", role: "owner" });
    store.requireAdmin.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: "仅管理员" }, { status: 403 }),
    });

    // 1) amount=0 灌水拒绝（400）
    const resZero = await POST(
      new NextRequest("http://localhost/api/billing/usage", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: "ws-big", metric: "codegen", amount: 0 }),
      }),
    );
    expect(resZero.status).toBe(400);

    // 2) 普通工作区管理员无平台管理员权限且无内部密钥被拒（403）
    const resNonAdmin = await POST(
      new NextRequest("http://localhost/api/billing/usage", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: "ws-big", metric: "codegen", amount: 1 }),
      }),
    );
    expect(resNonAdmin.status).toBe(403);

    // 3) 内部密钥调用放行（200）
    vi.stubEnv("BILLING_USAGE_INTERNAL_SECRET", "s1-internal-secret");
    const resInternal = await POST(
      new NextRequest("http://localhost/api/billing/usage", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-internal-usage-secret": "s1-internal-secret",
        },
        body: JSON.stringify({ workspaceId: "ws-big", metric: "codegen", amount: 2 }),
      }),
    );
    expect(resInternal.status).toBe(200);

    // 4) GET 非法 month 参数返回 400
    const resBadMonth = await GET(
      new NextRequest("http://localhost/api/billing/usage?workspaceId=ws-big&month=2026-13"),
    );
    expect(resBadMonth.status).toBe(400);
  });

  it("H-13: storage limit converts MB to Bytes so 50MB is allowed and 101MB is blocked on Free (100MB)", async () => {
    const freePlan = getPlanById("free")!;
    expect(getLimitValue(freePlan.limits, "storage")).toBe(100 * 1024 * 1024);

    store.usageRecords.push({
      id: "st-1",
      workspace_id: "ws-st",
      metric: "storage",
      amount: 50 * 1024 * 1024,
      recorded_at: new Date().toISOString(),
    });
    const under = await checkUsageLimit("ws-st", "storage");
    expect(under.allowed).toBe(true);
    expect(under.limit).toBe(100 * 1024 * 1024);

    store.usageRecords.push({
      id: "st-2",
      workspace_id: "ws-st",
      metric: "storage",
      amount: 51 * 1024 * 1024,
      recorded_at: new Date().toISOString(),
    });
    const over = await checkUsageLimit("ws-st", "storage");
    expect(over.allowed).toBe(false);
  });

  it("M-11: admin workspaces-all rejects deleting workspace with live Stripe subscription (409) and syncs owner tier on delete", async () => {
    store.requireAdmin.mockResolvedValue({ ok: true, user: { id: "admin-1" } });
    store.workspaces.set("ws-paid", { id: "ws-paid", name: "Paid", owner_id: "u_owner" });
    store.subscriptions.set("ws-paid", {
      id: "sub-p",
      workspace_id: "ws-paid",
      plan_id: "pro",
      status: "active",
      stripe_subscription_id: "sub_live_paid",
    });

    const { PATCH } = await import("@/app/api/admin/workspaces-all/route");
    const blocked = await PATCH(
      new NextRequest("http://localhost/api/admin/workspaces-all", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: "ws-paid", action: "delete" }),
      }),
    );
    expect(blocked.status).toBe(409);
    expect(store.workspaces.has("ws-paid")).toBe(true);

    // 取消后可删，并同步降级所有者个人配额回 free
    store.subscriptions.get("ws-paid")!.status = "canceled";
    store.userQuotas.set("u_owner", { user_id: "u_owner", tier: "pro" });
    const ok = await PATCH(
      new NextRequest("http://localhost/api/admin/workspaces-all", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: "ws-paid", action: "delete" }),
      }),
    );
    expect(ok.status).toBe(200);
    expect(store.userQuotas.get("u_owner")?.tier).toBe("free");
  });
});

describe("Stage S1-B: Cancel vs Step-4a retry race & status-guarded metadata merge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.runs.clear();
    store.authEnabled = true;
    store.apiUser = { id: "u1" };
    store.writeDenied = null;
    store.projectAccessDenied = null;
  });

  it("A-08: completeCodegenRunWithLock returns alreadyCompleted=true on completed run even if cancelRequested=true (never skips Step 4b billing)", async () => {
    store.runs.set("run-done", {
      id: "run-done",
      project_id: "p1",
      target: "flutter",
      status: "completed",
      artifact_path: "/out.zip",
      log: null,
      metadata: { cancelRequested: true },
      updated_at: "2026-11-28T20:00:00.000Z",
    });

    const res = await completeCodegenRunWithLock("run-done", {
      artifact_path: "/out.zip",
      spec_source: "report-llm",
    });
    expect(res.alreadyCompleted).toBe(true);
    expect(store.runs.get("run-done")?.status).toBe("completed");
  });

  it("A-08: mergeCodegenRunMetadata with allowedStatuses=['running'] rejects completed run and cancel route returns 409 without poisoning metadata", async () => {
    store.runs.set("run-comp", {
      id: "run-comp",
      project_id: "p1",
      target: "flutter",
      status: "completed",
      artifact_path: "/done.zip",
      metadata: { intact: true },
      updated_at: "2026-11-28T20:00:00.000Z",
    });

    await expect(
      mergeCodegenRunMetadata(
        "run-comp",
        { cancelRequested: true },
        { allowedStatuses: ["running"] },
      ),
    ).rejects.toBeInstanceOf(CodegenRunMetadataStatusError);
    expect(store.runs.get("run-comp")?.metadata).toEqual({ intact: true });

    const { POST } = await import(
      "@/app/api/projects/[id]/codegen/runs/[runId]/cancel/route"
    );
    const res = await POST(
      new Request("http://localhost/api/projects/p1/codegen/runs/run-comp/cancel", {
        method: "POST",
      }),
      { params: { id: "p1", runId: "run-comp" } },
    );
    expect(res.status).toBe(409);
    expect(store.runs.get("run-comp")?.metadata?.cancelRequested).toBeUndefined();
  });

  it("A-08: cancel route works when auth is disabled (local mode without user session)", async () => {
    store.authEnabled = false;
    store.apiUser = null;
    store.runs.set("run-q", {
      id: "run-q",
      project_id: "p1",
      target: "flutter",
      status: "queued",
      metadata: {},
      updated_at: "2026-11-28T20:00:00.000Z",
    });

    const { POST } = await import(
      "@/app/api/projects/[id]/codegen/runs/[runId]/cancel/route"
    );
    const res = await POST(
      new Request("http://localhost/api/projects/p1/codegen/runs/run-q/cancel", {
        method: "POST",
      }),
      { params: { id: "p1", runId: "run-q" } },
    );
    expect(res.status).toBe(200);
    expect(store.runs.get("run-q")?.status).toBe("failed");
  });
});
