import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "fs";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

/** 内存里的 Supabase：只实现计费代码用到的几种查询 */
const store = vi.hoisted(() => ({
  tables: {} as Record<string, Array<Record<string, unknown>>>,
  stripeSubs: {} as Record<string, Record<string, unknown>>,
  createdCustomers: 0
}));

vi.mock("@/lib/supabase", () => {
  const DEFAULTS: Record<string, Row> = {
    workspace_subscriptions: { plan_id: "free", status: "active", stripe_subscription_id: null, stripe_customer_id: null },
    user_quotas: { tier: "free", projects_used: 0, codegen_used: 0 }
  };
  class Query {
    filters: Array<(row: Row) => boolean> = [];
    op: "select" | "update" | "upsert" = "select";
    payload: Row = {};
    conflict = "";
    ignoreDuplicates = false;
    one: "" | "single" | "maybe" = "";
    constructor(private table: string) {}
    select() { return this; }
    eq(column: string, value: unknown) { this.filters.push((row) => row[column] === value); return this; }
    in(column: string, values: unknown[]) { this.filters.push((row) => values.includes(row[column])); return this; }
    not(column: string) { this.filters.push((row) => row[column] !== null && row[column] !== undefined); return this; }
    gte(column: string, value: string) { this.filters.push((row) => String(row[column] ?? "") >= value); return this; }
    lt(column: string, value: string) { this.filters.push((row) => String(row[column] ?? "") < value); return this; }
    lte(column: string, value: string) { this.filters.push((row) => String(row[column] ?? "") <= value); return this; }
    update(values: Row) { this.op = "update"; this.payload = values; return this; }
    upsert(row: Row, options: { onConflict: string; ignoreDuplicates?: boolean }) {
      this.op = "upsert"; this.payload = row; this.conflict = options.onConflict; this.ignoreDuplicates = options.ignoreDuplicates === true;
      return this;
    }
    maybeSingle() { this.one = "maybe"; return this.run(); }
    single() { this.one = "single"; return this.run(); }
    then<T>(resolve: (value: { data: unknown; error: null }) => T, reject?: (reason: unknown) => T) { return this.run().then(resolve, reject); }
    async run(): Promise<{ data: unknown; error: null }> {
      const rows = (store.tables[this.table] ??= []);
      let result: Row[];
      if (this.op === "update") {
        result = rows.filter((row) => this.filters.every((match) => match(row)));
        for (const row of result) Object.assign(row, this.payload);
      } else if (this.op === "upsert") {
        const existing = rows.find((row) => row[this.conflict] === this.payload[this.conflict]);
        if (existing) {
          if (!this.ignoreDuplicates) Object.assign(existing, this.payload);
          result = [existing];
        } else {
          const row = { id: `${this.table}-${rows.length + 1}`, ...(DEFAULTS[this.table] ?? {}), ...this.payload };
          rows.push(row);
          result = [row];
        }
      } else {
        result = rows.filter((row) => this.filters.every((match) => match(row)));
      }
      return { data: this.one ? result[0] ?? null : result, error: null };
    }
  }
  return {
    getSupabaseAdmin: () => ({
      from: (table: string) => new Query(table),
      rpc: async () => ({ data: false, error: null }),
      auth: { admin: { getUserById: async () => ({ data: { user: { email: "owner@example.com" } } }) } }
    })
  };
});

vi.mock("stripe", () => ({
  default: class FakeStripe {
    customers = { create: async () => ({ id: `cus_${++store.createdCustomers}` }) };
    checkout = { sessions: { create: async () => ({ id: "cs_1", url: "https://checkout.example/cs_1", subscription: null }) } };
    subscriptions = {
      retrieve: async (id: string) => {
        const sub = store.stripeSubs[id];
        if (!sub) throw new Error("Stripe 暂时不可用");
        return sub;
      }
    };
    webhooks = { constructEvent: (body: string) => JSON.parse(body) };
  }
}));

