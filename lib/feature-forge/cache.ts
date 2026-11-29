import { createHash } from "crypto";

import { validateForgedFeatureBundle } from "./security-guard";
import type { FeatureForgePlan, ForgedFeatureBundle } from "./types";

/** 缓存载体 JSON 结构版本 */
export const FORGE_SCHEMA_VERSION = "2026-11-28.1";
/** 安全守卫规则版本（每次收紧 security-guard.ts 必须递增） */
export const FORGE_SECURITY_VERSION = "2026-11-29.s3r2";
/** Planner / Generator 提示词契约版本 */
export const FORGE_PROMPT_VERSION = "2026-11-28.1";
/** Flutter 模板插槽（custom_features.dart + AppRepository）版本 */
export const FLUTTER_SLOT_VERSION = "2026-11-28.1";

/** 与 artifacts-cleanup.ts 7 天回收周期对齐 */
export const FORGE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const SAFE_STORAGE_SEGMENT_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export type ForgeCacheStorageAdapter = {
  download: (key: string) => Promise<Buffer | null>;
  upload: (
    key: string,
    buf: Buffer,
    options?: { contentType?: string }
  ) => Promise<void>;
};

export type ForgeCacheEntry = {
  forgeSchemaVersion: string;
  securityGuardVersion: string;
  promptVersion: string;
  slotVersion: string;
  target: "flutter";
  projectId: string;
  specFingerprint: string;
  maxFeatures: number;
  createdAt: string;
  expiresAt: string;
  verifyStatus: "passed";
  plan: FeatureForgePlan;
  bundles: ForgedFeatureBundle[];
  addedTables: string[];
};

export type ForgeCacheReadResult =
  | { hit: true; cacheKey: string; storageKey: string; entry: ForgeCacheEntry }
  | {
      hit: false;
      cacheKey: string;
      storageKey: string;
      reason:
        | "not_found"
        | "invalid_json"
        | "scope_mismatch"
        | "version_mismatch"
        | "expired"
        | "unverified"
        | "security_revalidation_failed";
      errors?: string[];
    };

export function assertSafeStorageSegment(label: string, value: string): string {
  if (!value || !SAFE_STORAGE_SEGMENT_RE.test(value)) {
    throw new Error(`非法 ${label} 存储路径段`);
  }
  return value;
}

