import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pollRunUntilDone } from "@/lib/codegen/poll-run";

type Run = { id: string; status: string };

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("waiting for a codegen run", () => {
  it("keeps asking until the run completes, then stops", async () => {
    const statuses = ["running", "running", "completed"];
    const fetchRun = vi.fn(async (): Promise<Run> => ({ id: "r1", status: statuses.shift() ?? "completed" }));
    const onDone = vi.fn();
    pollRunUntilDone({ fetchRun, onDone, onTimeout: vi.fn(), interval: 3000, timeout: 60_000 });
    await vi.advanceTimersByTimeAsync(9000);
    expect(onDone).toHaveBeenCalledWith({ id: "r1", status: "completed" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchRun).toHaveBeenCalledTimes(3);
  });

  it("rides out a failed request and reports a failed run", async () => {
    const fetchRun = vi.fn()
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce({ id: "r1", status: "failed" });
    const onDone = vi.fn();
    pollRunUntilDone({ fetchRun, onDone, onTimeout: vi.fn(), interval: 3000, timeout: 60_000 });
    await vi.advanceTimersByTimeAsync(6000);
    expect(onDone).toHaveBeenCalledWith({ id: "r1", status: "failed" });
  });

  it("gives up after the timeout instead of waiting forever", async () => {
    const fetchRun = vi.fn(async (): Promise<Run> => ({ id: "r1", status: "running" }));
    const onTimeout = vi.fn();
    pollRunUntilDone({ fetchRun, onDone: vi.fn(), onTimeout, interval: 3000, timeout: 15_000 });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    const calls = fetchRun.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchRun.mock.calls.length).toBe(calls);
  });

  it("never runs two requests at once and stops when told to", async () => {
    let active = 0;
    let most = 0;
    const fetchRun = vi.fn(async (): Promise<Run> => {
      active++;
      most = Math.max(most, active);
      await new Promise((resolve) => setTimeout(resolve, 7000));
      active--;
      return { id: "r1", status: "running" };
    });
    const stop = pollRunUntilDone({ fetchRun, onDone: vi.fn(), onTimeout: vi.fn(), interval: 3000, timeout: 600_000 });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(most).toBe(1);
    stop();
    const calls = fetchRun.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchRun.mock.calls.length).toBe(calls);
  });
});
