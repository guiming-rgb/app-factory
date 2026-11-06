import { requireProjectOwner } from "@/lib/auth/require-auth";
import { randomBytes } from "crypto";
import { NextRequest, NextResponse } from "next/server";

import { fetchProjectWithAccess } from "@/lib/auth/require-project-access";
import { resolveSpecForCodegen } from "@/lib/app-spec/resolve-spec";
import { generateCreateTableDDL } from "@/lib/app-spec/generate-ddl";
import { provisionSupabaseBackend } from "@/lib/supabase/provision";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST: 一键部署 Supabase 后端（建表 + RLS）
 * P0: Supabase 自动化
 */
export async function POST(
  _req: NextRequest,
  { params }: { params: { id: string } }
) {
  const projectId = params.id;

  try {
    const owner = await requireProjectOwner(projectId);
    if (owner.error) return owner.error;

    const access = await fetchProjectWithAccess<{
      id: string;
      title: string;
      idea: string;
      final_report: string | null;
      spec_override: unknown;
    }>(projectId, "id, title, idea, final_report, spec_override");
    if (!access.ok) return access.response;

    const project = access.project;

    // 构建 Spec 并生成 DDL
    const buildResult = await resolveSpecForCodegen(project);

    const ddl = generateCreateTableDDL(buildResult.spec);
    const appName = buildResult.spec.appName;
    const targets =
      buildResult.spec.targets && typeof buildResult.spec.targets === "object"
        ? buildResult.spec.targets as Record<string, unknown>
        : {};
    const backend =
      targets.backend && typeof targets.backend === "object"
        ? targets.backend as Record<string, unknown>
        : {};

    if (
      typeof backend.projectRef === "string"
      && typeof backend.url === "string"
      && typeof backend.anonKey === "string"
    ) {
      return NextResponse.json({
        ok: true,
        alreadyProvisioned: true,
        projectRef: backend.projectRef,
        url: backend.url,
        hint: "项目级托管后端已存在，无需重复创建",
      });
    }

    // 执行部署
    const result = await provisionSupabaseBackend({
      appName,
      sql: ddl.fullSql,
      dbPassword: randomBytes(32).toString("base64url"),
      region:
        typeof backend.regionHint === "string"
          ? backend.regionHint
          : undefined,
    });

    if (result.projectRef && result.url && result.anonKey) {
      const specWithBackend = {
        ...buildResult.spec,
        targets: {
          ...targets,
          backend: {
            ...backend,
            provider: "supabase",
            projectRef: result.projectRef,
            url: result.url,
            anonKey: result.anonKey,
            provisionStatus: result.ok ? "ready" : "ddl_failed",
            provisionedAt: new Date().toISOString(),
          },
        },
      };
      const { error: persistError } = await owner.supabase
        .from("projects")
        .update({ spec_override: specWithBackend })
        .eq("id", projectId);
      if (persistError) {
        return NextResponse.json(
          { error: "后端已创建，但连接配置保存失败，请联系支持", projectRef: result.projectRef },
          { status: 500 },
        );
      }
    }

    return NextResponse.json({
      ok: result.ok,
      tablesCreated: result.tablesCreated,
      sqlExecuted: result.sqlExecuted,
      sqlPreview: ddl.fullSql.slice(0, 3000),
      errors: result.errors,
      projectRef: result.projectRef,
      url: result.url,
      hint: result.ok
        ? `独立后端已就绪，已创建 ${result.tablesCreated.length} 张表`
        : "独立后端已创建，但 DDL 未全部执行，请查看 errors 后重试。",
    });
  } catch (err) {
    console.error("[POST /api/projects/[id]/provision]", err);
    return NextResponse.json(
      { error: "部署失败，请稍后重试" },
      { status: 500 }
    );
  }
}
