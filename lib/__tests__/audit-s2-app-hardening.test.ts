import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  authEnabled: true,
  apiUser: { id: "u_editor", email: "editor@example.com", user_metadata: { name: "Editor" } } as {
    id: string;
    email?: string;
    user_metadata?: { name?: string };
  } | null,
  projectRow: {
    id: "p1",
    title: "Demo App",
    idea: "做一个专注打卡与目标管理工具，帮助养成日常习惯",
    final_report: null,
    status: "completed",
    owner_id: "u_owner",
    workspace_id: "ws1",
    spec_override: {
      specVersion: "0.2.0",
      appName: "demo_app",
      displayName: "Demo App",
      screens: [{ id: "home", title: "首页", type: "list" }],
      entities: [],
      targets: {
        backend: {
          provider: "supabase",
          projectRef: "srvrealref1234567890",
          url: "https://srvrealref1234567890.supabase.co",
          anonKey: "srv-anon-secret",
          provisionStatus: "ready",
          provisionedAt: "2026-11-28T00:00:00.000Z",
        },
      },
    } as Record<string, unknown> | null,
  },
  updatedProjects: [] as Array<Record<string, unknown>>,
  insertedProjects: [] as Array<Record<string, unknown>>,
  insertedVersions: [] as Array<Record<string, unknown>>,
  insertedAnalytics: [] as Array<Record<string, unknown>>,
  locks: new Map<string, { project_id: string; claimed_at: string; lock_token: string | null }>(),
  userQuotas: new Map<string, Record<string, unknown>>(),
  quotaInsertRace23505Once: false,
  insertProjectFails: false,
  rpcHandler: null as null | ((fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: { code?: string; message: string } | null }>),
  rateLimitTableError: null as { code?: string; message: string } | null,
  refundCalls: [] as Array<[string, string]>,
  rateLimitBucketCalls: [] as Array<{ bucket: string; options: Record<string, unknown> }>,
  rateLimitBucketResult: true,
  marketplaceAuthorId: "u_editor" as string | null,
  marketplaceRegistered: [] as Array<Record<string, unknown>>,
  marketplaceUpdated: [] as Array<Record<string, unknown>>,
  marketplaceDownloads: 0,
  provisionLockSelectError: null as { message: string } | null,
  rateLimitCounterCleanupCutoffs: [] as string[],
}));

vi.mock("@/lib/auth-config", () => ({
  isAuthEnabled: () => state.authEnabled,
}));

vi.mock("@/lib/auth/api-user", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/api-user")>()),
  getApiUser: async () => state.apiUser,
}));

vi.mock("@/lib/auth/require-auth", () => ({
  requireAuth: async () =>
    state.apiUser ? { user: state.apiUser, error: null } : { user: null, error: new Response("401", { status: 401 }) },
}));

vi.mock("@/lib/auth/require-project-access", () => ({
  fetchProjectWithAccess: async () => ({
    ok: true,
    project: { ...state.projectRow },
    user: state.apiUser,
  }),
}));

vi.mock("@/lib/auth/project-write-access", () => ({
  guardProjectWriteAccess: async () => null,
}));

vi.mock("@/lib/app-spec/spec-versions", () => ({
  saveSpecVersion: async (_projectId: string, spec: Record<string, unknown>) => {
    state.insertedVersions.push(spec);
  },
}));

vi.mock("@/lib/supabase/request-client", () => ({
  getSupabaseForUserRequest: async () => ({
    from: (table: string) => ({
      insert: (row: Record<string, unknown>) => {
        if (table === "projects") state.insertedProjects.push(row);
        return {
          select: () => ({
            single: async () => {
              if (state.insertProjectFails) {
                throw new Error("socket hang up");
              }
              return { data: { id: "new-proj", ...row }, error: null };
            },
          }),
        };
      },
    }),
  }),
}));

