import { NextRequest, NextResponse } from "next/server";
import { TEMPLATE_LIBRARY, getTemplateById } from "@/lib/app-spec/template-library";
import { requireAuth } from "@/lib/auth/require-auth";
import { getSupabaseAdmin } from "@/lib/supabase";

export const runtime = "nodejs";

/** GET: 列出所有模板 */
export async function GET(req: NextRequest) {
  const id = req.nextUrl.searchParams.get("id");
  if (id) {
    const t = getTemplateById(id);
    if (!t) return NextResponse.json({ error: "模板不存在" }, { status: 404 });
    return NextResponse.json(t);
  }
  return NextResponse.json({ templates: TEMPLATE_LIBRARY.map(({ id, name, description, category, icon }) => ({ id, name, description, category, icon })) });
}

/** POST: 从模板创建项目 */
export async function POST(req: NextRequest) {
  let quotaUserId: string | null = null;
  let quotaConsumed = false;
  let projectCreated = false;

  try {
    const auth = await requireAuth();
    if (auth.error) return auth.error;

    const body = await req.json();
    const templateId = body.templateId as string;
    const template = getTemplateById(templateId);
    if (!template) return NextResponse.json({ error: "模板不存在" }, { status: 404 });

    const { tryConsumeQuota } = await import("@/lib/auth/quota");
    const quota = await tryConsumeQuota(auth.user.id, "project");
    if (!quota.ok) return NextResponse.json({ error: quota.message }, { status: 403 });
    quotaUserId = auth.user.id;
    quotaConsumed = true;

    const title = body.title || template.name;
    const { data, error } = await getSupabaseAdmin().from("projects").insert({
      title,
      idea: template.description,
      spec_override: template.spec,
      status: "completed",
      owner_id: auth.user.id,
    }).select("id, title").single();

    if (error) {
      if (quotaConsumed && quotaUserId) {
        const { refundQuota } = await import("@/lib/auth/quota");
        await refundQuota(quotaUserId, "project");
        quotaConsumed = false;
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    projectCreated = true;
    return NextResponse.json({ ok: true, project: data });
  } catch (err) {
    if (quotaConsumed && !projectCreated && quotaUserId) {
      const { refundQuota } = await import("@/lib/auth/quota");
      await refundQuota(quotaUserId, "project").catch(() => undefined);
    }
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
