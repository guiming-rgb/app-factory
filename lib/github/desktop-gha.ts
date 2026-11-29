import { Octokit } from "@octokit/rest";

import type { AppSpec } from "@/lib/app-spec/types";
import {
  getDesktopGhaConfig,
  githubActionsRunArtifactsUrl
} from "@/lib/github/desktop-gha-config";
import { fetchGitHubArtifactZipStreamed } from "@/lib/github/forge-verify-gha";

export { githubActionsRunArtifactsUrl };

export const DESKTOP_ARTIFACT_MAX_BYTES = 150 * 1024 * 1024;

export async function ghaMacArtifactExists(
  workflowRunId: number,
  codegenRunId: string
): Promise<boolean> {
  const { octokit, cfg } = createOctokit();
  const { data } = await octokit.rest.actions.listWorkflowRunArtifacts({
    owner: cfg.owner,
    repo: cfg.repo,
    run_id: workflowRunId
  });
  return (data.artifacts ?? []).some((a) => a.name === `macos-${codegenRunId}`);
}

export type DesktopGhaTriggerResult = {
  workflowRunId: number;
  htmlUrl: string;
};

export type DesktopGhaPollResult = {
  status: "queued" | "in_progress" | "completed";
  conclusion: "success" | "failure" | "cancelled" | "skipped" | null;
  htmlUrl: string;
};

function createOctokit() {
  const cfg = getDesktopGhaConfig();
  if (!cfg) {
    throw new Error(
      "未配置 GITHUB_DESKTOP_GHA_TOKEN（或 GITHUB_PAT）与 GITHUB_DESKTOP_GHA_REPO"
    );
  }
  return { octokit: new Octokit({ auth: cfg.token }), cfg };
}

/** workflow_dispatch 输入里 spec 的长度上限（GitHub 输入总长约 65535，留出其他字段的余量） */
export const MAX_DISPATCH_SPEC_CHARS = 60_000;

/**
 * 在最近的运行里找本次触发的那一个：
 * - 严格按全等运行标题 `桌面构建 ${runId}` 匹配（消除 run-1 误匹配 run-10 的子串碰撞）；
 * - 生产触发路径强制传 `{ strictTitleOnly: true }`，绝不退回按触发时间盲认任意最新 Run。
 */
export function findDispatchedRun<T extends { id?: number; display_title?: string; name?: string | null; created_at?: string }>(
  runs: T[],
  runId: string,
  triggeredAt: number,
  options?: { strictTitleOnly?: boolean }
): T | undefined {
  const expectedTitle = `桌面构建 ${runId}`;
  const byTitle = runs.find((r) => (r.display_title ?? "").trim() === expectedTitle);
  if (byTitle) return byTitle;
  if (options?.strictTitleOnly) return undefined;
  const titled = runs.some((r) => /桌面构建 \S+/.test(r.display_title ?? ""));
  if (titled) return undefined;
  return runs.find((r) => new Date(r.created_at ?? 0).getTime() >= triggeredAt - 5000);
}

/** 触发 workflow_dispatch，并解析本次 workflow run id */
export async function triggerDesktopGhaWorkflow(input: {
  spec: AppSpec;
  runId: string;
  appName: string;
}): Promise<DesktopGhaTriggerResult> {
  const { octokit, cfg } = createOctokit();
  const spec_b64 = Buffer.from(JSON.stringify(input.spec), "utf8").toString(
    "base64"
  );
  // GitHub 对 workflow_dispatch 的输入总长有上限（约 65535 字符），超了会报 422；先给出明白的原因
  if (spec_b64.length > MAX_DISPATCH_SPEC_CHARS) {
    throw new Error(`App Spec 太大（${spec_b64.length} 字符），超过 GitHub Actions 输入上限，无法云端构建桌面包`);
  }
  const triggeredAt = Date.now();

  await octokit.rest.actions.createWorkflowDispatch({
    owner: cfg.owner,
    repo: cfg.repo,
    workflow_id: cfg.workflowFile,
    ref: cfg.ref,
    inputs: {
      spec_b64,
      run_id: input.runId,
      app_name: input.appName
    }
  });

  // 严格按 `桌面构建 ${runId}` 全等认领本次运行，禁止按时间盲认避免跨租户串台
  let run: { id?: number; html_url?: string } | undefined;
  for (let attempt = 0; attempt < 4 && !run?.id; attempt += 1) {
    await sleep(attempt === 0 ? 4000 : 3000);
    const { data } = await octokit.rest.actions.listWorkflowRuns({
      owner: cfg.owner,
      repo: cfg.repo,
      workflow_id: cfg.workflowFile,
      per_page: 20
    });
    run = findDispatchedRun(data.workflow_runs ?? [], input.runId, triggeredAt, {
      strictTitleOnly: true
    });
  }

  if (!run?.id) {
    throw new Error("已触发 GHA，但未找到对应 workflow run（请稍后刷新）");
  }

  return {
    workflowRunId: run.id,
    htmlUrl: run.html_url ?? ""
  };
}

