import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  runs: new Map<
    string,
    {
      id: string;
      project_id: string;
      target: string;
      status: string;
      created_at: string;
      updated_at: string;
      metadata: Record<string, unknown> | null;
      log?: string | null;
    }
  >(),
  onBeforeStaleUpdate: null as ((runId: string) => void) | null,
  cancelledGhaRuns: [] as number[],
  cancelledDesktopRuns: [] as number[],
  finalizeCalls: 0,
  octokitCalls: {
    getRepoStatus: 200,
    createTreeArgs: [] as Array<Record<string, unknown>>,
    getCommitCalls: 0,
  },
}));

vi.mock("@/lib/supabase", () => ({
  getSupabaseAdmin: () => ({
    from: (table: string) => {
      const filters: Array<(r: Record<string, unknown>) => boolean> = [];
      let updatePatch: Record<string, unknown> | null = null;
      const exec = () => {
        if (table !== "codegen_runs") return { data: [], error: null };
        if (updatePatch) {
          if (state.onBeforeStaleUpdate) {
            const hook = state.onBeforeStaleUpdate;
            state.onBeforeStaleUpdate = null;
            const firstId = [...state.runs.keys()][0];
            if (firstId) hook(firstId);
          }
          const matched = [...state.runs.values()].filter((r) =>
            filters.every((fn) => fn(r as unknown as Record<string, unknown>))
          );
          for (const row of matched) {
            state.runs.set(row.id, { ...row, ...updatePatch } as typeof row);
          }
          return { data: matched.map((r) => ({ id: r.id })), error: null };
        }
        const matched = [...state.runs.values()].filter((r) =>
          filters.every((fn) => fn(r as unknown as Record<string, unknown>))
        );
        return { data: matched, error: null };
      };
      const chain: Record<string, unknown> = {
        select: () => chain,
        update: (patch: Record<string, unknown>) => {
          updatePatch = patch;
          return chain;
        },
        eq: (col: string, val: unknown) => {
          filters.push((r) => r[col] === val);
          return chain;
        },
        lt: (col: string, val: string) => {
          filters.push((r) => String(r[col] ?? "") < val);
          return chain;
        },
        in: (col: string, vals: unknown[]) => {
          filters.push((r) => vals.includes(r[col]));
          return chain;
        },
        maybeSingle: async () => {
          const res = exec();
          return { data: (res.data as unknown[])[0] ?? null, error: null };
        },
        then: (
          onFulfilled?: (v: unknown) => unknown,
          onRejected?: (e: unknown) => unknown
        ) => Promise.resolve(exec()).then(onFulfilled, onRejected),
      };
      return chain;
    },
  }),
}));

vi.mock("@octokit/rest", () => ({
  Octokit: class MockOctokit {
    rest = {
      actions: {
        cancelWorkflowRun: async ({ run_id }: { run_id: number }) => {
          state.cancelledGhaRuns.push(run_id);
          return { data: {} };
        },
      },
      repos: {
        get: async () => {
          if (state.octokitCalls.getRepoStatus === 404) {
            const err = new Error("Not Found") as Error & { status?: number };
            err.status = 404;
            throw err;
          }
          return { data: { default_branch: "main" } };
        },
        createForAuthenticatedUser: async () => ({
          data: { default_branch: "main" },
        }),
      },
      git: {
        createBlob: async () => ({ data: { sha: "blob_sha_1" } }),
        getRef: async () => ({ data: { object: { sha: "head_commit_sha_1" } } }),
        getCommit: async () => {
          state.octokitCalls.getCommitCalls++;
          return { data: { tree: { sha: "existing_base_tree_sha" } } };
        },
        createTree: async (args: Record<string, unknown>) => {
          state.octokitCalls.createTreeArgs.push(args);
          return { data: { sha: "new_tree_sha_1" } };
        },
        createCommit: async () => ({ data: { sha: "new_commit_sha_1" } }),
        updateRef: async () => ({ data: {} }),
        createRef: async () => ({ data: {} }),
      },
    };
  },
}));

