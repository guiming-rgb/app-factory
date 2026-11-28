import Link from "next/link";
import { AgentResultCard } from "@/components/AgentResultCard";
import { AutoRefreshWhenRunning } from "@/components/AutoRefreshWhenRunning";
import { CodegenPanel } from "@/components/CodegenPanel";
import { CopyReportButton } from "@/components/CopyReportButton";
import { DownloadReportButton } from "@/components/DownloadReportButton";
import { GenerateProjectButton } from "@/components/GenerateProjectButton";
import { ProjectMemoriesPanel } from "@/components/ProjectMemoriesPanel";
import { ProjectWorkspaceTabs } from "@/components/ProjectWorkspaceTabs";
import { RefreshProjectButton } from "@/components/RefreshProjectButton";
import { RegenerateCompletedButton } from "@/components/RegenerateCompletedButton";
import { SpecEditorPanel } from "@/components/SpecEditorPanel";
import { filterAgentsForApp } from "@/lib/agents";
import { APP_FEATURES } from "@/lib/app-features";
import { getProjectDetailForPage } from "@/lib/projects-server";
import { getServerUser } from "@/lib/supabase/server";
import { AppShell } from "@/components/ui/app-shell";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export default async function ProjectPage({ params }: { params: { id: string } }) {
  const user = await getServerUser();
  const data = await getProjectDetailForPage(params.id, user?.id ?? null);

  if (!data) {
    return (
      <AppShell title="项目">
        <div className="mx-auto max-w-3xl rounded-lg border border-line bg-surface-raised p-8 shadow-panel">
          <p className="text-ink-secondary">项目不存在或加载失败。</p>
          <Link href="/projects" className="mt-4 inline-block font-medium text-brand hover:underline">返回项目列表</Link>
        </div>
      </AppShell>
    );
  }

  const { project, runs, usage, codegenRuns } = data;
  const expectedAgentCount = filterAgentsForApp(project.idea ?? "").length;
  const completedAgentCount = runs.filter((run) => run.status === "completed").length;
  const progressPercent = Math.min(Math.round((completedAgentCount / Math.max(expectedAgentCount, 1)) * 100), 100);
  const skillInjectionByRunId = new Map(
    (usage?.skillInjections ?? []).filter((row) => row.agentRunId).map((row) => [row.agentRunId as string, row])
  );
  const isDevelopment = process.env.NODE_ENV === "development";

  const overview = (
    <div className="rounded-lg border border-line bg-surface-raised p-5 shadow-panel sm:p-6">
      <div className="flex flex-col gap-5 md:flex-row md:items-start md:justify-between">
        <div className="min-w-0 flex-1">
          <span className={`inline-flex rounded-full px-3 py-1 text-xs font-medium ${statusClass(project.status)}`}>
            {formatProjectStatus(project.status)}
          </span>
          <h1 className="mt-3 text-2xl font-semibold tracking-tight text-ink sm:text-3xl">{project.title}</h1>
          <div className="mt-5 rounded-md border border-line bg-surface-subtle p-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-ink-muted">下一步</p>
            <p className="mt-1 text-sm leading-6 text-ink-secondary">{nextStep(project.status)}</p>
          </div>

          {(project.status === "running" || runs.length > 0 || project.status === "completed") && (
            <div className="mt-5">
              <div className="mb-1.5 flex items-center justify-between text-xs text-ink-secondary">
                <span>Agent 进度</span>
                <span>{completedAgentCount}/{expectedAgentCount} 已完成</span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-surface-subtle" role="progressbar" aria-label="Agent 完成进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progressPercent}>
                <div className="h-full rounded-full bg-brand transition-all" style={{ width: `${progressPercent}%` }} />
              </div>
            </div>
          )}
        </div>

        <div className="flex flex-wrap gap-2 md:max-w-52 md:flex-col md:items-stretch">
          {project.status === "pending" && <GenerateProjectButton projectId={project.id} confirmMessage="请确认你已检查“应用蓝图”中的页面预览和计划交付清单。现在启动 AI 生产吗？" />}
          {project.status === "failed" && <GenerateProjectButton projectId={project.id} confirmMessage="将清空本次失败的运行记录并重新开始全流程，确定吗？" />}
          {project.status === "completed" && <RegenerateCompletedButton projectId={project.id} />}
          {(project.status === "running" || project.status === "completed") && <RefreshProjectButton />}
        </div>
      </div>

      <div className="mt-6 border-t border-line pt-5">
        <h2 className="text-sm font-semibold text-ink">原始想法</h2>
        <p className="mt-2 whitespace-pre-wrap text-sm leading-7 text-ink-secondary">{project.idea}</p>
      </div>

      {project.error_message && <div className="mt-5 rounded-md bg-red-50 p-4 text-sm text-red-700">{project.error_message}</div>}
      {project.status === "running" && <div className="mt-5 rounded-md bg-blue-50 p-4 text-sm text-blue-700">AI 正在后台生产中，页面会自动刷新状态。</div>}
      {project.status === "pending" && <div className="mt-5 rounded-md border border-violet-200 bg-violet-50 p-4 text-sm leading-6 text-violet-800">项目蓝图已准备好。请先在“应用蓝图”中检查页面预览和交付清单，确认无误后再启动 AI 后台生产。</div>}

      {isDevelopment && (
        <details className="mt-6 border-t border-line pt-5 text-xs text-ink-muted">
          <summary className="cursor-pointer font-medium text-ink-secondary">开发信息</summary>
          <div className="mt-3 space-y-3">
            <p>项目 ID：{project.id} · 当前构建：{APP_FEATURES.displayLabel}</p>
            {usage && usage.llmCallCount > 0 && <p>本轮 LLM {usage.llmCallCount} 次 · {formatDurationMs(usage.totalDurationMs)} · {usage.totalTokens.toLocaleString()} Token</p>}
            {usage && usage.archivedLlmCallCount > 0 && <p>累计真实消耗：{usage.allTimeLlmCallCount} 次 · {usage.allTimeTotalTokens.toLocaleString()} Token（含已归档重跑 {usage.archivedLlmCallCount} 次）</p>}
            {usage && usage.skillInjections.length > 0 && <p>技能注入记录：{usage.skillInjections.length} 条</p>}
            <ProjectMemoriesPanel projectId={project.id} />
          </div>
        </details>
      )}
    </div>
  );

  const spec = (project.status === "pending" || project.status === "completed")
    ? <SpecEditorPanel projectId={project.id} />
    : undefined;
  const code = project.status === "completed" ? (
    <div className="rounded-lg border border-line bg-surface-raised p-5 shadow-panel sm:p-6">
      <h2 className="text-lg font-semibold text-ink">源码与构建</h2>
      <p className="mt-1 text-sm leading-6 text-ink-secondary">生成 Flutter、微信小程序与鸿蒙源码；发行包需要对应平台构建环境。</p>
      <div className="mt-5">
        <CodegenPanel
          projectId={project.id}
          embedded
          initialRuns={codegenRuns.map((run) => ({
            id: run.id,
            target: run.target,
            status: run.status as "queued" | "running" | "completed" | "failed",
            spec_source: run.spec_source,
            log: run.log,
            metadata: run.metadata,
            created_at: run.created_at,
            downloadUrl: run.downloadUrl,
            previewUrl: run.previewUrl
          }))}
        />
      </div>
    </div>
  ) : undefined;

  const agents = (
    <div>
      <div className="mb-4">
        <h2 className="text-xl font-semibold text-ink">AI 团队生产过程</h2>
        <p className="mt-1 text-sm text-ink-secondary">查看各 Agent 的执行状态与输出。</p>
      </div>
      <div className="space-y-4">
        {runs.length === 0 ? (
          <div className="rounded-lg border border-dashed border-line-strong bg-surface-raised p-8 text-center text-ink-muted">还没有生成结果，请先在概览开始 AI 生产。</div>
        ) : runs.map((run) => (
          <AgentResultCard key={run.id} run={run} skillInjection={skillInjectionByRunId.get(run.id) ?? null} />
        ))}
      </div>
    </div>
  );

  const report = project.final_report ? (
    <div className="rounded-lg border border-line bg-surface-raised p-5 shadow-panel sm:p-6">
      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <h2 className="text-xl font-semibold text-ink">最终完整报告</h2>
        <div className="flex flex-wrap gap-2">
          <DownloadReportButton projectId={project.id} />
          <CopyReportButton text={project.final_report} />
        </div>
      </div>
      <pre className="overflow-x-auto whitespace-pre-wrap break-words text-sm leading-7 text-ink-secondary">{project.final_report}</pre>
    </div>
  ) : undefined;

  return (
    <AppShell title="项目工作台" projectTitle={project.title}>
      <AutoRefreshWhenRunning enabled={project.status === "running"} />
      <div className="mx-auto max-w-5xl">
        <ProjectWorkspaceTabs overview={overview} spec={spec} code={code} agents={agents} report={report} />
      </div>
    </AppShell>
  );
}

function formatProjectStatus(status: string) {
  return ({ pending: "等待生产", running: "生产中", completed: "已完成", failed: "失败" } as Record<string, string>)[status] || status;
}

function statusClass(status: string) {
  return ({ pending: "bg-amber-50 text-amber-800", running: "bg-blue-50 text-blue-700", completed: "bg-emerald-50 text-emerald-700", failed: "bg-red-50 text-red-700" } as Record<string, string>)[status] || "bg-surface-subtle text-ink-secondary";
}

function nextStep(status: string) {
  return ({ pending: "确认需求后开始 AI 生产。", running: "等待 Agent 完成；你可以离开页面，稍后回来查看。", completed: "先检查 Spec，再生成或下载目标平台源码。", failed: "查看失败信息后重新开始生产。" } as Record<string, string>)[status] || "查看项目状态并选择后续操作。";
}

function formatDurationMs(ms: number) {
  if (ms < 1000) return `${ms} ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest > 0 ? `${minutes} 分 ${rest} 秒` : `${minutes} 分`;
}
