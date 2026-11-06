import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getSupabaseAdmin: vi.fn(),
}));

vi.mock("@/lib/supabase", () => ({
  getSupabaseAdmin: mocks.getSupabaseAdmin,
}));
vi.mock("@/lib/codegen/stale-runs", () => ({
  cleanupStaleCodegenRuns: vi.fn(),
}));

import { createCodegenRun } from "@/lib/codegen/runs";

function queryEndingWith(result: unknown) {
  const query: Record<string, ReturnType<typeof vi.fn>> = {};
  for (const method of ["select", "eq", "in", "order", "limit"]) {
    query[method] = vi.fn(() => query);
  }
  query.maybeSingle = vi.fn().mockResolvedValue(result);
  return query;
}

describe("createCodegenRun 并发占有", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("insert 23505 后复用 unique index 保留的 active run", async () => {
    const noExisting = queryEndingWith({ data: null, error: null });
    const insert = {
      insert: vi.fn(() => ({
        select: vi.fn(() => ({
          single: vi.fn().mockResolvedValue({
            data: null,
            error: { code: "23505", message: "duplicate key" },
          }),
        })),
      })),
    };
    const active = {
      id: "active-run",
      project_id: "p1",
      target: "flutter",
      status: "queued",
      artifact_path: null,
      log: null,
      spec_source: null,
      metadata: null,
      created_at: "2026-07-11T00:00:00.000Z",
      updated_at: "2026-07-11T00:00:00.000Z",
    };
    const activeQuery = queryEndingWith({ data: active, error: null });
    const from = vi
      .fn()
      .mockReturnValueOnce(noExisting)
      .mockReturnValueOnce(insert)
      .mockReturnValueOnce(activeQuery);
    mocks.getSupabaseAdmin.mockReturnValue({ from });

    const result = await createCodegenRun({
      projectId: "p1",
      target: "flutter",
    });

    expect(result).toMatchObject({
      id: "active-run",
      executionClaimed: false,
    });
  });
});
