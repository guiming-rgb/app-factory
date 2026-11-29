"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { CodegenTargetCards } from "@/components/CodegenTargetCard";
import { useCodegenRuns, type CodegenRun } from "@/components/hooks/useCodegenRuns";
import { useCodegenActions } from "./CodegenPanel/useCodegenActions";
import { CodegenStatusBar } from "./CodegenPanel/CodegenStatusBar";
import { CodegenGenerateButtons } from "./CodegenPanel/CodegenGenerateButtons";
import { CodegenRunHistory } from "./CodegenPanel/CodegenRunHistory";

function isDesktopGhaPending(run: CodegenRun): boolean {
  if (run.target !== "flutter" || run.status !== "completed") return false;
  const s = (run.metadata as Record<string, unknown> | null)?.desktopGha as { status?: string } | undefined;
  return s?.status === "queued" || s?.status === "running";
}

export function CodegenPanel({ projectId, initialRuns = [], embedded = false }: {
  projectId: string; initialRuns?: CodegenRun[]; embedded?: boolean;
}) {
  const { runs, setRuns, error, setError, inngestHint, fetchRuns, fetchSingleRun, startPolling } = useCodegenRuns(projectId);
  const { loadingTarget, pushingRunId, pushingAll, cancelingRunId, copiedRepoRunId,
    specQuality, syncProgress, successMsg,
    handleGenerate, handlePush, handleCancel, handlePushAll, handleCopyRepo, handleGenerateAll
  } = useCodegenActions(projectId);

  const [hideFailedRuns, setHideFailedRuns] = useState(true);
  const [provisioning, setProvisioning] = useState(false);
  const [backendMessage, setBackendMessage] = useState("");
  useEffect(() => { if (initialRuns.length > 0) setRuns(initialRuns); }, []); // eslint-disable-line

  const activeRun = runs.find((r) => r.status === "queued" || r.status === "running");
  const failedRunCount = runs.filter((r) => r.status === "failed").length;
  const visibleRuns = useMemo(
    () => hideFailedRuns ? runs.filter((r) => r.status !== "failed") : runs,
    [hideFailedRuns, runs]
  );
  const shellClass = embedded
    ? "mt-4 rounded-xl border border-line bg-surface-subtle/70 p-4"
    : "mt-4 rounded-xl border border-line bg-surface-raised p-4 shadow-panel";

  const doGenerate = useCallback((t: string) => { void handleGenerate(t as "flutter" | "wechat" | "harmony", fetchSingleRun, fetchRuns, startPolling, setError); }, [handleGenerate, fetchSingleRun, fetchRuns, startPolling, setError]);
  const doPush = useCallback((id: string) => { void handlePush(id, fetchRuns, setError); }, [handlePush, fetchRuns, setError]);
  const doCancel = useCallback((id: string) => { void handleCancel(id, fetchRuns, setError); }, [handleCancel, fetchRuns, setError]);
  const doPushAll = useCallback(() => { void handlePushAll(fetchRuns, setError); }, [handlePushAll, fetchRuns, setError]);
  const doCopyRepo = useCallback((id: string, u: string) => { void handleCopyRepo(id, u, setError); }, [handleCopyRepo, setError]);
  const doGenerateAll = useCallback(() => { void handleGenerateAll(["flutter", "wechat", "harmony"], fetchRuns, setError, startPolling); }, [handleGenerateAll, fetchRuns, setError, startPolling]);
  const provisionBackend = useCallback(async () => {
    setProvisioning(true);
    setBackendMessage("");
    try {
      const response = await fetch(`/api/projects/${projectId}/provision`, {
        method: "POST",
      });
      const data = await response.json();
      if (!response.ok || data.ok === false) {
        throw new Error(data.error || data.errors?.join("；") || "托管后端创建失败");
      }
      setBackendMessage(
        data.alreadyProvisioned
          ? "项目级托管后端已连接"
          : `项目级托管后端已就绪（${data.tablesCreated?.length ?? 0} 张表）`,
      );
    } catch (caught) {
      setBackendMessage(caught instanceof Error ? caught.message : "托管后端创建失败");
    } finally {
      setProvisioning(false);
    }
  }, [projectId]);

  return (
    <div className={shellClass}>
      {!embedded && <p className="text-sm font-semibold text-ink">代码生成（同步优先）</p>}
      {embedded && <p className="text-sm font-semibold text-ink">同步生成与历史记录</p>}
      <p className="mt-1 text-xs text-ink-secondary">三栈同步生成。Flutter 可额外产出 Mac .app / Win .exe 可双击包（GHA 构建）。</p>
      <div className="mt-3 flex flex-wrap items-center gap-3 rounded-lg border border-line bg-white p-3">
        <button type="button" disabled={provisioning || Boolean(activeRun)} onClick={() => void provisionBackend()} className="rounded-lg border border-brand px-3 py-2 text-xs font-semibold text-brand disabled:opacity-50">
          {provisioning ? "正在创建独立后端…" : "连接项目级托管后端"}
        </button>
        <p className="text-xs text-ink-secondary">{backendMessage || "生成前连接后端，三端将自动使用同一份项目数据。"}</p>
      </div>
      <CodegenStatusBar inngestHint={inngestHint} specQuality={specQuality} successMsg={successMsg} syncProgress={syncProgress} />
      <CodegenTargetCards runs={runs} />
      <CodegenGenerateButtons projectId={projectId} loadingTarget={loadingTarget} activeRun={activeRun}
        pushingAll={pushingAll} pushingRunId={pushingRunId}
        hideFailedRuns={hideFailedRuns} failedRunCount={failedRunCount}
        doGenerate={doGenerate} doGenerateAll={doGenerateAll} doPushAll={doPushAll}
        fetchRuns={fetchRuns} setHideFailedRuns={setHideFailedRuns} />
      <CodegenRunHistory projectId={projectId} error={error} activeRun={activeRun} hideFailedRuns={hideFailedRuns}
        failedRunCount={failedRunCount} runs={runs} visibleRuns={visibleRuns}
        loadingTarget={loadingTarget} pushingRunId={pushingRunId}
        cancelingRunId={cancelingRunId} copiedRepoRunId={copiedRepoRunId}
        doGenerate={doGenerate} doPush={doPush} doCancel={doCancel} doCopyRepo={doCopyRepo}
        setHideFailedRuns={setHideFailedRuns} />
    </div>
  );
}
