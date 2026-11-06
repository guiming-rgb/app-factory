import type { CodegenRunStatus } from "./types";
import { getSupabaseAdmin } from "@/lib/supabase";

/** queued 长时间未消费（与 CodegenPanel「排队超过 90 秒」提示一致） */
export const CODEGEN_QUEUED_STALE_MS = 90 * 1000;

/** running 心跳超时；覆盖最慢的多轮 analyze / desktop build 正常窗口 */
export const CODEGEN_RUNNING_STALE_MS = 45 * 60 * 1000;

/** @deprecated 使用 QUEUED/RUNNING 分项阈值 */
export const CODEGEN_STALE_RUN_MAX_AGE_MS = CODEGEN_RUNNING_STALE_MS;

const STALE_QUEUED_LOG =
  "stale queued cleanup: 排队超时未消费（Inngest 未启动或端口不一致），已自动标记 failed";

const STALE_RUNNING_LOG =
  "stale running cleanup: 生成超时未结束，已自动标记 failed";

async function cleanupByStatus(options: {
  projectId?: string;
  status: "queued" | "running";
  maxAgeMs: number;
  staleColumn: "created_at" | "updated_at";
  log: string;
}): Promise<string[]> {
  const cutoff = new Date(Date.now() - options.maxAgeMs).toISOString();

  let query = getSupabaseAdmin()
    .from("codegen_runs")
    .select("id")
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
  for (const row of data ?? []) {
    const { error: updateError } = await getSupabaseAdmin()
      .from("codegen_runs")
      .update({
        status: "failed",
        log: options.log.slice(0, 4000),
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
    staleColumn: "created_at",
    log: STALE_QUEUED_LOG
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
