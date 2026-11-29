import fs from "fs/promises";
import os from "os";
import path from "path";

import { isTodoAppSpec } from "@/lib/app-spec/detect-todo-app";
import { detectIndustryWithConfidence } from "@/lib/app-spec/industry";
import { fingerprintAppSpec } from "@/lib/app-spec/spec-fingerprint";
import { assessSpecQuality } from "@/lib/app-spec/spec-quality";
import type { AppSpec } from "@/lib/app-spec/types";
import { writeArtifactFile, writePreviewHtml } from "@/lib/codegen/artifacts";
import { generateSpecPreviewHtml } from "@/lib/codegen/preview-html";
import { getCodegenStorageBucket } from "@/lib/codegen/storage";
import {
  verifyCodegenArtifact,
  type ArtifactVerification,
} from "@/lib/codegen/verify-artifact";
import { zipDirectory } from "@/lib/codegen/zip";
import {
  FORGE_WEB_ARTIFACT_MAX_BYTES,
  safeReadZipEntries,
} from "@/lib/github/forge-verify-gha";

export type FlutterPostPackageInput = {
  runId: string;
  projectId: string;
  userId?: string;
  appDir: string;
  appName: string;
  displayName: string;
  spec: AppSpec;
  specSource: string;
  specWarning?: string;
  analyzeStatus: "passed" | "failed" | "skipped";
  analyzeEnvironment: "docker-local" | "gha-ubuntu-remote" | "vercel-no-docker" | "no-docker";
  analyzeReason?: string;
  analyzeOutput?: string;
  featureForgeMeta?: Record<string, unknown>;
  remoteWebBuildZip?: Buffer | null;
  /** 测试注入用 */
  artifactWriter?: typeof writeArtifactFile;
  previewWriter?: typeof writePreviewHtml;
  verifier?: typeof verifyCodegenArtifact;
};

export type FlutterPostPackageResult = {
  artifactPath: string;
  fileName: string;
  specSource: string;
  sqlArtifactPath: string | null;
  previewPath: string;
  storageUploaded: boolean;
  metadata: Record<string, unknown>;
};

/**
 * 与 FlutterExecutor 同步路径 100% 对齐的全量产物打包与标准元数据构建（闭环 P3B-5）：
 * 1. supabase_migration.sql（优先复用含自定义表的落盘 001_create_tables.sql）
 * 2. preview/index.html
 * 3. ${appName}-flutter.zip + verifyCodegenArtifact 结构复验
 * 4. ${appName}-backend-api.zip（含后端路由与 Edge Functions）
 * 5. 可选 Web 预览（消费 GHA 回传的只读 web-build ZIP 或本地构建）
 * 6. 标准全量 baseMeta（行业识别、质量分、指纹、分析状态等）
 */
