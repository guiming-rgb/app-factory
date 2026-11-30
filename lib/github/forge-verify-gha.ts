import fs from "fs/promises";
import path from "path";
import zlib from "zlib";
import { Octokit } from "@octokit/rest";

import { assertSafeStorageSegment } from "@/lib/feature-forge/cache";

/**
 * 私有仓库 GitHub Actions（ubuntu-latest · 1x 费率）Flutter Feature Forge 远程静态验证客户端。
 * 严守安全红线：
 * - 不复用 desktop-gha.ts 的 1024B 产物下限（精简验证报告 ZIP 仅 ~250B）；
 * - 按精确关联键 `${runId}-r${round}` 认领 workflow run，避免 round 0 / round 1 串台；
 * - 工厂解压回传 ZIP 前执行严格 Zip-Slip / 符号链接 / 条目数与解压体积上限检查；
 * - 绝不信任并回灌 GHA 回传的 Dart 源码，仅读取验证报告与只读静态 Web 产物。
 */

export type ForgeRemoteGhaConfig = {
  token: string;
  owner: string;
  repo: string;
  workflowFile: string;
  ref: string;
};

export type ForgeRemoteVerifyReport = {
  runId: string;
  round: number;
  analyzeStatus: "passed" | "failed";
  analyzeOutput: string;
  errorLines: string[];
  webBuildStatus: "passed" | "failed" | "skipped";
  webBuildError?: string;
};

export type ForgeGhaClient = {
  trigger: (input: {
    runId: string;
    round: number;
    candidateUrl: string;
    candidateSha256: string;
    pubspecSha256: string;
    pubspecLockSha256?: string;
    analysisOptionsSha256: string;
    buildWeb: boolean;
  }) => Promise<{ workflowRunId: number; htmlUrl: string }>;
  poll: (workflowRunId: number) => Promise<{
    status: "queued" | "in_progress" | "completed";
    conclusion: "success" | "failure" | "cancelled" | "skipped" | "timed_out" | null;
    htmlUrl: string;
  }>;
  cancel: (workflowRunId: number) => Promise<void>;
  downloadReport: (
    workflowRunId: number,
    runId: string,
    round: number
  ) => Promise<ForgeRemoteVerifyReport>;
  downloadWebBuildZip: (
    workflowRunId: number,
    runId: string,
    round: number
  ) => Promise<Buffer | null>;
};

export const FORGE_REPORT_ARTIFACT_MAX_BYTES = 2 * 1024 * 1024;
export const FORGE_WEB_ARTIFACT_MAX_BYTES = 30 * 1024 * 1024;
export const FORGE_ARTIFACT_DOWNLOAD_TIMEOUT_MS = 90_000;
const MIN_ZIP_BYTES = 22;

export function getForgeRemoteGhaConfig(): ForgeRemoteGhaConfig | null {
  const token =
    process.env.GITHUB_FORGE_GHA_TOKEN?.trim() ||
    process.env.GITHUB_DESKTOP_GHA_TOKEN?.trim() ||
    process.env.GITHUB_PAT?.trim();
  const repoFull =
    process.env.GITHUB_FORGE_GHA_REPO?.trim() ||
    process.env.GITHUB_DESKTOP_GHA_REPO?.trim() ||
    process.env.GITHUB_REPOSITORY?.trim() ||
    "guiming-rgb/app-factory";
  if (!token) return null;
  const [owner, repo] = repoFull.split("/");
  if (!owner || !repo) return null;
  return {
    token,
    owner,
    repo,
    workflowFile:
      process.env.GITHUB_FORGE_GHA_WORKFLOW?.trim() ||
      "flutter-forge-verify.yml",
    ref:
      process.env.GITHUB_FORGE_GHA_REF?.trim() ||
      process.env.GITHUB_DESKTOP_GHA_REF?.trim() ||
      "main",
  };
}

/** 保持默认关闭：必须显式设置 CODEGEN_FORGE_REMOTE_GHA_ENABLED=1 且具备 GHA 凭据 */
export function isForgeRemoteGhaEnabled(): boolean {
  if (process.env.CODEGEN_FORGE_REMOTE_GHA_ENABLED !== "1") return false;
  return getForgeRemoteGhaConfig() !== null;
}

