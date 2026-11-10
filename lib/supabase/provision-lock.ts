import { getSupabaseAdmin } from "@/lib/supabase";

/** 部署卡住（进程被杀）超过这么久，允许下一次请求接手 */
const STALE_MS = 15 * 60 * 1000;

/**
 * 占住一个项目的一键部署。返回 false 表示另一个请求正在部署（双击、超时重试），
 * 这时不要再建云项目。锁表没部署时直接报错，宁可不部署也不重复建付费云项目
 */
export async function claimProvision(projectId: string): Promise<boolean> {
  const supabase = getSupabaseAdmin();
  const { error } = await supabase.from("project_provision_locks").insert({ project_id: projectId });
  if (!error) return true;
  if ((error as { code?: string }).code !== "23505") {
    throw new Error(`部署锁不可用，请先执行 supabase/migrations/20261110_audit_provision.sql：${error.message}`);
  }
  const { data, error: takeoverError } = await supabase
    .from("project_provision_locks")
    .update({ claimed_at: new Date().toISOString() })
    .eq("project_id", projectId)
    .lt("claimed_at", new Date(Date.now() - STALE_MS).toISOString())
    .select("project_id");
  if (takeoverError) throw new Error(`接手部署锁失败：${takeoverError.message}`);
  return (data?.length ?? 0) > 0;
}

export async function releaseProvision(projectId: string): Promise<void> {
  const { error } = await getSupabaseAdmin().from("project_provision_locks").delete().eq("project_id", projectId);
  if (error) console.warn("[provision] 释放部署锁失败：", error.message);
}
