import type { CodegenRunStatus } from "./types";
import { getSupabaseAdmin } from "@/lib/supabase";

/** 未派发或未获 Inngest 回执的 queued 过期阈值（与 CodegenPanel「排队超过 90 秒」提示一致） */
export const CODEGEN_QUEUED_STALE_MS = 90 * 1000;

/** 已获 Inngest 回执（含 inngestEventId）的 queued 排队阈值：覆盖 concurrency=3 并发等待窗口，防误杀 */
export const CODEGEN_QUEUED_DISPATCHED_STALE_MS = 10 * 60 * 1000;

/** running 心跳超时；覆盖最慢的多轮 analyze / desktop build 正常窗口 */
export const CODEGEN_RUNNING_STALE_MS = 45 * 60 * 1000;

/** @deprecated 使用 QUEUED/RUNNING 分项阈值 */
export const CODEGEN_STALE_RUN_MAX_AGE_MS = CODEGEN_RUNNING_STALE_MS;

const STALE_QUEUED_LOG =
  "stale queued cleanup: 排队超时未消费（Inngest 未启动或端口不一致），已自动标记 failed";

const STALE_QUEUED_DISPATCHED_LOG =
  "stale queued cleanup: Inngest 队列等待超过 10 分钟未启动，已自动标记 failed";

const STALE_RUNNING_LOG =
  "stale running cleanup: 生成超时未结束，已自动标记 failed";

async function cleanupByStatus(options: {
  projectId?: string;
  projectIds?: string[];
  status: "queued" | "running";
  maxAgeMs: number;
  dispatchedMaxAgeMs?: number;
  staleColumn: "created_at" | "updated_at";
  log: string;
  dispatchedLog?: string;
}): Promise<string[]> {
  if (options.projectIds && options.projectIds.length === 0) {
    return [];
  }

  const now = Date.now();
  const cutoff = new Date(now - options.maxAgeMs).toISOString();

  const table = getSupabaseAdmin().from("codegen_runs");
  const selected =
    table && typeof (table as { select?: unknown }).select === "function"
      ? table.select("id, created_at, metadata")
      : null;
  const byStatus =
    selected && typeof (selected as { eq?: unknown }).eq === "function"
      ? selected.eq("status", options.status)
      : null;
  if (!byStatus || typeof (byStatus as { lt?: unknown }).lt !== "function") {
    return [];
  }

  let query = byStatus.lt(options.staleColumn, cutoff);

  if (options.projectIds && options.projectIds.length > 0) {
    if (options.projectIds.length === 1) {
      if (typeof (query as { eq?: unknown }).eq !== "function") return [];
      query = query.eq("project_id", options.projectIds[0]!);
    } else {
      if (typeof (query as { in?: unknown }).in !== "function") return [];
      query = query.in("project_id", options.projectIds);
    }
  } else if (options.projectId) {
    if (typeof (query as { eq?: unknown }).eq !== "function") return [];
    query = query.eq("project_id", options.projectId);
  }

  const { data, error } = await query;
  if (error) {
    console.warn("[cleanupStaleCodegenRuns]", error.message);
    return [];
  }

  const cleaned: string[] = [];
  for (const row of (data ?? []) as Array<{
    id: string;
    created_at?: string;
    metadata?: Record<string, unknown> | null;
  }>) {
    let effectiveLog = options.log;
    if (options.status === "queued" && options.dispatchedMaxAgeMs) {
      const eventId = row.metadata?.inngestEventId;
      const isInngestDispatched =
        (typeof eventId === "string" && eventId.length > 0) ||
        row.metadata?.executionMode === "inngest";
      if (isInngestDispatched) {
        const createdMs = Date.parse(String(row.created_at ?? ""));
        if (
          Number.isFinite(createdMs) &&
          now - createdMs < options.dispatchedMaxAgeMs
        ) {
          // 合法排队等待 Inngest 并发槽位，未达 10 分钟上限不误杀
          continue;
        }
        effectiveLog = options.dispatchedLog ?? options.log;
      }
    }

    let updateQuery = getSupabaseAdmin()
      .from("codegen_runs")
      .update({
        status: "failed",
        log: effectiveLog.slice(0, 4000),
        updated_at: new Date().toISOString(),
      })
      .eq("id", row.id)
      .eq("status", options.status);

    // 补齐 CAS 时间戳条件，防止查询与写库之间恰好收到心跳更新的活跃任务被误杀
    if (typeof (updateQuery as { lt?: unknown }).lt === "function") {
      updateQuery = updateQuery.lt(options.staleColumn, cutoff);
    }
    if (typeof (updateQuery as { select?: unknown }).select === "function") {
      updateQuery = (
        updateQuery as unknown as {
          select: (cols: string) => typeof updateQuery;
        }
      ).select("id");
    }

    const { data: updatedRows, error: updateError } = (await updateQuery) as {
      data?: unknown;
      error: { message: string } | null;
    };

    if (updateError) {
      console.warn(
        `[cleanupStaleCodegenRuns] update failed id=${row.id}:`,
        updateError.message,
      );
      continue;
    }
    // CAS 未命中（查询与更新之间已更新心跳或变更状态）时严禁记入 cleaned 或取消远端构建
    if (Array.isArray(updatedRows) && updatedRows.length === 0) {
      continue;
    }

    // 若清理的是超时 running 任务且挂有远端 GHA 记录，尽力取消远端运行并删除候选包
    if (options.status === "running" && row.metadata?.forgeRemoteGha) {
      try {
        const { cleanupForgeRemoteResources } = await import(
          "@/lib/codegen/flutter-async-pipeline"
        );
        await cleanupForgeRemoteResources(String(row.id));
      } catch (cleanupErr) {
        console.warn(
          `[cleanupStaleCodegenRuns] remote cleanup skipped id=${row.id}:`,
          cleanupErr instanceof Error ? cleanupErr.message : cleanupErr
        );
      }
    }

    cleaned.push(String(row.id));
  }
  return cleaned;
}

