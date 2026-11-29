import { spawnSync } from "child_process";
import fs from "fs/promises";
import os from "os";
import path from "path";
import AdmZip from "adm-zip";
import { NonRetriableError } from "inngest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { TEMPLATE_LIBRARY } from "@/lib/app-spec/template-library";
import { fingerprintAppSpec } from "@/lib/app-spec/spec-fingerprint";
import type { AppSpec } from "@/lib/app-spec/types";
import { generateFlutterProject } from "@/lib/flutter-codegen/generate";

// ============================================================
// 可控内存 Supabase + Inngest 桩（支持乐观锁 CAS、跨项目活跃查询、权限角色）
// ============================================================

type MockRunRow = {
  id: string;
  project_id: string;
  target: "flutter" | "wechat" | "harmony";
  status: "queued" | "running" | "completed" | "failed";
  artifact_path: string | null;
  log: string | null;
  spec_source: string | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
};

type MockProjectRow = {
  id: string;
  title: string;
  owner_id: string | null;
  workspace_id: string | null;
  idea: string | null;
  final_report: string | null;
  spec_override: unknown;
};

const state = vi.hoisted(() => ({
  authEnabled: false,
  apiUser: null as { id: string; email?: string } | null,
  projects: new Map<string, MockProjectRow>(),
  members: new Map<string, string>(), // `${workspaceId}:${userId}` -> role
  runs: new Map<string, MockRunRow>(),
  usageRecords: [] as Array<{ workspace_id: string; metric: string; amount: number }>,
  rpcCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
  rpcError: null as { message: string } | null,
  userQuotas: new Map<string, { tier: string; codegen_used: number; codegen_limit: number; projects_used: number; projects_limit: number }>(),
  /** 钩子：用于在 completeCodegenRunWithLock 读取后、CAS 更新前注入并发取消 */
  onBeforeRunUpdate: null as ((runId: string) => void) | null,
  /** 钩子：用于在 inngest.send 执行瞬间断言 DB 中已原子落库的初始 metadata */
  onInngestSend: null as ((evt: { name: string; data: Record<string, unknown> }) => void) | null,
  inngestSent: [] as Array<{ name: string; data: Record<string, unknown> }>,
  updatedAtCounter: 0,
}));

function nextIsoTimestamp(): string {
  state.updatedAtCounter += 1;
  return new Date(Date.now() + state.updatedAtCounter * 1000).toISOString();
}

vi.mock("@/lib/auth-config", () => ({
  isAuthEnabled: () => state.authEnabled,
}));

vi.mock("@/lib/auth/api-user", () => ({
  getApiUser: async () => state.apiUser,
  unauthorizedResponse: () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }),
}));

vi.mock("@/lib/auth/require-project-access", () => ({
  guardProjectAccess: async () => null,
  fetchProjectWithAccess: async (projectId: string) => {
    const p = state.projects.get(projectId);
    if (!p) {
      return { ok: false, response: new Response(JSON.stringify({ error: "项目不存在" }), { status: 404 }) };
    }
    return { ok: true, user: state.apiUser, project: p };
  },
}));

vi.mock("@/lib/auth/rate-limit", () => ({
  enforceRateLimit: async () => null,
}));

vi.mock("@/lib/inngest/client", async () => {
  const { Inngest } = await import("inngest");
  const realClient = new Inngest({ id: "app-factory-test", name: "App Factory Test" });
  realClient.send = (async (evt: { name: string; data: Record<string, unknown> }) => {
    state.inngestSent.push(evt);
    state.onInngestSend?.(evt);
    return { ids: [`evt_${state.inngestSent.length}`] };
  }) as typeof realClient.send;
  return { inngest: realClient };
});

vi.mock("@/lib/supabase", () => {
  const from = (table: string) => {
    const filters: Array<(row: Record<string, unknown>) => boolean> = [];
    let selectOpts: { count?: string; head?: boolean } | undefined;
    let updatePatch: Record<string, unknown> | null = null;
    let insertRow: Record<string, unknown> | null = null;

    const getTableRows = (): Array<Record<string, unknown>> => {
      if (table === "projects") return [...state.projects.values()];
      if (table === "codegen_runs") return [...state.runs.values()];
      if (table === "workspace_members") {
        return [...state.members.entries()].map(([k, role]) => {
          const [workspace_id, user_id] = k.split(":");
          return { workspace_id, user_id, role };
        });
      }
      if (table === "user_quotas") {
        return [...state.userQuotas.entries()].map(([user_id, q]) => ({ user_id, ...q }));
      }
      if (table === "usage_records") return state.usageRecords;
      return [];
    };

    const runQuery = () => {
      if (insertRow) {
        if (table === "codegen_runs") {
          const id = (insertRow.id as string) ?? `run_${state.runs.size + 1}`;
          const now = nextIsoTimestamp();
          const row: MockRunRow = {
            id,
            project_id: insertRow.project_id as string,
            target: insertRow.target as MockRunRow["target"],
            status: (insertRow.status as MockRunRow["status"]) ?? "queued",
            artifact_path: null,
            log: null,
            spec_source: null,
            metadata: (insertRow.metadata as Record<string, unknown>) ?? null,
            created_at: now,
            updated_at: now,
          };
          state.runs.set(id, row);
          return { data: [row], error: null, count: 1 };
        }
        if (table === "usage_records") {
          state.usageRecords.push(insertRow as { workspace_id: string; metric: string; amount: number });
          return { data: [insertRow], error: null, count: 1 };
        }
        if (table === "user_quotas") {
          state.userQuotas.set(insertRow.user_id as string, {
            tier: String(insertRow.tier ?? "free"),
            codegen_used: Number(insertRow.codegen_used ?? 0),
            codegen_limit: Number(insertRow.codegen_limit ?? 10),
            projects_used: Number(insertRow.projects_used ?? 0),
            projects_limit: Number(insertRow.projects_limit ?? 3),
          });
          return { data: [insertRow], error: null, count: 1 };
        }
      }

      if (updatePatch && table === "codegen_runs") {
        // 先触发测试注入的并发竞争钩子（例如模拟并发取消推进 updated_at）
        if (state.onBeforeRunUpdate) {
          const hook = state.onBeforeRunUpdate;
          state.onBeforeRunUpdate = null;
          const allRuns = [...state.runs.values()];
          const targetId = allRuns[0]?.id;
          if (targetId) hook(targetId);
        }
        const matched = [...state.runs.values()].filter((r) =>
          filters.every((fn) => fn(r as unknown as Record<string, unknown>))
        );
        const updated: MockRunRow[] = [];
        for (const r of matched) {
          const next: MockRunRow = {
            ...r,
            ...updatePatch,
            updated_at: nextIsoTimestamp(),
          } as MockRunRow;
          state.runs.set(r.id, next);
          updated.push(next);
        }
        return { data: updated, error: null, count: updated.length };
      }

      const matched = getTableRows().filter((r) => filters.every((fn) => fn(r)));
      if (selectOpts?.head) {
        return { data: null, error: null, count: matched.length };
      }
      return { data: matched, error: null, count: matched.length };
    };

    const chain: Record<string, unknown> = {
      select: (_cols?: string, opts?: { count?: string; head?: boolean }) => {
        selectOpts = opts;
        return chain;
      },
      insert: (row: Record<string, unknown>) => {
        insertRow = row;
        return chain;
      },
      update: (patch: Record<string, unknown>) => {
        updatePatch = patch;
        return chain;
      },
      eq: (col: string, val: unknown) => {
        filters.push((r) => r[col] === val);
        return chain;
      },
      is: (col: string, val: null) => {
        filters.push((r) => (r[col] ?? null) === val);
        return chain;
      },
      in: (col: string, vals: unknown[]) => {
        filters.push((r) => vals.includes(r[col]));
        return chain;
      },
      lt: (col: string, val: string) => {
        filters.push((r) => typeof r[col] === "string" && (r[col] as string) < val);
        return chain;
      },
      gte: (col: string, val: string) => {
        filters.push((r) => typeof r[col] === "string" && (r[col] as string) >= val);
        return chain;
      },
      order: () => chain,
      limit: () => chain,
      maybeSingle: async () => {
        const res = runQuery();
        return { data: res.data?.[0] ?? null, error: res.error };
      },
      single: async () => {
        const res = runQuery();
        if (!res.data?.[0]) return { data: null, error: { message: "not found" } };
        return { data: res.data[0], error: res.error };
      },
      then: (resolve: (v: unknown) => void, reject?: (e: unknown) => void) => {
        try {
          resolve(runQuery());
        } catch (err) {
          reject?.(err);
        }
      },
    };
    return chain;
  };

  return {
    getSupabaseAdmin: () => ({
      from,
      rpc: async (fn: string, args: Record<string, unknown>) => {
        state.rpcCalls.push({ fn, args });
        if (state.rpcError) {
          return { data: null, error: state.rpcError };
        }
        if (fn === "increment_codegen_used") {
          const uid = String(args.uid ?? "");
          const cur = state.userQuotas.get(uid) ?? {
            tier: "free",
            codegen_used: 0,
            codegen_limit: 10,
            projects_used: 0,
            projects_limit: 3,
          };
          cur.codegen_used += 1;
          state.userQuotas.set(uid, cur);
        }
        return { data: true, error: null };
      },
    }),
  };
});

