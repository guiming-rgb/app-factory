import Link from "next/link";
import { ProjectForm } from "@/components/ProjectForm";

const CAPABILITIES = [
  { title: "9 Agent 串行协作", text: "从产品定义、架构、设计到开发与质量检查，每一步保留可追踪结果。" },
  { title: "19 个行业配置", text: "覆盖金融、电商、教育、医疗、健身等已配置行业，也支持自定义需求。" },
  { title: "三栈源码交付", text: "生成 Flutter、微信小程序与鸿蒙 ArkTS 源码；发行包取决于对应构建环境。" }
];

const WORKFLOW = [
  { step: "01", title: "描述想法", text: "用自然语言说明用户、场景与核心流程。" },
  { step: "02", title: "Agent 生产", text: "9 个角色按序输出 PRD、架构、UI 与测试方案。" },
  { step: "03", title: "编辑 Spec", text: "在可视化编辑器中调整实体、页面与导航。" },
  { step: "04", title: "生成源码", text: "一键产出 Flutter / 微信 / 鸿蒙三栈可继续开发的代码。" }
];

export default function HomePage() {
  return (
    <main className="min-h-screen bg-surface-canvas text-ink">
      <a href="#composer" className="skip-link">跳到创建应用</a>
      <header className="sticky top-0 z-30 border-b border-line/80 bg-surface-raised/90 backdrop-blur-md">
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between px-5 sm:px-8">
          <Link href="/" className="flex items-center gap-3" aria-label="App 生产工厂首页">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand text-sm font-bold text-white shadow-panel">A</span>
            <div className="hidden sm:block">
              <p className="text-sm font-semibold leading-none">App 生产工厂</p>
              <p className="mt-1 text-[11px] text-ink-muted">AI 应用创作工作台</p>
            </div>
          </Link>
          <nav aria-label="首页导航" className="flex items-center gap-2">
            <Link href="/projects" className="hidden rounded-lg px-3 py-2 text-sm text-ink-secondary hover:bg-surface-subtle sm:block">项目</Link>
            <Link href="/dashboard" className="hidden rounded-lg px-3 py-2 text-sm text-ink-secondary hover:bg-surface-subtle md:block">用量</Link>
            <Link href="/login" className="rounded-lg px-3 py-2 text-sm font-medium text-ink-secondary hover:bg-surface-subtle">登录</Link>
            <Link href="/signup" className="btn-primary px-4 py-2">注册</Link>
          </nav>
        </div>
      </header>

      <section className="hero-grid border-b border-line">
        <div className="mx-auto grid max-w-7xl gap-12 px-5 pb-20 pt-16 sm:px-8 md:pt-24 lg:grid-cols-[1.05fr_0.95fr] lg:items-center">
          <div>
            <p className="inline-flex items-center gap-2 rounded-full border border-line bg-surface-raised px-3 py-1 text-xs font-medium text-brand shadow-panel">
              <span className="h-1.5 w-1.5 rounded-full bg-brand" />
              AI 原生软件生产平台
            </p>
            <h1 className="mt-6 max-w-xl text-4xl font-semibold tracking-[-0.04em] text-ink sm:text-5xl lg:text-[3.4rem] lg:leading-[1.05]">
              描述想法，开始创建你的应用
            </h1>
            <p className="mt-6 max-w-xl text-base leading-7 text-ink-secondary sm:text-lg">
              9 个 Agent 按流程完成产品方案与代码生产，为 Flutter、微信小程序和鸿蒙生成可继续开发的源码。
            </p>
            <div className="mt-8 flex flex-wrap gap-2 text-xs text-ink-muted">
              <span className="rounded-full border border-line bg-surface-raised px-3 py-1.5 shadow-panel">过程可追踪</span>
              <span className="rounded-full border border-line bg-surface-raised px-3 py-1.5 shadow-panel">Spec 可编辑</span>
              <span className="rounded-full border border-line bg-surface-raised px-3 py-1.5 shadow-panel">源码可下载</span>
            </div>
          </div>
          <div id="composer">
            <div className="mb-3 flex items-center justify-between px-1">
              <p className="text-sm font-medium text-ink">今天想创建什么？</p>
              <Link href="/onboarding" className="text-xs font-medium text-brand hover:underline">需要引导</Link>
            </div>
            <ProjectForm />
            <p className="mt-3 px-1 text-xs leading-5 text-ink-muted">
              提交后将创建项目并启动后台生产。结果质量取决于需求清晰度，发行包需在对应平台构建环境中产出。
            </p>
          </div>
        </div>
      </section>

      <section aria-labelledby="workflow" className="mx-auto max-w-7xl px-5 py-16 sm:px-8">
        <h2 id="workflow" className="text-sm font-semibold uppercase tracking-[0.14em] text-ink-muted">生产流程</h2>
        <div className="mt-6 grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          {WORKFLOW.map((item) => (
            <article key={item.step} className="surface-card p-5">
              <p className="text-xs font-semibold text-brand">{item.step}</p>
              <h3 className="mt-2 text-base font-semibold text-ink">{item.title}</h3>
              <p className="mt-2 text-sm leading-6 text-ink-secondary">{item.text}</p>
            </article>
          ))}
        </div>
      </section>

      <section aria-labelledby="capabilities" className="border-y border-line bg-surface-raised">
        <div className="mx-auto max-w-7xl px-5 py-14 sm:px-8">
          <div className="max-w-2xl">
            <h2 id="capabilities" className="text-2xl font-semibold tracking-tight">明确的生产边界</h2>
            <p className="mt-2 text-sm leading-6 text-ink-secondary">展示当前已接入的能力，不用营销数字替代真实交付。</p>
          </div>
          <div className="mt-8 grid gap-4 md:grid-cols-3">
            {CAPABILITIES.map((item) => (
              <article key={item.title} className="rounded-xl border border-line bg-surface-canvas p-5 shadow-panel">
                <h3 className="text-sm font-semibold">{item.title}</h3>
                <p className="mt-2 text-sm leading-6 text-ink-secondary">{item.text}</p>
              </article>
            ))}
          </div>
        </div>
      </section>

      <footer className="mx-auto flex max-w-7xl flex-col gap-3 px-5 py-8 text-xs text-ink-muted sm:flex-row sm:items-center sm:justify-between sm:px-8">
        <span>© {new Date().getFullYear()} App 生产工厂</span>
        <div className="flex gap-5">
          <Link href="/privacy" className="hover:text-ink">隐私政策</Link>
          <Link href="/terms" className="hover:text-ink">服务条款</Link>
          <Link href="/health" className="hover:text-ink">服务状态</Link>
        </div>
      </footer>
    </main>
  );
}
