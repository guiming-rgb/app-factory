// ============================================================
// 订阅管理模块
//
// 从 lib/billing/subscription-service.ts 拆分（P2-13）。
// 依赖：pricing.ts
// ============================================================

import { getSupabaseAdmin } from "@/lib/supabase";
import { createComponentLogger } from "@/lib/logger";
import Stripe from "stripe";
import { tierLimits } from "@/lib/auth/quota";
import {
  getPlanById,
  getStripePriceId,
  type BillingInterval,
  type PlanTier,
} from "./pricing";

const log = createComponentLogger("billing:subscriptions");

// ── Types ─────────────────────────────────────────────────────

export type SubscriptionStatus =
  | "active" | "past_due" | "canceled" | "trialing"
  | "incomplete" | "incomplete_expired" | "unpaid";

export interface WorkspaceSubscription {
  id: string;
  workspaceId: string;
  planId: string;
  status: SubscriptionStatus;
  stripeSubscriptionId: string | null;
  stripeCustomerId: string | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  cancelAt: string | null;
  createdAt: string;
  updatedAt: string;
}

// ── Stripe Client ──────────────────────────────────────────────

let _stripe: Stripe | null = null;

function getStripe(): Stripe {
  if (_stripe) return _stripe;
  const key = process.env.STRIPE_SECRET_KEY?.trim();
  if (!key) throw new Error("STRIPE_SECRET_KEY 未配置。请在 .env.local 中设置后重试。");
  _stripe = new Stripe(key, { apiVersion: "2025-06-16.acacia" as any });
  return _stripe;
}

function isStripeConfigured(): boolean {
  return !!process.env.STRIPE_SECRET_KEY?.trim();
}

// ── Helpers ────────────────────────────────────────────────────

function mapRowToWorkspaceSubscription(row: Record<string, any>): WorkspaceSubscription {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    planId: row.plan_id,
    status: row.status ?? "active",
    stripeSubscriptionId: row.stripe_subscription_id ?? null,
    stripeCustomerId: row.stripe_customer_id ?? null,
    currentPeriodStart: row.current_period_start ?? null,
    currentPeriodEnd: row.current_period_end ?? null,
    cancelAt: row.cancel_at ?? null,
    createdAt: row.created_at ?? new Date().toISOString(),
    updatedAt: row.updated_at ?? new Date().toISOString(),
  };
}

/** 这些状态下订阅算有效（past_due 是扣款失败后的宽限期）；未付款、已取消、已过期一律按免费 */
export const LIVE_SUBSCRIPTION_STATUSES: ReadonlySet<string> = new Set(["active", "trialing", "past_due"]);

/** Stripe 已终结的订阅状态：只有进入终态后才允许新建订阅、直接切回免费或删除工作区 */
export const ENDED_SUBSCRIPTION_STATUSES: ReadonlySet<string> = new Set(["canceled", "incomplete_expired"]);

const VALID_SUBSCRIPTION_STATUSES: ReadonlySet<string> = new Set([
  "active",
  "past_due",
  "canceled",
  "trialing",
  "incomplete",
  "incomplete_expired",
  "unpaid",
]);

/**
 * 判断工作区是否存在尚未终结的 Stripe 订阅（涵盖 active/trialing/past_due 以及非终态 incomplete/unpaid/未知状态）。
 * Fail-Closed：只要存在 stripeSubscriptionId 且状态不在终态集合中，一律视为存在未终结付费订阅。
 */
export function hasNonTerminalStripeSubscription(
  sub:
    | {
        stripeSubscriptionId?: string | null;
        stripe_subscription_id?: string | null;
        status?: string | null;
      }
    | null
    | undefined,
): boolean {
  if (!sub) return false;
  const stripeSubId = sub.stripeSubscriptionId ?? sub.stripe_subscription_id ?? null;
  if (!stripeSubId) return false;
  const status = typeof sub.status === "string" ? sub.status : "";
  return !ENDED_SUBSCRIPTION_STATUSES.has(status);
}

