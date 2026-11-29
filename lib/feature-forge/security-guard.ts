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
const RELATIVE_IMPORT_SAFE_RE = /^[a-zA-Z0-9_./]+$/;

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

/** PostgreSQL 保留关键字与系统保留列名（禁止用于自定义实体名与字段名，避免迁移 DDL 语法错误或覆写系统列） */
export const SQL_RESERVED_IDENTIFIERS = new Set([
  "id",
  "owner_id",
  "user_id",
  "created_at",
  "updated_at",
  "all",
  "analyse",
  "analyze",
  "and",
  "any",
  "array",
  "as",
  "asc",
  "asymmetric",
  "authorization",
  "binary",
  "both",
  "case",
  "cast",
  "check",
  "collate",
  "collation",
  "column",
  "concurrently",
  "constraint",
  "create",
  "cross",
  "current_catalog",
  "current_date",
  "current_role",
  "current_schema",
  "current_time",
  "current_timestamp",
  "current_user",
  "default",
  "deferrable",
  "desc",
  "distinct",
  "do",
  "else",
  "end",
  "except",
  "false",
  "fetch",
  "for",
  "foreign",
  "freeze",
  "from",
  "full",
  "grant",
  "group",
  "having",
  "ilike",
  "in",
  "initially",
  "inner",
  "intersect",
  "into",
  "is",
  "isnull",
  "join",
  "lateral",
  "leading",
  "left",
  "like",
  "limit",
  "localtime",
  "localtimestamp",
  "natural",
  "not",
  "notnull",
  "null",
  "offset",
  "on",
  "only",
  "or",
  "order",
  "outer",
  "overlaps",
  "placing",
  "primary",
  "references",
  "returning",
  "right",
  "select",
  "session_user",
  "similar",
  "some",
  "symmetric",
  "system_user",
  "table",
  "tablesample",
  "then",
  "to",
  "trailing",
  "true",
  "union",
  "unique",
  "user",
  "using",
  "variadic",
  "verbose",
  "when",
  "where",
  "window",
  "with",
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

/** 危险 API 与凭据硬编码纵深防御扫描（作用于剥离注释后的源码） */
const FORBIDDEN_SNIPPET_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\bProcess\s*\.\s*(run|start|runSync|killPid)\b/, label: "禁止调用系统进程 API" },
  { re: /\bPlatform\s*\.\s*environment\b/, label: "禁止读取系统环境变量 Platform.environment" },
  { re: /\bDynamicLibrary\b/, label: "禁止使用 FFI DynamicLibrary" },
  { re: /\bIsolate\s*\.\s*spawn\b/, label: "禁止使用 Isolate.spawn" },
  { re: /\bHttpClient\b/, label: "禁止直接使用 dart:io HttpClient" },
  { re: /\bWebSocket\s*\.\s*connect\b/, label: "禁止直接发起裸 WebSocket 连接" },
  { re: /\bRawSocket\b|\bSocket\s*\.\s*connect\b/, label: "禁止裸 Socket 连接" },
  { re: /\bsk-[a-zA-Z0-9]{20,}\b/, label: "检测到疑似硬编码 API 密钥 (sk-*)" },
  { re: /\bghp_[a-zA-Z0-9]{20,}\b/, label: "检测到疑似硬编码 GitHub Token" },
];

type DartToken =
  | { kind: "ident"; text: string; line: number }
  | {
      kind: "string";
      value: string;
      raw: boolean;
      triple: boolean;
      hasInterpolation: boolean;
      line: number;
    }
  | { kind: "punct"; text: string; line: number };

type DartLexResult = {
  tokens: DartToken[];
  codeWithoutComments: string;
  lexErrors: string[];
};

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_$]/.test(ch);
}

function isIdentPart(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch);
}

