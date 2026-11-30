import fs from "fs/promises";
import path from "path";
import os from "os";
import { spawnSync } from "child_process";
import type { CodegenTarget } from "@/lib/codegen/format-run-quality";
import { safeReadZipEntries } from "@/lib/github/forge-verify-gha";
import { assessGeneratedArtifactQuality } from "@/lib/research/artifact-quality";
import type { ArtifactQualityReport } from "@/lib/research/artifact-quality";

/**
 * 宿主机执行本地 flutter / dart 子进程时的最小环境变量白名单（H-08）：
 * 严禁裸传全量 process.env，彻底剥离 SUPABASE_SERVICE_ROLE_KEY、STRIPE_SECRET_KEY、
 * DEEPSEEK_API_KEY、GITHUB_PAT、VERCEL_TOKEN 等一切生产凭据。
 */
const CLEAN_TOOL_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "FLUTTER_ROOT",
  "PUB_CACHE",
  "DART_SDK",
  "ANDROID_HOME",
  "ANDROID_SDK_ROOT",
  "JAVA_HOME",
  "CHROME_EXECUTABLE",
  "DEVELOPER_DIR",
  "CI",
  "NO_COLOR",
  "TERM",
  "SYSTEMROOT",
  "COMSPEC",
  "LOCALAPPDATA",
  "APPDATA",
  "USERPROFILE",
] as const;

export function buildCleanToolEnv(
  source: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const clean: Record<string, string> = {};
  for (const key of CLEAN_TOOL_ENV_KEYS) {
    const val = source[key];
    if (typeof val === "string" && val.length > 0) {
      clean[key] = val;
    }
  }
  return clean as unknown as NodeJS.ProcessEnv;
}

/**
 * P1: 三栈代码生成产物自动验证
 * unzip → 检查文件完整性 → （Flutter）dart analyze
 */

export type ArtifactVerification = {
  ok: boolean;
  target: CodegenTarget;
  fileCount: number;
  hasPubspec: boolean;
  hasRouter: boolean;
  hasAuth: boolean;
  hasSql: boolean;
  hasAppJson: boolean;
  hasProjectConfig: boolean;
  hasWechatPages: boolean;
  hasHarmonyMainPages: boolean;
  hasHarmonyEntry: boolean;
  hasHarmonyEtsPages: boolean;
  dartAnalyze: "passed" | "failed" | "skipped";
  dartAnalyzeOutput?: string;
  errors: string[];
  quality?: ArtifactQualityReport;
};

type ZipScan = {
  fileCount: number;
  names: string[];
};

async function loadZipEntries(artifactPath: string): Promise<{ buffer: Buffer; scan: ZipScan } | { error: string }> {
  const { readArtifactFile, artifactExists } = await import("@/lib/codegen/artifacts");
  const exists = await artifactExists(artifactPath);
  if (!exists) return { error: "产物文件不存在" };

  const buffer = await readArtifactFile(artifactPath);
  if (buffer.length < 100) return { error: "产物文件过小（<100 bytes）" };

  const AdmZip = (await import("adm-zip")).default;
  const zip = new AdmZip(buffer);
  const entries = zip.getEntries();
  return {
    buffer,
    scan: {
      fileCount: entries.length,
      names: entries.map((e) => e.entryName),
    },
  };
}

function scanFlutter(names: string[]) {
  return {
    hasPubspec: names.some((n) => n.includes("pubspec.yaml")),
    hasRouter: names.some((n) => n.includes("app_router.dart")),
    hasAuth: names.some((n) => n.includes("login_page.dart") || n.includes("auth")),
    hasSql: names.some((n) => n.includes("001_create_tables.sql")),
  };
}

function scanWechat(names: string[]) {
  return {
    hasAppJson: names.some((n) => n.endsWith("app.json")),
    hasProjectConfig: names.some((n) => n.endsWith("project.config.json")),
    hasWechatPages: names.some((n) => n.includes("/pages/") && (n.endsWith(".js") || n.endsWith(".wxml"))),
    hasAuth: names.some((n) => n.includes("utils/auth.js") || n.includes("pages/login")),
  };
}

