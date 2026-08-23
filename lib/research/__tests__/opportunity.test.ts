import { describe, expect, it } from "vitest";
import { buildOpportunityBrief } from "../opportunity";
import { decideRedOcean } from "../opportunity";
import { getIndustryPlaybook } from "../industry-playbooks";

describe("buildOpportunityBrief", () => {
  it("健身想法应给出人群、替代、收费点、监管红线与红海判断", () => {
    const brief = buildOpportunityBrief({
      idea: "做一个健身打卡 App",
      industry: "fitness",
    });
    expect(brief.audiences.length).toBeGreaterThan(0);
    expect(brief.alternatives.length).toBeGreaterThan(0);
    expect(brief.pricingPoints.length).toBeGreaterThan(0);
    expect(brief.regulatoryRedlines.length).toBeGreaterThan(0);
    expect(brief.redOcean).toBe("red");
    expect(brief.evidence.some((e) => e.value.includes("未引用商店下载量"))).toBe(true);
    expect(brief.evidence.every((e) => !/下载量\s*\d{3,}/.test(e.value) || e.source)).toBe(true);
  });

  it("永不资讯流应判为利基而不是纯红海", () => {
    const brief = buildOpportunityBrief({
      idea: "做一款不刷信息流的情绪时钟，永不资讯流",
      industry: "generic",
    });
    expect(brief.redOcean).toBe("niche");
  });

  it("无网不编造下载量数字", () => {
    const brief = buildOpportunityBrief({ idea: "天气 App", industry: "weather" });
    const numeric = brief.evidence.filter((e) => /\d{4,}/.test(e.value));
    expect(numeric.every((e) => e.source || e.value.includes("未核实"))).toBe(true);
    expect(brief.notes.join("")).toContain("不代表已接通 Stripe");
  });

  it("网络数字无来源必须标未核实", () => {
    const brief = buildOpportunityBrief({
      idea: "记账",
      industry: "finance",
      web: {
        enabled: true,
        items: [{ label: "下载量", value: "10000000", verified: true }],
      },
    });
    const hit = brief.evidence.find((e) => e.label === "下载量");
    expect(hit?.verified).toBe(false);
    expect(hit?.value).toContain("未核实");
  });
});

describe("decideRedOcean", () => {
  it("手电筒类饱和工具为红海", () => {
    const r = decideRedOcean({
      idea: "做一个手电筒和万能工具",
      playbook: getIndustryPlaybook("generic"),
    });
    expect(r.level).toBe("red");
  });
});