export function getForgeRemoteRepairMaxRounds(): number {
  const raw = Number(process.env.FEATURE_FORGE_REMOTE_REPAIR_ROUNDS ?? "1");
  if (!Number.isFinite(raw)) return 1;
  return Math.max(0, Math.min(Math.floor(raw), 1));
}

export function buildForgeVerifyCorrelationKey(
  runId: string,
  round: number
): string {
  const safeRunId = assertSafeStorageSegment("runId", runId);
  const safeRound = Math.max(0, Math.floor(round));
  return `${safeRunId}-r${safeRound}`;
}

/** 仅按精确 `forge-verify ${runId}-r${round}` 全等匹配 run-name，杜绝子串/轮次与并发任务串台 */
export function findForgeVerifyRun<
  T extends { id?: number; display_title?: string; html_url?: string }
>(runs: T[], runId: string, round: number): T | undefined {
  const expectedTitle = `forge-verify ${buildForgeVerifyCorrelationKey(runId, round)}`;
  return runs.find((r) => (r.display_title ?? "").trim() === expectedTitle);
}

function createForgeOctokit(): { octokit: Octokit; cfg: ForgeRemoteGhaConfig } {
  const cfg = getForgeRemoteGhaConfig();
  if (!cfg) {
    throw new Error("未配置私有仓库远程编译凭据（GITHUB_FORGE_GHA_TOKEN / REPO）");
  }
  return { octokit: new Octokit({ auth: cfg.token }), cfg };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function triggerForgeVerifyWorkflow(input: {
  runId: string;
  round: number;
  candidateUrl: string;
  candidateSha256: string;
  pubspecSha256: string;
  pubspecLockSha256?: string;
  analysisOptionsSha256: string;
  buildWeb: boolean;
}): Promise<{ workflowRunId: number; htmlUrl: string }> {
  const { octokit, cfg } = createForgeOctokit();
  const safeRunId = assertSafeStorageSegment("runId", input.runId);
  const safeRound = Math.max(0, Math.floor(input.round));

  await octokit.rest.actions.createWorkflowDispatch({
    owner: cfg.owner,
    repo: cfg.repo,
    workflow_id: cfg.workflowFile,
    ref: cfg.ref,
    inputs: {
      run_id: safeRunId,
      round: String(safeRound),
      candidate_url: input.candidateUrl,
      candidate_sha256: input.candidateSha256,
      pubspec_sha256: input.pubspecSha256,
      pubspec_lock_sha256: input.pubspecLockSha256 ?? "",
      analysis_options_sha256: input.analysisOptionsSha256,
      build_web: input.buildWeb ? "true" : "false",
    },
  });

  // 严格按 `${runId}-r${round}` 认领本次运行（总耗时 ≤ 16s，远小于 300s 步限）
  let matched: { id?: number; html_url?: string } | undefined;
  for (let attempt = 0; attempt < 5 && !matched?.id; attempt++) {
    await sleep(attempt === 0 ? 3500 : 2500);
    const { data } = await octokit.rest.actions.listWorkflowRuns({
      owner: cfg.owner,
      repo: cfg.repo,
      workflow_id: cfg.workflowFile,
      per_page: 25,
    });
    matched = findForgeVerifyRun(data.workflow_runs ?? [], safeRunId, safeRound);
  }

  if (!matched?.id) {
    throw new Error(
      `已派发远程验证（${buildForgeVerifyCorrelationKey(safeRunId, safeRound)}），但未检索到对应 workflow run`
    );
  }

  return {
    workflowRunId: matched.id,
    htmlUrl: matched.html_url ?? "",
  };
}

export async function pollForgeVerifyWorkflow(workflowRunId: number): Promise<{
  status: "queued" | "in_progress" | "completed";
  conclusion: "success" | "failure" | "cancelled" | "skipped" | "timed_out" | null;
  htmlUrl: string;
}> {
  const { octokit, cfg } = createForgeOctokit();
  const { data } = await octokit.rest.actions.getWorkflowRun({
    owner: cfg.owner,
    repo: cfg.repo,
    run_id: workflowRunId,
  });
  const rawStatus = data.status ?? "queued";
  const status =
    rawStatus === "completed"
      ? "completed"
      : rawStatus === "in_progress"
        ? "in_progress"
        : "queued";
  return {
    status,
    conclusion: (data.conclusion ?? null) as
      | "success"
      | "failure"
      | "cancelled"
      | "skipped"
      | "timed_out"
      | null,
    htmlUrl: data.html_url ?? "",
  };
}

export async function cancelForgeVerifyWorkflow(
  workflowRunId: number
): Promise<void> {
  try {
    const { octokit, cfg } = createForgeOctokit();
    await octokit.rest.actions.cancelWorkflowRun({
      owner: cfg.owner,
      repo: cfg.repo,
      run_id: workflowRunId,
    });
  } catch (err) {
    console.warn(
      `[forge-verify-gha] cancelWorkflowRun(${workflowRunId}) skipped:`,
      err instanceof Error ? err.message : err
    );
  }
}

const MAX_ARTIFACT_REDIRECTS = 3;

/**
 * 校验 GitHub Actions artifact 下载/重定向目标 URL 是否属于受信任域名白名单：
 * - 强制 https 协议，禁止内嵌用户名/密码凭据；
 * - 仅放行 GitHub API、GitHub Actions / UserContent 及 Azure Blob SAS 产物域名；
 * - 测试环境注入自定义 fetchImpl 时才允许 *.github.local 桩域名。
 */
export function isTrustedGitHubArtifactUrl(
  rawUrl: string,
  allowTestLocalHost = false
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== "443" && !allowTestLocalHost) return false;

  const host = parsed.hostname.toLowerCase();
  if (
    host === "api.github.com" ||
    host === "github.com" ||
    host.endsWith(".github.com") ||
    host === "githubusercontent.com" ||
    host.endsWith(".githubusercontent.com") ||
    host.endsWith(".blob.core.windows.net")
  ) {
    return true;
  }
  if (
    allowTestLocalHost &&
    (host === "api.github.local" || host.endsWith(".github.local"))
  ) {
    return true;
  }
  return false;
}

