// ============================================================
// 发票与 Webhook 处理模块
//
// 从 lib/billing/subscription-service.ts 拆分（P2-13）。
// 依赖：subscriptions.ts, pricing.ts
// ============================================================

import { getSupabaseAdmin } from "@/lib/supabase";
import { createComponentLogger } from "@/lib/logger";
import Stripe from "stripe";
import {
  ENDED_SUBSCRIPTION_STATUSES,
  getSubscription,
  syncOwnerTier,
} from "./subscriptions";
import { HARDCODED_PLANS, getStripePriceId, type BillingInterval } from "./pricing";

const log = createComponentLogger("billing:invoicing");

let _stripe: Stripe | null = null;
function getStripe(): Stripe {
  if (_stripe) return _stripe;
  const key = process.env.STRIPE_SECRET_KEY?.trim();
  if (!key) throw new Error("STRIPE_SECRET_KEY 未配置");
  _stripe = new Stripe(key, { apiVersion: "2025-06-16.acacia" as any });
  return _stripe;
}
function isStripeConfigured(): boolean { return !!process.env.STRIPE_SECRET_KEY?.trim(); }

function assertSupabaseWrite(
  operation: string,
  error: { message: string } | null,
): void {
  if (error) {
    throw new Error(`${operation}失败：${error.message}`);
  }
}

// ── Webhook Event Handlers ─────────────────────────────────────

/** 表里允许的状态；Stripe 新出的状态（如 paused）按未付款处理，不给付费额度 */
const STATUS_VALUES = new Set(["active", "past_due", "canceled", "trialing", "incomplete", "incomplete_expired", "unpaid"]);

function toIso(seconds: unknown): string | null {
  return typeof seconds === "number" && seconds > 0 ? new Date(seconds * 1000).toISOString() : null;
}

/** 计费周期：新版 Stripe API 挪到了订阅项上，两处都看 */
function periodOf(subscription: any, key: "current_period_start" | "current_period_end"): string | null {
  return toIso(subscription?.[key] ?? subscription?.items?.data?.[0]?.[key]);
}

/** 发票对应的订阅：旧版 API 在 invoice.subscription，新版在 parent.subscription_details.subscription */
function invoiceSubscriptionId(invoice: any): string | null {
  const id = invoice?.subscription ?? invoice?.parent?.subscription_details?.subscription;
  return typeof id === "string" ? id : id?.id ?? null;
}

/** 按价格认套餐；认不出返回 null */
function planFromPrice(subscription: any): string | null {
  const priceId = subscription?.items?.data?.[0]?.price?.id;
  if (!priceId) return null;
  const intervals: BillingInterval[] = ["monthly", "yearly"];
  for (const plan of HARDCODED_PLANS) {
    for (const interval of intervals) {
      if (getStripePriceId(plan.id, interval) === priceId) return plan.id;
    }
  }
  return null;
}

/**
 * 以 Stripe 上的最新状态为准同步本地订阅。每个订阅、发票事件都回源取一次：
 * 乱序或重试送来的旧快照不会把新状态改回去（以前取消后会被旧的 updated 事件改回 active）；
 * 取不到订阅就抛错，事件保持未处理，Stripe 会重试（以前默认写成 active，或匹配 0 行也标记已处理）
 */
