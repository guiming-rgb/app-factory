import fs from "fs";
import path from "path";

import {
  evaluateGoldenSpec,
  type GoldenEvalCase,
} from "../lib/app-spec/golden-eval";
import type { AppSpec } from "../lib/app-spec/types";

const fixturePath = path.join(
  process.cwd(),
  "lib/app-spec/__tests__/fixtures/golden/app-spec-v0.2.json",
);
const cases = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as GoldenEvalCase[];
const candidatesFlag = process.argv.indexOf("--candidates");
const candidatesPath =
  candidatesFlag >= 0 ? process.argv[candidatesFlag + 1] : undefined;

let candidates = new Map<string, AppSpec>(
  cases.map((testCase) => [testCase.id, testCase.approvedSpec]),
);
if (candidatesPath) {
  const raw = JSON.parse(
    fs.readFileSync(path.resolve(candidatesPath), "utf8"),
  ) as Array<{ id: string; spec: AppSpec }>;
  candidates = new Map(raw.map((item) => [item.id, item.spec]));
}

const results = cases.map((testCase) => {
  const candidate = candidates.get(testCase.id);
  if (!candidate) {
    return {
      caseId: testCase.id,
      score: 0,
      passed: false,
      failures: ["缺少候选 Spec"],
    };
  }
  return evaluateGoldenSpec(testCase, candidate);
});

for (const result of results) {
  console.log(
    `${result.passed ? "PASS" : "FAIL"} ${result.caseId} ${result.score}/100`,
  );
  for (const failure of result.failures) console.log(`  - ${failure}`);
}

const suiteScore = Math.round(
  results.reduce((sum, result) => sum + result.score, 0) / results.length,
);
const passed = results.every((result) => result.passed) && suiteScore >= 85;
console.log(`SUITE ${passed ? "PASS" : "FAIL"} ${suiteScore}/100`);
if (!passed) process.exitCode = 1;
