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
  status: "queued" | "running";
  maxAgeMs: number;
  dispatchedMaxAgeMs?: number;
  staleColumn: "created_at" | "updated_at";
  log: string;
  dispatchedLog?: string;
}): Promise<string[]> {
  const now = Date.now();
  const cutoff = new Date(now - options.maxAgeMs).toISOString();

  let query = getSupabaseAdmin()
    .from("codegen_runs")
    .select("id, created_at, metadata")
    .eq("status", options.status)
    .lt(options.staleColumn, cutoff);

  if (options.projectId) {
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
      if (typeof eventId === "string" && eventId.length > 0) {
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

    const { error: updateError } = await getSupabaseAdmin()
      .from("codegen_runs")
      .update({
        status: "failed",
        log: effectiveLog.slice(0, 4000),
        updated_at: new Date().toISOString(),
      })
      .eq("id", row.id)
      .eq("status", options.status);

    if (updateError) {
      console.warn(
        `[cleanupStaleCodegenRuns] update failed id=${row.id}:`,
        updateError.message,
      );
      continue;
    }
    cleaned.push(String(row.id));
  }
  return cleaned;
}

export async function cleanupStaleCodegenRuns(options?: {
  projectId?: string;
  maxAgeMs?: number;
}): Promise<{ cleaned: string[] }> {
  const queuedMs = options?.maxAgeMs ?? CODEGEN_QUEUED_STALE_MS;
  const runningMs = CODEGEN_RUNNING_STALE_MS;

  const queued = await cleanupByStatus({
    projectId: options?.projectId,
    status: "queued",
    maxAgeMs: queuedMs,
    dispatchedMaxAgeMs: CODEGEN_QUEUED_DISPATCHED_STALE_MS,
    staleColumn: "created_at",
    log: STALE_QUEUED_LOG,
    dispatchedLog: STALE_QUEUED_DISPATCHED_LOG,
  });
  const running = await cleanupByStatus({
    projectId: options?.projectId,
    status: "running",
    maxAgeMs: runningMs,
    staleColumn: "updated_at",
    log: STALE_RUNNING_LOG
  });

  return { cleaned: [...queued, ...running] };
}
