import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import { describe, expect, it } from "vitest";

import {
  emitWechatLoginPage,
  emitWechatRegisterPage
} from "@/lib/wechat-codegen/emit-auth";

type WxRequestOptions = {
  url: string;
  method?: string;
  header?: Record<string, string>;
  data?: unknown;
  success: (response: { statusCode: number; data: unknown }) => void;
};

function loadSupabaseHelper(
  requestHandler: (options: WxRequestOptions) => void,
  initialStorage: Record<string, string> = {}
) {
  const storage = new Map(Object.entries(initialStorage));
  const source = fs.readFileSync(
    path.join(
      process.cwd(),
      "templates/wechat-miniprogram-minimal/utils/supabase.js"
    ),
    "utf8"
  );
  const sandboxModule = { exports: {} as Record<string, unknown> };
  const context = vm.createContext({
    module: sandboxModule,
    exports: sandboxModule.exports,
    Promise,
    Error,
    JSON,
    String,
    require: (id: string) => {
      if (id !== "./config") throw new Error(`unexpected require: ${id}`);
      return {
        isSupabaseConfigured: () => true,
        getConfig: () => ({
          url: "https://project.supabase.co",
          anonKey: "anon-key"
        })
      };
    },
    wx: {
      request: requestHandler,
      getStorageSync: (key: string) => storage.get(key) ?? "",
      setStorageSync: (key: string, value: string) => storage.set(key, value),
      removeStorageSync: (key: string) => storage.delete(key)
    }
  });
  new vm.Script(`(function(require, module, exports) {${source}\n})`)
    .runInContext(context)(
      context.require,
      sandboxModule,
      sandboxModule.exports
    );
  return sandboxModule.exports as {
    request: (path: string, options?: Record<string, unknown>) => Promise<unknown>;
  };
}

describe("微信 Supabase 匿名会话", () => {
  it("并发首次请求只匿名注册一次，并用 access_token 请求 PostgREST", async () => {
    const calls: WxRequestOptions[] = [];
    const helper = loadSupabaseHelper((options) => {
      calls.push(options);
      if (options.url.endsWith("/auth/v1/signup")) {
        options.success({
          statusCode: 200,
          data: { access_token: "user-jwt", refresh_token: "refresh-jwt" }
        });
        return;
      }
      options.success({ statusCode: 200, data: [] });
    });

    await Promise.all([helper.request("items"), helper.request("items")]);

    const signups = calls.filter((call) =>
      call.url.endsWith("/auth/v1/signup")
    );
    expect(signups).toHaveLength(1);
    expect(signups[0].data).toEqual({});
    const restCalls = calls.filter((call) => call.url.includes("/rest/v1/"));
    expect(restCalls).toHaveLength(2);
    expect(restCalls.every((call) =>
      call.header?.Authorization === "Bearer user-jwt"
    )).toBe(true);
  });

  it("PostgREST 401 时刷新 session 并重试", async () => {
    const calls: WxRequestOptions[] = [];
    let restCount = 0;
    const helper = loadSupabaseHelper((options) => {
      calls.push(options);
      if (options.url.includes("grant_type=refresh_token")) {
        options.success({
          statusCode: 200,
          data: { access_token: "fresh-jwt", refresh_token: "fresh-refresh" }
        });
        return;
      }
      restCount += 1;
      options.success(
        restCount === 1
          ? { statusCode: 401, data: { message: "expired" } }
          : { statusCode: 200, data: [] }
      );
    }, {
      supabase_access_token: "expired-jwt",
      supabase_refresh_token: "refresh-jwt"
    });

    await helper.request("items");

    expect(calls.some((call) =>
      call.url.includes("grant_type=refresh_token")
    )).toBe(true);
    expect(calls.at(-1)?.header?.Authorization).toBe("Bearer fresh-jwt");
  });

  it("登录注册 emitter 使用 authRequest 的 data 契约", () => {
    const login = emitWechatLoginPage("测试").js;
    const register = emitWechatRegisterPage("测试").js;
    expect(login).toContain('authRequest("auth/v1/token?grant_type=password"');
    expect(register).toContain('authRequest("auth/v1/signup"');
    expect(login).toContain("data: { email:");
    expect(register).toContain("data: { email:");
    expect(login).not.toContain("body: { email:");
  });
});
