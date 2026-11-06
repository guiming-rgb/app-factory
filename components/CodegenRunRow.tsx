"use client";

import type { CodegenRun } from "./hooks/useCodegenRuns";
import { CopyTextButton } from "./CopyTextButton";
import { classifyCodegenFailure, failureRemediation, qualityGateBadges } from "@/lib/codegen/format-run-quality";

type CodegenTarget = "flutter" | "wechat" | "harmony";
const TARGET_LABEL: Record<string, string> = { flutter: "Flutter", wechat: "微信小程序", harmony: "鸿蒙 ArkTS" };
const STATUS_LABEL: Record<string, string> = { queued: "排队中", running: "生成中", completed: "已完成", failed: "失败" };

function isRunStuck(run: CodegenRun) {
  if (run.status !== "queued" && run.status !== "running") return false;
  const age = Date.now() - new Date(run.created_at).getTime();
  return age > (run.status === "queued" ? 3 : 10) * 60 * 1000;
}

function badgeClass(tone: string) {
  if (tone === "ok") return "bg-emerald-50 text-emerald-800";
  if (tone === "fail") return "bg-red-50 text-red-700";
  if (tone === "warn") return "bg-amber-50 text-amber-800";
  return "bg-surface-subtle text-ink-secondary";
}

function readableBadge(label: string) {
  return label
    .replace("analyze ✅", "analyze 通过")
    .replace("analyze ❌", "analyze 失败")
    .replace("build ✅", "build 通过")
    .replace("build ❌", "build 失败");
}

