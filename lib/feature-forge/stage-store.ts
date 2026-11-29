import { createHash } from "crypto";
import fs from "fs/promises";
import path from "path";

import {
  isEphemeralProductionRuntime,
  resolveArtifactPath,
} from "@/lib/codegen/artifacts";
import { assertSafeStorageSegment } from "./cache";
import { isValidFeatureId } from "./security-guard";
import type {
  FeatureForgePlan,
  FeatureForgePlannedItem,
  FeatureForgeSkipReason,
  ForgedFeatureBundle,
} from "./types";

export type ForgeStageStorageAdapter = {
  upload: (
    key: string,
    buf: Buffer,
    options?: { contentType?: string }
  ) => Promise<void>;
  download: (key: string) => Promise<Buffer | null>;
  remove: (key: string) => Promise<void>;
  createSignedUrl: (key: string, expiresInSeconds?: number) => Promise<string>;
};

export type ForgeCompileBackend = "local" | "remote-gha" | "none";

export type ForgePlanStageDoc = {
  runId: string;
  projectId: string;
  mode: "skeleton_only" | "cache_hit" | "forge";
  compileBackend: ForgeCompileBackend;
  skipReason?: FeatureForgeSkipReason;
  specFingerprint: string;
  specSource: string;
  maxFeatures: number;
  cacheKey?: string;
  plan?: FeatureForgePlan;
  createdAt: string;
};

export type ForgeBundleStageDoc =
  | {
      status: "ready";
      featureId: string;
      bundle: ForgedFeatureBundle;
      staticRepairRounds: number;
    }
  | {
      status: "forged_dropped";
      featureId: string;
      item: FeatureForgePlannedItem;
      reason: string;
      securityErrors: string[];
    };

export type ForgeStageManifestDoc = {
  runId: string;
  projectId: string;
  specFingerprint: string;
  specSource: string;
  appName: string;
  displayName: string;
  cacheKey: string;
  maxFeatures: number;
  round: number;
  candidateKey: string;
  candidateSha256: string;
  pubspecSha256: string;
  analysisOptionsSha256: string;
  plan: FeatureForgePlan;
  activeBundles: ForgedFeatureBundle[];
  droppedItems: Array<{
    item: FeatureForgePlannedItem;
    reason: string;
    securityErrors?: string[];
    analyzeErrors?: string[];
    repairRounds?: number;
  }>;
  createdAt: string;
};

export function sha256Hex(input: Buffer | string): string {
  return createHash("sha256").update(input).digest("hex");
}

/** 全部跨 step 存储键严格限制在 3 段（depth 2），自动纳入 7 天清理 */
export function forgePlanStorageKey(runId: string): string {
  return `${assertSafeStorageSegment("runId", runId)}/forge/plan.json`;
}

export function forgeBundleStorageKey(runId: string, featureId: string): string {
  const safeRun = assertSafeStorageSegment("runId", runId);
  if (!isValidFeatureId(featureId)) {
    throw new Error(`非法 featureId: ${featureId}`);
  }
  return `${safeRun}/forge/bundle-${featureId}.json`;
}

export function forgeCandidateZipStorageKey(runId: string): string {
  return `${assertSafeStorageSegment("runId", runId)}/forge/candidate-flutter.zip`;
}

export function forgeStageManifestStorageKey(runId: string): string {
  return `${assertSafeStorageSegment("runId", runId)}/forge/stage-manifest.json`;
}

const defaultStageAdapter: ForgeStageStorageAdapter = {
  upload: async (key, buf, options) => {
    const { uploadCodegenArtifact } = await import("@/lib/codegen/storage");
    return uploadCodegenArtifact(key, buf, options);
  },
  download: async (key) => {
    const { downloadCodegenArtifact } = await import("@/lib/codegen/storage");
    return downloadCodegenArtifact(key);
  },
  remove: async (key) => {
    const { removeCodegenArtifact } = await import("@/lib/codegen/storage");
    return removeCodegenArtifact(key);
  },
  createSignedUrl: async (key, expiresInSeconds) => {
    const { createSignedCodegenArtifactUrl } = await import(
      "@/lib/codegen/storage"
    );
    return createSignedCodegenArtifactUrl(key, expiresInSeconds);
  },
};

async function checkCodegenStorageEnabled(): Promise<boolean> {
  const { isCodegenStorageEnabled } = await import("@/lib/codegen/storage");
  return isCodegenStorageEnabled();
}

