import { describe, expect, it } from "vitest";
import { listStorageFiles, removeExpiredStorageFiles, type StorageBucket } from "@/lib/codegen/artifacts-cleanup";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-11-10T12:00:00Z");

/** 假的 bucket：和 Supabase 一样，文件夹 id 为空、没有时间；一次最多返回 limit 条 */
function fakeBucket(files: Record<string, number>) {
  const stored = new Map(Object.entries(files));
  const batches: number[] = [];
  const bucket: StorageBucket = {
    async list(prefix = "", options = {}) {
      const base = prefix ? `${prefix}/` : "";
      const names = new Map<string, { name: string; id: string | null; created_at: string | null }>();
      for (const [path, time] of stored) {
        if (!path.startsWith(base)) continue;
        const rest = path.slice(base.length);
        const [head, ...tail] = rest.split("/");
        names.set(head, tail.length > 0
          ? { name: head, id: null, created_at: null }
          : { name: head, id: `id-${path}`, created_at: new Date(time).toISOString().replace("Z", "+00:00") });
      }
      const sorted = [...names.values()].sort((a, b) => a.name.localeCompare(b.name));
      const offset = options.offset ?? 0;
      return { data: sorted.slice(offset, offset + (options.limit ?? 100)), error: null };
    },
    async remove(paths) {
      batches.push(paths.length);
      for (const path of paths) stored.delete(path);
      return { error: null };
    }
  };
  return { bucket, stored, batches };
}

describe("storage artifact cleanup", () => {
  const files: Record<string, number> = {};
  for (let i = 0; i < 130; i++) {
    const run = `run-${String(i).padStart(3, "0")}`;
    files[`${run}/app.zip`] = NOW - (i % 2 === 0 ? 10 : 1) * DAY;
  }
  files["run-000/preview/index.html"] = NOW - 10 * DAY;
  files["run-001/preview/index.html"] = NOW - 1 * DAY;

  it("walks into every run folder, past the first 100 entries", async () => {
    const { bucket } = fakeBucket(files);
    const listed = await listStorageFiles(bucket);
    expect(listed).toHaveLength(132);
    expect(listed.map((file) => file.path)).toContain("run-129/app.zip");
    expect(listed.map((file) => file.path)).toContain("run-000/preview/index.html");
  });

  it("deletes only files older than the retention period, in batches", async () => {
    const { bucket, stored, batches } = fakeBucket(files);
    const result = await removeExpiredStorageFiles(bucket, 7 * DAY, NOW);
    expect(result).toEqual({ deleted: 66, errors: [] });
    expect(batches.every((size) => size <= 100)).toBe(true);
    expect(stored.has("run-000/app.zip")).toBe(false);
    expect(stored.has("run-000/preview/index.html")).toBe(false);
    expect(stored.has("run-001/app.zip")).toBe(true);
    expect(stored.has("run-001/preview/index.html")).toBe(true);
    expect(stored.size).toBe(66);
  });
});
