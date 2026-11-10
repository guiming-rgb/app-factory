import { readFileSync } from "fs";
import path from "path";
import { describe, expect, it } from "vitest";

const LONG_ROUTES = [
  "app/api/projects/[id]/codegen/generate-all/route.ts",
  "app/api/projects/[id]/codegen/github-push-all/route.ts",
  "app/api/projects/[id]/codegen/runs/[runId]/github-push/route.ts",
  "app/api/webhook/codegen/route.ts",
  "app/api/projects/[id]/export-flutter/route.ts",
  "app/api/projects/[id]/export-harmony/route.ts",
  "app/api/projects/[id]/export-wechat/route.ts",
];

describe("routes that run whole pipelines inside the request", () => {
  it.each(LONG_ROUTES)("%s allows 300 seconds like the single-platform routes", (file) => {
    expect(readFileSync(path.join(process.cwd(), file), "utf8")).toMatch(/export const maxDuration = 300;/);
  });
});