async function writeStageBuffer(
  key: string,
  buffer: Buffer,
  contentType: string,
  storage?: ForgeStageStorageAdapter
): Promise<void> {
  if (storage) {
    await storage.upload(key, buffer, { contentType });
    return;
  }

  let uploaded = false;
  let storageErr: string | undefined;
  if (await checkCodegenStorageEnabled()) {
    try {
      await defaultStageAdapter.upload(key, buffer, { contentType });
      uploaded = true;
    } catch (err) {
      storageErr = err instanceof Error ? err.message : String(err);
      if (isEphemeralProductionRuntime()) {
        throw new Error(`跨步载体未持久化到 Storage：${storageErr}`);
      }
    }
  } else if (isEphemeralProductionRuntime()) {
    throw new Error("生产无状态运行时禁止禁用 CODEGEN_STORAGE");
  }

  if (!uploaded) {
    const full = resolveArtifactPath(key);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, buffer);
  }
}

async function readStageBuffer(
  key: string,
  storage?: ForgeStageStorageAdapter
): Promise<Buffer | null> {
  if (storage) {
    return storage.download(key);
  }

  if (await checkCodegenStorageEnabled()) {
    try {
      const fromStorage = await defaultStageAdapter.download(key);
      if (fromStorage) return fromStorage;
    } catch (err) {
      if (isEphemeralProductionRuntime()) {
        throw err;
      }
    }
  }

  if (isEphemeralProductionRuntime()) {
    return null;
  }

  try {
    return await fs.readFile(resolveArtifactPath(key));
  } catch {
    return null;
  }
}

export async function saveForgePlanStage(
  doc: ForgePlanStageDoc,
  storage?: ForgeStageStorageAdapter
): Promise<string> {
  const key = forgePlanStorageKey(doc.runId);
  await writeStageBuffer(
    key,
    Buffer.from(JSON.stringify(doc), "utf8"),
    "application/json",
    storage
  );
  return key;
}

export async function loadForgePlanStage(
  runId: string,
  storage?: ForgeStageStorageAdapter
): Promise<ForgePlanStageDoc | null> {
  const buf = await readStageBuffer(forgePlanStorageKey(runId), storage);
  if (!buf) return null;
  return JSON.parse(buf.toString("utf8")) as ForgePlanStageDoc;
}

export async function saveForgeBundleStage(
  runId: string,
  doc: ForgeBundleStageDoc,
  storage?: ForgeStageStorageAdapter
): Promise<string> {
  const key = forgeBundleStorageKey(runId, doc.featureId);
  await writeStageBuffer(
    key,
    Buffer.from(JSON.stringify(doc), "utf8"),
    "application/json",
    storage
  );
  return key;
}

export async function loadForgeBundleStage(
  runId: string,
  featureId: string,
  storage?: ForgeStageStorageAdapter
): Promise<ForgeBundleStageDoc | null> {
  const buf = await readStageBuffer(
    forgeBundleStorageKey(runId, featureId),
    storage
  );
  if (!buf) return null;
  return JSON.parse(buf.toString("utf8")) as ForgeBundleStageDoc;
}

export async function saveForgeCandidateZip(
  runId: string,
  zipBuffer: Buffer,
  storage?: ForgeStageStorageAdapter
): Promise<{ key: string; sha256: string }> {
  const key = forgeCandidateZipStorageKey(runId);
  await writeStageBuffer(key, zipBuffer, "application/zip", storage);
  return { key, sha256: sha256Hex(zipBuffer) };
}

export async function createForgeCandidateSignedUrl(
  runId: string,
  expiresInSeconds = 900,
  storage?: ForgeStageStorageAdapter
): Promise<string> {
  const key = forgeCandidateZipStorageKey(runId);
  const adapter = storage ?? defaultStageAdapter;
  return adapter.createSignedUrl(key, expiresInSeconds);
}

/** 立即销毁候选包（轮询结束、超时、取消、onFailure 全路径调用，使签发短链即刻 404） */
export async function deleteForgeCandidateZip(
  runId: string,
  storage?: ForgeStageStorageAdapter
): Promise<void> {
  const key = forgeCandidateZipStorageKey(runId);
  const adapter = storage ?? defaultStageAdapter;
  await adapter.remove(key).catch((err) => {
    console.warn(`[stage-store] remove candidate failed (${key}):`, err);
  });
  if (!storage) {
    await fs.rm(resolveArtifactPath(key), { force: true }).catch(() => {});
  }
}

export async function saveForgeStageManifest(
  doc: ForgeStageManifestDoc,
  storage?: ForgeStageStorageAdapter
): Promise<string> {
  const key = forgeStageManifestStorageKey(doc.runId);
  await writeStageBuffer(
    key,
    Buffer.from(JSON.stringify(doc), "utf8"),
    "application/json",
    storage
  );
  return key;
}

export async function loadForgeStageManifest(
  runId: string,
  storage?: ForgeStageStorageAdapter
): Promise<ForgeStageManifestDoc | null> {
  const buf = await readStageBuffer(forgeStageManifestStorageKey(runId), storage);
  if (!buf) return null;
  return JSON.parse(buf.toString("utf8")) as ForgeStageManifestDoc;
}
