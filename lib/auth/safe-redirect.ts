/**
 * 严格校验登录/回调跳转路径：仅允许本站单斜杠相对路径，
 * 拒绝协议相对（//evil.com）、反斜杠绕过（/\evil.com）、外部协议（https:// / javascript:）及控制字符。
 */
export function safeRedirectPath(
  input: string | null | undefined,
  fallback = "/projects",
): string {
  if (typeof input !== "string") {
    return fallback;
  }

  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return fallback;
  }

  if (!trimmed.startsWith("/")) {
    return fallback;
  }

  // 拒绝协议相对 URL（//evil.com）与反斜杠规范化绕过（/\evil.com）
  if (trimmed.startsWith("//") || trimmed.includes("\\")) {
    return fallback;
  }

  // 拒绝换行符、空字节等控制字符
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    return fallback;
  }

  // 拒绝显式协议前缀（https: / javascript: 等）
  if (/^[a-zA-Z][a-zA-Z0-9+\-.]*:/.test(trimmed)) {
    return fallback;
  }

  return trimmed;
}