import * as inngestRoute from "@/app/api/inngest/route";
import { assertInngestProjectAccess } from "@/lib/auth/inngest-project-auth";
import { guardProjectCodegenWriteAccess } from "@/lib/auth/project-write-access";
import { checkProjectCodegenEntitlement } from "@/lib/billing/project-codegen-entitlement";
import { resolveArtifactPath } from "@/lib/codegen/artifacts";
import { enqueueCodegenJob } from "@/lib/codegen/enqueue";
import {
  packForgeVerificationCandidateZip,
  runFlutterAsyncPipeline,
  type InngestStepLike,
} from "@/lib/codegen/flutter-async-pipeline";
import {
  CodegenRunCancelledError,
  completeCodegenRunWithLock,
} from "@/lib/codegen/runs";
import {
  CODEGEN_QUEUED_DISPATCHED_STALE_MS,
  cleanupStaleCodegenRuns,
} from "@/lib/codegen/stale-runs";
import {
  FORGE_SECURITY_VERSION,
  buildForgeCacheKey,
  buildForgeCacheStorageKey,
  readForgeCache,
  syncCustomEntitiesDdl,
  writeForgeCache,
  type ForgeCacheStorageAdapter,
  type ForgeStageStorageAdapter,
  type ForgedFeatureBundle,
} from "@/lib/feature-forge";
import {
  downloadForgeArtifactZip,
  extractFailingFeatureIdsFromMachineAnalyze,
  findForgeVerifyRun,
  parseForgeVerifyReportZip,
  safeReadZipEntries,
  type ForgeGhaClient,
} from "@/lib/github/forge-verify-gha";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMemoryStorage(): {
  map: Map<string, Buffer>;
  cacheAdapter: ForgeCacheStorageAdapter;
  stageAdapter: ForgeStageStorageAdapter;
} {
  const map = new Map<string, Buffer>();
  const adapter: ForgeStageStorageAdapter = {
    upload: async (key, buf) => {
      map.set(key, Buffer.from(buf));
    },
    download: async (key) => map.get(key) ?? null,
    remove: async (key) => {
      map.delete(key);
    },
    createSignedUrl: async (key, ttl = 900) =>
      `https://storage.local.test/signed/${encodeURIComponent(key)}?ttl=${ttl}`,
  };
  return {
    map,
    cacheAdapter: { download: adapter.download, upload: adapter.upload },
    stageAdapter: adapter,
  };
}

function makeFitnessSpec(appName: string, displayName: string): AppSpec {
  const base = TEMPLATE_LIBRARY.find((t) => t.id === "fitness")!.spec;
  return {
    ...structuredClone(base),
    specVersion: "0.2.0",
    appName,
    displayName,
    requirements: {
      summary: `${displayName} 专属功能`,
      targetUsers: ["健身人群"],
      coreFlows: [
        {
          id: "calc_flow",
          title: "1RM 力量估算器",
          steps: ["输入重量与次数", "计算 1RM"],
          priority: "must",
        },
        {
          id: "timer_flow",
          title: "组间呼吸计时器",
          steps: ["设置间歇时长", "开始倒计时"],
          priority: "must",
        },
      ],
    },
    delivery: {
      requiredArtifacts: ["source", "web"],
      acceptanceCriteria: ["1RM 估算器可用"],
      qualityGates: ["schema", "security", "analyze"],
    },
  };
}

function validDartPage(widgetClass: string, title: string): string {
  return `import "package:flutter/material.dart";
class ${widgetClass} extends StatefulWidget {
  const ${widgetClass}({super.key});
  @override
  State<${widgetClass}> createState() => _${widgetClass}State();
}
class _${widgetClass}State extends State<${widgetClass}> {
  int _count = 0;
  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text("${title}")),
      body: Center(
        child: ElevatedButton(
          onPressed: () => setState(() => _count++),
          child: Text("计数: $_count"),
        ),
      ),
    );
  }
}`;
}

function createMemoizingStepHarness() {
  const memo = new Map<string, unknown>();
  const executed: string[] = [];
  const sleeps: string[] = [];
  const step: InngestStepLike = {
    run: async <T>(id: string, fn: () => Promise<T>): Promise<T> => {
      if (memo.has(id)) {
        return memo.get(id) as T;
      }
      executed.push(id);
      const val = await fn();
      // 模拟 Inngest 跨 step JSON 序列化边界
      const serialized = val === undefined ? undefined : JSON.parse(JSON.stringify(val));
      memo.set(id, serialized);
      return serialized as T;
    },
    sleep: async (id: string) => {
      sleeps.push(id);
    },
  };
  return { step, memo, executed, sleeps };
}

beforeEach(() => {
  state.authEnabled = false;
  state.apiUser = null;
  state.projects.clear();
  state.members.clear();
  state.runs.clear();
  state.usageRecords.length = 0;
  state.rpcCalls.length = 0;
  state.rpcError = null;
  state.userQuotas.clear();
  state.onBeforeRunUpdate = null;
  state.onInngestSend = null;
  state.inngestSent.length = 0;
  state.updatedAtCounter = 0;
  delete process.env.CODEGEN_ASYNC_INNGEST_ENABLED;
  delete process.env.CODEGEN_FEATURE_FORGE_ENABLED;
  delete process.env.CODEGEN_FORGE_REMOTE_GHA_ENABLED;
  delete process.env.INNGEST_EVENT_KEY;
  delete process.env.INNGEST_SIGNING_KEY;
});

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    await fs.rm(d, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Phase 3B P3B-1 & P3B-2: Inngest timeout budget & workspace collaborator write auth", () => {
  it("P3B-1: exports maxDuration=300 and force-dynamic from /api/inngest route", () => {
    expect(inngestRoute.runtime).toBe("nodejs");
    expect(inngestRoute.dynamic).toBe("force-dynamic");
    expect(inngestRoute.maxDuration).toBe(300);
  });

  it("P3B-2: allows project owner and workspace owner/admin/editor, and rejects viewer & non-members in both Inngest and HTTP guards", async () => {
    state.authEnabled = true;
    state.projects.set("p_ws", {
      id: "p_ws",
      title: "团队项目",
      owner_id: "u_owner",
      workspace_id: "ws_1",
      idea: "团队想法",
      final_report: null,
      spec_override: null,
    });
    state.members.set("ws_1:u_owner", "owner");
    state.members.set("ws_1:u_admin", "admin");
    state.members.set("ws_1:u_editor", "editor");
    state.members.set("ws_1:u_viewer", "viewer");

    // Inngest 鉴权
    await expect(assertInngestProjectAccess("p_ws", "u_owner")).resolves.toBeUndefined();
    await expect(assertInngestProjectAccess("p_ws", "u_admin")).resolves.toBeUndefined();
    await expect(assertInngestProjectAccess("p_ws", "u_editor")).resolves.toBeUndefined();
    await expect(assertInngestProjectAccess("p_ws", "u_viewer")).rejects.toBeInstanceOf(NonRetriableError);
    await expect(assertInngestProjectAccess("p_ws", "u_stranger")).rejects.toBeInstanceOf(NonRetriableError);

    // HTTP 写入口鉴权
    state.apiUser = { id: "u_editor" };
    expect(await guardProjectCodegenWriteAccess("p_ws")).toBeNull();

    state.apiUser = { id: "u_viewer" };
    const viewerRes = await guardProjectCodegenWriteAccess("p_ws");
    expect(viewerRes?.status).toBe(403);

    state.apiUser = { id: "u_stranger" };
    const strangerRes = await guardProjectCodegenWriteAccess("p_ws");
    expect(strangerRes?.status).toBe(403);
  });
});

describe("Phase 3B P3B-3: Atomic optimistic-lock completion, concurrent cancel race, and retry-safe billing", () => {
  it("aborts without marking completed when concurrent cancel flips cancelRequested during CAS window, and preserves tracking metadata on normal completion", async () => {
    const t0 = nextIsoTimestamp();
    state.runs.set("run_cas", {
      id: "run_cas",
      project_id: "p1",
      target: "flutter",
      status: "running",
      artifact_path: null,
      log: null,
      spec_source: null,
      metadata: {
        inngestEventId: "evt_123",
        forgePipeline: { stage: "remote_compiling" },
        billingEntitlement: { workspaceId: null, ownerId: "u1" },
      },
      created_at: t0,
      updated_at: t0,
    });

    // 模拟 CAS 更新前的一瞬间用户点击取消（推进 updated_at 并写入 cancelRequested: true）
    state.onBeforeRunUpdate = (id) => {
      const cur = state.runs.get(id)!;
      state.runs.set(id, {
        ...cur,
        metadata: { ...(cur.metadata ?? {}), cancelRequested: true },
        updated_at: nextIsoTimestamp(),
      });
    };

    await expect(
      completeCodegenRunWithLock("run_cas", {
        artifact_path: "run_cas/app-flutter.zip",
        spec_source: "override",
        metadata: { artifactVerified: true },
      })
    ).rejects.toBeInstanceOf(CodegenRunCancelledError);

    const afterCancel = state.runs.get("run_cas")!;
    expect(afterCancel.status).toBe("failed");
    expect(afterCancel.log).toContain("取消");

    // 正常完成：保留所有中间元数据，且重复调用合法返回 alreadyCompleted=true（不死锁）
    const t1 = nextIsoTimestamp();
    state.runs.set("run_ok", {
      id: "run_ok",
      project_id: "p1",
      target: "flutter",
      status: "running",
      artifact_path: null,
      log: null,
      spec_source: null,
      metadata: {
        inngestEventId: "evt_456",
        billingEntitlement: { workspaceId: null, ownerId: "u1" },
      },
      created_at: t1,
      updated_at: t1,
    });

    const first = await completeCodegenRunWithLock("run_ok", {
      artifact_path: "run_ok/app-flutter.zip",
      spec_source: "override",
      metadata: { artifactVerified: true },
    });
    expect(first.alreadyCompleted).toBe(false);
    expect(first.run.status).toBe("completed");
    expect(first.run.metadata?.inngestEventId).toBe("evt_456");
    expect(first.run.metadata?.artifactVerified).toBe(true);

    const retry = await completeCodegenRunWithLock("run_ok", {
      artifact_path: "run_ok/app-flutter.zip",
      spec_source: "override",
      metadata: { artifactVerified: true },
    });
    expect(retry.alreadyCompleted).toBe(true);
  });
});

