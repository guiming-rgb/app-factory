import { NextRequest, NextResponse } from "next/server";

import { enrichCodegenRun } from "@/lib/codegen/run-response";
import { syncDesktopGhaIfNeeded } from "@/lib/codegen/sync-desktop-gha";
import { getCodegenRun } from "@/lib/codegen/runs";
import { guardProjectAccess } from "@/lib/auth/require-project-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(
  _req: NextRequest,
  { params }: { params: { id: string; runId: string } }
) {
  try {
    const { id: projectId, runId } = params;

    const denied = await guardProjectAccess(projectId);
    if (denied) {
      return denied;
    }

    let run = await getCodegenRun(runId);
    if (!run || run.project_id !== projectId) {
      return NextResponse.json({ error: "codegen 记录不存在" }, { status: 404 });
    }

    // 桌面构建状态同步是顺带的：GitHub 出错不能让整个查询失败（刚成功的生成会被显示成失败）
    try {
      await syncDesktopGhaIfNeeded(run);
      run = (await getCodegenRun(runId)) ?? run;
    } catch (syncError) {
      console.warn("[codegen/runs] 同步桌面构建状态失败：", syncError instanceof Error ? syncError.message : String(syncError));
    }

    const enriched = await enrichCodegenRun(run, projectId);

    return NextResponse.json({
      run: enriched,
      downloadUrl: enriched.downloadUrl,
      downloadMacUrl: enriched.downloadMacUrl,
      downloadMacGithubUrl: enriched.downloadMacGithubUrl,
      downloadWinUrl: enriched.downloadWinUrl,
      previewUrl: enriched.previewUrl
    }, {
      headers: { "Cache-Control": "no-store" }
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "查询 codegen 记录失败";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
