import fs from "fs/promises";
import os from "os";
import path from "path";
import AdmZip from "adm-zip";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  runs: new Map<
    string,
    {
      id: string;
      project_id: string;
      target: string;
      status: string;
      artifact_path?: string | null;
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
  artifactZipBuffer: null as Buffer | null,
  octokitCalls: {
    getRepoStatus: 200,
    emptyRepo: false,
    headSha: "head_commit_sha_1",
    onCreateTree: null as (() => void) | null,
    createOrUpdateFileCalls: 0,
    createBlobCalls: 0,
    createTreeArgs: [] as Array<Record<string, unknown>>,
    createCommitParents: [] as string[][],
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
        createOrUpdateFileContents: async () => {
          state.octokitCalls.createOrUpdateFileCalls++;
          state.octokitCalls.emptyRepo = false;
          state.octokitCalls.headSha = "init_commit_sha_0";
          return { data: { commit: { sha: "init_commit_sha_0" } } };
        },
      },
      git: {
        createBlob: async () => {
          state.octokitCalls.createBlobCalls++;
          if (state.octokitCalls.emptyRepo) {
            const err = new Error("Git Repository is empty.") as Error & { status?: number };
            err.status = 409;
            throw err;
          }
          return { data: { sha: "blob_sha_1" } };
        },
        getRef: async () => {
          if (state.octokitCalls.emptyRepo) {
            const err = new Error("Git Repository is empty.") as Error & { status?: number };
            err.status = 409;
            throw err;
          }
          return { data: { object: { sha: state.octokitCalls.headSha } } };
        },
        getCommit: async () => {
          state.octokitCalls.getCommitCalls++;
          return { data: { tree: { sha: "existing_base_tree_sha" } } };
        },
        createTree: async (args: Record<string, unknown>) => {
          state.octokitCalls.createTreeArgs.push(args);
          if (state.octokitCalls.onCreateTree) {
            const hook = state.octokitCalls.onCreateTree;
            state.octokitCalls.onCreateTree = null;
            hook();
          }
          return { data: { sha: "new_tree_sha_1" } };
        },
        createCommit: async (args: { parents?: string[] }) => {
          state.octokitCalls.createCommitParents.push(args.parents ?? []);
          return { data: { sha: "new_commit_sha_1" } };
        },
        updateRef: async () => {
          const lastParents =
            state.octokitCalls.createCommitParents[
              state.octokitCalls.createCommitParents.length - 1
            ] ?? [];
          if (lastParents.length > 0 && lastParents[0] !== state.octokitCalls.headSha) {
            const err = new Error("Update is not a fast forward") as Error & { status?: number };
            err.status = 422;
            throw err;
          }
          return { data: {} };
        },
        createRef: async () => ({ data: {} }),
      },
    };
  },
}));

vi.mock("@/lib/auth-config", () => ({
  isAuthEnabled: () => true,
}));
vi.mock("@/lib/auth/api-user", () => ({
  getApiUser: async () => ({ id: "user_r13_5", email: "dev@example.com" }),
  unauthorizedResponse: () => new Response("Unauthorized", { status: 401 }),
}));
vi.mock("@/lib/auth/require-project-access", () => ({
  guardProjectAccess: async () => null,
}));
vi.mock("@/lib/auth/project-write-access", () => ({
  guardProjectWriteAccess: async () => null,
}));
vi.mock("@/lib/auth/rate-limit", () => ({
  enforceRateLimit: async () => null,
}));
vi.mock("@/lib/github/push-token", () => ({
  isGitHubPushConfigured: () => true,
  resolveGitHubPushCredentials: async () => ({
    accessToken: "gho_test_tok",
    githubLogin: "alice",
  }),
}));
vi.mock("@/lib/codegen/artifacts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/codegen/artifacts")>();
  return {
    ...actual,
    readArtifactFile: async () => {
      if (!state.artifactZipBuffer) throw new Error("missing mock artifact zip");
      return state.artifactZipBuffer;
    },
  };
});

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

import {
  cleanupForgeRemoteResources,
  runFlutterAsyncPipeline,
} from "@/lib/codegen/flutter-async-pipeline";
import { cleanupStaleCodegenRuns } from "@/lib/codegen/stale-runs";
import { syncDesktopGhaIfNeeded } from "@/lib/codegen/sync-desktop-gha";
import { pushDirectoryToGitHub } from "@/lib/github/push-artifact";
import { pushCodegenRunToGitHub } from "@/lib/github/push-codegen-run";
import { POST as postGithubPush } from "@/app/api/projects/[id]/codegen/runs/[runId]/github-push/route";
import { TEMPLATE_LIBRARY } from "@/lib/app-spec/template-library";
import type { ForgeGhaClient } from "@/lib/github/forge-verify-gha";

const tempDirs: string[] = [];