vi.mock("@/lib/supabase", () => ({
  getSupabaseAdmin: () => ({
    rpc: async (fn: string, args: Record<string, unknown>) => {
      if (fn === "refund_projects_used") {
        state.refundCalls.push([String(args.uid), "project"]);
        return { data: null, error: null };
      }
      if (fn === "refund_codegen_used") {
        state.refundCalls.push([String(args.uid), "codegen"]);
        return { data: null, error: null };
      }
      if (state.rpcHandler) {
        return state.rpcHandler(fn, args);
      }
      return { data: null, error: { code: "42883", message: `Could not find the function public.${fn}` } };
    },
    from: (table: string) => {
      if (table === "projects") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { ...state.projectRow }, error: null }),
            }),
          }),
          update: (payload: Record<string, unknown>) => {
            state.updatedProjects.push(payload);
            return { eq: async () => ({ error: null }) };
          },
          insert: (payload: Record<string, unknown>) => {
            state.insertedProjects.push(payload);
            return {
              select: () => ({
                single: async () => {
                  if (state.insertProjectFails) {
                    return { data: null, error: { message: "db insert failed" } };
                  }
                  return { data: { id: "cloned-1", title: payload.title }, error: null };
                },
              }),
            };
          },
        };
      }
      if (table === "memories") {
        return {
          select: () => ({ eq: () => ({ limit: async () => ({ data: [], error: null }) }) }),
          insert: async () => ({ error: null }),
        };
      }
      if (table === "spec_versions") {
        return {
          insert: (row: Record<string, unknown>) => {
            state.insertedVersions.push(row);
            return {
              select: () => ({
                single: async () => ({
                  data: {
                    id: "sv-1",
                    project_id: row.project_id,
                    version_number: 1,
                    spec: row.spec,
                    changelog: row.changelog ?? null,
                    created_by: row.created_by ?? null,
                    created_at: new Date().toISOString(),
                  },
                  error: null,
                }),
              }),
            };
          },
        };
      }
      if (table === "project_provision_locks") {
        return {
          select: () => ({
            eq: (_c1: string, projectId: string) => ({
              eq: (_c2: string, token: string) => ({
                maybeSingle: async () => {
                  if (state.provisionLockSelectError) {
                    return { data: null, error: state.provisionLockSelectError };
                  }
                  const cur = state.locks.get(projectId);
                  if (cur && cur.lock_token === token) {
                    return { data: { project_id: projectId }, error: null };
                  }
                  return { data: null, error: null };
                },
              }),
            }),
          }),
          insert: async (row: { project_id: string; lock_token?: string }) => {
            if (state.locks.has(row.project_id)) {
              return { error: { code: "23505", message: "duplicate key" } };
            }
            state.locks.set(row.project_id, {
              project_id: row.project_id,
              claimed_at: new Date().toISOString(),
              lock_token: row.lock_token ?? null,
            });
            return { error: null };
          },
          update: (values: { claimed_at: string; lock_token?: string }) => ({
            eq: (_col: string, projectId: string) => ({
              lt: (_col2: string, cutoff: string) => ({
                select: async () => {
                  const cur = state.locks.get(projectId);
                  if (cur && cur.claimed_at < cutoff) {
                    state.locks.set(projectId, {
                      project_id: projectId,
                      claimed_at: values.claimed_at,
                      lock_token: values.lock_token ?? null,
                    });
                    return { data: [{ project_id: projectId }], error: null };
                  }
                  return { data: [], error: null };
                },
              }),
            }),
          }),
          delete: () => {
            const filters: Array<[string, string]> = [];
            const builder: Record<string, unknown> = {};
            builder.eq = (col: string, val: string) => {
              filters.push([col, val]);
              return builder;
            };
            builder.then = (resolve: (v: { error: null }) => unknown) => {
              const pid = filters.find(([c]) => c === "project_id")?.[1];
              const token = filters.find(([c]) => c === "lock_token")?.[1];
              if (pid) {
                const cur = state.locks.get(pid);
                if (cur && (token === undefined || cur.lock_token === token)) {
                  state.locks.delete(pid);
                }
              }
              return resolve({ error: null });
            };
            return builder;
          },
        };
      }
      if (table === "user_quotas") {
        return {
          select: () => ({
            eq: (_col: string, uid: string) => ({
              maybeSingle: async () => ({ data: state.userQuotas.get(uid) ?? null, error: null }),
              single: async () => ({
                data: state.userQuotas.get(uid) ?? null,
                error: state.userQuotas.has(uid) ? null : { message: "not found" },
              }),
            }),
          }),
          insert: async (row: Record<string, unknown>) => {
            const uid = String(row.user_id);
            if (state.quotaInsertRace23505Once) {
              state.quotaInsertRace23505Once = false;
              state.userQuotas.set(uid, { ...row, projects_used: 0, codegen_used: 0 });
              return { error: { code: "23505", message: "duplicate key value violates unique constraint" } };
            }
            state.userQuotas.set(uid, { ...row, projects_used: 0, codegen_used: 0 });
            return { error: null };
          },
        };
      }
      if (table === "api_rate_limit_counters") {
        return {
          delete: () => ({
            lt: async (_col: string, cutoff: string) => {
              state.rateLimitCounterCleanupCutoffs.push(cutoff);
              return { error: null };
            },
          }),
        };
      }
      if (table === "api_rate_limit_events") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                gte: async () => ({ count: 0, error: state.rateLimitTableError }),
              }),
            }),
          }),
          insert: async () => ({ error: null }),
          delete: () => ({ lt: async () => ({ error: null }) }),
        };
      }
      if (table === "analytics_events") {
        return {
          insert: async (rows: Array<Record<string, unknown>>) => {
            state.insertedAnalytics.push(...rows);
            return { error: null };
          },
          select: () => {
            const q: Record<string, unknown> = {};
            for (const m of ["eq", "gte", "lte", "order", "limit"]) q[m] = () => q;
            q.then = (resolve: (v: unknown) => unknown) => resolve({ count: 0, data: [], error: null });
            return q;
          },
        };
      }
      if (table === "marketplace_components") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    id: "c1",
                    name: "SafeCard",
                    version: "1.0.0",
                    industry: "social",
                    type: "widget",
                    author_id: state.marketplaceAuthorId,
                    author_name: "Editor",
                    description: "ok",
                    tags: [],
                    downloads: state.marketplaceDownloads,
                    rating: 5,
                    files: [{ path: "lib/card.dart", content: "class Card {}" }],
                    preview_image: null,
                    approved: true,
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString(),
                  },
                  error: null,
                }),
              }),
              single: async () => ({ data: { author_id: state.marketplaceAuthorId, downloads: state.marketplaceDownloads }, error: null }),
            }),
          }),
          insert: (row: Record<string, unknown>) => {
            state.marketplaceRegistered.push(row);
            return {
              select: () => ({ single: async () => ({ data: { id: "mc-new" }, error: null }) }),
            };
          },
          update: (payload: Record<string, unknown>) => {
            state.marketplaceUpdated.push(payload);
            return { eq: async () => ({ error: null }) };
          },
        };
      }
      return {
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
      };
    },
  }),
}));

