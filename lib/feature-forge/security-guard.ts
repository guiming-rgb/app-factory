import path from "path";
import type {
  FeatureForgeCustomEntity,
  FeatureForgeEntityFieldType,
  ForgedFeatureBundle,
  ForgedFile,
} from "./types";
import {
  FEATURE_FORGE_MAX_FILES_PER_FEATURE,
  FEATURE_FORGE_MAX_TOTAL_FILES,
} from "./types";

export const MAX_FILE_BYTES = 20 * 1024;
export const MAX_FILE_LINES = 500;
export const MAX_FEATURE_BYTES = 45 * 1024;

const FEATURE_ID_RE = /^[a-z][a-z0-9_]{1,32}$/;
const FILE_NAME_RE = /^[a-z][a-z0-9_]{1,40}\.dart$/;

const RESERVED_FEATURE_IDS = new Set([
  "auth",
  "profile",
  "privacy",
  "todo_list",
  "core",
  "generated",
  "router",
  "custom",
]);

/** 白名单 Material 图标：不在表内时自动降级，避免 LLM 编造不存在的图标导致编译失败 */
export const ALLOWED_MATERIAL_ICONS = new Set([
  "Icons.auto_awesome_outlined",
  "Icons.timer_outlined",
  "Icons.calculate_outlined",
  "Icons.fitness_center_outlined",
  "Icons.self_improvement_outlined",
  "Icons.favorite_outline",
  "Icons.insights_outlined",
  "Icons.tune_outlined",
  "Icons.track_changes_outlined",
  "Icons.checklist_outlined",
  "Icons.calendar_today_outlined",
  "Icons.trending_up_outlined",
  "Icons.bolt_outlined",
  "Icons.spa_outlined",
  "Icons.restaurant_menu_outlined",
  "Icons.local_fire_department_outlined",
  "Icons.speed_outlined",
  "Icons.psychology_outlined",
  "Icons.workspace_premium_outlined",
  "Icons.explore_outlined",
  "Icons.qr_code_scanner_outlined",
  "Icons.wallet_outlined",
  "Icons.savings_outlined",
  "Icons.receipt_long_outlined",
  "Icons.menu_book_outlined",
  "Icons.school_outlined",
]);

export const DEFAULT_CUSTOM_ICON = "Icons.auto_awesome_outlined";

/** 白名单允许的外部 Dart / Flutter 包导入（默认拒绝一切未列出的库，如 dart:io / dart:ffi / package:http） */
export const ALLOWED_PACKAGE_IMPORTS = new Set([
  "dart:core",
  "dart:math",
  "dart:async",
  "dart:convert",
  "package:flutter/material.dart",
  "package:flutter/services.dart",
  "package:flutter/widgets.dart",
  "package:flutter/foundation.dart",
  "package:flutter/cupertino.dart",
  "package:go_router/go_router.dart",
  "package:fl_chart/fl_chart.dart",
  "package:intl/intl.dart",
  "package:shared_preferences/shared_preferences.dart",
  "package:flutter_riverpod/flutter_riverpod.dart",
]);

const ALLOWED_ENTITY_FIELD_TYPES = new Set<FeatureForgeEntityFieldType>([
  "string",
  "int",
  "float",
  "bool",
  "date",
  "datetime",
  "uuid",
  "json",
]);

/** 与 scripts/verify-generated-apps.mjs 保持一致的用户可见占位文案黑线 */
const PLACEHOLDER_TEXT_RE =
  /占位|脚手架|待实现|敬请期待|Coming soon|Lorem ipsum|Spec placeholder|via\.placeholder\.com/i;

/** 空事件回调检查 */
const EMPTY_HANDLER_RE = /\bon[A-Z]\w*:\s*\(\s*\w*\s*\)\s*(async\s*)?\{\s*\}/;

