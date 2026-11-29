import { NextResponse } from "next/server";

import { getApiUser, unauthorizedResponse } from "@/lib/auth/api-user";
import { isAuthEnabled } from "@/lib/auth-config";
import { CODEGEN_WRITE_ROLES } from "@/lib/auth/inngest-project-auth";
import { getSupabaseAdmin } from "@/lib/supabase";

export type ProjectWriteCheckResult =
  | { allowed: true }
  | { allowed: false; status: 403 | 404; error: string };

/**
 * 核验指定 userId 是否对 projectId 具有写/生成/推送权限（复用于 HTTP 路由与 Webhook API Key）：
 * - 工作区项目（workspace_id 非空）以 workspace_members 角色白名单（owner/admin/editor）为唯一权威，
 *   优先于 owner_id，杜绝被移出或降级为 viewer 的原创建者绕过 RBAC；
 * - 个人项目（workspace_id 为空）校验 project.owner_id === userId。
 */
export async function checkUserProjectWriteAccess(
  userId: string,
  projectId: string,
): Promise<ProjectWriteCheckResult> {
  const supabase = getSupabaseAdmin();
  const { data: project, error } = await supabase
    .from("projects")
    .select("id, owner_id, workspace_id")
    .eq("id", projectId)
    .maybeSingle();

  if (error || !project) {
    return { allowed: false, status: 404, error: "项目不存在" };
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

    if (memberError || !member) {
      return { allowed: false, status: 403, error: "无权访问此项目" };
    }

    if (!CODEGEN_WRITE_ROLES.has(String(member.role ?? ""))) {
      return {
        allowed: false,
        status: 403,
        error: "只读成员（viewer）无权修改、生成或推送此项目",
      };
    }

    return { allowed: true };
  }

  if (project.owner_id === userId) {
    return { allowed: true };
  }

  return { allowed: false, status: 403, error: "无权操作此项目" };
}

/**
 * HTTP 项目写操作统一权限守卫（独立模块，不破坏既有 require-project-access 局部 mock 单测）：
 * - Auth 关闭时放行；
 * - 工作区项目仅白名单放行 owner / admin / editor，显式拒绝只读 viewer（403）与非成员/被移出创建者（403）；
 * - 个人项目仅放行 owner_id === user.id。
 */
export async function guardProjectWriteAccess(
  projectId: string
): Promise<NextResponse | null> {
  if (!isAuthEnabled()) {
    return null;
  }

  const user = await getApiUser();
  if (!user) {
    return unauthorizedResponse();
  }

  const check = await checkUserProjectWriteAccess(user.id, projectId);
  if (!check.allowed) {
    return NextResponse.json({ error: check.error }, { status: check.status });
  }
  return null;
}

/** 兼容既有导入别名 */
export const guardProjectCodegenWriteAccess = guardProjectWriteAccess;
