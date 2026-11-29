import path from "path";
import { entityTableName } from "@/lib/app-spec/entity-scaffold";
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
export const MAX_FILE_LINES = 650;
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
  "ctid",
  "xmin",
  "xmax",
  "cmin",
  "cmax",
  "tableoid",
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
  {
    re: /\b(?:MethodChannel|EventChannel|BasicMessageChannel|OptionalMethodChannel|SystemChannels|BinaryMessenger)\b/,
    label: "禁止直接调用平台通道 API (MethodChannel / SystemChannels)",
  },
  {
    re: /\bImage\s*\.\s*network\b|\bNetworkImage\b/,
    label: "禁止直接加载外部网络图片 (Image.network / NetworkImage)",
  },
  {
    re: /\bUri\s*\.\s*(?:http|https)\s*\(/,
    label: "禁止使用 Uri.http / Uri.https 构造外联地址",
  },
  {
    re: /\bpragma\s*\(/,
    label: "禁止使用 pragma 编译器指令构造",
  },
  { re: /\bsk-proj-[a-zA-Z0-9_-]{20,}\b/, label: "检测到疑似硬编码 API 密钥 (sk-proj-*)" },
  { re: /\bsk-[a-zA-Z0-9]{20,}\b/, label: "检测到疑似硬编码 API 密钥 (sk-*)" },
  { re: /\bsk_(?:live|test)_[a-zA-Z0-9]{16,}\b/, label: "检测到疑似硬编码 Stripe 密钥 (sk_live_/sk_test_)" },
  { re: /\bghp_[a-zA-Z0-9]{20,}\b/, label: "检测到疑似硬编码 GitHub Token" },
  { re: /\bgithub_pat_[a-zA-Z0-9_]{20,}\b/, label: "检测到疑似硬编码 GitHub Fine-Grained Token" },
  { re: /\bAKIA[0-9A-Z]{16}\b/, label: "检测到疑似硬编码 AWS Access Key (AKIA*)" },
  {
    re: /\beyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\b/,
    label: "检测到疑似硬编码 JWT 凭据 (eyJ...)",
  },
];

const SECRET_STRING_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /sk-proj-[a-zA-Z0-9_-]{20,}/, label: "检测到疑似硬编码 API 密钥 (sk-proj-*)" },
  { re: /sk-[a-zA-Z0-9]{20,}/, label: "检测到疑似硬编码 API 密钥 (sk-*)" },
  { re: /sk_(?:live|test)_[a-zA-Z0-9]{16,}/, label: "检测到疑似硬编码 Stripe 密钥 (sk_live_/sk_test_)" },
  { re: /ghp_[a-zA-Z0-9]{20,}/, label: "检测到疑似硬编码 GitHub Token" },
  { re: /github_pat_[a-zA-Z0-9_]{20,}/, label: "检测到疑似硬编码 GitHub Fine-Grained Token" },
  { re: /AKIA[0-9A-Z]{16}/, label: "检测到疑似硬编码 AWS Access Key (AKIA*)" },
  {
    re: /eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}/,
    label: "检测到疑似硬编码 JWT 凭据 (eyJ...)",
  },
];

const ALLOWED_EXTERNAL_URL_HOSTS = new Set(["localhost", "127.0.0.1", "example.com"]);
const ROUTE_PATH_RE = /^\/custom\/[a-z][a-z0-9_]{1,39}$/;
const WIDGET_CLASS_RE = /^[A-Z][A-Za-z0-9_]{1,60}$/;
const MATERIAL_ICON_RE = /^Icons\.[a-z][a-z0-9_]{1,48}$/;
const ALLOWED_ENTRY_POINTS = new Set(["dashboard_card", "profile_menu", "route_only"]);

