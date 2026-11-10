// ============================================================
// POST /api/billing/subscribe — 创建 Stripe Checkout Session
//
// 请求体:
//   {
//     planId: string,       // "free" | "pro" | "enterprise"
//     workspaceId: string,
//     interval?: "monthly" | "yearly"  (默认 monthly)
//     successUrl?: string,
//     cancelUrl?: string
//   }
//
// 返回:
//   { checkoutUrl: string, subscriptionId: string }
//
// Free 方案返回空 checkoutUrl（无需付款）。
// ============================================================

import { NextRequest, NextResponse } from "next/server";
import { requireWorkspaceMember } from "@/lib/auth/require-workspace-member";
import { validateBillingRedirectUrl } from "@/lib/billing/validate-billing-url";
import { createSubscription } from "@/lib/billing/subscription-service";
import { createComponentLogger } from "@/lib/logger";

export const runtime = "nodejs";

const log = createComponentLogger("billing-api");

interface SubscribeRequestBody {
  planId: string;
  workspaceId: string;
  interval?: "monthly" | "yearly";
  successUrl?: string;
  cancelUrl?: string;
}

export async function POST(req: NextRequest) {
  try {
    const body: SubscribeRequestBody = await req.json();

    // ── 参数校验 ──
    if (!body.workspaceId || typeof body.workspaceId !== "string") {
      return NextResponse.json(
        { error: "workspaceId is required" },
        { status: 400 },
      );
    }

    if (!body.planId || typeof body.planId !== "string") {
      return NextResponse.json(
        { error: "planId is required" },
        { status: 400 },
      );
    }

    const validPlans = ["free", "pro", "enterprise"];
    if (!validPlans.includes(body.planId)) {
      return NextResponse.json(
        { error: `Invalid planId. Must be one of: ${validPlans.join(", ")}` },
        { status: 400 },
      );
    }

    const interval = body.interval ?? "monthly";
    if (!["monthly", "yearly"].includes(interval)) {
      return NextResponse.json(
        { error: "interval must be 'monthly' or 'yearly'" },
        { status: 400 },
      );
    }

    const auth = await requireWorkspaceMember(body.workspaceId, {
      requireAdminRole: true,
    });
    if (!auth.ok) return auth.response;

    let successUrl: string | undefined;
    if (body.successUrl !== undefined) {
      const validated = validateBillingRedirectUrl(body.successUrl, "successUrl");
      if (!validated.ok) {
        return NextResponse.json({ error: validated.error }, { status: 400 });
      }
      successUrl = validated.url;
    }

    let cancelUrl: string | undefined;
    if (body.cancelUrl !== undefined) {
      const validated = validateBillingRedirectUrl(body.cancelUrl, "cancelUrl");
      if (!validated.ok) {
        return NextResponse.json({ error: validated.error }, { status: 400 });
      }
      cancelUrl = validated.url;
    }

    // ── 创建订阅 ──
    const result = await createSubscription(
      body.workspaceId,
      body.planId,
      interval,
      {
        successUrl,
        cancelUrl,
      },
    );

    log.info(
      {
        workspaceId: body.workspaceId,
        planId: body.planId,
        interval,
        hasCheckoutUrl: !!result.checkoutUrl,
      },
      "[billing] Subscription created",
    );

    return NextResponse.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    log.error({ error: message }, "[billing] Failed to create subscription");

    if (message.includes("already has an active subscription")) {
      return NextResponse.json(
        { error: "工作区已有生效中的付费订阅，请在账单页更改套餐或管理订阅" },
        { status: 409 },
      );
    }

    // 区分预期错误和意外错误
    if (
      message.includes("not found") ||
      message.includes("Invalid plan") ||
      message.includes("requires createSubscription")
    ) {
      return NextResponse.json({ error: message }, { status: 400 });
    }

    return NextResponse.json(
      { error: "Failed to create subscription" },
      { status: 500 },
    );
  }
}