import { generateCreateTableDDL } from "@/lib/app-spec/generate-ddl";
import {
  isManagedBackendShell,
  preserveManagedBackendState,
} from "@/lib/app-spec/managed-backend";
import { mergeSpecWithMinimal } from "@/lib/app-spec/merge-spec";
import { resolveSpecForCodegen } from "@/lib/app-spec/resolve-spec";
import { getTemplateById } from "@/lib/app-spec/template-library";
import { validateAppSpec } from "@/lib/app-spec/validate";
import { resetAnalyticsIngestKeyCache } from "@/lib/analytics/ingest-auth";
import {
  claimProvision,
  releaseProvision,
  verifyProvisionLockHeld,
} from "@/lib/supabase/provision-lock";
import { getUserQuota, tryConsumeQuota } from "@/lib/auth/quota";
import { getUsageReport } from "@/lib/billing/usage";
import { recordCodegenRunBillingIdempotent } from "@/lib/billing/project-codegen-entitlement";
import {
  consumeRateLimit,
  getClientIp,
  isPrivateAddress,
  normalizeIpAddress,
} from "@/lib/auth/rate-limit";
import {
  checkSupabaseRateLimitBucket,
  cleanupOldRateLimitEvents,
} from "@/lib/auth/rate-limit-supabase";
import {
  codegenInngestFunctions,
  harmonyCodegen,
  resetMonthlyQuotasDaily,
  wechatCodegen,
} from "@/lib/inngest/codegen-functions";
import { validateMarketplaceFiles } from "@/lib/marketplace/validate-files";

const VALID_SPEC_BASE = structuredClone(getTemplateById("fitness")!.spec);

