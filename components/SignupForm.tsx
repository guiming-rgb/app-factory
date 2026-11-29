"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { safeRedirectPath } from "@/lib/auth/safe-redirect";
import { createSupabaseBrowserClient } from "@/lib/supabase/browser";

const inputClass = "w-full rounded-md border border-line bg-surface-raised px-3.5 py-2.5 text-sm text-ink placeholder:text-ink-muted hover:border-line-strong";

export function SignupForm({ nextPath }: { nextPath: string }) {
  const safeNextPath = safeRedirectPath(nextPath, "/onboarding");
  const router = useRouter();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setMessage("");
    setLoading(true);
    try {
      const supabase = createSupabaseBrowserClient();
      const appUrl = process.env.NEXT_PUBLIC_APP_URL?.replace(/\/$/, "") ?? window.location.origin;
      const { data, error: signUpError } = await supabase.auth.signUp({
        email: email.trim(),
        password,
        options: {
          data: { name: name.trim() || undefined },
          emailRedirectTo: `${appUrl}/auth/callback?next=${encodeURIComponent(safeNextPath)}`
        }
      });
      if (signUpError) throw signUpError;
      if (data.session) {
        router.push(safeNextPath);
        router.refresh();
        return;
      }
      setMessage("注册成功！请检查邮箱并完成验证。");
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "注册失败");
    } finally {
      setLoading(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <label className="block text-sm font-medium text-ink-secondary">
        姓名（可选）
        <input type="text" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} className={`${inputClass} mt-1.5`} placeholder="你的姓名" />
      </label>
      <label className="block text-sm font-medium text-ink-secondary">
        邮箱
        <input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} className={`${inputClass} mt-1.5`} placeholder="you@example.com" />
      </label>
      <label className="block text-sm font-medium text-ink-secondary">
        密码
        <input type="password" required minLength={6} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} className={`${inputClass} mt-1.5`} placeholder="至少 6 位" />
      </label>
      {error && <div role="alert" className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>}
      {message && <div role="status" className="rounded-md border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700">{message}</div>}
      <label className="flex items-start gap-2 text-xs leading-5 text-ink-muted">
        <input type="checkbox" required className="mt-0.5 h-4 w-4 shrink-0 rounded border-line-strong text-brand" />
        <span>我已阅读并同意 <Link href="/privacy" target="_blank" className="font-medium text-brand hover:underline">隐私政策</Link> 和 <Link href="/terms" target="_blank" className="font-medium text-brand hover:underline">服务条款</Link></span>
      </label>
      <button type="submit" disabled={loading} className="w-full rounded-md bg-brand py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-brand-hover disabled:cursor-not-allowed disabled:opacity-50">
        {loading ? "注册中…" : "创建账号"}
      </button>
      <p className="text-center text-sm text-ink-muted">已有账号？ <Link href={`/login${safeNextPath !== "/onboarding" ? `?next=${encodeURIComponent(safeNextPath)}` : ""}`} className="font-medium text-brand hover:underline">登录</Link></p>
    </form>
  );
}