describe("Phase 3B Cache Isolation & Read-Time Security Re-validation", () => {
  it("enforces projectId isolation (≤ 3 segments), rejects tampered cached Dart even with forged securityGuardVersion, and blocks writing unsafe bundles", async () => {
    const spec = makeFitnessSpec("cache_app", "缓存测试");
    const fp = fingerprintAppSpec(spec);
    const { map, cacheAdapter } = makeMemoryStorage();

    const goodBundle: ForgedFeatureBundle = {
      item: {
        featureId: "rm_calc",
        sourceFlowId: "calc_flow",
        title: "1RM 计算器",
        summary: "计算 1RM",
        routePath: "/custom/rm_calc",
        entryWidgetClass: "CustomRmCalcPage",
        entryFile: "lib/features/custom/rm_calc/rm_calc_page.dart",
        icon: "Icons.calculate_outlined",
        entryPoint: "dashboard_card",
      },
      files: [
        {
          relativePath: "lib/features/custom/rm_calc/rm_calc_page.dart",
          content: validDartPage("CustomRmCalcPage", "1RM 计算器"),
        },
      ],
    };

    const plan = {
      specFingerprint: fp,
      items: [goodBundle.item],
      flowDecisions: [],
      overflowItems: [],
    };

    const writeRes = await writeForgeCache({
      projectId: "proj_A",
      specFingerprint: fp,
      target: "flutter",
      maxFeatures: 3,
      plan,
      bundles: [goodBundle],
      addedTables: [],
      storage: cacheAdapter,
    });
    expect(writeRes.written).toBe(true);
    // 路径严格 3 段（depth 2），兼容 artifacts-cleanup.ts STORAGE_DEPTH=3
    expect(writeRes.storageKey.split("/")).toHaveLength(3);
    expect(writeRes.storageKey.startsWith("forge-cache/proj_A/")).toBe(true);

    // 同项目命中
    const hitA = await readForgeCache({
      projectId: "proj_A",
      specFingerprint: fp,
      target: "flutter",
      maxFeatures: 3,
      storage: cacheAdapter,
    });
    expect(hitA.hit).toBe(true);

    // 跨租户 / 跨项目（完全相同 Spec）必须 miss
    const missB = await readForgeCache({
      projectId: "proj_B",
      specFingerprint: fp,
      target: "flutter",
      maxFeatures: 3,
      storage: cacheAdapter,
    });
    expect(missB.hit).toBe(false);
    if (!missB.hit) expect(missB.reason).toBe("not_found");

    // 篡改缓存 JSON 注入 dart:io 且伪造相同 FORGE_SECURITY_VERSION，读时二次安全复验必须拦截
    const cacheKey = buildForgeCacheKey({ target: "flutter", specFingerprint: fp, maxFeatures: 3 });
    const storageKey = buildForgeCacheStorageKey("proj_A", cacheKey);
    const poisoned = JSON.parse(map.get(storageKey)!.toString("utf8"));
    poisoned.securityGuardVersion = FORGE_SECURITY_VERSION;
    poisoned.bundles[0].files[0].content =
      'import "dart:io";\n' + poisoned.bundles[0].files[0].content;
    map.set(storageKey, Buffer.from(JSON.stringify(poisoned), "utf8"));

    const blockedRead = await readForgeCache({
      projectId: "proj_A",
      specFingerprint: fp,
      target: "flutter",
      maxFeatures: 3,
      storage: cacheAdapter,
    });
    expect(blockedRead.hit).toBe(false);
    if (!blockedRead.hit) {
      expect(blockedRead.reason).toBe("security_revalidation_failed");
    }

    // 过期 TTL 必须 miss
    const expiredRead = await readForgeCache({
      projectId: "proj_A",
      specFingerprint: fp,
      target: "flutter",
      maxFeatures: 3,
      now: Date.now() + 8 * 24 * 60 * 60 * 1000,
      storage: cacheAdapter,
    });
    expect(expiredRead.hit).toBe(false);
    if (!expiredRead.hit) expect(expiredRead.reason).toBe("expired");

    // 禁止把未通过安全审查的坏包写入缓存
    const badWrite = await writeForgeCache({
      projectId: "proj_C",
      specFingerprint: fp,
      target: "flutter",
      maxFeatures: 3,
      plan,
      bundles: [
        {
          ...goodBundle,
          files: [
            {
              relativePath: goodBundle.item.entryFile,
              content: 'import "dart:io";\n' + validDartPage("CustomRmCalcPage", "坏包"),
            },
          ],
        },
      ],
      addedTables: [],
      storage: cacheAdapter,
    });
    expect(badWrite.written).toBe(false);
  });
});

describe("Phase 3B P3B-4: GHA workflow security invariants, live Python whitelist, small report download & round correlation", () => {
  async function createRawAdversarialZip(
    entries: Array<{ name: string; content: string; externalAttr?: number }>,
    baseZipBuf?: Buffer
  ): Promise<Buffer> {
    const work = await makeTempDir("raw-zip-");
    const outPath = path.join(work, "crafted.zip");
    if (baseZipBuf) {
      await fs.writeFile(outPath, baseZipBuf);
    }
    const mode = baseZipBuf ? "a" : "w";
    const pyScript = `
import json, sys, zipfile
out_path, mode, entries_json = sys.argv[1], sys.argv[2], sys.argv[3]
entries = json.loads(entries_json)
with zipfile.ZipFile(out_path, mode, compression=zipfile.ZIP_DEFLATED) as zf:
    for item in entries:
        info = zipfile.ZipInfo(item["name"])
        if item.get("externalAttr") is not None:
            info.external_attr = int(item["externalAttr"])
        zf.writestr(info, item["content"].encode("utf-8"))
`;
    const res = spawnSync(
      "python3",
      ["-c", pyScript, outPath, mode, JSON.stringify(entries)],
      { encoding: "utf8" }
    );
    if (res.status !== 0) {
      throw new Error(`构造对抗 ZIP 失败: ${res.stderr}`);
    }
    return fs.readFile(outPath);
  }

  it("enforces all static security invariants in flutter-forge-verify.yml and hardened desktop workflow", async () => {
    const forgeYml = await fs.readFile(
      path.join(process.cwd(), ".github", "workflows", "flutter-forge-verify.yml"),
      "utf8"
    );
    const stripYamlComments = (src: string) =>
      src
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("#"))
        .join("\n");
    const forgeExecutable = stripYamlComments(forgeYml);
    expect(forgeExecutable).toContain("permissions:\n  contents: read");
    expect(forgeExecutable).toContain("runs-on: ubuntu-latest");
    expect(forgeExecutable).toContain("timeout-minutes: 12");
    expect(forgeExecutable).toContain('run-name: "forge-verify ${{ inputs.run_id }}-r${{ inputs.round }}"');
    expect(forgeExecutable).toContain("dart analyze --no-fatal-warnings --format=machine");
    expect(forgeExecutable).toContain("::add-mask::");
    expect(forgeExecutable).toContain("PUBSPEC_SHA256");
    expect(forgeExecutable).toContain("ANALYSIS_OPTIONS_SHA256");
    expect(forgeExecutable).toContain('"hook"');
    expect(forgeExecutable).not.toMatch(/set\s+-[a-z]*x/);
    expect(forgeExecutable).not.toMatch(/\bsecrets\./);
    expect(forgeExecutable).not.toMatch(/\bflutter\s+test\b|\bdart\s+run\b|\bbuild_runner\b/);

    const desktopYml = await fs.readFile(
      path.join(process.cwd(), ".github", "workflows", "flutter-desktop-dual-build.yml"),
      "utf8"
    );
    const desktopExecutable = stripYamlComments(desktopYml);
    expect(desktopExecutable).toContain("permissions:\n  contents: read");
    expect(desktopExecutable).toContain("timeout-minutes: 35");
    expect(desktopExecutable).not.toMatch(/set\s+-[a-z]*x/);
  });

  it("executes the actual embedded Python whitelist extractor against a real candidate ZIP and adversarial hook/zip-slip/symlink ZIPs", async () => {
    const forgeYml = await fs.readFile(
      path.join(process.cwd(), ".github", "workflows", "flutter-forge-verify.yml"),
      "utf8"
    );
    const pyMatch = forgeYml.match(/python3 - <<'PY'\n([\s\S]*?)\n\s*PY/);
    expect(pyMatch).not.toBeNull();
    // 去掉 YAML 10 空格公共缩进
    const pyRawLines = pyMatch![1]!.split("\n");
    const minIndent = Math.min(
      ...pyRawLines.filter((l) => l.trim().length > 0).map((l) => l.match(/^ */)![0].length)
    );
    const pyCode = pyRawLines.map((l) => l.slice(minIndent)).join("\n");

    const spec = makeFitnessSpec("py_white_app", "白名单校验");
    const gen = await generateFlutterProject(spec, { keepOutput: true });
    tempDirs.push(path.dirname(gen.outputDir));
    const candBuf = await packForgeVerificationCandidateZip(gen.outputDir);

    const runPyCheck = async (zipBuf: Buffer) => {
      const work = await makeTempDir("py-zip-check-");
      const zipPath = path.join(work, "candidate.zip");
      const outDir = path.join(work, "flutter-app");
      await fs.mkdir(outDir, { recursive: true });
      await fs.writeFile(zipPath, zipBuf);
      const patched = pyCode
        .replace('"/tmp/candidate.zip"', JSON.stringify(zipPath))
        .replace('"/tmp/flutter-app"', JSON.stringify(outDir));
      return spawnSync("python3", ["-c", patched], { encoding: "utf8" });
    };

    // 1. 真实生成的最小验证候选包必须 0 错误通过白名单
    const okRes = await runPyCheck(candBuf);
    expect(okRes.status, okRes.stderr).toBe(0);

    // 2. 用原始 Python zipfile 夹带真实未规整路径：hook/build.dart、tool/x.dart、build.yaml、lib/x.sh、../evil.dart、符号链接全部必须按对应规则拒收
    const evilCases: Array<{
      name: string;
      content: string;
      externalAttr?: number;
      expectedErr: RegExp;
    }> = [
      { name: "hook/build.dart", content: "void main() {}", expectedErr: /禁止执行目录/ },
      { name: "tool/evil.dart", content: "void main() {}", expectedErr: /禁止执行目录/ },
      { name: "build.yaml", content: "targets: {}", expectedErr: /禁止构建/ },
      { name: "lib/pwn.sh", content: "#!/bin/sh\necho hi", expectedErr: /禁止构建/ },
      { name: "../evil.dart", content: "pwn", expectedErr: /路径穿越/ },
      { name: "lib/link.dart", content: "/etc/passwd", externalAttr: (0o120777 << 16) >>> 0, expectedErr: /符号链接/ },
    ];
    for (const c of evilCases) {
      const badZipBuf = await createRawAdversarialZip(
        [{ name: c.name, content: c.content, externalAttr: c.externalAttr }],
        candBuf
      );
      const res = await runPyCheck(badZipBuf);
      expect(res.status, `Python 白名单必须拒收 ${c.name}`).not.toBe(0);
      expect(res.stderr).toMatch(c.expectedErr);
    }
  });

  it("downloads tiny (<1024B) valid verify-report ZIPs, rejects Zip-Slip/symlinks, and matches round-exact run-name without round 0/1 collision", async () => {
    const z = new AdmZip();
    z.addFile(
      "verify-report.json",
      Buffer.from(
        JSON.stringify({
          runId: "run_small",
          round: 1,
          analyzeStatus: "passed",
          analyzeOutput: "",
          errorLines: [],
          webBuildStatus: "passed",
        }),
        "utf8"
      )
    );
    const tinyBuf = z.toBuffer();
    expect(tinyBuf.length).toBeLessThan(1024);

    const downloaded = await downloadForgeArtifactZip({
      workflowRunId: 999,
      artifactName: "verify-report-run_small-r1",
      maxBytes: 1024 * 1024,
      cfgOverride: { owner: "o", repo: "r", token: "t" },
      octokitOverride: {
        listWorkflowRunArtifacts: async () => ({
          data: { artifacts: [{ id: 42, name: "verify-report-run_small-r1" }] },
        }),
        getArtifact: async () => ({
          data: { archive_download_url: "https://api.github.local/art/42" },
        }),
      },
      fetchImpl: (async () => new Response(new Uint8Array(tinyBuf), { status: 200 })) as unknown as typeof fetch,
    });
    expect(downloaded).not.toBeNull();
    const parsed = await parseForgeVerifyReportZip(downloaded!, "run_small", 1);
    expect(parsed.analyzeStatus).toBe("passed");
    expect(parsed.round).toBe(1);

    // 真实 Zip-Slip（原样保留 ../，避免 AdmZip.addFile 自行规整）
    const slipBuf = await createRawAdversarialZip([
      { name: "../escape.txt", content: "bad" },
    ]);
    await expect(
      safeReadZipEntries(slipBuf, { maxEntries: 10, maxTotalBytes: 10_000 })
    ).rejects.toThrow(/路径穿越/);

    // 真实反斜杠路径拦截
    const backslashBuf = await createRawAdversarialZip([
      { name: "a\\..\\escape.txt", content: "bad" },
    ]);
    await expect(
      safeReadZipEntries(backslashBuf, { maxEntries: 10, maxTotalBytes: 10_000 })
    ).rejects.toThrow(/非法路径/);

    // 真实符号链接条目拦截
    const symBuf = await createRawAdversarialZip([
      { name: "link.txt", content: "/etc/passwd", externalAttr: (0o120777 << 16) >>> 0 },
    ]);
    await expect(
      safeReadZipEntries(symBuf, { maxEntries: 10, maxTotalBytes: 10_000 })
    ).rejects.toThrow(/符号链接/);

    // round 0 / round 1 精确关联键不串台
    const runs = [
      { id: 1001, display_title: "forge-verify run_abc-r0" },
      { id: 1002, display_title: "forge-verify run_abc-r1" },
    ];
    expect(findForgeVerifyRun(runs, "run_abc", 1)?.id).toBe(1002);
    expect(findForgeVerifyRun([runs[0]!], "run_abc", 1)).toBeUndefined();

    // machine analyze 输出提取报错 featureId
    expect(
      extractFailingFeatureIdsFromMachineAnalyze([
        "WARNING|STATIC_WARNING|UNUSED|/tmp/flutter-app/lib/core/app.dart|1|1|1|unused",
        "ERROR|COMPILE_TIME_ERROR|UNDEFINED|/tmp/flutter-app/lib/features/custom/timer_flow/timer_flow_page.dart|12|5|3|undefined",
      ])
    ).toEqual(["timer_flow"]);
  });
});

