import fs from "fs/promises";
import path from "path";

import { callLLM } from "@/lib/llm";
import { parseJsonFromLlmText } from "@/lib/app-spec/parse-json";
import { AI_FIX_MAX_CHARS, fitsForAiFix, isPlausibleRewrite } from "@/lib/codegen/ai-fix-guard";
import {
  runDockerFlutterAnalyze,
  type DockerAnalyzeResult
} from "@/lib/sandbox/docker-analyze";

const AUTOFIX_SYSTEM = `你是 Flutter/Dart 代码修复助手。根据 dart analyze 报错，输出 JSON 修复补丁。

规则：
- 只修改报错涉及的文件；不要改 pubspec.yaml
- 输出格式：{"patches":[{"relativePath":"lib/...","content":"完整文件内容"}]}
- relativePath 相对 Flutter 工程根目录，必须用正斜杠
- 只输出 JSON，不要 markdown`;

function maxRounds(): number {
  const n = Number(process.env.CODEGEN_AUTOFIX_MAX_ROUNDS ?? "3");
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 5) : 3;
}

function isAutoFixDisabled(): boolean {
  return process.env.CODEGEN_AUTOFIX_DISABLED === "1";
}

function extractDartPaths(analyzeOutput: string, appDir: string): string[] {
  const found = new Set<string>();
  const re = /(?:^|\s)(lib\/[^\s:]+\.dart)/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(analyzeOutput))) {
    found.add(m[1]);
  }
  if (found.size === 0) {
    found.add("lib/router/app_router.dart");
  }
  return [...found].filter((rel) => {
    const full = path.join(appDir, rel);
    return full.startsWith(appDir);
  });
}

/** 交给 AI 的文件：只放能完整放下的，原文留着给覆盖前比对 */
export async function readFilesForFix(
  appDir: string,
  relativePaths: string[],
  log: string[] = []
): Promise<{ context: string; originals: Map<string, string> }> {
  const chunks: string[] = [];
  const originals = new Map<string, string>();
  for (const rel of relativePaths.slice(0, 6)) {
    try {
      const content = await fs.readFile(path.join(appDir, rel), "utf8");
      if (!fitsForAiFix(content)) {
        log.push(`  ${rel} 有 ${content.length} 字，超过 ${AI_FIX_MAX_CHARS} 字，不交给 AI 改`);
        continue;
      }
      originals.set(rel, content);
      chunks.push(`=== ${rel} ===\n${content}`);
    } catch {
      /* skip missing */
    }
  }
  return { context: chunks.join("\n\n"), originals };
}

/**
 * 覆盖文件：已有的文件只覆盖完整交给过 AI 的那些，且新内容不能比原文件短太多；
 * 不存在的文件可以新建
 */
export async function applyPatches(
  appDir: string,
  patches: Array<{ relativePath?: string; content?: string }>,
  originals: Map<string, string> = new Map(),
  log: string[] = []
): Promise<number> {
  let applied = 0;
  for (const p of patches) {
    if (!p.relativePath || typeof p.content !== "string") continue;
    const rel = p.relativePath.replace(/^\/+/, "");
    if (!rel.startsWith("lib/") || rel.includes("..")) continue;
    const full = path.join(appDir, rel);
    if (!full.startsWith(appDir)) continue;
    const exists = await fs.stat(full).then(() => true, () => false);
    const original = originals.get(rel);
    if (exists && original === undefined) {
      log.push(`  ${rel} 没有完整给 AI 看过，不覆盖`);
      continue;
    }
    if (original !== undefined && !isPlausibleRewrite(original, p.content)) {
      log.push(`  ${rel} AI 返回的内容比原文件短太多，可能漏了代码，没有采用`);
      continue;
    }
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, p.content, "utf8");
    applied++;
  }
  return applied;
}

async function requestFixPatches(
  analyzeOutput: string,
  filesContext: string
): Promise<Array<{ relativePath: string; content: string }>> {
  const { content } = await callLLM({
    systemPrompt: AUTOFIX_SYSTEM,
    userPrompt: [
      "=== dart analyze 输出（末尾）===",
      analyzeOutput.slice(-3500),
      "",
      "=== 当前相关源文件 ===",
      filesContext
    ].join("\n"),
    temperature: 0.1
  });

  const parsed = parseJsonFromLlmText(content) as {
    patches?: Array<{ relativePath?: string; content?: string }>;
  };
  if (!parsed?.patches?.length) {
    throw new Error("自动修错：LLM 未返回 patches");
  }
  return parsed.patches.filter(
    (p): p is { relativePath: string; content: string } =>
      typeof p.relativePath === "string" && typeof p.content === "string"
  );
}

export type AutoFixResult = {
  analyze: DockerAnalyzeResult;
  rounds: number;
  log: string[];
};

/** analyze 失败时最多 N 轮 LLM patch + 重跑 analyze */
export async function runAutoFixAnalyzeLoop(options: {
  appDir: string;
  initialAnalyze?: DockerAnalyzeResult;
}): Promise<AutoFixResult> {
  const log: string[] = [];
  let analyze =
    options.initialAnalyze ?? runDockerFlutterAnalyze({ outDir: options.appDir });
  let rounds = 0;
  const limit = maxRounds();

  if (isAutoFixDisabled() || analyze.status !== "failed") {
    return { analyze, rounds, log };
  }

  while (analyze.status === "failed" && rounds < limit) {
    rounds++;
    log.push(`auto-fix 第 ${rounds} 轮`);

    const output = analyze.output ?? "";
    const paths = extractDartPaths(output, options.appDir);
    const { context: filesContext, originals } = await readFilesForFix(options.appDir, paths, log);
    if (originals.size === 0) {
      log.push("  没有能完整交给 AI 的文件，停止自动修错");
      break;
    }

    try {
      const patches = await requestFixPatches(output, filesContext);
      const applied = await applyPatches(options.appDir, patches, originals, log);
      log.push(`  应用 ${applied} 个补丁`);
      if (applied === 0) break;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.push(`  LLM 修错失败：${msg}`);
      break;
    }

    analyze = runDockerFlutterAnalyze({ outDir: options.appDir });
    if (analyze.status === "passed") {
      log.push("  analyze 已通过");
      break;
    }
  }

  return { analyze, rounds, log };
}
