import { execSync } from "child_process";
import { AppShell } from "@/components/ui/app-shell";
import { getGlobalUsageStats } from "@/lib/usage-dashboard";
import { getGlobalQualityStats } from "@/lib/codegen/quality-score";

export const dynamic = "force-dynamic";

function getGitInfo() {
  try {
    const branch = execSync("git branch --show-current", { encoding: "utf8" }).trim();
    const lastCommit = execSync('git log -1 --format="%h %s"', { encoding: "utf8" }).trim();
    return { branch, lastCommit };
  } catch {
    return null;
  }
}

export default async function HealthPage() {
  const [stats, quality, git] = await Promise.all([
    getGlobalUsageStats(30).catch(() => null),
    getGlobalQualityStats().catch(() => null),
    Promise.resolve(getGitInfo())
  ]);

  const checks = [
    {
      label: "近 30 天运行数据",
      status: stats ? "pass" : "warn",
      detail: stats ? `${stats.totalLlmCalls} 次 LLM 调用 · ${stats.totalTokens.toLocaleString()} Token` : "当前无法读取用量数据"
    },
    {
      label: "代码生成质量数据",
      status: quality ? "pass" : "warn",
      detail: quality ? `当前样本均分 ${quality.avg}/100` : "当前没有质量样本"
    },
    {
      label: "部署源码版本",
      status: git ? "pass" : "warn",
      detail: git ? `${git.branch} · ${git.lastCommit}` : "当前运行环境未提供 Git 元数据"
    }
  ] as const;

  return (
    <AppShell title="健康">
      <div className="mx-auto max-w-4xl">
        <div className="mb-7 max-w-2xl">
          <h1 className="text-2xl font-semibold tracking-tight text-ink">项目健康</h1>
          <p className="mt-2 text-sm leading-6 text-ink-secondary">这里展示页面请求时读取到的运行数据；它不是持续探测的实时 SLA 监控。</p>
        </div>

        <section aria-labelledby="runtime-health" className="rounded-lg border border-line bg-surface-raised p-5 shadow-panel sm:p-6">
          <h2 id="runtime-health" className="text-base font-semibold">当前可读取数据</h2>
          <div className="mt-4 space-y-3">
            {checks.map((check) => (
              <div key={check.label} className="flex flex-col gap-1 rounded-md border border-line px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-5">
                <span className="font-medium text-ink">{check.label}</span>
                <span className={check.status === "pass" ? "text-sm text-emerald-700" : "text-sm text-amber-700"}>{check.detail}</span>
              </div>
            ))}
          </div>
        </section>

        <section aria-labelledby="build-checks" className="mt-6 rounded-lg border border-line bg-surface-raised p-5 sm:p-6">
          <h2 id="build-checks" className="text-base font-semibold">构建时能力检查</h2>
          <p className="mt-2 text-sm leading-6 text-ink-secondary">TypeScript、单元测试、Spec 校验和 Next.js 构建结果只在 CI 或发布流程运行时成立，本页面不会用固定数字冒充当前结果。</p>
          <ul className="mt-4 grid gap-3 text-sm text-ink-secondary sm:grid-cols-2">
            <li className="rounded-md bg-surface-subtle px-4 py-3"><code>npm run test</code><br /><span className="text-xs text-ink-muted">以最近一次 CI 输出为准</span></li>
            <li className="rounded-md bg-surface-subtle px-4 py-3"><code>npm run build</code><br /><span className="text-xs text-ink-muted">以当前部署构建日志为准</span></li>
          </ul>
        </section>

        {quality && (
          <section aria-labelledby="quality-distribution" className="mt-6 rounded-lg border border-line bg-surface-raised p-5 sm:p-6">
            <h2 id="quality-distribution" className="font-semibold">代码质量分布</h2>
            <div className="mt-3 grid grid-cols-2 gap-3 text-center text-sm sm:grid-cols-4">
              <div className="rounded-md bg-emerald-50 p-3"><span className="text-2xl font-semibold text-emerald-700">{quality.excellent}</span><p className="text-emerald-700">Excellent</p></div>
              <div className="rounded-md bg-blue-50 p-3"><span className="text-2xl font-semibold text-blue-700">{quality.good}</span><p className="text-blue-700">Good</p></div>
              <div className="rounded-md bg-amber-50 p-3"><span className="text-2xl font-semibold text-amber-700">{quality.acceptable}</span><p className="text-amber-700">Acceptable</p></div>
              <div className="rounded-md bg-red-50 p-3"><span className="text-2xl font-semibold text-red-700">{quality.poor}</span><p className="text-red-700">Poor</p></div>
            </div>
          </section>
        )}
      </div>
    </AppShell>
  );
}
