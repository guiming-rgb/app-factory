import { createHash } from "crypto";

import { normalizeAppSpecToCurrent } from "./migrate";
import type { AppSpec } from "./types";

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalize(child)]),
    );
  }
  return value;
}

/**
 * 为 effective App Spec 生成稳定指纹。
 * 对象键顺序不影响结果；数组顺序保留，因为它属于 Spec 语义。
 */
export function fingerprintAppSpec(spec: unknown): string {
  let fingerprintInput = spec;
  if (
    spec
    && typeof spec === "object"
    && typeof (spec as Record<string, unknown>).specVersion === "string"
  ) {
    try {
      const normalized = normalizeAppSpecToCurrent(spec as AppSpec);
      if (normalized.metadata) delete normalized.metadata.migratedFrom;
      fingerprintInput = normalized;
    } catch {
      fingerprintInput = spec;
    }
  }
  const canonical = JSON.stringify(canonicalize(fingerprintInput));
  return createHash("sha256").update(canonical).digest("hex");
}
