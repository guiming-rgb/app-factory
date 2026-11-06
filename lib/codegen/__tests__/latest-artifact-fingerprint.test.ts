import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listCodegenRuns: vi.fn(),
  readArtifactFile: vi.fn(),
}));

vi.mock("@/lib/codegen/runs", () => ({
  listCodegenRuns: mocks.listCodegenRuns,
}));
vi.mock("@/lib/codegen/artifacts", () => ({
  readArtifactFile: mocks.readArtifactFile,
}));

import { tryReadLatestCompletedArtifact } from "@/lib/codegen/latest-artifact";

describe("completed artifact spec 指纹", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readArtifactFile.mockResolvedValue(Buffer.from("zip"));
  });

  it("拒绝复用旧 effective spec 的 completed artifact", async () => {
    mocks.listCodegenRuns.mockResolvedValue([
      {
        id: "old-run",
        target: "flutter",
        status: "completed",
        artifact_path: "old/app.zip",
        metadata: { specFingerprint: "old" },
      },
    ]);

    const result = await tryReadLatestCompletedArtifact({
      projectId: "p1",
      target: "flutter",
      specFingerprint: "current",
    });

    expect(result).toBeNull();
    expect(mocks.readArtifactFile).not.toHaveBeenCalled();
  });

  it("只读取当前 effective spec 对应产物", async () => {
    mocks.listCodegenRuns.mockResolvedValue([
      {
        id: "current-run",
        target: "wechat",
        status: "completed",
        artifact_path: "current/app.zip",
        metadata: {
          specFingerprint: "current",
          fileName: "current.zip",
        },
      },
    ]);

    const result = await tryReadLatestCompletedArtifact({
      projectId: "p1",
      target: "wechat",
      specFingerprint: "current",
    });

    expect(result).toMatchObject({
      runId: "current-run",
      fileName: "current.zip",
    });
  });
});