export function CodegenRunRow({
  projectId,
  run,
  onGenerate,
  onPush,
  onCancel,
  loadingTarget,
  activeRun,
  pushingRunId,
  cancelingRunId,
  copiedRepoRunId,
  onCopyRepo
}: {
  projectId: string;
  run: CodegenRun;
  onGenerate: (target: CodegenTarget) => void;
  onPush: (runId: string) => void;
  onCancel: (runId: string) => void;
  loadingTarget: string | null;
  activeRun: CodegenRun | undefined;
  pushingRunId: string | null;
  cancelingRunId: string | null;
  copiedRepoRunId: string | null;
  onCopyRepo: (runId: string, url: string) => void;
}) {
  const meta = (run.metadata ?? {}) as Record<string, unknown>;
  const badges = qualityGateBadges(meta);
  const stuck = isRunStuck(run);
  const failure = run.status === "failed" ? classifyCodegenFailure(meta, run.log) : null;
  const githubRepoUrl = meta.githubRepoUrl as string | undefined;
  const statusTone = run.status === "completed"
    ? "bg-emerald-50 text-emerald-800"
    : run.status === "failed"
      ? "bg-red-50 text-red-700"
      : "bg-amber-50 text-amber-800";

  async function submitFeedback() {
    const ratingText = window.prompt("请为本次生成评分（1-5）", run.status === "completed" ? "5" : "2");
    if (!ratingText) return;
    const rating = Number(ratingText);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      window.alert("评分必须是 1-5 的整数");
      return;
    }
    const feedback = window.prompt("请描述满意之处或需要修复的问题", "") ?? "";
    const response = await fetch(`/api/projects/${projectId}/feedback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        runId: run.id,
        rating,
        feedback,
        category: run.status === "failed" ? "build" : "general",
      }),
    });
    const data = await response.json();
    window.alert(response.ok ? "反馈已记录，低评分问题会进入下一轮生成" : data.error || "反馈提交失败");
  }

  return (
    <tr className="border-b border-line align-top">
      <td className="py-3 pr-3 font-medium text-ink">{TARGET_LABEL[run.target]}</td>
      <td className="py-3 pr-3" aria-live={run.status === "queued" || run.status === "running" ? "polite" : undefined}>
        <span className={`inline-flex rounded-full px-2 py-1 text-xs font-medium ${statusTone}`}>{STATUS_LABEL[run.status] ?? run.status}</span>
        {stuck && <p className="mt-1 text-xs text-amber-800">等待时间较长，可能需要重试</p>}
        {failure && (
          <div className="mt-2 max-w-xs text-xs leading-5 text-red-700">
            <p><span className="font-medium">{failure.category}</span> — {failure.detail}</p>
            <p className="text-amber-900">{failureRemediation(failure)}</p>
          </div>
        )}
      </td>
      <td className="py-3 pr-3 text-xs leading-5 text-ink-secondary">
        <p>{run.spec_source === "report-llm" ? "报告转 Spec（LLM）" : run.spec_source === "title-heuristic" ? "标题启发式（回退）" : run.spec_source ?? "—"}</p>
        {Boolean(meta.specWarning) && <span title={String(meta.specWarning)} className="text-amber-800">存在 Spec 警告</span>}
      </td>
      <td className="py-3 pr-3">
        <div className="flex max-w-xs flex-wrap gap-1" aria-label="质量门禁">
          {badges.length > 0 ? badges.map((badge) => (
            <span key={badge.label} className={`rounded px-1.5 py-1 text-[10px] ${badgeClass(badge.tone)}`}>{readableBadge(badge.label)}</span>
          )) : <span className="text-xs text-ink-muted">暂无记录</span>}
        </div>
      </td>
      <td className="py-3 pr-3 text-xs">
        {run.status === "completed" && meta.storageUploaded ? <span className="text-emerald-700">已上传 Storage</span> : run.status === "completed" ? <span className="text-amber-800">仅本地</span> : <span className="text-ink-muted">—</span>}
        {run.status === "completed" && run.sqlDownloadUrl && <a href={run.sqlDownloadUrl} className="ml-2 font-medium text-brand underline">SQL</a>}
        {run.target === "flutter" && run.flutterWebUrl && <a href={run.flutterWebUrl} className="ml-2 font-medium text-brand underline">Web</a>}
      </td>
      <td className="py-3">
        <div className="flex max-w-xs flex-wrap gap-x-3 gap-y-2 text-xs">
          {run.previewUrl && <a href={run.previewUrl} target="_blank" rel="noreferrer" className="font-medium text-brand underline">预览</a>}
          {run.downloadUrl && (
            <>
              <a href={run.downloadUrl} className="font-medium text-brand underline">源码 ZIP</a>
              {!run.downloadUrl.startsWith("http") && <CopyTextButton text={`${typeof window !== "undefined" ? window.location.origin : ""}${run.downloadUrl}`} label="复制链接" className="font-medium text-brand underline" />}
            </>
          )}
          {run.target === "flutter" && run.downloadMacGithubUrl ? <a href={run.downloadMacGithubUrl} target="_blank" rel="noreferrer" className="font-medium text-teal-800 underline">Mac .app（GitHub）</a> : run.downloadMacUrl ? <a href={run.downloadMacUrl} className="font-medium text-teal-800 underline">Mac .app</a> : null}
          {run.target === "flutter" && run.downloadWinUrl && <a href={run.downloadWinUrl} className="font-medium text-teal-800 underline">Win .exe</a>}
          {run.status === "completed" && run.downloadUrl && <button type="button" disabled={pushingRunId === run.id} onClick={() => onPush(run.id)} className="font-medium text-emerald-700 underline disabled:opacity-50">{pushingRunId === run.id ? "推送中…" : githubRepoUrl ? "再次推送" : "推送 GitHub"}</button>}
          {githubRepoUrl && <><a href={githubRepoUrl} target="_blank" rel="noreferrer" className="font-medium text-emerald-700 underline">GitHub</a><button type="button" onClick={() => onCopyRepo(run.id, githubRepoUrl)} className="font-medium text-emerald-700 underline">{copiedRepoRunId === run.id ? "已复制" : "复制仓库链接"}</button></>}
          {run.status === "failed" && <button type="button" disabled={Boolean(loadingTarget || activeRun)} onClick={() => onGenerate(run.target)} className="font-medium text-amber-800 underline disabled:opacity-50">重试</button>}
          {run.status === "failed" && (run.log || failure) && <CopyTextButton text={run.log || `${failure?.category}：${failure?.detail}`} label="复制日志" className="font-medium text-red-700 underline" />}
          {(run.status === "completed" || run.status === "failed") && <button type="button" onClick={() => void submitFeedback()} className="font-medium text-brand underline">评分与反馈</button>}
          {(run.status === "queued" || run.status === "running") && (stuck || run.status === "queued") && <button type="button" disabled={cancelingRunId === run.id} onClick={() => onCancel(run.id)} className="font-medium text-red-700 underline disabled:opacity-50">{cancelingRunId === run.id ? "取消中…" : "取消任务"}</button>}
          {!run.downloadUrl && !run.previewUrl && !["failed", "queued", "running"].includes(run.status) && <span className="text-ink-muted">—</span>}
        </div>
      </td>
    </tr>
  );
}
