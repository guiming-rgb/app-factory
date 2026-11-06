"use client";

import { useEffect, useId, useState } from "react";
import { useRouter } from "next/navigation";

import { createSupabaseBrowserClient } from "@/lib/supabase/browser";

export function ProjectForm() {
  const router = useRouter();
  const fieldId = useId();
  const [idea, setIdea] = useState("");
  const [status, setStatus] = useState<"idle" | "creating" | "generating">("idle");
  const [error, setError] = useState("");
  const [authRequired, setAuthRequired] = useState(false);

  useEffect(() => {
    setAuthRequired(!!process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY);
  }, []);

  async function handleSubmit(event?: React.FormEvent) {
    event?.preventDefault();
    setError("");

    const cleanIdea = idea.trim();

    if (!cleanIdea) {
      setError("请先输入你的 App 想法");
      return;
    }

    if (cleanIdea.length < 10) {
      setError("请更具体地描述你的 App 想法，至少 10 个字");
      return;
    }

    if (authRequired) {
      try {
        const supabase = createSupabaseBrowserClient();
        const { data } = await supabase.auth.getUser();
        if (!data.user) {
          router.push(`/login?next=${encodeURIComponent("/")}`);
          return;
        }
      } catch {
        router.push("/login");
        return;
      }
    }

    setStatus("creating");

    try {
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ idea: cleanIdea })
      });

      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.error || "创建项目失败");
      }

      setStatus("generating");
      const generateRes = await fetch(`/api/projects/${data.project.id}/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({})
      });
      if (!generateRes.ok) {
        router.push(`/projects/${data.project.id}`);
        return;
      }
      router.push(`/projects/${data.project.id}`);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "提交失败";
      setError(message);
    } finally {
      setStatus("idle");
    }
  }

  return (
    <form onSubmit={handleSubmit} className="surface-card w-full p-2 text-left shadow-elevated">
      <label htmlFor={fieldId} className="sr-only">描述你想创建的应用</label>

      <textarea
        id={fieldId}
        name="idea"
        maxLength={5000}
        className="min-h-40 w-full resize-y rounded-md border-0 bg-transparent p-4 text-base leading-7 text-ink outline-none placeholder:text-ink-muted focus:shadow-none"
        placeholder="描述你的产品、用户和核心流程。例如：为独立咖啡店创建会员积分应用，店主可发券，顾客扫码领取并查看积分。"
        value={idea}
        onChange={(e) => setIdea(e.target.value)}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
            event.preventDefault();
            void handleSubmit();
          }
        }}
        aria-describedby={`${fieldId}-hint ${fieldId}-error`}
        aria-invalid={Boolean(error)}
      />

      <div aria-live="polite" id={`${fieldId}-error`} className="px-4">
        {error && <p className="text-sm text-red-700">{error}</p>}
      </div>

      <div className="flex flex-col gap-3 border-t border-line px-3 py-3 sm:flex-row sm:items-center sm:justify-between">
        <div id={`${fieldId}-hint`} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted">
          <span>{idea.length.toLocaleString()} / 5,000</span>
          <span>⌘/Ctrl + Enter 提交</span>
          <span>生成 Flutter、微信小程序、鸿蒙源码</span>
        </div>
        <button
          type="submit"
          disabled={status !== "idle"}
          className="btn-primary shrink-0 px-5"
        >
          {status === "creating" ? "正在创建…" : status === "generating" ? "正在启动 Agent…" : "开始创建"}
        </button>
      </div>
    </form>
  );
}
