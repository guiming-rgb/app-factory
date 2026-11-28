/**
 * Enterprise SSO API Routes
 *
 * POST /api/enterprise/sso — configure SSO (enterprise admin only)
 * GET  /api/enterprise/sso — get SSO status for workspace
 */

import { NextRequest, NextResponse } from "next/server";
import { getApiUser, unauthorizedResponse } from "@/lib/auth/api-user";
import {
  getSSOConfigSafe,
  disableSSO,
} from "@/lib/enterprise/sso-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ENTERPRISE_SSO_UNAVAILABLE =
  "企业 SSO 单点登录暂未开放，请使用邮箱或 Google / GitHub 登录";

/**
 * Require the caller to be an enterprise admin (workspace owner/admin).
 * Returns the authenticated user or an error response.
 */
async function requireEnterpriseAdmin(workspaceId: string) {
  const user = await getApiUser();
  if (!user) {
    return { ok: false as const, response: unauthorizedResponse() };
  }

  const { getSupabaseAdmin } = await import("@/lib/supabase");
  const supabase = getSupabaseAdmin();
  const { data: membership } = await supabase
    .from("workspace_members")
    .select("role")
    .eq("workspace_id", workspaceId)
    .eq("user_id", user.id)
    .maybeSingle();

  if (!membership || !["owner", "admin"].includes(membership.role)) {
    return {
      ok: false as const,
      response: NextResponse.json(
        { error: "需要企业管理员权限" },
        { status: 403 }
      ),
    };
  }

  return { ok: true as const, user, role: membership.role };
}

/**
 * POST: Configure SSO for a workspace.
 *
 * Body:
 *   workspaceId: string
 *   provider: "saml" | "oidc"
 *   metadataUrl: string
 *   clientId?: string
 *   clientSecret?: string
 *   domain: string
 */
export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as {
      workspaceId?: unknown;
      provider?: unknown;
      metadataUrl?: unknown;
      clientId?: unknown;
      clientSecret?: unknown;
      domain?: unknown;
      action?: unknown;
      enable?: unknown;
    };

    // Handle disable action（允许管理员停用已有历史配置）
    if (body.action === "disable" && body.workspaceId) {
      const wsId = String(body.workspaceId);
      const auth = await requireEnterpriseAdmin(wsId);
      if (!auth.ok) return auth.response;

      await disableSSO(wsId);
      return NextResponse.json({ ok: true, enabled: false });
    }

    // 企业 SSO 尚未接入工厂登录态（Supabase Auth）且缺域名所有权校验，暂不开放配置与启用
    return NextResponse.json(
      { error: ENTERPRISE_SSO_UNAVAILABLE },
      { status: 501 }
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : "配置 SSO 失败";
    console.error("[enterprise:sso] POST error:", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

/**
 * GET: Get SSO configuration for a workspace.
 *
 * Query params:
 *   workspaceId: string  (required)
 *   action?: "login"（暂未开放，返回 501）
 */
export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const workspaceId = searchParams.get("workspaceId");
    const action = searchParams.get("action");

    if (!workspaceId) {
      return NextResponse.json(
        { error: "缺少 workspaceId 参数" },
        { status: 400 }
      );
    }

    // 发起登录入口暂不开放，避免用户走完 IdP 后拿到无法登录工厂的令牌
    if (action === "login") {
      return NextResponse.json(
        { error: ENTERPRISE_SSO_UNAVAILABLE },
        { status: 501 }
      );
    }

    const auth = await requireEnterpriseAdmin(workspaceId);
    if (!auth.ok) return auth.response;

    // Get config (redacted, no client secret)
    const config = await getSSOConfigSafe(workspaceId);
    if (!config) {
      return NextResponse.json({ configured: false });
    }

    return NextResponse.json({ configured: true, config });
  } catch (e) {
    const message = e instanceof Error ? e.message : "获取 SSO 配置失败";
    console.error("[enterprise:sso] GET error:", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