export async function packageFlutterArtifactsAndMeta(
  input: FlutterPostPackageInput
): Promise<FlutterPostPackageResult> {
  const writer = input.artifactWriter ?? writeArtifactFile;
  const previewWriter = input.previewWriter ?? writePreviewHtml;
  const verifier = input.verifier ?? verifyCodegenArtifact;

  const { runId, spec, appDir, appName, displayName } = input;
  const quality = assessSpecQuality(spec);
  const specFingerprint = fingerprintAppSpec(spec);

  // 1. SQL DDL（优先读已落盘含自定义表的迁移文件，与 ZIP 保持完全一致）
  let sqlArtifactPath: string | null = null;
  try {
    let fullSql: string | null = null;
    try {
      fullSql = await fs.readFile(
        path.join(appDir, "supabase", "migrations", "001_create_tables.sql"),
        "utf8"
      );
    } catch {
      fullSql = null;
    }
    if (!fullSql) {
      const { generateCreateTableDDL } = await import(
        "@/lib/app-spec/generate-ddl"
      );
      fullSql = generateCreateTableDDL(spec).fullSql;
    }
    const { relativePath } = await writer(
      runId,
      "supabase_migration.sql",
      Buffer.from(fullSql, "utf8")
    );
    sqlArtifactPath = relativePath;
  } catch (err) {
    console.warn("[flutter-post-package] SQL upload skipped:", err);
  }

  // 2. HTML 预览
  const previewHtml = generateSpecPreviewHtml(spec);
  const previewPath = await previewWriter(runId, previewHtml);

  // 3. 打包最终 Flutter 源码 ZIP + 上传
  const fileName = `${appName}-flutter.zip`;
  const zipBuf = await zipDirectory(appDir);
  const pkg = await writer(runId, fileName, zipBuf);

  // 4. 产物结构复验（与 BaseCodegenExecutor:318-326 对齐；远端 GHA 已验证通过时严禁宿主机重跑带网 pub get）
  const verification: ArtifactVerification = await verifier(
    pkg.relativePath,
    "flutter",
    {
      skipHostDartAnalyze:
        input.analyzeEnvironment === "gha-ubuntu-remote" ||
        input.analyzeEnvironment === "vercel-no-docker",
    }
  );
  if (!verification.ok) {
    throw new Error(`产物验证失败：${verification.errors.join("; ")}`);
  }

  const extraMeta: Record<string, unknown> = {};

  // 5. 后端 API + Edge Functions ZIP（与 FlutterExecutor:261-309 对齐）
  try {
    const { generateBackendApi } = await import(
      "@/lib/app-spec/generate-backend-api"
    );
    const api = generateBackendApi(spec);
    const backendDir = path.join(path.dirname(appDir), `${appName}-backend`);
    await fs.mkdir(backendDir, { recursive: true });
    await Promise.all([
      fs.writeFile(path.join(backendDir, "server.ts"), api.apiRoutes, "utf8"),
      fs.writeFile(path.join(backendDir, "types.ts"), api.supabaseTypes, "utf8"),
      fs.writeFile(path.join(backendDir, ".env.example"), api.envTemplate, "utf8"),
      fs.writeFile(path.join(backendDir, "package.json"), api.packageJson, "utf8"),
      fs.writeFile(path.join(backendDir, "README.md"), api.readme, "utf8"),
    ]);

    try {
      const { generateEdgeFunctions: genFuncs, generateEdgeFunctionIndex } =
        await import("@/lib/app-spec/generate-edge-functions");
      const funcs = genFuncs(spec);
      const edgeDir = path.join(backendDir, "supabase", "functions");
      await fs.mkdir(edgeDir, { recursive: true });
      const entities = spec.entities as Array<{ name?: string }> | undefined;
      for (let i = 0; i < funcs.length; i++) {
        const e = entities?.[i];
        const fnName = e?.name ? e.name.toLowerCase() + "s" : `entity_${i}`;
        const fnDir = path.join(edgeDir, fnName);
        await fs.mkdir(fnDir, { recursive: true });
        await fs.writeFile(path.join(fnDir, "index.ts"), funcs[i]!, "utf8");
      }
      await fs.writeFile(
        path.join(backendDir, "EDGE_FUNCTIONS.md"),
        generateEdgeFunctionIndex(spec),
        "utf8"
      );
      await fs.writeFile(path.join(edgeDir, ".gitkeep"), "", "utf8");
    } catch (err) {
      console.warn("[flutter-post-package] Edge Functions optional step failed:", err);
    }

    const apiZip = await zipDirectory(backendDir);
    await writer(runId, `${appName}-backend-api.zip`, apiZip);
    extraMeta.backendApiGenerated = true;
  } catch (err) {
    console.warn("[flutter-post-package] backend API skipped:", err);
  }

  // 6. 可选 Web 预览：优先消费 GHA Linux 回传的只读 web-build ZIP（安全解压）
  if (input.remoteWebBuildZip && input.remoteWebBuildZip.length > 0) {
    const tmpWebDir = await fs.mkdtemp(path.join(os.tmpdir(), "forge-web-"));
    try {
      await safeReadZipEntries(input.remoteWebBuildZip, {
        maxEntries: 600,
        maxTotalBytes: FORGE_WEB_ARTIFACT_MAX_BYTES * 2,
        targetDir: tmpWebDir,
      });
      const { uploadFlutterWebPreview, deployFlutterWebToVercel } =
        await import("@/lib/codegen/upload-web-preview");
      const flutterWebArtifact = await uploadFlutterWebPreview(runId, tmpWebDir);
      if (flutterWebArtifact) {
        extraMeta.flutterWebArtifact = flutterWebArtifact;
      }
      const deployment = await deployFlutterWebToVercel(tmpWebDir, appName);
      if ("url" in deployment) {
        extraMeta.webDeploymentUrl = deployment.url;
        extraMeta.webDeploymentStatus = "passed";
      } else {
        extraMeta.webDeploymentStatus = "skipped";
        extraMeta.webDeploymentReason = deployment.error;
      }
    } catch (err) {
      console.warn("[flutter-post-package] remote web preview skipped:", err);
    } finally {
      await fs.rm(tmpWebDir, { recursive: true, force: true }).catch(() => {});
    }
  } else if (input.analyzeEnvironment === "docker-local") {
    try {
      const { tryBuildFlutterWeb } = await import(
        "@/lib/flutter-codegen/build-web"
      );
      const webResult = tryBuildFlutterWeb(appDir);
      if (webResult.success && webResult.buildDir) {
        const { uploadFlutterWebPreview, deployFlutterWebToVercel } =
          await import("@/lib/codegen/upload-web-preview");
        const flutterWebArtifact = await uploadFlutterWebPreview(
          runId,
          webResult.buildDir
        );
        extraMeta.flutterWebArtifact = flutterWebArtifact;
        const deployment = await deployFlutterWebToVercel(
          webResult.buildDir,
          appName
        );
        if ("url" in deployment) {
          extraMeta.webDeploymentUrl = deployment.url;
          extraMeta.webDeploymentStatus = "passed";
        } else {
          extraMeta.webDeploymentStatus = "skipped";
          extraMeta.webDeploymentReason = deployment.error;
        }
      }
    } catch (err) {
      console.warn("[flutter-post-package] local web build skipped:", err);
    }
  }

  // 7. 组装全套标准 baseMeta（与 BaseCodegenExecutor:523-554 & FlutterExecutor:85-106 对齐）
  const industryDetection = detectIndustryWithConfidence(
    spec as unknown as Record<string, unknown>
  );

  const metadata: Record<string, unknown> = {
    codegenTarget: "flutter",
    ...(input.userId ? { requestedByUserId: input.userId } : {}),
    fileName,
    displayName,
    industryDetected: industryDetection.industry,
    industryConfidence: industryDetection.confidence,
    industrySource: industryDetection.source,
    ...(industryDetection.matchedKeywords?.length
      ? { industryMatchedKeywords: industryDetection.matchedKeywords }
      : {}),
    ...(isTodoAppSpec(spec) ? { codegenTodoMvp: true } : {}),
    storageUploaded: pkg.storageUploaded,
    storageMode: pkg.storageUploaded ? "remote" : "local-fallback",
    ...(pkg.storageError ? { storageError: pkg.storageError } : {}),
    previewPath,
    ...(sqlArtifactPath ? { sqlArtifactPath } : {}),
    ...(pkg.storageUploaded
      ? { storageBucket: getCodegenStorageBucket() }
      : {}),
    artifactVerified: verification.ok,
    specQualityScore: quality.score,
    specFingerprint,
    ...(quality.warnings.length
      ? { specQualityWarnings: quality.warnings.join(" · ") }
      : {}),
    ...(input.specWarning
      ? { specWarning: input.specWarning.slice(0, 500) }
      : {}),
    analyzeStatus: input.analyzeStatus,
    analyzeEnvironment: input.analyzeEnvironment,
    ...(input.analyzeReason
      ? { analyzeReason: input.analyzeReason.slice(0, 200) }
      : {}),
    ...(input.analyzeOutput
      ? { analyzeOutput: input.analyzeOutput.slice(0, 1500) }
      : {}),
    ...extraMeta,
    ...(input.featureForgeMeta ? { featureForge: input.featureForgeMeta } : {}),
  };

  return {
    artifactPath: pkg.relativePath,
    fileName,
    specSource: input.specSource,
    sqlArtifactPath,
    previewPath,
    storageUploaded: pkg.storageUploaded,
    metadata,
  };
}
