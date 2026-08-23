import { describe, expect, it } from "vitest";
import { buildMinimalSpecFromProject } from "@/lib/app-spec/from-project";
import { absorbResearchIntoSpec } from "../inject-spec";
import { runPhase0Research } from "../pipeline";

describe("absorbResearchIntoSpec", () => {
  it("应把不做清单写入 limitations，必做差异写入 coreFlows 与验收", () => {
    const spec = buildMinimalSpecFromProject({
      id: "00000000-0000-0000-0000-000000000099",
      title: "情绪时钟",
      idea: "情绪时钟，永不资讯流",
    });
    const pack = runPhase0Research({ idea: "情绪时钟，永不资讯流" });
    const next = absorbResearchIntoSpec(spec, pack);
    expect(next.limitations?.some((x) => x.includes("永不资讯流"))).toBe(true);
    expect(next.requirements?.coreFlows.some((f) => f.priority === "must")).toBe(true);
    expect(next.delivery?.acceptanceCriteria.some((x) => x.includes("必做差异"))).toBe(true);
    const research = next.metadata?.research as Record<string, unknown>;
    expect(research.doNotList).toEqual(expect.arrayContaining(["永不资讯流"]));
    expect(Array.isArray(research.mustDoDifferentiators)).toBe(true);
  });
});
