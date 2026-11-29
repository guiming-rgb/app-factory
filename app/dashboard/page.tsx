import Link from "next/link";
import { redirect } from "next/navigation";

import { loadAdminDashboardStats } from "@/lib/usage-dashboard";
import { UsageChart } from "@/components/UsageChart";
import { UsageSummaryCards } from "@/components/UsageSummaryCards";
import { AppShell } from "@/components/ui/app-shell";
import { PageHeader } from "@/components/ui/page-header";

export const dynamic = "force-dynamic";
export const revalidate = 0;

/** Agent code → 中文名映射 */
const AGENT_NAMES: Record<string, string> = {
  ceo: "CEO 总策划",
  product_manager: "产品经理",
  project_manager: "项目经理",
  architect: "系统架构师",
  security_compliance: "安全与合规顾问",
  ui_designer: "UI/UX 设计师",
  dev_lead: "开发负责人",
  qa_lead: "测试负责人",
  business_advisor: "商业顾问"
};

export default async function DashboardPage() {
  const result = await loadAdminDashboardStats(30);
  if (result.status === "unauthenticated") {
    redirect("/login?next=/dashboard");
  }
  if (result.status === "forbidden") {
    return (
      <AppShell title="用量">
        <div className="mx-auto max-w-5xl">
          <p className="rounded-lg border border-line bg-surface-raised p-6 text-ink-secondary">
            无权访问全局用量仪表盘（仅平台管理员可查看）。
          </p>
        </div>
      </AppShell>
    );
  }

  const stats = result.stats;

  if (!stats) {
    return (
      <AppShell title="用量">
        <div className="mx-auto max-w-5xl">
          <p className="rounded-lg border border-line bg-surface-raised p-6 text-ink-secondary">无法加载用量统计，请确认 usage_logs 表已迁移。</p>
        </div>
      </AppShell>
    );
  }

  const avgTokensPerCall =
    stats.totalLlmCalls > 0
      ? Math.round(stats.totalTokens / stats.totalLlmCalls)
      : 0;

  const trendData = stats.dailyTrends.map((d) => ({
    label: d.date.slice(5), // MM-DD
    value: d.totalTokens
  }));

  const agentData = stats.byAgent.map((a) => ({
    label: a.agentCode,
    value: a.totalTokens
  }));

  return (
    <AppShell title="用量">
      <div className="mx-auto max-w-6xl">
        <PageHeader
          eyebrow="可观测"
          title="用量仪表盘"
          description="查看近 30 天生产消耗与质量概况。"
        />

        {/* 摘要卡片 */}
        <UsageSummaryCards
          totalProjects={stats.totalProjects}
          totalLlmCalls={stats.totalLlmCalls}
          totalTokens={stats.totalTokens}
          avgTokensPerCall={avgTokensPerCall}
        />

        {/* 趋势图 */}
        <div className="mt-8 rounded-lg border border-line bg-surface-raised p-6">
          <h2 className="mb-4 text-lg font-semibold text-ink">
            近 30 天 Token 消耗趋势
          </h2>
          <UsageChart data={trendData} height={180} color="var(--brand)" />
        </div>

        <div className="mt-8 grid gap-8 md:grid-cols-2">
          {/* Agent 分布 */}
          <div className="rounded-lg border border-line bg-surface-raised p-6">
            <h2 className="mb-4 text-lg font-semibold text-ink">
              按 Agent 分布
            </h2>
            <div className="overflow-x-auto">
            <table className="min-w-[560px] w-full text-xs">
              <thead>
                <tr className="border-b border-line text-left text-ink-muted">
                  <th className="py-2 pr-2 font-medium">Agent</th>
                  <th className="py-2 pr-2 font-medium">调用次数</th>
                  <th className="py-2 pr-2 font-medium">Token 合计</th>
                  <th className="py-2 font-medium">平均耗时</th>
                </tr>
              </thead>
              <tbody>
                {stats.byAgent.map((a) => (
                  <tr key={a.agentCode} className="border-b border-line">
                    <td className="py-2 pr-2 text-ink">
                      {AGENT_NAMES[a.agentCode] ?? a.agentCode}
                    </td>
                    <td className="py-2 pr-2 text-ink-secondary">{a.count}</td>
                    <td className="py-2 pr-2 text-ink">
                      {a.totalTokens.toLocaleString()}
                    </td>
                    <td className="py-2 text-ink-muted">
                      {formatMs(a.avgDurationMs)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
            {stats.byAgent.length > 0 && (
              <div className="mt-4">
                <UsageChart
                  data={agentData}
                  height={120}
                  color="var(--brand)"
                />
              </div>
            )}
          </div>

          {/* Top 项目 */}
          <div className="rounded-lg border border-line bg-surface-raised p-6">
            <h2 className="mb-4 text-lg font-semibold text-ink">
              Top 10 项目（按 Token）
            </h2>
            <div className="overflow-x-auto">
            <table className="min-w-[560px] w-full text-xs">
              <thead>
                <tr className="border-b border-line text-left text-ink-muted">
                  <th className="py-2 pr-2 font-medium">项目</th>
                  <th className="py-2 pr-2 font-medium">调用次数</th>
                  <th className="py-2 font-medium">Token</th>
                </tr>
              </thead>
              <tbody>
                {stats.byProject.map((p) => (
                  <tr key={p.projectId} className="border-b border-line">
                    <td className="py-2 pr-2">
                      <Link
                        href={`/projects/${p.projectId}`}
                        className="text-brand hover:underline"
                      >
                        {p.title.length > 20
                          ? p.title.slice(0, 19) + "…"
                          : p.title}
                      </Link>
                    </td>
                    <td className="py-2 pr-2 text-ink-secondary">{p.callCount}</td>
                    <td className="py-2 text-ink">
                      {p.totalTokens.toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          </div>
        </div>

        {/* 模型分布 */}
        <div className="mt-8 rounded-lg border border-line bg-surface-raised p-6">
          <h2 className="mb-4 text-lg font-semibold text-ink">
            模型使用分布
          </h2>
          {stats.modelDistribution.length > 0 ? (
            <div className="flex flex-wrap gap-3">
              {stats.modelDistribution.map((m) => (
                <div
                  key={m.modelName}
                  className="rounded-lg border border-line bg-surface-subtle px-4 py-2 text-xs"
                >
                  <span className="font-medium text-ink">{m.modelName}</span>
                  <span className="ml-2 text-ink-muted">
                    {m.count} 次 · {m.totalTokens.toLocaleString()} Token
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-ink-muted">暂无数据</p>
          )}
        </div>

        {/* P2: codegen 失败原因分布 */}
        {stats.codegenFailures.length > 0 ? (
          <div className="mt-8 rounded-lg border border-line bg-surface-raised p-6">
            <h2 className="mb-4 text-lg font-semibold text-ink">Codegen 失败原因分布</h2>
            <div className="space-y-2">
              {stats.codegenFailures.map((f) => (
                <div key={f.category} className="flex items-center gap-3">
                  <span className="w-20 text-xs text-ink-secondary">{f.category}</span>
                  <div className="flex-1 h-5 bg-surface-subtle rounded-full overflow-hidden">
                    <div className="h-full bg-red-400 rounded-full transition-all" style={{ width: `${f.percentage}%` }} />
                  </div>
                  <span className="w-16 text-xs text-right text-ink">{f.count} 次 ({f.percentage}%)</span>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </AppShell>
  );
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rs = s % 60;
  return rs > 0 ? `${m}m${rs}s` : `${m}m`;
}
