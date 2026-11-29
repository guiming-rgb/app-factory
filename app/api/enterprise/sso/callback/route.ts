/**
 * Enterprise SSO Callback
 *
 * POST /api/enterprise/sso/callback
 *
 * IdP 认证后回调（OIDC form_post，或 JSON）。需要：
 *   - id_token：IdP 签发、带本次登录 nonce 的身份令牌
 *   - state：发起登录时下发的随机值，要和本浏览器 sso_state cookie 里的一致
 *
 * 工作区取自发起登录时写下的 cookie，不再相信请求里传来的 workspaceId：
 * 以前 state 就是工作区 ID，任何人都能拿自己 IdP 签的 token 直接调回调（登录 CSRF）。
 *
 * Returns a JWT token and user info on success.
 */

import { NextRequest, NextResponse } from "next/server";
import { handleSSOCallback } from "@/lib/enterprise/sso-service";
import {
  ENTERPRISE_SSO_UNAVAILABLE_MESSAGE,
  buildSsoRedirectResponse,
  clearSsoExchangeCookie,
  clearSsoStateCookie,
  isEnterpriseSsoEnabled,
  readSsoStateCookie,
} from "@/lib/enterprise/sso-cookie";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const STALE_LOGIN = "SSO 登录已过期或不是从本站发起，请重新登录";

function ssoDisabledResponse(): NextResponse {
  const response = NextResponse.json(
    { error: ENTERPRISE_SSO_UNAVAILABLE_MESSAGE },
    { status: 501 },
  );
  clearSsoStateCookie(response);
  clearSsoExchangeCookie(response);
  return response;
}

/**
 * POST: Handle SSO callback from identity provider.
 *
 * Form-encoded (OIDC form_post): id_token, state
 * JSON body: { id_token: string, state: string }
 */
export async function POST(req: NextRequest) {
  if (!isEnterpriseSsoEnabled()) {
    return ssoDisabledResponse();
  }

  try {
    const contentType = req.headers.get("content-type") || "";
    let idToken: string;
    let state: string;

    if (contentType.includes("application/x-www-form-urlencoded")) {
      // SAML remains fail-closed until assertion signature validation is implemented.
      const formData = await req.formData();
      idToken = String(formData.get("id_token") || "");
      state = String(formData.get("state") || formData.get("RelayState") || "");
    } else {
      const body = (await req.json()) as Record<string, unknown>;
      idToken = String(body.id_token || "");
      state = String(body.state || "");
    }

    if (!idToken) {
      return NextResponse.json(
        { error: "缺少必要参数: id_token" },
        { status: 400 }
      );
    }

    const login = readSsoStateCookie(req.cookies);
    if (!login || !state || state !== login.state) {
      const response = NextResponse.json({ error: STALE_LOGIN }, { status: 401 });
      clearSsoStateCookie(response);
      return response;
    }

    const result = await handleSSOCallback(login.workspaceId, idToken, login.nonce);

    const wantsRedirect = req.headers.get("accept")?.includes("text/html");
    const response = wantsRedirect
      ? buildSsoRedirectResponse(result.token, process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000")
      : NextResponse.json({ ok: true, user: result.user, token: result.token });
    // state 只能用一次
    clearSsoStateCookie(response);
    return response;
  } catch (e) {
    const message = e instanceof Error ? e.message : "SSO 登录失败";
    console.error("[enterprise:sso:callback] POST error:", message);
    const response = NextResponse.json({ error: message }, { status: 401 });
    clearSsoStateCookie(response);
    return response;
  }
}

/**
 * GET: query 方式回调（id_token、state 在查询串里）。
 */
export async function GET(req: NextRequest) {
  if (!isEnterpriseSsoEnabled()) {
    return ssoDisabledResponse();
  }

  const failed = () => {
    const response = NextResponse.redirect(
      `${process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000"}/login?error=sso_failed`
    );
    clearSsoStateCookie(response);
    return response;
  };
  try {
    const { searchParams } = new URL(req.url);
    const idToken = searchParams.get("id_token") || "";
    const state = searchParams.get("state") || searchParams.get("RelayState") || "";

    if (!idToken) {
      return NextResponse.json(
        { error: "Invalid callback: missing id_token" },
        { status: 400 }
      );
    }

    const login = readSsoStateCookie(req.cookies);
    if (!login || !state || state !== login.state) {
      console.error("[enterprise:sso:callback] GET error:", STALE_LOGIN);
      return failed();
    }

    const result = await handleSSOCallback(login.workspaceId, idToken, login.nonce);

    const appUrl = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";
    const response = buildSsoRedirectResponse(result.token, appUrl);
    clearSsoStateCookie(response);
    return response;
  } catch (e) {
    const message = e instanceof Error ? e.message : "SSO 登录失败";
    console.error("[enterprise:sso:callback] GET error:", message);
    return failed();
  }
}
