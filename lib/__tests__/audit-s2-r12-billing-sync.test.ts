import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchProjectWithAccess: vi.fn(),
  getApiUser: vi.fn(),
  guardProjectWriteAccess: vi.fn(),
  enforceRateLimit: vi.fn(),
  findActiveCodegenRuns: vi.fn(),
  shouldUseAsyncFlutterCodegen: vi.fn(),
  checkProjectCodegenEntitlement: vi.fn(),
  requireCodegenEntitlement: vi.fn(),
  recordProjectCodegenUsage: vi.fn(),
  recordCodegenRunBillingIdempotent: vi.fn(),
  runFlutterCodegenSync: vi.fn(),
  runWechatCodegenSync: vi.fn(),
  runHarmonyCodegenSync: vi.fn(),
  tryReadLatestCompletedArtifact: vi.fn(),
  listCodegenRuns: vi.fn(),
  createCodegenRun: vi.fn(),
  getCodegenRun: vi.fn(),
  executeWechatCodegen: vi.fn(),
  mergeCodegenRunMetadata: vi.fn(),
  assertInngestCodegenRunAccess: vi.fn(),
  wechatExecutorExecute: vi.fn(),
  // R11-3 /provision 端到端 fencing 测试依赖
  claimProvision: vi.fn(),
  releaseProvision: vi.fn(),
  verifyProvisionLockHeld: vi.fn(),
  resolveSpecForCodegen: vi.fn(),
  generateCreateTableDDL: vi.fn(),
  createSupabaseProject: vi.fn(),
  finishProvisionAfterCreate: vi.fn(),
  runProjectDDL: vi.fn(),
  projectUpdates: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/lib/auth/require-project-access", () => ({
  fetchProjectWithAccess: (...args: unknown[]) => mocks.fetchProjectWithAccess(...args),
  guardProjectAccess: async () => null,
}));

vi.mock("@/lib/auth/api-user", () => ({
  getApiUser: (...args: unknown[]) => mocks.getApiUser(...args),
}));

vi.mock("@/lib/auth/project-write-access", () => ({
  guardProjectWriteAccess: (...args: unknown[]) => mocks.guardProjectWriteAccess(...args),
  guardProjectCodegenWriteAccess: (...args: unknown[]) => mocks.guardProjectWriteAccess(...args),
}));

vi.mock("@/lib/auth/rate-limit", () => ({
  enforceRateLimit: (...args: unknown[]) => mocks.enforceRateLimit(...args),
}));

vi.mock("@/lib/codegen/runs", () => ({
  findActiveCodegenRuns: (...args: unknown[]) => mocks.findActiveCodegenRuns(...args),
  listCodegenRuns: (...args: unknown[]) => mocks.listCodegenRuns(...args),
  createCodegenRun: (...args: unknown[]) => mocks.createCodegenRun(...args),
  getCodegenRun: (...args: unknown[]) => mocks.getCodegenRun(...args),
  markCodegenRunFailed: vi.fn(),
}));

vi.mock("@/lib/codegen/enqueue", () => ({
  shouldUseAsyncFlutterCodegen: (...args: unknown[]) => mocks.shouldUseAsyncFlutterCodegen(...args),
  enqueueCodegenJob: vi.fn(),
}));

vi.mock("@/lib/billing/project-codegen-entitlement", () => ({
  checkProjectCodegenEntitlement: (...args: unknown[]) =>
    mocks.checkProjectCodegenEntitlement(...args),
  requireCodegenEntitlement: (...args: unknown[]) => mocks.requireCodegenEntitlement(...args),
  recordProjectCodegenUsage: (...args: unknown[]) => mocks.recordProjectCodegenUsage(...args),
  recordCodegenRunBillingIdempotent: (...args: unknown[]) =>
    mocks.recordCodegenRunBillingIdempotent(...args),
}));

vi.mock("@/lib/codegen/run-flutter-sync", () => ({
  runFlutterCodegenSync: (...args: unknown[]) => mocks.runFlutterCodegenSync(...args),
}));

vi.mock("@/lib/codegen/run-wechat-sync", () => ({
  runWechatCodegenSync: (...args: unknown[]) => mocks.runWechatCodegenSync(...args),
}));

vi.mock("@/lib/codegen/run-harmony-sync", () => ({
  runHarmonyCodegenSync: (...args: unknown[]) => mocks.runHarmonyCodegenSync(...args),
}));