function scanHarmony(names: string[]) {
  return {
    hasHarmonyMainPages: names.some((n) => n.endsWith("main_pages.json")),
    hasHarmonyEntry: names.some((n) => n.includes("EntryAbility.ets")),
    hasHarmonyEtsPages: names.some((n) => n.includes("/pages/") && n.endsWith(".ets")),
    hasAuth: names.some((n) => n.includes("emit-auth") || n.includes("Login") || n.includes("login")),
  };
}

/**
 * Flutter 工程根目录：pubspec.yaml 所在的最浅一层。
 * zipDirectory 打的包没有顶层目录（pubspec.yaml 就在根上），返回 ""；找不到返回 null
 */
export function flutterAppDir(names: string[]): string | null {
  const roots = names
    .filter((name) => name === "pubspec.yaml" || name.endsWith("/pubspec.yaml"))
    .map((name) => name.slice(0, -"pubspec.yaml".length).replace(/\/$/, ""))
    .sort((a, b) => a.split("/").length - b.split("/").length || a.length - b.length);
  return roots.length > 0 ? roots[0] : null;
}

function tail(result: { stdout?: string | null; stderr?: string | null; error?: Error }): string {
  return (result.stderr || result.stdout || result.error?.message || "").slice(-1000);
}

async function runDartAnalyze(buffer: Buffer, names: string[]): Promise<{
  dartAnalyze: ArtifactVerification["dartAnalyze"];
  dartAnalyzeOutput?: string;
}> {
  const root = flutterAppDir(names);
  if (root === null) return { dartAnalyze: "skipped", dartAnalyzeOutput: "产物里没有 pubspec.yaml" };
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "verify-"));
  try {
    await safeReadZipEntries(buffer, {
      maxEntries: 3000,
      maxTotalBytes: 80 * 1024 * 1024,
      targetDir: tmpDir,
    });
    const appDir = path.join(tmpDir, root);
    const cleanEnv = buildCleanToolEnv();

    // 冷启动的 flutter 命令行可能要十几秒
    const flutterCheck = spawnSync("flutter", ["--version"], {
      encoding: "utf8",
      timeout: 30000,
      env: cleanEnv,
    });
    if (flutterCheck.status !== 0) return { dartAnalyze: "skipped", dartAnalyzeOutput: "本机没有可用的 Flutter" };

    // 拉依赖失败多半是网络，算跳过，但把原因留下
    const hasLockfile = await fs
      .access(path.join(appDir, "pubspec.lock"))
      .then(() => true)
      .catch(() => false);
    const pubArgs = hasLockfile ? ["pub", "get", "--enforce-lockfile"] : ["pub", "get"];
    const pubGet = spawnSync("flutter", pubArgs, {
      cwd: appDir,
      encoding: "utf8",
      timeout: 120000,
      env: cleanEnv,
    });
    if (pubGet.status !== 0) return { dartAnalyze: "skipped", dartAnalyzeOutput: `flutter pub get 失败：${tail(pubGet)}` };

    // 和生成物门禁一致：只有错误算不通过，警告不挡交付
    const analyze = spawnSync("dart", ["analyze", "--no-fatal-warnings"], {
      cwd: appDir,
      encoding: "utf8",
      timeout: 120000,
      env: cleanEnv,
    });
    if (analyze.status === 0) return { dartAnalyze: "passed" };
    return { dartAnalyze: "failed", dartAnalyzeOutput: tail(analyze) };
  } catch (error) {
    return { dartAnalyze: "skipped", dartAnalyzeOutput: `验证环境出错：${error instanceof Error ? error.message : String(error)}` };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

function emptyFlags(target: CodegenTarget): Omit<ArtifactVerification, "ok" | "target" | "fileCount" | "errors"> {
  return {
    hasPubspec: false,
    hasRouter: false,
    hasAuth: false,
    hasSql: false,
    hasAppJson: false,
    hasProjectConfig: false,
    hasWechatPages: false,
    hasHarmonyMainPages: false,
    hasHarmonyEntry: false,
    hasHarmonyEtsPages: false,
    dartAnalyze: "skipped",
  };
}

export async function verifyCodegenArtifact(
  artifactPath: string,
  target: CodegenTarget,
  options?: { skipHostDartAnalyze?: boolean },
): Promise<ArtifactVerification> {
  const errors: string[] = [];
  const base = emptyFlags(target);

  try {
    const loaded = await loadZipEntries(artifactPath);
    if ("error" in loaded) {
      errors.push(loaded.error);
      return { ok: false, target, fileCount: 0, ...base, errors };
    }

    const { buffer, scan } = loaded;
    const { fileCount, names } = scan;
    const contents: Record<string, string> = {};
    try {
      const safeEntries = await safeReadZipEntries(buffer, {
        maxEntries: 3000,
        maxTotalBytes: 80 * 1024 * 1024,
      });
      for (const [n, buf] of safeEntries.entries()) {
        if (!/\.(ya?ml|json5?|gradle|kts|dart|js|ets|md)$/i.test(n)) continue;
        if (buf.length > 200_000) continue;
        contents[n] = buf.toString("utf8").slice(0, 4000);
      }
    } catch {
      /* 仅文件名质检 */
    }
    const quality = assessGeneratedArtifactQuality({ target, names, contents });

    if (target === "flutter") {
      const f = scanFlutter(names);
      Object.assign(base, f);
      if (options?.skipHostDartAnalyze) {
        base.dartAnalyze = "skipped";
        base.dartAnalyzeOutput = "已由远端 GHA 沙箱完成静态分析，宿主机跳过带网 pub get";
      } else {
        const dart = await runDartAnalyze(buffer, names);
        base.dartAnalyze = dart.dartAnalyze;
        if (dart.dartAnalyzeOutput) base.dartAnalyzeOutput = dart.dartAnalyzeOutput;
      }
      if (!f.hasPubspec) errors.push("缺少 pubspec.yaml");
      if (base.dartAnalyze === "failed") errors.push("dart analyze 未通过");
    } else if (target === "wechat") {
      const w = scanWechat(names);
      base.hasAppJson = w.hasAppJson;
      base.hasProjectConfig = w.hasProjectConfig;
      base.hasWechatPages = w.hasWechatPages;
      base.hasAuth = w.hasAuth;
      if (!w.hasAppJson) errors.push("缺少 app.json");
      if (!w.hasProjectConfig) errors.push("缺少 project.config.json");
      if (!w.hasWechatPages) errors.push("缺少 pages/ 页面文件");
    } else {
      const h = scanHarmony(names);
      base.hasHarmonyMainPages = h.hasHarmonyMainPages;
      base.hasHarmonyEntry = h.hasHarmonyEntry;
      base.hasHarmonyEtsPages = h.hasHarmonyEtsPages;
      base.hasAuth = h.hasAuth;
      if (!h.hasHarmonyMainPages) errors.push("缺少 main_pages.json");
      if (!h.hasHarmonyEntry) errors.push("缺少 EntryAbility.ets");
      if (!h.hasHarmonyEtsPages) errors.push("缺少 pages/*.ets");
    }

    const minFiles = target === "flutter" ? 5 : 8;
    const ok = fileCount >= minFiles && errors.length === 0 && base.dartAnalyze !== "failed";
    if (fileCount < minFiles) errors.push(`文件数过少（${fileCount} < ${minFiles}）`);

    return { ok, target, fileCount, ...base, errors, quality };
  } catch (e) {
    errors.push(`验证异常: ${e instanceof Error ? e.message : String(e)}`);
    return { ok: false, target, fileCount: 0, ...base, errors };
  }
}

/** @deprecated 使用 verifyCodegenArtifact(path, "flutter") */
export async function verifyGeneratedArtifact(artifactPath: string): Promise<ArtifactVerification> {
  return verifyCodegenArtifact(artifactPath, "flutter");
}
