/**
 * P2-14: Artifacts 生命周期管理
 * - 本地磁盘清理（/tmp 下的旧产物）
 * - Supabase Storage 过期清理
 */
import fs from "fs/promises";
import path from "path";
import os from "os";

import { getSupabaseAdmin } from "@/lib/supabase";
import { getCodegenStorageBucket } from "@/lib/codegen/storage";

const ARTIFACTS_ROOT = path.join(os.tmpdir(), "app-factory-artifacts");

/** 默认保留 7 天的产物 */
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 清理过期的本地磁盘产物
 */
export async function cleanupLocalArtifacts(
  maxAgeMs: number = DEFAULT_MAX_AGE_MS
): Promise<{ deleted: number; errors: string[] }> {
  const errors: string[] = [];
  let deleted = 0;

  try {
    const entries = await fs.readdir(ARTIFACTS_ROOT, { withFileTypes: true });
    const cutoff = Date.now() - maxAgeMs;

    for (const entry of entries) {
      const full = path.join(ARTIFACTS_ROOT, entry.name);
      try {
        const stat = await fs.stat(full);
        if (stat.mtimeMs < cutoff) {
          await fs.rm(full, { recursive: true, force: true });
          deleted++;
        }
      } catch (e) {
        errors.push(`${entry.name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  } catch {
    // 目录不存在或空，正常
  }

  return { deleted, errors };
}

/** Storage 列表和删除一次最多处理这么多 */
const STORAGE_PAGE = 100;
/** 产物路径是「runId/文件」或「runId/preview/文件」，往下看三层足够 */
const STORAGE_DEPTH = 3;

type StorageListItem = { name: string; id?: string | null; created_at?: string | null; updated_at?: string | null };
type StorageListResult = { data: StorageListItem[] | null; error: { message: string } | null };

/** bucket 里用到的两个操作，测试时可以换成假的 */
export type StorageBucket = {
  list(
    prefix?: string,
    options?: { limit?: number; offset?: number; sortBy?: { column: string; order: string } }
  ): Promise<StorageListResult>;
  remove(paths: string[]): Promise<{ error: { message: string } | null }>;
};

/**
 * 列出 bucket 里所有文件。产物按 run 分文件夹存放，根目录列出来的是文件夹
 * （id 为空、没有创建时间），要逐层往里列；每层都要翻页，一次最多返回 100 条
 */
export async function listStorageFiles(
  bucket: StorageBucket,
  prefix = "",
  depth = 0
): Promise<Array<{ path: string; createdAt: string | null }>> {
  const files: Array<{ path: string; createdAt: string | null }> = [];
  for (let offset = 0; ; offset += STORAGE_PAGE) {
    const { data, error } = await bucket.list(prefix, {
      limit: STORAGE_PAGE,
      offset,
      sortBy: { column: "name", order: "asc" }
    });
    if (error) throw new Error(`list ${prefix || "/"}: ${error.message}`);
    const items = data ?? [];
    for (const item of items) {
      const itemPath = prefix ? `${prefix}/${item.name}` : item.name;
      if (!item.id) {
        if (depth < STORAGE_DEPTH) files.push(...(await listStorageFiles(bucket, itemPath, depth + 1)));
      } else {
        files.push({ path: itemPath, createdAt: item.created_at ?? item.updated_at ?? null });
      }
    }
    if (items.length < STORAGE_PAGE) break;
  }
  return files;
}

/** 删除超过保留期的文件，按批删除 */
export async function removeExpiredStorageFiles(
  bucket: StorageBucket,
  maxAgeMs: number,
  now: number = Date.now()
): Promise<{ deleted: number; errors: string[] }> {
  const errors: string[] = [];
  let deleted = 0;
  const cutoff = now - maxAgeMs;
  const expired = (await listStorageFiles(bucket))
    .filter((file) => file.createdAt !== null && Date.parse(file.createdAt) < cutoff)
    .map((file) => file.path);
  for (let index = 0; index < expired.length; index += STORAGE_PAGE) {
    const batch = expired.slice(index, index + STORAGE_PAGE);
    const { error } = await bucket.remove(batch);
    if (error) errors.push(`remove: ${error.message}`);
    else deleted += batch.length;
  }
  return { deleted, errors };
}

/**
 * 清理 Supabase Storage 中的过期产物（默认保留 7 天）。
 */
export async function cleanupStorageArtifacts(
  maxAgeMs: number = DEFAULT_MAX_AGE_MS
): Promise<{ deleted: number; errors: string[] }> {
  try {
    const bucket = getCodegenStorageBucket();
    const supabase = getSupabaseAdmin();
    return await removeExpiredStorageFiles(supabase.storage.from(bucket) as unknown as StorageBucket, maxAgeMs);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    // bucket 还没建过：没有可清理的
    if (/not found/i.test(message)) return { deleted: 0, errors: [] };
    return { deleted: 0, errors: [`storage: ${message}`] };
  }
}

/**
 * 全量 artifacts 清理（本地 + 远端）。
 * 可在 cron / warmup / 手动管理端点中调用。
 */
export async function cleanupAllArtifacts(
  maxAgeMs: number = DEFAULT_MAX_AGE_MS
): Promise<{ local: number; storage: number; errors: string[] }> {
  const [local, storage] = await Promise.all([
    cleanupLocalArtifacts(maxAgeMs),
    cleanupStorageArtifacts(maxAgeMs)
  ]);

  return {
    local: local.deleted,
    storage: storage.deleted,
    errors: [...local.errors, ...storage.errors]
  };
}
