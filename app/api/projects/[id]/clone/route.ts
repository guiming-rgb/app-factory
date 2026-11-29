import { NextRequest, NextResponse } from "next/server";
import { stripManagedBackendFields } from "@/lib/app-spec/managed-backend";
import { guardProjectWriteAccess } from "@/lib/auth/project-write-access";
import { getSupabaseAdmin } from "@/lib/supabase";
import { fetchProjectWithAccess } from "@/lib/auth/require-project-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST: 克隆项目（复制 Spec + 想法 + 记忆）
 * 方向 B-3：项目克隆/模板化
 */
export async function POST(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  let quotaUserId: string | null = null;
  let quotaConsumed = false;
  let projectCreated = false;

  try {
    const access = await fetchProjectWithAccess<{
      id: string; title: string; idea: string; spec_override: unknown; owner_id: string | null;
    }>(params.id, "id, title, idea, spec_override, owner_id");
    if (!access.ok) return access.response;

    const writeDenied = await guardProjectWriteAccess(params.id);
    if (writeDenied) return writeDenied;

    const body = await req.json().catch(() => ({}));
    const newTitle = (typeof body.title === "string" && body.title.trim()) ? body.title.trim() : `${access.project.title} (副本)`;

    // 扣减并归属到当前发起克隆的用户（开启登录时绝不盗刷原创建者配额）
    const targetOwnerId = access.user?.id ?? access.project.owner_id ?? null;
    if (targetOwnerId) {
      const { tryConsumeQuota } = await import("@/lib/auth/quota");
      const quota = await tryConsumeQuota(targetOwnerId, "project");
      if (!quota.ok) return NextResponse.json({ error: quota.message }, { status: 403 });
      quotaUserId = targetOwnerId;
      quotaConsumed = true;
    }

    const supabase = getSupabaseAdmin();

    // 创建新项目（剥离原项目的托管后端凭据/projectRef，杜绝克隆项目指向原库）
    const { data: cloned, error } = await supabase.from("projects").insert({
      title: newTitle,
      idea: access.project.idea,
      spec_override: stripManagedBackendFields(access.project.spec_override),
      owner_id: targetOwnerId,
      status: "pending",
    }).select("id, title").single();

    if (error || !cloned) {
      if (quotaConsumed && quotaUserId) {
        const { refundQuota } = await import("@/lib/auth/quota");
        await refundQuota(quotaUserId, "project");
        quotaConsumed = false;
      }
      return NextResponse.json({ error: `克隆失败: ${error?.message}` }, { status: 500 });
    }
    projectCreated = true;

    // 复制记忆（best-effort，不阻塞已创建好的克隆项目）
    const { data: memories } = await supabase.from("memories").select("memory_type, content, importance").eq("project_id", params.id).limit(10);
    if (memories?.length) {
      await supabase.from("memories").insert(
        memories.map((m: Record<string, unknown>) => ({ ...m, project_id: cloned.id, id: undefined }))
      );
    }

    return NextResponse.json({ ok: true, cloned: { id: cloned.id, title: cloned.title } });
  } catch (err) {
    if (quotaConsumed && !projectCreated && quotaUserId) {
      const { refundQuota } = await import("@/lib/auth/quota");
      await refundQuota(quotaUserId, "project").catch(() => undefined);
    }
    return NextResponse.json({ error: err instanceof Error ? err.message : "克隆失败" }, { status: 500 });
  }
}
