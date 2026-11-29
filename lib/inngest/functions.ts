import { inngest } from "@/lib/inngest/client";
import {
  InngestAuthorizationError,
  assertInngestProjectAccess,
  isInngestAuthorizationError,
} from "@/lib/auth/inngest-project-auth";
import { codegenInngestFunctions } from "@/lib/inngest/codegen-functions";

/**
 * P2-15 / W-03: 每个 Agent 独立 Inngest step，避免单 step 超时。
 * retries=1 + runProjectWorkflowAgent 幂等（已完成 Agent 跳过）。
 */
export const generateProjectReport = inngest.createFunction(
  {
    id: "generate-project-report",
    name: "Generate Project Report",
    retries: 1,
    concurrency: { limit: 3 },
    triggers: [{ event: "project/generate.requested" }],
    onFailure: async ({ event, error }) => {
      // 鉴权失败绝不把在途或已完成项目改写为 failed
      if (isInngestAuthorizationError(error)) return;

      const original = event.data.event?.data as
        | { projectId?: string }
        | undefined;
      const projectId = original?.projectId;
      if (!projectId) return;

      const { markProjectFailed } = await import("@/lib/workflow");
      await markProjectFailed(projectId, error.message);
    },
  },
  async ({ event, step }) => {
    const projectId = event.data.projectId as string;
    const userId = event.data.userId as string | undefined;

    if (!projectId || typeof projectId !== "string") {
      throw new InngestAuthorizationError("forbidden: 缺少 projectId");
    }

    await assertInngestProjectAccess(projectId, userId);

    const plan = await step.run("workflow-plan", async () => {
      const { getProjectWorkflowPlan } = await import("@/lib/workflow");
      return getProjectWorkflowPlan(projectId);
    });

    if (plan.action === "skip") {
      return {
        projectId,
        status: "skipped" as const,
        reason: plan.reason,
      };
    }

    await step.run("phase0-research", async () => {
      const { getSupabaseAdmin } = await import("@/lib/supabase");
      const { previewPhase0Research } = await import("@/lib/research/pipeline");
      const { data } = await getSupabaseAdmin()
        .from("projects")
        .select("idea")
        .eq("id", projectId)
        .single();
      return previewPhase0Research((data?.idea as string | undefined) ?? "");
    });

    for (const agentCode of plan.agentCodes) {
      await step.run(`agent-${agentCode}`, async () => {
        const { runProjectWorkflowAgent } = await import("@/lib/workflow");
        return runProjectWorkflowAgent(projectId, agentCode);
      });
    }

    const result = await step.run("workflow-finalize", async () => {
      const { finalizeProjectWorkflow } = await import("@/lib/workflow");
      return finalizeProjectWorkflow(projectId);
    });

    return { ...result, projectId };
  },
);

export const inngestFunctions = [
  generateProjectReport,
  ...codegenInngestFunctions,
];
