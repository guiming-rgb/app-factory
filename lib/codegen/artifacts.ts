import fs from "fs/promises";
import path from "path";
import os from "os";

import {
  codegenArtifactInStorage,
  downloadCodegenArtifact,
  isCodegenStorageEnabled,
  uploadCodegenArtifact
} from "@/lib/codegen/storage";

const ARTIFACTS_ROOT = path.join(os.tmpdir(), "app-factory-artifacts");
const SAFE_RUN_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const SAFE_ARTIFACT_SEGMENT_RE = /^[a-zA-Z0-9._-]{1,160}$/;

function assertValidArtifactKey(relativePath: string): void {
  if (
    !relativePath ||
    relativePath.length > 512 ||
    relativePath.includes("\0") ||
    relativePath.includes("\\") ||
    relativePath.startsWith("/") ||
    relativePath.endsWith("/") ||
    relativePath.includes("//")
  ) {
    throw new Error("非法 artifact 路径");
  }
  const segments = relativePath.split("/");
  if (
    segments.some(
      (s) => !s || s === "." || s === ".." || !SAFE_ARTIFACT_SEGMENT_RE.test(s)
    )
  ) {
    throw new Error("非法 artifact 路径");
  }
}

export function isEphemeralProductionRuntime(): boolean {
  return (
    process.env.NODE_ENV === "production" &&
    (process.env.VERCEL === "1" || !!process.env.AWS_LAMBDA_FUNCTION_NAME)
  );
}

export function resolveArtifactPath(relativePath: string): string {
  assertValidArtifactKey(relativePath);
  const resolvedRoot = path.resolve(ARTIFACTS_ROOT);
  const full = path.resolve(resolvedRoot, relativePath);
  if (full !== resolvedRoot && !full.startsWith(resolvedRoot + path.sep)) {
    throw new Error("非法 artifact 路径");
  }
  return full;
}

function assertSafeRunScopedRelativePath(runId: string, fileName: string): string {
  if (!runId || !SAFE_RUN_ID_RE.test(runId)) {
    throw new Error("非法 artifact runId");
  }
  if (
    !fileName ||
    fileName.includes("\0") ||
    fileName.includes("\\") ||
    fileName.startsWith("/") ||
    fileName.includes("//")
  ) {
    throw new Error("非法 artifact 文件名");
  }
  const segments = fileName.split("/");
  if (
    segments.some(
      (s) => !s || s === "." || s === ".." || !SAFE_ARTIFACT_SEGMENT_RE.test(s)
    )
  ) {
    throw new Error("非法 artifact 文件名");
  }
  const relative = `${runId}/${fileName}`;
  assertValidArtifactKey(relative);
  const runDir = resolveArtifactPath(runId);
  const full = resolveArtifactPath(relative);
  if (!full.startsWith(runDir + path.sep)) {
    throw new Error("非法 artifact 文件名：禁止跨 runId 目录写入");
  }
  return relative;
}

export async function writeArtifactFile(
  runId: string,
  fileName: string,
  buffer: Buffer
): Promise<{
  relativePath: string;
  storageUploaded: boolean;
  storageError?: string;
}> {
  const relative = assertSafeRunScopedRelativePath(runId, fileName);
  const full = resolveArtifactPath(relative);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, buffer);

  let storageUploaded = false;
  let storageError: string | undefined;
  try {
    if (!isCodegenStorageEnabled()) {
      throw new Error("Storage 已禁用（CODEGEN_STORAGE_DISABLED=1）");
    }
    await uploadCodegenArtifact(relative, buffer);
    storageUploaded = true;
  } catch (err) {
    storageError = err instanceof Error ? err.message : String(err);
    if (isEphemeralProductionRuntime()) {
      throw new Error(
        `产物未持久化，不能标记 completed：${storageError}`,
      );
    }
    console.warn("[writeArtifactFile] 使用本地临时存储 fallback:", storageError);
  }

  return { relativePath: relative, storageUploaded, storageError };
}

export async function readArtifactFile(
  relativePath: string
): Promise<Buffer> {
  // 路径边界校验必须在 try/catch 之外执行：非法路径直接抛错，严禁吞错回退查 Storage（H-07）
  const full = resolveArtifactPath(relativePath);
  try {
    return await fs.readFile(full);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
    const fromStorage = await downloadCodegenArtifact(relativePath);
    if (fromStorage) {
      return fromStorage;
    }
    throw new Error("产物文件不存在");
  }
}

export async function artifactExists(relativePath: string): Promise<boolean> {
  // 路径边界校验必须在 try/catch 之外执行：非法路径直接抛错，严禁回退查 Storage（H-07）
  const full = resolveArtifactPath(relativePath);
  try {
    await fs.access(full);
    return true;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
    return codegenArtifactInStorage(relativePath);
  }
}

export async function writePreviewHtml(
  runId: string,
  html: string
): Promise<string> {
  const relative = assertSafeRunScopedRelativePath(runId, "preview/index.html");
  const full = resolveArtifactPath(relative);
  await fs.mkdir(path.dirname(full), { recursive: true });
  const buffer = Buffer.from(html, "utf8");
  await fs.writeFile(full, buffer);

  try {
    if (!isCodegenStorageEnabled()) {
      throw new Error("Storage 已禁用（CODEGEN_STORAGE_DISABLED=1）");
    }
    await uploadCodegenArtifact(relative, buffer, {
      contentType: "text/html; charset=utf-8"
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (isEphemeralProductionRuntime()) {
      throw new Error(`预览未持久化：${message}`);
    }
    console.warn("[writePreviewHtml] 使用本地临时存储 fallback:", message);
  }

  return relative;
}

export async function readPreviewHtml(relativePath: string): Promise<string> {
  const buffer = await readArtifactFile(relativePath);
  return buffer.toString("utf8");
}
