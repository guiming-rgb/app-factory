import type { AppSpec } from "./types";

/**
 * 仅允许服务端托管部署（/api/projects/[id]/provision）写入的后端凭据与状态键。
 * 任何来自客户端编辑 Spec、版本快照、还原或克隆的输入都严禁篡改或注入这些键，
 * 防止持有组织级 SUPABASE_ACCESS_TOKEN 时被跨项目指定 projectRef 接管他人托管库（A-06）。
 */
export const MANAGED_BACKEND_KEYS = [
  "projectRef",
  "url",
  "anonKey",
  "provisionStatus",
  "provisionedAt",
] as const;

type ManagedBackendKey = (typeof MANAGED_BACKEND_KEYS)[number];

/** Supabase Management API projectRef 严格字符白名单（阻断路径穿越与查询串注入） */
export function isValidSupabaseProjectRef(ref: unknown): ref is string {
  return typeof ref === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$/.test(ref);
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** 提取服务端既有 spec_override 中受保护的托管后端状态 */
export function extractManagedBackendFields(
  spec: unknown,
): Partial<Record<ManagedBackendKey, unknown>> & { provider?: string } {
  const root = asPlainObject(spec);
  const targets = asPlainObject(root?.targets);
  const backend = asPlainObject(targets?.backend);
  if (!backend) return {};

  const out: Partial<Record<ManagedBackendKey, unknown>> & { provider?: string } = {};
  let foundAny = false;
  for (const key of MANAGED_BACKEND_KEYS) {
    if (backend[key] !== undefined && backend[key] !== null && backend[key] !== "") {
      out[key] = backend[key];
      foundAny = true;
    }
  }
  if (foundAny && typeof backend.provider === "string" && backend.provider.trim()) {
    out.provider = backend.provider.trim();
  }
  return out;
}

/** 从 Spec 对象剥离客户端不可写的托管后端凭据与状态键（不修改入参对象） */
export function stripManagedBackendFields<T>(spec: T): T {
  const root = asPlainObject(spec);
  if (!root) return spec;
  const targets = asPlainObject(root.targets);
  if (!targets) return { ...root } as T;
  const backend = asPlainObject(targets.backend);
  if (!backend) {
    return {
      ...root,
      targets: { ...targets },
    } as T;
  }

  const cleanBackend: Record<string, unknown> = { ...backend };
  for (const key of MANAGED_BACKEND_KEYS) {
    delete cleanBackend[key];
  }

  const nextTargets: Record<string, unknown> = { ...targets };
  if (Object.keys(cleanBackend).length > 0) {
    nextTargets.backend = cleanBackend;
  } else {
    delete nextTargets.backend;
  }

  return {
    ...root,
    targets: nextTargets,
  } as T;
}

export const MANAGED_BACKEND_SHELL_KEY = "__managedBackendOnly";

/** 判断 spec_override 是否为 DELETE /spec 留存的纯托管后端绑定壳（非用户编辑完整 Spec） */
export function isManagedBackendShell(spec: unknown): boolean {
  const root = asPlainObject(spec);
  return root?.[MANAGED_BACKEND_SHELL_KEY] === true;
}

/**
 * 为 DELETE /spec 构造最小托管绑定留存壳：
 * - 若项目尚未部署过托管云库，返回 null（彻底重置）；
 * - 若项目已绑定托管 projectRef/anonKey/provisionStatus，仅留存受保护托管状态，防止重置后再次部署产生孤儿付费实例（R11-3）。
 */
export function buildManagedBackendShell(
  existingSpecOverride: unknown,
): Record<string, unknown> | null {
  const existingManaged = extractManagedBackendFields(existingSpecOverride);
  if (Object.keys(existingManaged).length === 0) {
    return null;
  }
  return {
    [MANAGED_BACKEND_SHELL_KEY]: true,
    targets: {
      backend: existingManaged,
    },
  };
}

/**
 * 保存或还原 Spec 时：先彻底剥离输入中的客户端托管后端字段，
 * 再原样保留项目当前数据库中服务端已落库的受保护托管后端绑定。
 */
export function preserveManagedBackendState<T extends Record<string, unknown> | AppSpec>(
  incomingSpec: T,
  existingSpecOverride: unknown,
): T {
  const stripped = stripManagedBackendFields(incomingSpec) as Record<string, unknown>;
  const existingManaged = extractManagedBackendFields(existingSpecOverride);

  if (Object.keys(existingManaged).length === 0) {
    return stripped as T;
  }

  const existingTargets = asPlainObject(stripped.targets) ?? {};
  const existingBackend = asPlainObject(existingTargets.backend) ?? {};

  return {
    ...stripped,
    targets: {
      ...existingTargets,
      backend: {
        ...existingBackend,
        ...existingManaged,
      },
    },
  } as unknown as T;
}