/** 危险 API 与凭据硬编码兜底扫描 */
const FORBIDDEN_SNIPPET_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\bProcess\.(run|start|runSync|killPid)\b/, label: "禁止调用系统进程 API" },
  { re: /\bHttpClient\b/, label: "禁止直接使用 dart:io HttpClient" },
  { re: /\bWebSocket\.connect\b/, label: "禁止直接发起裸 WebSocket 连接" },
  { re: /\bRawSocket\b|\bSocket\.connect\b/, label: "禁止裸 Socket 连接" },
  { re: /\bsk-[a-zA-Z0-9]{20,}\b/, label: "检测到疑似硬编码 API 密钥 (sk-*)" },
  { re: /\bghp_[a-zA-Z0-9]{20,}\b/, label: "检测到疑似硬编码 GitHub Token" },
];

export function sanitizeIcon(icon: unknown): string {
  if (typeof icon === "string" && ALLOWED_MATERIAL_ICONS.has(icon.trim())) {
    return icon.trim();
  }
  return DEFAULT_CUSTOM_ICON;
}

export function isValidFeatureId(featureId: string): boolean {
  return FEATURE_ID_RE.test(featureId) && !RESERVED_FEATURE_IDS.has(featureId);
}

/** 路径白名单：仅允许 lib/features/custom/<featureId>/<snake_case>.dart */
export function validateFeatureFilePath(
  featureId: string,
  relativePath: string
): string | null {
  if (!isValidFeatureId(featureId)) {
    return `非法 featureId: ${featureId}`;
  }
  if (!relativePath || relativePath.includes("\0") || relativePath.includes("\\")) {
    return `非法文件路径: ${relativePath}`;
  }
  if (relativePath.startsWith("/") || relativePath.includes("..")) {
    return `禁止绝对路径或路径穿越: ${relativePath}`;
  }
  const normalized = path.posix.normalize(relativePath);
  if (normalized !== relativePath) {
    return `路径未规范化: ${relativePath}`;
  }
  const prefix = `lib/features/custom/${featureId}/`;
  if (!normalized.startsWith(prefix)) {
    return `越界路径（仅允许写入 ${prefix}）: ${relativePath}`;
  }
  const remainder = normalized.slice(prefix.length);
  if (remainder.includes("/") || !FILE_NAME_RE.test(remainder)) {
    return `文件名不合法（仅允许单层小写下划线 .dart 文件）: ${relativePath}`;
  }
  return null;
}

function isAllowedRelativeImport(
  featureId: string,
  fromRelativePath: string,
  importUri: string
): boolean {
  if (!importUri || importUri.includes("\\") || importUri.startsWith("/")) {
    return false;
  }
  const fromDir = path.posix.dirname(fromRelativePath);
  const resolved = path.posix.normalize(path.posix.join(fromDir, importUri));
  if (resolved.startsWith("..") || !resolved.endsWith(".dart")) {
    return false;
  }
  if (resolved.startsWith(`lib/features/custom/${featureId}/`)) {
    return true;
  }
  if (
    resolved.startsWith("lib/core/data/") ||
    resolved.startsWith("lib/core/entity/") ||
    resolved.startsWith("lib/core/theme/") ||
    resolved.startsWith("lib/core/widgets/") ||
    resolved === "lib/generated/app_schema.dart"
  ) {
    return true;
  }
  return false;
}