describe("Phase 3B End-to-End 4-Step Async Pipeline (retry memoization, remote repair, timeout/cancel fallback, cache hit, exact 1x billing)", () => {
  it("runs remote-gha round 0 failure -> targeted 1-round repair -> round 1 pass -> full artifacts + cache + exact 1x billing + candidate cleanup, and hits cache with 0 LLM calls on next run", async () => {
    const spec = makeFitnessSpec("async_e2e", "力量异步测试");
    state.projects.set("p_async", {
      id: "p_async",
      title: "力量异步测试",
      owner_id: "u_async",
      workspace_id: null,
      idea: "力量举助手",
      final_report: null,
      spec_override: spec,
    });
    state.userQuotas.set("u_async", {
      tier: "free",
      codegen_used: 0,
      codegen_limit: 10,
      projects_used: 1,
      projects_limit: 3,
    });
    const t0 = nextIsoTimestamp();
    state.runs.set("run_e2e_1", {
      id: "run_e2e_1",
      project_id: "p_async",
      target: "flutter",
      status: "queued",
      artifact_path: null,
      log: null,
      spec_source: null,
      metadata: {
        executionMode: "inngest",
        inngestEventId: "evt_e2e_1",
        billingEntitlement: { workspaceId: null, ownerId: "u_async" },
      },
      created_at: t0,
      updated_at: t0,
    });

    const { map: storageMap, cacheAdapter, stageAdapter } = makeMemoryStorage();
    const writtenArtifacts = new Map<string, Buffer>();

    let llmPlanCalls = 0;
    let llmGenCalls = 0;
    let llmRepairCalls = 0;
    const llmCaller = async ({ systemPrompt, userPrompt }: { systemPrompt: string; userPrompt: string }) => {
      if (systemPrompt.includes("Planner")) {
        llmPlanCalls++;
        return {
          content: JSON.stringify({
            flowDecisions: [
              { flowId: "calc_flow", disposition: "planned_for_forge", reason: "计算器", featureId: "rm_calc" },
              { flowId: "timer_flow", disposition: "planned_for_forge", reason: "计时器", featureId: "rest_timer" },
            ],
            features: [
              { featureId: "rm_calc", sourceFlowId: "calc_flow", title: "1RM 估算", summary: "估算 1RM", icon: "Icons.calculate_outlined", entryPoint: "dashboard_card" },
              { featureId: "rest_timer", sourceFlowId: "timer_flow", title: "组间计时", summary: "倒计时", icon: "Icons.timer_outlined", entryPoint: "dashboard_card" },
            ],
          }),
          model: "test-model",
          usage: { promptTokens: 50, completionTokens: 50, totalTokens: 100 },
          finishReason: "stop",
        };
      }
      if (systemPrompt.includes("修复")) {
        llmRepairCalls++;
        return {
          content: JSON.stringify({
            files: [
              {
                relativePath: "lib/features/custom/rest_timer/rest_timer_page.dart",
                content: validDartPage("CustomRestTimerPage", "修复后组间计时"),
              },
            ],
          }),
          model: "test-model",
          usage: { promptTokens: 50, completionTokens: 50, totalTokens: 100 },
          finishReason: "stop",
        };
      }
      llmGenCalls++;
      // 模拟第 2 个功能首次瞬态失败（验证重试时第 1 个功能不重烧 LLM）
      if (userPrompt.includes("rest_timer") && llmGenCalls === 2) {
        throw new Error("DeepSeek 429 transient");
      }
      const isCalc = userPrompt.includes("rm_calc");
      return {
        content: JSON.stringify({
          files: [
            {
              relativePath: isCalc
                ? "lib/features/custom/rm_calc/rm_calc_page.dart"
                : "lib/features/custom/rest_timer/rest_timer_page.dart",
              content: validDartPage(
                isCalc ? "CustomRmCalcPage" : "CustomRestTimerPage",
                isCalc ? "1RM 估算" : "组间计时"
              ),
            },
          ],
        }),
        model: "test-model",
        usage: { promptTokens: 50, completionTokens: 50, totalTokens: 100 },
        finishReason: "stop",
      };
    };

    const ghaTriggers: Array<{ round: number; runId: string }> = [];
    const ghaClient: ForgeGhaClient = {
      trigger: async ({ runId, round }) => {
        ghaTriggers.push({ round, runId });
        return { workflowRunId: 5000 + round, htmlUrl: `https://github.local/runs/${5000 + round}` };
      },
      poll: async () => ({ status: "completed", conclusion: "success", htmlUrl: "https://github.local/runs" }),
      cancel: async () => {},
      downloadReport: async (_wfId, runId, round) =>
        round === 0
          ? {
              runId,
              round: 0,
              analyzeStatus: "failed",
              analyzeOutput: "ERROR|COMPILE_TIME_ERROR|X|/tmp/flutter-app/lib/features/custom/rest_timer/rest_timer_page.dart|10|1|1|bad",
              errorLines: ["ERROR|COMPILE_TIME_ERROR|X|/tmp/flutter-app/lib/features/custom/rest_timer/rest_timer_page.dart|10|1|1|bad"],
              webBuildStatus: "skipped",
            }
          : {
              runId,
              round: 1,
              analyzeStatus: "passed",
              analyzeOutput: "No issues found",
              errorLines: [],
              webBuildStatus: "passed",
            },
      downloadWebBuildZip: async () => null,
    };

    const packager = async (pIn: Parameters<typeof import("@/lib/codegen/flutter-post-package").packageFlutterArtifactsAndMeta>[0]) => {
      const { packageFlutterArtifactsAndMeta } = await import("@/lib/codegen/flutter-post-package");
      return packageFlutterArtifactsAndMeta({
        ...pIn,
        artifactWriter: async (rId, name, buf) => {
          const rel = `${rId}/${name}`;
          writtenArtifacts.set(rel, Buffer.from(buf));
          return { relativePath: rel, storageUploaded: true };
        },
        previewWriter: async (rId, html) => {
          const rel = `${rId}/preview/index.html`;
          writtenArtifacts.set(rel, Buffer.from(html, "utf8"));
          return rel;
        },
        verifier: async (artPath) => ({
          ok: writtenArtifacts.has(artPath),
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
          dartAnalyze: "passed",
          errors: [],
        }),
      });
    };

    const harness = createMemoizingStepHarness();
    const deps = {
      forgeEnabled: () => true,
      resolveBackend: () => "remote-gha" as const,
      maxRemoteRepairRounds: 1,
      pollMaxRounds: 3,
      buildWebOnRemote: false,
      llmCaller,
      cacheStorage: cacheAdapter,
      stageStorage: stageAdapter,
      ghaClient,
      packager,
      afterCompleteHook: async () => {},
    };

    // 第 1 次执行在 feature #2 抛瞬态 429
    await expect(
      runFlutterAsyncPipeline({ projectId: "p_async", runId: "run_e2e_1", userId: "u_async", step: harness.step, deps })
    ).rejects.toThrow("429");
    expect(llmPlanCalls).toBe(1);
    expect(llmGenCalls).toBe(2);

    // 模拟记账步首次 DB 抖动抛错（验证 Step 4a 完成后不死锁，重试后精确补账 1 次）
    state.rpcError = { message: "transient db timeout" };
    await expect(
      runFlutterAsyncPipeline({ projectId: "p_async", runId: "run_e2e_1", userId: "u_async", step: harness.step, deps })
    ).rejects.toThrow("transient db timeout");

    // Step 1 与 feature #1 已被 memoize，绝不重复调用 LLM；且状态已 completed 等待补账
    expect(llmPlanCalls).toBe(1);
    expect(llmGenCalls).toBe(3); // 仅重跑了 feature #2 一次
    expect(llmRepairCalls).toBe(1); // 仅针对报错的 rest_timer 修了 1 次
    expect(ghaTriggers.map((t) => t.round)).toEqual([0, 1]);
    expect(state.runs.get("run_e2e_1")?.status).toBe("completed");
    expect(state.runs.get("run_e2e_1")?.metadata?.usageRecorded).toBeUndefined();

    // 恢复 DB 再次重放（同时清除 Step 4a memo 以专门验证 completeCodegenRunWithLock 重试容忍 completed！）
    state.rpcError = null;
    harness.memo.delete("complete-run-atomic");
    const done = await runFlutterAsyncPipeline({
      projectId: "p_async",
      runId: "run_e2e_1",
      userId: "u_async",
      step: harness.step,
      deps,
    });

    expect(done.billed).toBe(true);
    expect(state.userQuotas.get("u_async")?.codegen_used).toBe(1);
    // 候选包必须已销毁，令短链即刻 404
    expect(storageMap.has("run_e2e_1/forge/candidate-flutter.zip")).toBe(false);
    // 全量孪生产物齐备（含 backend-api.zip、sql、preview）
    expect(writtenArtifacts.has("run_e2e_1/async_e2e-flutter.zip")).toBe(true);
    expect(writtenArtifacts.has("run_e2e_1/async_e2e-backend-api.zip")).toBe(true);
    expect(writtenArtifacts.has("run_e2e_1/supabase_migration.sql")).toBe(true);
    expect(writtenArtifacts.has("run_e2e_1/preview/index.html")).toBe(true);

    // 即使人工清掉 record-billing-once memo 重放一次，也绝不重复扣费！
    harness.memo.delete("record-billing-once");
    const replay = await runFlutterAsyncPipeline({
      projectId: "p_async",
      runId: "run_e2e_1",
      userId: "u_async",
      step: harness.step,
      deps,
    });
    expect(replay.billed).toBe(false);
    expect(state.userQuotas.get("u_async")?.codegen_used).toBe(1);

    // 第 2 次同项目运行必须命中项目缓存：0 次 LLM 调用、0 次 GHA 派发！
    const t2 = nextIsoTimestamp();
    state.runs.set("run_e2e_2", {
      id: "run_e2e_2",
      project_id: "p_async",
      target: "flutter",
      status: "queued",
      artifact_path: null,
      log: null,
      spec_source: null,
      metadata: { billingEntitlement: { workspaceId: null, ownerId: "u_async" } },
      created_at: t2,
      updated_at: t2,
    });
    const harness2 = createMemoizingStepHarness();
    const callsBeforeCacheRun = llmPlanCalls + llmGenCalls + llmRepairCalls;
    const triggersBeforeCacheRun = ghaTriggers.length;
    await runFlutterAsyncPipeline({
      projectId: "p_async",
      runId: "run_e2e_2",
      userId: "u_async",
      step: harness2.step,
      deps,
    });
    expect(llmPlanCalls + llmGenCalls + llmRepairCalls).toBe(callsBeforeCacheRun);
    expect(ghaTriggers.length).toBe(triggersBeforeCacheRun);
    expect(
      (state.runs.get("run_e2e_2")?.metadata?.featureForge as { cacheHit?: boolean } | undefined)?.cacheHit
    ).toBe(true);
  });

  it("cancels remote GHA, deletes candidate zip, and falls back to clean skeleton on poll timeout without polluting cache; also aborts cleanly on mid-poll cancelRequested", async () => {
    const spec = makeFitnessSpec("timeout_app", "超时回退测试");
    state.projects.set("p_to", {
      id: "p_to",
      title: "超时回退测试",
      owner_id: "u_to",
      workspace_id: null,
      idea: "超时测试",
      final_report: null,
      spec_override: spec,
    });
    const t0 = nextIsoTimestamp();
    state.runs.set("run_to", {
      id: "run_to",
      project_id: "p_to",
      target: "flutter",
      status: "queued",
      artifact_path: null,
      log: null,
      spec_source: null,
      metadata: { billingEntitlement: { workspaceId: null, ownerId: "u_to" } },
      created_at: t0,
      updated_at: t0,
    });

    const { map: storageMap, cacheAdapter, stageAdapter } = makeMemoryStorage();
    const cancelledWfIds: number[] = [];
    const ghaClient: ForgeGhaClient = {
      trigger: async () => ({ workflowRunId: 7777, htmlUrl: "https://github.local/runs/7777" }),
      poll: async () => ({ status: "in_progress", conclusion: null, htmlUrl: "https://github.local/runs/7777" }),
      cancel: async (wfId) => {
        cancelledWfIds.push(wfId);
      },
      downloadReport: async () => {
        throw new Error("should not download on timeout");
      },
      downloadWebBuildZip: async () => null,
    };

    const llmCaller = async ({ systemPrompt }: { systemPrompt: string }) => ({
      content: systemPrompt.includes("Planner")
        ? JSON.stringify({
            flowDecisions: [{ flowId: "calc_flow", disposition: "planned_for_forge", reason: "计算器", featureId: "rm_calc" }],
            features: [{ featureId: "rm_calc", sourceFlowId: "calc_flow", title: "1RM", summary: "估算", icon: "Icons.calculate_outlined", entryPoint: "dashboard_card" }],
          })
        : JSON.stringify({
            files: [{ relativePath: "lib/features/custom/rm_calc/rm_calc_page.dart", content: validDartPage("CustomRmCalcPage", "1RM") }],
          }),
      model: "test-model",
      usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
      finishReason: "stop",
    });

    const packager = async (pIn: Parameters<typeof import("@/lib/codegen/flutter-post-package").packageFlutterArtifactsAndMeta>[0]) => {
      const { packageFlutterArtifactsAndMeta } = await import("@/lib/codegen/flutter-post-package");
      return packageFlutterArtifactsAndMeta({
        ...pIn,
        artifactWriter: async (rId, name) => ({ relativePath: `${rId}/${name}`, storageUploaded: true }),
        previewWriter: async (rId) => `${rId}/preview/index.html`,
        verifier: async () => ({
          ok: true, target: "flutter", fileCount: 20, hasPubspec: true, hasRouter: true, hasAuth: true, hasSql: true,
          hasAppJson: false, hasProjectConfig: false, hasWechatPages: false, hasHarmonyMainPages: false, hasHarmonyEntry: false, hasHarmonyEtsPages: false,
          dartAnalyze: "skipped", errors: [],
        }),
      });
    };

    // 1. 轮询超时 → 取消远端 GHA + 删候选包 + 保底交付干净骨架 + 不写脏缓存
    const h1 = createMemoizingStepHarness();
    await runFlutterAsyncPipeline({
      projectId: "p_to",
      runId: "run_to",
      userId: "u_to",
      step: h1.step,
      deps: {
        forgeEnabled: () => true,
        resolveBackend: () => "remote-gha",
        pollMaxRounds: 2,
        buildWebOnRemote: false,
        llmCaller,
        cacheStorage: cacheAdapter,
        stageStorage: stageAdapter,
        ghaClient,
        packager,
        afterCompleteHook: async () => {},
      },
    });
    expect(cancelledWfIds).toContain(7777);
    expect(storageMap.has("run_to/forge/candidate-flutter.zip")).toBe(false);
    expect([...storageMap.keys()].some((k) => k.startsWith("forge-cache/"))).toBe(false);
    expect(state.runs.get("run_to")?.status).toBe("completed");
    expect(
      (state.runs.get("run_to")?.metadata?.featureForge as { status?: string } | undefined)?.status
    ).toBe("all_dropped");

    // 2. 轮询期间用户点取消 → 立即取消 GHA + 删候选包 + 标 failed + 0 扣费
    const t1 = nextIsoTimestamp();
    state.runs.set("run_cancel_poll", {
      id: "run_cancel_poll",
      project_id: "p_to",
      target: "flutter",
      status: "queued",
      artifact_path: null,
      log: null,
      spec_source: null,
      metadata: { billingEntitlement: { workspaceId: null, ownerId: "u_cancel" } },
      created_at: t1,
      updated_at: t1,
    });
    const cancelledMidPoll: number[] = [];
    let pollCalls = 0;
    const h2 = createMemoizingStepHarness();
    await expect(
      runFlutterAsyncPipeline({
        projectId: "p_to",
        runId: "run_cancel_poll",
        userId: "u_cancel",
        step: h2.step,
        deps: {
          forgeEnabled: () => true,
          resolveBackend: () => "remote-gha",
          pollMaxRounds: 5,
          buildWebOnRemote: false,
          llmCaller,
          cacheStorage: cacheAdapter,
          stageStorage: stageAdapter,
          ghaClient: {
            ...ghaClient,
            trigger: async () => ({ workflowRunId: 8888, htmlUrl: "https://github.local/runs/8888" }),
            poll: async () => {
              pollCalls++;
              if (pollCalls === 1) {
                const cur = state.runs.get("run_cancel_poll")!;
                state.runs.set("run_cancel_poll", {
                  ...cur,
                  metadata: { ...(cur.metadata ?? {}), cancelRequested: true },
                  updated_at: nextIsoTimestamp(),
                });
              }
              return { status: "in_progress", conclusion: null, htmlUrl: "" };
            },
            cancel: async (wfId) => {
              cancelledMidPoll.push(wfId);
            },
          },
          packager,
        },
      })
    ).rejects.toBeInstanceOf(NonRetriableError);

    expect(cancelledMidPoll).toContain(8888);
    expect(storageMap.has("run_cancel_poll/forge/candidate-flutter.zip")).toBe(false);
    expect(state.runs.get("run_cancel_poll")?.status).toBe("failed");
    expect(state.userQuotas.get("u_cancel")).toBeUndefined();
  });
});

