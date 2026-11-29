import { randomUUID } from "crypto";
import { getSupabaseAdmin } from "@/lib/supabase";

/** 部署卡住（进程被杀）超过这么久，允许下一次请求接手 */
const STALE_MS = 15 * 60 * 1000;

/**
 * 占住一个项目的一键部署，返回本次持锁的 fencing token（lock_token）；
 * 返回 null 表示另一个请求正在部署（双击、超时重试），这时不要再建云项目。
 * 锁表没部署时直接报错，宁可不部署也不重复建付费云项目（M-12）。
 */
export async function claimProvision(projectId: string): Promise<string | null> {
  const supabase = getSupabaseAdmin();
  const lockToken = randomUUID();
  const { error } = await supabase
    .from("project_provision_locks")
    .insert({ project_id: projectId, lock_token: lockToken });
  if (!error) return lockToken;
  if ((error as { code?: string }).code !== "23505") {
    throw new Error(`部署锁不可用，请先执行 supabase/migrations/20261128_audit_hardening_s2.sql：${error.message}`);
  }
  const { data, error: takeoverError } = await supabase
    .from("project_provision_locks")
    .update({ claimed_at: new Date().toISOString(), lock_token: lockToken })
    .eq("project_id", projectId)
    .lt("claimed_at", new Date(Date.now() - STALE_MS).toISOString())
    .select("project_id");
  if (takeoverError) throw new Error(`接手部署锁失败：${takeoverError.message}`);
  return (data?.length ?? 0) > 0 ? lockToken : null;
}

/** 写库前核验当前部署锁的 lock_token 仍归属本请求，防超 15 分钟被接管后旧进程苏醒覆盖新 projectRef（R11-3） */
export async function verifyProvisionLockHeld(
  projectId: string,
  lockToken: string,
): Promise<boolean> {
  if (typeof lockToken !== "string" || lockToken.trim().length === 0) {
    return false;
  }
  const { data, error } = await getSupabaseAdmin()
    .from("project_provision_locks")
    .select("project_id")
    .eq("project_id", projectId)
    .eq("lock_token", lockToken)
    .maybeSingle();
  if (error) {
    throw new Error(`校验部署锁归属失败：${error.message}`);
  }
  return Boolean(data?.project_id);
}

/** 仅释放当前进程持有的 lock_token 锁行，缺失非空 lockToken 时拒绝盲删（M-12 / R11-3） */
export async function releaseProvision(
  projectId: string,
  lockToken: string,
): Promise<void> {
  if (typeof lockToken !== "string" || lockToken.trim().length === 0) {
    console.warn("[provision] 释放部署锁被拒绝：缺少 lockToken", { projectId });
    return;
  }
  const { error } = await getSupabaseAdmin()
    .from("project_provision_locks")
    .delete()
    .eq("project_id", projectId)
    .eq("lock_token", lockToken);
  if (error) console.warn("[provision] 释放部署锁失败：", error.message);
}