function isGitHubApiAuthHost(host: string, allowTestLocalHost: boolean): boolean {
  const lower = host.toLowerCase();
  if (lower === "api.github.com") return true;
  if (allowTestLocalHost && lower === "api.github.local") return true;
  return false;
}

/**
 * 流式累加读取响应体并执行字节硬截断：
 * - 先校验 Content-Length 头；
 * - 通过 res.body.getReader() 逐块读取，一旦累计字节超出 maxBytes 立即 cancel 流并抛错，
 *   绝不先 await res.arrayBuffer() 把超大响应全量拉入内存触发 OOM。
 */
export async function streamResponseWithByteLimit(
  res: Response,
  maxBytes: number,
  label: string
): Promise<Buffer> {
  const contentLengthRaw = res.headers.get("content-length");
  if (contentLengthRaw !== null) {
    const declaredLen = Number(contentLengthRaw);
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error(
        `${label} Content-Length 超过体积上限（${declaredLen} > ${maxBytes} bytes）`
      );
    }
  }

  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(
            `${label} 超过体积上限（>${maxBytes} bytes）`
          );
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }

  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) {
    throw new Error(`${label} 超过体积上限（${buf.length} > ${maxBytes} bytes）`);
  }
  return buf;
}

/**
 * 安全流式下载 GitHub Actions Artifact ZIP：
 * - 强制 redirect: "manual" + 最多 3 跳 + 每跳白名单域名复检；
 * - 离开 api.github.com 重定向至 Azure Blob / UserContent 时显式剥离 Authorization 头防 Token 泄露；
 * - 流式硬截断 maxBytes，避免 OOM。
 */
