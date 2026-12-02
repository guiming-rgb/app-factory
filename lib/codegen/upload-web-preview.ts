import crypto from "crypto";
import fs from "fs/promises";
import path from "path";

import { writeArtifactFile } from "@/lib/codegen/artifacts";
import { getCodegenStorageBucket } from "@/lib/codegen/storage";
import { zipDirectory } from "@/lib/codegen/zip";

/**
 * P1: 将 Flutter Web 构建产物上传到 Supabase Storage
 * 返回公网可访问的 URL（通过 Supabase Storage API）
 */

/**
 * Vercel 静态 Web 预览文件白名单（H-08）：
 * 仅允许静态前端构建产物扩展名，严禁上传 vercel.json / package.json / api/** / .vercel/** / 服务端脚本，
 * 彻底杜绝在共享预览 Vercel 项目中注入 Serverless Function 窃取项目环境变量。
 */
export const ALLOWED_VERCEL_STATIC_EXTENSIONS = new Set<string>([
  ".html",
  ".htm",
  ".js",
  ".mjs",
  ".css",
  ".json",
  ".webmanifest",
  ".wasm",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg",
  ".ico",
  ".webp",
  ".avif",
  ".ttf",
  ".otf",
  ".woff",
  ".woff2",
  ".txt",
  ".map",
  ".bin",
  ".frag",
  ".mp3",
  ".wav",
  ".ogg",
  ".mp4",
  ".webm",
]);

const FORBIDDEN_VERCEL_FILENAMES = new Set<string>([
  "vercel.json",
  "now.json",
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "tsconfig.json",
  "next.config.js",
  "next.config.mjs",
  "next.config.ts",
  "middleware.js",
  "middleware.ts",
  "middleware.mjs",
]);

export function isAllowedVercelStaticPath(relativePath: string): boolean {
  if (
    !relativePath ||
    relativePath.includes("\0") ||
    relativePath.includes("\\") ||
    relativePath.startsWith("/")
  ) {
    return false;
  }
  const normalized = path.posix.normalize(relativePath);
  if (
    !normalized ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../")
  ) {
    return false;
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => !seg || seg.startsWith("."))) {
    return false;
  }
  // 严禁 Vercel Functions 默认路由目录 api/**
  if (segments[0]!.toLowerCase() === "api") {
    return false;
  }
  const baseName = segments[segments.length - 1]!.toLowerCase();
  if (FORBIDDEN_VERCEL_FILENAMES.has(baseName)) {
    return false;
  }
  const ext = path.posix.extname(baseName).toLowerCase();
  return ALLOWED_VERCEL_STATIC_EXTENSIONS.has(ext);
}

/**
 * 上传 Flutter Web 构建产物并返回相对路径。
 * 上传为一个 ZIP 包（浏览器无法直接解压），同时上传各文件为独立 artifact。
 * 返回预览用的相对路径（在 run 的 artifact 目录下）。
 */
export async function uploadFlutterWebPreview(
  runId: string,
  webBuildDir: string
): Promise<string | null> {
  try {
    // 确保 index.html 存在
    const indexPath = path.join(webBuildDir, "index.html");
    try {
      await fs.access(indexPath);
    } catch {
      return null;
    }

    // 将 web build 目录打包上传
    const buffer = await zipDirectory(webBuildDir);
    const { relativePath } = await writeArtifactFile(
      runId,
      "flutter-web.zip",
      buffer
    );

    // 上传 web 构建产物的关键文件（严格受静态白名单约束）
    try {
      const files = await fs.readdir(webBuildDir);
      for (const file of files) {
        if (!isAllowedVercelStaticPath(file)) continue;
        const fp = path.join(webBuildDir, file);
        const stat = await fs.lstat(fp);
        if (stat.isFile() && !stat.isSymbolicLink()) {
          const content = await fs.readFile(fp);
          await writeArtifactFile(runId, `flutter-web/${file}`, content);
        }
      }
    } catch (e) {
      console.warn("[uploadFlutterWebPreview] individual files:", e);
    }

    // 也写一个可浏览的 HTML 说明（如果无法直接托管静态站）
    const bucket = getCodegenStorageBucket();
    const htmlNote = Buffer.from(
      `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <title>Flutter Web 预览</title>
  <style>
    body { font-family: system-ui; max-width: 600px; margin: 100px auto; text-align: center; }
    a { color: #7c3aed; }
  </style>
</head>
<body>
  <h1>📱 Flutter Web 构建已完成</h1>
  <p>Web 产物已打包在 <code>flutter-web.zip</code> 中。</p>
  <p>本地运行：解压后执行 <code>cd build/web && python3 -m http.server 8000</code></p>
  <p>或部署到 Vercel/Netlify 静态托管。</p>
  <p><small>Bucket: ${bucket}</small></p>
</body>
</html>`,
      "utf8"
    );
    await writeArtifactFile(runId, "web-preview.html", htmlNote);

    return relativePath;
  } catch (err) {
    console.warn("[uploadFlutterWebPreview]", err);
    return null;
  }
}

const VERCEL_INLINE_RAW_LIMIT_BYTES = 4 * 1024 * 1024;
const VERCEL_FILE_UPLOAD_CONCURRENCY = 4;

type StaticBuildFile = { file: string; buffer: Buffer };
type VercelFileRef =
  | { file: string; data: string; encoding: "base64" }
  | { file: string; sha: string; size: number };

async function parseVercelErrorMessage(res: Response): Promise<string> {
  const err = (await res.json().catch(() => ({}))) as {
    message?: string;
    error?: { message?: string };
  };
  return err.error?.message || err.message || `Vercel API ${res.status}`;
}

