import { beforeEach, describe, expect, it, vi } from "vitest";

const failed = vi.hoisted(() => [] as Array<[string, string]>);

vi.mock("@/lib/codegen/runs", () => ({
  markCodegenRunFailed: async (runId: string, message: string) => {
    failed.push([runId, message]);
  }
}));

import {
  codegenInngestFunctions,
  flutterCodegen,
  handleCodegenFailure,
  harmonyCodegen,
  wechatCodegen
} from "@/lib/inngest/codegen-functions";

describe("async codegen failure handling", () => {
  beforeEach(() => {
    failed.length = 0;
  });

  it("marks the run failed once retries are used up", async () => {
    await handleCodegenFailure({
      event: { data: { event: { data: { runId: "run-1", projectId: "p1" } } } },
      error: new Error("没有权限")
    });
    expect(failed).toEqual([["run-1", "没有权限"]]);
  });

  it("does nothing when the original event has no run id", async () => {
    await handleCodegenFailure({ event: { data: { event: { data: {} } } }, error: new Error("x") });
    await handleCodegenFailure({ event: { data: {} }, error: new Error("x") });
    expect(failed).toEqual([]);
  });

  it("wires the handler into all three codegen functions", () => {
    for (const fn of [flutterCodegen, wechatCodegen, harmonyCodegen]) {
      const opts = (fn as unknown as { opts: { onFailure?: unknown } }).opts;
      expect(typeof opts.onFailure).toBe("function");
    }
    expect(codegenInngestFunctions).toContain(flutterCodegen);
  });
});
