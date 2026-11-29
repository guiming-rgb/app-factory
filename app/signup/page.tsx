import Link from "next/link";

import { SignupForm } from "@/components/SignupForm";
import { isAuthEnabled } from "@/lib/auth-config";
import { safeRedirectPath } from "@/lib/auth/safe-redirect";

export default function SignupPage({ searchParams }: { searchParams: { next?: string } }) {
  const nextPath = safeRedirectPath(searchParams.next, "/onboarding");

  return (
    <main className="min-h-screen bg-surface-canvas px-5 py-12 text-ink sm:py-16">
      <div className="mx-auto max-w-md">
        <Link href="/" className="mx-auto flex w-fit items-center gap-3" aria-label="返回 App 生产工厂首页">
          <span className="flex h-10 w-10 items-center justify-center rounded-md bg-brand text-sm font-bold text-white">A</span>
          <span className="text-sm font-semibold">App 生产工厂</span>
        </Link>
        <div className="mt-8 rounded-lg border border-line bg-surface-raised p-6 shadow-panel sm:p-8">
          <h1 className="text-2xl font-semibold tracking-tight">创建账号</h1>
          <p className="mt-2 text-sm text-ink-secondary">注册后继续完善需求并生成应用。</p>
          <div className="mt-7">
            {isAuthEnabled() ? (
              <SignupForm nextPath={nextPath} />
            ) : (
              <div className="rounded-md border border-line bg-surface-subtle p-4 text-sm text-ink-secondary">
                注册暂不可用，请配置认证环境后重试。
              </div>
            )}
          </div>
        </div>
        <p className="mt-6 text-center text-xs text-ink-muted">© {new Date().getFullYear()} App 生产工厂</p>
      </div>
    </main>
  );
}
