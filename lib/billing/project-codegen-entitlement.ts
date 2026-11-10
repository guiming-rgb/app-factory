import { getUserQuota, incrementUsage } from "@/lib/auth/quota";
import { getSupabaseAdmin } from "@/lib/supabase";
import { checkUsageLimit, recordUsage } from "./usage";

export type CodegenEntitlement = {
  allowed: boolean;
  workspaceId: string | null;
  ownerId: string | null;
  reason?: string;
};

export class CodegenQuotaError extends Error {}

/** 工作区项目走工作区套餐，其余走项目所有者的个人配额 */
export async function checkProjectCodegenEntitlement(
  projectId: string,
  requestedRuns = 1,
): Promise<CodegenEntitlement> {
  const { data: project, error } = await getSupabaseAdmin()
    .from("projects")
    .select("workspace_id, owner_id")
    .eq("id", projectId)
    .maybeSingle();
  if (error) throw new Error(`读取项目计费归属失败：${error.message}`);
  const workspaceId =
    typeof project?.workspace_id === "string" ? project.workspace_id : null;
  const ownerId = typeof project?.owner_id === "string" ? project.owner_id : null;

  if (workspaceId) {
    const usage = await checkUsageLimit(workspaceId, "codegen");
    const allowed =
      usage.limit === -1 || usage.current + requestedRuns <= usage.limit;
    return {
      allowed,
      workspaceId,
      ownerId,
      reason: allowed
        ? undefined
        : `本月代码生成额度不足（${usage.current}/${usage.limit}）`,
    };
  }

  // 未开启登录时项目没有所有者，无从计量
  if (!ownerId) return { allowed: true, workspaceId: null, ownerId: null };

  const quota = await getUserQuota(ownerId);
  const allowed =
    quota.tier !== "free" || quota.codegenUsed + requestedRuns <= quota.codegenLimit;
  return {
    allowed,
    workspaceId: null,
    ownerId,
    reason: allowed
      ? undefined
      : `免费版代码生成配额已用完（${quota.codegenUsed}/${quota.codegenLimit}）。升级 Pro 解锁更多。`,
  };
}

export async function recordProjectCodegenUsage(
  entitlement: Pick<CodegenEntitlement, "workspaceId" | "ownerId">,
  amount = 1,
): Promise<void> {
  if (amount <= 0) return;
  // 生成已经做完了：记账失败只记日志，不能让成功的生成返回 500、用户重试又生成一次
  try {
    if (entitlement.workspaceId) {
      await recordUsage(entitlement.workspaceId, "codegen", amount);
      return;
    }
    const ownerId = entitlement.ownerId;
    if (!ownerId) return;
    for (let i = 0; i < amount; i++) {
      await incrementUsage(ownerId, "codegen");
    }
  } catch (error) {
    console.warn("[codegen] 记录生成用量失败：", error instanceof Error ? error.message : String(error));
  }
}

/** 额度不足时抛错。所有真实触发生成的路径都要过这里 */
export async function requireCodegenEntitlement(
  projectId: string,
): Promise<CodegenEntitlement> {
  const entitlement = await checkProjectCodegenEntitlement(projectId);
  if (!entitlement.allowed) {
    throw new CodegenQuotaError(entitlement.reason ?? "代码生成额度不足");
  }
  return entitlement;
}

export async function withCodegenEntitlement<T>(
  projectId: string,
  run: () => Promise<T>,
): Promise<T> {
  const entitlement = await requireCodegenEntitlement(projectId);
  const result = await run();
  await recordProjectCodegenUsage(entitlement);
  return result;
}
