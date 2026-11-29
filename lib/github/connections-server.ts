import { createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto";

import { getSupabaseAdmin } from "@/lib/supabase";

/** GitHub OAuth Token 应用层 AES-256-GCM 密文前缀（透明兼容存量明文读取） */
export const GITHUB_TOKEN_ENC_PREFIX = "enc:v1:";

function resolveTokenEncryptionKey(): Buffer | null {
  const raw =
    process.env.GITHUB_TOKEN_ENCRYPTION_KEY?.trim() ||
    process.env.APP_ENCRYPTION_KEY?.trim();
  if (!raw) return null;
  return createHash("sha256").update(raw, "utf8").digest();
}

/**
 * 若配置了 GITHUB_TOKEN_ENCRYPTION_KEY（或 APP_ENCRYPTION_KEY），使用 AES-256-GCM 透明加密落库；
 * 生产环境（NODE_ENV === "production"）缺省密钥时 Fail-Closed 直接抛错拒绝明文写入；
 * 非生产开发/测试环境平滑兼容，不破坏既有单测。
 */
export function encryptGitHubAccessToken(plaintext: string): string {
  if (!plaintext) return plaintext;
  if (plaintext.startsWith(GITHUB_TOKEN_ENC_PREFIX)) return plaintext;
  const key = resolveTokenEncryptionKey();
  if (!key) {
    if (process.env.NODE_ENV === "production") {
      throw new Error(
        "生产环境必须配置 GITHUB_TOKEN_ENCRYPTION_KEY 或 APP_ENCRYPTION_KEY，拒绝明文写入 GitHub Token"
      );
    }
    return plaintext;
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final()
  ]);
  const authTag = cipher.getAuthTag();
  return `${GITHUB_TOKEN_ENC_PREFIX}${iv.toString("base64")}:${authTag.toString("base64")}:${encrypted.toString("base64")}`;
}

/**
 * 解密落库 GitHub Access Token：
 * - 带 `enc:v1:` 前缀：强制使用 AES-256-GCM 校验认证标签并解密（缺密钥或密文篡改时 fail-closed 抛错）；
 * - 不带前缀：兼容存量明文数据原样返回。
 */
export function decryptGitHubAccessToken(stored: string): string {
  if (!stored.startsWith(GITHUB_TOKEN_ENC_PREFIX)) {
    return stored;
  }
  const key = resolveTokenEncryptionKey();
  if (!key) {
    throw new Error(
      "检测到加密存储的 GitHub Token，但未配置 GITHUB_TOKEN_ENCRYPTION_KEY / APP_ENCRYPTION_KEY"
    );
  }
  const rest = stored.slice(GITHUB_TOKEN_ENC_PREFIX.length);
  const parts = rest.split(":");
  if (parts.length !== 3) {
    throw new Error("GitHub Token 密文格式损坏");
  }
  const iv = Buffer.from(parts[0]!, "base64");
  const authTag = Buffer.from(parts[1]!, "base64");
  const ciphertext = Buffer.from(parts[2]!, "base64");
  if (iv.length !== 12 || authTag.length !== 16) {
    throw new Error("GitHub Token 密文 IV 或认证标签长度非法");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final()
  ]);
  return decrypted.toString("utf8");
}


/** GitHub 请求超时（以前没有超时，GitHub 卡住时请求一直挂着） */
const GITHUB_TIMEOUT_MS = 15_000;

/** 先看状态码再解析：GitHub 出错时可能返回 HTML，直接 json() 会把解析错误当原因显示给用户 */
export async function readGitHubJson(res: Response): Promise<unknown> {
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { error_description?: string; message?: string };
    throw new Error(`GitHub 返回 ${res.status}${body.error_description || body.message ? `：${body.error_description ?? body.message}` : ""}`);
  }
  return res.json();
}
export type GitHubConnectionPublic = {
  connected: boolean;
  githubLogin?: string;
  githubUserId?: string;
  connectedAt?: string;
  scope?: string;
};

export type GitHubConnectionWithToken = GitHubConnectionPublic & {
  accessToken: string;
};