async function uploadFilesToVercelV2(
  entries: StaticBuildFile[],
  token: string,
  teamQuery: string
): Promise<Array<{ file: string; sha: string; size: number }>> {
  const refs: Array<{ file: string; sha: string; size: number }> = [];
  const uniqueBuffers = new Map<string, Buffer>();
  for (const entry of entries) {
    const sha = crypto.createHash("sha1").update(entry.buffer).digest("hex");
    refs.push({ file: entry.file, sha, size: entry.buffer.length });
    if (!uniqueBuffers.has(sha)) {
      uniqueBuffers.set(sha, entry.buffer);
    }
  }

  const queue = Array.from(uniqueBuffers.entries());
  const uploadEndpoint = `https://api.vercel.com/v2/files${teamQuery}`;
  let cursor = 0;
  const workerCount = Math.min(VERCEL_FILE_UPLOAD_CONCURRENCY, queue.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < queue.length) {
        const index = cursor++;
        const [sha, buffer] = queue[index]!;
        const uploadRes = await fetch(uploadEndpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/octet-stream",
            "Content-Length": String(buffer.length),
            "x-vercel-digest": sha,
          },
          signal: AbortSignal.timeout(120_000),
          body: new Uint8Array(buffer),
        });
        if (!uploadRes.ok) {
          throw new Error(await parseVercelErrorMessage(uploadRes));
        }
      }
    })
  );

  return refs;
}

/** 规范化 Vercel 部署名（仅允许小写字母、数字与单连字符，长度 ≤ 100） */
export function sanitizeVercelDeploymentName(appName: string): string {
  const slug = appName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 88);
  return `app-factory-${slug || "app"}`;
}

/** P1: 部署 Flutter Web 到 Vercel 静态托管 */
export async function deployFlutterWebToVercel(
  webBuildDir: string,
  appName: string
): Promise<{ url: string } | { error: string }> {
  const token = process.env.VERCEL_TOKEN?.trim();
  if (!token) return { error: "缺少 VERCEL_TOKEN 环境变量" };
  // 只部署到专门放预览的项目：以前用 VERCEL_PROJECT_ID 并以 production 发布，若它是工厂自己的项目，
  // 生成的 App 会替换掉工厂网站；不设时每个 App 都新建一个 Vercel 项目且从不清理
  const projectId = process.env.FLUTTER_WEB_VERCEL_PROJECT_ID?.trim();
  if (!projectId) return { error: "未配置 FLUTTER_WEB_VERCEL_PROJECT_ID，跳过 Web 预览部署" };

  try {
    const entries = await walkAllowedVercelStaticFiles(webBuildDir);
    if (entries.length === 0) {
      return { error: "Web 预览目录中未找到合法静态文件，已中止部署" };
    }

    const teamId =
      process.env.FLUTTER_WEB_VERCEL_TEAM_ID?.trim() ||
      process.env.VERCEL_ORG_ID?.trim() ||
      "";
    const teamQuery = teamId ? `?teamId=${encodeURIComponent(teamId)}` : "";
    const totalRawBytes = entries.reduce((sum, entry) => sum + entry.buffer.length, 0);
    const files: VercelFileRef[] =
      totalRawBytes <= VERCEL_INLINE_RAW_LIMIT_BYTES
        ? entries.map((entry) => ({
            file: entry.file,
            data: entry.buffer.toString("base64"),
            encoding: "base64",
          }))
        : await uploadFilesToVercelV2(entries, token, teamQuery);

    // Vercel v13/deployments 省略 target 即生成标准预览部署（传 target: "preview" 会报 400）；
    // 构建产物超过 4MB 原始字节时改走 /v2/files SHA-1 分文件上传，绕开 /v13/deployments 10MB 请求体上限；
    // 同时锁死 framework: null，杜绝自动识别框架执行构建脚本。
    const deployRes = await fetch(`https://api.vercel.com/v13/deployments${teamQuery}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(120_000),
      body: JSON.stringify({
        name: sanitizeVercelDeploymentName(appName),
        project: projectId,
        projectSettings: { framework: null },
        files,
      }),
    });

    if (!deployRes.ok) {
      return { error: await parseVercelErrorMessage(deployRes) };
    }

    const deploy = (await deployRes.json()) as { url: string };
    return { url: `https://${deploy.url}` };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "部署失败" };
  }
}

async function walkAllowedVercelStaticFiles(dir: string): Promise<StaticBuildFile[]> {
  const files: StaticBuildFile[] = [];

  async function walk(currentDir: string, prefix = "") {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      // 严禁遍历隐藏目录（如 .vercel / .git）与 Vercel Serverless 目录 api/
      if (entry.name.startsWith(".")) continue;
      if (!prefix && entry.name.toLowerCase() === "api") continue;

      const fullPath = path.join(currentDir, entry.name);
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(fullPath, relativePath);
      } else if (entry.isFile()) {
        if (!isAllowedVercelStaticPath(relativePath)) continue;
        files.push({ file: relativePath, buffer: await fs.readFile(fullPath) });
      }
    }
  }

  await walk(dir);
  return files;
}

/**
 * 收集 Web 构建产物文件为 Vercel 格式：全部目录（canvaskit 等也要），一律按 base64 读，
 * 以前按 utf8 读，字体、图片、wasm 都被破坏，还漏掉了 canvaskit 目录
 */
export async function collectFilesForVercel(dir: string): Promise<Array<{ file: string; data: string; encoding: string }>> {
  const entries = await walkAllowedVercelStaticFiles(dir);
  return entries.map((entry) => ({
    file: entry.file,
    data: entry.buffer.toString("base64"),
    encoding: "base64",
  }));
}
