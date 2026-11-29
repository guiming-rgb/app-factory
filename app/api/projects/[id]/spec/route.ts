import { NextRequest, NextResponse } from "next/server";

import { resolveSpecForCodegen } from "@/lib/app-spec/resolve-spec";
import {
  buildManagedBackendShell,
  preserveManagedBackendState,
} from "@/lib/app-spec/managed-backend";
import { validateAppSpec } from "@/lib/app-spec/validate";
import { assessSpecQuality } from "@/lib/app-spec/spec-quality";
import { guardProjectWriteAccess } from "@/lib/auth/project-write-access";
import { fetchProjectWithAccess } from "@/lib/auth/require-project-access";
import { getSupabaseAdmin } from "@/lib/supabase";

export const runtime = "nodejs";

export async function GET(
  _req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const projectId = params.id;

    const access = await fetchProjectWithAccess<{
      id: string;
      title: string;
      idea: string;
      final_report: string | null;
      status: string;
      spec_override: unknown;
    }>(projectId, "id, title, idea, final_report, status, spec_override");
    if (!access.ok) {
      return access.response;
    }
    const project = access.project;

    const result = await resolveSpecForCodegen({
      id: project.id,
      title: project.title ?? "未命名",
      idea: project.idea,
      final_report: project.final_report,
      spec_override: project.spec_override
    });

    return NextResponse.json({
      spec: result.spec,
      source: result.source,
      warning: result.warning ?? null,
      hasReport: Boolean(project.final_report?.trim()),
      quality: assessSpecQuality(result.spec),
      specOverride: project.spec_override ?? null
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Spec 生成失败";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

/**
 * PUT: 保存用户编辑的 Spec（写入 projects.spec_override）
 * P0: Spec 编辑交互
 */
export async function PUT(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const projectId = params.id;

    const access = await fetchProjectWithAccess<{
      id: string;
      spec_override?: unknown;
    }>(projectId, "id, spec_override");
    if (!access.ok) {
      return access.response;
    }

    const writeDenied = await guardProjectWriteAccess(projectId);
    if (writeDenied) {
      return writeDenied;
    }

    const body = await req.json().catch(() => null);
    const spec = (body as Record<string, unknown> | null)?.spec;
    if (!spec || typeof spec !== "object") {
      return NextResponse.json(
        { error: "请求体需包含 spec 字段（JSON 对象）" },
        { status: 400 }
      );
    }

    // 校验 Spec 合法性
    const validation = validateAppSpec(spec);
    if (!validation.ok) {
      return NextResponse.json(
        {
          error: "Spec 校验失败",
          details: validation.errors
        },
        { status: 422 }
      );
    }

    // 强制剥离客户端传入的托管后端凭据/projectRef，并保留服务端已落库的受保护绑定（A-06）
    const safeSpec = preserveManagedBackendState(
      validation.spec,
      access.project.spec_override,
    );

    const { error } = await getSupabaseAdmin()
      .from("projects")
      .update({
        spec_override: safeSpec,
        updated_at: new Date().toISOString()
      })
      .eq("id", projectId);

    if (error) {
      return NextResponse.json(
        { error: `保存 Spec 失败：${error.message}` },
        { status: 500 }
      );
    }

    // 保存版本历史 (P2)：失败时告诉调用方，不再静默（以前触发器一直报错，历史从没记上过）
    let versionWarning: string | undefined;
    try {
      const { saveSpecVersion } = await import("@/lib/app-spec/spec-versions");
      await saveSpecVersion(projectId, safeSpec as Record<string, unknown>);
    } catch (versionErr) {
      console.warn("[spec/route] version save failed:", versionErr);
      versionWarning = `Spec 已保存，但版本历史没记上：${versionErr instanceof Error ? versionErr.message : String(versionErr)}`;
    }

    return NextResponse.json({
      ok: true,
      ...(versionWarning ? { versionWarning } : {}),
      spec: safeSpec,
      source: "user-edited"
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "保存 Spec 失败";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

/**
 * DELETE: 重置 spec_override，回退到 LLM 自动提取
 * P0: Spec 编辑交互
 */
export async function DELETE(
  _req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const projectId = params.id;

    const access = await fetchProjectWithAccess<{
      id: string;
      spec_override?: unknown;
    }>(projectId, "id, spec_override");
    if (!access.ok) {
      return access.response;
    }

    const writeDenied = await guardProjectWriteAccess(projectId);
    if (writeDenied) {
      return writeDenied;
    }

    // 若项目已部署托管云库，仅清除用户编辑内容而保留服务端托管绑定壳，防再次部署产生孤儿付费云库（R11-3）
    const nextOverride = buildManagedBackendShell(access.project.spec_override);

    const { error } = await getSupabaseAdmin()
      .from("projects")
      .update({
        spec_override: nextOverride,
        updated_at: new Date().toISOString()
      })
      .eq("id", projectId);

    if (error) {
      return NextResponse.json(
        { error: `重置 Spec 失败：${error.message}` },
        { status: 500 }
      );
    }

    return NextResponse.json({ ok: true, source: "report-llm" });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "重置 Spec 失败";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
