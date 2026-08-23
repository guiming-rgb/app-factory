import { describe, expect, it } from "vitest";
import { runPhase0Research } from "../pipeline";
import { formatResearchMarkdown, buildPhase0AgentSection } from "../format-markdown";
import { INDUSTRY_PLAYBOOKS } from "../industry-playbooks";

describe("runPhase0Research", () => {
  it("应一次产出机会、战略、一线比对", () => {
    const pack = runPhase0Research({
      idea: "帮助教练管理会员训练",
      now: new Date("2026-08-23T13:00:00.000Z"),
    });
    expect(pack.industry).toBe("fitness");
    expect(pack.sourceMode).toBe("rules-template");
    expect(pack.opportunity.audiences.length).toBeGreaterThan(0);
    expect(pack.strategy.doNotList.length).toBeGreaterThan(0);
    expect(pack.frontline.competitors.length).toBeGreaterThanOrEqual(2);
    expect(pack.generatedAt).toBe("2026-08-23T13:00:00.000Z");
  });

  it("19 个行业 + generic 剧本都有不做清单与一线矩阵", () => {
    const industries = Object.keys(INDUSTRY_PLAYBOOKS);
    expect(industries.filter((k) => k !== "generic").length).toBe(19);
    for (const industry of industries) {
      const book = INDUSTRY_PLAYBOOKS[industry];
      expect(book.doNotList.length).toBeGreaterThan(0);
      expect(book.competitors.length).toBeGreaterThanOrEqual(2);
      expect(book.matrixFeatures.length).toBeGreaterThan(0);
    }
  });

  it("Markdown 必须含不做清单与必做差异，供 9 Agent 吸收", () => {
    const pack = runPhase0Research({ idea: "情绪时钟，永不资讯流" });
    const md = formatResearchMarkdown(pack);
    expect(md).toContain("不做清单");
    expect(md).toContain("必做差异");
    expect(md).toContain("一线比对");
    expect(md).toContain("后续 9 个 Agent 必须吸收");
    expect(buildPhase0AgentSection(pack)).toContain("phase0_research");
  });
});
