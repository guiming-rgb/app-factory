-- 2026-11-06 全链条审计：收紧读取策略。
-- 这些表都只由服务端用 service_role 访问，service_role 绕过 RLS，所以这里只收权限。
-- 表可能分散在 sql/migrations 和 supabase/migrations，用 to_regclass 防止缺表时报错。

DO $$
BEGIN
  -- 邀请令牌：原策略 USING (token IS NOT NULL) 恒真，持 anon key 就能读出全部令牌
  IF to_regclass('public.workspace_invites') IS NOT NULL THEN
    DROP POLICY IF EXISTS "workspace_invites_select_invitee" ON workspace_invites;
  END IF;

  -- Stripe 事件：payload 含完整事件，20260620 的注释说已收权，实际没有语句实现
  IF to_regclass('public.stripe_events') IS NOT NULL THEN
    ALTER TABLE stripe_events ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON stripe_events FROM anon, authenticated;
  END IF;

  IF to_regclass('public.sync_conflicts') IS NOT NULL THEN
    ALTER TABLE sync_conflicts ENABLE ROW LEVEL SECURITY;
  END IF;

  -- 合伙人：原策略把“任意工作区 owner/admin”当成平台管理员，任何人建个工作区就有权限
  IF to_regclass('public.partners') IS NOT NULL THEN
    DROP POLICY IF EXISTS "partners_select_all" ON partners;
    DROP POLICY IF EXISTS "partners_insert_admin" ON partners;
    DROP POLICY IF EXISTS "partners_update_admin" ON partners;
    DROP POLICY IF EXISTS "partners_delete_admin" ON partners;
  END IF;
  IF to_regclass('public.referrals') IS NOT NULL THEN
    DROP POLICY IF EXISTS "referrals_select_admin" ON referrals;
    DROP POLICY IF EXISTS "referrals_insert_admin" ON referrals;
    DROP POLICY IF EXISTS "referrals_update_admin" ON referrals;
  END IF;
  IF to_regclass('public.partner_payouts') IS NOT NULL THEN
    DROP POLICY IF EXISTS "partner_payouts_select_admin" ON partner_payouts;
    DROP POLICY IF EXISTS "partner_payouts_insert_admin" ON partner_payouts;
    DROP POLICY IF EXISTS "partner_payouts_update_admin" ON partner_payouts;
  END IF;
END $$;
