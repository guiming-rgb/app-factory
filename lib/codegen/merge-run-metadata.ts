import { getSupabaseAdmin } from "@/lib/supabase";
import { getCodegenRun, type CodegenRunStatus } from "@/lib/codegen/runs";

const MAX_MERGE_RETRIES = 5;

export class CodegenRunMetadataStatusError extends Error {
  readonly runId: string;
  readonly currentStatus: CodegenRunStatus;
  readonly allowedStatuses: CodegenRunStatus[];

  constructor(
    runId: string,
    currentStatus: CodegenRunStatus,
    allowedStatuses: CodegenRunStatus[],
  ) {
    super(
      `codegen run 状态不允许写入 metadata（runId=${runId}, status=${currentStatus}, allowed=${allowedStatuses.join("|")}）`,
    );
    this.name = "CodegenRunMetadataStatusError";
    this.runId = runId;
    this.currentStatus = currentStatus;
    this.allowedStatuses = allowedStatuses;
  }
}

export type MergeCodegenRunMetadataOptions = {
  /** 可选状态守卫：只允许在指定状态下写入（如 cancel 仅允许 running），防晚到取消污染已 completed 记录 */
  allowedStatuses?: CodegenRunStatus[];
};

/**
 * v3-C6: 基于 updated_at 的乐观锁 merge，避免并发 read-modify-write 丢失更新。
 */
async function mergeCodegenRunWithLock(
  runId: string,
  mergeFn: (prev: Record<string, unknown>) => Record<string, unknown>,
  options?: MergeCodegenRunMetadataOptions,
): Promise<void> {
  const allowedStatuses = options?.allowedStatuses;
  for (let attempt = 0; attempt < MAX_MERGE_RETRIES; attempt++) {
    const run = await getCodegenRun(runId);
    if (!run) {
      throw new Error(`codegen run 不存在：${runId}`);
    }

    if (allowedStatuses?.length && !allowedStatuses.includes(run.status)) {
      throw new CodegenRunMetadataStatusError(runId, run.status, allowedStatuses);
    }

    const prev = (run.metadata ?? {}) as Record<string, unknown>;
    const nextMetadata = mergeFn(prev);
    const expectedUpdatedAt = run.updated_at;

    let query = getSupabaseAdmin()
      .from("codegen_runs")
      .update({
        metadata: nextMetadata,
        updated_at: new Date().toISOString(),
      })
      .eq("id", runId)
      .eq("updated_at", expectedUpdatedAt);

    if (
      allowedStatuses?.length &&
      typeof (query as { in?: unknown }).in === "function"
    ) {
      query = query.in("status", allowedStatuses);
    }

    const { data, error } = await query.select("id").maybeSingle();

    if (error) {
      throw new Error(error.message);
    }
    if (data) {
      return;
    }
  }

  throw new Error(
    `metadata 乐观锁冲突重试耗尽（runId=${runId}，已重试 ${MAX_MERGE_RETRIES} 次）`,
  );
}

export async function mergeCodegenRunMetadata(
  runId: string,
  patch: Record<string, unknown>,
  options?: MergeCodegenRunMetadataOptions,
): Promise<void> {
  await mergeCodegenRunWithLock(runId, (prev) => ({ ...prev, ...patch }), options);
}

export async function mergeCodegenRunNestedMetadata(
  runId: string,
  key: string,
  patch: Record<string, unknown>,
  options?: MergeCodegenRunMetadataOptions,
): Promise<void> {
  await mergeCodegenRunWithLock(
    runId,
    (prev) => {
      const nested = (prev[key] ?? {}) as Record<string, unknown>;
      return { ...prev, [key]: { ...nested, ...patch } };
    },
    options,
  );
}