/** 扫描并按白名单校验 Dart 文件中的所有 import / export / part 指令 */
export function validateDartImports(
  featureId: string,
  relativePath: string,
  content: string
): string[] {
  const errors: string[] = [];

  // 禁止 part / part of 跨文件绕过审查
  if (/^\s*part\s+(?:of\s+)?["']/m.test(content)) {
    errors.push(`${relativePath}: 禁止使用 part / part of 指令`);
  }

  const directiveRe =
    /^\s*(?:import|export)\s+(['"])([^'"]+)\1(?:\s+deferred\s+as\b)?/gm;
  let match: RegExpExecArray | null;
  while ((match = directiveRe.exec(content)) !== null) {
    const fullStmt = match[0];
    const uri = match[2].trim();
    if (/\bdeferred\s+as\b/.test(fullStmt)) {
      errors.push(`${relativePath}: 禁止 deferred 导入 (${uri})`);
      continue;
    }
    if (uri.startsWith("dart:") || uri.startsWith("package:")) {
      if (!ALLOWED_PACKAGE_IMPORTS.has(uri)) {
        errors.push(`${relativePath}: 导入不在白名单中 (${uri})`);
      }
    } else if (!isAllowedRelativeImport(featureId, relativePath, uri)) {
      errors.push(`${relativePath}: 相对路径导入越界 (${uri})`);
    }
  }

  // 检查是否使用了未在常规 import 行中的动态/多行拼接指令
  const rawImportLines = content
    .split("\n")
    .filter((line) => /^\s*(import|export)\s+/.test(line));
  for (const line of rawImportLines) {
    if (!/^\s*(import|export)\s+['"][^'"]+['"]/.test(line)) {
      errors.push(`${relativePath}: 无法静态解析的导入语句 (${line.trim().slice(0, 80)})`);
    }
  }

  return errors;
}

export function validateSingleForgedFile(
  featureId: string,
  file: ForgedFile,
  expectedEntryFile?: string,
  expectedWidgetClass?: string
): string[] {
  const errors: string[] = [];
  const pathErr = validateFeatureFilePath(featureId, file.relativePath);
  if (pathErr) {
    errors.push(pathErr);
    return errors;
  }

  const content = file.content;
  if (!content || content.trim().length === 0) {
    errors.push(`${file.relativePath}: 文件内容为空`);
    return errors;
  }

  const byteLen = Buffer.byteLength(content, "utf8");
  if (byteLen > MAX_FILE_BYTES) {
    errors.push(
      `${file.relativePath}: 文件大小 ${byteLen} 字节超过上限 ${MAX_FILE_BYTES}`
    );
  }

  const lines = content.split("\n");
  if (lines.length > MAX_FILE_LINES) {
    errors.push(
      `${file.relativePath}: 行数 ${lines.length} 超过上限 ${MAX_FILE_LINES}`
    );
  }

  errors.push(...validateDartImports(featureId, file.relativePath, content));

  lines.forEach((rawLine, idx) => {
    const trimmed = rawLine.trim();
    if (/^(\/\/|\/\*|\*)/.test(trimmed)) return;
    const placeholderHit = trimmed.match(PLACEHOLDER_TEXT_RE);
    if (placeholderHit) {
      errors.push(
        `${file.relativePath}:${idx + 1} 含占位文案 (${placeholderHit[0]})`
      );
    }
  });

  if (EMPTY_HANDLER_RE.test(content)) {
    errors.push(`${file.relativePath}: 含空交互事件回调`);
  }

  for (const rule of FORBIDDEN_SNIPPET_PATTERNS) {
    if (rule.re.test(content)) {
      errors.push(`${file.relativePath}: ${rule.label}`);
    }
  }

  if (expectedEntryFile && expectedWidgetClass && file.relativePath === expectedEntryFile) {
    const classRe = new RegExp(
      `\\bclass\\s+${expectedWidgetClass}\\s+extends\\s+(?:StatelessWidget|StatefulWidget|ConsumerWidget|ConsumerStatefulWidget)\\b`
    );
    if (!classRe.test(content)) {
      errors.push(
        `${file.relativePath}: 入口文件缺少预期的 Widget 类声明 ${expectedWidgetClass}`
      );
    }
  }

  return errors;
}

export function validateForgedFeatureBundle(
  bundle: ForgedFeatureBundle,
  existingFileCount = 0
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  const { item, files } = bundle;

  if (!isValidFeatureId(item.featureId)) {
    errors.push(`非法 featureId: ${item.featureId}`);
  }
  if (!Array.isArray(files) || files.length === 0) {
    errors.push("未生成任何文件");
    return { ok: false, errors };
  }
  if (files.length > FEATURE_FORGE_MAX_FILES_PER_FEATURE) {
    errors.push(
      `单功能文件数 ${files.length} 超过上限 ${FEATURE_FORGE_MAX_FILES_PER_FEATURE}`
    );
  }
  if (existingFileCount + files.length > FEATURE_FORGE_MAX_TOTAL_FILES) {
    errors.push(
      `累计自定义文件数 ${existingFileCount + files.length} 超过上限 ${FEATURE_FORGE_MAX_TOTAL_FILES}`
    );
  }

  const seenPaths = new Set<string>();
  let totalBytes = 0;
  let hasEntry = false;

  for (const file of files) {
    if (seenPaths.has(file.relativePath)) {
      errors.push(`重复的文件路径: ${file.relativePath}`);
      continue;
    }
    seenPaths.add(file.relativePath);
    totalBytes += Buffer.byteLength(file.content ?? "", "utf8");
    if (file.relativePath === item.entryFile) {
      hasEntry = true;
    }
    errors.push(
      ...validateSingleForgedFile(
        item.featureId,
        file,
        item.entryFile,
        item.entryWidgetClass
      )
    );
  }

  if (!hasEntry) {
    errors.push(`缺少入口文件 ${item.entryFile}`);
  }
  if (totalBytes > MAX_FEATURE_BYTES) {
    errors.push(
      `单功能总大小 ${totalBytes} 字节超过上限 ${MAX_FEATURE_BYTES}`
    );
  }

  return { ok: errors.length === 0, errors };
}

/** 校验并清洗自定义实体（绝不让 LLM 写 SQL，仅允许安全字段白名单） */
export function sanitizeCustomEntities(
  rawEntities: unknown,
  existingEntityNames: Set<string>
): FeatureForgeCustomEntity[] {
  if (!Array.isArray(rawEntities)) return [];
  const result: FeatureForgeCustomEntity[] = [];
  const seen = new Set<string>(existingEntityNames);
  const identRe = /^[a-z][a-z0-9_]{1,40}$/;

  for (const raw of rawEntities.slice(0, 2)) {
    if (!raw || typeof raw !== "object") continue;
    const obj = raw as Record<string, unknown>;
    const rawName = typeof obj.name === "string" ? obj.name.trim().toLowerCase() : "";
    const normalizedName = rawName.startsWith("custom_") ? rawName : `custom_${rawName}`;
    if (!identRe.test(normalizedName) || seen.has(normalizedName)) continue;

    const rawFields = Array.isArray(obj.fields) ? obj.fields : [];
    const fields: FeatureForgeCustomEntity["fields"] = [];
    const seenFields = new Set<string>(["id", "owner_id", "created_at", "updated_at"]);
    for (const rf of rawFields.slice(0, 12)) {
      if (!rf || typeof rf !== "object") continue;
      const fo = rf as Record<string, unknown>;
      const fname = typeof fo.name === "string" ? fo.name.trim().toLowerCase() : "";
      const ftype = typeof fo.type === "string" ? fo.type.trim().toLowerCase() : "";
      if (
        !identRe.test(fname) ||
        seenFields.has(fname) ||
        !ALLOWED_ENTITY_FIELD_TYPES.has(ftype as FeatureForgeEntityFieldType)
      ) {
        continue;
      }
      seenFields.add(fname);
      fields.push({
        name: fname,
        type: ftype as FeatureForgeEntityFieldType,
        ...(fo.required === true ? { required: true } : {}),
      });
    }
    if (fields.length === 0) continue;
    seen.add(normalizedName);
    result.push({
      name: normalizedName,
      fields,
      ...(obj.public === true ? { public: true } : {}),
    });
  }

  return result;
}
