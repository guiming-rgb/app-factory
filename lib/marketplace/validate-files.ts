import type { MarketplaceComponentFile } from "./component-registry";

const MAX_FILES_PER_COMPONENT = 20;
const MAX_SINGLE_FILE_BYTES = 64 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024;

const SAFE_REL_PATH_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/;
const ALLOWED_EXT_RE = /\.(dart|json|md|txt|arb|yaml|yml|js|wxml|wxss|ets)$/i;

/** 严禁组件包覆盖构建配置、原生宿主脚本或构建钩子（白名单优先 + 高危路径阻断，M-13 / R11-5） */
const BLOCKED_PATH_PREFIXES = [
  ".github/",
  "hook/",
  "hooks/",
  "tool/",
  "tools/",
  "bin/",
  "scripts/",
  "web/",
  "build/",
  "android/",
  "ios/",
  "macos/",
  "windows/",
  "linux/",
];

const BLOCKED_EXACT_NAMES = new Set([
  "pubspec.yaml",
  "pubspec.lock",
  "analysis_options.yaml",
  "build.yaml",
  "package.json",
  "package-lock.json",
  "vercel.json",
  "dockerfile",
  "app.js",
  "app.json",
  "project.config.json",
  "sitemap.json",
  "oh-package.json5",
  "build-profile.json5",
]);

/** 阻断明显危险的系统执行/逃逸/XSS 原语（含无 new 的 Function() 与转义/拼接混淆 import） */
const DANGEROUS_CONTENT_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /\0/, label: "空字节（NUL）" },
  { pattern: /\bdart\s*:\s*io\b/i, label: "dart:io 系统调用" },
  { pattern: /\bdart\s*:\s*ffi\b/i, label: "dart:ffi 本地外部接口" },
  { pattern: /\bdart\s*:\s*mirrors\b/i, label: "dart:mirrors 反射" },
  {
    pattern:
      /\b(?:import|export|part)\s+['"][^'"]*\\(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|u\{[0-9a-fA-F]+\})/i,
    label: "转义混淆的 import/export/part 指令",
  },
  {
    pattern: /\b(?:import|export|part)\s+['"][^'"]*['"]\s+['"]/i,
    label: "字符串拼接混淆的 import/export/part 指令",
  },
  { pattern: /\bProcess\.(run|runSync|start)\b/, label: "Process 外部进程执行" },
  { pattern: /\bchild_process\b/, label: "child_process 系统命令执行" },
  { pattern: /(?:^|[^\w$.])eval\s*\(/, label: "eval 动态代码执行" },
  { pattern: /\bFunction\s*\(/, label: "Function 动态构造执行" },
  { pattern: /<\s*script\b/i, label: "内联 script 脚本标签" },
];

export type MarketplaceFilesValidationResult =
  | { ok: true; files: MarketplaceComponentFile[] }
  | { ok: false; error: string };

export function validateMarketplaceFiles(
  rawFiles: unknown,
): MarketplaceFilesValidationResult {
  if (!Array.isArray(rawFiles)) {
    return { ok: false, error: "files 必须是数组" };
  }
  if (rawFiles.length > MAX_FILES_PER_COMPONENT) {
    return {
      ok: false,
      error: `单个组件最多包含 ${MAX_FILES_PER_COMPONENT} 个文件`,
    };
  }

  let totalBytes = 0;
  const seenPaths = new Set<string>();
  const normalized: MarketplaceComponentFile[] = [];

  for (let i = 0; i < rawFiles.length; i++) {
    const item = rawFiles[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: `files[${i}] 必须是包含 path 和 content 的对象` };
    }
    const { path: rawPath, content } = item as Record<string, unknown>;
    if (typeof rawPath !== "string" || !rawPath.trim()) {
      return { ok: false, error: `files[${i}].path 必须是非空字符串` };
    }
    if (typeof content !== "string") {
      return { ok: false, error: `files[${i}].content 必须是字符串` };
    }

    const filePath = rawPath.trim();
    if (
      filePath.includes("\\") ||
      filePath.includes("\0") ||
      filePath.startsWith("/") ||
      filePath.includes("//") ||
      !SAFE_REL_PATH_RE.test(filePath)
    ) {
      return { ok: false, error: `非法文件路径：${filePath}` };
    }

    const segments = filePath.split("/");
    if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
      return { ok: false, error: `禁止路径穿越：${filePath}` };
    }
    if (segments.some((seg) => seg.startsWith("."))) {
      return { ok: false, error: `禁止隐藏文件或隐藏目录：${filePath}` };
    }

    const lowerPath = filePath.toLowerCase();
    const baseName = segments[segments.length - 1]!.toLowerCase();
    if (
      BLOCKED_EXACT_NAMES.has(baseName) ||
      BLOCKED_PATH_PREFIXES.some((prefix) => lowerPath.startsWith(prefix))
    ) {
      return { ok: false, error: `禁止上传受保护的工程配置文件或构建脚本：${filePath}` };
    }

    if (!ALLOWED_EXT_RE.test(filePath)) {
      return { ok: false, error: `不支持的组件文件扩展名：${filePath}` };
    }

    if (seenPaths.has(lowerPath)) {
      return { ok: false, error: `重复的文件路径：${filePath}` };
    }
    seenPaths.add(lowerPath);

    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > MAX_SINGLE_FILE_BYTES) {
      return {
        ok: false,
        error: `文件 ${filePath} 超过单文件大小上限（${MAX_SINGLE_FILE_BYTES / 1024}KB）`,
      };
    }
    totalBytes += bytes;
    if (totalBytes > MAX_TOTAL_BYTES) {
      return {
        ok: false,
        error: `组件文件总大小超过上限（${MAX_TOTAL_BYTES / 1024}KB）`,
      };
    }

    for (const rule of DANGEROUS_CONTENT_PATTERNS) {
      if (rule.pattern.test(content)) {
        return {
          ok: false,
          error: `文件 ${filePath} 包含禁止的安全原语（${rule.label}）`,
        };
      }
    }

    normalized.push({ path: filePath, content });
  }

  return { ok: true, files: normalized };
}
