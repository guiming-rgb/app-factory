/**
 * P3-18: GDPR / 个保法 数据删除
 * POST /api/user/delete — 删除当前用户的所有数据
 *
 * 删除范围：
 * - projects（owner_id = 用户）及其关联的 agent_runs、codegen_runs、memories
 * - user_github_connections、user_quotas、user_profiles
 * - Supabase Auth 账号
 */
import { NextResponse } from "next/server";

import { requireAuth } from "@/lib/auth/require-auth";
import { hasNonTerminalStripeSubscription } from "@/lib/billing/subscriptions";
import { getSupabaseAdmin } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function isMissingRelationOrColumnError(message: string): boolean {
  return /does not exist|schema cache|could not find the table|column .* does not exist/i.test(
    message,
  );
}

export async function POST() {
  const auth = await requireAuth();
  if (auth.error) return auth.error;

  const userId = auth.user.id;
  const supabase = getSupabaseAdmin();
  const errors: string[] = [];

  // 0. 前置计费防护（Fail-Closed）：若名下仍有未终结 Stripe 付费订阅的工作区，严禁删除任何数据以免留下悬空扣款
  const { data: ownedWs, error: ownedWsErr } = await supabase
    .from("workspaces")
    .select("id")
    .eq("owner_id", userId);
  if (ownedWsErr) {
    return NextResponse.json(
      { error: `校验名下工作区失败：${ownedWsErr.message}` },
      { status: 500 },
    );
  }
  const ownedWsIds = (ownedWs ?? []).map((w: { id: string }) => String(w.id));
  const ownedWsIdSet = new Set(ownedWsIds);

  if (ownedWsIds.length > 0) {
    const { data: ownedSubs, error: ownedSubsErr } = await supabase
      .from("workspace_subscriptions")
      .select("workspace_id, stripe_subscription_id, status")
      .in("workspace_id", ownedWsIds);
    if (ownedSubsErr) {
      return NextResponse.json(
        { error: `校验工作区订阅状态失败：${ownedSubsErr.message}` },
        { status: 500 },
      );
    }
    const blockingSub = (ownedSubs ?? []).find((sub: Record<string, unknown>) =>
      hasNonTerminalStripeSubscription(sub),
    );
    if (blockingSub) {
      return NextResponse.json(
        {
          error:
            "您名下仍有未终结的 Stripe 付费订阅工作区，请先取消订阅或转让工作区所有权后再注销账号",
        },
        { status: 409 },
      );
    }
  }

  // 1. 获取可删项目（个人项目 + 自有工作区下全部项目，含协作成员所建项目以防删工作区撞 23503 外键）
  //    以及用户在他方团队工作区中创建的待移交项目
  const { data: authoredProjects, error: projectsReadErr } = await supabase
    .from("projects")
    .select("id, workspace_id")
    .eq("owner_id", userId);
  if (projectsReadErr) {
    return NextResponse.json(
      { error: `读取用户项目失败：${projectsReadErr.message}` },
      { status: 500 },
    );
  }

  let ownedWsProjects: Array<{ id: string; workspace_id?: string | null }> = [];
  if (ownedWsIds.length > 0) {
    const { data: wsProjRows, error: wsProjErr } = await supabase
      .from("projects")
      .select("id, workspace_id")
      .in("workspace_id", ownedWsIds);
    if (wsProjErr) {
      return NextResponse.json(
        { error: `读取自有工作区项目失败：${wsProjErr.message}` },
        { status: 500 },
      );
    }
    ownedWsProjects = (wsProjRows ?? []) as Array<{
      id: string;
      workspace_id?: string | null;
    }>;
  }

  const deletableProjectIdSet = new Set<string>();
  const teamProjectsToTransfer: Array<{ id: string; workspaceId: string }> = [];

  for (const p of ownedWsProjects) {
    deletableProjectIdSet.add(String(p.id));
  }
  for (const p of (authoredProjects ?? []) as Array<{
    id: string;
    workspace_id?: string | null;
  }>) {
    const wsId =
      typeof p.workspace_id === "string" && p.workspace_id.length > 0
        ? p.workspace_id
        : null;
    if (!wsId || ownedWsIdSet.has(wsId)) {
      deletableProjectIdSet.add(String(p.id));
    } else {
      teamProjectsToTransfer.push({ id: String(p.id), workspaceId: wsId });
    }
  }
  const deletableProjectIds = [...deletableProjectIdSet];

  // 1.5 先全量校验每个待移交团队项目的目标 owner，全部校验通过后再执行更新（避免半途 409 部分改主）
  if (teamProjectsToTransfer.length > 0) {
    const teamWsIds = [...new Set(teamProjectsToTransfer.map((p) => p.workspaceId))];
    const { data: teamWorkspaces, error: teamWsErr } = await supabase
      .from("workspaces")
      .select("id, owner_id")
      .in("id", teamWsIds);
    if (teamWsErr) {
      return NextResponse.json(
        { error: `读取团队工作区所有者失败：${teamWsErr.message}` },
        { status: 500 },
      );
    }
    const wsOwnerMap = new Map<string, string>();
    for (const ws of (teamWorkspaces ?? []) as Array<{ id: string; owner_id?: string }>) {
      if (ws.id && ws.owner_id) {
        wsOwnerMap.set(String(ws.id), String(ws.owner_id));
      }
    }

    const transferPlan: Array<{ id: string; targetOwnerId: string }> = [];
    for (const tp of teamProjectsToTransfer) {
      const targetOwnerId = wsOwnerMap.get(tp.workspaceId);
      if (!targetOwnerId || targetOwnerId === userId) {
        return NextResponse.json(
          { error: `无法移交团队项目 ${tp.id} 的所有权，请先联系工作区管理员处理` },
          { status: 409 },
        );
      }
      transferPlan.push({ id: tp.id, targetOwnerId });
    }

    for (const item of transferPlan) {
      const { error: transferErr } = await supabase
        .from("projects")
        .update({ owner_id: item.targetOwnerId })
        .eq("id", item.id);
      if (transferErr) {
        return NextResponse.json(
          { error: `移交团队项目所有权失败：${transferErr.message}` },
          { status: 500 },
        );
      }
    }
  }

  // 2. 删除可删项目的关联数据（含 share_links 按 project_id 清理，防误用不存在的 user_id 列）
  if (deletableProjectIds.length > 0) {
    const projectChildTables = [
      "agent_runs",
      "codegen_runs",
      "memories",
      "spec_versions",
      "codegen_versions",
      "codegen_feedback",
      "share_links",
      "project_members",
    ];
    for (const table of projectChildTables) {
      const { error } = await supabase
        .from(table)
        .delete()
        .in("project_id", deletableProjectIds);
      if (error && !isMissingRelationOrColumnError(error.message)) {
        errors.push(`${table}: ${error.message}`);
      }
    }

    // 3. 仅删除可删项目本身（严禁按 owner_id 全表误删已移交的团队项目）
    const { error } = await supabase
      .from("projects")
      .delete()
      .in("id", deletableProjectIds);
    if (error) errors.push(`projects: ${error.message}`);
  }

  // 3.5 对保留的团队资产置空指向当前 userId 的无级联外键，防止阻塞 deleteUser
  const nullableUserRefs: Array<{ table: string; column: string }> = [
    { table: "spec_versions", column: "created_by" },
    { table: "project_members", column: "invited_by" },
    { table: "project_collaborators", column: "invited_by" },
  ];
  for (const ref of nullableUserRefs) {
    const { error } = await supabase
      .from(ref.table)
      .update({ [ref.column]: null })
      .eq(ref.column, userId);
    if (error && !isMissingRelationOrColumnError(error.message)) {
      errors.push(`${ref.table}.${ref.column}: ${error.message}`);
    }
  }

  // 4. 删除用户关联数据（包含 api_keys / subscriptions / custom_templates / project_members；share_links 已按 project_id 清理）
  const userTables = [
    "api_keys",
    "user_github_connections",
    "user_quotas",
    "subscriptions",
    "custom_templates",
    "project_members",
  ];
  for (const table of userTables) {
    const { error } = await supabase.from(table).delete().eq("user_id", userId);
    if (error && !isMissingRelationOrColumnError(error.message)) {
      errors.push(`${table}: ${error.message}`);
    }
  }

  // 5. 删除 workspace 关联（严格检查每一步 error，不静默吞错）
  const { error: rmSelfMemErr } = await supabase
    .from("workspace_members")
    .delete()
    .eq("user_id", userId);
  if (rmSelfMemErr && !isMissingRelationOrColumnError(rmSelfMemErr.message)) {
    errors.push(`workspace_members(self): ${rmSelfMemErr.message}`);
  }
  if (ownedWsIds.length > 0) {
    const { error: rmOwnedMemErr } = await supabase
      .from("workspace_members")
      .delete()
      .in("workspace_id", ownedWsIds);
    if (rmOwnedMemErr && !isMissingRelationOrColumnError(rmOwnedMemErr.message)) {
      errors.push(`workspace_members(owned): ${rmOwnedMemErr.message}`);
    }
    const { error: rmOwnedWsErr } = await supabase
      .from("workspaces")
      .delete()
      .in("id", ownedWsIds);
    if (rmOwnedWsErr) {
      errors.push(`workspaces: ${rmOwnedWsErr.message}`);
    }
  }

  // 6. 删除 user_profiles（真实主键列名为 user_id；兼容旧环境回退 id）
  const { error: profileErr } = await supabase
    .from("user_profiles")
    .delete()
    .eq("user_id", userId);
  if (profileErr) {
    if (/column .*user_id.* does not exist/i.test(profileErr.message)) {
      const { error: fallbackErr } = await supabase
        .from("user_profiles")
        .delete()
        .eq("id", userId);
      if (fallbackErr && !isMissingRelationOrColumnError(fallbackErr.message)) {
        errors.push(`user_profiles: ${fallbackErr.message}`);
      }
    } else if (!isMissingRelationOrColumnError(profileErr.message)) {
      errors.push(`user_profiles: ${profileErr.message}`);
    }
  }

  // 7. 删除 Supabase Auth 账号
  const { error: authErr } = await supabase.auth.admin.deleteUser(userId);
  if (authErr) errors.push(`auth.user: ${authErr.message}`);

  if (errors.length > 0) {
    console.error("[user/delete] 部分删除失败:", errors);
    return NextResponse.json({
      ok: false,
      message: "部分数据删除失败，请联系 support@app-factory.dev",
      errors: errors.slice(0, 10)
    }, { status: 500 });
  }

  return NextResponse.json({
    ok: true,
    message: "你的所有数据已被删除。感谢使用 App 生产工厂。",
    deletedProjects: deletableProjectIds.length,
    transferredTeamProjects: teamProjectsToTransfer.length,
  });
}
