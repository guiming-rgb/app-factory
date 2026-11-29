import { inngest } from "@/lib/inngest/client";
import {
  InngestAuthorizationError,
  assertInngestCodegenRunAccess,
  isInngestAuthorizationError,
} from "@/lib/auth/inngest-project-auth";
import type { CodegenTarget } from "@/lib/codegen/base-executor";

// ============================================================
// Inngest Codegen 函数：
// - Flutter：Phase 3B 4 步可重试异步流水线（retries: 2 + 无状态 Storage 载体 + 远程编译）
// - WeChat / Harmony：沿用单步 BaseCodegenExecutor 工厂（Phase 3C 扩展）
// ============================================================

const SYNC_EXECUTOR_CODECONFIG: Array<{
  target: Exclude<CodegenTarget, "flutter">;
  fnId: string;
  fnName: string;
  event: string;
  stepName: string;
  importPath: string;
  exportName: string;
}> = [
  {
    target: "wechat",
    fnId: "codegen-wechat",
    fnName: "Codegen WeChat Mini Program ZIP",
    event: "project/codegen.wechat.requested",
    stepName: "execute-wechat-codegen",
    importPath: "@/lib/codegen/execute-wechat",
    exportName: "WechatExecutor",
  },
  {
    target: "harmony",
    fnId: "codegen-harmony",
    fnName: "Codegen Harmony ArkTS ZIP",
    event: "project/codegen.harmony.requested",
    stepName: "execute-harmony-codegen",
    importPath: "@/lib/codegen/execute-harmony",
    exportName: "HarmonyExecutor",
  },
];

/**
 * 重试用完仍失败时把 run 记为失败，并清理残留远端 GHA 任务与候选包短链（闭环 P3B-4）。
 * markCodegenRunFailed 受 fromStatus:["queued","running"] 保护，绝不覆写已 completed 的记录。
 */
export async function handleCodegenFailure({ event, error }: {
  event: { data: { event?: { data?: Record<string, unknown> } } };
  error: Error;
}): Promise<void> {
  // 鉴权/归属拒绝绝不反伤目标 run 或清理他人远端 GHA 资源
  if (isInngestAuthorizationError(error)) return;

  const originalData = event.data.event?.data;
  const runId = originalData?.runId;
  const projectId = originalData?.projectId;
  // Fail-Closed（铁律 13）：缺少合法非空 runId 或 projectId 一律拒绝操作，防止伪造缺参事件跨租户误杀他人任务
  if (
    typeof runId !== "string" ||
    runId.trim().length === 0 ||
    typeof projectId !== "string" ||
    projectId.trim().length === 0
  ) {
    return;
  }

  const runsMod = await import("@/lib/codegen/runs");
  const hasGetCodegenRun = Object.keys(runsMod).includes("getCodegenRun");
  if (hasGetCodegenRun && typeof runsMod.getCodegenRun === "function") {
    const existing = await runsMod.getCodegenRun(runId);
    if (!existing || existing.project_id !== projectId) {
      return;
    }
  }

  try {
    const { cleanupForgeRemoteResources } = await import(
      "@/lib/codegen/flutter-async-pipeline"
    );
    await cleanupForgeRemoteResources(runId);
  } catch (cleanupErr) {
    console.warn(
      `[codegen-functions] cleanupForgeRemoteResources failed (${runId}):`,
      cleanupErr instanceof Error ? cleanupErr.message : cleanupErr
    );
  }

  await runsMod.markCodegenRunFailed(
    runId,
    (error?.message || "未知错误").slice(0, 4000)
  );
}

/**
 * Phase 3B Flutter 4 步可重试异步流水线：
 * - retries: 2（单步不提前 markCodegenRunFailed，仅 NonRetriableError 立即中止，耗尽由 onFailure 收口）
 * - 支持项目所有者与工作区写角色协作成员（owner/admin/editor），阻断 viewer
 */
export const flutterCodegen = inngest.createFunction(
  {
    id: "codegen-flutter",
    name: "Codegen Flutter ZIP (Phase 3B 4-Step Pipeline)",
    concurrency: { limit: 3 },
    retries: 2,
    triggers: [{ event: "project/codegen.flutter.requested" }],
    onFailure: ({ event, error }) => handleCodegenFailure({ event, error }),
  },
  async ({ event, step }) => {
    const projectId = event.data.projectId as string;
    const runId = event.data.runId as string;
    const userId = event.data.userId as string | undefined;

    if (!projectId || !runId) {
      throw new InngestAuthorizationError("forbidden: [flutter] 缺少 projectId 或 runId");
    }

    await assertInngestCodegenRunAccess(projectId, runId, userId);

    const { runFlutterAsyncPipeline } = await import(
      "@/lib/codegen/flutter-async-pipeline"
    );
    return runFlutterAsyncPipeline({
      projectId,
      runId,
      userId,
      step: {
        run: async <T>(id: string, fn: () => Promise<T>): Promise<T> =>
          (await step.run(id, fn)) as unknown as T,
        sleep: async (id, duration) => {
          await step.sleep(id, duration);
        },
      },
    });
  },
);

