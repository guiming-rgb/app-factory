import { createHmac, timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";

const SSO_COOKIE = "sso_exchange";
const SSO_COOKIE_PATH = "/api/enterprise/sso/exchange";

export const ENTERPRISE_SSO_UNAVAILABLE_MESSAGE =
  "企业 SSO 单点登录暂未开放，请使用邮箱或 Google / GitHub 登录";

/** 企业 SSO 默认关闭，须显式设置 ENTERPRISE_SSO_ENABLED=1 才允许进入回调逻辑 */
export function isEnterpriseSsoEnabled(): boolean {
  return process.env.ENTERPRISE_SSO_ENABLED?.trim() === "1";
}

function getSsoStateSecret(): string | null {
  const secret =
    process.env.SSO_STATE_SECRET?.trim() ||
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
    "";
  return secret.length > 0 ? secret : null;
}

function signSsoStatePayload(payloadB64: string, secret: string): string {
  return createHmac("sha256", secret)
    .update(`sso_state:v1:${payloadB64}`)
    .digest("base64url");
}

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

export function encodeSsoStateCookieValue(login: SsoLoginState): string {
  const secret = getSsoStateSecret();
  if (!secret) {
    throw new Error("缺少 SSO_STATE_SECRET（或 SUPABASE_SERVICE_ROLE_KEY），无法签发 sso_state Cookie");
  }
  const payloadB64 = Buffer.from(JSON.stringify(login), "utf8").toString("base64url");
  const sig = signSsoStatePayload(payloadB64, secret);
  return `${payloadB64}.${sig}`;
}

export function setSsoStateCookie(response: NextResponse, login: SsoLoginState): void {
  response.cookies.set(STATE_COOKIE, encodeSsoStateCookieValue(login), stateCookieOptions(600));
}

export function readSsoStateCookie(
  cookies: { get: (name: string) => { value: string } | undefined },
): SsoLoginState | null {
  const raw = cookies.get(STATE_COOKIE)?.value;
  if (!raw) return null;
  const secret = getSsoStateSecret();
  if (!secret) return null;

  const dotIndex = raw.indexOf(".");
  if (dotIndex <= 0 || dotIndex !== raw.lastIndexOf(".")) {
    return null;
  }

  const payloadB64 = raw.slice(0, dotIndex);
  const providedSig = raw.slice(dotIndex + 1);
  if (!payloadB64 || !providedSig) return null;

  const expectedSig = signSsoStatePayload(payloadB64, secret);
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as Partial<SsoLoginState>;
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
