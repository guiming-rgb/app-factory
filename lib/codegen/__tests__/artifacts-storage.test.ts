import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  uploadCodegenArtifact: vi.fn(),
}));

vi.mock("@/lib/codegen/storage", () => ({
  codegenArtifactInStorage: vi.fn(),
  downloadCodegenArtifact: vi.fn(),
  isCodegenStorageEnabled: vi.fn(() => true),
  uploadCodegenArtifact: mocks.uploadCodegenArtifact,
}));

import { writeArtifactFile } from "@/lib/codegen/artifacts";

describe("artifact Storage 持久化", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    mocks.uploadCodegenArtifact.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("生产 serverless 上传失败时拒绝返回可完成产物", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL", "1");
    mocks.uploadCodegenArtifact.mockRejectedValue(new Error("bucket unavailable"));

    await expect(
      writeArtifactFile("run-storage-prod", "app.zip", Buffer.from("zip")),
    ).rejects.toThrow(/不能标记 completed.*bucket unavailable/);
  });

  it("本地上传失败保留 fallback 并返回明确 metadata", async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("VERCEL", "");
    mocks.uploadCodegenArtifact.mockRejectedValue(new Error("offline"));

    const result = await writeArtifactFile(
      "run-storage-local",
      "app.zip",
      Buffer.from("zip"),
    );

    expect(result).toMatchObject({
      storageUploaded: false,
      storageError: "offline",
    });
  });
});