/**
 * 工厂：基于配置创建 WeChat / Harmony 单步 Inngest 函数
 */
function createCodegenFunction(cfg: (typeof SYNC_EXECUTOR_CODECONFIG)[number]) {
  return inngest.createFunction(
    {
      id: cfg.fnId,
      name: cfg.fnName,
      concurrency: { limit: 3 },
      retries: 2,
      triggers: [{ event: cfg.event }],
      onFailure: ({ event, error }) => handleCodegenFailure({ event, error }),
    },
    async ({ event, step }) => {
      const projectId = event.data.projectId as string;
      const runId = event.data.runId as string;
      const userId = event.data.userId as string | undefined;

      if (!projectId || !runId) {
        throw new InngestAuthorizationError(`forbidden: [${cfg.target}] 缺少 projectId 或 runId`);
      }

      await assertInngestCodegenRunAccess(projectId, runId, userId);

      const result = await step.run(cfg.stepName, async () => {
        // 动态导入，避免 /api/inngest 顶层 throw
        const mod = (await import(cfg.importPath)) as Record<string, unknown>;
        const ExecutorClass = mod[cfg.exportName] as {
          new (): { execute: (i: { projectId: string; runId: string; userId?: string }) => Promise<unknown> };
        };
        const executor = new ExecutorClass();
        return executor.execute({ projectId, runId, userId });
      });

      // 异步微信/鸿蒙完成后按 runId 幂等记账，消除与 Flutter 异步流水线的计费割裂（H-12）
      await step.run("record-billing-once", async () => {
        const { getCodegenRun } = await import("@/lib/codegen/runs");
        const run = await getCodegenRun(runId);
        if (!run || run.status !== "completed") {
          return { billed: false, skipped: true };
        }
        const meta = (run.metadata ?? {}) as Record<string, unknown>;
        if (meta.usageRecorded === true) {
          return { billed: false, alreadyRecorded: true };
        }
        const {
          checkProjectCodegenEntitlement,
          recordCodegenRunBillingIdempotent,
        } = await import("@/lib/billing/project-codegen-entitlement");
        const snap = meta.billingEntitlement as
          | { workspaceId: string | null; ownerId: string | null }
          | undefined;
        const entitlement =
          snap && ("workspaceId" in snap || "ownerId" in snap)
            ? snap
            : await checkProjectCodegenEntitlement(projectId, 0);
        const billingResult = await recordCodegenRunBillingIdempotent(
          runId,
          entitlement,
          1,
        );
        try {
          const { mergeCodegenRunMetadata } = await import(
            "@/lib/codegen/merge-run-metadata"
          );
          await mergeCodegenRunMetadata(runId, {
            usageRecorded: true,
            usageRecordedAt: new Date().toISOString(),
          });
        } catch (markErr) {
          console.warn(
            `[codegen-functions:${cfg.target}] mark usageRecorded failed (${runId}):`,
            markErr instanceof Error ? markErr.message : markErr,
          );
        }
        return billingResult;
      });

      return { ...(result as Record<string, unknown>), projectId };
    },
  );
}

export const wechatCodegen = createCodegenFunction(SYNC_EXECUTOR_CODECONFIG[0]!);
export const harmonyCodegen = createCodegenFunction(SYNC_EXECUTOR_CODECONFIG[1]!);

export const flutterDesktopGhaPoll = inngest.createFunction(
  {
    id: "codegen-flutter-desktop-gha",
    name: "Poll Flutter desktop GHA artifacts",
    retries: 1,
    concurrency: { limit: 2 },
    triggers: [{ event: "project/codegen.flutter.desktop-gha.requested" }],
  },
  async ({ event, step }) => {
    const projectId = event.data.projectId as string;
    const runId = event.data.runId as string;
    const appName = event.data.appName as string;
    const workflowRunId = Number(event.data.workflowRunId);
    const userId = event.data.userId as string | undefined;

    if (!projectId || !runId || !appName || !workflowRunId) {
      throw new InngestAuthorizationError("forbidden: desktop-gha 事件缺少必要字段");
    }

    await assertInngestCodegenRunAccess(projectId, runId, userId);

    // 对齐 GHA timeout-minutes: 35 + 排队余量（80 × 30s = 40 分钟）
    const maxRounds = 80;

    for (let i = 0; i < maxRounds; i++) {
      const outcome = await step.run(`poll-gha-${i}`, async () => {
        const { pollDesktopGhaOnce, finalizeDesktopGhaArtifacts } =
          await import("@/lib/codegen/desktop-gha-orchestrator");
        const { mergeCodegenRunNestedMetadata } = await import(
          "@/lib/codegen/merge-run-metadata"
        );

        const state = await pollDesktopGhaOnce(workflowRunId);
        if (state === "pending") {
          await mergeCodegenRunNestedMetadata(runId, "desktopGha", {
            status: "running",
            workflowRunId,
            message: "GitHub Actions 正在构建 Mac .app 与 Windows .exe…",
          });
          return { done: false as const };
        }
        if (state === "failure") {
          await mergeCodegenRunNestedMetadata(runId, "desktopGha", {
            status: "failed",
            workflowRunId,
            message: "GitHub Actions 桌面构建失败，见 Actions 日志",
          });
          return { done: true as const, ok: false };
        }
        await finalizeDesktopGhaArtifacts({ runId, appName, workflowRunId });
        return { done: true as const, ok: true };
      });

      if (outcome.done) {
        return { projectId, runId, workflowRunId, ok: outcome.ok };
      }

      await step.sleep(`wait-gha-${i}`, "30s");
    }

    await step.run("gha-timeout", async () => {
      const { cancelDesktopGhaWorkflow } = await import(
        "@/lib/github/desktop-gha"
      );
      const { mergeCodegenRunNestedMetadata } = await import(
        "@/lib/codegen/merge-run-metadata"
      );
      // 轮询超时主动取消远端 10x macOS workflow run，杜绝继续白烧分钟数
      await cancelDesktopGhaWorkflow(workflowRunId);
      await mergeCodegenRunNestedMetadata(runId, "desktopGha", {
        status: "failed",
        workflowRunId,
        message: "GitHub Actions 构建超时（>40 分钟），已主动取消远端运行",
      });
    });

    return { projectId, runId, workflowRunId, ok: false, reason: "timeout" };
  },
);

