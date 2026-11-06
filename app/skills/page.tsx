import { SkillsAdminPanel } from "@/components/SkillsAdminPanel";
import { AppShell } from "@/components/ui/app-shell";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export default function SkillsManagePage() {
  return (
    <AppShell title="技能">
      <div className="mx-auto max-w-5xl">
        <div className="mb-7 max-w-2xl">
          <h1 className="text-2xl font-semibold tracking-tight text-ink">技能管理</h1>
          <p className="mt-2 text-sm leading-6 text-ink-secondary">维护 Agent 可绑定的草稿与已发布技能。</p>
        </div>
        <SkillsAdminPanel />
      </div>
    </AppShell>
  );
}
