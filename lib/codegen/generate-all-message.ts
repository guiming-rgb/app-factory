/**
 * 「一键生成三栈」失败时给用户看的话：优先用服务端的 error（额度不足、限流、无权限），
 * 其次是各平台的 errors；以前只看 errors，额度不足也只显示「并行生成失败」
 */
export function generateAllErrorMessage(status: number, body: unknown): string {
  const data = (body && typeof body === "object" ? body : {}) as {
    error?: unknown;
    errors?: Array<{ target?: string; error?: string }>;
  };
  if (typeof data.error === "string" && data.error.trim()) {
    return status === 402 ? `${data.error}，可在账单页升级套餐` : data.error;
  }
  if (Array.isArray(data.errors) && data.errors.length > 0) {
    return data.errors.map((item) => `${item.target ?? "?"}: ${item.error ?? "失败"}`).join(" · ");
  }
  return status === 429 ? "请求太频繁，请稍后再试" : "并行生成失败";
}
