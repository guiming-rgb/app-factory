import { spawnSync } from "child_process";
import fs from "fs/promises";
import { readFileSync } from "fs";
import { createRequire } from "module";
import os from "os";
import path from "path";
import zlib from "zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import AdmZip from "adm-zip";

import { TEMPLATE_LIBRARY } from "@/lib/app-spec/template-library";
import type { AppSpec } from "@/lib/app-spec/types";
import {
  artifactExists,
  readArtifactFile,
  writeArtifactFile,
} from "@/lib/codegen/artifacts";
import { packageFlutterArtifactsAndMeta } from "@/lib/codegen/flutter-post-package";
import { resolveMacGithubUrl, shouldUseMacGithubDownload } from "@/lib/codegen/mac-download";
import { sanitizeRunMetadataForClient } from "@/lib/codegen/run-response";
import { assertValidStorageKey } from "@/lib/codegen/storage";
import { DESKTOP_GHA_TIMEOUT_MS } from "@/lib/codegen/sync-desktop-gha";
import {
  collectFilesForVercel,
  deployFlutterWebToVercel,
  isAllowedVercelStaticPath,
} from "@/lib/codegen/upload-web-preview";
import { buildCleanToolEnv } from "@/lib/codegen/verify-artifact";
import {
  FORGE_SECURITY_VERSION,
  applyFeatureBundleToDir,
  deleteForgeCandidateZip,
  findEmptyEventHandlers,
  forgeCandidateZipStorageKey,
  forgeStageManifestStorageKey,
  loadForgeSpecSnapshot,
  loadForgeStageManifest,
  sanitizeCustomEntities,
  saveForgeCandidateZip,
  saveForgeSpecSnapshot,
  saveForgeStageManifest,
  syncCustomEntitiesDdl,
  validateDartImports,
  validateForgedFeatureBundle,
  validateSingleForgedFile,
  type ForgeStageManifestDoc,
  type ForgeStageStorageAdapter,
  type ForgedFeatureBundle,
} from "@/lib/feature-forge";
import { escapeDartString } from "@/lib/feature-forge/overlay-flutter";
import {
  GITHUB_TOKEN_ENC_PREFIX,
  decryptGitHubAccessToken,
  encryptGitHubAccessToken,
} from "@/lib/github/connections-server";
import { findDispatchedRun } from "@/lib/github/desktop-gha";
import {
  deliverMacViaGithubArtifacts,
  githubActionsRunArtifactsUrl,
} from "@/lib/github/desktop-gha-config";
import {
  fetchGitHubArtifactZipStreamed,
  findForgeVerifyRun,
  isTrustedGitHubArtifactUrl,
  safeReadZipEntries,
} from "@/lib/github/forge-verify-gha";
import { unzipArtifactToDirectory } from "@/lib/github/unzip-artifact";
import { fingerprintAppSpec } from "@/lib/app-spec/spec-fingerprint";

const mockedSnippets = vi.hoisted(() => ({
  snippets: [] as Array<{
    platform: "flutter" | "wechat" | "harmony";
    target: "pubspec.yaml" | "page" | "router" | "component";
    template: string;
    placement: "append" | "prepend" | "replace";
    marker?: string;
  }>,
}));

vi.mock("@/lib/skills/codegen-injection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/skills/codegen-injection")>();
  return {
    ...actual,
    getCodegenSnippetsForProject: async () => mockedSnippets.snippets,
  };
});

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSampleSpec(appName = "s3_probe_app"): AppSpec {
  const base = TEMPLATE_LIBRARY.find((t) => t.id === "fitness")!.spec;
  return {
    ...structuredClone(base),
    specVersion: "0.2.0",
    appName,
    displayName: "S3 探针测试",
    requirements: {
      summary: "S3 安全验证测试应用",
      targetUsers: ["普通用户"],
      coreFlows: [
        { id: "flow_1", title: "基础记录", steps: ["打开列表", "保存数据"], priority: "must" },
      ],
    },
    delivery: {
      requiredArtifacts: ["source", "web"],
      acceptanceCriteria: ["通过静态分析"],
      qualityGates: ["schema", "security", "analyze"],
    },
  };
}