/**
 * 字符级 Dart 词法分析器：
 * - 完整剥离单行注释与 Dart 嵌套块注释（保留换行符维持行号对齐）；
 * - 精确识别普通字符串、三引号字符串与原始字符串 r'' / r""（含插值大括号配平）；
 * - 输出 token 流与去注释源码，避免基于行首正则的注释/多语句/条件导入绕过。
 */
export function lexDartSource(content: string): DartLexResult {
  const tokens: DartToken[] = [];
  const lexErrors: string[] = [];
  const outChars: string[] = [];

  let i = 0;
  let line = 1;
  const n = content.length;

  const scanString = (isRaw: boolean): void => {
    const startLine = line;
    const startIdx = i;
    if (isRaw) {
      outChars.push(content[i]!);
      i++;
    }
    const quote = content[i]!;
    const isTriple = content[i + 1] === quote && content[i + 2] === quote;
    const delimLen = isTriple ? 3 : 1;
    for (let k = 0; k < delimLen; k++) {
      outChars.push(content[i]!);
      i++;
    }

    let value = "";
    let hasInterpolation = false;
    let closed = false;

    while (i < n) {
      const ch = content[i]!;
      if (isTriple) {
        if (ch === quote && content[i + 1] === quote && content[i + 2] === quote) {
          for (let k = 0; k < 3; k++) {
            outChars.push(content[i]!);
            i++;
          }
          closed = true;
          break;
        }
      } else if (ch === quote) {
        outChars.push(ch);
        i++;
        closed = true;
        break;
      }

      if (!isRaw && ch === "\\") {
        outChars.push(ch);
        value += ch;
        i++;
        if (i < n) {
          const next = content[i]!;
          if (next === "\n") line++;
          outChars.push(next);
          value += next;
          i++;
        }
        continue;
      }

      if (!isRaw && ch === "$") {
        hasInterpolation = true;
        if (content[i + 1] === "{") {
          outChars.push("$", "{");
          value += "${";
          i += 2;
          let interpDepth = 1;
          while (i < n && interpDepth > 0) {
            const ic = content[i]!;
            if (ic === "\n") line++;
            if (ic === "{") interpDepth++;
            else if (ic === "}") interpDepth--;
            outChars.push(ic);
            value += ic;
            i++;
          }
          continue;
        }
      }

      if (ch === "\n") line++;
      outChars.push(ch);
      value += ch;
      i++;
    }

    if (!closed) {
      lexErrors.push(`第 ${startLine} 行存在未闭合的字符串字面量（偏移 ${startIdx}）`);
    }

    tokens.push({
      kind: "string",
      value,
      raw: isRaw,
      triple: isTriple,
      hasInterpolation,
      line: startLine,
    });
  };

  while (i < n) {
    const ch = content[i]!;
    const next = content[i + 1];

    // 1. 单行注释 // ...
    if (ch === "/" && next === "/") {
      outChars.push(" ", " ");
      i += 2;
      while (i < n && content[i] !== "\n") {
        outChars.push(" ");
        i++;
      }
      continue;
    }

    // 2. 块注释 /* ... */（支持 Dart 嵌套块注释）
    if (ch === "/" && next === "*") {
      const startLine = line;
      outChars.push(" ", " ");
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (content[i] === "/" && content[i + 1] === "*") {
          depth++;
          outChars.push(" ", " ");
          i += 2;
          continue;
        }
        if (content[i] === "*" && content[i + 1] === "/") {
          depth--;
          outChars.push(" ", " ");
          i += 2;
          continue;
        }
        if (content[i] === "\n") {
          line++;
          outChars.push("\n");
        } else {
          outChars.push(" ");
        }
        i++;
      }
      if (depth > 0) {
        lexErrors.push(`第 ${startLine} 行存在未闭合的块注释`);
      }
      continue;
    }

    // 3. 原始字符串 r'...' / r"..." / r'''...''' / r"""..."""
    if (
      ch === "r" &&
      (next === "'" || next === '"') &&
      (i === 0 || !isIdentPart(content[i - 1]!))
    ) {
      scanString(true);
      continue;
    }

    // 4. 普通与三引号字符串
    if (ch === "'" || ch === '"') {
      scanString(false);
      continue;
    }

    // 5. 空白字符
    if (/\s/.test(ch)) {
      if (ch === "\n") line++;
      outChars.push(ch);
      i++;
      continue;
    }

    // 6. 标识符 / 关键字
    if (isIdentStart(ch)) {
      const startLine = line;
      let text = "";
      while (i < n && isIdentPart(content[i]!)) {
        text += content[i]!;
        outChars.push(content[i]!);
        i++;
      }
      tokens.push({ kind: "ident", text, line: startLine });
      continue;
    }

    // 7. 标点符号
    outChars.push(ch);
    tokens.push({ kind: "punct", text: ch, line });
    i++;
  }

  return {
    tokens,
    codeWithoutComments: outChars.join(""),
    lexErrors,
  };
}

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
  if (!importUri || !RELATIVE_IMPORT_SAFE_RE.test(importUri) || importUri.startsWith("/")) {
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

/** 校验单条 import 语句尾部的合法白名单语法：仅允许可选 `as <id>` 及 `show/hide <id>(,<id>)*` */
function validateImportTailTokens(
  relativePath: string,
  line: number,
  tail: DartToken[]
): string[] {
  const errors: string[] = [];
  let idx = 0;
  let seenAs = false;

  while (idx < tail.length) {
    const tok = tail[idx]!;
    if (tok.kind === "ident" && tok.text === "if") {
      errors.push(`${relativePath}:${line} 禁止条件导入 (if)`);
      return errors;
    }
    if (tok.kind === "ident" && tok.text === "deferred") {
      errors.push(`${relativePath}:${line} 禁止 deferred 延迟导入`);
      return errors;
    }
    if (tok.kind === "string") {
      errors.push(`${relativePath}:${line} import 指令禁止包含多个 URI`);
      return errors;
    }
    if (tok.kind === "ident" && tok.text === "as") {
      if (seenAs) {
        errors.push(`${relativePath}:${line} import 指令重复出现 as 别名`);
        return errors;
      }
      const alias = tail[idx + 1];
      if (!alias || alias.kind !== "ident") {
        errors.push(`${relativePath}:${line} import as 缺少合法标识符`);
        return errors;
      }
      seenAs = true;
      idx += 2;
      continue;
    }
    if (tok.kind === "ident" && (tok.text === "show" || tok.text === "hide")) {
      idx++;
      if (idx >= tail.length || tail[idx]!.kind !== "ident") {
        errors.push(`${relativePath}:${line} import ${tok.text} 缺少标识符`);
        return errors;
      }
      idx++;
      while (idx < tail.length) {
        const comma = tail[idx];
        if (!comma || comma.kind !== "punct" || comma.text !== ",") break;
        idx++;
        if (idx >= tail.length || tail[idx]!.kind !== "ident") {
          errors.push(`${relativePath}:${line} import ${tok.text} 逗号后缺少标识符`);
          return errors;
        }
        idx++;
      }
      continue;
    }
    errors.push(
      `${relativePath}:${line} 无法静态解析的 import 修饰语法 (${tok.text})`
    );
    return errors;
  }

  return errors;
}

/** 词法级全文件扫描 Dart 指令（不受行首注释、同行多语句、条件导入、多行拆分绕过影响） */
export function validateDartImports(
  featureId: string,
  relativePath: string,
  content: string,
  preLexed?: DartLexResult
): string[] {
  const lex = preLexed ?? lexDartSource(content);
  const errors: string[] = [];

  for (const lexErr of lex.lexErrors) {
    errors.push(`${relativePath}: ${lexErr}`);
  }

  const { tokens } = lex;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok.kind === "punct") {
      if (tok.text === "{") braceDepth++;
      else if (tok.text === "}") braceDepth = Math.max(0, braceDepth - 1);
      else if (tok.text === "(") parenDepth++;
      else if (tok.text === ")") parenDepth = Math.max(0, parenDepth - 1);
      else if (tok.text === "[") bracketDepth++;
      else if (tok.text === "]") bracketDepth = Math.max(0, bracketDepth - 1);
      i++;
      continue;
    }

    if (
      braceDepth === 0 &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      tok.kind === "ident" &&
      (tok.text === "import" || tok.text === "export" || tok.text === "part")
    ) {
      const prev = i > 0 ? tokens[i - 1] : null;
      const next = tokens[i + 1];
      // 判断是否为 Dart 顶层指令（文件首、分号后、注解后，或后直接跟字符串/of）
      const atStatementBoundary =
        prev === null ||
        (prev.kind === "punct" && (prev.text === ";" || prev.text === ")")) ||
        next?.kind === "string" ||
        (tok.text === "part" && next?.kind === "ident" && next.text === "of");

      if (atStatementBoundary) {
        // 收集直到顶层分号 ; 为止的整条指令
        const stmtTokens: DartToken[] = [tok];
        let j = i + 1;
        let pDepth = 0;
        let bDepth = 0;
        let foundSemi = false;
        while (j < tokens.length) {
          const cur = tokens[j]!;
          if (cur.kind === "punct") {
            if (cur.text === "(") pDepth++;
            else if (cur.text === ")") pDepth = Math.max(0, pDepth - 1);
            else if (cur.text === "[") bDepth++;
            else if (cur.text === "]") bDepth = Math.max(0, bDepth - 1);
            else if (cur.text === ";" && pDepth === 0 && bDepth === 0) {
              foundSemi = true;
              j++;
              break;
            }
          }
          stmtTokens.push(cur);
          j++;
        }

        if (!foundSemi) {
          errors.push(`${relativePath}:${tok.line} ${tok.text} 指令缺少分号终止符`);
        } else if (tok.text === "export") {
          errors.push(`${relativePath}:${tok.line} 禁止使用 export 指令`);
        } else if (tok.text === "part") {
          errors.push(`${relativePath}:${tok.line} 禁止使用 part / part of 指令`);
        } else {
          // import 指令严格白名单解析
          const uriTok = stmtTokens[1];
          if (!uriTok || uriTok.kind !== "string") {
            errors.push(`${relativePath}:${tok.line} 无法静态解析的 import 指令（缺少引号 URI）`);
          } else if (uriTok.raw || uriTok.triple || uriTok.hasInterpolation) {
            errors.push(
              `${relativePath}:${tok.line} import URI 禁止使用原始字符串、三引号或字符串插值`
            );
          } else if (
            /[\s\\%\0]/.test(uriTok.value) ||
            uriTok.value.length === 0
          ) {
            errors.push(
              `${relativePath}:${tok.line} import URI 含非法字符或百分号编码 (${uriTok.value})`
            );
          } else {
            const uri = uriTok.value;
            if (uri.startsWith("dart:") || uri.startsWith("package:")) {
              if (!ALLOWED_PACKAGE_IMPORTS.has(uri)) {
                errors.push(`${relativePath}:${tok.line} 导入不在白名单中 (${uri})`);
              }
            } else if (!isAllowedRelativeImport(featureId, relativePath, uri)) {
              errors.push(`${relativePath}:${tok.line} 相对路径导入越界 (${uri})`);
            }
            errors.push(
              ...validateImportTailTokens(relativePath, tok.line, stmtTokens.slice(2))
            );
          }
        }

        i = j;
        continue;
      }
    }

    i++;
  }

  return errors;
}

