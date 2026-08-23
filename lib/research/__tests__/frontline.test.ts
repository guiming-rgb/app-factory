import { describe, expect, it } from "vitest";
import { buildFrontlineComparison } from "../frontline";
import { TRADEMARK_NOTE } from "../industry-playbooks";

describe("buildFrontlineComparison", () => {
  it("应选出 2–3 个一线参照并给出功能矩阵", () => {
    const cmp = buildFrontlineComparison({
      industry: "fitness",
      doNotList: ["永不资讯流"],
      mustDoDifferentiators: ["30 秒内开始今日训练"],
    });
    expect(cmp.competitors.length).toBeGreaterThanOrEqual(2);
    expect(cmp.competitors.length).toBeLessThanOrEqual(3);
    expect(cmp.matrix.length).toBeGreaterThan(0);
    expect(cmp.matrix[0].cells.length).toBe(cmp.competitors.length);
    expect(["有", "无", "部分"]).toContain(cmp.matrix[0].cells[0]);
    expect(cmp.matrix[0].ourBetter.length).toBeGreaterThan(4);
  });

  it("禁止把商标图标当素材，必须带声明", () => {
    const cmp = buildFrontlineComparison({
      industry: "social",
      doNotList: ["永不资讯流"],
      mustDoDifferentiators: ["默认私密圈子"],
    });
    expect(cmp.trademarkNote).toBe(TRADEMARK_NOTE);
    expect(cmp.trademarkNote).toContain("禁止复制其商标、图标");
  });
});