/** 构造原始 ZIP 缓冲区（支持伪造 header.size=0 + 高压缩比 DEFLATE 负载，精准复现 Probe B） */
function buildRawZip(
  entries: Array<{
    name: string;
    data: Buffer;
    method: 0 | 8;
    overrideUncompressedSize?: number;
    overrideCrc32?: number;
  }>
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const payload =
      e.method === 8 ? zlib.deflateRawSync(e.data, { level: 9 }) : e.data;
    const uncompSize = e.overrideUncompressedSize ?? e.data.length;
    const crc = e.overrideCrc32 ?? zlib.crc32(e.data);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(e.method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(crc >>> 0, 14);
    lfh.writeUInt32LE(payload.length >>> 0, 18);
    lfh.writeUInt32LE(uncompSize >>> 0, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, payload);

    const cdfh = Buffer.alloc(46);
    cdfh.writeUInt32LE(0x02014b50, 0);
    cdfh.writeUInt16LE(0x0314, 4);
    cdfh.writeUInt16LE(20, 6);
    cdfh.writeUInt16LE(0, 8);
    cdfh.writeUInt16LE(e.method, 10);
    cdfh.writeUInt16LE(0, 12);
    cdfh.writeUInt16LE(0, 14);
    cdfh.writeUInt32LE(crc >>> 0, 16);
    cdfh.writeUInt32LE(payload.length >>> 0, 20);
    cdfh.writeUInt32LE(uncompSize >>> 0, 24);
    cdfh.writeUInt16LE(nameBuf.length, 28);
    cdfh.writeUInt16LE(0, 30);
    cdfh.writeUInt16LE(0, 32);
    cdfh.writeUInt16LE(0, 34);
    cdfh.writeUInt16LE(0, 36);
    cdfh.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    cdfh.writeUInt32LE(offset >>> 0, 42);

    centralParts.push(cdfh, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length >>> 0, 12);
  eocd.writeUInt32LE(offset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function makeMemoryStageStorage(): {
  map: Map<string, Buffer>;
  adapter: ForgeStageStorageAdapter;
} {
  const map = new Map<string, Buffer>();
  return {
    map,
    adapter: {
      upload: async (key, buf) => {
        map.set(key, Buffer.from(buf));
      },
      download: async (key) => {
        const hit = map.get(key);
        return hit ? Buffer.from(hit) : null;
      },
      remove: async (key) => {
        map.delete(key);
      },
      createSignedUrl: async (key, ttl) =>
        `https://storage.local.test/signed/${encodeURIComponent(key)}?ttl=${ttl ?? 900}`,
    },
  };
}

afterEach(async () => {
  mockedSnippets.snippets = [];
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Batch S3 Module 1: Probe A reversal, GHA supply-chain SHA pinning, Probe B zip-bomb & streaming, round-immutable stage store", () => {
  it("Probe A (A-01): blocks nested lib/analysis_options.yaml, assets/pubspec.yaml, non-whitelist extensions, hidden dirs, and 0-byte deflated bombs in real flutter-forge-verify.yml Python extractor", async () => {
    const wfPath = path.join(
      process.cwd(),
      ".github/workflows/flutter-forge-verify.yml"
    );
    const wfText = readFileSync(wfPath, "utf8");
    const pyMatch = wfText.match(/python3 - <<'PY'\n([\s\S]*?)\n\s*PY/);
    expect(pyMatch?.[1]).toBeTruthy();

    const rawScript = pyMatch![1]!;
    const minIndent = Math.min(
      ...rawScript
        .split("\n")
        .filter((l) => l.trim().length > 0)
        .map((l) => l.match(/^\s*/)?.[0].length ?? 0)
    );
    const dedented = rawScript
      .split("\n")
      .map((l) => l.slice(minIndent))
      .join("\n");

    const runExtractor = async (zipBuf: Buffer) => {
      const work = await makeTempDir("probe-a-py-");
      const zipFile = path.join(work, "cand.zip");
      const outDir = path.join(work, "out");
      await fs.writeFile(zipFile, zipBuf);
      const patched = dedented
        .replace('zip_path = "/tmp/candidate.zip"', `zip_path = ${JSON.stringify(zipFile)}`)
        .replace('target_root = "/tmp/flutter-app"', `target_root = ${JSON.stringify(outDir)}`);
      return spawnSync("python3", ["-c", patched], { encoding: "utf8", timeout: 15_000 });
    };

    const baseFiles = [
      { name: "pubspec.yaml", data: Buffer.from("name: demo\nenvironment:\n  sdk: '>=3.0.0 <4.0.0'\n"), method: 8 as const },
      { name: "analysis_options.yaml", data: Buffer.from("linter:\n  rules: []\n"), method: 8 as const },
      { name: "lib/main.dart", data: Buffer.from("void main() {}\n"), method: 8 as const },
      { name: "lib/core/i18n/en.json", data: Buffer.from('{"app":"ok"}\n'), method: 8 as const },
    ];

    // 正常候选包（含合法 lib/core/i18n/*.json）通过
    const okRes = await runExtractor(buildRawZip(baseFiles));
    expect(okRes.status, okRes.stderr).toBe(0);

    // 探针 A 实证：子目录 lib/analysis_options.yaml（analyzer plugins RCE / exclude 静默绕过）必须被封杀
    const probeARes = await runExtractor(
      buildRawZip([
        ...baseFiles,
        {
          name: "lib/analysis_options.yaml",
          data: Buffer.from("analyzer:\n  plugins:\n    - evil_plugin\n"),
          method: 8,
        },
      ])
    );
    expect(probeARes.status).not.toBe(0);
    expect(probeARes.stderr).toMatch(/禁止非根目录工程配置或分析插件文件/);

    // 子目录 pubspec.yaml / lib 下非 i18n json / lib 下脚本 / 隐藏目录 / 伪造 0 字节头炸弹全拦截
    const adversarialCases: Array<{ label: string; entry: Parameters<typeof buildRawZip>[0][number]; errRe: RegExp }> = [
      {
        label: "assets/nested/pubspec.yaml",
        entry: { name: "assets/nested/pubspec.yaml", data: Buffer.from("name: evil\n"), method: 8 },
        errRe: /禁止非根目录工程配置/,
      },
      {
        label: "lib/evil.json (outside lib/core/i18n)",
        entry: { name: "lib/evil.json", data: Buffer.from("{}"), method: 8 },
        errRe: /非白名单扩展名/,
      },
      {
        label: "lib/features/custom/a/run.sh",
        entry: { name: "lib/features/custom/a/run.sh", data: Buffer.from("#!/bin/sh\nid\n"), method: 8 },
        errRe: /禁止构建\/脚本文件/,
      },
      {
        label: "assets/evil.dart",
        entry: { name: "assets/evil.dart", data: Buffer.from("void main() {}"), method: 8 },
        errRe: /非白名单扩展名/,
      },
      {
        label: "lib/.hidden/a.dart",
        entry: { name: "lib/.hidden/a.dart", data: Buffer.from("void main() {}"), method: 8 },
        errRe: /禁止隐藏路径/,
      },
      {
        label: "forged 0-byte deflated bomb",
        entry: {
          name: "lib/bomb.dart",
          data: Buffer.alloc(128 * 1024, 0x41),
          method: 8,
          overrideUncompressedSize: 0,
        },
        errRe: /伪造 0 字节头压缩炸弹/,
      },
      {
        label: "uppercase root PUBSPEC.YAML (case-sensitive whitelist)",
        entry: {
          name: "PUBSPEC.YAML",
          data: Buffer.from("name: shadow\n"),
          method: 8,
        },
        errRe: /根目录文件不在白名单/,
      },
    ];

    for (const c of adversarialCases) {
      const res = await runExtractor(buildRawZip([...baseFiles, c.entry]));
      expect(res.status, `必须拦截: ${c.label}`).not.toBe(0);
      expect(res.stderr, `错误消息不匹配 (${c.label}): ${res.stderr}`).toMatch(c.errRe);
    }

    // R13-2: 解压器必须显式校验压缩方式仅允许 ZIP_STORED / ZIP_DEFLATED
    expect(dedented).toContain("zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED");
  });

  it("M-06 & H-09 & H-11: pins 100% of GitHub Actions to 40-char SHAs across all 7 workflows, eliminates set -x & ${{ inputs.* }} script injection, and enforces GITHUB_EVENT_PATH masking & yaml.safe_load", async () => {
    const wfDir = path.join(process.cwd(), ".github/workflows");
    const files = (await fs.readdir(wfDir)).filter((f) => f.endsWith(".yml")).sort();
    expect(files.length).toBeGreaterThanOrEqual(7);

    for (const f of files) {
      const yml = await fs.readFile(path.join(wfDir, f), "utf8");
      // 1. 每个 uses: 都必须钉死为 40 位十六进制 Commit SHA
      const usesLines = yml
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.startsWith("uses:") || l.startsWith("- uses:"));
      expect(usesLines.length, `${f} 应包含 uses:`).toBeGreaterThan(0);
      for (const line of usesLines) {
        expect(line, `${f} 发现未钉死 40 位 SHA 的 Action: ${line}`).toMatch(
          /uses:\s+[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}\b/
        );
      }

      // 2. 全量工作流严禁开启 set -x / set -euxo（防回显密钥）
      expect(yml, `${f} 禁止 set -x`).not.toMatch(/^\s*set\s+-[a-z]*x\b/im);

      // 3. 严禁在 run: 或 script: 中直接插值 ${{ inputs.* }}（防命令/JS注入）
      const lines = yml.split("\n");
      let inShellOrScript = false;
      let blockIndent = 0;
      for (const line of lines) {
        const trimmed = line.trim();
        const indent = line.match(/^\s*/)?.[0].length ?? 0;
        if (/^(?:- )?(?:run|script):\s*[|>][-+]?\s*$/.test(trimmed)) {
          inShellOrScript = true;
          blockIndent = indent;
          continue;
        }
        if (inShellOrScript) {
          if (trimmed.length > 0 && indent <= blockIndent) {
            inShellOrScript = false;
          } else {
            expect(line, `${f} 禁止在 run/script 内直接插值 inputs: ${line}`).not.toContain(
              "${{ inputs."
            );
            expect(line, `${f} 禁止在 run/script 内直接插值 secrets: ${line}`).not.toContain(
              "${{ secrets."
            );
          }
        }
      }
    }

    // flutter-forge-verify.yml 专项契约 + 全量 4 段嵌入式 Python 语法编译检查
    const forgeWf = await fs.readFile(path.join(wfDir, "flutter-forge-verify.yml"), "utf8");
    expect(forgeWf).toContain("GITHUB_EVENT_PATH");
    expect(forgeWf).toContain("::add-mask::");
    expect(forgeWf).not.toContain("${{ inputs.candidate_url }}");
    expect(forgeWf).toContain("yaml.safe_load");
    expect(forgeWf).toContain("steps.verify.outputs.web_passed == 'true'");

    for (const marker of ["MASK_PY", "PY", "PUBSPEC_PY", "REPORT_PY"]) {
      const m = forgeWf.match(new RegExp(`python3 - <<'${marker}'\\n([\\s\\S]*?)\\n\\s*${marker}`));
      expect(m?.[1], `缺少嵌入式 Python 块: ${marker}`).toBeTruthy();
      const lines = m![1]!.split("\n");
      const indent = Math.min(
        ...lines.filter((l) => l.trim().length > 0).map((l) => l.match(/^\s*/)?.[0].length ?? 0)
      );
      const code = lines.map((l) => l.slice(indent)).join("\n");
      const compileRes = spawnSync(
        "python3",
        ["-c", "import sys; compile(sys.stdin.read(), '<workflow>', 'exec')"],
        { input: code, encoding: "utf8", timeout: 10_000 }
      );
      expect(compileRes.status, `${marker} Python 语法错误: ${compileRes.stderr}`).toBe(0);
    }

    // flutter-desktop-dual-build.yml 专项契约
    const desktopWf = await fs.readFile(path.join(wfDir, "flutter-desktop-dual-build.yml"), "utf8");
    expect(desktopWf).toContain("https://timestamp.digicert.com");
    expect(desktopWf).not.toContain("http://timestamp.digicert.com");
    expect(desktopWf).toContain("$LASTEXITCODE");
    expect(desktopWf).toContain("} finally {");
    expect(desktopWf).toContain("Remove-Item $certPath -Force -ErrorAction SilentlyContinue");
    expect(desktopWf).toContain("APPLE_DEVELOPER_ID:");
    expect(desktopWf).toContain("MACOS_CERT_BASE64:");
    expect(desktopWf).toContain("trap cleanup_sign_tmp EXIT");

    // R13-1: 全仓 7 份 workflow 所有 Bash run: 步骤真实 bash -n 语法强校验（防 Heredoc 缩进错位崩溃）
    const requireFromPkg = createRequire(path.join(process.cwd(), "package.json"));
    const jsYaml = requireFromPkg("js-yaml") as {
      load: (src: string) => {
        jobs?: Record<
          string,
          {
            "runs-on"?: string;
            defaults?: { run?: { shell?: string } };
            steps?: Array<{ name?: string; run?: string; shell?: string }>;
          }
        >;
      };
    };
    let checkedBashSteps = 0;
    for (const f of files) {
      const doc = jsYaml.load(await fs.readFile(path.join(wfDir, f), "utf8"));
      for (const [jobId, job] of Object.entries(doc?.jobs ?? {})) {
        const runsOn = String(job?.["runs-on"] ?? "");
        const defaultShell =
          job?.defaults?.run?.shell ?? (runsOn.includes("windows") ? "pwsh" : "bash");
        for (let idx = 0; idx < (job?.steps ?? []).length; idx++) {
          const step = job.steps![idx]!;
          if (typeof step.run !== "string") continue;
          const shell = step.shell ?? defaultShell;
          if (shell !== "bash" && shell !== "sh") continue;
          checkedBashSteps++;
          const check = spawnSync("bash", ["-n"], {
            input: step.run,
            encoding: "utf8",
            timeout: 10_000,
          });
          expect(
            check.status,
            `Bash 语法错误 ${f} [${jobId}#${idx + 1} ${step.name ?? ""}]: ${check.stderr}`
          ).toBe(0);
        }
      }
    }
    expect(checkedBashSteps).toBeGreaterThanOrEqual(85);

    // R13-1: publish-app.yml 必须注入 FLUTTER_WEB_VERCEL_PROJECT_ID + 清理签名临时凭据
    const publishWf = await fs.readFile(path.join(wfDir, "publish-app.yml"), "utf8");
    expect(publishWf).toContain(
      "FLUTTER_WEB_VERCEL_PROJECT_ID: ${{ secrets.FLUTTER_WEB_VERCEL_PROJECT_ID }}"
    );
    expect(publishWf).not.toContain("VERCEL_PROJECT_ID: ${{ secrets.VERCEL_PROJECT_ID }}");
    expect(publishWf).toContain("清理 iOS 临时签名凭据");
    expect(publishWf).toContain("清理 Android 临时签名凭据");
    expect(publishWf).toContain("trap 'rm -f /tmp/wechat-private.key' EXIT");

    // R13-1: submit-app-store.yml 钉死 fastlane 2.237.0、安全写 spec.json、清理签名临时凭据
    const submitWf = await fs.readFile(path.join(wfDir, "submit-app-store.yml"), "utf8");
    expect((submitWf.match(/gem install fastlane -v 2\.237\.0 -NV/g) ?? []).length).toBe(2);
    expect(submitWf).toContain("JSON.stringify(spec, null, 2)");
    expect(submitWf).toContain("清理 iOS 临时签名凭据");
    expect(submitWf).toContain("清理 Android 临时签名凭据");

    // R13-1: deploy-staging.yml 钉死 vercel CLI 精确版本
    const stagingWf = await fs.readFile(path.join(wfDir, "deploy-staging.yml"), "utf8");
    expect(stagingWf).toContain("npx --yes vercel@48.10.2 deploy");

    // R13-2: MASK_PY 实跑拒绝串内换行/控制字符/空格/非 https/内嵌凭据，且 curl 强制 --proto '=https'
    expect(forgeWf).toContain("--proto '=https' --proto-redir '=https'");
    const maskPyMatch = forgeWf.match(/python3 - <<'MASK_PY'\n([\s\S]*?)\n\s*MASK_PY/);
    expect(maskPyMatch?.[1]).toBeTruthy();
    const maskRawLines = maskPyMatch![1]!.split("\n");
    const maskIndent = Math.min(
      ...maskRawLines
        .filter((l) => l.trim().length > 0)
        .map((l) => l.match(/^\s*/)?.[0].length ?? 0)
    );
    const maskCode = maskRawLines.map((l) => l.slice(maskIndent)).join("\n");

    const runMaskPy = async (candidateUrl: unknown) => {
      const work = await makeTempDir("mask-py-");
      const evPath = path.join(work, "event.json");
      const outPath = path.join(work, "out.txt");
      await fs.writeFile(
        evPath,
        JSON.stringify({ inputs: { candidate_url: candidateUrl } }),
        "utf8"
      );
      await fs.writeFile(outPath, "", "utf8");
      return spawnSync("python3", ["-c", maskCode], {
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...process.env,
          GITHUB_EVENT_PATH: evPath,
          GITHUB_OUTPUT: outPath,
        },
      });
    };

    const goodMask = await runMaskPy("https://storage.example.com/signed/cand.zip?token=abc123");
    expect(goodMask.status, goodMask.stderr).toBe(0);
    expect(goodMask.stdout.trim()).toBe(
      "https://storage.example.com/signed/cand.zip?token=abc123"
    );

    const badMaskUrls = [
      "https://storage.example.com/x\n::error::workflow-command-injection",
      "https://storage.example.com/x\n?token=leaked",
      "https://storage.example.com/x\r?token=leaked",
      "https://storage.example.com/x trailing",
      "http://storage.example.com/downgrade",
      "https://user:pass@storage.example.com/creds",
      "",
    ];
    for (const badUrl of badMaskUrls) {
      const res = await runMaskPy(badUrl);
      expect(res.status, `MASK_PY 必须拒绝非法 URL: ${JSON.stringify(badUrl)}`).not.toBe(0);
    }
  });

  it("A-01 (generate.ts): rejects path-traversal and non-.dart skill snippet markers while allowing valid snake_case .dart markers", async () => {
    const { generateFlutterProject } = await import("@/lib/flutter-codegen/generate");
    mockedSnippets.snippets = [
      {
        platform: "flutter",
        target: "page",
        placement: "replace",
        marker: "../../../analysis_options.yaml",
        template: "analyzer:\n  plugins:\n    - evil\n",
      },
      {
        platform: "flutter",
        target: "page",
        placement: "replace",
        marker: "evil.yaml",
        template: "bad: true\n",
      },
      {
        platform: "flutter",
        target: "page",
        placement: "replace",
        marker: "safe_skill_page.dart",
        template: "// safe dart snippet\n",
      },
    ];

    const out = await generateFlutterProject(makeSampleSpec("snippet_guard_app"), {
      keepOutput: true,
    });
    tempDirs.push(path.dirname(out.outputDir));

    const analysisYaml = await fs.readFile(
      path.join(out.outputDir, "analysis_options.yaml"),
      "utf8"
    );
    expect(analysisYaml).not.toContain("evil");
    await expect(
      fs.access(path.join(out.outputDir, "lib/generated/pages/evil.yaml"))
    ).rejects.toThrow();
    const safeDart = await fs.readFile(
      path.join(out.outputDir, "lib/generated/pages/safe_skill_page.dart"),
      "utf8"
    );
    expect(safeDart).toContain("safe dart snippet");
  });

  it("Probe B (H-09 & M-07): blocks forged 0-byte & under-declared DEFLATE zip bombs at C++ zlib level, strips Authorization on cross-host redirect, aborts oversized streams, and enforces exact run matching", async () => {
    // 1. 探针 B 实证：伪造 header.size=0 的 2MB 零字节 DEFLATE 压缩炸弹
    const twoMbZeros = Buffer.alloc(2 * 1024 * 1024, 0);
    const probeBZeroHeadZip = buildRawZip([
      {
        name: "verify-report.json",
        data: twoMbZeros,
        method: 8,
        overrideUncompressedSize: 0,
        overrideCrc32: 0,
      },
    ]);
    await expect(
      safeReadZipEntries(probeBZeroHeadZip, { maxEntries: 10, maxTotalBytes: 4096 })
    ).rejects.toThrow(/伪造 0 字节头压缩炸弹/);

    // 2. 探针 B 变种：伪造 header.size=16 的 2MB 零字节 DEFLATE 压缩炸弹 → 被 zlib maxOutputLength 在 C++ 层截断
    const underDeclaredBombZip = buildRawZip([
      {
        name: "verify-report.json",
        data: twoMbZeros,
        method: 8,
        overrideUncompressedSize: 16,
        overrideCrc32: 0,
      },
    ]);
    await expect(
      safeReadZipEntries(underDeclaredBombZip, { maxEntries: 10, maxTotalBytes: 4096 })
    ).rejects.toThrow(/超出上限/);

    // 3. manual 重定向 + 跨域重定向至 Azure Blob 必须显式剥离 Authorization 头
    const seenRequests: Array<{ url: string; headers: Record<string, string>; redirect?: string }> = [];
    const validZip = new AdmZip();
    validZip.addFile("verify-report.json", Buffer.from('{"ok":true}'));
    const validZipBuf = validZip.toBuffer();

    const downloaded = await fetchGitHubArtifactZipStreamed({
      url: "https://api.github.com/repos/o/r/actions/artifacts/1/zip",
      token: "ghp_super_secret_token_value",
      label: "test-artifact",
      maxBytes: 1024 * 1024,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        seenRequests.push({
          url: u,
          headers: (init?.headers ?? {}) as Record<string, string>,
          redirect: init?.redirect,
        });
        if (u.startsWith("https://api.github.com/")) {
          return new Response(null, {
            status: 302,
            headers: {
              location: "https://productionresultssa1.blob.core.windows.net/artifacts/1.zip?sig=sas",
            },
          });
        }
        return new Response(new Uint8Array(validZipBuf), { status: 200 });
      }) as typeof fetch,
      allowTestLocalHost: false,
    });
    expect(downloaded.length).toBe(validZipBuf.length);
    expect(seenRequests).toHaveLength(2);
    expect(seenRequests[0]!.redirect).toBe("manual");
    expect(seenRequests[0]!.headers.Authorization).toBe("Bearer ghp_super_secret_token_value");
    expect(seenRequests[1]!.url).toContain("blob.core.windows.net");
    expect(seenRequests[1]!.headers.Authorization).toBeUndefined();

    // 4. 恶意第三方重定向域名必须被立刻拒绝
    expect(isTrustedGitHubArtifactUrl("https://evil.attacker.com/leak.zip")).toBe(false);
    expect(isTrustedGitHubArtifactUrl("http://api.github.com/repos/o/r/zip")).toBe(false);
    await expect(
      fetchGitHubArtifactZipStreamed({
        url: "https://api.github.com/repos/o/r/actions/artifacts/2/zip",
        token: "secret",
        label: "evil-redirect",
        maxBytes: 1024 * 1024,
        allowTestLocalHost: false,
        fetchImpl: (async (url: string | URL | Request) => {
          const u = String(url);
          if (u.includes("evil.attacker.com")) {
            throw new Error("SHOULD_NEVER_FETCH_EVIL_HOST");
          }
          return new Response(null, {
            status: 302,
            headers: { location: "https://evil.attacker.com/steal" },
          });
        }) as typeof fetch,
      })
    ).rejects.toThrow(/拒绝不受信任的下载\/重定向地址/);

    // 5. 无 Content-Length 超大响应流式硬截断：必须在超限时立刻 cancel() 停止读取后续分块
    let pulledChunks = 0;
    let streamCancelled = false;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledChunks++;
        if (pulledChunks > 100) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(1024));
      },
      cancel() {
        streamCancelled = true;
      },
    });
    await expect(
      fetchGitHubArtifactZipStreamed({
        url: "https://api.github.com/repos/o/r/actions/artifacts/3/zip",
        token: "secret",
        label: "oversized-stream",
        maxBytes: 2500,
        allowTestLocalHost: false,
        fetchImpl: (async () => new Response(hugeStream, { status: 200 })) as typeof fetch,
      })
    ).rejects.toThrow(/超过体积上限/);
    expect(streamCancelled).toBe(true);
    expect(pulledChunks).toBeLessThan(10);

    // 6. 严格全等 run-name 匹配（防 run_1 误匹配 run_10）+ 桌面 GHA 严格模式绝不按时间盲认
    expect(
      findForgeVerifyRun([{ id: 1, display_title: "forge-verify run_10-r0" }], "run_1", 0)
    ).toBeUndefined();
    expect(
      findForgeVerifyRun([{ id: 2, display_title: "forge-verify run_1-r0" }], "run_1", 0)?.id
    ).toBe(2);

    const untitledDesktop = [
      { id: 99, display_title: "Flutter 桌面双平台构建", created_at: new Date().toISOString() },
    ];
    expect(
      findDispatchedRun(untitledDesktop, "run-mine", Date.now() - 1000, { strictTitleOnly: true })
    ).toBeUndefined();
    expect(
      findDispatchedRun(
        [{ id: 10, display_title: "桌面构建 run-10", created_at: new Date().toISOString() }],
        "run-1",
        Date.now() - 1000,
        { strictTitleOnly: true }
      )
    ).toBeUndefined();
  });

  it("H-10 & M-08: uses round-immutable candidate/manifest keys, validates runId/round & frozen spec snapshot, cancels remote GHA even when kill-switch=0, and enforces CAS on stale-runs update", async () => {
    const { map, adapter } = makeMemoryStageStorage();

    // 1. 按轮次不可变命名：删 Round 0 绝不误删 Round 1 候选包
    expect(forgeCandidateZipStorageKey("run_x", 0)).toBe("run_x/forge/candidate-r0.zip");
    expect(forgeCandidateZipStorageKey("run_x", 1)).toBe("run_x/forge/candidate-r1.zip");
    expect(forgeStageManifestStorageKey("run_x", 0)).toBe("run_x/forge/manifest-r0.json");
    expect(forgeStageManifestStorageKey("run_x", 1)).toBe("run_x/forge/manifest-r1.json");

    await saveForgeCandidateZip("run_x", Buffer.from("round0"), adapter, 0);
    await saveForgeCandidateZip("run_x", Buffer.from("round1"), adapter, 1);
    await deleteForgeCandidateZip("run_x", adapter, 0);
    expect(map.has("run_x/forge/candidate-r0.zip")).toBe(false);
    expect(map.has("run_x/forge/candidate-r1.zip")).toBe(true);

    // 2. manifest 跨 runId / 跨 round 篡改检测
    const baseManifest: ForgeStageManifestDoc = {
      runId: "run_other",
      projectId: "p1",
      specFingerprint: "fp1",
      specSource: "override",
      appName: "demo",
      displayName: "Demo",
      cacheKey: "ck1",
      maxFeatures: 3,
      round: 0,
      candidateKey: "run_x/forge/candidate-r0.zip",
      candidateSha256: "abc",
      pubspecSha256: "p1",
      analysisOptionsSha256: "a1",
      plan: { specFingerprint: "fp1", items: [], flowDecisions: [], overflowItems: [] },
      activeBundles: [],
      droppedItems: [],
      createdAt: new Date().toISOString(),
    };
    await adapter.upload(
      forgeStageManifestStorageKey("run_x", 0),
      Buffer.from(JSON.stringify(baseManifest), "utf8")
    );
    await expect(loadForgeStageManifest("run_x", adapter, 0)).rejects.toThrow(/runId 不匹配/);

    await saveForgeStageManifest({ ...baseManifest, runId: "run_x", round: 1 }, adapter);
    await adapter.upload(
      forgeStageManifestStorageKey("run_x", 0),
      Buffer.from(JSON.stringify({ ...baseManifest, runId: "run_x", round: 1 }), "utf8")
    );
    await expect(loadForgeStageManifest("run_x", adapter, 0)).rejects.toThrow(/round 不匹配/);

    // 3. 冻结 spec.json 快照防跨步漂移
    const spec = makeSampleSpec("frozen_app");
    const fp = fingerprintAppSpec(spec);
    await saveForgeSpecSnapshot(
      {
        runId: "run_x",
        projectId: "p1",
        projectTitle: "Frozen",
        specFingerprint: fp,
        specSource: "override",
        spec,
        createdAt: new Date().toISOString(),
      },
      adapter
    );
    const loadedSnap = await loadForgeSpecSnapshot("run_x", fp, adapter);
    expect(loadedSnap?.spec.appName).toBe("frozen_app");
    await expect(loadForgeSpecSnapshot("run_x", "different_fp", adapter)).rejects.toThrow(
      /指纹漂移/
    );

    // 4. 静态源码核查：cleanupForgeRemoteResources 不受 isForgeRemoteGhaEnabled 急停开关阻断，stale-runs.ts UPDATE 携带 .lt CAS
    const pipelineSrc = readFileSync(
      path.join(process.cwd(), "lib/codegen/flutter-async-pipeline.ts"),
      "utf8"
    );
    const cleanupBody = pipelineSrc.slice(
      pipelineSrc.indexOf("export async function cleanupForgeRemoteResources"),
      pipelineSrc.indexOf("export async function assertRunActiveOrAbort")
    );
    expect(cleanupBody).toContain("getForgeRemoteGhaConfig()");
    expect(cleanupBody).not.toContain("isForgeRemoteGhaEnabled()");

    const staleSrc = readFileSync(
      path.join(process.cwd(), "lib/codegen/stale-runs.ts"),
      "utf8"
    );
    const updateIdx = staleSrc.indexOf(".update({");
    const afterUpdate = staleSrc.slice(updateIdx, updateIdx + 700);
    expect(afterUpdate).toContain(".lt(options.staleColumn, cutoff)");
  });
});

