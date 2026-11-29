import fs from "fs";
import path from "path";
import Ajv, { type ValidateFunction } from "ajv";
import addFormats from "ajv-formats";

import type { AppSpec } from "./types";

const cachedValidators = new Map<string, ValidateFunction>();

function resolveSchemaVersion(data: unknown): "v0.1" | "v0.2" | null {
  if (!data || typeof data !== "object") return null;
  const version = (data as Record<string, unknown>).specVersion;
  if (typeof version !== "string") return null;
  if (/^0\.1\.\d+$/.test(version)) return "v0.1";
  if (/^0\.2\.\d+$/.test(version)) return "v0.2";
  return null;
}

function getValidator(version: "v0.1" | "v0.2"): ValidateFunction {
  const cached = cachedValidators.get(version);
  if (cached) return cached;
  const schemaPath = path.join(
    process.cwd(),
    `docs/schemas/app-spec-${version}.schema.json`
  );
  const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  cachedValidators.set(version, validate);
  return validate;
}

export type AppSpecValidationResult =
  | { ok: true; spec: AppSpec }
  | { ok: false; errors: string[] };

/** P2: JSON Schema 之外的语义校验（页面 ID 唯一、导航引用有效等） */
export function validateAppSpecSemantics(spec: AppSpec): string[] {
  const errors: string[] = [];
  const identifierPattern = /^[a-z_][a-z0-9_]*$/i;

  if (!spec.appName?.trim()) {
    errors.push("appName 不能为空");
  } else if (!/^[a-z][a-z0-9_]*$/i.test(spec.appName.trim())) {
    errors.push("appName 须为字母开头的 slug（字母数字下划线）");
  }

  if (!spec.displayName?.trim()) {
    errors.push("displayName 不能为空");
  } else if (/[\r\n\0\u2028\u2029]/.test(spec.displayName)) {
    errors.push("displayName 不能包含换行符或控制字符");
  }

  if (!Array.isArray(spec.screens) || spec.screens.length === 0) {
    errors.push("screens 至少需要一个页面");
    return errors;
  }

  const screenIds = new Set<string>();
  for (const screen of spec.screens) {
    if (!screen.id?.trim()) {
      errors.push("screen.id 不能为空");
      continue;
    }
    if (screenIds.has(screen.id)) {
      errors.push(`screen.id 重复: ${screen.id}`);
    }
    screenIds.add(screen.id);
  }

  for (const screen of spec.screens) {
    for (const childId of screen.children ?? []) {
      if (typeof childId === "string" && childId && !screenIds.has(childId)) {
        errors.push(
          `screen ${screen.id} 的 children 引用未知页面: ${childId}`,
        );
      }
    }
  }

  for (const tab of spec.navigation?.tabs ?? []) {
    if (typeof tab === "string" && tab && !screenIds.has(tab)) {
      errors.push(`navigation.tabs 引用未知 screen: ${tab}`);
    }
  }

  for (const [entityIndex, rawEntity] of (spec.entities ?? []).entries()) {
    if (!rawEntity || typeof rawEntity !== "object") continue;
    const entity = rawEntity as Record<string, unknown>;
    const entityName = typeof entity.name === "string" ? entity.name.trim() : "";
    if (entityName && !identifierPattern.test(entityName)) {
      errors.push(`entities[${entityIndex}].name 须为安全标识符（字母或下划线开头，仅字母数字下划线）`);
    }

    if (Array.isArray(entity.fields)) {
      for (const [fieldIndex, rawField] of entity.fields.entries()) {
        if (!rawField || typeof rawField !== "object") continue;
        const field = rawField as Record<string, unknown>;
        const fieldName = typeof field.name === "string" ? field.name.trim() : "";
        if (fieldName && !identifierPattern.test(fieldName)) {
          errors.push(`entities[${entityIndex}].fields[${fieldIndex}].name 须为安全标识符`);
        }
      }
    }

    if (Array.isArray(entity.relations)) {
      for (const [relationIndex, rawRelation] of entity.relations.entries()) {
        if (!rawRelation || typeof rawRelation !== "object") continue;
        const relation = rawRelation as Record<string, unknown>;
        const target = typeof relation.target === "string" ? relation.target.trim() : "";
        if (target && !identifierPattern.test(target)) {
          errors.push(`entities[${entityIndex}].relations[${relationIndex}].target 须为安全标识符`);
        }
      }
    }
  }

  return errors;
}

export function validateAppSpec(data: unknown): AppSpecValidationResult {
  const version = resolveSchemaVersion(data);
  if (!version) {
    const rawVersion =
      data && typeof data === "object"
        ? (data as Record<string, unknown>).specVersion
        : undefined;
    return {
      ok: false,
      errors: [
        rawVersion == null
          ? "/specVersion must be present"
          : `/specVersion 不支持的版本：${String(rawVersion)}`,
      ],
    };
  }

  const validate = getValidator(version);
  if (!validate(data)) {
    const errors = (validate.errors ?? []).map(
      (e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`,
    );
    return { ok: false, errors };
  }

  const spec = data as AppSpec;
  const semanticErrors = validateAppSpecSemantics(spec);
  if (semanticErrors.length > 0) {
    return { ok: false, errors: semanticErrors };
  }

  return { ok: true, spec };
}