import { checkUsageLimit } from "@/lib/billing/usage";
import { createSubscription, effectivePlanId, isFeatureEnabled } from "@/lib/billing/subscriptions";
import { handleStripeWebhook } from "@/lib/billing/invoicing";
import { tryConsumeQuota } from "@/lib/auth/quota";

const event = (id: string, type: string, object: Row) => JSON.stringify({ id, type, data: { object } });
const local = () => store.tables.workspace_subscriptions?.find((row) => row.workspace_id === "ws1");
const quota = () => store.tables.user_quotas?.find((row) => row.user_id === "owner-1");
const stripeSub = (id: string, status: string, plan = "pro") => {
  store.stripeSubs[id] = {
    id, status, customer: "cus_1", metadata: { workspace_id: "ws1", plan_id: plan },
    items: { data: [{ price: { id: `price_${plan}` }, current_period_start: 1_790_000_000, current_period_end: 1_792_600_000 }] }
  };
};

beforeEach(() => {
  store.tables = {
    workspaces: [{ id: "ws1", name: "团队", owner_id: "owner-1" }],
    workspace_subscriptions: [],
    user_quotas: [],
    stripe_events: [],
    usage_records: []
  };
  store.stripeSubs = {};
  store.createdCustomers = 0;
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_x");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_x");
  vi.stubEnv("STRIPE_PRICE_PRO_MONTHLY", "price_pro");
  vi.stubEnv("STRIPE_PRICE_ENTERPRISE_MONTHLY", "price_enterprise");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("subscribing", () => {
  it("does not grant or record a plan before payment, and keeps the Stripe customer", async () => {
    const result = await createSubscription("ws1", "enterprise");
    expect(result.checkoutUrl).toContain("checkout.example");
    expect(local()).toMatchObject({ plan_id: "free", status: "active", stripe_customer_id: "cus_1" });
    await createSubscription("ws1", "enterprise");
    expect(store.createdCustomers).toBe(1);
  });

  it("refuses a second checkout while a paid subscription is live", async () => {
    store.tables.workspace_subscriptions.push({ workspace_id: "ws1", plan_id: "pro", status: "active", stripe_subscription_id: "sub_A", stripe_customer_id: "cus_1" });
    await expect(createSubscription("ws1", "enterprise")).rejects.toThrow("already has an active subscription");
    expect(local()).toMatchObject({ plan_id: "pro", stripe_subscription_id: "sub_A" });
  });

  it("gives free limits and features to unpaid or ended subscriptions", async () => {
    expect(effectivePlanId({ planId: "enterprise", status: "incomplete" })).toBe("free");
    expect(effectivePlanId({ planId: "pro", status: "past_due" })).toBe("pro");
    store.tables.workspace_subscriptions.push({ workspace_id: "ws1", plan_id: "enterprise", status: "incomplete" });
    expect((await checkUsageLimit("ws1", "codegen")).limit).toBe(10);
    expect(await isFeatureEnabled("ws1", "sso")).toBe(false);
  });
});

describe("Stripe webhooks", () => {
  it("links the subscription after checkout and upgrades the owner's own quota", async () => {
    stripeSub("sub_A", "active");
    await handleStripeWebhook(event("evt_1", "checkout.session.completed", { id: "cs_1", subscription: "sub_A", metadata: { workspace_id: "ws1", plan_id: "pro" } }), "sig");
    expect(local()).toMatchObject({ plan_id: "pro", status: "active", stripe_subscription_id: "sub_A" });
    expect(quota()).toMatchObject({ tier: "pro", projects_limit: 50 });
  });

  it("does not let a late, older event undo a cancellation", async () => {
    stripeSub("sub_A", "active");
    await handleStripeWebhook(event("evt_1", "checkout.session.completed", { id: "cs_1", subscription: "sub_A", metadata: { workspace_id: "ws1" } }), "sig");
    stripeSub("sub_A", "canceled");
    await handleStripeWebhook(event("evt_2", "customer.subscription.deleted", { id: "sub_A", status: "canceled" }), "sig");
    // Stripe 重试一条更早的 updated 事件，快照里还是 active
    await handleStripeWebhook(event("evt_0", "customer.subscription.updated", { id: "sub_A", status: "active", metadata: { plan_id: "pro" } }), "sig");
    expect(local()).toMatchObject({ status: "canceled", plan_id: "free" });
    expect(quota()).toMatchObject({ tier: "free" });
  });

  it("keeps an invoice that arrives before checkout, instead of dropping it", async () => {
    stripeSub("sub_A", "active");
    await handleStripeWebhook(event("evt_1", "invoice.paid", { id: "in_1", parent: { subscription_details: { subscription: "sub_A" } } }), "sig");
    expect(local()).toMatchObject({ status: "active", plan_id: "pro", stripe_subscription_id: "sub_A" });
  });

  it("leaves the event unprocessed when Stripe cannot be reached, so it is retried", async () => {
    await expect(handleStripeWebhook(event("evt_1", "checkout.session.completed", { id: "cs_1", subscription: "sub_missing", metadata: { workspace_id: "ws1" } }), "sig")).rejects.toThrow();
    expect(local()).toBeUndefined();
    expect(store.tables.stripe_events.find((row) => row.stripe_event_id === "evt_1")).toMatchObject({ processed: false });
  });

  it("ignores events about an old subscription once a newer one is live", async () => {
    store.tables.workspace_subscriptions.push({ workspace_id: "ws1", plan_id: "enterprise", status: "active", stripe_subscription_id: "sub_B" });
    stripeSub("sub_A", "canceled");
    await handleStripeWebhook(event("evt_9", "customer.subscription.deleted", { id: "sub_A" }), "sig");
    expect(local()).toMatchObject({ plan_id: "enterprise", status: "active", stripe_subscription_id: "sub_B" });
  });
});

describe("quota message", () => {
  it("states the real tier and numbers instead of a fixed free-plan text", async () => {
    store.tables.user_quotas.push({ user_id: "owner-1", tier: "pro", projects_used: 50, codegen_used: 3 });
    const result = await tryConsumeQuota("owner-1", "project");
    expect(result).toEqual({ ok: false, message: "项目配额已用完（50/50）。" });
  });
});

describe("project quota RPC", () => {
  let db: PGlite;
  const sql = (dir: string, name: string) => readFileSync(path.join(process.cwd(), dir, name), "utf8");

  beforeEach(async () => {
    db = new PGlite();
    await db.exec(`
      create schema auth;
      create table auth.users (id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
      insert into auth.users values ('00000000-0000-4000-8000-000000000001'), ('00000000-0000-4000-8000-000000000002');
    `);
    await db.exec(sql("sql/migrations", "20260601_quotas_billing.sql"));
    await db.exec(sql("sql/migrations", "20260702_atomic_quota_rpc.sql"));
    await db.exec(sql("supabase/migrations", "20261110_audit_billing.sql"));
  });

  afterEach(async () => {
    await db.close();
  });

  it("stops at the free limit, creating the quota row on first use", async () => {
    const take = async (user: string) =>
      (await db.query<{ ok: boolean }>(`select try_increment_projects_used('${user}') as ok`)).rows[0].ok;
    const user = "00000000-0000-4000-8000-000000000001";
    expect([await take(user), await take(user), await take(user), await take(user)]).toEqual([true, true, true, false]);
    expect((await db.query<{ n: number }>(`select projects_used as n from user_quotas where user_id = '${user}'`)).rows[0].n).toBe(3);
    await db.exec(`update user_quotas set tier = 'pro' where user_id = '${user}'`);
    expect(await take(user)).toBe(true);
  });

  it("uses one conditional update instead of reading first", () => {
    const body = sql("supabase/migrations", "20261110_audit_billing.sql");
    expect(body).not.toMatch(/select \* into quota_row/);
    expect(body).toMatch(/where user_id = uid and \(projects_used < projects_limit or tier <> 'free'\)/);
  });
});