describe("Phase 3B P3B-5: Stale queued differentiation, cross-project active quota, re-entry before 402, path guard & frontend hooks", () => {
  it("protects Inngest-dispatched queued runs up to 10m while still cleaning undispatched queued runs after 90s", async () => {
    const now = Date.now();
    const twoMinAgo = new Date(now - 2 * 60 * 1000).toISOString();
    const elevenMinAgo = new Date(now - 11 * 60 * 1000).toISOString();

    state.runs.set("q_dispatched_2m", {
      id: "q_dispatched_2m",
      project_id: "p1",
      target: "flutter",
      status: "queued",
      artifact_path: null,
      log: null,
      spec_source: null,
      metadata: { inngestEventId: "evt_legit" },
      created_at: twoMinAgo,
      updated_at: twoMinAgo,
    });
    state.runs.set("q_orphan_2m", {
      id: "q_orphan_2m",
      project_id: "p1",
      target: "wechat",
      status: "queued",
      artifact_path: null,
      log: null,
      spec_source: null,
      metadata: null,
      created_at: twoMinAgo,
      updated_at: twoMinAgo,
    });
    state.runs.set("q_dispatched_11m", {
      id: "q_dispatched_11m",
      project_id: "p1",
      target: "harmony",
      status: "queued",
      artifact_path: null,
      log: null,
      spec_source: null,
      metadata: { inngestEventId: "evt_stuck" },
      created_at: elevenMinAgo,
      updated_at: elevenMinAgo,
    });

    expect(CODEGEN_QUEUED_DISPATCHED_STALE_MS).toBe(10 * 60 * 1000);
    const { cleaned } = await cleanupStaleCodegenRuns({ projectId: "p1" });
    expect(cleaned).not.toContain("q_dispatched_2m");
    expect(cleaned).toContain("q_orphan_2m");
    expect(cleaned).toContain("q_dispatched_11m");
    expect(state.runs.get("q_dispatched_2m")?.status).toBe("queued");
  });

  it("blocks cross-project concurrent free quota bypass while allowing active-run re-entry (202) without false 402", async () => {
    state.projects.set("p_a", {
      id: "p_a", title: "项目A", owner_id: "u_free", workspace_id: null, idea: null, final_report: null, spec_override: null,
    });
    state.projects.set("p_b", {
      id: "p_b", title: "项目B", owner_id: "u_free", workspace_id: null, idea: null, final_report: null, spec_override: null,
    });
    state.userQuotas.set("u_free", {
      tier: "free", codegen_used: 9, codegen_limit: 10, projects_used: 2, projects_limit: 3,
    });
    const now = nextIsoTimestamp();
    state.runs.set("run_active_a", {
      id: "run_active_a",
      project_id: "p_a",
      target: "flutter",
      status: "queued",
      artifact_path: null,
      log: null,
      spec_source: null,
      metadata: { executionMode: "inngest", inngestEventId: "evt_a" },
      created_at: now,
      updated_at: now,
    });

    // 跨项目并发绕过被拦截（已用 9 + 项目 A 进行中 1 = 10/10）
    const entB = await checkProjectCodegenEntitlement("p_b", 1);
    expect(entB.allowed).toBe(false);
    expect(entB.activeRuns).toBe(1);

    // 同一项目 A 重入 POST /codegen/flutter：必须直接 202 返回活跃 run，绝不误弹 402！
    const { POST: flutterPost } = await import("@/app/api/projects/[id]/codegen/flutter/route");
    const resReentry = await flutterPost(
      new NextRequest("http://localhost/api/projects/p_a/codegen/flutter", { method: "POST" }),
      { params: { id: "p_a" } }
    );
    expect(resReentry.status).toBe(202);
    const reentryBody = await resReentry.json();
    expect(reentryBody.runId).toBe("run_active_a");

    // 跨项目 B 发 POST /codegen/flutter：因无活跃 run 且额度已满（9+1/10），返回 402
    const resBlockedB = await flutterPost(
      new NextRequest("http://localhost/api/projects/p_b/codegen/flutter", { method: "POST" }),
      { params: { id: "p_b" } }
    );
    expect(resBlockedB.status).toBe(402);

    // generate-all 仅当全部 targets 活跃时免检 402；部分新建仍按需新建数量校验（此处缺 wechat -> 402）
    const { POST: genAllPost } = await import("@/app/api/projects/[id]/codegen/generate-all/route");
    const resAllActive = await genAllPost(
      new NextRequest("http://localhost/api/projects/p_a/codegen/generate-all", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ targets: ["flutter"] }),
      }),
      { params: { id: "p_a" } }
    );
    expect(resAllActive.status).toBe(202);

    const resPartialNew = await genAllPost(
      new NextRequest("http://localhost/api/projects/p_a/codegen/generate-all", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ targets: ["flutter", "wechat"] }),
      }),
      { params: { id: "p_a" } }
    );
    expect(resPartialNew.status).toBe(402);
  });

  it("tightens resolveArtifactPath against sibling-prefix traversal and verifies frontend async polling timeout & callbacks", async () => {
    expect(() => resolveArtifactPath("../app-factory-artifacts-evil/pwn.zip")).toThrow(/非法 artifact 路径/);
    expect(() => resolveArtifactPath("run1\\evil.zip")).toThrow(/非法 artifact 路径/);
    expect(() => resolveArtifactPath("run1\0.zip")).toThrow(/非法 artifact 路径/);

    const runsHookSrc = await fs.readFile(
      path.join(process.cwd(), "components", "hooks", "useCodegenRuns.ts"),
      "utf8"
    );
    expect(runsHookSrc).toContain("25 * 60 * 1000");

    const actionsSrc = await fs.readFile(
      path.join(process.cwd(), "components", "CodegenPanel", "useCodegenActions.ts"),
      "utf8"
    );
    expect(actionsSrc).toContain("startPolling(data.runId as string, (doneRun) =>");
    expect(actionsSrc).toContain("已转入后台异步生成");
  });
});