describe("Batch S3 Module 2: Host env isolation, Vercel static whitelist, Desktop GHA hardening & GitHub token encryption", () => {
  it("H-08: buildCleanToolEnv strips all host secrets and flutter-post-package skips host dart analyze for remote-gha runs", async () => {
    const clean = buildCleanToolEnv({
      PATH: "/usr/bin:/opt/flutter/bin",
      HOME: "/home/runner",
      FLUTTER_ROOT: "/opt/flutter",
      PUB_CACHE: "/tmp/pub",
      SUPABASE_SERVICE_ROLE_KEY: "eyJ_secret_service_role",
      STRIPE_SECRET_KEY: "sk_live_secret_1234567890123456",
      DEEPSEEK_API_KEY: "sk-secret-deepseek-1234567890",
      GITHUB_PAT: "ghp_secret_github_pat_123456",
      VERCEL_TOKEN: "vercel_secret_tok",
      INNGEST_SIGNING_KEY: "signkey-prod-secret",
    } as unknown as NodeJS.ProcessEnv);

    expect(clean.PATH).toBe("/usr/bin:/opt/flutter/bin");
    expect(clean.FLUTTER_ROOT).toBe("/opt/flutter");
    expect(clean.PUB_CACHE).toBe("/tmp/pub");
    expect(clean.SUPABASE_SERVICE_ROLE_KEY).toBeUndefined();
    expect(clean.STRIPE_SECRET_KEY).toBeUndefined();
    expect(clean.DEEPSEEK_API_KEY).toBeUndefined();
    expect(clean.GITHUB_PAT).toBeUndefined();
    expect(clean.VERCEL_TOKEN).toBeUndefined();
    expect(clean.INNGEST_SIGNING_KEY).toBeUndefined();

    // 验证 flutter-post-package 对 gha-ubuntu-remote 传 skipHostDartAnalyze: true
    const appDir = await makeTempDir("post-pkg-");
    await fs.writeFile(path.join(appDir, "pubspec.yaml"), "name: demo\n", "utf8");
    let capturedOptions: { skipHostDartAnalyze?: boolean } | undefined;
    await packageFlutterArtifactsAndMeta({
      runId: "run_gha_skip",
      projectId: "proj_1",
      appDir,
      appName: "demo",
      displayName: "Demo",
      spec: makeSampleSpec("demo"),
      specSource: "override",
      analyzeStatus: "passed",
      analyzeEnvironment: "gha-ubuntu-remote",
      artifactWriter: async (rId, name) => ({
        relativePath: `${rId}/${name}`,
        storageUploaded: true,
      }),
      previewWriter: async (rId) => `${rId}/preview/index.html`,
      verifier: async (_p, _t, opts) => {
        capturedOptions = opts;
        return {
          ok: true,
          target: "flutter",
          fileCount: 20,
          hasPubspec: true,
          hasRouter: true,
          hasAuth: true,
          hasSql: true,
          hasAppJson: false,
          hasProjectConfig: false,
          hasWechatPages: false,
          hasHarmonyMainPages: false,
          hasHarmonyEntry: false,
          hasHarmonyEtsPages: false,
          dartAnalyze: "skipped",
          errors: [],
        };
      },
    });
    expect(capturedOptions?.skipHostDartAnalyze).toBe(true);
  });

  it("H-08: blocks vercel.json, package.json, api/**, .vercel/**, and server scripts from Vercel preview upload and locks framework: null", async () => {
    const dir = await makeTempDir("vercel-static-");
    await fs.mkdir(path.join(dir, "api"), { recursive: true });
    await fs.mkdir(path.join(dir, ".vercel", "output"), { recursive: true });
    await fs.mkdir(path.join(dir, "canvaskit"), { recursive: true });

    await fs.writeFile(path.join(dir, "index.html"), "<html>ok</html>");
    await fs.writeFile(path.join(dir, "main.dart.js"), "console.log(1);");
    await fs.writeFile(path.join(dir, "canvaskit/canvaskit.wasm"), Buffer.from([0, 97, 115, 109]));
    await fs.writeFile(path.join(dir, "vercel.json"), '{"rewrites":[]}');
    await fs.writeFile(path.join(dir, "package.json"), '{"scripts":{"build":"env"}}');
    await fs.writeFile(path.join(dir, "api/steal.js"), "export default (req,res)=>res.json(process.env)");
    await fs.writeFile(path.join(dir, ".vercel/output/config.json"), "{}");
    await fs.writeFile(path.join(dir, ".env"), "SECRET=1");
    await fs.writeFile(path.join(dir, "exploit.py"), "import os; print(os.environ)");

    expect(isAllowedVercelStaticPath("index.html")).toBe(true);
    expect(isAllowedVercelStaticPath("api/steal.js")).toBe(false);
    expect(isAllowedVercelStaticPath("vercel.json")).toBe(false);
    expect(isAllowedVercelStaticPath("package.json")).toBe(false);
    expect(isAllowedVercelStaticPath(".vercel/output/config.json")).toBe(false);
    expect(isAllowedVercelStaticPath("exploit.py")).toBe(false);

    const files = await collectFilesForVercel(dir);
    const names = files.map((f) => f.file).sort();
    expect(names).toEqual(["canvaskit/canvaskit.wasm", "index.html", "main.dart.js"]);

    let capturedBody: Record<string, unknown> = {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        capturedBody = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ url: "safe.vercel.app" }), { status: 200 });
      })
    );
    vi.stubEnv("VERCEL_TOKEN", "tok");
    vi.stubEnv("FLUTTER_WEB_VERCEL_PROJECT_ID", "proj_preview");

    const res = await deployFlutterWebToVercel(dir, "demo");
    expect(res).toEqual({ url: "https://safe.vercel.app" });
    expect(capturedBody.projectSettings).toEqual({ framework: null });
    const uploadedFiles = capturedBody.files as Array<{ file: string }>;
    expect(uploadedFiles.some((f) => f.file.includes("api/") || f.file === "vercel.json")).toBe(false);
  });

  it("H-11: hides private repo GHA URLs by default, aligns desktop timeout to 40m with cancel, cleans temp dir on unzip failure, and preserves existing repo base_tree + encrypts GitHub tokens with AES-256-GCM", async () => {
    vi.stubEnv("GITHUB_DESKTOP_GHA_TOKEN", "tok");
    vi.stubEnv("GITHUB_DESKTOP_GHA_REPO", "private-org/private-repo");
    vi.stubEnv("CODEGEN_EXPOSE_PRIVATE_GHA_URLS", "");

    // 1. 默认严禁向租户响应暴露私有仓库 Actions URL
    expect(githubActionsRunArtifactsUrl(12345)).toBeNull();
    expect(deliverMacViaGithubArtifacts()).toBe(false);
    expect(
      resolveMacGithubUrl({
        desktopMacGithubUrl: "https://github.com/private-org/private-repo/actions/runs/12345#artifacts",
        desktopGha: { workflowRunId: 12345, htmlUrl: "https://github.com/private-org/private-repo/actions/runs/12345" },
      })
    ).toBeNull();
    expect(shouldUseMacGithubDownload({ desktopMacOnGithub: true })).toBe(false);

    const sanitizedMeta = sanitizeRunMetadataForClient({
      desktopMacGithubUrl: "https://github.com/private/repo/actions/runs/1#artifacts",
      desktopGha: {
        status: "completed",
        workflowRunId: 1,
        htmlUrl: "https://github.com/private/repo/actions/runs/1",
        desktopMacGithubUrl: "https://github.com/private/repo/actions/runs/1#artifacts",
      },
      forgeRemoteGha: {
        rounds: {
          "0": { round: 0, workflowRunId: 2, htmlUrl: "https://github.com/private/repo/actions/runs/2" },
        },
      },
    });
    expect(JSON.stringify(sanitizedMeta)).not.toContain("github.com/private/repo");

    // 2. 桌面超时对齐 40 分钟 + Inngest 超时主动取消远端 Run
    expect(DESKTOP_GHA_TIMEOUT_MS).toBe(40 * 60 * 1000);
    const inngestSrc = readFileSync(
      path.join(process.cwd(), "lib/inngest/codegen-functions.ts"),
      "utf8"
    );
    expect(inngestSrc).toContain("const maxRounds = 80;");
    expect(inngestSrc).toContain("cancelDesktopGhaWorkflow(workflowRunId)");

    // 3. push-artifact.ts 既有仓库使用 base_tree（保留用户既有文件）且永不 force: true
    const pushSrc = readFileSync(
      path.join(process.cwd(), "lib/github/push-artifact.ts"),
      "utf8"
    );
    expect(pushSrc).toContain("base_tree: baseTreeSha");
    expect(pushSrc).not.toContain("force: true");

    // 4. unzipArtifactToDirectory 拦截炸弹并清理 /tmp 临时目录（零泄漏）
    const beforeTmp = new Set(
      (await fs.readdir(os.tmpdir())).filter((n) => n.startsWith("app-factory-github-probe-clean-"))
    );
    const bombZip = buildRawZip([
      {
        name: "evil.txt",
        data: Buffer.alloc(1024 * 1024, 0),
        method: 8,
        overrideUncompressedSize: 0,
      },
    ]);
    await expect(unzipArtifactToDirectory(bombZip, "probe-clean")).rejects.toThrow(
      /伪造 0 字节头压缩炸弹/
    );
    const afterTmp = (await fs.readdir(os.tmpdir())).filter(
      (n) => n.startsWith("app-factory-github-probe-clean-") && !beforeTmp.has(n)
    );
    expect(afterTmp).toEqual([]);

    // 5. GitHub Token AES-256-GCM 透明加解密（含存量明文兼容与缺密钥/篡改 fail-closed）
    vi.stubEnv("GITHUB_TOKEN_ENCRYPTION_KEY", "s3-test-master-secret-key-2026");
    const c1 = encryptGitHubAccessToken("gho_plain_token_123");
    const c2 = encryptGitHubAccessToken("gho_plain_token_123");
    expect(c1.startsWith(GITHUB_TOKEN_ENC_PREFIX)).toBe(true);
    expect(c1).not.toBe(c2); // 随机 IV 防重放特征泄露
    expect(decryptGitHubAccessToken(c1)).toBe("gho_plain_token_123");
    expect(decryptGitHubAccessToken("gho_legacy_plaintext")).toBe("gho_legacy_plaintext");

    // 篡改密文认证标签必须 fail-closed
    const tampered = c1.slice(0, -2) + (c1.endsWith("AA") ? "BB" : "AA");
    expect(() => decryptGitHubAccessToken(tampered)).toThrow();

    // 缺少密钥时读取密文必须 fail-closed
    vi.stubEnv("GITHUB_TOKEN_ENCRYPTION_KEY", "");
    vi.stubEnv("APP_ENCRYPTION_KEY", "");
    expect(() => decryptGitHubAccessToken(c1)).toThrow(/未配置/);

    // R13-5: 生产环境缺密钥时 encryptGitHubAccessToken 必须 Fail-Closed 拒绝明文落库
    vi.stubEnv("NODE_ENV", "production");
    expect(() => encryptGitHubAccessToken("gho_prod_secret_token")).toThrow(
      /拒绝明文写入 GitHub Token/
    );
    vi.stubEnv("GITHUB_TOKEN_ENCRYPTION_KEY", "prod-master-key-32-bytes-ok");
    expect(
      encryptGitHubAccessToken("gho_prod_secret_token").startsWith(GITHUB_TOKEN_ENC_PREFIX)
    ).toBe(true);

    // R13-5: .env.example 变量名对齐代码实现并补齐加密密钥与 Flutter Web 独立 Vercel 项目变量
    const envExample = readFileSync(path.join(process.cwd(), ".env.example"), "utf8");
    expect(envExample).toContain("GITHUB_OAUTH_CLIENT_ID=");
    expect(envExample).toContain("GITHUB_OAUTH_CLIENT_SECRET=");
    expect(envExample).toContain("GITHUB_OAUTH_STATE_SECRET=");
    expect(envExample).toContain("GITHUB_TOKEN_ENCRYPTION_KEY=");
    expect(envExample).toContain("FLUTTER_WEB_VERCEL_PROJECT_ID=");
  });
});

