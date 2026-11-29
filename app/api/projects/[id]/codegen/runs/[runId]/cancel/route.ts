import { NextResponse } from "next/server";

import { getApiUser, unauthorizedResponse } from "@/lib/auth/api-user";
import { isAuthEnabled } from "@/lib/auth-config";
import { guardProjectCodegenWriteAccess } from "@/lib/auth/project-write-access";
import { guardProjectAccess } from "@/lib/auth/require-project-access";
import {
  CodegenRunMetadataStatusError,
  mergeCodegenRunMetadata,
} from "@/lib/codegen/merge-run-metadata";
import { getCodegenRun, updateCodegenRun } from "@/lib/codegen/runs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function bestEffortCleanupRemote(runId: string): Promise<void> {
  try {
    const { cleanupForgeRemoteResources } = await import(
      "@/lib/codegen/flutter-async-pipeline"
    );
    await cleanupForgeRemoteResources(runId);
  } catch (err) {
    console.warn(
      `[codegen/cancel] cleanupForgeRemoteResources failed (${runId}):`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

export async function POST(
  _req: Request,
  { params }: { params: { id: string; runId: string } }
) {
  try {
    const user = await getApiUser();
    if (isAuthEnabled() && !user) {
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
        { error: "仅 queued/running 可取消", status: run.status },
        { status: 409 }
      );
    }

    let currentStatus = run.status;
    if (currentStatus === "queued") {
      try {
        await updateCodegenRun(
          run.id,
          { status: "failed", log: "用户在任务启动前取消" },
          { fromStatus: "queued" },
        );
        await bestEffortCleanupRemote(run.id);
        return NextResponse.json({ ok: true, runId: run.id, status: "failed" });
      } catch {
        const latest = await getCodegenRun(run.id);
        if (latest?.status === "running") {
          currentStatus = "running";
        } else {
          return NextResponse.json(
            {
              error: "任务状态已变更，当前不可取消",
              status: latest?.status ?? "unknown",
            },
            { status: 409 },
          );
        }
      }
    }

    try {
      await mergeCodegenRunMetadata(
        run.id,
        {
          cancelRequested: true,
          cancelRequestedAt: new Date().toISOString(),
          cancelRequestedBy: user?.id ?? null,
        },
        { allowedStatuses: ["running"] },
      );
    } catch (err: unknown) {
      if (err instanceof CodegenRunMetadataStatusError) {
        return NextResponse.json(
          { error: "任务已结束，无法取消", status: err.currentStatus },
          { status: 409 },
        );
      }
      throw err;
    }

    await bestEffortCleanupRemote(run.id);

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