export async function cleanupStaleCodegenRuns(options?: {
  projectId?: string;
  projectIds?: string[];
  maxAgeMs?: number;
}): Promise<{ cleaned: string[] }> {
  if (options?.projectIds && options.projectIds.length === 0) {
    return { cleaned: [] };
  }

  const queuedMs = options?.maxAgeMs ?? CODEGEN_QUEUED_STALE_MS;
  const runningMs = CODEGEN_RUNNING_STALE_MS;

  // 若批量项目数超过 100，分片避免过长 IN 子句
  if (options?.projectIds && options.projectIds.length > 100) {
    const cleanedAll: string[] = [];
    for (let i = 0; i < options.projectIds.length; i += 100) {
      const slice = options.projectIds.slice(i, i + 100);
      const part = await cleanupStaleCodegenRuns({
        projectIds: slice,
        maxAgeMs: options.maxAgeMs,
      });
      cleanedAll.push(...part.cleaned);
    }
    return { cleaned: cleanedAll };
  }

  const queued = await cleanupByStatus({
    projectId: options?.projectId,
    projectIds: options?.projectIds,
    status: "queued",
    maxAgeMs: queuedMs,
    dispatchedMaxAgeMs: CODEGEN_QUEUED_DISPATCHED_STALE_MS,
    staleColumn: "created_at",
    log: STALE_QUEUED_LOG,
    dispatchedLog: STALE_QUEUED_DISPATCHED_LOG,
  });
  const running = await cleanupByStatus({
    projectId: options?.projectId,
    projectIds: options?.projectIds,
    status: "running",
    maxAgeMs: runningMs,
    staleColumn: "updated_at",
    log: STALE_RUNNING_LOG
  });

  return { cleaned: [...queued, ...running] };
}