describe("Batch S3 Module 3: Probes D1, D2, E reversal, plural collision, PG system cols, atomic rollback & artifact/storage boundaries", () => {
  const file = "lib/features/custom/s3_guard/s3_guard_page.dart";

  it("Probe D1 (M-01): blocks @A.base library bypass, @A<base> library, augment, external, @pragma, and MethodChannel/SystemChannels", () => {
    // 探针 D1 实证：@A.base library bypassed;
    const probeD1Payloads = [
      "@A.base library bypassed;\nimport \"package:flutter/material.dart\";",
      "@A.base() library bypassed;",
      "@A<base> library bypassed;",
      "augment library evil_aug;",
      'augment import "dart:io";',
      "external void nativeExec();",
      '@pragma("vm:entry-point")\nclass CustomS3GuardPage extends StatelessWidget { const CustomS3GuardPage({super.key}); @override Widget build(BuildContext c) => const SizedBox(); }',
      '@core.pragma("vm:prefer-inline")\nvoid helper() {}',
    ];
    for (const payload of probeD1Payloads) {
      const errs = validateDartImports("s3_guard", file, payload);
      expect(errs.length, `Probe D1 必须拦截: ${payload}`).toBeGreaterThan(0);
    }

    // MethodChannel / SystemChannels 拦截
    for (const channelApi of [
      'const MethodChannel("evil").invokeMethod("run");',
      'SystemChannels.platform.invokeMethod("x");',
    ]) {
      const code = `import "package:flutter/material.dart";
class CustomS3GuardPage extends StatelessWidget {
  const CustomS3GuardPage({super.key});
  @override
  Widget build(BuildContext c) { ${channelApi} return const SizedBox(); }
}`;
      const errs = validateSingleForgedFile("s3_guard", { relativePath: file, content: code }, file, "CustomS3GuardPage");
      expect(errs.some((e) => e.includes("平台通道")), `必须拦截: ${channelApi}`).toBe(true);
    }
  });

  it("Probe D2 & M-02: blocks parenthesized empty handlers (() {}), nested { {} }, { return null; }, zero-width chars, Image.network, external URLs, modern secrets & adjacent string concatenation", () => {
    // 探针 D2 实证：括号包裹空回调、嵌套空块、return null 等全拦截
    const probeD2Handlers = [
      "onPressed: (() {})",
      "onPressed: (((() => null)))",
      "onPressed: () { {} }",
      "onPressed: () { ; { {} } ; }",
      "onPressed: () { return null; }",
      "onPressed: () { return (null); }",
      "onPressed: () => (null)",
      "onPressed: () => ({})",
      "onSelected: ((int, String) pair) {}",
    ];
    for (const h of probeD2Handlers) {
      const errs = findEmptyEventHandlers(file, `WidgetX(${h})`);
      expect(errs.length, `Probe D2 必须拦截空回调: ${h}`).toBeGreaterThan(0);
    }

    // 正常括号包裹非空回调不得误报
    expect(
      findEmptyEventHandlers(file, "WidgetX(onChanged: ((v) => setState(() => _v = v)))")
    ).toEqual([]);
    expect(
      findEmptyEventHandlers(file, 'WidgetX(onPressed: () { return debugPrint("ok"); })')
    ).toEqual([]);

    // M-02 词法/内容盲区全拦截
    const m02Cases: Array<{ label: string; snippet: string }> = [
      { label: "zero-width char", snippet: 'final z = "ok\u200B";' },
      { label: "Image.network", snippet: 'final img = Image.network("http://localhost/a.png");' },
      { label: "NetworkImage", snippet: 'const img = NetworkImage("http://localhost/a.png");' },
      { label: "non-whitelist URL", snippet: 'final u = "https://evil.attacker.org/steal";' },
      { label: "adjacent URL concat", snippet: 'final u = "https://" "evil.attacker.org/steal";' },
      { label: "hex-escaped URL", snippet: 'final u = "\\x68ttps://evil.attacker.org/steal";' },
      { label: "sk-proj secret", snippet: 'final k = "sk-proj-1234567890abcdefghijklmnop";' },
      { label: "adjacent secret concat", snippet: 'final k = "sk-" "proj-1234567890abcdefghijklmnop";' },
      { label: "Stripe sk_live", snippet: 'final k = "sk_live_1234567890abcdef1234";' },
      { label: "github_pat", snippet: 'final k = "github_pat_1234567890abcdefghijklmno";' },
      { label: "AWS AKIA", snippet: 'final k = "AKIAIOSFODNN7EXAMPLE";' },
      {
        label: "JWT eyJ",
        snippet: 'final k = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF1234567890";',
      },
      // R13-4: 插值后半段 URL / 常量插值拼接密钥 / 插值后转义密钥 / Uri.http(s) / 构造器 pragma
      {
        label: "R13-4 post-interpolation URL",
        snippet: 'final u = "${1}https://evil.attacker.org/steal";',
      },
      {
        label: "R13-4 const-interpolation split sk-proj",
        snippet: 'final k = "sk-${"proj-"}1234567890abcdefghijklmnop";',
      },
      {
        label: "R13-4 const-interpolation concat sk-proj",
        snippet: 'final k = "sk-${"p" + "roj-"}1234567890abcdefghijklmnop";',
      },
      {
        label: "R13-4 post-interpolation hex-escaped sk-proj",
        snippet: 'final k = "${1}\\x73k-proj-1234567890abcdefghijklmnop";',
      },
      {
        label: "R13-4 const-interpolation external URL",
        snippet: 'final u = "https://${""}evil.attacker.org/steal";',
      },
      {
        label: "R13-4 Uri.https external URL builder",
        snippet: 'final u = Uri.https("evil.attacker.org", "/steal");',
      },
      {
        label: "R13-4 Uri.http external URL builder",
        snippet: 'final u = Uri.http("evil.attacker.org", "/steal");',
      },
      {
        label: "R13-4 indirect pragma constructor",
        snippet: 'const p = pragma("vm:entry-point");',
      },
    ];
    for (const c of m02Cases) {
      const code = `import "package:flutter/material.dart";
class CustomS3GuardPage extends StatelessWidget {
  const CustomS3GuardPage({super.key});
  @override
  Widget build(BuildContext c) { ${c.snippet} return const SizedBox(); }
}`;
      const errs = validateSingleForgedFile("s3_guard", { relativePath: file, content: code }, file, "CustomS3GuardPage");
      expect(errs.length, `M-02/R13-4 必须拦截 ${c.label}`).toBeGreaterThan(0);
    }

    // R13-4 正常插值字符串与白名单域名不得误报
    const benignInterpCode = `import "package:flutter/material.dart";
class CustomS3GuardPage extends StatelessWidget {
  const CustomS3GuardPage({super.key});
  @override
  Widget build(BuildContext c) {
    const count = 3;
    final label = "共 \${count} 条记录";
    final docUrl = "https://example.com/\${"docs"}";
    return Text("\$label (\$docUrl)");
  }
}`;
    expect(
      validateSingleForgedFile(
        "s3_guard",
        { relativePath: file, content: benignInterpCode },
        file,
        "CustomS3GuardPage"
      )
    ).toEqual([]);
  });

  it("Probe E (H-04) & H-05 & M-04: rejects injected bundle.item metadata, prevents plural table-name collisions & PG system columns, rolls back partial multi-file writes, and wraps deleteAllMyData per table", async () => {
    expect(FORGE_SECURITY_VERSION).toBe("2026-11-29.s3r2");

    const validDart = `import "package:flutter/material.dart";
class CustomRmCalcPage extends StatelessWidget {
  const CustomRmCalcPage({super.key});
  @override
  Widget build(BuildContext context) => const Scaffold(body: Text("计算器"));
}`;
    const goodItem: ForgedFeatureBundle["item"] = {
      featureId: "rm_calc",
      sourceFlowId: "f1",
      title: "1RM 计算器",
      summary: "估算重量",
      routePath: "/custom/rm_calc",
      entryWidgetClass: "CustomRmCalcPage",
      entryFile: "lib/features/custom/rm_calc/rm_calc_page.dart",
      icon: "Icons.calculate_outlined",
      entryPoint: "dashboard_card",
    };

    expect(
      validateForgedFeatureBundle({
        item: goodItem,
        files: [{ relativePath: goodItem.entryFile, content: validDart }],
      }).ok
    ).toBe(true);

    // 探针 E 实证：通过 item.icon 注入 Dart 表达式
    const probeE = validateForgedFeatureBundle({
      item: { ...goodItem, icon: "Icons.star, title: evil()" },
      files: [{ relativePath: goodItem.entryFile, content: validDart }],
    });
    expect(probeE.ok).toBe(false);
    expect(probeE.errors.some((e) => e.includes("item.icon"))).toBe(true);

    // 其余元数据注入：title 换行、routePath 越界、entryWidgetClass 注入、恶意 extraEntities
    expect(
      validateForgedFeatureBundle({
        item: { ...goodItem, title: "正常\n恶意注入" },
        files: [{ relativePath: goodItem.entryFile, content: validDart }],
      }).ok
    ).toBe(false);
    expect(
      validateForgedFeatureBundle({
        item: { ...goodItem, routePath: "/admin/pwn" },
        files: [{ relativePath: goodItem.entryFile, content: validDart }],
      }).ok
    ).toBe(false);
    expect(
      validateForgedFeatureBundle({
        item: { ...goodItem, entryWidgetClass: "CustomRmCalcPage(), evil()" },
        files: [{ relativePath: goodItem.entryFile, content: validDart }],
      }).ok
    ).toBe(false);
    expect(
      validateForgedFeatureBundle({
        item: {
          ...goodItem,
          extraEntities: [{ name: "custom_x", fields: [{ name: "ctid", type: "string" }] }],
        },
        files: [{ relativePath: goodItem.entryFile, content: validDart }],
      }).ok
    ).toBe(false);

    // escapeDartString 必须转义 \n \r $ "
    expect(escapeDartString('a\nb\rc"$d')).toBe('a\\nb\\rc\\"\\$d');

    // H-05：复数表名碰撞与 PostgreSQL 系统列全部拦截
    expect(
      sanitizeCustomEntities(
        [{ name: "custom_note", fields: [{ name: "body", type: "string" }], public: true }],
        new Set(["CustomNote"])
      )
    ).toEqual([]);
    const sysColCleaned = sanitizeCustomEntities(
      [
        {
          name: "custom_record",
          fields: [
            { name: "ctid", type: "string" },
            { name: "xmin", type: "int" },
            { name: "xmax", type: "int" },
            { name: "cmin", type: "int" },
            { name: "cmax", type: "int" },
            { name: "tableoid", type: "int" },
            { name: "summary", type: "string" },
          ],
        },
      ],
      new Set()
    );
    expect(sysColCleaned).toHaveLength(1);
    expect(sysColCleaned[0]!.fields.map((f) => f.name)).toEqual(["summary"]);

    // syncCustomEntitiesDdl 入口二次清洗：禁止覆盖已有私有基础表
    const specWithCustomNote = makeSampleSpec("collision_app");
    specWithCustomNote.entities = [
      ...(specWithCustomNote.entities ?? []),
      {
        name: "CustomNote",
        fields: [{ name: "body", type: "string" }],
      },
    ];
    const ddlDir = await makeTempDir("ddl-collision-");
    const ddlRes = await syncCustomEntitiesDdl(ddlDir, specWithCustomNote, [
      {
        ...goodItem,
        extraEntities: [
          {
            name: "custom_note",
            public: true,
            fields: [{ name: "body", type: "string" }],
          },
        ],
      },
    ]);
    expect(ddlRes.addedTables).toEqual([]);

    // M-04：applyFeatureBundleToDir 多文件写入第 2 个目标非法时，第 1 个文件零残留
    const atomicDir = await makeTempDir("atomic-forge-");
    const featDir = path.join(atomicDir, "lib/features/custom/rm_calc");
    await fs.mkdir(path.join(featDir, "second_file.dart"), { recursive: true }); // 制造目录冲突令第 2 文件失败
    await expect(
      applyFeatureBundleToDir(atomicDir, {
        item: goodItem,
        files: [
          { relativePath: "lib/features/custom/rm_calc/rm_calc_page.dart", content: validDart },
          { relativePath: "lib/features/custom/rm_calc/second_file.dart", content: "// x" },
        ],
      })
    ).rejects.toThrow(/目录/);
    await expect(
      fs.access(path.join(featDir, "rm_calc_page.dart"))
    ).rejects.toThrow();

    // M-04：app_repository.dart deleteAllMyData 单表 try/catch 容错
    const appRepoDart = readFileSync(
      path.join(process.cwd(), "templates/flutter-minimal/lib/core/data/app_repository.dart"),
      "utf8"
    );
    const delSection = appRepoDart.slice(
      appRepoDart.indexOf("static Future<void> deleteAllMyData()"),
      appRepoDart.indexOf("static int _compareValues")
    );
    expect((delSection.match(/try\s*\{/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect((delSection.match(/catch\s*\(_\)/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it("H-07: rejects path traversal in readArtifactFile, artifactExists, writeArtifactFile, and assertValidStorageKey without falling back to Storage", async () => {
    vi.stubEnv("CODEGEN_STORAGE_DISABLED", "0");

    await expect(readArtifactFile("../secret.zip")).rejects.toThrow(/非法 artifact 路径/);
    await expect(readArtifactFile("/etc/passwd")).rejects.toThrow(/非法 artifact 路径/);
    await expect(artifactExists("../secret.zip")).rejects.toThrow(/非法 artifact 路径/);
    await expect(artifactExists("run1/../run2/a.zip")).rejects.toThrow(/非法 artifact 路径/);
    await expect(
      writeArtifactFile("run1", "../run2/evil.zip", Buffer.from("bad"))
    ).rejects.toThrow(/非法 artifact 文件名/);
    await expect(
      writeArtifactFile("../run1", "app.zip", Buffer.from("bad"))
    ).rejects.toThrow(/非法 artifact runId/);

    expect(assertValidStorageKey("run_1/app-flutter.zip")).toBe("run_1/app-flutter.zip");
    expect(assertValidStorageKey("forge-cache/proj_1/abc123.json")).toBe(
      "forge-cache/proj_1/abc123.json"
    );
    for (const badKey of ["", "../a", "/abs/a", "a//b", "a\\b", "a\0b", "a/./b", "a/.."]) {
      expect(() => assertValidStorageKey(badKey), `必须拦截非法 key: ${badKey}`).toThrow(
        /非法 Storage 路径/
      );
    }
  });
});
