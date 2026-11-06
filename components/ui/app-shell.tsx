"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { AuthHeader } from "@/components/AuthHeader";

const NAV_ITEMS = [
  { href: "/projects", label: "项目", icon: "folder" },
  { href: "/", label: "创建", icon: "plus" },
  { href: "/dashboard", label: "用量", icon: "chart" },
  { href: "/skills", label: "技能", icon: "spark" }
] as const;

function NavIcon({ name }: { name: (typeof NAV_ITEMS)[number]["icon"] }) {
  const paths = {
    folder: <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 6.75h5.1l1.5 1.5h9.9v9a1.5 1.5 0 0 1-1.5 1.5h-15a1.5 1.5 0 0 1-1.5-1.5v-9a1.5 1.5 0 0 1 1.5-1.5Z" />,
    plus: <path strokeLinecap="round" d="M12 5.25v13.5M5.25 12h13.5" />,
    chart: <path strokeLinecap="round" strokeLinejoin="round" d="M5.25 18.75v-6m6.75 6V5.25m6.75 13.5V9" />,
    spark: <path strokeLinecap="round" strokeLinejoin="round" d="m12 3 1.35 4.15L17.5 8.5l-4.15 1.35L12 14l-1.35-4.15L6.5 8.5l4.15-1.35L12 3Zm5.25 10.5.75 2.25 2.25.75-2.25.75-.75 2.25-.75-2.25-2.25-.75 2.25-.75.75-2.25Z" />
  };
  return <svg aria-hidden="true" className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.7}>{paths[name]}</svg>;
}

export function AppShell({
  children,
  title,
  projectTitle
}: {
  children: React.ReactNode;
  title: string;
  projectTitle?: string;
}) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);

  return (
    <div className="min-h-screen bg-surface-canvas text-ink">
      <a href="#main-content" className="skip-link">跳到主要内容</a>
      {open && <button type="button" aria-label="关闭导航遮罩" className="fixed inset-0 z-30 bg-slate-900/30 backdrop-blur-[1px] md:hidden" onClick={() => setOpen(false)} />}
      <aside className={`fixed inset-y-0 left-0 z-40 flex w-[17.5rem] flex-col border-r border-line bg-surface-raised/95 px-3 backdrop-blur py-4 transition-transform md:translate-x-0 ${open ? "translate-x-0 shadow-elevated" : "-translate-x-full"}`}>
        <div className="flex h-12 items-center gap-3 px-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl shadow-panel bg-brand text-sm font-bold text-white">A</span>
          <div>
            <p className="text-sm font-semibold leading-none">App 生产工厂</p>
            <p className="text-[11px] text-ink-muted">AI 创作工作台</p>
          </div>
        </div>
        <nav aria-label="工作台导航" className="mt-8 space-y-1">
          {NAV_ITEMS.map((item) => {
            const active = item.href === "/" ? pathname === "/" : pathname.startsWith(item.href);
            return (
              <Link key={item.href} href={item.href} onClick={() => setOpen(false)} aria-current={active ? "page" : undefined} className={`flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors ${active ? "bg-brand-soft text-brand shadow-panel" : "text-ink-secondary hover:bg-surface-subtle hover:text-ink"}`}>
                <NavIcon name={item.icon} />
                {item.label}
              </Link>
            );
          })}
        </nav>
        <div className="mt-auto rounded-xl border border-line bg-surface-canvas px-3 py-3">
          <p className="text-xs font-medium text-ink">三栈生产</p>
          <p className="mt-1 text-[11px] leading-5 text-ink-muted">Flutter · 微信小程序 · 鸿蒙</p>
        </div>
      </aside>
      <div className="md:pl-[17.5rem]">
        <header className="sticky top-0 z-20 flex h-16 items-center justify-between border-b border-line/80 bg-surface-raised/90 px-4 backdrop-blur-md md:px-8">
          <div className="flex min-w-0 items-center gap-3">
            <button type="button" aria-label="打开导航" aria-expanded={open} className="rounded-lg border border-line p-2 text-ink-secondary md:hidden" onClick={() => setOpen(true)}>
              <svg aria-hidden="true" className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" d="M4 7h16M4 12h16M4 17h16" /></svg>
            </button>
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold">{projectTitle ?? title}</p>
              {projectTitle && <p className="text-xs text-ink-muted">{title}</p>}
            </div>
          </div>
          <AuthHeader />
        </header>
        <main id="main-content" className="px-4 py-7 md:px-8 md:py-9">{children}</main>
      </div>
    </div>
  );
}