export async function fetchGitHubArtifactZipStreamed(input: {
  url: string;
  token: string;
  label: string;
  maxBytes: number;
  minBytes?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  allowTestLocalHost?: boolean;
}): Promise<Buffer> {
  const allowLocal = input.allowTestLocalHost ?? Boolean(input.fetchImpl);
  const doFetch = input.fetchImpl ?? fetch;
  const minBytes = input.minBytes ?? MIN_ZIP_BYTES;
  const timeoutMs = input.timeoutMs ?? FORGE_ARTIFACT_DOWNLOAD_TIMEOUT_MS;

  let currentUrl = input.url;
  let res: Response | null = null;

  for (let hop = 0; hop <= MAX_ARTIFACT_REDIRECTS; hop++) {
    if (!isTrustedGitHubArtifactUrl(currentUrl, allowLocal)) {
      throw new Error(`${input.label} 拒绝不受信任的下载/重定向地址：${currentUrl}`);
    }
    const parsedUrl = new URL(currentUrl);
    const headers: Record<string, string> = {};
    if (isGitHubApiAuthHost(parsedUrl.hostname, allowLocal)) {
      headers.Authorization = `Bearer ${input.token}`;
      headers.Accept = "application/vnd.github+json";
      headers["X-GitHub-Api-Version"] = "2022-11-28";
    }

    const response = await doFetch(currentUrl, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (
      response.status === 301 ||
      response.status === 302 ||
      response.status === 303 ||
      response.status === 307 ||
      response.status === 308
    ) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location) {
        throw new Error(`${input.label} 重定向响应缺少 Location 头`);
      }
      if (hop === MAX_ARTIFACT_REDIRECTS) {
        throw new Error(`${input.label} 重定向次数超出上限（>${MAX_ARTIFACT_REDIRECTS}）`);
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    res = response;
    break;
  }

  if (!res) {
    throw new Error(`${input.label} 未获取到有效 HTTP 响应`);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`下载 ${input.label} HTTP ${res.status}`);
  }

  const buf = await streamResponseWithByteLimit(res, input.maxBytes, input.label);
  if (buf.length < minBytes) {
    throw new Error(`${input.label} 非法过小（${buf.length} bytes）`);
  }
  return buf;
}

/**
 * 专用远程验证产物下载器：
 * - 允许 ≥ 22B 的合法小 ZIP（精简 verify-report.json 压缩后仅 ~250B）；
 * - manual 重定向 + 跨域剥离 Authorization + 流式字节硬截断防 OOM；
 * - 超时上限 90s（留足 /api/inngest 300s 步余量）。
 */
export async function downloadForgeArtifactZip(input: {
  workflowRunId: number;
  artifactName: string;
  maxBytes: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  octokitOverride?: {
    listWorkflowRunArtifacts: (p: {
      owner: string;
      repo: string;
      run_id: number;
    }) => Promise<{ data: { artifacts?: Array<{ id: number; name: string }> } }>;
    getArtifact: (p: {
      owner: string;
      repo: string;
      artifact_id: number;
    }) => Promise<{ data: { archive_download_url?: string | null } }>;
  };
  cfgOverride?: { owner: string; repo: string; token: string };
}): Promise<Buffer | null> {
  const { octokit, cfg } =
    input.octokitOverride && input.cfgOverride
      ? {
          octokit: { rest: { actions: input.octokitOverride } },
          cfg: input.cfgOverride,
        }
      : createForgeOctokit();

  const { data } = await octokit.rest.actions.listWorkflowRunArtifacts({
    owner: cfg.owner,
    repo: cfg.repo,
    run_id: input.workflowRunId,
  });
  const art = (data.artifacts ?? []).find((a) => a.name === input.artifactName);
  if (!art?.id) return null;

  const { data: artMeta } = await octokit.rest.actions.getArtifact({
    owner: cfg.owner,
    repo: cfg.repo,
    artifact_id: art.id,
  });
  const url = artMeta.archive_download_url;
  if (!url) {
    throw new Error(`GHA artifact ${input.artifactName} 缺少 archive_download_url`);
  }

  return fetchGitHubArtifactZipStreamed({
    url,
    token: cfg.token,
    label: `GHA artifact(${input.artifactName})`,
    maxBytes: input.maxBytes,
    minBytes: MIN_ZIP_BYTES,
    timeoutMs: input.timeoutMs ?? FORGE_ARTIFACT_DOWNLOAD_TIMEOUT_MS,
    fetchImpl: input.fetchImpl,
    allowTestLocalHost: Boolean(input.fetchImpl),
  });
}

/**
 * 工厂侧安全 ZIP 解压器（防 Zip-Slip、反斜杠、符号链接、文件数爆炸、伪造 0 字节头压缩炸弹）：
 * - 显式拦截 method !== 0 && declaredSize === 0 && compressedSize > 2 的伪造头条目；
 * - 使用 Node zlib.inflateRawSync({ maxOutputLength }) 在底层 C++ 缓冲区强制硬截断，
 *   彻底封死 Probe B 伪造 header.size=0 绕过声明体积检查触发 OOM。
 */
