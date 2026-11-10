import OpenAI from "openai";
import { describe, expect, it } from "vitest";
import { isRetryableError } from "@/lib/llm";
import { readGitHubJson } from "@/lib/github/connections-server";

describe("LLM retries", () => {
  it("retries when the SDK times out or cannot connect", () => {
    expect(isRetryableError(new OpenAI.APIConnectionTimeoutError())).toBe(true);
    expect(isRetryableError(new OpenAI.APIConnectionError({ message: "Connection error." }))).toBe(true);
    expect(isRetryableError(new Error("Request timed out."))).toBe(true);
    expect(isRetryableError(new Error("Invalid API key"))).toBe(false);
  });
});

describe("GitHub responses", () => {
  it("reports the status instead of a JSON parse error when GitHub returns an HTML error page", async () => {
    const html = new Response("<html>502 Bad Gateway</html>", { status: 502, headers: { "content-type": "text/html" } });
    await expect(readGitHubJson(html)).rejects.toThrow("GitHub 返回 502");
    const ok = new Response(JSON.stringify({ id: 1, login: "me" }), { status: 200 });
    await expect(readGitHubJson(ok)).resolves.toEqual({ id: 1, login: "me" });
  });
});
