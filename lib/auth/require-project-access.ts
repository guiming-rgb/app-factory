import type { User } from "@supabase/supabase-js";
import { NextResponse } from "next/server";

import { getApiUser, unauthorizedResponse } from "@/lib/auth/api-user";
import { isAuthEnabled } from "@/lib/auth-config";
import { getSupabaseAdmin } from "@/lib/supabase";
import {
  getSupabaseForUserRead,
  getSupabaseForUserRequest
} from "@/lib/supabase/request-client";

function ensureAccessFieldsInSelect(select: string): string {
  if (select === "*") {
    return select;
  }
  const parts = select
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.includes("owner_id")) {
    parts.push("owner_id");
  }
  if (!parts.includes("workspace_id")) {
    parts.push("workspace_id");
  }
  return parts.join(", ");
}

/**
 * 项目读权限权威核验：
 * - 工作区项目（workspace_id 非空）：以 workspace_members 成员身份为唯一权威（含 owner/admin/editor/viewer），
 *   显式拒绝已被移出工作区的原 owner_id 创建者，防止借缓存下载等读接口拖走团队资产；
 * - 个人项目（workspace_id 为空）：校验 project.owner_id === userId。
 */
export async function verifyUserCanReadProject(
  userId: string,
  project: { owner_id?: unknown; workspace_id?: unknown },
): Promise<boolean> {
  const workspaceId =
    typeof project.workspace_id === "string" && project.workspace_id.length > 0
      ? project.workspace_id
      : null;

  if (workspaceId) {
    const supabase = getSupabaseAdmin();
    const { data: member, error: memberError } = await supabase
      .from("workspace_members")
      .select("role")
      .eq("workspace_id", workspaceId)
      .eq("user_id", userId)
      .maybeSingle();
    return !memberError && Boolean(member);
  }

  return project.owner_id === userId;
}

type AccessDenied = { ok: false; response: NextResponse };
type AccessGranted<T> = { ok: true; user: User | null; project: T };

/**
 * Auth 启用时校验 session + 工作区成员权威归属；通过返回 null，否则返回应直接 return 的 Response。
 */
export async function guardProjectAccess(
  projectId: string
): Promise<NextResponse | null> {
  const user = await getApiUser();
  if (isAuthEnabled() && !user) {
    return unauthorizedResponse();
  }
  if (!isAuthEnabled()) {
    return null;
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

  const allowed = await verifyUserCanReadProject(user!.id, project);
  if (!allowed) {
    return NextResponse.json({ error: "项目不存在" }, { status: 404 });
  }
  return null;
}

/** 单次查询：取项目字段；Auth 启用时按工作区成员权威语义核验归属 */
export async function fetchProjectWithAccess<T = Record<string, unknown>>(
  projectId: string,
  select: string
): Promise<AccessDenied | AccessGranted<T>> {
  const user = await getApiUser();
  if (isAuthEnabled() && !user) {
    return { ok: false, response: unauthorizedResponse() };
  }

  const supabase = getSupabaseAdmin();
  const selectFields = ensureAccessFieldsInSelect(select);

  const { data: project, error } = await supabase
    .from("projects")
    .select(selectFields)
    .eq("id", projectId)
    .maybeSingle();

  if (error || !project) {
    return {
      ok: false,
      response: NextResponse.json({ error: "项目不存在" }, { status: 404 })
    };
  }

  if (isAuthEnabled()) {
    const allowed = await verifyUserCanReadProject(
      user!.id,
      project as { owner_id?: unknown; workspace_id?: unknown },
    );
    if (!allowed) {
      return {
        ok: false,
        response: NextResponse.json({ error: "项目不存在" }, { status: 404 })
      };
    }
  }

  return { ok: true, user, project: project as T };
}

export { getSupabaseForUserRead, getSupabaseForUserRequest };