export async function safeReadZipEntries(
  zipBuffer: Buffer,
  options: {
    maxEntries: number;
    maxTotalBytes: number;
    targetDir?: string;
  }
): Promise<Map<string, Buffer>> {
  const AdmZip = (await import("adm-zip")).default;
  const zip = new AdmZip(zipBuffer);
  const entries = zip.getEntries();

  if (entries.length > options.maxEntries) {
    throw new Error(
      `ZIP 条目数超出上限（${entries.length} > ${options.maxEntries}）`
    );
  }

  const out = new Map<string, Buffer>();
  let totalBytes = 0;
  const resolvedRoot = options.targetDir
    ? path.resolve(options.targetDir)
    : null;

  for (const entry of entries) {
    const rawName = entry.entryName;
    if (
      !rawName ||
      rawName.includes("\0") ||
      rawName.includes("\\") ||
      rawName.startsWith("/")
    ) {
      throw new Error(`ZIP 含非法路径：${rawName}`);
    }
    const normalized = path.posix.normalize(rawName);
    if (
      normalized === ".." ||
      normalized.startsWith("../") ||
      normalized.includes("/../")
    ) {
      throw new Error(`ZIP 含路径穿越条目：${rawName}`);
    }

    // 校验 Unix 外部属性高 16 位的文件类型：0o120000 为符号链接
    const unixMode = (entry.header.attr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new Error(`ZIP 禁止包含符号链接条目：${rawName}`);
    }

    if (entry.isDirectory) continue;

    // 1. 解压前校验条目头声明体积
    const declaredSize = entry.header.size;
    const compressedSize = entry.header.compressedSize;
    const method = entry.header.method;
    if (
      !Number.isFinite(declaredSize) ||
      declaredSize < 0 ||
      declaredSize > options.maxTotalBytes ||
      totalBytes + declaredSize > options.maxTotalBytes
    ) {
      throw new Error(
        `ZIP 条目声明解压体积超出上限（${rawName}: ${declaredSize} bytes，上限 ${options.maxTotalBytes} bytes）`
      );
    }

    // 2. 封死 Probe B：拦截伪造 0 字节声明头但带实质 DEFLATE 负载的炸弹条目
    if (method !== 0 && declaredSize === 0 && compressedSize > 2) {
      throw new Error(
        `ZIP 检测到伪造 0 字节头压缩炸弹（${rawName}: declared=0, compressed=${compressedSize} bytes）`
      );
    }

    // 3. 底层字节硬上限受控解压，严禁盲信 declaredSize 调用无上限 entry.getData()
    const remaining = options.maxTotalBytes - totalBytes;
    let data: Buffer;
    if (method === 0) {
      const raw = entry.getCompressedData();
      if (raw.length > remaining) {
        throw new Error(
          `ZIP 解压总大小超出上限（${totalBytes + raw.length} > ${options.maxTotalBytes} bytes）`
        );
      }
      data = Buffer.from(raw);
    } else if (method === 8) {
      const compressed = entry.getCompressedData();
      try {
        data = zlib.inflateRawSync(compressed, {
          maxOutputLength: Math.max(1, remaining),
        });
      } catch (inflateErr) {
        const errCode = (inflateErr as NodeJS.ErrnoException)?.code;
        if (errCode === "ERR_BUFFER_TOO_LARGE") {
          throw new Error(
            `ZIP 解压总大小超出上限（${rawName} 实际解压超剩余上限 ${remaining} bytes）`
          );
        }
        throw inflateErr;
      }
      if (data.length > remaining) {
        throw new Error(
          `ZIP 解压总大小超出上限（${totalBytes + data.length} > ${options.maxTotalBytes} bytes）`
        );
      }
    } else {
      throw new Error(`ZIP 不支持的压缩算法（${rawName}: method=${method}）`);
    }

    totalBytes += data.length;
    if (totalBytes > options.maxTotalBytes) {
      throw new Error(
        `ZIP 解压总大小超出上限（${totalBytes} > ${options.maxTotalBytes} bytes）`
      );
    }

    if (resolvedRoot) {
      const dest = path.resolve(resolvedRoot, normalized);
      if (
        dest !== resolvedRoot &&
        !dest.startsWith(resolvedRoot + path.sep)
      ) {
        throw new Error(`ZIP 解压目标越界：${rawName}`);
      }
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, data);
    }

    out.set(normalized, data);
  }

  return out;
}

