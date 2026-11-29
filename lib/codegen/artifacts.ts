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

export function isEphemeralProductionRuntime(): boolean {
  return (
    process.env.NODE_ENV === "production" &&
    (process.env.VERCEL === "1" || !!process.env.AWS_LAMBDA_FUNCTION_NAME)
  );
}

export function resolveArtifactPath(relativePath: string): string {
  if (!relativePath || relativePath.includes("\0") || relativePath.includes("\\")) {
    throw new Error("非法 artifact 路径");
  }
  const normalized = relativePath.replace(/^\/+/, "");
  const resolvedRoot = path.resolve(ARTIFACTS_ROOT);
  const full = path.resolve(resolvedRoot, normalized);
  if (full !== resolvedRoot && !full.startsWith(resolvedRoot + path.sep)) {
    throw new Error("非法 artifact 路径");
  }
  return full;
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
  const relative = `${runId}/${fileName}`;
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
  try {
    return await fs.readFile(resolveArtifactPath(relativePath));
  } catch {
    const fromStorage = await downloadCodegenArtifact(relativePath);
    if (fromStorage) {
      return fromStorage;
    }
    throw new Error("产物文件不存在");
  }
}

export async function artifactExists(relativePath: string): Promise<boolean> {
  try {
    await fs.access(resolveArtifactPath(relativePath));
    return true;
  } catch {
    return codegenArtifactInStorage(relativePath);
  }
}

export async function writePreviewHtml(
  runId: string,
  html: string
): Promise<string> {
  const relative = `${runId}/preview/index.html`;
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
