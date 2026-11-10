/**
 * Enterprise SSO Service
 *
 * SAML / OIDC single sign-on for workspace domains.
 * Uses a stand-alone token model (not Supabase Auth sessions) so SSO works
 * in self-hosted / air-gapped deployments. On the open-source plan the
 * flows are fully functional with any Standards-compliant IdP.
 *
 * Secret encryption uses AES-256-GCM with key derived from
 * ENTERPRISE_ENCRYPTION_KEY env var.
 */

import crypto from "crypto";
import { jwtVerify, createRemoteJWKSet } from "jose";
import { getSupabaseAdmin } from "@/lib/supabase";
import { assertValidConfigureSSOInput } from "./sso-config-validate";
import type { SupabaseClient } from "@supabase/supabase-js";

// ── Types ─────────────────────────────────────────────────────────

export type SSOProvider = "saml" | "oidc";

export type SSOConfig = {
  workspaceId: string;
  provider: SSOProvider;
  metadataUrl: string;
  clientId: string | null;
  clientSecret: string | null;
  domain: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};

export type SAMLConfig = SSOConfig & { provider: "saml" };
export type OIDCConfig = SSOConfig & { provider: "oidc" };

export type SSOCallbackResult = {
  user: {
    id: string;
    email: string;
    name: string | null;
    workspaceId: string;
  };
  token: string;
};

export type ConfigureSSOInput = {
  provider: "saml" | "oidc";
  metadataUrl: string;
  clientId?: string;
  clientSecret?: string;
  domain: string;
};

// ── Encryption ────────────────────────────────────────────────────

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 16;
const TAG_LENGTH = 16;

function getEncryptionKey(): Buffer {
  const raw = process.env.ENTERPRISE_ENCRYPTION_KEY?.trim();
  if (!raw) {
    throw new Error(
      "Missing ENTERPRISE_ENCRYPTION_KEY — set a 32-byte hex string in .env.local"
    );
  }
  // Accept hex (64 chars) or raw 32-byte string
  const bytes = /^[0-9a-f]{64}$/i.test(raw)
    ? Buffer.from(raw, "hex")
    : Buffer.from(raw, "utf8").slice(0, 32);
  if (bytes.length !== 32) {
    // Pad or hash to 32 bytes
    return crypto.createHash("sha256").update(raw).digest();
  }
  return bytes;
}

function encrypt(plaintext: string): string {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  let encrypted = cipher.update(plaintext, "utf8", "hex");
  encrypted += cipher.final("hex");
  const tag = cipher.getAuthTag().toString("hex");
  return `${iv.toString("hex")}:${tag}:${encrypted}`;
}

function decrypt(ciphertext: string): string {
  const key = getEncryptionKey();
  const parts = ciphertext.split(":");
  if (parts.length !== 3) {
    throw new Error("Invalid encrypted payload format");
  }
  const iv = Buffer.from(parts[0], "hex");
  const tag = Buffer.from(parts[1], "hex");
  const encrypted = parts[2];
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);
  let decrypted = decipher.update(encrypted, "hex", "utf8");
  decrypted += decipher.final("utf8");
  return decrypted;
}

// ── Token signing (standalone, not Supabase Auth) ─────────────────

function signSSOToken(payload: Record<string, unknown>): string {
  const secret = process.env.ENTERPRISE_ENCRYPTION_KEY?.trim();
  if (!secret) {
    throw new Error(
      "Missing ENTERPRISE_ENCRYPTION_KEY — required for SSO token signing. Set a 32-byte hex string in .env.local"
    );
  }
  const header = { alg: "HS256", typ: "JWT" };
  const body = {
    ...payload,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 7 * 24 * 3600, // 7 days
  };
  const encode = (o: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(o), "utf8").toString("base64url");
  const h = encode(header);
  const b = encode(body);
  const sig = crypto.createHmac("sha256", secret).update(`${h}.${b}`).digest("base64url");
  return `${h}.${b}.${sig}`;
}

// ── Helpers ───────────────────────────────────────────────────────

