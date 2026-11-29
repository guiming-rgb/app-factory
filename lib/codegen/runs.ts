import type { SupabaseClient } from "@supabase/supabase-js";

import { getSupabaseAdmin } from "@/lib/supabase";
import type { CodegenTarget, CodegenRunStatus, CodegenRunRow } from "./types";

// Re-export types for backward compatibility
export type { CodegenTarget, CodegenRunStatus, CodegenRunRow };

export type ClaimedCodegenRun = CodegenRunRow & {
  /** true 仅表示当前调用成功插入并取得了 executor 执行权 */
  executionClaimed: boolean;
};

export class CodegenRunTerminalError extends Error {}
export class CodegenRunCancelledError extends CodegenRunTerminalError {}

/**
 * 查询某项目指定平台下当前活跃（queued/running）的 run（用于 HTTP 重入优先返回 202，避免误弹 402）。
 * 若测试环境未配置 Supabase 且未 mock 客户端则安全退回空对象；真实 DB 错误正常向上抛出。
 */
export async function findActiveCodegenRuns(
  projectId: string,
  targets: CodegenTarget[],
): Promise<Partial<Record<CodegenTarget, CodegenRunRow>>> {
  if (targets.length === 0) return {};

  let supabase: ReturnType<typeof getSupabaseAdmin>;
  try {
    supabase = getSupabaseAdmin();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/Missing (NEXT_PUBLIC_SUPABASE_URL|SUPABASE_SERVICE_ROLE_KEY)/.test(msg)) {
      return {};
    }
    throw err;
  }

  // 先清理该项目的过期僵尸任务（闭环 R6-1），避免 2 小时前未消费 queued 永久短路返回 202
  const { cleanupStaleCodegenRuns } = await import("@/lib/codegen/stale-runs");
  await cleanupStaleCodegenRuns({ projectId });

  const query = supabase.from("codegen_runs").select("*");
  if (
    !query ||
    typeof (query as { eq?: unknown }).eq !== "function"
  ) {
    return {};
  }

  const scoped = query.eq("project_id", projectId);
  if (typeof (scoped as { in?: unknown }).in !== "function") {
    return {};
  }

  const { data, error } = await scoped
    .in("target", targets)
    .in("status", ["queued", "running"])
    .order("created_at", { ascending: false });

  if (error) {
    throw new Error(`查询 active codegen_runs 失败：${error.message}`);
  }

  const out: Partial<Record<CodegenTarget, CodegenRunRow>> = {};
  for (const row of (data ?? []) as CodegenRunRow[]) {
    if (!out[row.target]) {
      out[row.target] = row;
    }
  }
  return out;
}

export async function createCodegenRun(input: {
  projectId: string;
  target: CodegenTarget;
  initialMetadata?: Record<string, unknown>;
}): Promise<ClaimedCodegenRun> {
  const { cleanupStaleCodegenRuns } = await import("@/lib/codegen/stale-runs");
  await cleanupStaleCodegenRuns({ projectId: input.projectId });

  // 幂等性检查：如果已有 queued/running 的 run，直接返回（防重复点击）
  const { data: existing, error: existingError } = await getSupabaseAdmin()
    .from("codegen_runs")
    .select("*")
    .eq("project_id", input.projectId)
    .eq("target", input.target)
    .in("status", ["queued", "running"])
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (existingError) {
    throw new Error(`查询 active codegen_run 失败：${existingError.message}`);
  }
  if (existing) {
    return { ...(existing as CodegenRunRow), executionClaimed: false };
  }

  const { data, error } = await getSupabaseAdmin()
    .from("codegen_runs")
    .insert({
      project_id: input.projectId,
      target: input.target,
      status: "queued",
      ...(input.initialMetadata ? { metadata: input.initialMetadata } : {}),
    })
    .select("*")
    .single();

  if (error?.code === "23505") {
    const { data: active, error: activeError } = await getSupabaseAdmin()
      .from("codegen_runs")
      .select("*")
      .eq("project_id", input.projectId)
      .eq("target", input.target)
      .in("status", ["queued", "running"])
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (activeError || !active) {
      throw new Error(
        `并发创建 codegen_run 后读取 active run 失败：${activeError?.message ?? "not found"}`,
      );
    }
    return { ...(active as CodegenRunRow), executionClaimed: false };
  }

  if (error || !data) {
    throw new Error(`创建 codegen_runs 失败：${error?.message ?? "unknown"}`);
  }
  return { ...(data as CodegenRunRow), executionClaimed: true };
}

export async function getCodegenRun(
  runId: string,
): Promise<CodegenRunRow | null> {
  const { data, error } = await getSupabaseAdmin()
    .from("codegen_runs")
    .select("*")
    .eq("id", runId)
    .maybeSingle();

  if (error) throw new Error(error.message);
  return (data as CodegenRunRow | null) ?? null;
}

export async function listCodegenRuns(
  projectId: string,
  limit = 20,
  client?: SupabaseClient,
): Promise<CodegenRunRow[]> {
  const db = client ?? getSupabaseAdmin();
  const { data, error } = await db
    .from("codegen_runs")
    .select("*")
    .eq("project_id", projectId)
    .order("created_at", { ascending: false })
    .limit(limit);

  if (error) throw new Error(error.message);
  return (data ?? []) as CodegenRunRow[];
}

