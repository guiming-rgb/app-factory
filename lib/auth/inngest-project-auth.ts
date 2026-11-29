import { NonRetriableError } from "inngest";

import { isAuthEnabled } from "@/lib/auth-config";
import { getSupabaseAdmin } from "@/lib/supabase";

/** 允许编辑/触发/取消/推送项目的工作区角色白名单（显式排除 viewer） */
export const CODEGEN_WRITE_ROLES = new Set(["owner", "admin", "editor"]);

/**
 * Inngest 鉴权/归属拒绝专用错误（继承 NonRetriableError）：
 * onFailure 回调识别该类型后必须立即中止，严禁把越权伪造事件误判为合法任务失败而反伤在途 run/project。
 */
export class InngestAuthorizationError extends NonRetriableError {
  constructor(message: string) {
    super(message);
    this.name = "InngestAuthorizationError";
  }
}

export function isInngestAuthorizationError(err: unknown): boolean {
  if (err instanceof InngestAuthorizationError) return true;
  if (err instanceof Error && err.message.startsWith("forbidden:")) return true;
  return false;
}

/**
 * Inngest 通用写入口鉴权：
 * - 工作区项目（workspace_id 非空）以 workspace_members 角色白名单（owner/admin/editor）为唯一权威，
 *   优先于 projects.owner_id，防止已被移出或降级为 viewer 的原创建者绕过 RBAC；
 * - 个人项目（workspace_id 为空）严格校验 projects.owner_id === userId；
 * - 只读 viewer、非成员及越权请求一律抛 InngestAuthorizationError 永久阻断。
 */
export async function assertInngestProjectAccess(
  projectId: string,
  userId: string | null | undefined
): Promise<void> {
  if (!projectId || typeof projectId !== "string") {
    throw new InngestAuthorizationError("forbidden: missing projectId");
  }

  if (!isAuthEnabled()) {
    return;
  }

  if (!userId || typeof userId !== "string") {
    throw new InngestAuthorizationError("forbidden: missing userId in event payload");
  }

  const supabase = getSupabaseAdmin();
  const { data: project, error } = await supabase
    .from("projects")
    .select("id, owner_id, workspace_id")
    .eq("id", projectId)
    .maybeSingle();

  if (error || !project) {
    throw new InngestAuthorizationError("forbidden: project not found");
  }

  const workspaceId =
    typeof project.workspace_id === "string" ? project.workspace_id : null;
  if (workspaceId) {
    const { data: member, error: memberError } = await supabase
      .from("workspace_members")
      .select("role")
      .eq("workspace_id", workspaceId)
      .eq("user_id", userId)
      .maybeSingle();

    if (
      !memberError &&
      member &&
      CODEGEN_WRITE_ROLES.has(String(member.role ?? ""))
    ) {
      return;
    }

    throw new InngestAuthorizationError(
      "forbidden: workspace role lacks write permission"
    );
  }

  if (project.owner_id === userId) {
    return;
  }

  throw new InngestAuthorizationError("forbidden: project owner mismatch");
}

/**
 * Inngest Codegen 函数入口鉴权：在校验项目写权限之外，严格核验 runId 真实归属于 projectId，
 * 防止跨项目伪造 { projectId: A, runId: B } 篡改或终止他人任务。
 */
export async function assertInngestCodegenRunAccess(
  projectId: string,
  runId: string | null | undefined,
  userId: string | null | undefined
): Promise<void> {
  await assertInngestProjectAccess(projectId, userId);

  if (!runId || typeof runId !== "string") {
    throw new InngestAuthorizationError("forbidden: missing runId");
  }

  const { data: run, error } = await getSupabaseAdmin()
    .from("codegen_runs")
    .select("id, project_id")
    .eq("id", runId)
    .maybeSingle();

  if (error || !run || run.project_id !== projectId) {
    throw new InngestAuthorizationError(
      "forbidden: codegen run does not belong to project"
    );
  }
}

/**
 * Inngest 函数入口：校验 event.data.userId 与 projects.owner_id 一致。
 * Auth 未启用时跳过（向后兼容旧事件）。
 */
export async function assertInngestProjectOwner(
  projectId: string,
  userId: string | null | undefined
): Promise<void> {
  if (!projectId || typeof projectId !== "string") {
    throw new InngestAuthorizationError("forbidden: missing projectId");
  }

  if (!isAuthEnabled()) {
    return;
  }

  if (!userId || typeof userId !== "string") {
    throw new InngestAuthorizationError("forbidden: missing userId in event payload");
  }

  const { data: project, error } = await getSupabaseAdmin()
    .from("projects")
    .select("id, owner_id")
    .eq("id", projectId)
    .maybeSingle();

  if (error || !project) {
    throw new InngestAuthorizationError("forbidden: project not found");
  }

  if (project.owner_id !== userId) {
    throw new InngestAuthorizationError("forbidden: project owner mismatch");
  }
}

/** API 投递 Inngest 时附带 userId（Auth 启用时必填） */
export function inngestUserIdFromSession(
  userId: string | null | undefined
): { userId: string } | Record<string, never> {
  if (!isAuthEnabled() || !userId) {
    return {};
  }
  return { userId };
}