function rowToSSOConfig(row: Record<string, unknown>): SSOConfig {
  return {
    workspaceId: String(row.workspace_id),
    provider: row.provider as SSOProvider,
    metadataUrl: String(row.metadata_url),
    clientId: row.client_id ? String(row.client_id) : null,
    clientSecret: row.client_secret_encrypted
      ? decrypt(String(row.client_secret_encrypted))
      : null,
    domain: String(row.domain),
    enabled: Boolean(row.enabled),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function redactSecret(config: SSOConfig): SSOConfig {
  return {
    ...config,
    clientSecret: config.clientSecret ? "••••••••" : null,
  };
}

// ── Public API ────────────────────────────────────────────────────

/**
 * Store or update SSO configuration for a workspace.
 * `clientSecret` is encrypted at rest with AES-256-GCM.
 */
export async function configureSSO(
  workspaceId: string,
  config: ConfigureSSOInput
): Promise<void> {
  assertValidConfigureSSOInput(config);

  const supabase = getSupabaseAdmin();

  const row: Record<string, unknown> = {
    workspace_id: workspaceId,
    provider: config.provider,
    metadata_url: config.metadataUrl,
    domain: config.domain,
    enabled: true,
    updated_at: new Date().toISOString(),
  };

  if (config.clientId) {
    row.client_id = config.clientId;
  }
  if (config.clientSecret) {
    row.client_secret_encrypted = encrypt(config.clientSecret);
  }

  const { error } = await supabase.from("sso_configs").upsert(row, {
    onConflict: "workspace_id",
    ignoreDuplicates: false,
  });

  if (error) {
    throw new Error(`Failed to save SSO config: ${error.message}`);
  }
}

/**
 * Get SSO configuration for a workspace (client secret is decrypted).
 */
export async function getSSOConfig(
  workspaceId: string
): Promise<SSOConfig | null> {
  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from("sso_configs")
    .select("*")
    .eq("workspace_id", workspaceId)
    .maybeSingle();

  if (error) throw new Error(`Failed to get SSO config: ${error.message}`);
  if (!data) return null;

  return rowToSSOConfig(data as Record<string, unknown>);
}

/**
 * Resolve SSO config by domain (used during login flow).
 */
export async function getSSOConfigByDomain(
  domain: string
): Promise<SSOConfig | null> {
  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from("sso_configs")
    .select("*")
    .eq("domain", domain.toLowerCase().trim())
    .maybeSingle();

  if (error) return null;
  if (!data) return null;

  return rowToSSOConfig(data as Record<string, unknown>);
}

/**
 * Generate the IdP redirect URL for initiating SSO login.
 *
 * For SAML: constructs the IdP redirect with encoded RelayState.
 * For OIDC: constructs the authorization code flow URL.
 * Returns the URL clients should redirect users to.
 */
export async function initiateSSOLogin(
  workspaceId: string
): Promise<{ url: string; state: string; nonce: string }> {
  const config = await getSSOConfig(workspaceId);
  if (!config) {
    throw new Error("SSO not configured for this workspace");
  }
  if (!config.enabled) {
    throw new Error("SSO is disabled for this workspace");
  }

  const baseUrl = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";
  const callbackUrl = `${baseUrl}/api/enterprise/sso/callback`;
  const state = crypto.randomUUID();
  // id_token 里必须带回同一个 nonce，防止别处签发的 token 被拿来重放
  const nonce = crypto.randomUUID();

  if (config.provider === "saml") {
    // SAML HTTP-Redirect binding: construct AuthnRequest redirect
    // The metadata_url points to the IdP's SSO endpoint descriptor.
    // For a real IdP you would parse the metadata XML to extract the
    // SSO HTTP-Redirect endpoint. Here we use the metadata_url as the
    // IdP endpoint since many IdPs expose a direct SSO URL there.
    const relayState = Buffer.from(
      JSON.stringify({ workspaceId, state }),
      "utf8"
    ).toString("base64url");
    const params = new URLSearchParams({
      RelayState: relayState,
      // In production, generate a signed SAMLRequest per the SAML spec.
      // The IdP's metadata XML at config.metadataUrl contains the
      // AssertionConsumerService URL and the IdP's certificate.
    });
    return { url: `${config.metadataUrl}?${params.toString()}`, state, nonce };
  }

  // OIDC：回调只处理表单 POST 回来的 id_token，所以请求 id_token + form_post
  // （以前请求的是 code，但回调从不拿 code 换 token，真实 IdP 下这条路走不通）
  const params = new URLSearchParams({
    response_type: "id_token",
    response_mode: "form_post",
    client_id: config.clientId || "",
    redirect_uri: callbackUrl,
    scope: "openid email profile",
    state,
    nonce,
  });
  // OIDC metadata URL typically points to the discovery endpoint.
  // The authorization endpoint is derived from it (or configured directly).
  // For a well-known OIDC provider, metadataUrl would be
  // https://provider.com/.well-known/openid-configuration
  // Here we use it as the authorization endpoint directly, or strip
  // the well-known suffix.
  const authUrl = config.metadataUrl.replace(
    "/.well-known/openid-configuration",
    "/authorize"
  );
  return { url: `${authUrl}?${params.toString()}`, state, nonce };
}

/**
 * Handle SSO callback (called by the IdP after authentication).
 *
 * @param workspaceId - Workspace the user is authenticating for
 * @param idToken - OIDC ID token verified against the configured IdP
 */
export async function handleSSOCallback(
  workspaceId: string,
  idToken: string,
  nonce: string,
): Promise<SSOCallbackResult> {
  const config = await getSSOConfig(workspaceId);
  if (!config) {
    throw new Error("SSO not configured for this workspace");
  }
  if (!config.enabled) {
    throw new Error("SSO is disabled for this workspace");
  }
  if (config.provider !== "oidc") {
    throw new Error(
      "SAML callback verification is not implemented; refusing unverified response"
    );
  }

  const claims = await verifyAndDecodeIdToken(idToken, config);
  if (!nonce || claims.nonce !== nonce) {
    throw new Error("SSO callback: id_token nonce does not match this login");
  }
  const email = typeof claims.email === "string"
    ? claims.email.toLowerCase().trim()
    : "";
  const name = typeof claims.name === "string" ? claims.name : null;

  if (!email || !email.includes("@") || claims.email_verified !== true) {
    throw new Error("SSO callback: verified email claim is required");
  }
  const emailDomain = email.slice(email.lastIndexOf("@") + 1);
  if (emailDomain !== config.domain.toLowerCase().trim()) {
    throw new Error("SSO callback: email domain does not match workspace SSO domain");
  }

  // Upsert a local user record
  const supabase = getSupabaseAdmin();
  const userId = await upsertSSOUser(supabase, email, name, workspaceId);

  const token = signSSOToken({ sub: userId, email, workspaceId });

  return {
    user: { id: userId, email, name, workspaceId },
    token,
  };
}

/**
 * Disable SSO for a workspace.
 */
export async function disableSSO(workspaceId: string): Promise<void> {
  const supabase = getSupabaseAdmin();
  const { error } = await supabase
    .from("sso_configs")
    .update({ enabled: false, updated_at: new Date().toISOString() })
    .eq("workspace_id", workspaceId);

  if (error) {
    throw new Error(`Failed to disable SSO: ${error.message}`);
  }
}

/**
 * Get redacted SSO config (no client secret exposed).
 */
export async function getSSOConfigSafe(
  workspaceId: string
): Promise<SSOConfig | null> {
  const config = await getSSOConfig(workspaceId);
  if (!config) return null;
  return redactSecret(config);
}

// ── Internal ──────────────────────────────────────────────────────

async function upsertSSOUser(
  supabase: SupabaseClient,
  email: string,
  name: string | null,
  workspaceId: string
): Promise<string> {
  // Check if a user with this email already has an SSO link
  const { data: existing } = await supabase
    .from("sso_users")
    .select("user_id, display_name, workspace_id")
    .eq("email", email.toLowerCase().trim())
    .maybeSingle();

  // 一个邮箱只属于一个工作区的 SSO：别的工作区（可能是冒领了同一个域名）拿不到这个用户
  if (existing && existing.workspace_id && String(existing.workspace_id) !== workspaceId) {
    throw new Error("SSO callback: this email is linked to another workspace");
  }

  if (existing) {
    // Update display_name if name changed
    if (name && existing.display_name !== name) {
      await supabase
        .from("sso_users")
        .update({ display_name: name, updated_at: new Date().toISOString() })
        .eq("email", email.toLowerCase().trim());
    }
    return String(existing.user_id);
  }

  // Create new user
  const userId = crypto.randomUUID();
  const { error: userError } = await supabase
    .from("sso_users")
    .insert({
      user_id: userId,
      email: email.toLowerCase().trim(),
      display_name: name,
      workspace_id: workspaceId,
    });

  if (userError) {
    throw new Error(`Failed to create SSO user: ${userError.message}`);
  }

  // Also ensure they are a workspace member
  const { error: memberError } = await supabase
    .from("workspace_members")
    .upsert({
      workspace_id: workspaceId,
      user_id: userId,
      role: "editor",
    }, { onConflict: "workspace_id,user_id", ignoreDuplicates: true })
    .select("id")
    .maybeSingle();

  if (memberError) {
    console.warn("[sso] workspace_members insert warning:", memberError.message);
  }

  return userId;
}

/**
 * Verify and decode a JWT ID token from an OIDC provider.
 *
 * Uses the jose library for proper cryptographic signature verification.
 * Supports RS256/ES256 (via JWKS) and HS256 (via client_secret).
 *
 * @param token - The raw JWT token string
 * @param config - SSO configuration with client secret and metadata URL
 * @returns Verified claims from the token
 */
export async function verifyAndDecodeIdToken(
  token: string,
  config: SSOConfig
): Promise<Record<string, unknown>> {
  if (config.provider === "oidc") {
    // OIDC: try JWKS first, fall back to client_secret for HS256
    try {
      const jwksUrl = config.metadataUrl.replace(
        "/.well-known/openid-configuration",
        "/jwks"
      );
      const issuer = config.metadataUrl
        .replace("/.well-known/openid-configuration", "")
        .replace(/\/$/, "");
      const JWKS = createRemoteJWKSet(new URL(jwksUrl));
      const { payload } = await jwtVerify(token, JWKS, {
        issuer,
        audience: config.clientId || undefined,
      });
      return payload as Record<string, unknown>;
    } catch (jwksError) {
      if (!config.clientSecret) throw jwksError;
      // Fallback: try HS256 with client_secret（同样核对签发方和受众）
      const secretBytes = new TextEncoder().encode(config.clientSecret);
      const issuer = config.metadataUrl
        .replace("/.well-known/openid-configuration", "")
        .replace(/\/$/, "");
      const { payload } = await jwtVerify(token, secretBytes, {
        algorithms: ["HS256"],
        issuer,
        audience: config.clientId || undefined,
      });
      return payload as Record<string, unknown>;
    }
  }

  // For SAML or providers without OIDC, use the ENTERPRISE_ENCRYPTION_KEY
  const secret = process.env.ENTERPRISE_ENCRYPTION_KEY?.trim();
  if (!secret) {
    throw new Error(
      "Cannot verify JWT: ENTERPRISE_ENCRYPTION_KEY is not configured"
    );
  }
  const secretBytes = new TextEncoder().encode(secret);
  const { payload } = await jwtVerify(token, secretBytes, {
    algorithms: ["HS256"],
  });
  return payload as Record<string, unknown>;
}

// ── DEPRECATED — removed in P0 security fix ─────────────────────────
// decodeJWTUnsafe was replaced by verifyAndDecodeIdToken above.
// This stub exists so existing imports don't break; it always throws.
/** @deprecated Use verifyAndDecodeIdToken instead */
function decodeJWTUnsafe(_token: string): Record<string, unknown> {
  throw new Error(
    "decodeJWTUnsafe has been removed for security reasons. " +
    "Use verifyAndDecodeIdToken(token, config) instead."
  );
}