vi.mock("@/lib/codegen/latest-artifact", () => ({
  tryReadLatestCompletedArtifact: (...args: unknown[]) =>
    mocks.tryReadLatestCompletedArtifact(...args),
}));

vi.mock("@/lib/codegen/execute-wechat", () => ({
  executeWechatCodegen: (...args: unknown[]) => mocks.executeWechatCodegen(...args),
  WechatExecutor: class {
    execute(input: unknown) {
      return mocks.wechatExecutorExecute(input);
    }
  },
}));

vi.mock("@/lib/codegen/merge-run-metadata", () => ({
  mergeCodegenRunMetadata: (...args: unknown[]) => mocks.mergeCodegenRunMetadata(...args),
}));

vi.mock("@/lib/auth/inngest-project-auth", () => ({
  InngestAuthorizationError: class extends Error {},
  assertInngestCodegenRunAccess: (...args: unknown[]) =>
    mocks.assertInngestCodegenRunAccess(...args),
}));

vi.mock("@/lib/codegen/executors/wechat-executor", () => ({
  WeChatExecutor: class {
    execute(input: unknown) {
      return mocks.wechatExecutorExecute(input);
    }
  },
}));

vi.mock("@/lib/supabase/provision-lock", () => ({
  claimProvision: (...args: unknown[]) => mocks.claimProvision(...args),
  releaseProvision: (...args: unknown[]) => mocks.releaseProvision(...args),
  verifyProvisionLockHeld: (...args: unknown[]) => mocks.verifyProvisionLockHeld(...args),
}));

vi.mock("@/lib/app-spec/resolve-spec", () => ({
  resolveSpecForCodegen: (...args: unknown[]) => mocks.resolveSpecForCodegen(...args),
}));

vi.mock("@/lib/app-spec/generate-ddl", () => ({
  generateCreateTableDDL: (...args: unknown[]) => mocks.generateCreateTableDDL(...args),
}));

vi.mock("@/lib/supabase/provision", () => ({
  isProvisionConfigured: () => true,
  createSupabaseProject: (...args: unknown[]) => mocks.createSupabaseProject(...args),
  finishSupabaseProject: (...args: unknown[]) => mocks.finishProvisionAfterCreate(...args),
  runProjectDDL: (...args: unknown[]) => mocks.runProjectDDL(...args),
}));

vi.mock("@/lib/supabase", () => ({
  getSupabaseAdmin: () => ({
    from: () => ({
      update: (payload: Record<string, unknown>) => {
        mocks.projectUpdates.push(payload);
        return { eq: async () => ({ error: null }) };
      },
    }),
  }),
}));

import { ensureEffectiveCodegenArtifact } from "@/lib/codegen/effective-artifact";
import { ensureCompletedCodegenRun } from "@/lib/codegen/ensure-completed-runs";
import { wechatCodegen } from "@/lib/inngest/codegen-functions";

const ENTITLEMENT = {
  allowed: true,
  workspaceId: "ws-1",
  ownerId: "u-1",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.projectUpdates.length = 0;
  mocks.fetchProjectWithAccess.mockResolvedValue({
    ok: true,
    project: { id: "p-1", title: "Demo", idea: "Demo", final_report: null, status: "completed", spec_override: null },
  });
  mocks.getApiUser.mockResolvedValue({ id: "u-1" });
  mocks.guardProjectWriteAccess.mockResolvedValue(null);
  mocks.enforceRateLimit.mockResolvedValue(null);
  mocks.findActiveCodegenRuns.mockResolvedValue({});
  mocks.shouldUseAsyncFlutterCodegen.mockResolvedValue(false);
  mocks.checkProjectCodegenEntitlement.mockResolvedValue(ENTITLEMENT);
  mocks.requireCodegenEntitlement.mockResolvedValue(ENTITLEMENT);
  mocks.recordProjectCodegenUsage.mockResolvedValue(undefined);
  mocks.recordCodegenRunBillingIdempotent.mockResolvedValue({
    billed: true,
    alreadyRecorded: false,
  });
});