export async function getGitHubConnectionPublic(
  userId: string
): Promise<GitHubConnectionPublic> {
  const { data, error } = await getSupabaseAdmin()
    .from("user_github_connections")
    .select("github_login, github_user_id, connected_at, scope")
    .eq("user_id", userId)
    .maybeSingle();

  if (error) {
    if (/user_github_connections|does not exist/i.test(error.message)) {
      return { connected: false };
    }
    throw new Error(error.message);
  }

  if (!data) {
    return { connected: false };
  }

  return {
    connected: true,
    githubLogin: data.github_login,
    githubUserId: String(data.github_user_id),
    connectedAt: data.connected_at,
    scope: data.scope ?? undefined
  };
}

export async function getGitHubConnectionWithToken(
  userId: string
): Promise<GitHubConnectionWithToken | null> {
  const { data, error } = await getSupabaseAdmin()
    .from("user_github_connections")
    .select("github_login, github_user_id, connected_at, scope, access_token")
    .eq("user_id", userId)
    .maybeSingle();

  if (error) {
    if (/user_github_connections|does not exist/i.test(error.message)) {
      return null;
    }
    throw new Error(error.message);
  }

  if (!data?.access_token) {
    return null;
  }

  return {
    connected: true,
    githubLogin: data.github_login,
    githubUserId: String(data.github_user_id),
    connectedAt: data.connected_at,
    scope: data.scope ?? undefined,
    accessToken: decryptGitHubAccessToken(data.access_token)
  };
}

export async function upsertGitHubConnection(input: {
  userId: string;
  githubUserId: number;
  githubLogin: string;
  accessToken: string;
  scope?: string;
  tokenType?: string;
}) {
  const { error } = await getSupabaseAdmin()
    .from("user_github_connections")
    .upsert(
      {
        user_id: input.userId,
        github_user_id: input.githubUserId,
        github_login: input.githubLogin,
        access_token: encryptGitHubAccessToken(input.accessToken),
        scope: input.scope ?? null,
        token_type: input.tokenType ?? "bearer",
        updated_at: new Date().toISOString()
      },
      { onConflict: "user_id" }
    );

  if (error) {
    throw new Error(`保存 GitHub 连接失败：${error.message}`);
  }
}

export async function deleteGitHubConnection(userId: string) {
  const { error } = await getSupabaseAdmin()
    .from("user_github_connections")
    .delete()
    .eq("user_id", userId);

  if (error) {
    throw new Error(`断开 GitHub 连接失败：${error.message}`);
  }
}

import { getGitHubOAuthCallbackUrl } from "./config";

export async function exchangeGitHubOAuthCode(code: string): Promise<{
  accessToken: string;
  scope: string;
  tokenType: string;
}> {
  const clientId = process.env.GITHUB_OAUTH_CLIENT_ID?.trim();
  const clientSecret = process.env.GITHUB_OAUTH_CLIENT_SECRET?.trim();
  const callbackUrl = getGitHubOAuthCallbackUrl();

  if (!clientId || !clientSecret) {
    throw new Error("GitHub OAuth 未配置");
  }

  const res = await fetch("https://github.com/login/oauth/access_token", {
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: callbackUrl
    })
  });

  const data = (await readGitHubJson(res)) as {
    access_token?: string;
    scope?: string;
    token_type?: string;
    error?: string;
    error_description?: string;
  };

  if (!res.ok || !data.access_token) {
    throw new Error(
      data.error_description || data.error || "GitHub OAuth token 交换失败"
    );
  }

  return {
    accessToken: data.access_token,
    scope: data.scope ?? "",
    tokenType: data.token_type ?? "bearer"
  };
}

export async function fetchGitHubUserProfile(accessToken: string): Promise<{
  id: number;
  login: string;
}> {
  const res = await fetch("https://api.github.com/user", {
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${accessToken}`,
      "X-GitHub-Api-Version": "2022-11-28"
    }
  });

  const data = (await readGitHubJson(res)) as { id?: number; login?: string; message?: string };
  if (!res.ok || !data.id || !data.login) {
    throw new Error(data.message || "读取 GitHub 用户信息失败");
  }

  return { id: data.id, login: data.login };
}