describe("Phase 3B R6 adversarial regressions (zombie cleanup, SQL rollback purity, report identity & zip-bomb & repair fallback, atomic enqueue)", () => {
  it("R6-1: cleans stale zombie queued runs in findActiveCodegenRuns and cross-project entitlement so zombies neither trap re-entry nor freeze sibling projects", async () => {
    process.env.CODEGEN_ASYNC_INNGEST_ENABLED = "1";
    process.env.INNGEST_EVENT_KEY = "test_event_key";
    process.env.INNGEST_SIGNING_KEY = "test_signing_key";

    state.projects.set("p_stale_a", {
      id: "p_stale_a",
      title: "僵尸项目A",
      owner_id: "u_r6_free",
      workspace_id: null,
      idea: null,
      final_report: null,
      spec_override: null,
    });
    state.projects.set("p_fresh_b", {
      id: "p_fresh_b",
      title: "干净项目B",
      owner_id: "u_r6_free",
      workspace_id: null,
      idea: null,
      final_report: null,
      spec_override: null,
    });
    state.userQuotas.set("u_r6_free", {
      tier: "free",
      codegen_used: 9,
      codegen_limit: 10,
      projects_used: 2,
      projects_limit: 3,
    });

    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    state.runs.set("run_zombie_2h", {
      id: "run_zombie_2h",
      project_id: "p_stale_a",
      target: "flutter",
      status: "queued",
      artifact_path: null,
      log: null,
      spec_source: null,
      metadata: null,
      created_at: twoHoursAgo,
      updated_at: twoHoursAgo,
    });

    // [PROBE R6-1b] 跨项目配额校验必须先批量清理项目 A 的 2 小时僵尸任务，不得永久冻死项目 B
    const entB = await checkProjectCodegenEntitlement("p_fresh_b", 1);
    expect(entB.allowed).toBe(true);
    expect(entB.activeRuns).toBe(0);
    expect(state.runs.get("run_zombie_2h")?.status).toBe("failed");

    // 重新塞回一条 2 小时未派发僵尸任务，测同项目 POST /codegen/flutter
    state.runs.set("run_zombie_2h_re", {
      id: "run_zombie_2h_re",
      project_id: "p_stale_a",
      target: "flutter",
      status: "queued",
      artifact_path: null,
      log: null,
      spec_source: null,
      metadata: null,
      created_at: twoHoursAgo,
      updated_at: twoHoursAgo,
    });

    // [PROBE R6-1a] 同项目请求必须先清理僵尸并创建全新 run，绝不短路返回僵尸 runId
    const { POST: flutterPost } = await import("@/app/api/projects/[id]/codegen/flutter/route");
    const res = await flutterPost(
      new NextRequest("http://localhost/api/projects/p_stale_a/codegen/flutter", {
        method: "POST",
      }),
      { params: { id: "p_stale_a" } }
    );
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.runId).toBeTruthy();
    expect(body.runId).not.toBe("run_zombie_2h_re");
    expect(state.runs.get("run_zombie_2h_re")?.status).toBe("failed");
    expect(state.runs.get(body.runId)?.status).toBe("queued");
  });

  it("R6-2: prevents dropped custom features from leaking custom tables into 001_create_tables.sql and triggers whole-project final analyze rollback", async () => {
    process.env.CODEGEN_FEATURE_FORGE_ENABLED = "1";
    const spec = makeFitnessSpec("sql_purity_app", "SQL纯净验证");
    const mem = makeMemoryStorage();

    // 先验证 syncCustomEntitiesDdl(..., []) 幂等还原能力（先写入幽灵表，再以空数组还原）
    const gen = await generateFlutterProject(spec, { keepOutput: true });
    tempDirs.push(path.dirname(gen.outputDir));
    const ghostItem = {
      featureId: "leak_feat",
      sourceFlowId: "calc_flow",
      title: "自定义幽灵表功能",
      summary: "带额外实体的测试功能",
      routePath: "/custom/leak_feat",
      entryWidgetClass: "CustomLeakFeatPage",
      entryFile: "lib/features/custom/leak_feat/leak_feat_page.dart",
      icon: "Icons.fitness_center_outlined",
      entryPoint: "dashboard_card" as const,
      extraEntities: [
        {
          name: "custom_ghost_records",
          public: false,
          fields: [{ name: "title", type: "string" as const, required: true }],
        },
      ],
    };
    const writtenGhost = await syncCustomEntitiesDdl(gen.outputDir, spec, [ghostItem]);
    expect(writtenGhost.addedTables).toContain("custom_ghost_records");
    expect(writtenGhost.fullSql).toContain("custom_ghost_records");

    const restored = await syncCustomEntitiesDdl(gen.outputDir, spec, []);
    expect(restored.addedTables).toEqual([]);
    const diskSqlAfterRestore = await fs.readFile(
      path.join(gen.outputDir, "supabase", "migrations", "001_create_tables.sql"),
      "utf8"
    );
    expect(diskSqlAfterRestore).not.toContain("custom_ghost_records");

    // [PROBE R6-2a] 异步流水线 local 分支：带 extraEntities 的功能编译失败被丢弃，最终产物 ZIP 与上传 SQL 均不得泄漏幽灵表
    state.projects.set("p_r6_2a", {
      id: "p_r6_2a",
      title: "SQL防泄漏项目",
      owner_id: "u_r6_2",
      workspace_id: null,
      idea: null,
      final_report: null,
      spec_override: spec,
    });
    const now = nextIsoTimestamp();
    state.runs.set("run_r6_2a", {
      id: "run_r6_2a",
      project_id: "p_r6_2a",
      target: "flutter",
      status: "queued",
      artifact_path: null,
      log: null,
      spec_source: null,
      metadata: { executionMode: "inngest", billingEntitlement: { workspaceId: null, ownerId: "u_r6_2" } },
      created_at: now,
      updated_at: now,
    });

    const llmCaller = async ({ systemPrompt }: { systemPrompt: string; userPrompt: string }) => {
      if (systemPrompt.includes("Planner")) {
        return {
          content: JSON.stringify({
            flowDecisions: [
              { flowId: "calc_flow", disposition: "planned_for_forge", reason: "定制功能", featureId: "leak_feat" },
              { flowId: "timer_flow", disposition: "covered_by_template", reason: "已覆盖" },
            ],
            features: [
              {
                featureId: "leak_feat",
                sourceFlowId: "calc_flow",
                title: "自定义幽灵表功能",
                summary: "带额外实体的测试功能",
                icon: "Icons.fitness_center_outlined",
                entryPoint: "dashboard_card",
                extraEntities: ghostItem.extraEntities,
              },
            ],
          }),
          model: "test-model",
          usage: { promptTokens: 50, completionTokens: 50, totalTokens: 100 },
          finishReason: "stop",
        };
      }
      return {
        content: JSON.stringify({
          files: [
            {
              relativePath: "lib/features/custom/leak_feat/leak_feat_page.dart",
              content: validDartPage("CustomLeakFeatPage", "幽灵功能"),
            },
          ],
        }),
        model: "test-model",
        usage: { promptTokens: 50, completionTokens: 50, totalTokens: 100 },
        finishReason: "stop",
      };
    };

    const writtenArtifacts2a = new Map<string, Buffer>();
    const makeRealPackager =
      (bucket: Map<string, Buffer>) =>
      async (
        pIn: Parameters<
          typeof import("@/lib/codegen/flutter-post-package").packageFlutterArtifactsAndMeta
        >[0]
      ) => {
        const { packageFlutterArtifactsAndMeta } = await import(
          "@/lib/codegen/flutter-post-package"
        );
        return packageFlutterArtifactsAndMeta({
          ...pIn,
          artifactWriter: async (rId, name, buf) => {
            const rel = `${rId}/${name}`;
            bucket.set(rel, Buffer.from(buf));
            return { relativePath: rel, storageUploaded: true };
          },
          previewWriter: async (rId, html) => {
            const rel = `${rId}/preview/index.html`;
            bucket.set(rel, Buffer.from(html, "utf8"));
            return rel;
          },
          verifier: async (artPath) => ({
            ok: bucket.has(artPath),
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
            dartAnalyze: "passed",
            errors: [],
          }),
        });
      };

    let analyzerCalls = 0;
    const { step: step2a } = createMemoizingStepHarness();
    await runFlutterAsyncPipeline({
      projectId: "p_r6_2a",
      runId: "run_r6_2a",
      userId: "u_r6_2",
      step: step2a,
      deps: {
        forgeEnabled: () => true,
        resolveBackend: () => "local" as const,
        cacheStorage: mem.cacheAdapter,
        stageStorage: mem.stageAdapter,
        llmCaller,
        localAnalyzer: async () => {
          analyzerCalls += 1;
          // 第 1 次基线通过；后续针对 leak_feat 的试编译均失败
          if (analyzerCalls === 1) return { status: "passed", output: "" };
          return { status: "failed", output: "ERROR|COMPILE|leak_feat_page.dart|1|1|1|bad" };
        },
        packager: makeRealPackager(writtenArtifacts2a),
        afterCompleteHook: async () => {},
      },
    });

    const uploadedSql2a = writtenArtifacts2a.get("run_r6_2a/supabase_migration.sql")?.toString("utf8") ?? "";
    expect(uploadedSql2a.length).toBeGreaterThan(20);
    expect(uploadedSql2a).not.toContain("custom_ghost_records");
    const zipBuf2a = writtenArtifacts2a.get("run_r6_2a/sql_purity_app-flutter.zip");
    expect(zipBuf2a).toBeDefined();
    const zipSqlEntry2a = new AdmZip(zipBuf2a!)
      .getEntries()
      .find((e) => e.entryName.endsWith("supabase/migrations/001_create_tables.sql"));
    expect(zipSqlEntry2a).toBeDefined();
    expect(zipSqlEntry2a!.getData().toString("utf8")).not.toContain("custom_ghost_records");

    const run2aMeta = (state.runs.get("run_r6_2a")?.metadata as Record<string, unknown>)
      .featureForge as Record<string, unknown>;
    expect(run2aMeta.status).toBe("all_dropped");
    expect(run2aMeta.addedTables).toEqual([]);

    // [PROBE R6-2b] 单功能试编译通过但整工程终检失败时，必须全部回滚且不写入幽灵表
    state.runs.set("run_r6_2b", {
      id: "run_r6_2b",
      project_id: "p_r6_2a",
      target: "flutter",
      status: "queued",
      artifact_path: null,
      log: null,
      spec_source: null,
      metadata: { executionMode: "inngest", billingEntitlement: { workspaceId: null, ownerId: "u_r6_2" } },
      created_at: now,
      updated_at: now,
    });
    let finalCheckCalls = 0;
    const writtenArtifacts2b = new Map<string, Buffer>();
    const { step: step2b } = createMemoizingStepHarness();
    await runFlutterAsyncPipeline({
      projectId: "p_r6_2a",
      runId: "run_r6_2b",
      userId: "u_r6_2",
      step: step2b,
      deps: {
        forgeEnabled: () => true,
        resolveBackend: () => "local" as const,
        cacheStorage: mem.cacheAdapter,
        stageStorage: mem.stageAdapter,
        llmCaller,
        localAnalyzer: async () => {
          finalCheckCalls += 1;
          // 1: 基线过, 2: 单功能试编译过, 3: 整工程终检失败
          if (finalCheckCalls <= 2) return { status: "passed", output: "" };
          return { status: "failed", output: "ERROR|FINAL|whole project conflict" };
        },
        packager: makeRealPackager(writtenArtifacts2b),
        afterCompleteHook: async () => {},
      },
    });
    expect(finalCheckCalls).toBe(3);
    const uploadedSql2b = writtenArtifacts2b.get("run_r6_2b/supabase_migration.sql")?.toString("utf8") ?? "";
    expect(uploadedSql2b).not.toContain("custom_ghost_records");
    const run2bMeta = (state.runs.get("run_r6_2b")?.metadata as Record<string, unknown>)
      .featureForge as Record<string, unknown>;
    expect(run2bMeta.status).toBe("all_dropped");
  });

  it("R6-3: rejects spoofed runId/round in verify-report.json, blocks zip-bomb before OOM in TS & live Python extractor, and falls back on empty webBuildError", async () => {
    // [PROBE R6-3a] 报告内 runId 或 round 与期望不符必须直接抛错拒绝
    const spoofRunZip = new AdmZip();
    spoofRunZip.addFile(
      "verify-report.json",
      Buffer.from(
        JSON.stringify({
          runId: "wrong_other_run",
          round: 1,
          analyzeStatus: "passed",
          analyzeOutput: "",
          errorLines: [],
          webBuildStatus: "passed",
        }),
        "utf8"
      )
    );
    await expect(
      parseForgeVerifyReportZip(spoofRunZip.toBuffer(), "expected_run_999", 1)
    ).rejects.toThrow(/runId 不匹配/);

    const spoofRoundZip = new AdmZip();
    spoofRoundZip.addFile(
      "verify-report.json",
      Buffer.from(
        JSON.stringify({
          runId: "expected_run_999",
          round: 0,
          analyzeStatus: "passed",
          analyzeOutput: "",
          errorLines: [],
          webBuildStatus: "passed",
        }),
        "utf8"
      )
    );
    await expect(
      parseForgeVerifyReportZip(spoofRoundZip.toBuffer(), "expected_run_999", 1)
    ).rejects.toThrow(/round 不匹配/);

    // [PROBE R6-3b] 高压缩比单文件炸弹：TS 解压前先看 header.size 拒收，Python 内嵌脚本同样在限流阈值拒收
    const bombZip = new AdmZip();
    bombZip.addFile("lib/bomb.dart", Buffer.alloc(128 * 1024, "A"));
    const bombBuf = bombZip.toBuffer();
    expect(bombBuf.length).toBeLessThan(2048); // 极小压缩包、巨大声明体积
    await expect(
      safeReadZipEntries(bombBuf, { maxEntries: 10, maxTotalBytes: 4096 })
    ).rejects.toThrow(/声明解压体积超出上限/);

    const forgeYml = await fs.readFile(
      path.join(process.cwd(), ".github", "workflows", "flutter-forge-verify.yml"),
      "utf8"
    );
    const pyMatch = forgeYml.match(/python3 - <<'PY'\n([\s\S]*?)\n\s*PY/);
    expect(pyMatch).not.toBeNull();
    const pyLines = pyMatch![1]!.split("\n");
    const minIndent = Math.min(
      ...pyLines.filter((l) => l.trim().length > 0).map((l) => l.match(/^ */)![0].length)
    );
    const pyCode = pyLines.map((l) => l.slice(minIndent)).join("\n");
    const work = await makeTempDir("py-bomb-");
    const bombPath = path.join(work, "bomb.zip");
    const outDir = path.join(work, "out");
    await fs.mkdir(outDir, { recursive: true });
    await fs.writeFile(bombPath, bombBuf);
    const patchedPy = pyCode
      .replace('"/tmp/candidate.zip"', JSON.stringify(bombPath))
      .replace('"/tmp/flutter-app"', JSON.stringify(outDir))
      .replace("20 * 1024 * 1024", "4096");
    const pyRes = spawnSync("python3", ["-c", patchedPy], { encoding: "utf8" });
    expect(pyRes.status).not.toBe(0);
    expect(pyRes.stderr).toMatch(/体积超限/);

    // [PROBE R6-3c] webBuildStatus=failed 且 webBuildError="" 空串时，修错提示词必须回退到非空 analyzeOutput 信号
    process.env.CODEGEN_FEATURE_FORGE_ENABLED = "1";
    const spec = makeFitnessSpec("web_err_fallback", "空串回退测试");
    const mem = makeMemoryStorage();
    state.projects.set("p_r6_3c", {
      id: "p_r6_3c",
      title: "空串回退测试",
      owner_id: "u_r6_3",
      workspace_id: null,
      idea: null,
      final_report: null,
      spec_override: spec,
    });
    const now = nextIsoTimestamp();
    state.runs.set("run_r6_3c", {
      id: "run_r6_3c",
      project_id: "p_r6_3c",
      target: "flutter",
      status: "queued",
      artifact_path: null,
      log: null,
      spec_source: null,
      metadata: { executionMode: "inngest", billingEntitlement: { workspaceId: null, ownerId: "u_r6_3" } },
      created_at: now,
      updated_at: now,
    });

    const repairPrompts: string[] = [];
    const llmCaller = async ({ systemPrompt, userPrompt }: { systemPrompt: string; userPrompt: string }) => {
      if (systemPrompt.includes("Planner")) {
        return {
          content: JSON.stringify({
            flowDecisions: [
              { flowId: "calc_flow", disposition: "planned_for_forge", reason: "定制功能", featureId: "calc_flow" },
              { flowId: "timer_flow", disposition: "covered_by_template", reason: "已覆盖" },
            ],
            features: [
              {
                featureId: "calc_flow",
                sourceFlowId: "calc_flow",
                title: "1RM 估算器",
                summary: "计算力量",
                icon: "Icons.calculate_outlined",
                entryPoint: "dashboard_card",
              },
            ],
          }),
          model: "test-model",
          usage: { promptTokens: 50, completionTokens: 50, totalTokens: 100 },
          finishReason: "stop",
        };
      }
      if (systemPrompt.includes("修复")) {
        repairPrompts.push(userPrompt);
      }
      return {
        content: JSON.stringify({
          files: [
            {
              relativePath: "lib/features/custom/calc_flow/calc_flow_page.dart",
              content: validDartPage("CustomCalcFlowPage", "力量计算"),
            },
          ],
        }),
        model: "test-model",
        usage: { promptTokens: 50, completionTokens: 50, totalTokens: 100 },
        finishReason: "stop",
      };
    };

    const ghaClient: ForgeGhaClient = {
      trigger: async ({ round }) => ({
        workflowRunId: 5500 + round,
        htmlUrl: `https://gh.local/run/${5500 + round}`,
      }),
      poll: async () => ({ status: "completed", conclusion: "success", htmlUrl: "https://gh.local/run" }),
      cancel: async () => {},
      downloadReport: async (_wfId, runId, round) => {
        if (round === 0) {
          return {
            runId,
            round,
            analyzeStatus: "passed",
            analyzeOutput: "WEB_FALLBACK_SIGNAL_12345",
            errorLines: [],
            webBuildStatus: "failed",
            webBuildError: "",
          };
        }
        return {
          runId,
          round,
          analyzeStatus: "passed",
          analyzeOutput: "",
          errorLines: [],
          webBuildStatus: "passed",
        };
      },
      downloadWebBuildZip: async () => {
        const wz = new AdmZip();
        wz.addFile("index.html", Buffer.from("<html><body>ok</body></html>", "utf8"));
        return wz.toBuffer();
      },
    };

    const { step } = createMemoizingStepHarness();
    await runFlutterAsyncPipeline({
      projectId: "p_r6_3c",
      runId: "run_r6_3c",
      userId: "u_r6_3",
      step,
      deps: {
        forgeEnabled: () => true,
        resolveBackend: () => "remote-gha" as const,
        maxRemoteRepairRounds: 1,
        pollMaxRounds: 3,
        buildWebOnRemote: true,
        cacheStorage: mem.cacheAdapter,
        stageStorage: mem.stageAdapter,
        llmCaller,
        ghaClient,
        packager: async (p) => ({
          artifactPath: `${p.runId}/${p.appName}-flutter.zip`,
          fileName: `${p.appName}-flutter.zip`,
          sqlArtifactPath: `${p.runId}/supabase_migration.sql`,
          previewPath: `${p.runId}/preview/index.html`,
          storageUploaded: true,
          specSource: p.specSource,
          metadata: { featureForge: p.featureForgeMeta, artifactVerified: true },
        }),
        afterCompleteHook: async () => {},
      },
    });

    expect(repairPrompts.length).toBe(1);
    expect(repairPrompts[0]).toContain("WEB_FALLBACK_SIGNAL_12345");
  });

  it("R6-4: atomically persists executionMode/billingEntitlement on INSERT in enqueueCodegenJob, returns fresh metadata, and protects executionMode=inngest runs for 10m", async () => {
    process.env.INNGEST_EVENT_KEY = "test_event_key";
    process.env.INNGEST_SIGNING_KEY = "test_signing_key";

    let metadataAtSendTime: Record<string, unknown> | null = null;
    state.onInngestSend = (evt) => {
      const rid = String(evt.data.runId ?? "");
      metadataAtSendTime = (state.runs.get(rid)?.metadata ?? null) as Record<string, unknown> | null;
    };

    const run = await enqueueCodegenJob({
      projectId: "p_r6_4",
      target: "flutter",
      userId: "u_r6_4",
      entitlement: { workspaceId: "ws_r6_4", ownerId: "u_r6_4" },
    });

    // 断言在 inngest.send 发出之前，DB INSERT 就已原子写入 executionMode 与 billingEntitlement（无竞态窗口）
    expect(metadataAtSendTime).not.toBeNull();
    expect((metadataAtSendTime as unknown as Record<string, unknown>).executionMode).toBe("inngest");
    expect((metadataAtSendTime as unknown as Record<string, unknown>).billingMode).toBe("on_complete");
    expect((metadataAtSendTime as unknown as Record<string, unknown>).billingEntitlement).toEqual({
      workspaceId: "ws_r6_4",
      ownerId: "u_r6_4",
    });

    // 返回对象必须携带最新完整 metadata（含 inngestEventId），绝不返回旧 null 快照
    expect(run.metadata).not.toBeNull();
    expect((run.metadata as Record<string, unknown>).executionMode).toBe("inngest");
    expect((run.metadata as Record<string, unknown>).inngestEventId).toBe("evt_1");

    // 即使 inngestEventId 回写丢失，仅凭原子写入的 executionMode="inngest" 仍受 10 分钟排队窗口保护（5m 不杀，11m 清理）
    const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const elevenMinAgo = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    state.runs.set("run_exec_mode_5m", {
      id: "run_exec_mode_5m",
      project_id: "p_r6_4_stale",
      target: "flutter",
      status: "queued",
      artifact_path: null,
      log: null,
      spec_source: null,
      metadata: { executionMode: "inngest", billingMode: "on_complete" },
      created_at: fiveMinAgo,
      updated_at: fiveMinAgo,
    });
    state.runs.set("run_exec_mode_11m", {
      id: "run_exec_mode_11m",
      project_id: "p_r6_4_stale",
      target: "flutter",
      status: "queued",
      artifact_path: null,
      log: null,
      spec_source: null,
      metadata: { executionMode: "inngest", billingMode: "on_complete" },
      created_at: elevenMinAgo,
      updated_at: elevenMinAgo,
    });

    const res = await cleanupStaleCodegenRuns({ projectId: "p_r6_4_stale" });
    expect(res.cleaned).not.toContain("run_exec_mode_5m");
    expect(res.cleaned).toContain("run_exec_mode_11m");
    expect(state.runs.get("run_exec_mode_5m")?.status).toBe("queued");
    expect(state.runs.get("run_exec_mode_11m")?.status).toBe("failed");
  });
});