/**
 * 基于去注释源码扫描空交互事件回调：
 * 覆盖零参/单参/多参/带类型/默认参数后的空块 `{}`（含原注释已剥除）以及 `=> null` / `=> {}`。
 */
export function findEmptyEventHandlers(
  relativePath: string,
  codeWithoutComments: string
): string[] {
  const errors: string[] = [];
  const labelRe = /\bon[A-Z]\w*\s*:\s*/g;
  let match: RegExpExecArray | null;

  while ((match = labelRe.exec(codeWithoutComments)) !== null) {
    let idx = match.index + match[0].length;
    if (codeWithoutComments[idx] !== "(") continue;

    // 括号配平解析任意参数列表（支持类型、多参数、泛型、默认值等）
    let depth = 1;
    idx++;
    while (idx < codeWithoutComments.length && depth > 0) {
      const c = codeWithoutComments[idx]!;
      if (c === "(") depth++;
      else if (c === ")") depth--;
      idx++;
    }
    if (depth !== 0) continue;

    // 跳过空白与可选 async / sync* / async*
    const rest = codeWithoutComments.slice(idx);
    const bodyMatch = rest.match(/^\s*(?:(?:async|sync)\*?\s*)?(\{\s*\}|=>\s*(?:null|(?:const\s+)?(?:<[^>]+>\s*)?\{\s*\})\s*(?:[,);\]]|$))/);
    if (bodyMatch) {
      const lineNo = codeWithoutComments.slice(0, match.index).split("\n").length;
      errors.push(`${relativePath}:${lineNo} 含空交互事件回调`);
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

  const lexed = lexDartSource(content);
  errors.push(...validateDartImports(featureId, file.relativePath, content, lexed));

  // 在已剥离注释（保留字符串与行号）的源码上检测占位文案，彻底封杀行首 /* ... */ 伪装绕过
  lexed.codeWithoutComments.split("\n").forEach((cleanLine, idx) => {
    const placeholderHit = cleanLine.match(PLACEHOLDER_TEXT_RE);
    if (placeholderHit) {
      errors.push(
        `${file.relativePath}:${idx + 1} 含占位文案 (${placeholderHit[0]})`
      );
    }
  });

  errors.push(...findEmptyEventHandlers(file.relativePath, lexed.codeWithoutComments));

  for (const rule of FORBIDDEN_SNIPPET_PATTERNS) {
    if (rule.re.test(lexed.codeWithoutComments)) {
      errors.push(`${file.relativePath}: ${rule.label}`);
    }
  }

  if (expectedEntryFile && expectedWidgetClass && file.relativePath === expectedEntryFile) {
    const classRe = new RegExp(
      `\\bclass\\s+${expectedWidgetClass}\\s+extends\\s+(?:StatelessWidget|StatefulWidget|ConsumerWidget|ConsumerStatefulWidget)\\b`
    );
    if (!classRe.test(lexed.codeWithoutComments)) {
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

/** 校验并清洗自定义实体（绝不让 LLM 写 SQL，仅允许非保留字的安全标识符与字段类型白名单） */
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
    const bareName = rawName.replace(/^custom_/, "");
    const normalizedName = rawName.startsWith("custom_") ? rawName : `custom_${rawName}`;
    if (
      !bareName ||
      !identRe.test(normalizedName) ||
      SQL_RESERVED_IDENTIFIERS.has(normalizedName) ||
      SQL_RESERVED_IDENTIFIERS.has(bareName) ||
      seen.has(normalizedName)
    ) {
      continue;
    }

    const rawFields = Array.isArray(obj.fields) ? obj.fields : [];
    const fields: FeatureForgeCustomEntity["fields"] = [];
    const seenFields = new Set<string>(SQL_RESERVED_IDENTIFIERS);
    for (const rf of rawFields.slice(0, 12)) {
      if (!rf || typeof rf !== "object") continue;
      const fo = rf as Record<string, unknown>;
      const fname = typeof fo.name === "string" ? fo.name.trim().toLowerCase() : "";
      const ftype = typeof fo.type === "string" ? fo.type.trim().toLowerCase() : "";
      if (
        !identRe.test(fname) ||
        SQL_RESERVED_IDENTIFIERS.has(fname) ||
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
