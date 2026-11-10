import { describe, expect, it } from "vitest";
import { generateAllErrorMessage } from "@/lib/codegen/generate-all-message";

describe("generate-all error message", () => {
  it("shows the server's reason, with an upgrade hint when out of quota", () => {
    expect(generateAllErrorMessage(402, { error: "本月代码生成额度不足（10/10）" })).toBe("本月代码生成额度不足（10/10），可在账单页升级套餐");
    expect(generateAllErrorMessage(403, { error: "无权访问该项目" })).toBe("无权访问该项目");
  });

  it("lists per-platform errors and falls back sensibly", () => {
    expect(generateAllErrorMessage(200, { ok: false, errors: [{ target: "wechat", error: "超时" }] })).toBe("wechat: 超时");
    expect(generateAllErrorMessage(429, {})).toBe("请求太频繁，请稍后再试");
    expect(generateAllErrorMessage(500, null)).toBe("并行生成失败");
  });
});
