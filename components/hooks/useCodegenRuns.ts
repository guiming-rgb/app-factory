"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { pollRunUntilDone } from "@/lib/codegen/poll-run";

type CodegenTarget = "flutter" | "wechat" | "harmony";

export type CodegenRun = {
  id: string;
  target: CodegenTarget;
  status: "queued" | "running" | "completed" | "failed";
  spec_source: string | null;
  log: string | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
  downloadUrl?: string | null;
  downloadMacUrl?: string | null;
  downloadMacGithubUrl?: string | null;
  downloadWinUrl?: string | null;
  sqlDownloadUrl?: string | null;
  flutterWebUrl?: string | null;
  previewUrl?: string | null;
};

const POLL_INTERVAL = 3000;
/** 等生成结束最多这么久（覆盖含 1 轮远程 GHA 修错的最长 25 分钟窗口），超时提示用户稍后刷新 */
export const CODEGEN_POLL_TIMEOUT_MS = 25 * 60 * 1000;
const POLL_TIMEOUT = CODEGEN_POLL_TIMEOUT_MS;
const GHA_POLL_INTERVAL = 15000;

/** Codegen 运行记录状态管理 Hook */
export function useCodegenRuns(projectId: string) {
  const [runs, setRuns] = useState<CodegenRun[]>([]);
  const [error, setError] = useState("");
  const [inngestHint, setInngestHint] = useState<string | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const stopPollRef = useRef<(() => void) | null>(null);

  const fetchRuns = useCallback(async () => {
    const res = await fetch(`/api/projects/${projectId}/codegen/runs`, { cache: "no-store" });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error ?? "加载 codegen 记录失败");
    setRuns(data.runs ?? []);
    const preflight = data.inngestPreflight as { ok?: boolean; message?: string; hint?: string } | undefined;
    setInngestHint(preflight && !preflight.ok ? [preflight.message, preflight.hint].filter(Boolean).join(" · ") : preflight?.hint ?? null);
    return data.runs as CodegenRun[];
  }, [projectId]);

  const fetchSingleRun = useCallback(async (runId: string) => {
    const res = await fetch(`/api/projects/${projectId}/codegen/runs/${runId}`, { cache: "no-store" });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error ?? "查询 codegen 状态失败");
    const updated = { ...data.run, downloadUrl: data.downloadUrl ?? null, downloadMacUrl: data.downloadMacUrl ?? null, downloadMacGithubUrl: data.downloadMacGithubUrl ?? null, downloadWinUrl: data.downloadWinUrl ?? null, previewUrl: data.previewUrl ?? null } as CodegenRun;
    setRuns((prev) => [updated, ...prev.filter((r) => r.id !== runId)]);
    return updated;
  }, [projectId]);

  // 生成还没结束时每 3 秒查一次状态，直到完成、失败或超时。
  // 以前订阅 usage_logs 的进度事件，但没有任何代码写这类事件，页面会一直停在「生成中」
  const startPolling = useCallback((runId: string, onComplete?: (run: CodegenRun) => void) => {
    stopPollRef.current?.();
    stopPollRef.current = pollRunUntilDone({
      fetchRun: () => fetchSingleRun(runId),
      onDone: (run) => {
        stopPollRef.current = null;
        onComplete?.(run);
      },
      onTimeout: () => {
        stopPollRef.current = null;
        setError("生成超过 25 分钟还没结束，请稍后刷新页面查看");
      },
      interval: POLL_INTERVAL,
      timeout: POLL_TIMEOUT,
    });
  }, [fetchSingleRun]);

  // Desktop GHA polling (kept — GHA metadata not in usage_logs)
  useEffect(() => {
    const hasGhaPending = runs.some((r) => {
      if (r.target !== "flutter" || r.status !== "completed") return false;
      const gha = (r.metadata as Record<string, unknown> | null)?.desktopGha as { status?: string } | undefined;
      return gha?.status === "queued" || gha?.status === "running";
    });
    if (!hasGhaPending) return;
    const id = setInterval(() => { void fetchRuns().catch(() => {}); }, GHA_POLL_INTERVAL);
    return () => clearInterval(id);
  }, [runs, fetchRuns]);

  // 离开页面时停止轮询
  useEffect(() => {
    return () => {
      stopPollRef.current?.();
    };
  }, []);

  return { runs, setRuns, error, setError, inngestHint, fetchRuns, fetchSingleRun, startPolling, pollRef };
}
