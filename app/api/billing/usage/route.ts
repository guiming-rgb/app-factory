// ============================================================
// GET|POST /api/billing/usage — 用量管理端点
//
// GET  — 获取工作空间的当前用量统计
//   Query: ?workspaceId=<uuid>
//   Response:
//     {
//       workspaceId, month, codegenCount, storageBytes, memberCount,
//       limits: { codegenPerMonth, storageMB, members },
//       planId, tier
//     }
//
// POST — 记录用量事件（内部端点，由 codegen pipeline 等调用）
//   Body: { workspaceId, metric: "codegen"|"storage"|"members", amount?: number }
//   Response: { received: true }
// ============================================================

import { timingSafeEqual } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth/require-admin";
import { requireWorkspaceMember } from "@/lib/auth/require-workspace-member";
import {
  getUsageReport,
  recordUsage,
  getSubscription,
  getPlanById,
  effectivePlanId,
  type UsageMetric,
} from "@/lib/billing/subscription-service";
import { MAX_USAGE_AMOUNT } from "@/lib/billing/usage";
import { createComponentLogger } from "@/lib/logger";

export const runtime = "nodejs";

const log = createComponentLogger("billing-usage");
const MONTH_PARAM_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function hasValidInternalUsageSecret(req: NextRequest): boolean {
  const configured = process.env.BILLING_USAGE_INTERNAL_SECRET?.trim();
  const provided = req.headers.get("x-internal-usage-secret")?.trim() ?? "";
  if (!configured || !provided) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(configured, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// ============================================================
// GET — 用量查询
// ============================================================

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const workspaceId = searchParams.get("workspaceId");
    const month = searchParams.get("month") ?? undefined;

    if (!workspaceId) {
      return NextResponse.json(
        { error: "workspaceId query parameter is required" },
        { status: 400 },
      );
    }

    if (month !== undefined && !MONTH_PARAM_RE.test(month)) {
      return NextResponse.json(
        { error: "Invalid month format. Expected YYYY-MM" },
        { status: 400 },
      );
    }

    const auth = await requireWorkspaceMember(workspaceId);
    if (!auth.ok) return auth.response;

    const [report, subscription] = await Promise.all([
      getUsageReport(workspaceId, month),
      getSubscription(workspaceId),
    ]);

    // 未付款、已取消的订阅按免费显示和计算额度
    const planId = effectivePlanId(subscription);
    const plan = getPlanById(planId);

    return NextResponse.json({
      ...report,
      planId,
      subscriptionStatus: subscription?.status ?? "active",
      tier: plan?.tier ?? "free",
      limits: plan?.limits ?? {
        projects: 3,
        codegenPerMonth: 10,
        storageMB: 100,
        members: 1,
      },
    });
  } catch (error) {
    log.error({ error }, "[billing/usage] GET failed");
    return NextResponse.json(
      { error: "Failed to fetch usage data" },
      { status: 500 },
    );
  }
}

// ============================================================
// POST — 记录用量
// ============================================================

interface UsageRecordBody {
  workspaceId: string;
  metric: UsageMetric;
  amount?: number;
}

export async function POST(req: NextRequest) {
  try {
    const body: UsageRecordBody = await req.json();

    // ── 参数校验 ──
    if (!body.workspaceId || typeof body.workspaceId !== "string") {
      return NextResponse.json(
        { error: "workspaceId is required" },
        { status: 400 },
      );
    }

    const validMetrics: UsageMetric[] = ["codegen", "storage", "members"];
    if (!body.metric || !validMetrics.includes(body.metric)) {
      return NextResponse.json(
        {
          error: `Invalid metric. Must be one of: ${validMetrics.join(", ")}`,
        },
        { status: 400 },
      );
    }

    const amount = body.amount === undefined ? 1 : body.amount;
    if (
      typeof amount !== "number" ||
      !Number.isSafeInteger(amount) ||
      amount <= 0 ||
      amount > MAX_USAGE_AMOUNT
    ) {
      return NextResponse.json(
        { error: `amount must be an integer between 1 and ${MAX_USAGE_AMOUNT}` },
        { status: 400 },
      );
    }

    if (!hasValidInternalUsageSecret(req)) {
      const auth = await requireWorkspaceMember(body.workspaceId, {
        requireAdminRole: true,
      });
      if (!auth.ok) return auth.response;

      // 内部用量写入端点禁止普通工作区管理员通过公网灌入虚假用量行，仅放行平台管理员或内部密钥调用方
      const adminAuth = await requireAdmin();
      if (!adminAuth.ok) return adminAuth.response;
    }

    // ── 记录用量 ──
    await recordUsage(body.workspaceId, body.metric, amount);

    log.debug(
      { workspaceId: body.workspaceId, metric: body.metric, amount },
      "[billing/usage] Usage recorded",
    );

    return NextResponse.json({ received: true });
  } catch (error) {
    log.error({ error }, "[billing/usage] POST failed");
    return NextResponse.json(
      { error: "Failed to record usage" },
      { status: 500 },
    );
  }
}