/** 实际生效的套餐：订阅有效才用订阅里的套餐，否则按免费（以前未付款的 incomplete 行也按目标套餐给额度） */
export function effectivePlanId(sub: Pick<WorkspaceSubscription, "planId" | "status"> | null | undefined): string {
  return sub && LIVE_SUBSCRIPTION_STATUSES.has(sub.status) ? sub.planId : "free";
}

const TIER_RANK: Record<PlanTier, number> = { free: 0, pro: 1, enterprise: 2 };

function assertBillingWrite(
  operation: string,
  error: { message: string } | null,
): void {
  if (error) {
    throw new Error(`${operation}失败：${error.message}`);
  }
}

/**
 * 按所有者名下全部工作区仍有效的最高订阅档位同步 user_quotas；
 * 取消、降级或删除工作区后必须调用，确保个人配额与工作区订阅保持一致。
 */
export async function syncOwnerTierForOwner(ownerId: string): Promise<void> {
  if (!ownerId) return;
  const supabase = getSupabaseAdmin();
  const { data: owned, error: ownedError } = await supabase
    .from("workspaces")
    .select("id")
    .eq("owner_id", ownerId);
  assertBillingWrite("读取名下工作区", ownedError);
  const ids = (owned ?? []).map((row: { id: string }) => row.id);
  let tier: PlanTier = "free";
  if (ids.length > 0) {
    const { data: subs, error: subsError } = await supabase
      .from("workspace_subscriptions")
      .select("plan_id, status")
      .in("workspace_id", ids);
    assertBillingWrite("读取名下订阅", subsError);
    for (const sub of subs ?? []) {
      if (!LIVE_SUBSCRIPTION_STATUSES.has(String(sub.status))) continue;
      const planTier = getPlanById(String(sub.plan_id))?.tier ?? "free";
      if (TIER_RANK[planTier] > TIER_RANK[tier]) tier = planTier;
    }
  }
  const limits = tierLimits(tier);
  const { error: quotaError } = await supabase.from("user_quotas").upsert(
    {
      user_id: ownerId,
      tier,
      projects_limit: limits.projects,
      codegen_limit: limits.codegen,
      storage_limit_mb: limits.storage,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" },
  );
  assertBillingWrite("同步所有者额度", quotaError);
}

/**
 * 工作区付费/降级/取消后，同步工作区所有者的个人配额档位。
 */
export async function syncOwnerTier(workspaceId: string): Promise<void> {
  const supabase = getSupabaseAdmin();
  const { data: workspace, error } = await supabase
    .from("workspaces")
    .select("owner_id")
    .eq("id", workspaceId)
    .maybeSingle();
  assertBillingWrite("读取工作区", error);
  const ownerId = workspace?.owner_id as string | undefined;
  if (!ownerId) return;
  await syncOwnerTierForOwner(ownerId);
}

async function getOrCreateStripeCustomer(workspaceId: string, workspaceName: string): Promise<string> {
  const supabase = getSupabaseAdmin();
  const { data: existingSub } = await supabase
    .from("workspace_subscriptions").select("stripe_customer_id")
    .eq("workspace_id", workspaceId).not("stripe_customer_id", "is", null).maybeSingle();
  if (existingSub?.stripe_customer_id) return existingSub.stripe_customer_id;

  const { data: workspace } = await supabase
    .from("workspaces").select("owner_id").eq("id", workspaceId).single();
  let customerEmail: string | undefined;
  if (workspace?.owner_id) {
    const { data: user } = await supabase.auth.admin.getUserById(workspace.owner_id);
    customerEmail = user?.user?.email ?? undefined;
  }
  const customer = await getStripe().customers.create(
    {
      name: workspaceName,
      email: customerEmail,
      metadata: { workspace_id: workspaceId },
    },
    { idempotencyKey: `workspace-customer:${workspaceId}` },
  );
  return customer.id;
}

async function upsertFreeSubscription(workspaceId: string): Promise<string> {
  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from("workspace_subscriptions").upsert(
      {
        workspace_id: workspaceId,
        plan_id: "free",
        status: "active",
        stripe_subscription_id: null,
        cancel_at: null,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "workspace_id" },
    ).select("id").single();
  if (error) { log.error({ workspaceId, error }, "Failed to upsert free subscription"); throw error; }
  await syncOwnerTier(workspaceId);
  return data.id;
}

// ── Public API ─────────────────────────────────────────────────

export async function createSubscription(
  workspaceId: string, planId: string, interval: BillingInterval = "monthly",
  options?: { successUrl?: string; cancelUrl?: string },
): Promise<{ checkoutUrl: string; subscriptionId: string }> {
  const supabase = getSupabaseAdmin();
  const { data: workspace, error: wsError } = await supabase
    .from("workspaces").select("id, name, owner_id").eq("id", workspaceId).single();
  if (wsError || !workspace) throw new Error(`Workspace not found: ${workspaceId}`);

  const plan = getPlanById(planId);
  if (!plan) throw new Error(`Invalid plan: ${planId}`);

  // 已有未终结的 Stripe 订阅时（含 active/trialing/past_due 及 incomplete/unpaid 等非终态，无论目标是否为 free），
  // 必须先通过 cancelSubscription / changePlan / Billing Portal 处理，防止重复扣费或本地切 free 死锁
  const current = await getSubscription(workspaceId, { throwOnError: true });
  if (hasNonTerminalStripeSubscription(current)) {
    throw new Error("Workspace already has an active subscription");
  }

  if (plan.tier === "free") return { checkoutUrl: "", subscriptionId: await upsertFreeSubscription(workspaceId) };

  if (!isStripeConfigured()) {
    throw new Error(
      "Stripe is not configured. Paid subscriptions require STRIPE_SECRET_KEY.",
    );
  }

  const stripeCustomerId = await getOrCreateStripeCustomer(workspaceId, workspace.name);
  const priceId = getStripePriceId(planId, interval);
  if (!priceId) throw new Error(`Stripe Price ID not configured for ${planId}/${interval}`);

  const session = await getStripe().checkout.sessions.create({
    mode: "subscription", customer: stripeCustomerId,
    line_items: [{ price: priceId, quantity: 1 }],
    metadata: { workspace_id: workspaceId, plan_id: planId, interval },
    success_url: options?.successUrl ?? `${process.env.NEXT_PUBLIC_APP_URL}/app/settings/billing?success=true`,
    cancel_url: options?.cancelUrl ?? `${process.env.NEXT_PUBLIC_APP_URL}/app/settings/billing?canceled=true`,
    subscription_data: { metadata: { workspace_id: workspaceId, plan_id: planId } },
  });
  if (!session.url) throw new Error("[billing] Stripe checkout session created without URL");

  // 付款前不写套餐和订阅 ID：等 webhook 收到 checkout.session.completed 再落地。
  // 以前这里先写成目标套餐（未付款也拿到额度），还把已有订阅的 ID 覆盖成空、旧订阅脱钩。
  // 只记下 Stripe 客户，免得每次放弃付款都新建一个客户
  const { data: subRecord, error: insertError } = await supabase
    .from("workspace_subscriptions").upsert(
      { workspace_id: workspaceId, stripe_customer_id: stripeCustomerId },
      { onConflict: "workspace_id" },
    ).select("id").single();
  if (insertError) log.error({ workspaceId, error: insertError }, "Failed to save Stripe customer");

  return { checkoutUrl: session.url, subscriptionId: subRecord?.id ?? workspaceId };
}

export async function getSubscription(
  workspaceId: string,
  options?: { throwOnError?: boolean },
): Promise<WorkspaceSubscription | null> {
  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from("workspace_subscriptions").select("*").eq("workspace_id", workspaceId).maybeSingle();
  if (error) {
    log.error({ workspaceId, error }, "Failed to fetch subscription");
    if (options?.throwOnError) {
      throw new Error(`读取工作区订阅失败：${error.message}`);
    }
    return null;
  }
  if (!data) {
    return { id: `free-${workspaceId}`, workspaceId, planId: "free", status: "active",
      stripeSubscriptionId: null, stripeCustomerId: null, currentPeriodStart: null,
      currentPeriodEnd: null, cancelAt: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  }
  return mapRowToWorkspaceSubscription(data);
}

export async function cancelSubscription(workspaceId: string): Promise<void> {
  const supabase = getSupabaseAdmin();
  const sub = await getSubscription(workspaceId, { throwOnError: true });
  if (
    !sub ||
    ENDED_SUBSCRIPTION_STATUSES.has(sub.status) ||
    (!sub.stripeSubscriptionId && sub.planId === "free")
  ) {
    return;
  }
  if (sub.stripeSubscriptionId && isStripeConfigured()) {
    if (LIVE_SUBSCRIPTION_STATUSES.has(sub.status)) {
      const updated = (await getStripe().subscriptions.update(sub.stripeSubscriptionId, {
        cancel_at_period_end: true,
      })) as any;
      const updatedStatus =
        typeof updated?.status === "string" && updated.status.trim().length > 0
          ? updated.status.trim()
          : null;
      if (updatedStatus && ENDED_SUBSCRIPTION_STATUSES.has(updatedStatus)) {
        const { error } = await supabase
          .from("workspace_subscriptions")
          .update({
            status: updatedStatus,
            plan_id: "free",
            cancel_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
          .eq("workspace_id", workspaceId);
        assertBillingWrite("同步已终结订阅取消状态", error);
        await syncOwnerTier(workspaceId);
        return;
      }
      const cancelAtSec =
        updated?.cancel_at ??
        updated?.current_period_end ??
        updated?.items?.data?.[0]?.current_period_end;
      const cancelAtIso =
        typeof cancelAtSec === "number" && cancelAtSec > 0
          ? new Date(cancelAtSec * 1000).toISOString()
          : sub.currentPeriodEnd ?? new Date(Date.now() + 30 * 86400000).toISOString();
      const { error } = await supabase
        .from("workspace_subscriptions")
        .update({ cancel_at: cancelAtIso, updated_at: new Date().toISOString() })
        .eq("workspace_id", workspaceId);
      assertBillingWrite("更新订阅取消时间", error);
    } else {
      // 非活跃未终结订阅（如 incomplete / unpaid）：Stripe 不允许对其设置 cancel_at_period_end，
      // 必须立即调 subscriptions.cancel 终止并同步本地进入 canceled 终态，解除重购/删工作区/销户死锁
      try {
        await getStripe().subscriptions.cancel(sub.stripeSubscriptionId);
      } catch (err: any) {
        const isNotFound = err?.statusCode === 404 || err?.code === "resource_missing";
        if (!isNotFound) throw err;
      }
      const { error } = await supabase
        .from("workspace_subscriptions")
        .update({
          status: "canceled",
          plan_id: "free",
          cancel_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq("workspace_id", workspaceId);
      assertBillingWrite("立即取消非活跃订阅", error);
      await syncOwnerTier(workspaceId);
    }
  } else {
    const { error } = await supabase
      .from("workspace_subscriptions")
      .update({
        status: "canceled",
        cancel_at: new Date().toISOString(),
        plan_id: "free",
        updated_at: new Date().toISOString(),
      })
      .eq("workspace_id", workspaceId);
    assertBillingWrite("取消本地订阅", error);
    await syncOwnerTier(workspaceId);
  }
}

export async function resumeSubscription(workspaceId: string): Promise<void> {
  const supabase = getSupabaseAdmin();
  const sub = await getSubscription(workspaceId, { throwOnError: true });
  if (!sub || !LIVE_SUBSCRIPTION_STATUSES.has(sub.status) || !sub.cancelAt) {
    throw new Error("Subscription cannot be resumed in its current state");
  }
  let nextStatus: string = sub.status;
  if (sub.stripeSubscriptionId) {
    if (!isStripeConfigured()) {
      throw new Error("STRIPE_SECRET_KEY is required to resume a Stripe subscription");
    }
    const updated = (await getStripe().subscriptions.update(sub.stripeSubscriptionId, {
      cancel_at_period_end: false,
    })) as any;
    const stripeStatus = typeof updated?.status === "string" ? updated.status : "";
    if (!LIVE_SUBSCRIPTION_STATUSES.has(stripeStatus)) {
      throw new Error(
        `Stripe subscription cannot be resumed (status=${stripeStatus || "unknown"})`,
      );
    }
    nextStatus = stripeStatus;
  }
  const { error } = await supabase
    .from("workspace_subscriptions")
    .update({ status: nextStatus, cancel_at: null, updated_at: new Date().toISOString() })
    .eq("workspace_id", workspaceId);
  assertBillingWrite("恢复订阅状态", error);
  await syncOwnerTier(workspaceId);
}

export async function changePlan(workspaceId: string, newPlanId: string): Promise<WorkspaceSubscription> {
  const supabase = getSupabaseAdmin();
  const currentSub = await getSubscription(workspaceId, { throwOnError: true });
  if (!currentSub) throw new Error("No existing subscription to change");
  const newPlan = getPlanById(newPlanId);
  if (!newPlan) throw new Error(`Invalid plan: ${newPlanId}`);
  if (
    (!LIVE_SUBSCRIPTION_STATUSES.has(currentSub.status) || currentSub.planId === "free") &&
    newPlan.tier !== "free"
  ) {
    throw new Error("Upgrade from free or inactive subscription requires createSubscription");
  }
  if (newPlan.tier === "free") {
    await cancelSubscription(workspaceId);
    return (await getSubscription(workspaceId, { throwOnError: true }))!;
  }
  if (!currentSub.stripeSubscriptionId || !isStripeConfigured()) {
    throw new Error("Active Stripe subscription and STRIPE_SECRET_KEY are required to change paid plan");
  }
  const stripeSub = (await getStripe().subscriptions.retrieve(currentSub.stripeSubscriptionId)) as any;
  const firstItem = stripeSub?.items?.data?.[0];
  const itemId = firstItem?.id as string | undefined;
  if (!itemId) {
    throw new Error(`Stripe subscription ${currentSub.stripeSubscriptionId} has no subscription item`);
  }
  const currentInterval: BillingInterval =
    firstItem?.price?.recurring?.interval === "year" ? "yearly" : "monthly";
  const priceId = getStripePriceId(newPlanId, currentInterval);
  if (!priceId) throw new Error(`No Stripe price for ${newPlanId}/${currentInterval}`);
  const updated = (await getStripe().subscriptions.update(currentSub.stripeSubscriptionId, {
    items: [{ id: itemId, price: priceId }],
    proration_behavior: "always_invoice",
  })) as any;
  const rawStripeStatus =
    typeof updated?.status === "string" && updated.status.trim().length > 0
      ? updated.status.trim()
      : null;
  // 仅当 mock 未返回非空 status 时兼容回退 currentSub.status；
  // 一旦 Stripe 返回真实状态，非有效状态绝不洗白为 active，未知状态一律按 unpaid 降级处理
  const nextStatus: SubscriptionStatus =
    rawStripeStatus === null
      ? currentSub.status
      : VALID_SUBSCRIPTION_STATUSES.has(rawStripeStatus)
        ? (rawStripeStatus as SubscriptionStatus)
        : "unpaid";
  const nextPlanId = ENDED_SUBSCRIPTION_STATUSES.has(nextStatus) ? "free" : newPlanId;
  const { data, error } = await supabase
    .from("workspace_subscriptions")
    .update({ plan_id: nextPlanId, status: nextStatus, updated_at: new Date().toISOString() })
    .eq("workspace_id", workspaceId)
    .select("*")
    .single();
  if (error) { log.error({ workspaceId, error }, "Failed to change plan"); throw new Error("Failed to update subscription"); }
  await syncOwnerTier(workspaceId);
  return mapRowToWorkspaceSubscription(data);
}

export async function isFeatureEnabled(workspaceId: string, feature: string): Promise<boolean> {
  const sub = await getSubscription(workspaceId);
  const plan = getPlanById(effectivePlanId(sub));
  if (!plan) return false;
  const planFeatureMap: Record<string, string[]> = {
    priority_queue: ["pro", "enterprise"], custom_domain: ["pro", "enterprise"],
    remove_watermark: ["pro", "enterprise"], sso: ["enterprise"], white_label: ["enterprise"],
    sla: ["enterprise"], dedicated_support: ["enterprise"],
    unlimited_projects: ["enterprise"], unlimited_members: ["enterprise"],
  };
  const allowedTiers = planFeatureMap[feature];
  if (!allowedTiers) return false;
  return allowedTiers.includes(plan.tier);
}