function decodeDartStringEscapes(rawValue: string, isRaw: boolean): string {
  if (isRaw) return rawValue;
  return rawValue.replace(
    /\\(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([nrtbfv'"\\$]))/g,
    (match, uBrace, u4, x2, simple) => {
      if (uBrace) {
        const cp = Number.parseInt(uBrace, 16);
        return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
      }
      if (u4) return String.fromCharCode(Number.parseInt(u4, 16));
      if (x2) return String.fromCharCode(Number.parseInt(x2, 16));
      switch (simple) {
        case "n":
          return "\n";
        case "r":
          return "\r";
        case "t":
          return "\t";
        case "b":
          return "\b";
        case "f":
          return "\f";
        case "v":
          return "\v";
        default:
          return simple ?? match;
      }
    }
  );
}

/** 尝试将常量字符串插值块 `{ "a" + "b" }` 或嵌套常量插值展平为字面量文本，防止 `"sk-${"proj-"}..."` 拆分绕过 */
function tryFlattenConstInterpBlock(
  tokens: DartToken[],
  openBraceIdx: number
): { text: string; nextIdx: number } | null {
  const openTok = tokens[openBraceIdx];
  if (
    !openTok ||
    openTok.kind !== "punct" ||
    openTok.text !== "{" ||
    openTok.interp !== "open"
  ) {
    return null;
  }
  let k = openBraceIdx + 1;
  let inner = "";
  let sawString = false;
  let parenDepth = 0;
  while (k < tokens.length) {
    const t = tokens[k]!;
    if (t.kind === "punct" && t.text === "}" && t.interp === "close") {
      return sawString && parenDepth === 0 ? { text: inner, nextIdx: k + 1 } : null;
    }
    if (t.kind === "string") {
      inner += decodeDartStringEscapes(t.value, t.raw);
      sawString = true;
      k++;
      continue;
    }
    if (t.kind === "punct" && t.text === "{" && t.interp === "open") {
      const nested = tryFlattenConstInterpBlock(tokens, k);
      if (!nested) return null;
      inner += nested.text;
      sawString = true;
      k = nested.nextIdx;
      continue;
    }
    if (t.kind === "punct" && t.text === "+") {
      k++;
      continue;
    }
    if (t.kind === "punct" && t.text === "(") {
      parenDepth++;
      k++;
      continue;
    }
    if (t.kind === "punct" && t.text === ")") {
      if (parenDepth === 0) return null;
      parenDepth--;
      k++;
      continue;
    }
    return null;
  }
  return null;
}

/** 还原相邻字符串字面量、'+' 拼接、常量 `${...}` 插值与转义序列，防止拆分字符串绕过密钥/URL/占位文案扫描 */
function findForbiddenStringLiterals(
  relativePath: string,
  tokens: DartToken[]
): string[] {
  const errors: string[] = [];
  const mergedStrings: Array<{ text: string; line: number; wasConcatenated: boolean }> = [];

  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok.kind !== "string") {
      i++;
      continue;
    }
    let acc = decodeDartStringEscapes(tok.value, tok.raw);
    const startLine = tok.line;
    let concatCount = 1;
    let j = i + 1;
    while (j < tokens.length) {
      const next = tokens[j]!;
      if (next.kind === "string") {
        acc += decodeDartStringEscapes(next.value, next.raw);
        concatCount++;
        j++;
        continue;
      }
      if (next.kind === "punct" && next.text === "{" && next.interp === "open") {
        const flattened = tryFlattenConstInterpBlock(tokens, j);
        if (flattened) {
          acc += flattened.text;
          concatCount++;
          j = flattened.nextIdx;
          continue;
        }
        break;
      }
      if (
        next.kind === "punct" &&
        next.text === "+" &&
        tokens[j + 1]?.kind === "string"
      ) {
        const rhs = tokens[j + 1] as Extract<DartToken, { kind: "string" }>;
        acc += decodeDartStringEscapes(rhs.value, rhs.raw);
        concatCount++;
        j += 2;
        continue;
      }
      break;
    }
    mergedStrings.push({ text: acc, line: startLine, wasConcatenated: concatCount > 1 });
    i = j;
  }

  for (const item of mergedStrings) {
    for (const rule of SECRET_STRING_PATTERNS) {
      if (rule.re.test(item.text)) {
        errors.push(`${relativePath}:${item.line} 字符串字面量${rule.label}`);
      }
    }
    if (item.wasConcatenated) {
      const placeholderHit = item.text.match(PLACEHOLDER_TEXT_RE);
      if (placeholderHit) {
        errors.push(
          `${relativePath}:${item.line} 拼接字符串含占位文案 (${placeholderHit[0]})`
        );
      }
    }
    const urlRe = /https?:\/\/[^\s"'<>)]+/gi;
    let m: RegExpExecArray | null;
    while ((m = urlRe.exec(item.text)) !== null) {
      let host = "";
      try {
        host = new URL(m[0]).hostname.toLowerCase();
      } catch {
        host = "";
      }
      if (!host || !ALLOWED_EXTERNAL_URL_HOSTS.has(host)) {
        errors.push(
          `${relativePath}:${item.line} 禁止硬编码非白名单外联 URL (${m[0].slice(0, 60)})`
        );
      }
    }
  }

  return errors;
}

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
  | { kind: "punct"; text: string; line: number; interp?: "open" | "close" };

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

type InterpStringFrame = {
  quote: "'" | '"';
  isTriple: boolean;
  braceDepth: number;
  startLine: number;
  startIdx: number;
  segmentStartLine: number;
  segmentValue: string;
  hasInterpolation: boolean;
};

const MAX_INTERP_NESTING = 32;

/**
 * 字符级 Dart 词法分析器（显式插值栈）：
 * - 入口统一规范化 `\r\n` 与独立 `\r` 为 `\n`，与 Dart 词法换行规范严格一致；
 * - 拦截 UTF-8 BOM 与 `#!` 脚本头（同时安全跳过 `#!` 首行避免块注释状态失步）；
 * - 完整剥离单行注释与 Dart 嵌套块注释（保留换行符维持行号对齐）；
 * - 遇到非原始字符串的 `${` 时压入外层引号帧并回到主词法循环，递归识别插值内嵌套字符串、
 *   嵌套 `${...}`、单行/嵌套块注释并剥离注释，花括号归零时弹出帧恢复扫描外层字符串。
 */
export function lexDartSource(content: string): DartLexResult {
  const src = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const tokens: DartToken[] = [];
  const lexErrors: string[] = [];
  const outChars: string[] = [];
  const interpStack: InterpStringFrame[] = [];

  let i = 0;
  let line = 1;
  const n = src.length;

  // 0a. UTF-8 BOM（Dart 扫描器在识别 #! 前会跳过 BOM）
  if (src[0] === "\uFEFF") {
    lexErrors.push("第 1 行禁止包含 UTF-8 BOM 字符");
    outChars.push(" ");
    i = 1;
  }

  // 0b. Dart #! 脚本头（若不跳过，#! /* 会与 Dart 编译器产生块注释失步）
  if (src[i] === "#" && src[i + 1] === "!") {
    lexErrors.push("第 1 行禁止使用 #! 脚本头指令");
    while (i < n && src[i] !== "\n") {
      outChars.push(" ");
      i++;
    }
  }

  const scanStringBody = (frame: InterpStringFrame, isRaw: boolean): void => {
    const { quote, isTriple } = frame;
    let closed = false;

    while (i < n) {
      const ch = src[i]!;

      if (isTriple) {
        if (ch === quote && src[i + 1] === quote && src[i + 2] === quote) {
          outChars.push(ch, ch, ch);
          i += 3;
          closed = true;
          break;
        }
      } else if (ch === quote) {
        outChars.push(ch);
        i++;
        closed = true;
        break;
      } else if (ch === "\n") {
        // Dart 非三引号字符串严禁跨越未转义换行符，立刻报错并中止防止吞没后续行
        lexErrors.push(
          `第 ${frame.startLine} 行单行字符串在换行前未闭合（偏移 ${frame.startIdx}）`
        );
        closed = true;
        break;
      }

      if (!isRaw && ch === "\\") {
        outChars.push(ch);
        frame.segmentValue += ch;
        i++;
        if (i < n) {
          const nextCh = src[i]!;
          if (!isTriple && nextCh === "\n") {
            lexErrors.push(
              `第 ${frame.startLine} 行单行字符串包含非法转义换行（偏移 ${frame.startIdx}）`
            );
            closed = true;
            break;
          }
          if (nextCh === "\n") line++;
          outChars.push(nextCh);
          frame.segmentValue += nextCh;
          i++;
        }
        continue;
      }

      if (!isRaw && ch === "$") {
        frame.hasInterpolation = true;
        if (src[i + 1] === "{") {
          if (interpStack.length >= MAX_INTERP_NESTING) {
            lexErrors.push(
              `第 ${line} 行字符串插值嵌套层数超过上限 ${MAX_INTERP_NESTING}`
            );
            outChars.push("$", "{");
            i += 2;
            closed = true;
            break;
          }
          outChars.push("$", "{");
          i += 2;
          tokens.push({
            kind: "string",
            value: frame.segmentValue,
            raw: false,
            triple: isTriple,
            hasInterpolation: true,
            line: frame.segmentStartLine,
          });
          frame.segmentValue = "";
          tokens.push({ kind: "punct", text: "{", line, interp: "open" });
          frame.braceDepth = 0;
          interpStack.push(frame);
          return;
        }
      }

      if (ch === "\n") line++;
      outChars.push(ch);
      frame.segmentValue += ch;
      i++;
    }

    if (!closed) {
      lexErrors.push(
        `第 ${frame.startLine} 行存在未闭合的字符串字面量（偏移 ${frame.startIdx}）`
      );
    }

    tokens.push({
      kind: "string",
      value: frame.segmentValue,
      raw: isRaw,
      triple: isTriple,
      hasInterpolation: frame.hasInterpolation,
      line: frame.segmentStartLine,
    });
  };

  const openString = (isRaw: boolean): void => {
    const startLine = line;
    const startIdx = i;
    if (isRaw) {
      outChars.push(src[i]!);
      i++;
    }
    const quote = src[i]! as "'" | '"';
    const isTriple = src[i + 1] === quote && src[i + 2] === quote;
    const delimLen = isTriple ? 3 : 1;
    for (let k = 0; k < delimLen; k++) {
      outChars.push(src[i]!);
      i++;
    }
    scanStringBody(
      {
        quote,
        isTriple,
        braceDepth: 0,
        startLine,
        startIdx,
        segmentStartLine: startLine,
        segmentValue: "",
        hasInterpolation: false,
      },
      isRaw
    );
  };

  while (i < n) {
    const ch = src[i]!;
    const next = src[i + 1];

    // 1. 单行注释 // ...（入口已将 \r\n 与独立 \r 规范化为 \n）
    if (ch === "/" && next === "/") {
      outChars.push(" ", " ");
      i += 2;
      while (i < n && src[i] !== "\n") {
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
        if (src[i] === "/" && src[i + 1] === "*") {
          depth++;
          outChars.push(" ", " ");
          i += 2;
          continue;
        }
        if (src[i] === "*" && src[i + 1] === "/") {
          depth--;
          outChars.push(" ", " ");
          i += 2;
          continue;
        }
        if (src[i] === "\n") {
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
      (i === 0 || !isIdentPart(src[i - 1]!))
    ) {
      openString(true);
      continue;
    }

    // 4. 普通与三引号字符串
    if (ch === "'" || ch === '"') {
      openString(false);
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
      while (i < n && isIdentPart(src[i]!)) {
        text += src[i]!;
        outChars.push(src[i]!);
        i++;
      }
      tokens.push({ kind: "ident", text, line: startLine });
      continue;
    }

    // 7. 花括号与插值栈同步
    if (ch === "{") {
      if (interpStack.length > 0) {
        interpStack[interpStack.length - 1]!.braceDepth++;
      }
      outChars.push(ch);
      tokens.push({ kind: "punct", text: ch, line });
      i++;
      continue;
    }

    if (ch === "}") {
      if (interpStack.length > 0) {
        const top = interpStack[interpStack.length - 1]!;
        if (top.braceDepth > 0) {
          top.braceDepth--;
          outChars.push(ch);
          tokens.push({ kind: "punct", text: ch, line });
          i++;
          continue;
        }
        // 插值表达式闭合：弹出外层引号帧并继续扫描剩余字符串分段字面量
        interpStack.pop();
        outChars.push(ch);
        tokens.push({ kind: "punct", text: ch, line, interp: "close" });
        top.segmentStartLine = line;
        top.segmentValue = "";
        i++;
        scanStringBody(top, false);
        continue;
      }
      outChars.push(ch);
      tokens.push({ kind: "punct", text: ch, line });
      i++;
      continue;
    }

    // 8. 其他标点符号
    outChars.push(ch);
    tokens.push({ kind: "punct", text: ch, line });
    i++;
  }

  while (interpStack.length > 0) {
    const unclosed = interpStack.pop()!;
    lexErrors.push(
      `第 ${unclosed.startLine} 行存在未闭合的字符串插值表达式（偏移 ${unclosed.startIdx}）`
    );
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

const TOP_LEVEL_DECL_KEYWORDS = new Set([
  "class",
  "mixin",
  "enum",
  "typedef",
  "extension",
  "abstract",
  "sealed",
  "base",
  "interface",
  "final",
  "const",
  "var",
  "void",
  "late",
  "external",
]);

function isLibraryDirectiveAt(tokens: DartToken[], startIdx: number): boolean {
  let k = startIdx + 1;
  const first = tokens[k];
  if (!first) return false;
  if (first.kind === "punct" && first.text === ";") return true;
  if (first.kind !== "ident") return false;
  k++;
  while (k < tokens.length) {
    const cur = tokens[k]!;
    if (cur.kind === "punct" && cur.text === ";") return true;
    if (cur.kind === "punct" && cur.text === ".") {
      const nextIdent = tokens[k + 1];
      if (!nextIdent || nextIdent.kind !== "ident") return false;
      k += 2;
      continue;
    }
    return false;
  }
  return false;
}

/** 词法级全文件扫描 Dart 指令（不受行首注释、同行多语句、条件导入、插值失步、@ 注解或独立 \r 绕过影响） */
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
  let hasUnbalancedCloser = false;
  let seenAnnotationSinceBoundary = false;

  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok.kind === "punct") {
      // 全作用域拦截 @pragma 与 @prefix.pragma 编译器指令（M-01）
      if (tok.text === "@") {
        const t1 = tokens[i + 1];
        const t2 = tokens[i + 2];
        const t3 = tokens[i + 3];
        if (
          (t1?.kind === "ident" && t1.text === "pragma") ||
          (t1?.kind === "ident" &&
            t2?.kind === "punct" &&
            t2.text === "." &&
            t3?.kind === "ident" &&
            t3.text === "pragma")
        ) {
          errors.push(`${relativePath}:${tok.line} 禁止使用 @pragma 编译器指令`);
        }
      }
      if (tok.text === "{") {
        braceDepth++;
      } else if (tok.text === "}") {
        if (braceDepth === 0) hasUnbalancedCloser = true;
        else braceDepth--;
        if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
          seenAnnotationSinceBoundary = false;
        }
      } else if (tok.text === "(") {
        parenDepth++;
      } else if (tok.text === ")") {
        if (parenDepth === 0) hasUnbalancedCloser = true;
        else parenDepth--;
      } else if (tok.text === "[") {
        bracketDepth++;
      } else if (tok.text === "]") {
        if (bracketDepth === 0) hasUnbalancedCloser = true;
        else bracketDepth--;
      } else if (
        tok.text === "@" &&
        braceDepth === 0 &&
        parenDepth === 0 &&
        bracketDepth === 0
      ) {
        seenAnnotationSinceBoundary = true;
      } else if (
        tok.text === ";" &&
        braceDepth === 0 &&
        parenDepth === 0 &&
        bracketDepth === 0
      ) {
        seenAnnotationSinceBoundary = false;
      }
      i++;
      continue;
    }

    // 全作用域拦截 external 外部原生/FFI 声明修饰符（忽略属性访问 foo.external）
    if (tok.kind === "ident" && tok.text === "external") {
      const prevAny = i > 0 ? tokens[i - 1] : null;
      const nextAny = tokens[i + 1];
      if (
        !(prevAny?.kind === "punct" && prevAny.text === ".") &&
        nextAny?.kind === "ident"
      ) {
        errors.push(`${relativePath}:${tok.line} 禁止使用 external 外部声明`);
      }
    }

    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && tok.kind === "ident") {
      const prev = i > 0 ? tokens[i - 1] : null;
      const next = tokens[i + 1];

      // 拦截 Dart Augmentations 语法（augment library / augment import / augment class 等）
      if (tok.text === "augment") {
        const atBoundary =
          prev === null ||
          (prev.kind === "punct" &&
            (prev.text === ";" || prev.text === ")" || prev.text === "}")) ||
          seenAnnotationSinceBoundary;
        if (
          atBoundary &&
          (next?.kind === "string" ||
            (next?.kind === "ident" &&
              (next.text === "library" ||
                next.text === "import" ||
                next.text === "export" ||
                TOP_LEVEL_DECL_KEYWORDS.has(next.text))))
        ) {
          errors.push(`${relativePath}:${tok.line} 禁止使用 augment 指令`);
          seenAnnotationSinceBoundary = false;
          i++;
          continue;
        }
      }

      if (
        tok.text === "import" ||
        tok.text === "export" ||
        tok.text === "part" ||
        tok.text === "library"
      ) {
        const atBoundary =
          prev === null ||
          (prev.kind === "punct" &&
            (prev.text === ";" || prev.text === ")" || prev.text === "}")) ||
          seenAnnotationSinceBoundary;

        const isDirective =
          tok.text === "library"
            ? atBoundary && isLibraryDirectiveAt(tokens, i)
            : atBoundary ||
              next?.kind === "string" ||
              (tok.text === "part" && next?.kind === "ident" && next.text === "of");

        if (isDirective) {
          if (seenAnnotationSinceBoundary) {
            errors.push(
              `${relativePath}:${tok.line} 禁止在 ${tok.text} 指令前使用 @ 元数据注解`
            );
          }

          // 收集直到顶层分号 ; 为止的整条指令
          const stmtTokens: DartToken[] = [tok];
          let j = i + 1;
          let cDepth = 0;
          let pDepth = 0;
          let bDepth = 0;
          let foundSemi = false;
          while (j < tokens.length) {
            const cur = tokens[j]!;
            if (cur.kind === "punct") {
              if (cur.text === "{") cDepth++;
              else if (cur.text === "}") cDepth = Math.max(0, cDepth - 1);
              else if (cur.text === "(") pDepth++;
              else if (cur.text === ")") pDepth = Math.max(0, pDepth - 1);
              else if (cur.text === "[") bDepth++;
              else if (cur.text === "]") bDepth = Math.max(0, bDepth - 1);
              else if (cur.text === ";" && cDepth === 0 && pDepth === 0 && bDepth === 0) {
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
          } else if (tok.text === "library") {
            errors.push(`${relativePath}:${tok.line} 禁止使用 library 指令`);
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
            } else if (/[\s\\%\0]/.test(uriTok.value) || uriTok.value.length === 0) {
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

          seenAnnotationSinceBoundary = false;
          i = j;
          continue;
        }
      } else if (
        seenAnnotationSinceBoundary &&
        !(
          prev?.kind === "punct" &&
          (prev.text === "@" || prev.text === "." || prev.text === "<" || prev.text === ",")
        ) &&
        TOP_LEVEL_DECL_KEYWORDS.has(tok.text)
      ) {
        // 修复 Probe D1：注解成员访问（@A.base / @A<base>）不得重置 seenAnnotationSinceBoundary
        seenAnnotationSinceBoundary = false;
      }
    }

    i++;
  }

  if (hasUnbalancedCloser || braceDepth !== 0 || parenDepth !== 0 || bracketDepth !== 0) {
    errors.push(`${relativePath}: 源码存在未配平的括号或花括号`);
  }

  return errors;
}

function isPunctTok(tok: DartToken | undefined, text: string): boolean {
  return tok !== undefined && tok.kind === "punct" && tok.text === text;
}

function isIdentTok(tok: DartToken | undefined, text: string): boolean {
  return tok !== undefined && tok.kind === "ident" && tok.text === text;
}

/** 递归判断 `{ ... }` 是否仅由分号、嵌套空块 `{ {} }`、空 `return;` 或 `return null;` 组成（封死 Probe D2） */
function matchEmptyBlockEnd(tokens: DartToken[], openBraceIdx: number): number | null {
  if (!isPunctTok(tokens[openBraceIdx], "{")) return null;
  let k = openBraceIdx + 1;
  let seenReturn = false;
  while (k < tokens.length) {
    if (isPunctTok(tokens[k], "}")) {
      return k;
    }
    if (isPunctTok(tokens[k], ";")) {
      k++;
      continue;
    }
    if (!seenReturn && isPunctTok(tokens[k], "{")) {
      const nestedEnd = matchEmptyBlockEnd(tokens, k);
      if (nestedEnd === null) return null;
      k = nestedEnd + 1;
      continue;
    }
    if (!seenReturn && isIdentTok(tokens[k], "return")) {
      seenReturn = true;
      k++;
      let nullWrap = 0;
      while (isPunctTok(tokens[k], "(")) {
        nullWrap++;
        k++;
      }
      if (isIdentTok(tokens[k], "null")) {
        k++;
        while (nullWrap > 0 && isPunctTok(tokens[k], ")")) {
          nullWrap--;
          k++;
        }
        if (nullWrap !== 0) return null;
      } else if (nullWrap > 0) {
        return null;
      }
      if (!isPunctTok(tokens[k], ";")) return null;
      k++;
      continue;
    }
    return null;
  }
  return null;
}

function isEmptyClosureAt(tokens: DartToken[], paramOpenIdx: number): boolean {
  if (!isPunctTok(tokens[paramOpenIdx], "(")) return false;
  let j = paramOpenIdx + 1;
  let pDepth = 1;
  while (j < tokens.length && pDepth > 0) {
    const cur = tokens[j]!;
    if (cur.kind === "punct") {
      if (cur.text === "(") pDepth++;
      else if (cur.text === ")") pDepth--;
    }
    j++;
  }
  if (pDepth !== 0) return false;

  // 跳过可选的 async / async* / sync*
  if (isIdentTok(tokens[j], "async") || isIdentTok(tokens[j], "sync")) {
    j++;
    if (isPunctTok(tokens[j], "*")) {
      j++;
    }
  }

  const bodyTok = tokens[j];
  if (!bodyTok || bodyTok.kind !== "punct") return false;

  // 形式 1：空函数体 `{}`（含 `;`、嵌套空块 `{ {} }`、`return;`、`return null;`）
  if (bodyTok.text === "{") {
    return matchEmptyBlockEnd(tokens, j) !== null;
  }

  // 形式 2：箭头空操作 `=> null` / `=> (null)` 或 `=> {}` / `=> ({})` / `=> const <T>{}`
  if (bodyTok.text === "=" && isPunctTok(tokens[j + 1], ">")) {
    let k = j + 2;
    let exprWrap = 0;
    while (isPunctTok(tokens[k], "(")) {
      exprWrap++;
      k++;
    }

    if (isIdentTok(tokens[k], "null")) {
      k++;
      while (exprWrap > 0 && isPunctTok(tokens[k], ")")) {
        exprWrap--;
        k++;
      }
      if (exprWrap !== 0) return false;
      const afterNull = tokens[k];
      return (
        !afterNull ||
        isPunctTok(afterNull, ",") ||
        isPunctTok(afterNull, ")") ||
        isPunctTok(afterNull, ";") ||
        isPunctTok(afterNull, "]")
      );
    }

    if (isIdentTok(tokens[k], "const")) {
      k++;
    }
    if (isPunctTok(tokens[k], "<")) {
      let angleDepth = 1;
      k++;
      while (k < tokens.length && angleDepth > 0) {
        const cur = tokens[k]!;
        if (cur.kind === "punct") {
          if (cur.text === "<") angleDepth++;
          else if (cur.text === ">") angleDepth--;
        }
        k++;
      }
    }
    if (isPunctTok(tokens[k], "{") && isPunctTok(tokens[k + 1], "}")) {
      k += 2;
      while (exprWrap > 0 && isPunctTok(tokens[k], ")")) {
        exprWrap--;
        k++;
      }
      if (exprWrap !== 0) return false;
      const afterBrace = tokens[k];
      return (
        !afterBrace ||
        isPunctTok(afterBrace, ",") ||
        isPunctTok(afterBrace, ")") ||
        isPunctTok(afterBrace, ";") ||
        isPunctTok(afterBrace, "]")
      );
    }
  }

  return false;
}

/**
 * 基于词法 token 流扫描空交互事件回调：
 * - 天然免疫参数默认值字符串中的括号（如 `([String s = ")"]) {}`）以及 `${...}` 插值内注释；
 * - 覆盖括号包裹空回调 `(() {})`、嵌套空块 `{ {} }`、`{ return null; }` 以及 `=> null` / `=> {}` / `=> const <T>{}`。
 */
export function findEmptyEventHandlers(
  relativePath: string,
  codeWithoutComments: string,
  preLexedTokens?: DartToken[]
): string[] {
  const tokens = preLexedTokens ?? lexDartSource(codeWithoutComments).tokens;
  const errors: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind !== "ident" || !/^on[A-Z]\w*$/.test(tok.text)) continue;

    if (!isPunctTok(tokens[i + 1], ":") || !isPunctTok(tokens[i + 2], "(")) {
      continue;
    }

    // 兼容外层括号包裹（如 onPressed: (() {}) 或 onPressed: (((() => null)))）及 Record 类型参数
    let candidate = i + 2;
    let flagged = false;
    while (isPunctTok(tokens[candidate], "(")) {
      if (isEmptyClosureAt(tokens, candidate)) {
        errors.push(`${relativePath}:${tok.line} 含空交互事件回调`);
        flagged = true;
        break;
      }
      if (!isPunctTok(tokens[candidate + 1], "(")) break;
      candidate++;
    }
    if (flagged) continue;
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

  if (content.includes("\0")) {
    errors.push(`${file.relativePath}: 禁止包含空字节控制字符 (\\0)`);
  }
  if (/\r(?!\n)/.test(content)) {
    errors.push(`${file.relativePath}: 禁止包含独立回车控制字符 (\\r)`);
  }
  if (/[\u202A-\u202E\u2066-\u2069]/.test(content)) {
    errors.push(`${file.relativePath}: 禁止包含双向文本控制字符 (BiDi)`);
  }
  if (/[\u200B-\u200F\u2060\uFEFF]/.test(content)) {
    errors.push(`${file.relativePath}: 禁止包含零宽或不可见格式控制字符`);
  }

  const byteLen = Buffer.byteLength(content, "utf8");
  if (byteLen > MAX_FILE_BYTES) {
    errors.push(
      `${file.relativePath}: 文件大小 ${byteLen} 字节超过上限 ${MAX_FILE_BYTES}`
    );
  }

  const normalizedLines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  if (normalizedLines.length > MAX_FILE_LINES) {
    errors.push(
      `${file.relativePath}: 行数 ${normalizedLines.length} 超过上限 ${MAX_FILE_LINES}`
    );
  }

  const lexed = lexDartSource(content);
  errors.push(...validateDartImports(featureId, file.relativePath, content, lexed));

  // 在已剥离注释（含插值内注释，保留字符串与行号）的源码上检测占位文案
  lexed.codeWithoutComments.split("\n").forEach((cleanLine, idx) => {
    const placeholderHit = cleanLine.match(PLACEHOLDER_TEXT_RE);
    if (placeholderHit) {
      errors.push(
        `${file.relativePath}:${idx + 1} 含占位文案 (${placeholderHit[0]})`
      );
    }
  });

  errors.push(
    ...findEmptyEventHandlers(
      file.relativePath,
      lexed.codeWithoutComments,
      lexed.tokens
    )
  );

  for (const rule of FORBIDDEN_SNIPPET_PATTERNS) {
    if (rule.re.test(lexed.codeWithoutComments)) {
      errors.push(`${file.relativePath}: ${rule.label}`);
    }
  }

  errors.push(...findForbiddenStringLiterals(file.relativePath, lexed.tokens));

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

  // 完整校验 bundle.item 全部元数据字段（封死 Probe E：禁止通过 item.icon/title/routePath/entryWidgetClass/extraEntities 注入 Dart/DDL）
  if (!item || typeof item !== "object") {
    return { ok: false, errors: ["缺少合法 bundle.item 元数据"] };
  }
  if (typeof item.featureId !== "string" || !isValidFeatureId(item.featureId)) {
    errors.push(`非法 featureId: ${String(item.featureId)}`);
  }
  if (
    typeof item.title !== "string" ||
    item.title.trim().length === 0 ||
    item.title.length > 40 ||
    /[\x00-\x1f\x7f\r\n\u2028\u2029\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/.test(
      item.title
    )
  ) {
    errors.push("非法功能标题 item.title（禁止空值、超长、换行或控制字符）");
  }
  if (
    typeof item.routePath !== "string" ||
    !ROUTE_PATH_RE.test(item.routePath) ||
    item.routePath !== `/custom/${item.featureId}`
  ) {
    errors.push(`非法路由 item.routePath: ${String(item.routePath)}`);
  }
  if (
    typeof item.entryWidgetClass !== "string" ||
    !WIDGET_CLASS_RE.test(item.entryWidgetClass)
  ) {
    errors.push(`非法入口类名 item.entryWidgetClass: ${String(item.entryWidgetClass)}`);
  }
  if (
    typeof item.entryFile !== "string" ||
    validateFeatureFilePath(item.featureId, item.entryFile) !== null
  ) {
    errors.push(`非法入口文件路径 item.entryFile: ${String(item.entryFile)}`);
  }
  if (
    typeof item.icon !== "string" ||
    !MATERIAL_ICON_RE.test(item.icon) ||
    !ALLOWED_MATERIAL_ICONS.has(item.icon)
  ) {
    errors.push(`非法图标标识符 item.icon（不在白名单中）: ${String(item.icon)}`);
  }
  if (
    typeof item.entryPoint !== "string" ||
    !ALLOWED_ENTRY_POINTS.has(item.entryPoint)
  ) {
    errors.push(`非法入口位置 item.entryPoint: ${String(item.entryPoint)}`);
  }
  if (item.extraEntities !== undefined) {
    if (!Array.isArray(item.extraEntities)) {
      errors.push("非法 item.extraEntities（必须为数组）");
    } else if (item.extraEntities.length > 2) {
      errors.push(`item.extraEntities 超过单功能上限 2（实际 ${item.extraEntities.length}）`);
    } else {
      const sanitized = sanitizeCustomEntities(item.extraEntities, new Set());
      if (sanitized.length !== item.extraEntities.length) {
        errors.push("item.extraEntities 含非法实体名、保留字或冲突表名");
      } else {
        for (let idx = 0; idx < item.extraEntities.length; idx++) {
          const orig = item.extraEntities[idx]!;
          const clean = sanitized[idx]!;
          if (
            orig.name !== clean.name ||
            !Array.isArray(orig.fields) ||
            orig.fields.length !== clean.fields.length
          ) {
            errors.push(`item.extraEntities[${idx}] 含未规范化实体名或非法字段定义`);
          }
        }
      }
    }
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

/** 校验并清洗自定义实体（绝不让 LLM 写 SQL，按最终 entityTableName 归一化防复数碰撞并封禁 PG 系统列） */
export function sanitizeCustomEntities(
  rawEntities: unknown,
  existingEntityNames: Set<string>
): FeatureForgeCustomEntity[] {
  if (!Array.isArray(rawEntities)) return [];
  const result: FeatureForgeCustomEntity[] = [];
  const seenNames = new Set<string>();
  const seenTables = new Set<string>();

  for (const existing of existingEntityNames) {
    const trimmed = String(existing ?? "").trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    seenNames.add(lower);
    seenTables.add(lower);
    const tbl = entityTableName({ name: trimmed, fields: [] });
    if (tbl) seenTables.add(tbl.toLowerCase());
  }

  const identRe = /^[a-z][a-z0-9_]{1,40}$/;

  for (const raw of rawEntities.slice(0, 2)) {
    if (!raw || typeof raw !== "object") continue;
    const obj = raw as Record<string, unknown>;
    const rawName = typeof obj.name === "string" ? obj.name.trim().toLowerCase() : "";
    const bareName = rawName.replace(/^custom_/, "");
    const normalizedName = rawName.startsWith("custom_") ? rawName : `custom_${rawName}`;
    const resolvedTable = entityTableName({ name: normalizedName, fields: [] }).toLowerCase();
    if (
      !bareName ||
      !identRe.test(normalizedName) ||
      SQL_RESERVED_IDENTIFIERS.has(normalizedName) ||
      SQL_RESERVED_IDENTIFIERS.has(bareName) ||
      SQL_RESERVED_IDENTIFIERS.has(resolvedTable) ||
      seenNames.has(normalizedName) ||
      seenTables.has(normalizedName) ||
      seenTables.has(resolvedTable)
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
    seenNames.add(normalizedName);
    seenTables.add(normalizedName);
    seenTables.add(resolvedTable);
    result.push({
      name: normalizedName,
      fields,
      ...(obj.public === true ? { public: true } : {}),
    });
  }

  return result;
}
