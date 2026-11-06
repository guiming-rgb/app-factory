import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  lt: vi.fn(),
}));

vi.mock("@/lib/supabase", () => ({
  getSupabaseAdmin: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          lt: mocks.lt,
        }),
      }),
    }),
  }),
}));

import {
  cleanupStaleCodegenRuns,
  CODEGEN_RUNNING_STALE_MS,
} from "@/lib/codegen/stale-runs";

describe("cleanupStaleCodegenRuns", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-11T12:00:00.000Z"));
    mocks.lt.mockResolvedValue({ data: [], error: null });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("queued 看 created_at，running 看 updated_at 心跳", async () => {
    await cleanupStaleCodegenRuns();

    expect(mocks.lt).toHaveBeenNthCalledWith(
      1,
      "created_at",
      "2026-07-11T11:58:30.000Z",
    );
    expect(mocks.lt).toHaveBeenNthCalledWith(
      2,
      "updated_at",
      "2026-07-11T11:15:00.000Z",
    );
    expect(CODEGEN_RUNNING_STALE_MS).toBe(45 * 60 * 1000);
  });
});
