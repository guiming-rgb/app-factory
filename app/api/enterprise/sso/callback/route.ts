/**
 * Enterprise SSO Callback
 *
 * POST /api/enterprise/sso/callback
 *
 * Handles the IdP callback after a SAML or OIDC authentication flow.
 * Expects:
 *   - workspaceId: the workspace the user is authenticating for
 *   - id_token: cryptographically verified OIDC identity token
 *   - RelayState (optional): base64-encoded JSON with workspace info
 *
 * Returns a JWT token and user info on success.
 */

import { NextRequest, NextResponse } from "next/server";
import { handleSSOCallback } from "@/lib/enterprise/sso-service";
import { buildSsoRedirectResponse } from "@/lib/enterprise/sso-cookie";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST: Handle SSO callback from identity provider.
 *
 * Accepts both JSON body and form-encoded POST (standard OIDC callback).
 *
 * JSON body:
 *   { workspaceId: string, id_token: string }
 *
 * Form-encoded (OIDC standard):
 *   id_token: string
 *   state: string (JSON-encoded workspace info)
 */
export async function POST(req: NextRequest) {
  try {
    const contentType = req.headers.get("content-type") || "";

    let workspaceId: string;
    let idToken: string;

    if (contentType.includes("application/x-www-form-urlencoded")) {
      // OIDC form_post response. SAML remains fail-closed until assertion
      // signature validation is implemented.
      const formData = await req.formData();
      idToken = String(formData.get("id_token") || "");

      // Extract state/RelayState
      const stateRaw = String(
        formData.get("state") || formData.get("RelayState") || ""
      );

      try {
        const decoded = JSON.parse(
          Buffer.from(stateRaw, "base64url").toString("utf8")
        );
        workspaceId = decoded.workspaceId || decoded.workspace_id || "";
      } catch {
        workspaceId = stateRaw;
      }
    } else {
      // JSON body
      const body = (await req.json()) as Record<string, unknown>;
      workspaceId = String(body.workspaceId || "");
      idToken = String(body.id_token || "");
    }

    if (!workspaceId || !idToken) {
      return NextResponse.json(
        { error: "缺少必要参数: workspaceId, id_token" },
        { status: 400 }
      );
    }

    const result = await handleSSOCallback(workspaceId, idToken);

    const wantsRedirect = req.headers.get("accept")?.includes("text/html");
    if (wantsRedirect) {
      const appUrl = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";
      return buildSsoRedirectResponse(result.token, appUrl);
    }

    return NextResponse.json({
      ok: true,
      user: result.user,
      token: result.token,
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : "SSO 登录失败";
    console.error("[enterprise:sso:callback] POST error:", message);
    return NextResponse.json({ error: message }, { status: 401 });
  }
}

/**
 * GET: Handle SAML HTTP-Redirect binding (GET-based callback).
 *
 * Query params:
 *   workspaceId: string (from state)
 *   id_token: string
 */
export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const idToken = searchParams.get("id_token") || "";
    const stateRaw = searchParams.get("state") || searchParams.get("RelayState") || "";

    let workspaceId: string;

    try {
      const decoded = JSON.parse(
        Buffer.from(stateRaw, "base64url").toString("utf8")
      );
      workspaceId = decoded.workspaceId || decoded.workspace_id || "";
    } catch {
      workspaceId = stateRaw;
    }

    if (!workspaceId || !idToken) {
      return NextResponse.json(
        { error: "Invalid callback: missing workspaceId or id_token" },
        { status: 400 }
      );
    }

    const result = await handleSSOCallback(workspaceId, idToken);

    const appUrl = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";
    return buildSsoRedirectResponse(result.token, appUrl);
  } catch (e) {
    const message = e instanceof Error ? e.message : "SSO 登录失败";
    console.error("[enterprise:sso:callback] GET error:", message);
    return NextResponse.redirect(
      `${process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000"}/login?error=sso_failed`
    );
  }
}
