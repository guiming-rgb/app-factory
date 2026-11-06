import { describe, expect, it } from "vitest";

import goldenFixture from "./fixtures/golden/app-spec-v0.2.json";
import {
  evaluateGoldenSpec,
  evaluateGoldenSuite,
  type GoldenEvalCase,
} from "@/lib/app-spec/golden-eval";

const cases = goldenFixture as GoldenEvalCase[];

describe("App Spec v0.2 黄金评测", () => {
  it("所有已批准黄金样本必须达到 85 分门槛", () => {
    const result = evaluateGoldenSuite(cases);

    expect(cases.length).toBeGreaterThanOrEqual(3);
    expect(result.passed).toBe(true);
    expect(result.score).toBeGreaterThanOrEqual(95);
    expect(result.results.every((item) => item.failures.length === 0)).toBe(true);
  });

  it("缺少真实交付定义的回归输出必须失败", () => {
    const testCase = cases[0];
    const degraded = {
      ...testCase.approvedSpec,
      delivery: {
        requiredArtifacts: ["source"] as const,
        acceptanceCriteria: [],
        qualityGates: ["schema"] as const,
      },
    };

    const result = evaluateGoldenSpec(
      testCase,
      degraded as unknown as GoldenEvalCase["approvedSpec"],
    );
    expect(result.passed).toBe(false);
    expect(result.sections.delivery).toBeLessThan(20);
    expect(result.failures).toContain("交付产物或质量门禁不完整");
  });
});
