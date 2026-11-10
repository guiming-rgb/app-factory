-- 2026-11-10 审计修复（开通与工作流）。
-- 表可能分散在 sql/migrations 和 supabase/migrations，用 to_regclass 防止缺表时报错。

-- D1-8 一键部署锁：以前创建外部 Supabase 项目和写回连接信息之间没有任何占位，
-- 双击、超时重试会各建一个云项目，先建的那个成了孤儿还在计费。部署前先插一行占住，结束后删掉。
CREATE TABLE IF NOT EXISTS project_provision_locks (
  project_id uuid PRIMARY KEY,
  claimed_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE project_provision_locks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON project_provision_locks FROM anon, authenticated;
COMMENT ON TABLE project_provision_locks IS '一键部署进行中的项目；只由服务端 service_role 读写';

-- D1-12 退还配额：建项目、生成失败时把预扣的一次还回去（不会减到负数）
CREATE OR REPLACE FUNCTION refund_projects_used(uid uuid)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE user_quotas SET projects_used = greatest(projects_used - 1, 0), updated_at = now() WHERE user_id = uid;
END; $$;

CREATE OR REPLACE FUNCTION refund_codegen_used(uid uuid)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE user_quotas SET codegen_used = greatest(codegen_used - 1, 0), updated_at = now() WHERE user_id = uid;
END; $$;

-- D1-14 版本号：原触发器设了 search_path = '' 却写的是不带 schema 的 spec_versions，
-- 执行时找不到表；而且 MAX+1 不加锁，并发保存会算出同一个版本号撞唯一约束。
-- 改成写全 schema，并按项目加事务级咨询锁，同一项目的保存排队取号。
CREATE OR REPLACE FUNCTION trg_auto_version_number()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(NEW.project_id::text));
  SELECT COALESCE(MAX(sv.version_number), 0) + 1
  INTO NEW.version_number
  FROM public.spec_versions sv
  WHERE sv.project_id = NEW.project_id;
  RETURN NEW;
END;
$$;

NOTIFY pgrst, 'reload schema';
