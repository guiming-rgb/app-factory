import { getSupabaseAdmin } from "@/lib/supabase";
import { checkUsageLimit, recordUsage } from "./usage";

export async function checkProjectCodegenEntitlement(
  projectId: string,
  requestedRuns = 1,
): Promise<{ allowed: boolean; workspaceId: string | null; reason?: string }> {
  const { data: project, error } = await getSupabaseAdmin()
    .from("projects")
    .select("workspace_id")
    .eq("id", projectId)
    .maybeSingle();
  if (error) throw new Error(`读取项目计费归属失败：${error.message}`);
  const workspaceId =
    typeof project?.workspace_id === "string" ? project.workspace_id : null;
  if (!workspaceId) {
    return { allowed: true, workspaceId: null, reason: "legacy-project" };
  }

  const usage = await checkUsageLimit(workspaceId, "codegen");
  const allowed =
    usage.limit === -1 || usage.current + requestedRuns <= usage.limit;
  return {
    allowed,
    workspaceId,
    reason: allowed
      ? undefined
      : `本月代码生成额度不足（${usage.current}/${usage.limit}）`,
  };
}

export async function recordProjectCodegenUsage(
  workspaceId: string | null,
  amount = 1,
): Promise<void> {
  if (!workspaceId || amount <= 0) return;
  await recordUsage(workspaceId, "codegen", amount);
}
