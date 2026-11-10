import { inngestUserIdFromSession } from "@/lib/auth/inngest-project-auth";
import { checkCodegenInngestPreflight } from "@/lib/codegen/inngest-preflight";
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
 * 异步生成：投递 Inngest 事件，由 lib/inngest/codegen-functions.ts 执行。
 * 目前还没有调用方，界面上的生成都走同步路由；第 3 步差异功能要拆成多步异步时接入。
 * 失败收尾在 handleCodegenFailure（重试用完后把 run 记为失败）
 */
export async function enqueueCodegenJob(input: {
  projectId: string;
  target: CodegenTarget;
  userId?: string;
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

  try {
    await inngest.send({
      name: EVENT_BY_TARGET[input.target],
      data: {
        projectId: input.projectId,
        runId: run.id,
        ...inngestUserIdFromSession(input.userId)
      }
    });
  } catch (eventError: unknown) {
    const message = getErrorMessage(eventError);
    await markCodegenRunFailed(
      run.id,
      `后台任务投递失败：${message}`
    );
    throw new Error(`后台任务投递失败：${message}`);
  }

  return run;
}