describe("R11-3 & R11-4 同步计费台账 runIds + 异步 wechatCodegen 行为级记账 + /provision 续期 Fencing 校验", () => {
  it("R11-4：6 处同步代码生成入口均透传 runIds 入计费台账，且 effective-artifact 对 failed run 绝不误扣", async () => {
    // 1. flutter sync
    mocks.runFlutterCodegenSync.mockResolvedValue({
      id: "run-fl-1",
      status: "completed",
      executionClaimed: true,
      metadata: null,
    });
    const { POST: postFlutter } = await import("@/app/api/projects/[id]/codegen/flutter/route");
    const rFl = await postFlutter(
      new NextRequest("http://localhost/api/projects/p-1/codegen/flutter", { method: "POST" }),
      { params: { id: "p-1" } },
    );
    expect(rFl.status).toBe(200);
    expect(mocks.recordProjectCodegenUsage).toHaveBeenLastCalledWith(ENTITLEMENT, 1, ["run-fl-1"]);

    // 2. wechat sync
    mocks.runWechatCodegenSync.mockResolvedValue({
      id: "run-wx-1",
      status: "completed",
      executionClaimed: true,
    });
    const { POST: postWechat } = await import("@/app/api/projects/[id]/codegen/wechat/route");
    const rWx = await postWechat(
      new NextRequest("http://localhost/api/projects/p-1/codegen/wechat", { method: "POST" }),
      { params: { id: "p-1" } },
    );
    expect(rWx.status).toBe(200);
    expect(mocks.recordProjectCodegenUsage).toHaveBeenLastCalledWith(ENTITLEMENT, 1, ["run-wx-1"]);

    // 3. harmony sync
    mocks.runHarmonyCodegenSync.mockResolvedValue({
      id: "run-hm-1",
      status: "completed",
      executionClaimed: true,
    });
    const { POST: postHarmony } = await import("@/app/api/projects/[id]/codegen/harmony/route");
    const rHm = await postHarmony(
      new NextRequest("http://localhost/api/projects/p-1/codegen/harmony", { method: "POST" }),
      { params: { id: "p-1" } },
    );
    expect(rHm.status).toBe(200);
    expect(mocks.recordProjectCodegenUsage).toHaveBeenLastCalledWith(ENTITLEMENT, 1, ["run-hm-1"]);

    // 4. generate-all
    mocks.runFlutterCodegenSync.mockResolvedValue({ id: "run-all-fl", status: "completed", executionClaimed: true });
    mocks.runWechatCodegenSync.mockResolvedValue({ id: "run-all-wx", status: "completed", executionClaimed: true });
    mocks.runHarmonyCodegenSync.mockResolvedValue({ id: "run-all-hm", status: "completed", executionClaimed: true });
    const { POST: postAll } = await import("@/app/api/projects/[id]/codegen/generate-all/route");
    const rAll = await postAll(
      new NextRequest("http://localhost/api/projects/p-1/codegen/generate-all", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
      { params: { id: "p-1" } },
    );
    expect(rAll.status).toBe(200);
    expect(mocks.recordProjectCodegenUsage).toHaveBeenLastCalledWith(ENTITLEMENT, 3, [
      "run-all-fl",
      "run-all-wx",
      "run-all-hm",
    ]);

    // 5. effective-artifact：failed run 绝不记账；completed run 传入 [run.id]
    mocks.recordProjectCodegenUsage.mockClear();
    mocks.tryReadLatestCompletedArtifact.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    mocks.runWechatCodegenSync.mockResolvedValueOnce({
      id: "run-eff-fail",
      status: "failed",
      executionClaimed: true,
    });
    await expect(
      ensureEffectiveCodegenArtifact({
        projectId: "p-1",
        target: "wechat",
        built: {
          spec: { appName: "demo", displayName: "Demo", screens: [], entities: [] } as never,
          source: "user-edited",
        },
        userId: "u-1",
      }),
    ).rejects.toThrow();
    expect(mocks.recordProjectCodegenUsage).not.toHaveBeenCalled();

    mocks.tryReadLatestCompletedArtifact
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ runId: "run-eff-ok", bytes: Buffer.from("zip"), filename: "a.zip" });
    mocks.runWechatCodegenSync.mockResolvedValueOnce({
      id: "run-eff-ok",
      status: "completed",
      executionClaimed: true,
    });
    const effOk = await ensureEffectiveCodegenArtifact({
      projectId: "p-1",
      target: "wechat",
      built: {
        spec: { appName: "demo", displayName: "Demo", screens: [], entities: [] } as never,
        source: "user-edited",
      },
      userId: "u-1",
    });
    expect(effOk.status).toBe("ready");
    expect(mocks.recordProjectCodegenUsage).toHaveBeenLastCalledWith(ENTITLEMENT, 1, ["run-eff-ok"]);

    // 6. ensure-completed-runs
    mocks.listCodegenRuns.mockResolvedValue([]);
    mocks.createCodegenRun.mockResolvedValue({ id: "run-ens-1", status: "queued", executionClaimed: true });
    mocks.executeWechatCodegen.mockResolvedValue(undefined);
    mocks.getCodegenRun.mockResolvedValue({
      id: "run-ens-1",
      target: "wechat",
      status: "completed",
      artifact_path: "/tmp/a.zip",
    });
    await ensureCompletedCodegenRun({ projectId: "p-1", target: "wechat", userId: "u-1" });
    expect(mocks.recordProjectCodegenUsage).toHaveBeenLastCalledWith(ENTITLEMENT, 1, ["run-ens-1"]);
  });

  it("R11-4：wechatCodegen 行为级执行真实触发 record-billing-once 与 recordCodegenRunBillingIdempotent", async () => {
    mocks.assertInngestCodegenRunAccess.mockResolvedValue(undefined);
    mocks.wechatExecutorExecute.mockResolvedValue({ ok: true });
    mocks.getCodegenRun.mockResolvedValue({
      id: "run-async-wx-1",
      status: "completed",
      metadata: {
        billingEntitlement: { workspaceId: "ws-1", ownerId: "u-1" },
      },
    });
    mocks.mergeCodegenRunMetadata.mockResolvedValue(undefined);

    const ranSteps: string[] = [];
    const fn = (
      wechatCodegen as unknown as {
        fn: (ctx: {
          event: { data: Record<string, unknown> };
          step: { run: <T>(id: string, cb: () => Promise<T>) => Promise<T> };
        }) => Promise<unknown>;
      }
    ).fn;

    await fn({
      event: { data: { projectId: "p-1", runId: "run-async-wx-1", userId: "u-1" } },
      step: {
        run: async (id, cb) => {
          ranSteps.push(id);
          return cb();
        },
      },
    });

    expect(ranSteps).toContain("record-billing-once");
    expect(mocks.recordCodegenRunBillingIdempotent).toHaveBeenCalledWith(
      "run-async-wx-1",
      { workspaceId: "ws-1", ownerId: "u-1" },
      1,
    );
    expect(mocks.mergeCodegenRunMetadata).toHaveBeenCalledWith(
      "run-async-wx-1",
      expect.objectContaining({ usageRecorded: true }),
    );
  });

  it("R11-3：/provision 忽略 LLM 提取结果中的伪造 projectRef，并在 persist() 写库前因锁被接管而中断写入", async () => {
    mocks.claimProvision.mockResolvedValue("tok-stale-1");
    mocks.releaseProvision.mockResolvedValue(undefined);
    // 模拟锁已被新请求接管：verifyProvisionLockHeld 返回 false
    mocks.verifyProvisionLockHeld.mockResolvedValue(false);
    // 数据库里 spec_override 为 null（从未建库），即便 resolveSpecForCodegen 返回带伪造 projectRef 的 spec，也不得信任它！
    mocks.resolveSpecForCodegen.mockResolvedValue({
      spec: {
        appName: "demo",
        displayName: "Demo",
        screens: [],
        entities: [],
        targets: {
          backend: {
            provider: "supabase",
            projectRef: "llm-spoofed-victim-ref",
            provisionStatus: "ready",
          },
        },
      },
      source: "report-llm",
      warnings: [],
    });
    mocks.generateCreateTableDDL.mockReturnValue({ fullSql: "CREATE TABLE t (id uuid);" });
    mocks.createSupabaseProject.mockResolvedValue({
      ok: true,
      projectId: "freshref12345678",
      url: "https://freshref12345678.supabase.co",
      anonKey: "anon-fresh",
    });

    const { POST: postProvision } = await import("@/app/api/projects/[id]/provision/route");
    const res = await postProvision(
      new NextRequest("http://localhost/api/projects/p-1/provision", { method: "POST" }),
      { params: { id: "p-1" } },
    );

    // 1. 绝未把 LLM 伪造的 llm-spoofed-victim-ref 当作已建好的库直接返回 200 ready，而是走全新建库
    expect(mocks.createSupabaseProject).toHaveBeenCalledTimes(1);
    // 2. persist() 在写 projects 表前检查 verifyProvisionLockHeld("p-1", "tok-stale-1") 返回 false，中止覆盖并返回 500
    expect(mocks.verifyProvisionLockHeld).toHaveBeenCalledWith("p-1", "tok-stale-1");
    expect(mocks.projectUpdates).toHaveLength(0);
    expect(res.status).toBe(500);
    expect(mocks.releaseProvision).toHaveBeenCalledWith("p-1", "tok-stale-1");
  });
});
