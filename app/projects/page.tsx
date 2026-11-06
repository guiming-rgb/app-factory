import Link from "next/link";
import { UserProfilePanel } from "@/components/UserProfilePanel";
import { AppShell } from "@/components/ui/app-shell";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { ProjectStatusBadge } from "@/components/ui/project-status-badge";
import { listProjectsForPage } from "@/lib/projects-server";
import { getServerUser } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export default async function ProjectsListPage() {
  const user = await getServerUser();
  const projects = await listProjectsForPage(user?.id ?? null);

  return (
    <AppShell title="项目">
      <div className="mx-auto max-w-6xl">
        <PageHeader
          eyebrow="工作台"
          title="我的项目"
          description={
            user?.email
              ? `已登录：${user.email} · 仅显示您创建的项目`
              : "查看最近创建的方案项目（最多展示 50 条）。"
          }
          actions={
            <Link href="/" className="btn-primary">
              新建项目
            </Link>
          }
        />

        {user ? (
          <div className="mb-6">
            <UserProfilePanel />
          </div>
        ) : null}

        {projects === null ? (
          <div className="rounded-xl border border-red-200 bg-red-50 p-6 text-red-800">
            无法加载项目列表，请检查 Supabase 环境变量（NEXT_PUBLIC_SUPABASE_URL、SUPABASE_SERVICE_ROLE_KEY）与数据库表是否已初始化。
          </div>
        ) : projects.length === 0 ? (
          <EmptyState
            title="还没有项目"
            description="从首页描述你的想法，系统会创建项目并启动 9 Agent 串行生产。"
            actionLabel="开始创建"
            actionHref="/"
          />
        ) : (
          <ul className="grid gap-4 lg:grid-cols-2">
            {projects.map((p) => (
              <li key={p.id}>
                <Link
                  href={`/projects/${p.id}`}
                  className="group flex h-full flex-col gap-4 rounded-xl border border-line bg-surface-raised p-5 shadow-panel transition-all hover:-translate-y-0.5 hover:border-line-strong hover:shadow-elevated"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="truncate text-base font-semibold text-ink group-hover:text-brand">
                        {p.title}
                      </p>
                      <p className="mt-1 text-xs text-ink-muted">ID：{p.id}</p>
                    </div>
                    <ProjectStatusBadge status={p.status} />
                  </div>
                  <p className="text-xs text-ink-muted">
                    更新于 {new Date(p.updated_at).toLocaleString("zh-CN")}
                  </p>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </AppShell>
  );
}
