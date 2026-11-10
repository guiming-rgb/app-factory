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

    // 上传 web 构建产物的关键文件（index.html + main.dart.js）
    try {
      const files = await fs.readdir(webBuildDir);
      for (const file of files) {
        const fp = path.join(webBuildDir, file);
        const stat = await fs.stat(fp);
        if (stat.isFile()) {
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
    // Vercel API: 创建部署（预览环境）
    const deployRes = await fetch("https://api.vercel.com/v13/deployments", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(120_000),
      body: JSON.stringify({
        name: `app-factory-${appName}`,
        project: projectId,
        target: "preview",
        files: await collectFilesForVercel(webBuildDir),
      }),
    });

    if (!deployRes.ok) {
      const err = await deployRes.json().catch(() => ({}));
      return { error: (err as Record<string, unknown>).message as string || `Vercel API ${deployRes.status}` };
    }

    const deploy = (await deployRes.json()) as { url: string };
    return { url: `https://${deploy.url}` };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "部署失败" };
  }
}

/**
 * 收集 Web 构建产物文件为 Vercel 格式：全部目录（canvaskit 等也要），一律按 base64 读，
 * 以前按 utf8 读，字体、图片、wasm 都被破坏，还漏掉了 canvaskit 目录
 */
export async function collectFilesForVercel(dir: string): Promise<Array<{ file: string; data: string; encoding: string }>> {
  const files: Array<{ file: string; data: string; encoding: string }> = [];

  async function walk(currentDir: string, prefix = "") {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(fullPath, relativePath);
      } else if (entry.isFile()) {
        const content = await fs.readFile(fullPath);
        files.push({ file: relativePath, data: content.toString("base64"), encoding: "base64" });
      }
    }
  }

  await walk(dir);
  return files;
}