async function syncSubscription(subscriptionId: string, fallbackWorkspaceId?: string): Promise<void> {
  const stripeSub = (await getStripe().subscriptions.retrieve(subscriptionId)) as any;
  const workspaceId: string | undefined = stripeSub.metadata?.workspace_id ?? fallbackWorkspaceId;
  const status = STATUS_VALUES.has(stripeSub.status) ? stripeSub.status as string : "unpaid";
  const ended = status === "canceled" || status === "incomplete_expired";
  const matchedPlan = planFromPrice(stripeSub);
  if (!ended && !matchedPlan && stripeSub?.items?.data?.[0]?.price?.id) {
    log.warn(
      {
        subscriptionId,
        workspaceId,
        priceId: stripeSub.items.data[0].price.id,
        metadataPlanId: stripeSub.metadata?.plan_id,
      },
      "[billing] Stripe price_id 未匹配任何已知套餐配置，回退 metadata.plan_id",
    );
  }
  const values = {
    status,
    plan_id: ended ? "free" : matchedPlan ?? stripeSub.metadata?.plan_id ?? "pro",
    stripe_subscription_id: subscriptionId,
    stripe_customer_id: typeof stripeSub.customer === "string" ? stripeSub.customer : stripeSub.customer?.id ?? null,
    current_period_start: periodOf(stripeSub, "current_period_start"),
    current_period_end: periodOf(stripeSub, "current_period_end"),
    cancel_at: toIso(stripeSub.cancel_at),
    updated_at: new Date().toISOString(),
  };
  const supabase = getSupabaseAdmin();

  if (!workspaceId) {
    // 本工厂建的订阅都带 workspace_id；没有的只能按订阅 ID 找，找不到就不是本站的订阅
    const { data, error } = await supabase.from("workspace_subscriptions").update(values).eq("stripe_subscription_id", subscriptionId).select("workspace_id");
    assertSupabaseWrite("更新订阅状态", error);
    if (!data || data.length === 0) {
      log.warn({ subscriptionId }, "[billing] 订阅不属于任何工作区，跳过");
      return;
    }
    await syncOwnerTier(String(data[0].workspace_id));
    return;
  }

  const { data: local, error: readError } = await supabase.from("workspace_subscriptions")
    .select("stripe_subscription_id, status").eq("workspace_id", workspaceId).maybeSingle();
  assertSupabaseWrite("读取本地订阅", readError);
  const linked = local?.stripe_subscription_id as string | null | undefined;
  if (linked && linked !== subscriptionId) {
    // 迟到的旧订阅终态事件（canceled / incomplete_expired）：绝不覆盖当前关联订阅
    if (ENDED_SUBSCRIPTION_STATUSES.has(status)) {
      log.warn({ workspaceId, subscriptionId, linked, status }, "[billing] 忽略不是当前关联的已结束订阅");
      return;
    }
    // 传入新订阅处于非终态（含 active/trialing/past_due 以及异步支付的 incomplete/unpaid）：
    // 若本地旧 linked 尚未进入终态，则回源核对 Stripe 旧订阅实时状态；
    // 旧订阅已终态（或 404 不存在）则放行新订阅接管，旧订阅仍未终结则抛错拒绝静默忽略。
    const localLinkedEnded = ENDED_SUBSCRIPTION_STATUSES.has(String(local?.status ?? ""));
    if (!localLinkedEnded) {
      let linkedNonTerminal = true;
      try {
        const linkedSub = (await getStripe().subscriptions.retrieve(linked)) as any;
        const linkedStatus = STATUS_VALUES.has(linkedSub?.status) ? String(linkedSub.status) : "unpaid";
        linkedNonTerminal = !ENDED_SUBSCRIPTION_STATUSES.has(linkedStatus);
      } catch (err: any) {
        const isNotFound = err?.statusCode === 404 || err?.code === "resource_missing";
        if (isNotFound) {
          linkedNonTerminal = false;
        } else {
          throw err;
        }
      }
      if (linkedNonTerminal) {
        log.error(
          { workspaceId, subscriptionId, linked, status },
          "[billing] CRITICAL: 检测到同一工作区在 Stripe 同时存在两份未终结订阅，拒绝静默忽略",
        );
        throw new Error(
          `[billing] Concurrent active Stripe subscriptions detected for workspace ${workspaceId}: linked=${linked}, incoming=${subscriptionId}`,
        );
      }
      log.info(
        { workspaceId, subscriptionId, previousLinked: linked, status },
        "[billing] 回源确认旧订阅已在 Stripe 终结，允许新订阅接管",
      );
    }
  }
  const { error } = await supabase.from("workspace_subscriptions").upsert({ workspace_id: workspaceId, ...values }, { onConflict: "workspace_id" });
  assertSupabaseWrite("写入订阅状态", error);
  await syncOwnerTier(workspaceId);
  log.info({ workspaceId, subscriptionId, status, planId: values.plan_id }, "[billing] Subscription synced");
}

async function handleCheckoutCompleted(session: Stripe.Checkout.Session): Promise<void> {
  const raw = session as any;
  const workspaceId = raw.metadata?.workspace_id;
  const subId = typeof raw.subscription === "string" ? raw.subscription : raw.subscription?.id;
  if (!workspaceId || !subId) { log.warn({ sessionId: raw.id }, "Checkout without workspace_id/subscription"); return; }
  await syncSubscription(subId, workspaceId);
}

// ── Public API ─────────────────────────────────────────────────

export async function handleStripeWebhook(rawBody: string, sig: string): Promise<{ received: boolean; eventType: string }> {
  const stripe = getStripe();
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
  if (!webhookSecret) throw new Error("STRIPE_WEBHOOK_SECRET not configured");
  const event = stripe.webhooks.constructEvent(rawBody, sig, webhookSecret);
  const supabase = getSupabaseAdmin();
  const { data: existingEvent, error: readEventError } = await supabase.from("stripe_events").select("id, processed").eq("stripe_event_id", event.id).maybeSingle();
  if (readEventError) throw new Error(`读取 Stripe 事件失败：${readEventError.message}`);
  if (existingEvent?.processed) return { received: true, eventType: event.type };
  // ✅ ignoreDuplicates 防止并发时重置 processed 为 false
  const { error: insertEventError } = await supabase.from("stripe_events").upsert(
    { stripe_event_id: event.id, event_type: event.type, payload: event as unknown as Record<string, unknown>, processed: false },
    { onConflict: "stripe_event_id", ignoreDuplicates: true }
  );
  assertSupabaseWrite("登记 Stripe 事件", insertEventError);
  try {
    switch (event.type) {
      case "checkout.session.completed": await handleCheckoutCompleted(event.data.object as Stripe.Checkout.Session); break;
      case "invoice.paid":
      case "invoice.payment_failed": {
        const subscriptionId = invoiceSubscriptionId(event.data.object);
        if (subscriptionId) await syncSubscription(subscriptionId);
        break;
      }
      case "customer.subscription.deleted":
      case "customer.subscription.updated": await syncSubscription((event.data.object as Stripe.Subscription).id); break;
      default: log.debug({ eventType: event.type }, "Unhandled webhook event");
    }
    const { error: markProcessedError } = await supabase.from("stripe_events").update({ processed: true }).eq("stripe_event_id", event.id);
    assertSupabaseWrite("标记 Stripe 事件已处理", markProcessedError);
    return { received: true, eventType: event.type };
  } catch (error) { log.error({ eventType: event.type, error }, "Webhook handler error"); throw error; }
}

export async function createPortalSession(workspaceId: string, returnUrl: string): Promise<string> {
  if (!isStripeConfigured()) throw new Error("Stripe is not configured");
  const sub = await getSubscription(workspaceId, { throwOnError: true });
  if (!sub?.stripeCustomerId) throw new Error("No Stripe customer found for this workspace");
  const session = await getStripe().billingPortal.sessions.create({ customer: sub.stripeCustomerId, return_url: returnUrl });
  return session.url;
}
