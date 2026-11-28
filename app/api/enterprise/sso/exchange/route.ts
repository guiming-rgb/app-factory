import { NextResponse } from "next/server";
import { clearSsoExchangeCookie } from "@/lib/enterprise/sso-cookie";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ENTERPRISE_SSO_UNAVAILABLE =
  "企业 SSO 单点登录暂未开放，请使用邮箱或 Google / GitHub 登录";

/**
 * POST /api/enterprise/sso/exchange
 *
 * 企业 SSO 尚未接入工厂登录态（Supabase Auth），暂不开放。
 * 无论是否存在历史 cookie，一律清除并明确返回 501，避免前端拿到无法登录工厂的无效令牌。
 */
export async function POST() {
  const response = NextResponse.json(
    { error: ENTERPRISE_SSO_UNAVAILABLE },
    { status: 501 }
  );
  clearSsoExchangeCookie(response);
  return response;
}
