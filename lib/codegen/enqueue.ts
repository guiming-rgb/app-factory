import { inngestUserIdFromSession } from "@/lib/auth/inngest-project-auth";
import type { CodegenEntitlement } from "@/lib/billing/project-codegen-entitlement";
import { checkCodegenInngestPreflight } from "@/lib/codegen/inngest-preflight";
import { mergeCodegenRunMetadata } from "@/lib/codegen/merge-run-metadata";
import { inngest } from "@/lib/inngest/client";
import { cleanupStaleCodegenRuns } from "@/lib/codegen/stale-runs";
import {
  createCodegenRun,
  markCodegenRunFailed,
  type CodegenTarget
} from "@/lib/codegen/runs";

const EVENT_BY_TARGET: Record<
  CodegenTarget,
  | "project/codegen.flutter.requested"
  | "project/codegen.wechat.requested"
  | "project/codegen.harmony.requested"
> = {
  flutter: "project/codegen.flutter.requested",
  wechat: "project/codegen.wechat.requested",
  harmony: "project/codegen.harmony.requested"
};

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : "codegen 任务投递失败";
}

/**
 * 判断 Flutter 请求是否走 Phase 3B Inngest 4 步异步流水线（默认关闭，保护既有本地开发与同步单测）：
 * - CODEGEN_ASYNC_INNGEST_ENABLED=0 强制走同步；
 * - CODEGEN_ASYNC_INNGEST_ENABLED=1 显式走异步；
 * - CODEGEN_FEATURE_FORGE_ENABLED=1 且 Inngest preflight 就绪时自动走异步。
 */
export async function shouldUseAsyncFlutterCodegen(): Promise<boolean> {
  if (process.env.CODEGEN_ASYNC_INNGEST_ENABLED === "0") return false;
  if (process.env.CODEGEN_ASYNC_INNGEST_ENABLED === "1") return true;
  if (process.env.CODEGEN_FEATURE_FORGE_ENABLED === "1") {
    const preflight = await checkCodegenInngestPreflight();
    return preflight.ok;
  }
  return false;
}

/**
 * 异步生成：投递 Inngest 事件，由 lib/inngest/codegen-functions.ts 执行。
 * 写入 inngestEventId / billingEntitlement 快照供 queued 10 分钟阈值与终态幂等记账使用。
 */
export async function enqueueCodegenJob(input: {
  projectId: string;
  target: CodegenTarget;
  userId?: string;
  entitlement?: Pick<CodegenEntitlement, "workspaceId" | "ownerId">;
}) {
  await cleanupStaleCodegenRuns({ projectId: input.projectId });

  const preflight = await checkCodegenInngestPreflight();
  if (!preflight.ok) {
    const run = await createCodegenRun({
      projectId: input.projectId,
      target: input.target
    });
    if (!run.executionClaimed) {
      return run;
    }
    const msg = `${preflight.message}${preflight.hint ? ` · ${preflight.hint}` : ""}`;
    await markCodegenRunFailed(run.id, msg.slice(0, 4000));
    throw new Error(msg);
  }

  const run = await createCodegenRun({
    projectId: input.projectId,
    target: input.target
  });
  if (!run.executionClaimed) {
    return run;
  }

  let eventId: string | null = null;
  try {
    const sent = (await inngest.send({
      name: EVENT_BY_TARGET[input.target],
      data: {
        projectId: input.projectId,
        runId: run.id,
        ...inngestUserIdFromSession(input.userId)
      }
    })) as { ids?: string[] } | undefined;
    eventId = sent?.ids?.[0] ?? `dispatched:${run.id}`;
  } catch (eventError: unknown) {
    const message = getErrorMessage(eventError);
    await markCodegenRunFailed(
      run.id,
      `后台任务投递失败：${message}`
    );
    throw new Error(`后台任务投递失败：${message}`);
  }

  // 持久化派发回执与计费归属快照（供 stale-runs 10 分钟排队窗口与 Step 4b 幂等记账使用）
  try {
    await mergeCodegenRunMetadata(run.id, {
      executionMode: "inngest",
      billingMode: "on_complete",
      inngestEventId: eventId,
      inngestDispatchedAt: new Date().toISOString(),
      ...(input.entitlement
        ? {
            billingEntitlement: {
              workspaceId: input.entitlement.workspaceId,
              ownerId: input.entitlement.ownerId,
            },
          }
        : {}),
    });
  } catch (metaErr) {
    console.warn("[enqueueCodegenJob] merge metadata warning:", metaErr);
  }

  return run;
}