vi.mock("@/lib/codegen/desktop-gha-orchestrator", () => ({
  pollDesktopGhaOnce: async () => "pending" as const,
  finalizeDesktopGhaArtifacts: async () => {
    state.finalizeCalls++;
    return {};
  },
}));

vi.mock("@/lib/github/desktop-gha", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/github/desktop-gha")>();
  return {
    ...actual,
    cancelDesktopGhaWorkflow: async (wfId: number) => {
      state.cancelledDesktopRuns.push(wfId);
    },
  };
});

import { cleanupForgeRemoteResources } from "@/lib/codegen/flutter-async-pipeline";
import { cleanupStaleCodegenRuns } from "@/lib/codegen/stale-runs";
import { syncDesktopGhaIfNeeded } from "@/lib/codegen/sync-desktop-gha";
import { pushDirectoryToGitHub } from "@/lib/github/push-artifact";

const tempDirs: string[] = [];

afterEach(async () => {
  state.runs.clear();
  state.onBeforeStaleUpdate = null;
  state.cancelledGhaRuns.length = 0;
  state.cancelledDesktopRuns.length = 0;
  state.finalizeCalls = 0;
  state.octokitCalls.getRepoStatus = 200;
  state.octokitCalls.createTreeArgs.length = 0;
  state.octokitCalls.getCommitCalls = 0;
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Batch S3 Runtime State-Machine Guards (H-10, H-11, M-08)", () => {
  it("H-10: cleanupForgeRemoteResources still cancels in-flight GHA runs when CODEGEN_FORGE_REMOTE_GHA_ENABLED=0 kill-switch is active", async () => {
    vi.stubEnv("CODEGEN_FORGE_REMOTE_GHA_ENABLED", "0");
    vi.stubEnv("GITHUB_FORGE_GHA_TOKEN", "ghp_valid_token_for_cancel");
    vi.stubEnv("GITHUB_FORGE_GHA_REPO", "owner/repo");

    state.runs.set("run_killswitch", {
      id: "run_killswitch",
      project_id: "p1",
      target: "flutter",
      status: "running",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      metadata: {
        forgeRemoteGha: {
          rounds: {
            "0": { round: 0, workflowRunId: 44401, status: "running" },
            "1": { round: 1, workflowRunId: 44402, status: "completed" },
          },
        },
      },
    });

    const deletedKeys: string[] = [];
    await cleanupForgeRemoteResources("run_killswitch", {
      stageStorage: {
        upload: async () => {},
        download: async () => null,
        remove: async (k) => {
          deletedKeys.push(k);
        },
        createSignedUrl: async () => "",
      },
    });

    expect(state.cancelledGhaRuns).toEqual([44401]);
    expect(deletedKeys).toContain("run_killswitch/forge/candidate-r0.zip");
    expect(deletedKeys).toContain("run_killswitch/forge/candidate-r1.zip");
  });

  it("M-08: cleanupStaleCodegenRuns CAS .lt prevents killing a running job whose heartbeat refreshed between SELECT and UPDATE", async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    state.runs.set("run_heartbeat_raced", {
      id: "run_heartbeat_raced",
      project_id: "p1",
      target: "flutter",
      status: "running",
      created_at: twoHoursAgo,
      updated_at: twoHoursAgo,
      metadata: null,
    });

    // 模拟在 SELECT 与 UPDATE 之间心跳刚刚刷新 updated_at 为当前时间
    state.onBeforeStaleUpdate = (runId) => {
      const cur = state.runs.get(runId);
      if (cur) {
        state.runs.set(runId, { ...cur, updated_at: new Date().toISOString() });
      }
    };

    const res = await cleanupStaleCodegenRuns({ projectId: "p1" });
    expect(res.cleaned).toEqual([]);
    expect(state.runs.get("run_heartbeat_raced")?.status).toBe("running");
  });

  it("H-11: syncDesktopGhaIfNeeded skips duplicate finalization during finalizing lease and cancels remote GHA after 40m timeout", async () => {
    vi.stubEnv("CODEGEN_DESKTOP_GHA_ENABLED", "1");
    vi.stubEnv("GITHUB_DESKTOP_GHA_TOKEN", "tok");
    vi.stubEnv("GITHUB_DESKTOP_GHA_REPO", "owner/repo");

    // 1. finalizing 有效租约期间必须跳过，绝不重复下载
    const finalizingSkipped = await syncDesktopGhaIfNeeded({
      id: "run_fin_lock",
      project_id: "p1",
      target: "flutter",
      status: "completed",
      artifact_path: "run_fin_lock/app-flutter.zip",
      log: null,
      spec_source: "override",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      metadata: {
        desktopGha: {
          status: "finalizing",
          workflowRunId: 9001,
          finalizingAt: new Date().toISOString(),
        },
      },
    });
    expect(finalizingSkipped).toBe(false);
    expect(state.finalizeCalls).toBe(0);

    // 2. 超过 40 分钟仍 pending 时主动取消远端 10x macOS workflow run
    const fiftyMinAgo = new Date(Date.now() - 50 * 60 * 1000).toISOString();
    state.runs.set("run_desktop_timeout", {
      id: "run_desktop_timeout",
      project_id: "p1",
      target: "flutter",
      status: "completed",
      created_at: fiftyMinAgo,
      updated_at: fiftyMinAgo,
      metadata: {
        desktopGha: {
          status: "running",
          workflowRunId: 9002,
          startedAt: fiftyMinAgo,
        },
      },
    });
    const timedOut = await syncDesktopGhaIfNeeded({
      id: "run_desktop_timeout",
      project_id: "p1",
      target: "flutter",
      status: "completed",
      artifact_path: "run_desktop_timeout/app-flutter.zip",
      log: null,
      spec_source: "override",
      created_at: fiftyMinAgo,
      updated_at: fiftyMinAgo,
      metadata: {
        desktopGha: {
          status: "running",
          workflowRunId: 9002,
          startedAt: fiftyMinAgo,
        },
      },
    });
    expect(timedOut).toBe(true);
    expect(state.cancelledDesktopRuns).toEqual([9002]);
  });

  it("H-11: pushDirectoryToGitHub preserves existing repository files via base_tree unless overwrite=true", async () => {
    const srcDir = await fs.mkdtemp(path.join(os.tmpdir(), "push-base-tree-"));
    tempDirs.push(srcDir);
    await fs.writeFile(path.join(srcDir, "README.md"), "# Generated", "utf8");

    // 1. 既有仓库（existed=true, overwrite 未开启）：必须传 base_tree 保护既有仓库其他文件
    state.octokitCalls.getRepoStatus = 200;
    await pushDirectoryToGitHub({
      accessToken: "gho_tok",
      owner: "alice",
      repoName: "existing-repo",
      sourceDir: srcDir,
      commitMessage: "feat: sync",
    });
    expect(state.octokitCalls.getCommitCalls).toBe(1);
    expect(state.octokitCalls.createTreeArgs[0]?.base_tree).toBe("existing_base_tree_sha");

    // 2. 显式 overwrite=true 时才允许不传 base_tree
    state.octokitCalls.createTreeArgs.length = 0;
    state.octokitCalls.getCommitCalls = 0;
    await pushDirectoryToGitHub({
      accessToken: "gho_tok",
      owner: "alice",
      repoName: "existing-repo",
      sourceDir: srcDir,
      commitMessage: "feat: overwrite",
      overwrite: true,
    });
    expect(state.octokitCalls.getCommitCalls).toBe(0);
    expect(state.octokitCalls.createTreeArgs[0]?.base_tree).toBeUndefined();
  });
});
