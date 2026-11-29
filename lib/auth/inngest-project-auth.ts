import { NonRetriableError } from "inngest";

import { isAuthEnabled } from "@/lib/auth-config";
import { getSupabaseAdmin } from "@/lib/supabase";

/** 允许触发/取消代码生成的工作区角色白名单（显式排除 viewer） */
export const CODEGEN_WRITE_ROLES = new Set(["owner", "admin", "editor"]);

/**
 * Inngest 通用写入口鉴权：
 * - 项目所有者（projects.owner_id === userId）放行；
 * - 工作区项目允许 workspace_members 中 role IN ('owner', 'admin', 'editor') 的协作成员；
 * - 只读 viewer、非成员及越权请求一律抛 NonRetriableError 永久阻断。
 */
export async function assertInngestProjectAccess(
  projectId: string,
  userId: string | null | undefined
): Promise<void> {
  if (!projectId || typeof projectId !== "string") {
    throw new NonRetriableError("forbidden: missing projectId");
  }

  if (!isAuthEnabled()) {
    return;
  }

  if (!userId || typeof userId !== "string") {
    throw new NonRetriableError("forbidden: missing userId in event payload");
  }

  const supabase = getSupabaseAdmin();
  const { data: project, error } = await supabase
    .from("projects")
    .select("id, owner_id, workspace_id")
    .eq("id", projectId)
    .maybeSingle();

  if (error || !project) {
    throw new NonRetriableError("forbidden: project not found");
  }

  if (project.owner_id === userId) {
    return;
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

    throw new NonRetriableError(
      "forbidden: workspace role lacks codegen permission"
    );
  }

  throw new NonRetriableError("forbidden: project owner mismatch");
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
    throw new NonRetriableError("forbidden: missing projectId");
  }

  if (!isAuthEnabled()) {
    return;
  }

  if (!userId || typeof userId !== "string") {
    throw new NonRetriableError("forbidden: missing userId in event payload");
  }

  const { data: project, error } = await getSupabaseAdmin()
    .from("projects")
    .select("id, owner_id")
    .eq("id", projectId)
    .maybeSingle();

  if (error || !project) {
    throw new NonRetriableError("forbidden: project not found");
  }

  if (project.owner_id !== userId) {
    throw new NonRetriableError("forbidden: project owner mismatch");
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