export async function updateCodegenRun(
  runId: string,
  patch: Partial<{
    status: CodegenRunStatus;
    artifact_path: string | null;
    log: string | null;
    spec_source: string | null;
    metadata: Record<string, unknown>;
  }>,
  options?: { fromStatus?: CodegenRunStatus | CodegenRunStatus[] },
): Promise<void> {
  let query = getSupabaseAdmin()
    .from("codegen_runs")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("id", runId);

  if (options?.fromStatus) {
    const statuses = Array.isArray(options.fromStatus)
      ? options.fromStatus
      : [options.fromStatus];
    query = query.in("status", statuses);
  }

  const { data, error } = await query.select("id").maybeSingle();

  if (error) throw new Error(error.message);
  if (options?.fromStatus && !data) {
    const expected = Array.isArray(options.fromStatus)
      ? options.fromStatus.join("|")
      : options.fromStatus;
    throw new Error(`codegen run 状态转换无效（期望 from ${expected}）`);
  }
}

export async function markCodegenRunRunning(runId: string): Promise<void> {
  const existing = await getCodegenRun(runId);
  if (existing?.status === "running") {
    return;
  }
  await updateCodegenRun(runId, { status: "running" }, { fromStatus: "queued" });
}

export async function markCodegenRunCompleted(
  runId: string,
  result: {
    artifact_path: string;
    spec_source: string;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  await updateCodegenRun(
    runId,
    {
      status: "completed",
      artifact_path: result.artifact_path,
      spec_source: result.spec_source,
      log: null,
      metadata: result.metadata,
    },
    { fromStatus: "running" },
  );
}

const MAX_COMPLETE_LOCK_RETRIES = 5;

/**
 * 基于 updated_at 乐观锁的原子完成流转（闭环 P3B-3）：
 * 1. 锁前与 CAS 冲突重读均检查 cancelRequested，绝不覆写用户并发取消；
 * 2. 合并保留已有 run.metadata（inngestEventId / forgePipeline / forgeRemoteGha / billingEntitlement）；
 * 3. 若重试再入时已为 completed，合法返回 alreadyCompleted=true 衔接幂等记账子步，杜绝死锁。
 */
export async function completeCodegenRunWithLock(
  runId: string,
  result: {
    artifact_path: string;
    spec_source: string;
    metadata?: Record<string, unknown>;
  },
): Promise<{ alreadyCompleted: boolean; run: CodegenRunRow }> {
  for (let attempt = 0; attempt < MAX_COMPLETE_LOCK_RETRIES; attempt++) {
    const run = await getCodegenRun(runId);
    if (!run) {
      throw new CodegenRunTerminalError(`codegen run 不存在：${runId}`);
    }

    const prevMeta = (run.metadata ?? {}) as Record<string, unknown>;
    if (run.status === "failed") {
      throw new CodegenRunTerminalError(
        `codegen run 已处于 failed 终态：${run.log ?? runId}`,
      );
    }
    // 已完成的 run 重试再入时必须直接放行给 Step 4b 幂等记账，绝不能被晚到的 cancelRequested 阻断漏扣费
    if (run.status === "completed") {
      return { alreadyCompleted: true, run };
    }
    if (prevMeta.cancelRequested === true) {
      await markCodegenRunFailed(runId, "用户已取消代码生成任务");
      throw new CodegenRunCancelledError("用户已取消代码生成任务");
    }
    if (run.status !== "running") {
      throw new CodegenRunTerminalError(
        `codegen run 状态不可完成（当前 ${run.status}，期望 running）`,
      );
    }

    const nextMetadata: Record<string, unknown> = {
      ...prevMeta,
      ...(result.metadata ?? {}),
    };

    const { data, error } = await getSupabaseAdmin()
      .from("codegen_runs")
      .update({
        status: "completed",
        artifact_path: result.artifact_path,
        spec_source: result.spec_source,
        log: null,
        metadata: nextMetadata,
        updated_at: new Date().toISOString(),
      })
      .eq("id", runId)
      .eq("status", "running")
      .eq("updated_at", run.updated_at)
      .select("*")
      .maybeSingle();

    if (error) {
      throw new Error(error.message);
    }
    if (data) {
      return { alreadyCompleted: false, run: data as CodegenRunRow };
    }
  }

  throw new Error(
    `completeCodegenRunWithLock 乐观锁冲突重试耗尽（runId=${runId}）`,
  );
}

export async function markCodegenRunFailed(
  runId: string,
  message: string,
): Promise<void> {
  try {
    await updateCodegenRun(
      runId,
      {
        status: "failed",
        log: message.slice(0, 4000),
      },
      { fromStatus: ["queued", "running"] },
    );
  } catch (err) {
    console.warn(
      `[codegen/runs] markCodegenRunFailed skipped (runId=${runId}):`,
      err instanceof Error ? err.message : err,
    );
  }
}
