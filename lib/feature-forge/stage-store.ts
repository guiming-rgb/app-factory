import { createHash } from "crypto";
import fs from "fs/promises";
import path from "path";

import { fingerprintAppSpec } from "@/lib/app-spec/spec-fingerprint";
import type { AppSpec } from "@/lib/app-spec/types";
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
  pubspecLockSha256?: string;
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

export type ForgeSpecSnapshotDoc = {
  runId: string;
  projectId: string;
  projectTitle: string;
  specFingerprint: string;
  specSource: string;
  specWarning?: string;
  spec: AppSpec;
  createdAt: string;
};

export function sha256Hex(input: Buffer | string): string {
  return createHash("sha256").update(input).digest("hex");
}

function normalizeForgeRound(round = 0): number {
  if (!Number.isFinite(round) || round < 0) return 0;
  return Math.floor(round);
}

/** 全部跨 step 存储键严格限制在 3 段（depth 2），自动纳入 7 天清理 */
export function forgePlanStorageKey(runId: string): string {
  return `${assertSafeStorageSegment("runId", runId)}/forge/plan.json`;
}

export function forgeSpecSnapshotStorageKey(runId: string): string {
  return `${assertSafeStorageSegment("runId", runId)}/forge/spec.json`;
}

export function forgeBundleStorageKey(runId: string, featureId: string): string {
  const safeRun = assertSafeStorageSegment("runId", runId);
  if (!isValidFeatureId(featureId)) {
    throw new Error(`非法 featureId: ${featureId}`);
  }
  return `${safeRun}/forge/bundle-${featureId}.json`;
}

/** 按轮次不可变命名，杜绝 round 0 裁决/重试误删或覆盖 round 1 候选包 */
export function forgeCandidateZipStorageKey(runId: string, round = 0): string {
  return `${assertSafeStorageSegment("runId", runId)}/forge/candidate-r${normalizeForgeRound(round)}.zip`;
}

/** 按轮次不可变命名，杜绝跨轮次 manifest 互相覆写 */
export function forgeStageManifestStorageKey(runId: string, round = 0): string {
  return `${assertSafeStorageSegment("runId", runId)}/forge/manifest-r${normalizeForgeRound(round)}.json`;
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
  const parsed = JSON.parse(buf.toString("utf8")) as ForgePlanStageDoc;
  if (parsed.runId !== runId) {
    throw new Error(
      `跨步载体 plan.json runId 不匹配（期望 ${runId}，实际 ${String(parsed.runId ?? "missing")}）`
    );
  }
  return parsed;
}

export async function saveForgeSpecSnapshot(
  doc: ForgeSpecSnapshotDoc,
  storage?: ForgeStageStorageAdapter
): Promise<string> {
  const key = forgeSpecSnapshotStorageKey(doc.runId);
  await writeStageBuffer(
    key,
    Buffer.from(JSON.stringify(doc), "utf8"),
    "application/json",
    storage
  );
  return key;
}

export async function loadForgeSpecSnapshot(
  runId: string,
  expectedFingerprint?: string,
  storage?: ForgeStageStorageAdapter
): Promise<ForgeSpecSnapshotDoc | null> {
  const buf = await readStageBuffer(forgeSpecSnapshotStorageKey(runId), storage);
  if (!buf) return null;
  const parsed = JSON.parse(buf.toString("utf8")) as ForgeSpecSnapshotDoc;
  if (parsed.runId !== runId) {
    throw new Error(
      `跨步冻结快照 spec.json runId 不匹配（期望 ${runId}，实际 ${String(parsed.runId ?? "missing")}）`
    );
  }
  const actualFp = fingerprintAppSpec(parsed.spec);
  if (parsed.specFingerprint !== actualFp) {
    throw new Error("跨步冻结快照 spec.json 内部指纹校验失败");
  }
  if (expectedFingerprint && actualFp !== expectedFingerprint) {
    throw new Error(
      `跨步冻结快照 spec.json 指纹漂移（期望 ${expectedFingerprint}，实际 ${actualFp}）`
    );
  }
  return parsed;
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
  storage?: ForgeStageStorageAdapter,
  round = 0
): Promise<{ key: string; sha256: string }> {
  const key = forgeCandidateZipStorageKey(runId, round);
  await writeStageBuffer(key, zipBuffer, "application/zip", storage);
  return { key, sha256: sha256Hex(zipBuffer) };
}

export async function createForgeCandidateSignedUrl(
  runId: string,
  expiresInSeconds = 900,
  storage?: ForgeStageStorageAdapter,
  round = 0
): Promise<string> {
  const key = forgeCandidateZipStorageKey(runId, round);
  const adapter = storage ?? defaultStageAdapter;
  return adapter.createSignedUrl(key, expiresInSeconds);
}

/** 立即销毁候选包（传 round 时仅删该轮不可变包，不传则全轮与历史路径一并清空，使签发短链即刻 404） */
export async function deleteForgeCandidateZip(
  runId: string,
  storage?: ForgeStageStorageAdapter,
  round?: number
): Promise<void> {
  const safeRun = assertSafeStorageSegment("runId", runId);
  const keys =
    round !== undefined
      ? [forgeCandidateZipStorageKey(runId, round)]
      : [
          forgeCandidateZipStorageKey(runId, 0),
          forgeCandidateZipStorageKey(runId, 1),
          `${safeRun}/forge/candidate-flutter.zip`,
        ];
  const adapter = storage ?? defaultStageAdapter;
  for (const key of keys) {
    await adapter.remove(key).catch((err) => {
      console.warn(`[stage-store] remove candidate failed (${key}):`, err);
    });
    if (!storage) {
      await fs.rm(resolveArtifactPath(key), { force: true }).catch(() => {});
    }
  }
}

export async function saveForgeStageManifest(
  doc: ForgeStageManifestDoc,
  storage?: ForgeStageStorageAdapter
): Promise<string> {
  const key = forgeStageManifestStorageKey(doc.runId, doc.round);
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
  storage?: ForgeStageStorageAdapter,
  round = 0
): Promise<ForgeStageManifestDoc | null> {
  const safeRound = normalizeForgeRound(round);
  const buf = await readStageBuffer(
    forgeStageManifestStorageKey(runId, safeRound),
    storage
  );
  if (!buf) return null;
  const parsed = JSON.parse(buf.toString("utf8")) as ForgeStageManifestDoc;
  if (parsed.runId !== runId) {
    throw new Error(
      `stage-manifest runId 不匹配（期望 ${runId}，实际 ${String(parsed.runId ?? "missing")}）`
    );
  }
  if (parsed.round !== safeRound) {
    throw new Error(
      `stage-manifest round 不匹配（期望 ${safeRound}，实际 ${String(parsed.round ?? "missing")}）`
    );
  }
  return parsed;
}