/** 每天清理一次超过 7 天的产物（本地临时目录和 Storage），洛杉矶时间凌晨 3 点 */
export const cleanupArtifactsDaily = inngest.createFunction(
  {
    id: "cleanup-codegen-artifacts",
    name: "Cleanup expired codegen artifacts",
    retries: 1,
    triggers: [{ cron: "TZ=America/Los_Angeles 0 3 * * *" }],
  },
  async ({ step }) => {
    const artifacts = await step.run("cleanup-artifacts", async () => {
      const { cleanupAllArtifacts } = await import("@/lib/codegen/artifacts-cleanup");
      return cleanupAllArtifacts();
    });
    // 顺带清理过期的限流计数
    await step.run("cleanup-rate-limits", async () => {
      const { cleanupOldRateLimitEvents } = await import("@/lib/auth/rate-limit-supabase");
      await cleanupOldRateLimitEvents();
    });
    return artifacts;
  },
);

const DAILY_MAINTENANCE_CLEANUP_RPCS = [
  "clean_analytics_events",
  "clean_old_audit_logs",
  "clean_synced_queue",
  "clean_publish_history",
  "clean_old_versions",
] as const;

/** 每日执行一次到期的月度代码生成配额重置、过期邀请与巡检清理（H-13，铁律 16 调度闭环） */
export const resetMonthlyQuotasDaily = inngest.createFunction(
  {
    id: "reset-monthly-quotas-daily",
    name: "Reset due monthly codegen quotas and run daily maintenance cleanups",
    retries: 1,
    triggers: [{ cron: "TZ=America/Los_Angeles 5 0 * * *" }],
  },
  async ({ step }) => {
    const quotaReset = await step.run("reset-monthly-quotas", async () => {
      const { getSupabaseAdmin } = await import("@/lib/supabase");
      const { error } = await getSupabaseAdmin().rpc("reset_monthly_quotas");
      if (error) {
        throw new Error(`reset_monthly_quotas 执行失败：${error.message}`);
      }
      return { ok: true };
    });
    const invitesExpired = await step.run("clean-expired-invites", async () => {
      const { getSupabaseAdmin } = await import("@/lib/supabase");
      const { data, error } = await getSupabaseAdmin().rpc("clean_expired_invites");
      if (error) {
        console.warn("[resetMonthlyQuotasDaily] clean_expired_invites skipped:", error.message);
        return { cleaned: 0 };
      }
      return { cleaned: Number(data ?? 0) };
    });
    const maintenanceCleanups = await step.run(
      "run-daily-maintenance-cleanups",
      async () => {
        const { getSupabaseAdmin } = await import("@/lib/supabase");
        const admin = getSupabaseAdmin();
        const summary: Record<string, { ok: boolean; cleaned: number }> = {};
        for (const rpcName of DAILY_MAINTENANCE_CLEANUP_RPCS) {
          try {
            const { data, error } = await admin.rpc(rpcName);
            if (error) {
              console.warn(
                `[resetMonthlyQuotasDaily] ${rpcName} skipped:`,
                error.message,
              );
              summary[rpcName] = { ok: false, cleaned: 0 };
            } else {
              summary[rpcName] = { ok: true, cleaned: Number(data ?? 0) };
            }
          } catch (err) {
            console.warn(
              `[resetMonthlyQuotasDaily] ${rpcName} threw:`,
              err instanceof Error ? err.message : err,
            );
            summary[rpcName] = { ok: false, cleaned: 0 };
          }
        }
        return summary;
      },
    );
    return { quotaReset, invitesExpired, maintenanceCleanups };
  },
);

export const codegenInngestFunctions = [
  flutterCodegen,
  wechatCodegen,
  harmonyCodegen,
  flutterDesktopGhaPoll,
  cleanupArtifactsDaily,
  resetMonthlyQuotasDaily,
];
