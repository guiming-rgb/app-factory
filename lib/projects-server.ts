import { listCodegenRuns } from "@/lib/codegen/runs";
import { enrichCodegenRuns } from "@/lib/codegen/run-response";
import { isAuthEnabled } from "@/lib/auth-config";
import { verifyUserCanReadProject } from "@/lib/auth/require-project-access";
import { getSupabaseAdmin } from "@/lib/supabase";
import {
  getProjectUsageSummary,
  type ProjectUsageSummary
} from "@/lib/usage-logs";

const LIST_LIMIT = 50;

export type ProjectListItem = {
  id: string;
  title: string;
  status: string;
  created_at: string;
  updated_at: string;
};

/**
 * 权威列出用户有权读取的项目（供 SSR 页面与 GET /api/projects 复用）：
 * - Auth 关闭时返回全部项目（前 limit 条）；
 * - Auth 开启时返回：个人项目（owner_id = userId 且 workspace_id IS NULL）
 *   + 当前所属 workspace_members 全部工作区项目（显式排除已被移出工作区的旧项目）。
 */
export async function listAccessibleProjectsForUser(
  userId?: string | null,
  limit = LIST_LIMIT,
): Promise<ProjectListItem[]> {
  const supabase = getSupabaseAdmin();

  if (!isAuthEnabled()) {
    const { data, error } = await supabase
      .from("projects")
      .select("id, title, status, created_at, updated_at")
      .order("created_at", { ascending: false })
      .limit(limit);
    if (error) {
      throw new Error(`查询项目列表失败：${error.message}`);
    }
    return (data ?? []) as ProjectListItem[];
  }

  if (!userId) {
    return [];
  }

  const { data: memberships, error: memError } = await supabase
    .from("workspace_members")
    .select("workspace_id")
    .eq("user_id", userId);
  if (memError) {
    throw new Error(`查询工作区成员关系失败：${memError.message}`);
  }
  const memberWorkspaceIds = [
    ...new Set(
      (memberships ?? [])
        .map((m: { workspace_id?: unknown }) => m.workspace_id)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];

  const { data: personalProjects, error: personalError } = await supabase
    .from("projects")
    .select("id, title, status, created_at, updated_at")
    .eq("owner_id", userId)
    .is("workspace_id", null)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (personalError) {
    throw new Error(`查询个人项目失败：${personalError.message}`);
  }

  let workspaceProjects: ProjectListItem[] = [];
  if (memberWorkspaceIds.length > 0) {
    const { data: wsRows, error: wsError } = await supabase
      .from("projects")
      .select("id, title, status, created_at, updated_at")
      .in("workspace_id", memberWorkspaceIds)
      .order("created_at", { ascending: false })
      .limit(limit);
    if (wsError) {
      throw new Error(`查询工作区项目失败：${wsError.message}`);
    }
    workspaceProjects = (wsRows ?? []) as ProjectListItem[];
  }

  const merged = new Map<string, ProjectListItem>();
  for (const row of [...((personalProjects ?? []) as ProjectListItem[]), ...workspaceProjects]) {
    if (!merged.has(row.id)) {
      merged.set(row.id, row);
    }
  }

  return [...merged.values()]
    .sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")))
    .slice(0, limit);
}

export async function listProjectsForPage(
  ownerUserId?: string | null
): Promise<ProjectListItem[] | null> {
  try {
    if (isAuthEnabled() && !ownerUserId) {
      return [];
    }
    return await listAccessibleProjectsForUser(ownerUserId, LIST_LIMIT);
  } catch (e) {
    console.error("[listProjectsForPage]", e);
    return null;
  }
}

export async function getProjectDetailForPage(
  projectId: string,
  ownerUserId?: string | null
) {
  try {
    if (isAuthEnabled() && !ownerUserId) {
      return null;
    }

    const supabase = getSupabaseAdmin();

    const { data: project, error: projectError } = await supabase
      .from("projects")
      .select("*")
      .eq("id", projectId)
      .maybeSingle();

    if (projectError || !project) {
      return null;
    }

    if (isAuthEnabled()) {
      const allowed = await verifyUserCanReadProject(
        ownerUserId!,
        project as { owner_id?: unknown; workspace_id?: unknown },
      );
      if (!allowed) {
        return null;
      }
    }

    const { data: runs, error: runsError } = await supabase
      .from("agent_runs")
      .select("*")
      .eq("project_id", projectId)
      .order("created_at", { ascending: true });

    if (runsError) {
      console.error("[getProjectDetailForPage] runs", runsError.message);
      return null;
    }

    const usage = await getProjectUsageSummary(projectId, supabase);

    let codegenRuns: Awaited<ReturnType<typeof enrichCodegenRuns>> = [];
    try {
      const rawRuns = await listCodegenRuns(projectId, 8, supabase);
      codegenRuns = await enrichCodegenRuns(rawRuns, projectId);
    } catch (e) {
      console.warn("[getProjectDetailForPage] codegen_runs", e);
    }

    return { project, runs: runs ?? [], usage, codegenRuns };
  } catch (e) {
    console.error("[getProjectDetailForPage]", e);
    return null;
  }
}

export type { ProjectUsageSummary };