export async function parseForgeVerifyReportZip(
  zipBuffer: Buffer,
  expectedRunId: string,
  expectedRound: number
): Promise<ForgeRemoteVerifyReport> {
  const entries = await safeReadZipEntries(zipBuffer, {
    maxEntries: 10,
    maxTotalBytes: FORGE_REPORT_ARTIFACT_MAX_BYTES,
  });
  const jsonBuf =
    entries.get("verify-report.json") ??
    Array.from(entries.entries()).find(([name]) =>
      name.endsWith("verify-report.json")
    )?.[1];
  if (!jsonBuf) {
    throw new Error("远程验证报告 ZIP 缺少 verify-report.json");
  }

  const parsed = JSON.parse(jsonBuf.toString("utf8")) as Partial<ForgeRemoteVerifyReport>;
  if (
    parsed.analyzeStatus !== "passed" &&
    parsed.analyzeStatus !== "failed"
  ) {
    throw new Error("远程验证报告缺少合法 analyzeStatus");
  }
  if (typeof parsed.runId !== "string" || parsed.runId !== expectedRunId) {
    throw new Error(
      `远程验证报告 runId 不匹配（期望 ${expectedRunId}，实际 ${String(parsed.runId ?? "missing")}）`
    );
  }
  if (
    typeof parsed.round !== "number" ||
    !Number.isInteger(parsed.round) ||
    parsed.round !== expectedRound
  ) {
    throw new Error(
      `远程验证报告 round 不匹配（期望 ${expectedRound}，实际 ${String(parsed.round ?? "missing")}）`
    );
  }

  return {
    runId: parsed.runId,
    round: parsed.round,
    analyzeStatus: parsed.analyzeStatus,
    analyzeOutput:
      typeof parsed.analyzeOutput === "string"
        ? parsed.analyzeOutput.slice(-6000)
        : "",
    errorLines: Array.isArray(parsed.errorLines)
      ? parsed.errorLines.filter((x): x is string => typeof x === "string").slice(0, 50)
      : [],
    webBuildStatus:
      parsed.webBuildStatus === "passed" ||
      parsed.webBuildStatus === "failed" ||
      parsed.webBuildStatus === "skipped"
        ? parsed.webBuildStatus
        : "skipped",
    ...(typeof parsed.webBuildError === "string" && parsed.webBuildError.trim().length > 0
      ? { webBuildError: parsed.webBuildError.slice(-2000) }
      : {}),
  };
}

/** 从 dart analyze --format=machine 输出中精确提取报错的自定义功能 featureId */
export function extractFailingFeatureIdsFromMachineAnalyze(
  lines: string[]
): string[] {
  const ids = new Set<string>();
  const re = /lib\/features\/custom\/([a-z][a-z0-9_]{1,39})\//;
  for (const line of lines) {
    if (!line.startsWith("ERROR|") && !/\berror\b/i.test(line)) continue;
    const match = line.match(re);
    if (match?.[1]) {
      ids.add(match[1]);
    }
  }
  return Array.from(ids);
}

export function createDefaultForgeGhaClient(): ForgeGhaClient {
  return {
    trigger: triggerForgeVerifyWorkflow,
    poll: pollForgeVerifyWorkflow,
    cancel: cancelForgeVerifyWorkflow,
    downloadReport: async (workflowRunId, runId, round) => {
      const key = buildForgeVerifyCorrelationKey(runId, round);
      const zipBuf = await downloadForgeArtifactZip({
        workflowRunId,
        artifactName: `verify-report-${key}`,
        maxBytes: FORGE_REPORT_ARTIFACT_MAX_BYTES,
      });
      if (!zipBuf) {
        throw new Error(`未找到远程验证报告 artifact: verify-report-${key}`);
      }
      return parseForgeVerifyReportZip(zipBuf, runId, round);
    },
    downloadWebBuildZip: async (workflowRunId, runId, round) => {
      const key = buildForgeVerifyCorrelationKey(runId, round);
      return downloadForgeArtifactZip({
        workflowRunId,
        artifactName: `web-build-${key}`,
        maxBytes: FORGE_WEB_ARTIFACT_MAX_BYTES,
      });
    },
  };
}
