import { describe, expect, it } from "vitest";
import {
  annotateWebEvidence,
  collectWebEvidence,
  isResearchWebEnabled,
} from "../web-evidence";

describe("web-evidence", () => {
  it("默认不启用网络", () => {
    expect(isResearchWebEnabled({})).toBe(false);
    expect(isResearchWebEnabled({ RESEARCH_WEB_ENABLED: "1" })).toBe(true);
  });

  it("数字无来源必须标未核实，禁止当已核实下载量", () => {
    const items = annotateWebEvidence([
      { label: "下载量", value: "5000000", verified: true },
    ]);
    expect(items[0].verified).toBe(false);
    expect(items[0].value).toContain("未核实");
  });

  it("关闭网络时不编造条目", async () => {
    const result = await collectWebEvidence({ query: "健身 App", enabled: false });
    expect(result.enabled).toBe(false);
    expect(result.items).toEqual([]);
  });

  it("非白名单 URL 不拉商店", async () => {
    const result = await collectWebEvidence({
      query: "健身",
      enabled: true,
      urls: ["https://play.google.com/store/apps/details?id=x"],
      fetchImpl: async () => {
        throw new Error("should not fetch");
      },
    });
    expect(result.items).toEqual([]);
    expect(result.error).toContain("不检索应用商店");
  });

  it("白名单公开页可摘录但数字仍标未核实", async () => {
    const result = await collectWebEvidence({
      query: "天气 API",
      enabled: true,
      urls: ["https://developer.apple.com/weatherkit"],
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => "WeatherKit 文档 12345",
      }),
    });
    expect(result.enabled).toBe(true);
    expect(result.items[0].source).toContain("developer.apple.com");
    expect(result.items[0].verified).toBe(false);
  });
});
