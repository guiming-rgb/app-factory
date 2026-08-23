import { describe, expect, it } from "vitest";
import { buildStrategyBrief } from "../strategy";

describe("buildStrategyBrief", () => {
  it("应输出不做清单、一期二期与过时风险", () => {
    const s = buildStrategyBrief({ idea: "健身打卡", industry: "fitness" });
    expect(s.doNotList.some((x) => x.includes("永不资讯流"))).toBe(true);
    expect(s.phase1.length).toBeGreaterThan(0);
    expect(s.phase2.length).toBeGreaterThan(0);
    expect(s.obsolescenceRisks.length).toBeGreaterThan(0);
    expect(s.mustDoDifferentiators.length).toBeGreaterThan(0);
  });

  it("良辰式约束应进入不做清单与必做差异", () => {
    const s = buildStrategyBrief({
      idea: "情绪时钟，永不资讯流",
      industry: "generic",
    });
    expect(s.doNotList).toContain("永不资讯流");
    expect(s.mustDoDifferentiators.some((x) => x.includes("主屏即主动作"))).toBe(true);
    expect(s.differentiation.some((x) => x.includes("永不资讯流"))).toBe(true);
  });

  it("医疗战略必须禁止自动诊断", () => {
    const s = buildStrategyBrief({ idea: "慢病记录", industry: "medical" });
    expect(s.doNotList.some((x) => x.includes("诊断"))).toBe(true);
  });
});
