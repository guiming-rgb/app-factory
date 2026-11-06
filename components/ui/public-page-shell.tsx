import Link from "next/link";

export function PublicPageShell({
  children,
  title,
  description
}: {
  children: React.ReactNode;
  title: string;
  description?: string;
}) {
  return (
    <div className="min-h-screen bg-surface-canvas text-ink">
      <a href="#main-content" className="skip-link">跳到主要内容</a>
      <header className="border-b border-line bg-surface-raised">
        <div className="mx-auto flex h-16 max-w-5xl items-center justify-between px-5 sm:px-8">
          <Link href="/" className="flex items-center gap-3" aria-label="App 生产工厂首页">
            <span className="flex h-8 w-8 items-center justify-center rounded-md bg-brand text-sm font-bold text-white">A</span>
            <span className="text-sm font-semibold">App 生产工厂</span>
          </Link>
          <Link href="/projects" className="rounded-md px-3 py-2 text-sm font-medium text-ink-secondary hover:bg-surface-subtle hover:text-ink">
            进入工作台
          </Link>
        </div>
      </header>
      <main id="main-content" className="mx-auto max-w-5xl px-5 py-10 sm:px-8 sm:py-14">
        <div className="mb-8 max-w-2xl">
          <h1 className="text-3xl font-semibold tracking-tight">{title}</h1>
          {description && <p className="mt-2 text-sm leading-6 text-ink-secondary">{description}</p>}
        </div>
        {children}
      </main>
    </div>
  );
}
