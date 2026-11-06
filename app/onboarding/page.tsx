"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

const INDUSTRIES = [
  { id: "finance", label: "金融理财" },
  { id: "ecommerce", label: "电商零售" },
  { id: "social", label: "社交社区" },
  { id: "crm", label: "企业管理" },
  { id: "fitness", label: "健身运动" },
  { id: "medical", label: "医疗健康" },
  { id: "education", label: "教育学习" },
  { id: "blog", label: "内容博客" }
] as const;

const STORAGE_KEY = "app-factory-onboarding";
type Step = 1 | 2 | 3;
type State = {
  step: Step;
  industry: string;
  idea: string;
  targetUsers: string;
  mustHave: string;
  usageScene: string;
};
const INITIAL_STATE: State = {
  step: 1,
  industry: "",
  idea: "",
  targetUsers: "",
  mustHave: "",
  usageScene: "",
};

export default function OnboardingPage() {
  const router = useRouter();
  const [state, setState] = useState<State>(INITIAL_STATE);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) setState({ ...INITIAL_STATE, ...JSON.parse(saved) as Partial<State> });
    } catch {
      localStorage.removeItem(STORAGE_KEY);
    }
  }, []);

  function update(next: Partial<State>) {
    setState((current) => {
      const value = { ...current, ...next };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
      return value;
    });
  }

  async function createProjectDraft() {
    const cleanIdea = state.idea.trim();
    if (
      cleanIdea.length < 10
      || state.targetUsers.trim().length < 2
      || state.mustHave.trim().length < 2
    ) {
      setError("请完整填写应用想法、目标用户和必须实现的功能。");
      return;
    }
    setLoading(true);
    setError("");
    try {
      const projectRes = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          idea: [
            `行业：${selectedIndustry?.label ?? state.industry}`,
            `应用想法：${cleanIdea}`,
            `目标用户：${state.targetUsers.trim()}`,
            `必须实现：${state.mustHave.trim()}`,
            `主要使用场景：${state.usageScene.trim() || "手机日常使用"}`,
          ].join("\n"),
        })
      });
      const projectData = await projectRes.json();
      if (!projectRes.ok) throw new Error(projectData.error || "创建项目失败");

      const projectId = projectData.project.id as string;
      localStorage.removeItem(STORAGE_KEY);
      router.push(`/projects/${projectId}#spec`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "操作失败，请稍后重试");
      setLoading(false);
    }
  }

  const selectedIndustry = INDUSTRIES.find((item) => item.id === state.industry);
  const progress = Math.round((state.step / 3) * 100);

  return (
    <main className="min-h-screen bg-surface-canvas px-5 py-10 text-ink">
      <a href="#onboarding-content" className="skip-link">跳到引导内容</a>
      <div className="mx-auto max-w-2xl">
        <Link href="/" className="inline-flex items-center gap-2 text-sm font-semibold">
          <span className="flex h-8 w-8 items-center justify-center rounded-md bg-brand text-white">A</span>
          App 生产工厂
        </Link>
        <div className="mt-10">
          <div className="flex items-center justify-between text-xs text-ink-muted">
            <span>首次创建引导</span><span>{state.step} / 3</span>
          </div>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-surface-subtle" role="progressbar" aria-label="引导进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}>
            <div className="h-full rounded-full bg-brand transition-[width]" style={{ width: `${progress}%` }} />
          </div>
        </div>

        <section id="onboarding-content" className="mt-6 rounded-lg border border-line bg-surface-raised p-6 shadow-panel sm:p-8">
          {state.step === 1 && (
            <>
              <p className="text-sm font-medium text-brand">第 1 步</p>
              <h1 className="mt-2 text-2xl font-semibold">选择最接近的行业</h1>
              <p className="mt-2 text-sm leading-6 text-ink-secondary">行业用于帮助系统理解常见页面和数据结构，你仍可在下一步自由描述。</p>
              <div className="mt-7 grid grid-cols-2 gap-3 sm:grid-cols-4">
                {INDUSTRIES.map((industry) => (
                  <button key={industry.id} type="button" aria-pressed={state.industry === industry.id} onClick={() => update({ industry: industry.id })} className={`rounded-md border px-3 py-3 text-sm font-medium ${state.industry === industry.id ? "border-brand bg-brand-soft text-brand" : "border-line text-ink-secondary hover:border-line-strong hover:bg-surface-subtle"}`}>
                    {industry.label}
                  </button>
                ))}
              </div>
            </>
          )}

          {state.step === 2 && (
            <>
              <p className="text-sm font-medium text-brand">第 2 步 · {selectedIndustry?.label}</p>
              <h1 className="mt-2 text-2xl font-semibold">描述你要解决的问题</h1>
              <label htmlFor="onboarding-idea" className="mt-6 block text-sm font-medium">应用需求</label>
              <textarea id="onboarding-idea" name="idea" value={state.idea} maxLength={5000} onChange={(event) => update({ idea: event.target.value })} rows={7} className="mt-2 w-full rounded-md border border-line bg-white p-4 text-sm leading-6 outline-none placeholder:text-ink-muted focus:border-brand" placeholder="例如：为健身教练创建会员训练管理应用，支持课程安排、动作库、训练打卡和身体数据趋势。" />
              <p className="mt-2 text-right text-xs text-ink-muted">{state.idea.length} / 5,000</p>
              <label htmlFor="onboarding-users" className="mt-5 block text-sm font-medium">谁会使用它？</label>
              <input id="onboarding-users" value={state.targetUsers} onChange={(event) => update({ targetUsers: event.target.value })} className="mt-2 w-full rounded-md border border-line bg-white px-4 py-3 text-sm outline-none focus:border-brand" placeholder="例如：健身教练、会员" />
              <label htmlFor="onboarding-must-have" className="mt-5 block text-sm font-medium">最必须实现什么？</label>
              <input id="onboarding-must-have" value={state.mustHave} onChange={(event) => update({ mustHave: event.target.value })} className="mt-2 w-full rounded-md border border-line bg-white px-4 py-3 text-sm outline-none focus:border-brand" placeholder="例如：安排课程、训练打卡、查看数据趋势" />
              <label htmlFor="onboarding-scene" className="mt-5 block text-sm font-medium">通常在什么场景使用？</label>
              <input id="onboarding-scene" value={state.usageScene} onChange={(event) => update({ usageScene: event.target.value })} className="mt-2 w-full rounded-md border border-line bg-white px-4 py-3 text-sm outline-none focus:border-brand" placeholder="例如：教练在手机上随时管理会员" />
            </>
          )}

          {state.step === 3 && (
            <>
              <p className="text-sm font-medium text-brand">第 3 步</p>
              <h1 className="mt-2 text-2xl font-semibold">确认需求并查看蓝图</h1>
              <div className="mt-6 space-y-4 rounded-md border border-line bg-surface-canvas p-5 text-sm">
                <div><p className="text-xs text-ink-muted">行业</p><p className="mt-1 font-medium">{selectedIndustry?.label}</p></div>
                <div><p className="text-xs text-ink-muted">需求</p><p className="mt-1 whitespace-pre-wrap leading-6 text-ink-secondary">{state.idea}</p></div>
                <div><p className="text-xs text-ink-muted">目标用户</p><p className="mt-1 text-ink-secondary">{state.targetUsers}</p></div>
                <div><p className="text-xs text-ink-muted">必须实现</p><p className="mt-1 text-ink-secondary">{state.mustHave}</p></div>
                <div><p className="text-xs text-ink-muted">下一步</p><p className="mt-1 text-ink-secondary">先查看页面蓝图和交付清单；确认后再启动 AI 生产，不会立即消耗生成额度。</p></div>
              </div>
            </>
          )}

          <div aria-live="assertive" className="mt-5">
            {error && <p className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</p>}
          </div>
          <div className="mt-7 flex items-center justify-between border-t border-line pt-5">
            {state.step > 1 ? <button type="button" disabled={loading} onClick={() => update({ step: (state.step - 1) as Step })} className="rounded-md border border-line px-4 py-2 text-sm font-medium text-ink-secondary hover:bg-surface-subtle">上一步</button> : <Link href="/" className="text-sm text-ink-muted hover:text-ink">返回首页</Link>}
            {state.step < 3 ? <button type="button" disabled={(state.step === 1 && !state.industry) || (state.step === 2 && (state.idea.trim().length < 10 || state.targetUsers.trim().length < 2 || state.mustHave.trim().length < 2))} onClick={() => update({ step: (state.step + 1) as Step })} className="rounded-md bg-brand px-5 py-2.5 text-sm font-semibold text-white hover:bg-brand-hover disabled:cursor-not-allowed disabled:opacity-40">继续</button> : <button type="button" disabled={loading} onClick={createProjectDraft} className="rounded-md bg-brand px-5 py-2.5 text-sm font-semibold text-white hover:bg-brand-hover disabled:cursor-not-allowed disabled:opacity-50">{loading ? "正在创建蓝图…" : "创建项目并查看蓝图"}</button>}
          </div>
        </section>
      </div>
    </main>
  );
}
