import { NextRequest, NextResponse } from "next/server";
import { getApiUser } from "@/lib/auth/api-user";
import { guardProjectAccess } from "@/lib/auth/require-project-access";
import { guardProjectWriteAccess } from "@/lib/auth/project-write-access";
import { getSupabaseAdmin } from "@/lib/supabase";
import { createProjectMemory } from "@/lib/memories/server";

export const runtime = "nodejs";

export async function POST(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const denied = await guardProjectAccess(params.id);
    if (denied) return denied;
    const writeDenied = await guardProjectWriteAccess(params.id);
    if (writeDenied) return writeDenied;
    const user = await getApiUser();

    const body = await req.json().catch(() => ({}));
    const { rating, feedback, runId, category } = body as Record<string, unknown>;
    const allowedCategories = new Set([
      "general",
      "build",
      "preview",
      "requirements",
      "publishing",
    ]);

    if (typeof rating !== "number" || rating < 1 || rating > 5) {
      return NextResponse.json({ error: "rating 需为 1-5" }, { status: 400 });
    }
    if (
      typeof category === "string"
      && !allowedCategories.has(category)
    ) {
      return NextResponse.json({ error: "不支持的反馈分类" }, { status: 400 });
    }
    if (runId != null && typeof runId !== "string") {
      return NextResponse.json({ error: "runId 格式错误" }, { status: 400 });
    }

    const admin = getSupabaseAdmin();
    if (typeof runId === "string") {
      const { data: run } = await admin
        .from("codegen_runs")
        .select("id")
        .eq("id", runId)
        .eq("project_id", params.id)
        .maybeSingle();
      if (!run) {
        return NextResponse.json({ error: "codegen 记录不属于当前项目" }, { status: 400 });
      }
    }

    const feedbackText =
      typeof feedback === "string" ? feedback.trim().slice(0, 2000) : "";
    const priority = rating <= 2 ? "high" : "normal";
    const { error: insertError } = await admin.from("codegen_feedback").insert({
      project_id: params.id,
      run_id: runId || null,
      rating,
      feedback: feedbackText || null,
      category: typeof category === "string" ? category : "general",
      status: "open",
      priority,
    });
    if (insertError) throw insertError;

    if (priority === "high" && feedbackText) {
      await createProjectMemory({
        projectId: params.id,
        userId: user?.id ?? null,
        content: `上次生成的高优先级反馈：${feedbackText}`,
        memoryType: "feedback",
        importance: 0.95,
      });
    }

    return NextResponse.json({ ok: true, priority, addedToNextRun: priority === "high" });
  } catch (err) {
    console.error("[feedback]", err);
    return NextResponse.json({ error: "操作失败，请稍后重试" }, { status: 500 });
  }
}

export async function GET(
  _req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const denied = await guardProjectAccess(params.id);
    if (denied) return denied;

    const { data } = await getSupabaseAdmin()
      .from("codegen_feedback")
      .select("*")
      .eq("project_id", params.id)
      .order("created_at", { ascending: false })
      .limit(20);

    return NextResponse.json({ feedbacks: data ?? [] });
  } catch (err) {
    console.error("[feedback]", err);
    return NextResponse.json({ error: "操作失败，请稍后重试" }, { status: 500 });
  }
}