export async function cancelDesktopGhaWorkflow(
  workflowRunId: number
): Promise<void> {
  try {
    const { octokit, cfg } = createOctokit();
    await octokit.rest.actions.cancelWorkflowRun({
      owner: cfg.owner,
      repo: cfg.repo,
      run_id: workflowRunId
    });
  } catch (err: unknown) {
    console.warn(
      `[desktop-gha] cancelWorkflowRun(${workflowRunId}) skipped:`,
      err instanceof Error ? err.message : err
    );
  }
}

export async function pollDesktopGhaWorkflow(
  workflowRunId: number
): Promise<DesktopGhaPollResult> {
  const { octokit, cfg } = createOctokit();
  const { data } = await octokit.rest.actions.getWorkflowRun({
    owner: cfg.owner,
    repo: cfg.repo,
    run_id: workflowRunId
  });

  const status = (data.status ?? "queued") as DesktopGhaPollResult["status"];
  const conclusion = (data.conclusion ?? null) as DesktopGhaPollResult["conclusion"];

  return {
    status: status === "completed" ? "completed" : status,
    conclusion,
    htmlUrl: data.html_url ?? ""
  };
}

export async function downloadDesktopGhaArtifacts(
  workflowRunId: number,
  codegenRunId: string,
  options?: { platforms?: Array<"macos" | "windows"> }
): Promise<{ macos?: Buffer; windows?: Buffer }> {
  const { octokit, cfg } = createOctokit();
  const { data } = await octokit.rest.actions.listWorkflowRunArtifacts({
    owner: cfg.owner,
    repo: cfg.repo,
    run_id: workflowRunId
  });

  const out: { macos?: Buffer; windows?: Buffer } = {};
  const artifacts = data.artifacts ?? [];
  const wantMac = !options?.platforms || options.platforms.includes("macos");
  const wantWin = !options?.platforms || options.platforms.includes("windows");

  const macArt = artifacts.find((a) => a.name === `macos-${codegenRunId}`);
  const winArt = artifacts.find((a) => a.name === `windows-${codegenRunId}`);

  if (wantMac && macArt?.id) {
    try {
      out.macos = await downloadArtifactZip(cfg.token, macArt.id, octokit, cfg);
    } catch (err: unknown) {
      console.warn(
        "[desktop-gha] macos artifact download failed:",
        err instanceof Error ? err.message : err
      );
    }
  }
  if (wantWin && winArt?.id) {
    try {
      out.windows = await downloadArtifactZip(cfg.token, winArt.id, octokit, cfg);
    } catch (err: unknown) {
      console.warn(
        "[desktop-gha] windows artifact download failed:",
        err instanceof Error ? err.message : err
      );
    }
  }

  return out;
}

async function downloadArtifactZip(
  token: string,
  artifactId: number,
  octokit: Octokit,
  cfg: { owner: string; repo: string }
): Promise<Buffer> {
  const { data: artifact } = await octokit.rest.actions.getArtifact({
    owner: cfg.owner,
    repo: cfg.repo,
    artifact_id: artifactId
  });

  const url = artifact.archive_download_url;
  if (!url) {
    throw new Error("artifact 无 archive_download_url");
  }

  return fetchGitHubArtifactZipStreamed({
    url,
    token,
    label: `desktop artifact(${artifactId})`,
    maxBytes: DESKTOP_ARTIFACT_MAX_BYTES,
    minBytes: 1024,
    timeoutMs: 180_000
  });
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