afterEach(async () => {
  state.runs.clear();
  state.onBeforeStaleUpdate = null;
  state.cancelledGhaRuns.length = 0;
  state.cancelledDesktopRuns.length = 0;
  state.finalizeCalls = 0;
  state.artifactZipBuffer = null;
  state.octokitCalls.getRepoStatus = 200;
  state.octokitCalls.emptyRepo = false;
  state.octokitCalls.headSha = "head_commit_sha_1";
  state.octokitCalls.onCreateTree = null;
  state.octokitCalls.createOrUpdateFileCalls = 0;
  state.octokitCalls.createBlobCalls = 0;
  state.octokitCalls.createTreeArgs.length = 0;
  state.octokitCalls.createCommitParents.length = 0;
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

  it("R13-3: bootstraps existing 0-commit empty repo via Contents API before createBlob (no 409) and refuses silent overwrite when HEAD advances concurrently after createTree (422)", async () => {
    const srcDir = await fs.mkdtemp(path.join(os.tmpdir(), "push-r13-3-"));
    tempDirs.push(srcDir);
    await fs.writeFile(path.join(srcDir, "README.md"), "# Seed", "utf8");
    await fs.writeFile(path.join(srcDir, "main.dart"), "void main() {}", "utf8");

    // 1. 既有 0-commit 空仓库：必须先调 repos.createOrUpdateFileContents 初始化，再调 git.createBlob（避免 409）
    state.octokitCalls.getRepoStatus = 200;
    state.octokitCalls.emptyRepo = true;
    const emptyPush = await pushDirectoryToGitHub({
      accessToken: "gho_tok",
      owner: "alice",
      repoName: "brand-new-empty-repo",
      sourceDir: srcDir,
      commitMessage: "feat: initial push",
    });
    expect(emptyPush.commitSha).toBe("new_commit_sha_1");
    expect(state.octokitCalls.createOrUpdateFileCalls).toBe(1);
    expect(state.octokitCalls.createBlobCalls).toBe(2);
    expect(state.octokitCalls.createCommitParents[0]).toEqual(["init_commit_sha_0"]);

    // 2. 并发竞态：createTree 基于 C1 构建期间远端 HEAD 推进到 C2 -> createCommit 必须仍以 [C1] 为 parent，
    // 让 updateRef(force: false) 干净触发 422，严禁改用 [C2] 静默覆盖他人文件！
    state.octokitCalls.emptyRepo = false;
    state.octokitCalls.headSha = "commit_c1";
    state.octokitCalls.createCommitParents.length = 0;
    state.octokitCalls.onCreateTree = () => {
      state.octokitCalls.headSha = "commit_c2_concurrent";
    };

    await expect(
      pushDirectoryToGitHub({
        accessToken: "gho_tok",
        owner: "alice",
        repoName: "existing-repo",
        sourceDir: srcDir,
        commitMessage: "feat: raced push",
      })
    ).rejects.toThrow(/在推送期间有了新的提交/);
    expect(state.octokitCalls.createCommitParents).toEqual([["commit_c1"]]);
  });

  it("R13-5: strips private GHA htmlUrl from pushCodegenRunToGitHub / POST github-push responses and omits htmlUrl when persisting forgeRemoteGha by default", async () => {
    vi.stubEnv("CODEGEN_EXPOSE_PRIVATE_GHA_URLS", "");

    const zip = new AdmZip();
    zip.addFile("README.md", Buffer.from("# App", "utf8"));
    state.artifactZipBuffer = zip.toBuffer();

    const now = new Date().toISOString();
    state.runs.set("run_r13_5_push", {
      id: "run_r13_5_push",
      project_id: "proj_r13_5",
      target: "flutter",
      status: "completed",
      artifact_path: "run_r13_5_push/app-flutter.zip",
      created_at: now,
      updated_at: now,
      metadata: {
        fileName: "demo-flutter.zip",
        desktopMacGithubUrl: "https://github.com/private-org/private-repo/actions/runs/111#artifacts",
        desktopGha: {
          status: "completed",
          workflowRunId: 111,
          htmlUrl: "https://github.com/private-org/private-repo/actions/runs/111",
        },
        forgeRemoteGha: {
          currentRound: 0,
          rounds: {
            "0": {
              round: 0,
              workflowRunId: 222,
              htmlUrl: "https://github.com/private-org/private-repo/actions/runs/222",
              status: "completed",
            },
          },
        },
      },
    });

    // 1. pushCodegenRunToGitHub 返回的 metadata 必须已剥离全部私有 Actions URL
    const directRes = await pushCodegenRunToGitHub({
      userId: "user_r13_5",
      projectId: "proj_r13_5",
      runId: "run_r13_5_push",
    });
    expect(JSON.stringify(directRes.metadata)).not.toContain("private-org/private-repo");

    // 2. POST /api/projects/[id]/codegen/runs/[runId]/github-push 响应体同样绝不暴露私有 Actions URL
    const req = new NextRequest("http://localhost/api/projects/proj_r13_5/codegen/runs/run_r13_5_push/github-push", {
      method: "POST",
      body: JSON.stringify({}),
      headers: { "content-type": "application/json" },
    });
    const httpRes = await postGithubPush(req, {
      params: { id: "proj_r13_5", runId: "run_r13_5_push" },
    });
    expect(httpRes.status).toBe(200);
    const bodyText = await httpRes.text();
    expect(bodyText).not.toContain("private-org/private-repo");

    // 3. flutter-async-pipeline 落库 forgeRemoteGha 默认严禁写入私有仓库 htmlUrl（防 PostgREST 直查泄露）
    const forgeProjectId = "11111111-1111-4111-8111-111111111115";
    const baseSpec = structuredClone(TEMPLATE_LIBRARY.find((t) => t.id === "fitness")!.spec);
    baseSpec.specVersion = "0.2.0";
    baseSpec.appName = "r13_5_redact_app";
    baseSpec.displayName = "R13-5 脱敏验证";
    baseSpec.requirements = {
      summary: "带自定义功能的测试应用",
      targetUsers: ["用户"],
      coreFlows: [
        { id: "calc_flow", title: "1RM 计算器", steps: ["输入重量", "计算结果"], priority: "must" },
      ],
    };
    baseSpec.delivery = {
      requiredArtifacts: ["source"],
      acceptanceCriteria: ["通过静态分析"],
      qualityGates: ["schema", "security"],
    };
    const stageMap = new Map<string, Buffer>();
    const stageStorage = {
      upload: async (k: string, b: Buffer) => {
        stageMap.set(k, Buffer.from(b));
      },
      download: async (k: string) => {
        const hit = stageMap.get(k);
        return hit ? Buffer.from(hit) : null;
      },
      remove: async (k: string) => {
        stageMap.delete(k);
      },
      createSignedUrl: async (k: string) => `https://storage.local.test/${encodeURIComponent(k)}`,
    };
    const ghaClient: ForgeGhaClient = {
      trigger: async () => ({
        workflowRunId: 9135,
        htmlUrl: "https://github.com/private-org/private-repo/actions/runs/9135",
      }),
      poll: async () => ({
        status: "completed",
        conclusion: "success",
        htmlUrl: "https://github.com/private-org/private-repo/actions/runs/9135",
      }),
      cancel: async () => {},
      downloadReport: async (_wfId, rId, round) => ({
        runId: rId,
        round,
        analyzeStatus: "passed",
        analyzeOutput: "No issues found",
        errorLines: [],
        webBuildStatus: "skipped",
      }),
      downloadWebBuildZip: async () => null,
    };

    const runId = "run_r13_5_forge_db";
    state.runs.set(runId, {
      id: runId,
      project_id: forgeProjectId,
      target: "flutter",
      status: "queued",
      created_at: now,
      updated_at: now,
      metadata: {},
    });

    await runFlutterAsyncPipeline({
      projectId: forgeProjectId,
      runId,
      step: {
        run: async (_id, fn) => fn(),
        sleep: async () => {},
      },
      deps: {
        forgeEnabled: () => true,
        resolveBackend: () => "remote-gha",
        maxRemoteRepairRounds: 0,
        pollMaxRounds: 1,
        buildWebOnRemote: false,
        stageStorage,
        cacheStorage: {
          download: async () => null,
          upload: async () => {},
        },
        ghaClient,
        fetchProject: async () => ({
          id: forgeProjectId,
          title: "R13-5 脱敏验证",
          idea: "测试",
          final_report: null,
          spec_override: baseSpec,
        }),
        llmCaller: async ({ systemPrompt }) => ({
          content: systemPrompt.includes("Planner")
            ? JSON.stringify({
                flowDecisions: [
                  {
                    flowId: "calc_flow",
                    disposition: "planned_for_forge",
                    reason: "自定义计算器",
                    featureId: "rm_calc",
                  },
                ],
                features: [
                  {
                    featureId: "rm_calc",
                    sourceFlowId: "calc_flow",
                    title: "1RM 计算器",
                    summary: "估算重量",
                    icon: "Icons.calculate_outlined",
                    entryPoint: "dashboard_card",
                  },
                ],
              })
            : JSON.stringify({
                files: [
                  {
                    relativePath: "lib/features/custom/rm_calc/rm_calc_page.dart",
                    content:
                      'import "package:flutter/material.dart";\nclass CustomRmCalcPage extends StatelessWidget { const CustomRmCalcPage({super.key}); @override Widget build(BuildContext c) => const Scaffold(body: Text("计算器")); }',
                  },
                ],
              }),
          model: "test-model",
          usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
          finishReason: "stop",
        }),
        packager: async (pIn) => ({
          artifactPath: `${pIn.runId}/app-flutter.zip`,
          fileName: "app-flutter.zip",
          specSource: pIn.specSource,
          sqlArtifactPath: null,
          previewPath: `${pIn.runId}/preview/index.html`,
          storageUploaded: false,
          metadata: { previewUrl: null },
        }),
        afterCompleteHook: async () => {},
      },
    });

    const persisted = state.runs.get(runId)?.metadata as
      | { forgeRemoteGha?: { rounds?: Record<string, { workflowRunId?: number; htmlUrl?: string }> } }
      | undefined;
    expect(persisted?.forgeRemoteGha?.rounds?.["0"]?.workflowRunId).toBe(9135);
    expect(persisted?.forgeRemoteGha?.rounds?.["0"]?.htmlUrl).toBeUndefined();
    expect(JSON.stringify(persisted)).not.toContain("private-org/private-repo");
  });
});
