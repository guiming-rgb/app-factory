import { NextRequest, NextResponse } from "next/server";

import { requireAdmin } from "@/lib/auth/require-admin";
import { getSupabaseAdmin } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const auth = await requireAdmin();
  if (!auth.ok) return auth.response;
  const status = req.nextUrl.searchParams.get("status") || "open";
  if (!["open", "triaged", "resolved", "all"].includes(status)) {
    return NextResponse.json({ error: "无效状态" }, { status: 400 });
  }

  let query = getSupabaseAdmin()
    .from("codegen_feedback")
    .select("id, project_id, run_id, rating, feedback, category, status, priority, resolution, created_at, updated_at")
    .order("created_at", { ascending: false })
    .limit(100);
  if (status !== "all") query = query.eq("status", status);
  const { data, error } = await query;
  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  return NextResponse.json({ tickets: data ?? [] });
}

export async function PATCH(req: NextRequest) {
  const auth = await requireAdmin();
  if (!auth.ok) return auth.response;
  const body = await req.json().catch(() => ({}));
  const { id, status, resolution } = body as Record<string, unknown>;
  if (typeof id !== "string" || !["triaged", "resolved"].includes(String(status))) {
    return NextResponse.json({ error: "id/status 无效" }, { status: 400 });
  }
  const now = new Date().toISOString();
  const { error } = await getSupabaseAdmin()
    .from("codegen_feedback")
    .update({
      status,
      resolution:
        typeof resolution === "string" ? resolution.trim().slice(0, 2000) : null,
      updated_at: now,
      resolved_at: status === "resolved" ? now : null,
    })
    .eq("id", id);
  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
