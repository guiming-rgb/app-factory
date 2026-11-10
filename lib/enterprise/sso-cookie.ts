import { NextResponse } from "next/server";

const SSO_COOKIE = "sso_exchange";
const SSO_COOKIE_PATH = "/api/enterprise/sso/exchange";

function cookieOptions() {
  return {
    httpOnly: true as const,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    maxAge: 120,
    path: SSO_COOKIE_PATH,
  };
}

/** P2: 浏览器 SSO 回调 — token 写入 httpOnly cookie，避免 query 泄露 */
export function buildSsoRedirectResponse(
  token: string,
  appUrl: string,
): NextResponse {
  const redirectUrl = new URL("/login", appUrl);
  redirectUrl.searchParams.set("sso", "pending");
  const response = NextResponse.redirect(redirectUrl.toString());
  response.cookies.set(SSO_COOKIE, token, cookieOptions());
  return response;
}

export function readSsoExchangeCookie(
  cookies: { get: (name: string) => { value: string } | undefined },
): string | null {
  return cookies.get(SSO_COOKIE)?.value ?? null;
}

export function clearSsoExchangeCookie(response: NextResponse): void {
  response.cookies.set(SSO_COOKIE, "", { ...cookieOptions(), maxAge: 0 });
}

/**
 * 发起登录时记下 state、nonce 和工作区，回调时核对：回调只认从本浏览器发起的登录，
 * 工作区也从这里取，不再相信请求里传来的 workspaceId。
 * IdP 用表单 POST 跨站回调，SameSite=Lax 的 cookie 不会带上，所以用 None + Secure
 */
const STATE_COOKIE = "sso_state";
const STATE_COOKIE_PATH = "/api/enterprise/sso/callback";

export type SsoLoginState = { state: string; nonce: string; workspaceId: string };

function stateCookieOptions(maxAge: number) {
  return { httpOnly: true as const, secure: true as const, sameSite: "none" as const, maxAge, path: STATE_COOKIE_PATH };
}

export function setSsoStateCookie(response: NextResponse, login: SsoLoginState): void {
  response.cookies.set(STATE_COOKIE, Buffer.from(JSON.stringify(login), "utf8").toString("base64url"), stateCookieOptions(600));
}

export function readSsoStateCookie(
  cookies: { get: (name: string) => { value: string } | undefined },
): SsoLoginState | null {
  const raw = cookies.get(STATE_COOKIE)?.value;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<SsoLoginState>;
    return typeof parsed.state === "string" && typeof parsed.nonce === "string" && typeof parsed.workspaceId === "string"
      ? { state: parsed.state, nonce: parsed.nonce, workspaceId: parsed.workspaceId }
      : null;
  } catch {
    return null;
  }
}

export function clearSsoStateCookie(response: NextResponse): void {
  response.cookies.set(STATE_COOKIE, "", stateCookieOptions(0));
}
