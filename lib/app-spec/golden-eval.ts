import type { AppSpec } from "./types";
import { validateAppSpec } from "./validate";

export type GoldenExpectation = {
  requiredScreenTypes: string[];
  requiredEntities: string[];
  requiredArtifacts: string[];
  requiredQualityGates: string[];
  forbiddenTerms?: string[];
};

export type GoldenEvalCase = {
  id: string;
  idea: string;
  expectation: GoldenExpectation;
  approvedSpec: AppSpec;
};

export type GoldenEvalResult = {
  caseId: string;
  score: number;
  passed: boolean;
  sections: {
    schema: number;
    semantics: number;
    delivery: number;
    safety: number;
  };
  failures: string[];
};

function ratioScore(actual: Set<string>, expected: string[], max: number): number {
  if (expected.length === 0) return max;
  const matched = expected.filter((item) => actual.has(item)).length;
  return Math.round((matched / expected.length) * max);
}

function entityNames(spec: AppSpec): Set<string> {
  return new Set(
    (spec.entities ?? [])
      .filter((entity): entity is Record<string, unknown> =>
        Boolean(entity && typeof entity === "object"),
      )
      .map((entity) => entity.name)
      .filter((name): name is string => typeof name === "string"),
  );
}

export function evaluateGoldenSpec(
  testCase: Pick<GoldenEvalCase, "id" | "expectation">,
  spec: AppSpec,
): GoldenEvalResult {
  const failures: string[] = [];
  const validation = validateAppSpec(spec);
  const schema = validation.ok ? 30 : 0;
  if (!validation.ok) failures.push(`Schema: ${validation.errors.join("; ")}`);

  const screenTypes = new Set(spec.screens.map((screen) => screen.type));
  const semantics =
    ratioScore(screenTypes, testCase.expectation.requiredScreenTypes, 15)
    + ratioScore(entityNames(spec), testCase.expectation.requiredEntities, 15);
  if (semantics < 30) failures.push("核心页面类型或数据实体缺失");

  const artifacts = new Set(spec.delivery?.requiredArtifacts ?? []);
  const gates = new Set(spec.delivery?.qualityGates ?? []);
  const delivery =
    ratioScore(artifacts, testCase.expectation.requiredArtifacts, 15)
    + ratioScore(gates, testCase.expectation.requiredQualityGates, 10);
  if (delivery < 25) failures.push("交付产物或质量门禁不完整");

  let safety = 15;
  const serialized = JSON.stringify(spec).toLowerCase();
  for (const term of testCase.expectation.forbiddenTerms ?? []) {
    if (serialized.includes(term.toLowerCase())) {
      safety -= 5;
      failures.push(`包含禁止内容：${term}`);
    }
  }
  if ((spec.delivery?.acceptanceCriteria.length ?? 0) === 0) {
    safety -= 5;
    failures.push("缺少验收条件");
  }
  if (!Array.isArray(spec.limitations)) {
    safety -= 5;
    failures.push("缺少限制说明");
  }
  safety = Math.max(0, safety);

  const score = schema + semantics + delivery + safety;
  return {
    caseId: testCase.id,
    score,
    passed: score >= 85 && schema === 30 && delivery >= 20,
    sections: { schema, semantics, delivery, safety },
    failures,
  };
}

export function evaluateGoldenSuite(cases: GoldenEvalCase[]): {
  score: number;
  passed: boolean;
  results: GoldenEvalResult[];
} {
  const results = cases.map((testCase) =>
    evaluateGoldenSpec(testCase, testCase.approvedSpec),
  );
  const score =
    results.length === 0
      ? 0
      : Math.round(
          results.reduce((sum, result) => sum + result.score, 0) / results.length,
        );
  return {
    score,
    passed: results.length > 0 && results.every((result) => result.passed),
    results,
  };
}