beforeEach(() => {
  state.authEnabled = true;
  state.apiUser = { id: "u_editor", email: "editor@example.com", user_metadata: { name: "Editor" } };
  state.updatedProjects.length = 0;
  state.insertedProjects.length = 0;
  state.insertedVersions.length = 0;
  state.insertedAnalytics.length = 0;
  state.locks.clear();
  state.userQuotas.clear();
  state.quotaInsertRace23505Once = false;
  state.insertProjectFails = false;
  state.rpcHandler = null;
  state.rateLimitTableError = null;
  state.refundCalls.length = 0;
  state.rateLimitBucketCalls.length = 0;
  state.rateLimitBucketResult = true;
  state.marketplaceAuthorId = "u_editor";
  state.marketplaceRegistered.length = 0;
  state.marketplaceUpdated.length = 0;
  state.marketplaceDownloads = 0;
  state.provisionLockSelectError = null;
  state.rateLimitCounterCleanupCutoffs.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("批次 S2 应用层对抗回归（A-06, A-07, H-06, H-12, H-13, M-03, M-12, M-13）", () => {
  it("A-06 Probe C：阻断 displayName 换行逃逸 SQL 注释注入，generateCreateTableDDL 单行无害化且 validateAppSpec 拒绝控制字符", () => {
    const evilSpec = {
      ...VALID_SPEC_BASE,
      displayName: "Demo\nDROP TABLE auth.users; --",
    };

    const validation = validateAppSpec(evilSpec);
    expect(validation.ok).toBe(false);
    if (!validation.ok) {
      expect(validation.errors.some((e) => e.includes("displayName"))).toBe(true);
    }

    // 即便绕过 validateAppSpec 直接调用 generateCreateTableDDL，也绝不产出独立 DROP TABLE 行
    const ddl = generateCreateTableDDL(evilSpec as never);
    const lines = ddl.fullSql.split("\n");
    const appNameLine = lines.find((l) => l.startsWith("-- 应用名称:"));
    expect(appNameLine).toBe("-- 应用名称: Demo DROP TABLE auth.users; --");
    expect(lines.some((l) => /^\s*DROP\s+TABLE/i.test(l))).toBe(false);
  });

  it("A-06 托管后端隔离（含 PUT /spec、POST /clone、POST /versions 孪生路径）：客户端无法注入或覆盖 projectRef/anonKey", async () => {
    const { PUT: putSpec } = await import("@/app/api/projects/[id]/spec/route");
    const injectedSpec = {
      ...VALID_SPEC_BASE,
      targets: {
        ...(VALID_SPEC_BASE.targets ?? {}),
        backend: {
          ...((VALID_SPEC_BASE.targets?.backend ?? {}) as Record<string, unknown>),
          provider: "supabase",
          regionHint: "ap-southeast-1",
          projectRef: "victim-db-ref-999999",
          url: "https://victim-db-ref-999999.supabase.co",
          anonKey: "attacker-key",
          provisionStatus: "ddl_failed",
        },
      },
    };

    const specRes = await putSpec(
      new NextRequest("http://localhost/api/projects/p1/spec", {
        method: "PUT",
        body: JSON.stringify({ spec: injectedSpec }),
      }),
      { params: { id: "p1" } },
    );
    expect(specRes.status).toBe(200);
    const saved = state.updatedProjects[0]!.spec_override as {
      targets?: { backend?: Record<string, unknown> };
    };
    // 保留了服务端原有的托管绑定，彻底丢弃攻击者注入的 victim projectRef
    expect(saved.targets?.backend?.projectRef).toBe("srvrealref1234567890");
    expect(saved.targets?.backend?.anonKey).toBe("srv-anon-secret");
    expect(saved.targets?.backend?.provisionStatus).toBe("ready");
    expect(saved.targets?.backend?.regionHint).toBe("ap-southeast-1");

    // 孪生路径 1：POST /clone 必须剥离原项目的托管凭据，绝不把原库绑定复制到副本
    state.rpcHandler = async (fn) => (fn === "try_increment_projects_used" ? { data: true, error: null } : { data: null, error: null });
    const { POST: postClone } = await import("@/app/api/projects/[id]/clone/route");
    const cloneRes = await postClone(
      new NextRequest("http://localhost/api/projects/p1/clone", {
        method: "POST",
        body: JSON.stringify({ title: "Copy" }),
      }),
      { params: { id: "p1" } },
    );
    expect(cloneRes.status).toBe(200);
    const clonedSpec = state.insertedProjects[0]!.spec_override as {
      targets?: { backend?: Record<string, unknown> };
    };
    expect(clonedSpec.targets?.backend?.projectRef).toBeUndefined();
    expect(clonedSpec.targets?.backend?.anonKey).toBeUndefined();

    // 孪生路径 2：POST /versions 必须剥离攻击者提交的 projectRef，防借版本还原迂回注入
    const { POST: postVersion } = await import("@/app/api/projects/[id]/versions/route");
    const verRes = await postVersion(
      new NextRequest("http://localhost/api/projects/p1/versions", {
        method: "POST",
        body: JSON.stringify({ spec: injectedSpec, changelog: "try inject" }),
      }),
      { params: { id: "p1" } },
    );
    expect(verRes.status).toBe(200);
    const versionRow = state.insertedVersions.at(-1) as { spec?: { targets?: { backend?: Record<string, unknown> } } };
    expect(versionRow.spec?.targets?.backend?.projectRef).toBeUndefined();
    expect(versionRow.spec?.targets?.backend?.anonKey).toBeUndefined();
  });

  it("M-12 部署锁 Fencing Token：超时接管后旧进程 finally 携带旧 token 绝不误删新锁", async () => {
    const token1 = await claimProvision("p1");
    expect(typeof token1).toBe("string");
    // 立即并发二次抢锁失败
    expect(await claimProvision("p1")).toBeNull();

    // 模拟锁卡住超过 15 分钟，新进程接管锁拿到 token2
    state.locks.get("p1")!.claimed_at = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    const token2 = await claimProvision("p1");
    expect(typeof token2).toBe("string");
    expect(token2).not.toBe(token1);

    // 旧进程醒来执行 finally releaseProvision("p1", token1)：不得删掉 token2 的锁！
    await releaseProvision("p1", token1!);
    expect(state.locks.has("p1")).toBe(true);
    expect(state.locks.get("p1")!.lock_token).toBe(token2);

    // 只有新进程用 token2 才能释放自己的锁
    await releaseProvision("p1", token2!);
    expect(state.locks.has("p1")).toBe(false);
  });

  it("M-13 组件市场文件白名单校验与 /install 登录鉴权", async () => {
    const { POST: createComp } = await import("@/app/api/marketplace/components/route");
    const { PUT: updateComp } = await import("@/app/api/marketplace/components/[id]/route");
    const { POST: installComp } = await import("@/app/api/marketplace/components/[id]/install/route");

    const badPayloads = [
      [{ path: "../pubspec.yaml", content: "name: x" }],
      [{ path: "hook/build.dart", content: "void main() {}" }],
      [{ path: "pubspec.yaml", content: "name: x" }],
      [{ path: "lib/a.dart", content: "import 'dart:io'; void f() { Process.run('sh', []); }" }],
      [{ path: "lib/x.sh", content: "rm -rf /" }],
    ];
    for (const files of badPayloads) {
      const resPost = await createComp(
        new NextRequest("http://localhost/api/marketplace/components", {
          method: "POST",
          body: JSON.stringify({ name: "Bad", industry: "social", type: "widget", files }),
        }),
      );
      expect(resPost.status).toBe(400);

      const resPut = await updateComp(
        new NextRequest("http://localhost/api/marketplace/components/c1", {
          method: "PUT",
          body: JSON.stringify({ files }),
        }),
        { params: { id: "c1" } },
      );
      expect(resPut.status).toBe(400);
    }

    // 合法 Flutter 组件文件通过
    const okRes = await createComp(
      new NextRequest("http://localhost/api/marketplace/components", {
        method: "POST",
        body: JSON.stringify({
          name: "GoodCard",
          industry: "social",
          type: "widget",
          files: [{ path: "lib/widgets/good_card.dart", content: "class GoodCard {}" }],
        }),
      }),
    );
    expect(okRes.status).toBe(201);

    // /install 未登录返回 401，登录后返回 200
    state.apiUser = null;
    const unauthInstall = await installComp(
      new NextRequest("http://localhost/api/marketplace/components/c1/install", { method: "POST" }),
      { params: { id: "c1" } },
    );
    expect(unauthInstall.status).toBe(401);

    state.apiUser = { id: "u_editor" };
    state.rpcHandler = async (fn) => (fn === "increment_component_downloads" ? { data: null, error: null } : { data: null, error: null });
    const authInstall = await installComp(
      new NextRequest("http://localhost/api/marketplace/components/c1/install", { method: "POST" }),
      { params: { id: "c1" } },
    );
    expect(authInstall.status).toBe(200);
  });

  it("A-07 / H-12 / H-13：月度 SQL SUM RPC 优先、run_id 原子记账、定制配额保留与 23505 容错、建项目异常退配额、月度重置定时调度挂载", async () => {
    // 1. getUsageReport 优先走 get_workspace_monthly_usage RPC
    state.rpcHandler = async (fn) => {
      if (fn === "get_workspace_monthly_usage") {
        return {
          data: [{ codegen_count: "2500", storage_bytes: "6000000000", latest_member_count: "8" }],
          error: null,
        };
      }
      if (fn === "record_codegen_run_billing") {
        return { data: [{ billed: false, already_recorded: true }], error: null };
      }
      return { data: null, error: null };
    };
    const report = await getUsageReport("ws1", "2026-11");
    expect(report).toEqual({
      workspaceId: "ws1",
      month: "2026-11",
      codegenCount: 2500,
      storageBytes: 6000000000,
      memberCount: 8,
    });

    // 2. recordCodegenRunBillingIdempotent 遇 RPC 返回 false 时识别为已记账不重复扣
    const billingRes = await recordCodegenRunBillingIdempotent("run-dup-1", {
      workspaceId: "ws1",
      ownerId: null,
    });
    expect(billingRes).toEqual({ billed: false, alreadyRecorded: true });

    // 3. getUserQuota 并发首次建行 23505 优雅恢复 + 保留管理员定制限额 + 付费档封顶
    state.quotaInsertRace23505Once = true;
    const createdQuota = await getUserQuota("u_race");
    expect(createdQuota.projectsLimit).toBe(3);

    state.userQuotas.set("u_custom", {
      user_id: "u_custom",
      tier: "pro",
      projects_limit: 120,
      projects_used: 120,
      codegen_limit: 800,
      codegen_used: 799,
    });
    const customQuota = await getUserQuota("u_custom");
    expect(customQuota.projectsLimit).toBe(120);
    expect(customQuota.canCreateProject).toBe(false);
    expect(customQuota.codegenLimit).toBe(800);
    expect(customQuota.canRunCodegen).toBe(true);

    // 4. tryConsumeQuota 遇到真实 DB 错误必须 Fail-Closed（绝不降级到非原子 legacy）
    state.rpcHandler = async () => ({
      data: null,
      error: { code: "57014", message: "canceling statement due to statement timeout" },
    });
    const deniedQuota = await tryConsumeQuota("u_custom", "project");
    expect(deniedQuota.ok).toBe(false);

    // 5. POST /api/projects 与 POST /api/templates 异常/失败分支均退还预扣配额
    state.rpcHandler = async (fn) => (fn === "try_increment_projects_used" ? { data: true, error: null } : { data: null, error: null });
    state.insertProjectFails = true;
    const { POST: createProject } = await import("@/app/api/projects/route");
    const pRes = await createProject(
      new NextRequest("http://localhost/api/projects", {
        method: "POST",
        body: JSON.stringify({ idea: "做一个个人饮食与卡路里记录小工具，支持每日图表统计" }),
      }),
    );
    expect(pRes.status).toBe(500);
    expect(state.refundCalls).toContainEqual(["u_editor", "project"]);

    state.refundCalls.length = 0;
    const { POST: createFromTemplate } = await import("@/app/api/templates/route");
    const tRes = await createFromTemplate(
      new NextRequest("http://localhost/api/templates", {
        method: "POST",
        body: JSON.stringify({ templateId: "fitness", title: "My Fitness" }),
      }),
    );
    expect(tRes.status).toBe(500);
    expect(state.refundCalls).toContainEqual(["u_editor", "project"]);

    // 6. 铁律 16 调度闭环：resetMonthlyQuotasDaily 已挂载进 codegenInngestFunctions
    expect(codegenInngestFunctions).toContain(resetMonthlyQuotasDaily);
  });

  it("H-06 & M-03：getClientIp 全私网取最右侧与严格校验、限流精确错误码 Fail-Closed、埋点按批量扣减+时间窗校正+常量时间鉴权", async () => {
    // 1. 全私网 XFF 取最右侧（防客户端在最左侧伪造私网 IP 换桶），非法字符串被丢弃
    const reqPrivate = new NextRequest("http://localhost/api/x", {
      headers: { "x-forwarded-for": "10.99.99.99, 10.0.0.2" },
    });
    expect(getClientIp(reqPrivate)).toBe("10.0.0.2");

    const reqInvalid = new NextRequest("http://localhost/api/x", {
      headers: { "x-forwarded-for": "evil-ip;drop, 198.51.100.7" },
    });
    expect(getClientIp(reqInvalid)).toBe("198.51.100.7");

    // 2. consumeRateLimit 走原子 rate_limit_hit_window RPC，且表名出现在权限报错里绝不 fail-open
    state.rpcHandler = async (fn) => {
      if (fn === "rate_limit_hit_window") {
        return { data: [{ allowed: false, retry_after_sec: 120 }], error: null };
      }
      return { data: null, error: null };
    };
    const atomicLimited = await consumeRateLimit({ bucketKey: "user:1", action: "codegen", limit: 20 });
    expect(atomicLimited).toEqual({ ok: false, retryAfterSec: 120, limit: 20 });

    // RPC 未部署时降级到旧表，若旧表报 permission denied（含 api_rate_limit_events 裸表名）必须 Fail-Closed！
    state.rpcHandler = async () => ({
      data: null,
      error: { code: "42883", message: "function public.rate_limit_hit_window does not exist" },
    });
    state.rateLimitTableError = {
      code: "42501",
      message: "permission denied for table api_rate_limit_events",
    };
    const permDenied = await consumeRateLimit({ bucketKey: "user:1", action: "codegen", limit: 20 });
    expect(permDenied.ok).toBe(false);

    // 3. checkSupabaseRateLimitBucket 在 failClosed: true 时即便遇 schema cache / 缺函数也一律拒绝
    state.rpcHandler = async () => ({
      data: null,
      error: { code: "PGRST202", message: "Could not find the function public.rate_limit_hit in the schema cache" },
    });
    expect(await checkSupabaseRateLimitBucket("analytics:app1", { failClosed: true, cost: 50 })).toBe(false);

    // 4. POST /api/analytics/events 按 events.length 扣减且启用 failClosed，并校正伪造的远古/未来时间戳
    vi.stubEnv("ANALYTICS_INGEST_KEYS", "app-demo:secret-ingest-key");
    vi.stubEnv("ANALYTICS_API_KEY", "super-admin-analytics-key");
    resetAnalyticsIngestKeyCache();
    let capturedCost: unknown = null;
    state.rpcHandler = async (fn, args) => {
      if (fn === "rate_limit_hit") {
        capturedCost = args.p_cost;
        return { data: true, error: null };
      }
      return { data: null, error: null };
    };

    const { POST: postAnalytics, GET: getAnalytics } = await import("@/app/api/analytics/events/route");
    const postRes = await postAnalytics(
      new NextRequest("http://localhost/api/analytics/events", {
        method: "POST",
        headers: { "x-analytics-key": "secret-ingest-key", "content-type": "application/json" },
        body: JSON.stringify({
          events: [
            { app_id: "app-demo", event_type: "custom_event", event_name: "e1", timestamp: "2010-01-01T00:00:00.000Z" },
            { app_id: "app-demo", event_type: "custom_event", event_name: "e2", timestamp: "2099-01-01T00:00:00.000Z" },
            { app_id: "app-demo", event_type: "screen_view", event_name: "e3" },
          ],
        }),
      }),
    );
    expect(postRes.status).toBe(200);
    expect(capturedCost).toBe(3);
    expect(state.insertedAnalytics).toHaveLength(3);
    const nowMs = Date.now();
    for (const row of state.insertedAnalytics) {
      const ts = Date.parse(String(row.created_at));
      expect(Math.abs(nowMs - ts)).toBeLessThan(60_000);
    }

    // GET 密钥常量时间比对：错误密钥 401，正确密钥 200
    const badGet = await getAnalytics(
      new NextRequest("http://localhost/api/analytics/events?app_id=app-demo", {
        headers: { "x-analytics-key": "wrong-key" },
      }),
    );
    expect(badGet.status).toBe(401);
    const okGet = await getAnalytics(
      new NextRequest("http://localhost/api/analytics/events?app_id=app-demo", {
        headers: { "x-analytics-key": "super-admin-analytics-key" },
      }),
    );
    expect(okGet.status).toBe(200);
  });

  it("A-06 / H-12 补充：/provision 拒绝非法 projectRef 字符、版本还原保留服务端托管绑定、异步微信/鸿蒙已接入 record-billing-once", async () => {
    // 1. /provision 拒绝恶意路径穿越 projectRef（400）
    const prevOverride = state.projectRow.spec_override;
    try {
      state.projectRow.spec_override = {
        ...VALID_SPEC_BASE,
        targets: {
          ...VALID_SPEC_BASE.targets,
          backend: {
            provider: "supabase",
            projectRef: "../victim/projects",
            provisionStatus: "ddl_failed",
          },
        },
      };
      const { POST: postProvision } = await import("@/app/api/projects/[id]/provision/route");
      const badProv = await postProvision(
        new NextRequest("http://localhost/api/projects/p1/provision", { method: "POST" }),
        { params: { id: "p1" } },
      );
      expect(badProv.status).toBe(400);
    } finally {
      state.projectRow.spec_override = prevOverride;
    }

    // 2. preserveManagedBackendState 还原旧版本时绝不覆盖现有服务端托管凭据、也绝不接受旧快照里塞入的伪造 projectRef
    const restored = preserveManagedBackendState(
      {
        ...VALID_SPEC_BASE,
        targets: {
          ...VALID_SPEC_BASE.targets,
          backend: { projectRef: "injected-old-ref", anonKey: "evil" },
        },
      },
      state.projectRow.spec_override,
    ) as { targets?: { backend?: Record<string, unknown> } };
    expect(restored.targets?.backend?.projectRef).toBe("srvrealref1234567890");
    expect(restored.targets?.backend?.anonKey).toBe("srv-anon-secret");

    // 3. 验证 wechatCodegen / harmonyCodegen 均已提升至 retries: 2 且每日清理 Cron 挂载全部 5 个维护 RPC
    expect((wechatCodegen as unknown as { opts: { retries: number } }).opts.retries).toBe(2);
    expect((harmonyCodegen as unknown as { opts: { retries: number } }).opts.retries).toBe(2);

    const calledRpcs: string[] = [];
    state.rpcHandler = async (fn) => {
      calledRpcs.push(fn);
      if (fn === "clean_old_audit_logs") {
        return { data: null, error: { message: "optional table unavailable" } };
      }
      return { data: 2, error: null };
    };
    const cronFn = (
      resetMonthlyQuotasDaily as unknown as {
        fn: (ctx: {
          step: { run: <T>(id: string, cb: () => Promise<T>) => Promise<T> };
        }) => Promise<Record<string, unknown>>;
      }
    ).fn;
    const cronResult = await cronFn({
      step: { run: async (_id, cb) => cb() },
    });
    expect(calledRpcs).toEqual([
      "reset_monthly_quotas",
      "clean_expired_invites",
      "clean_analytics_events",
      "clean_old_audit_logs",
      "clean_synced_queue",
      "clean_publish_history",
      "clean_old_versions",
    ]);
    expect(
      (cronResult.maintenanceCleanups as Record<string, { ok: boolean; cleaned: number }>)
        .clean_old_audit_logs,
    ).toEqual({ ok: false, cleaned: 0 });
    expect(
      (cronResult.maintenanceCleanups as Record<string, { ok: boolean; cleaned: number }>)
        .clean_old_versions,
    ).toEqual({ ok: true, cleaned: 2 });
  });

  it("R11-3：DELETE /spec 保留受保护托管壳 + resolveSpecForCodegen 无警告恢复绑定 + mergeSpecWithMinimal 剥离 LLM projectRef + verifyProvisionLockHeld 续期防篡改", async () => {
    // 1. DELETE /spec 对已托管项目不置 null，而是写入 __managedBackendOnly 壳保留云库绑定
    const { DELETE: deleteSpec } = await import("@/app/api/projects/[id]/spec/route");
    const delRes = await deleteSpec(
      new NextRequest("http://localhost/api/projects/p1/spec", { method: "DELETE" }),
      { params: { id: "p1" } },
    );
    expect(delRes.status).toBe(200);
    const savedShell = state.updatedProjects[0]!.spec_override;
    expect(isManagedBackendShell(savedShell)).toBe(true);
    expect(
      (savedShell as { targets?: { backend?: Record<string, unknown> } }).targets?.backend
        ?.projectRef,
    ).toBe("srvrealref1234567890");
    expect(
      (savedShell as { targets?: { backend?: Record<string, unknown> } }).targets?.backend
        ?.anonKey,
    ).toBe("srv-anon-secret");

    // 对未建库项目 DELETE /spec 保持写入 null
    const prevOverride = state.projectRow.spec_override;
    try {
      state.projectRow.spec_override = null;
      state.updatedProjects.length = 0;
      const delNullRes = await deleteSpec(
        new NextRequest("http://localhost/api/projects/p1/spec", { method: "DELETE" }),
        { params: { id: "p1" } },
      );
      expect(delNullRes.status).toBe(200);
      expect(state.updatedProjects[0]!.spec_override).toBeNull();
    } finally {
      state.projectRow.spec_override = prevOverride;
    }

    // 2. resolveSpecForCodegen 识别 __managedBackendOnly 壳：零校验告警，同时保留云库 projectRef/anonKey
    const resolved = await resolveSpecForCodegen({
      id: "p1",
      title: "Demo App",
      idea: "做一个专注打卡与目标管理工具",
      final_report: null,
      spec_override: savedShell,
    });
    expect(resolved.warning).toBeUndefined();
    const resolvedBackend = resolved.spec.targets?.backend as Record<string, unknown> | undefined;
    expect(resolvedBackend?.projectRef).toBe("srvrealref1234567890");
    expect(resolvedBackend?.anonKey).toBe("srv-anon-secret");

    // 3. mergeSpecWithMinimal 彻底剥离 LLM 幻觉/提示词注入产生的 projectRef/anonKey
    const merged = mergeSpecWithMinimal(
      {
        ...VALID_SPEC_BASE,
        targets: {
          ...VALID_SPEC_BASE.targets,
          backend: {
            provider: "supabase",
            projectRef: "llm-injected-victim-ref",
            url: "https://llm-injected-victim-ref.supabase.co",
            anonKey: "llm-fake-key",
            provisionStatus: "ready",
          },
        },
      },
      VALID_SPEC_BASE,
    );
    const mergedBackend = merged.targets?.backend as Record<string, unknown> | undefined;
    expect(mergedBackend?.projectRef).toBeUndefined();
    expect(mergedBackend?.url).toBeUndefined();
    expect(mergedBackend?.anonKey).toBeUndefined();
    expect(mergedBackend?.provisionStatus).toBeUndefined();

    // 4. verifyProvisionLockHeld（匹配 true、被接管 false、DB 异常 Fail-Closed false）与 releaseProvision 拒绝空 token 盲删
    const token1 = await claimProvision("p-fence");
    expect(token1).toBeTruthy();
    expect(await verifyProvisionLockHeld("p-fence", token1!)).toBe(true);
    expect(await verifyProvisionLockHeld("p-fence", "other-token")).toBe(false);
    expect(await verifyProvisionLockHeld("p-fence", "")).toBe(false);

    // 传入空 token 时 releaseProvision 拒绝盲删
    await releaseProvision("p-fence", "");
    expect(state.locks.has("p-fence")).toBe(true);

    // DB 查询异常时 verifyProvisionLockHeld Fail-Closed 抛错中止
    state.provisionLockSelectError = { message: "connection reset" };
    await expect(verifyProvisionLockHeld("p-fence", token1!)).rejects.toThrow(
      /校验部署锁归属失败/,
    );
    state.provisionLockSelectError = null;

    // 锁被超时接管后旧 token 校验返回 false
    state.locks.get("p-fence")!.claimed_at = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    const token2 = await claimProvision("p-fence");
    expect(token2).toBeTruthy();
    expect(await verifyProvisionLockHeld("p-fence", token1!)).toBe(false);
    expect(await verifyProvisionLockHeld("p-fence", token2!)).toBe(true);
  });

  it("R11-5：共享限流表 2 小时清理窗口防误删活跃 1 小时计数 + IPv6 映射/归一化防分桶绕过 + 组件市场深度路径/混淆拦截与埋点 null 防护", async () => {
    // 1. cleanupOldRateLimitEvents 保留窗口 >= 2 小时（约 120 分钟），绝不误删 10 分钟前的 1 小时活跃计数
    const beforeMs = Date.now();
    await cleanupOldRateLimitEvents();
    expect(state.rateLimitCounterCleanupCutoffs).toHaveLength(1);
    const cutoffMs = Date.parse(state.rateLimitCounterCleanupCutoffs[0]!);
    const retentionMs = beforeMs - cutoffMs;
    expect(retentionMs).toBeGreaterThanOrEqual(2 * 60 * 60 * 1000 - 5_000);
    expect(retentionMs).toBeLessThanOrEqual(2 * 60 * 60 * 1000 + 5_000);

    // 2. isPrivateAddress 覆盖十六进制/展开 IPv4-mapped IPv6 与未压缩回环；getClientIp / normalizeIpAddress 统一分桶
    expect(isPrivateAddress("::ffff:7f00:1")).toBe(true);
    expect(isPrivateAddress("0:0:0:0:0:ffff:10.0.0.1")).toBe(true);
    expect(isPrivateAddress("0:0:0:0:0:ffff:0a00:0001")).toBe(true);
    expect(isPrivateAddress("0:0:0:0:0:0:0:1")).toBe(true);
    expect(isPrivateAddress("fe80::1%eth0")).toBe(true);
    expect(isPrivateAddress("fd12::1")).toBe(true);
    expect(isPrivateAddress("::ffff:203.0.113.7")).toBe(false);

    expect(normalizeIpAddress("[::FFFF:203.0.113.7]")).toBe("203.0.113.7");
    expect(normalizeIpAddress("0:0:0:0:0:ffff:cb00:7107")).toBe("203.0.113.7");
    expect(normalizeIpAddress("[2001:0DB8:0000:0000:0000:0000:0000:0001%eth0]")).toBe("2001:db8::1");

    const reqHexMappedProxy = new NextRequest("http://localhost/api/x", {
      headers: { "x-forwarded-for": "[::FFFF:203.0.113.7], ::ffff:7f00:1, 0:0:0:0:0:0:0:1" },
    });
    expect(getClientIp(reqHexMappedProxy)).toBe("203.0.113.7");

    const reqIpv6Variants = [
      new NextRequest("http://localhost/api/x", {
        headers: { "x-forwarded-for": "[2001:0DB8::1%eth0]" },
      }),
      new NextRequest("http://localhost/api/x", {
        headers: { "x-forwarded-for": "2001:db8:0:0:0:0:0:1" },
      }),
    ];
    expect(getClientIp(reqIpv6Variants[0]!)).toBe("2001:db8::1");
    expect(getClientIp(reqIpv6Variants[1]!)).toBe("2001:db8::1");

    // 3. validateMarketplaceFiles 阻断任意层级隐藏目录、高危构建目录/入口文件、无 new Function() 与转义/拼接 import
    const r11BadFiles = [
      [{ path: "sub/.github/workflows/ci.yml", content: "name: evil" }],
      [{ path: "bin/run.dart", content: "void main() {}" }],
      [{ path: "scripts/post.js", content: "console.log(1)" }],
      [{ path: "web/index.js", content: "console.log(1)" }],
      [{ path: "pages/app.js", content: "App({})" }],
      [{ path: "app.json", content: "{}" }],
      [{ path: "project.config.json", content: "{}" }],
      [{ path: "lib/x.js", content: "const f = Function('return 1'); f();" }],
      [{ path: "lib/x.dart", content: "import 'dart:\\x69o'; class X {}" }],
      [{ path: "lib/y.dart", content: "import 'dart:' 'io'; class Y {}" }],
    ];
    for (const files of r11BadFiles) {
      const checked = validateMarketplaceFiles(files);
      expect(checked.ok, `预期拒绝危险文件 ${JSON.stringify(files)}`).toBe(false);
    }

    // 4. PUT /api/marketplace/components/[id] 拒绝非法 type 与 null body（400）
    const { PUT: updateComp } = await import("@/app/api/marketplace/components/[id]/route");
    const badTypeRes = await updateComp(
      new NextRequest("http://localhost/api/marketplace/components/c1", {
        method: "PUT",
        body: JSON.stringify({ type: "arbitrary_exploit_type" }),
      }),
      { params: { id: "c1" } },
    );
    expect(badTypeRes.status).toBe(400);

    const nullPutRes = await updateComp(
      new NextRequest("http://localhost/api/marketplace/components/c1", {
        method: "PUT",
        body: "null",
      }),
      { params: { id: "c1" } },
    );
    expect(nullPutRes.status).toBe(400);

    // 5. POST /api/analytics/events 遇到 body: null 返回 400（不 500），数组含 null 元素记入 rejected（不 500）
    vi.stubEnv("ANALYTICS_INGEST_KEYS", "app-demo:secret-ingest-key");
    resetAnalyticsIngestKeyCache();
    state.rpcHandler = async (fn) =>
      fn === "rate_limit_hit" ? { data: true, error: null } : { data: null, error: null };
    const { POST: postAnalytics } = await import("@/app/api/analytics/events/route");

    const nullBodyRes = await postAnalytics(
      new NextRequest("http://localhost/api/analytics/events", {
        method: "POST",
        headers: { "x-analytics-key": "secret-ingest-key", "content-type": "application/json" },
        body: "null",
      }),
    );
    expect(nullBodyRes.status).toBe(400);

    const nullItemRes = await postAnalytics(
      new NextRequest("http://localhost/api/analytics/events", {
        method: "POST",
        headers: { "x-analytics-key": "secret-ingest-key", "content-type": "application/json" },
        body: JSON.stringify({
          events: [
            null,
            { app_id: "app-demo", event_type: "screen_view", event_name: "home" },
          ],
        }),
      }),
    );
    expect(nullItemRes.status).toBe(200);
    const nullItemJson = await nullItemRes.json();
    expect(nullItemJson).toEqual({ accepted: 1, rejected: 1 });
  });
});
