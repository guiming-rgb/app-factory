import { NextResponse } from "next/server";

import { getApiUser, unauthorizedResponse } from "@/lib/auth/api-user";
import { guardProjectCodegenWriteAccess } from "@/lib/auth/project-write-access";
import { guardProjectAccess } from "@/lib/auth/require-project-access";
import { mergeCodegenRunMetadata } from "@/lib/codegen/merge-run-metadata";
import { getCodegenRun, markCodegenRunFailed } from "@/lib/codegen/runs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  _req: Request,
  { params }: { params: { id: string; runId: string } }
) {
  try {
    const user = await getApiUser();
    if (!user) {
      return unauthorizedResponse();
    }

    const denied = await guardProjectAccess(params.id);
    if (denied) {
      return denied;
    }
    const writeDenied = await guardProjectCodegenWriteAccess(params.id);
    if (writeDenied) {
      return writeDenied;
    }

    const run = await getCodegenRun(params.runId);
    if (!run || run.project_id !== params.id) {
      return NextResponse.json({ error: "codegen 记录不存在" }, { status: 404 });
    }

    if (run.status !== "queued" && run.status !== "running") {
      return NextResponse.json(
        { error: "仅 queued/running 可取消" },
        { status: 400 }
      );
    }

    if (run.status === "queued") {
      await markCodegenRunFailed(run.id, "用户在任务启动前取消");
      return NextResponse.json({ ok: true, runId: run.id, status: "failed" });
    }

    await mergeCodegenRunMetadata(run.id, {
      cancelRequested: true,
      cancelRequestedAt: new Date().toISOString(),
      cancelRequestedBy: user.id,
    });

    return NextResponse.json({
      ok: true,
      runId: run.id,
      status: "running",
      cancelRequested: true,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "取消失败";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