export function buildForgeCacheKey(input: {
  target: "flutter";
  specFingerprint: string;
  maxFeatures: number;
  forgeSchemaVersion?: string;
  securityGuardVersion?: string;
  promptVersion?: string;
  slotVersion?: string;
}): string {
  const canonical = JSON.stringify({
    forgeSchemaVersion: input.forgeSchemaVersion ?? FORGE_SCHEMA_VERSION,
    maxFeatures: input.maxFeatures,
    promptVersion: input.promptVersion ?? FORGE_PROMPT_VERSION,
    securityGuardVersion: input.securityGuardVersion ?? FORGE_SECURITY_VERSION,
    slotVersion: input.slotVersion ?? FLUTTER_SLOT_VERSION,
    specFingerprint: input.specFingerprint,
    target: input.target,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * 项目级硬隔离路径（严格 3 段 = depth 2，完全命中 artifacts-cleanup.ts STORAGE_DEPTH = 3 的 7 天自动清理）：
 *   forge-cache/<projectId>/<cacheKey>.json
 */
export function buildForgeCacheStorageKey(
  projectId: string,
  cacheKey: string
): string {
  const safeProject = assertSafeStorageSegment("projectId", projectId);
  const safeKey = assertSafeStorageSegment("cacheKey", cacheKey);
  return `forge-cache/${safeProject}/${safeKey}.json`;
}

/**
 * 读时四重校验（结构 + 租户项目/指纹一致 + 版本与 TTL + 逐 bundle 重跑当前版安全守卫）
 * 即使人工漏升 FORGE_SECURITY_VERSION，旧坏包在读取瞬间也会被现行 security-guard.ts 拦截。
 */
export function validateForgeCacheEntry(
  raw: unknown,
  expected: {
    projectId: string;
    specFingerprint: string;
    target: "flutter";
    maxFeatures: number;
    now?: number;
    expectedSecurityVersion?: string;
  }
):
  | { ok: true; entry: ForgeCacheEntry }
  | {
      ok: false;
      reason:
        | "invalid_json"
        | "scope_mismatch"
        | "version_mismatch"
        | "expired"
        | "unverified"
        | "security_revalidation_failed";
      errors?: string[];
    } {
  if (!raw || typeof raw !== "object") {
    return { ok: false, reason: "invalid_json" };
  }
  const obj = raw as Partial<ForgeCacheEntry>;
  if (
    typeof obj.projectId !== "string" ||
    typeof obj.specFingerprint !== "string" ||
    typeof obj.target !== "string" ||
    !Array.isArray(obj.bundles) ||
    !obj.plan ||
    typeof obj.plan !== "object"
  ) {
    return { ok: false, reason: "invalid_json" };
  }

  if (
    obj.projectId !== expected.projectId ||
    obj.specFingerprint !== expected.specFingerprint ||
    obj.target !== expected.target ||
    obj.maxFeatures !== expected.maxFeatures
  ) {
    return { ok: false, reason: "scope_mismatch" };
  }

  const expectedSecVer =
    expected.expectedSecurityVersion ?? FORGE_SECURITY_VERSION;
  if (
    obj.forgeSchemaVersion !== FORGE_SCHEMA_VERSION ||
    obj.securityGuardVersion !== expectedSecVer ||
    obj.promptVersion !== FORGE_PROMPT_VERSION ||
    obj.slotVersion !== FLUTTER_SLOT_VERSION
  ) {
    return { ok: false, reason: "version_mismatch" };
  }

  if (obj.verifyStatus !== "passed") {
    return { ok: false, reason: "unverified" };
  }

  const now = expected.now ?? Date.now();
  const expiresAtMs = Date.parse(String(obj.expiresAt ?? ""));
  if (!Number.isFinite(expiresAtMs) || now >= expiresAtMs) {
    return { ok: false, reason: "expired" };
  }

  if (obj.bundles.length === 0) {
    return { ok: false, reason: "invalid_json" };
  }

  let existingFileCount = 0;
  for (const bundle of obj.bundles) {
    const check = validateForgedFeatureBundle(bundle, existingFileCount);
    if (!check.ok) {
      return {
        ok: false,
        reason: "security_revalidation_failed",
        errors: check.errors,
      };
    }
    existingFileCount += bundle.files.length;
  }

  return { ok: true, entry: obj as ForgeCacheEntry };
}

const defaultStorageAdapter: ForgeCacheStorageAdapter = {
  download: async (key) => {
    const { downloadCodegenArtifact } = await import("@/lib/codegen/storage");
    return downloadCodegenArtifact(key);
  },
  upload: async (key, buf, options) => {
    const { uploadCodegenArtifact } = await import("@/lib/codegen/storage");
    return uploadCodegenArtifact(key, buf, options);
  },
};

export async function readForgeCache(input: {
  projectId: string;
  specFingerprint: string;
  target: "flutter";
  maxFeatures: number;
  now?: number;
  storage?: ForgeCacheStorageAdapter;
}): Promise<ForgeCacheReadResult> {
  const cacheKey = buildForgeCacheKey({
    target: input.target,
    specFingerprint: input.specFingerprint,
    maxFeatures: input.maxFeatures,
  });
  const storageKey = buildForgeCacheStorageKey(input.projectId, cacheKey);
  const storage = input.storage ?? defaultStorageAdapter;

  let rawBuf: Buffer | null = null;
  try {
    rawBuf = await storage.download(storageKey);
  } catch {
    return { hit: false, cacheKey, storageKey, reason: "not_found" };
  }
  if (!rawBuf) {
    return { hit: false, cacheKey, storageKey, reason: "not_found" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBuf.toString("utf8"));
  } catch {
    return { hit: false, cacheKey, storageKey, reason: "invalid_json" };
  }

  const validated = validateForgeCacheEntry(parsed, {
    projectId: input.projectId,
    specFingerprint: input.specFingerprint,
    target: input.target,
    maxFeatures: input.maxFeatures,
    now: input.now,
  });
  if (!validated.ok) {
    return {
      hit: false,
      cacheKey,
      storageKey,
      reason: validated.reason,
      errors: validated.errors,
    };
  }

  return { hit: true, cacheKey, storageKey, entry: validated.entry };
}

/** 仅允许写入已通过真实编译校验且全部通过现行安全守卫的成品包 */
export async function writeForgeCache(input: {
  projectId: string;
  specFingerprint: string;
  target: "flutter";
  maxFeatures: number;
  plan: FeatureForgePlan;
  bundles: ForgedFeatureBundle[];
  addedTables: string[];
  now?: number;
  ttlMs?: number;
  storage?: ForgeCacheStorageAdapter;
}): Promise<{ written: boolean; cacheKey: string; storageKey: string; reason?: string }> {
  const cacheKey = buildForgeCacheKey({
    target: input.target,
    specFingerprint: input.specFingerprint,
    maxFeatures: input.maxFeatures,
  });
  const storageKey = buildForgeCacheStorageKey(input.projectId, cacheKey);

  if (!Array.isArray(input.bundles) || input.bundles.length === 0) {
    return { written: false, cacheKey, storageKey, reason: "empty_bundles" };
  }

  let existingFileCount = 0;
  for (const bundle of input.bundles) {
    const check = validateForgedFeatureBundle(bundle, existingFileCount);
    if (!check.ok) {
      return {
        written: false,
        cacheKey,
        storageKey,
        reason: `security_rejected: ${check.errors.join("; ")}`,
      };
    }
    existingFileCount += bundle.files.length;
  }

  const now = input.now ?? Date.now();
  const ttlMs = input.ttlMs ?? FORGE_CACHE_TTL_MS;
  const entry: ForgeCacheEntry = {
    forgeSchemaVersion: FORGE_SCHEMA_VERSION,
    securityGuardVersion: FORGE_SECURITY_VERSION,
    promptVersion: FORGE_PROMPT_VERSION,
    slotVersion: FLUTTER_SLOT_VERSION,
    target: input.target,
    projectId: input.projectId,
    specFingerprint: input.specFingerprint,
    maxFeatures: input.maxFeatures,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMs).toISOString(),
    verifyStatus: "passed",
    plan: input.plan,
    bundles: input.bundles,
    addedTables: input.addedTables,
  };

  const storage = input.storage ?? defaultStorageAdapter;
  await storage.upload(storageKey, Buffer.from(JSON.stringify(entry), "utf8"), {
    contentType: "application/json",
  });
  return { written: true, cacheKey, storageKey };
}
