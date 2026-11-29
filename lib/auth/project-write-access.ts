import { NextResponse } from "next/server";

import { getApiUser, unauthorizedResponse } from "@/lib/auth/api-user";
import { isAuthEnabled } from "@/lib/auth-config";
import { CODEGEN_WRITE_ROLES } from "@/lib/auth/inngest-project-auth";
import { getSupabaseAdmin } from "@/lib/supabase";

/**
 * HTTP 代码生成/取消写入口权限守卫（独立模块，不破坏既有 require-project-access 局部 mock 单测）：
 * - Auth 关闭时放行；
 * - 项目 owner_id === user.id 放行；
 * - 工作区项目仅白名单放行 owner / admin / editor，显式拒绝只读 viewer（403）与非成员（403/404）。
 */
export async function guardProjectCodegenWriteAccess(
  projectId: string
): Promise<NextResponse | null> {
  if (!isAuthEnabled()) {
    return null;
  }

  const user = await getApiUser();
  if (!user) {
    return unauthorizedResponse();
  }

  const supabase = getSupabaseAdmin();
  const { data: project, error } = await supabase
    .from("projects")
    .select("id, owner_id, workspace_id")
    .eq("id", projectId)
    .maybeSingle();

  if (error || !project) {
    return NextResponse.json({ error: "项目不存在" }, { status: 404 });
  }

  if (project.owner_id === user.id) {
    return null;
  }

  const workspaceId =
    typeof project.workspace_id === "string" ? project.workspace_id : null;
  if (workspaceId) {
    const { data: member, error: memberError } = await supabase
      .from("workspace_members")
      .select("role")
      .eq("workspace_id", workspaceId)
      .eq("user_id", user.id)
      .maybeSingle();

    if (memberError || !member) {
      return NextResponse.json({ error: "无权访问此项目" }, { status: 403 });
    }

    if (!CODEGEN_WRITE_ROLES.has(String(member.role ?? ""))) {
      return NextResponse.json(
        { error: "只读成员（viewer）无权触发或取消代码生成" },
        { status: 403 }
      );
    }

    return null;
  }

  return NextResponse.json({ error: "无权操作此项目" }, { status: 403 });
}
