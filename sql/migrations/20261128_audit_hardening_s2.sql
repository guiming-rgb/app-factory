-- ============================================================
-- 2026-11-28 阶段 S · 批次 S2：数据库 RLS 终极收口 + 原子计费/配额/限流加固
-- 覆盖审计项：A-05, A-07, H-06, H-07, H-12, H-13, M-03, M-12, M-13
--
-- 设计原则：
--   1. 白名单优先于黑名单：先清空调优表上所有遗留策略，再只授予最小角色集合；
--   2. 100% 幂等：连续执行两遍零报错；对可选表均通过 to_regclass 判断；
--   3. 消除 workspace_members / project_members 自查询无限递归（42P17）与恒真自连接；
--   4. 全部管理/清理/计费/配额/限流 SECURITY DEFINER RPC 统一锁死
--      SET search_path = public, pg_temp 并收回 PUBLIC/anon/authenticated 执行权，仅授 service_role；
--   5. projects 采用用户已拍板的「方案 A」工作区权威 RBAC：
--      - workspace_id 非空：仅当前 workspace_members 成员可读，owner/admin/editor 可写，owner/admin 可删；
--        已被移出工作区的原创建者 owner_id 拒绝访问；
--      - workspace_id 为空：仅个人 owner_id 可读写删。
-- ============================================================

-- ════════════════════════════════════════════════════════════
-- 1. 权威多租户 RLS 辅助函数（SECURITY DEFINER 避免策略自递归）
-- ════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.is_workspace_member(p_workspace_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_workspace_id IS NULL OR auth.uid() IS NULL THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1
    FROM public.workspace_members wm
    WHERE wm.workspace_id = p_workspace_id
      AND wm.user_id = auth.uid()
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.has_workspace_role(p_workspace_id uuid, p_roles text[])
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_workspace_id IS NULL OR auth.uid() IS NULL OR p_roles IS NULL THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1
    FROM public.workspace_members wm
    WHERE wm.workspace_id = p_workspace_id
      AND wm.user_id = auth.uid()
      AND wm.role = ANY(p_roles)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.is_project_member(p_project_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_project_id IS NULL OR auth.uid() IS NULL THEN
    RETURN false;
  END IF;
  IF to_regclass('public.project_members') IS NULL THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1
    FROM public.project_members pm
    WHERE pm.project_id = p_project_id
      AND pm.user_id = auth.uid()
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.can_read_project(p_project_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_project_id IS NULL OR auth.uid() IS NULL THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1
    FROM public.projects p
    WHERE p.id = p_project_id
      AND (
        (p.workspace_id IS NOT NULL AND public.is_workspace_member(p.workspace_id))
        OR (p.workspace_id IS NULL AND p.owner_id = auth.uid())
      )
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.can_write_project(p_project_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_project_id IS NULL OR auth.uid() IS NULL THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1
    FROM public.projects p
    WHERE p.id = p_project_id
      AND (
        (p.workspace_id IS NOT NULL AND public.has_workspace_role(p.workspace_id, ARRAY['owner', 'admin', 'editor']))
        OR (p.workspace_id IS NULL AND p.owner_id = auth.uid())
      )
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.can_delete_project(p_project_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_project_id IS NULL OR auth.uid() IS NULL THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1
    FROM public.projects p
    WHERE p.id = p_project_id
      AND (
        (p.workspace_id IS NOT NULL AND public.has_workspace_role(p.workspace_id, ARRAY['owner', 'admin']))
        OR (p.workspace_id IS NULL AND p.owner_id = auth.uid())
      )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.is_workspace_member(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.has_workspace_role(uuid, text[]) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_project_member(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.can_read_project(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.can_write_project(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.can_delete_project(uuid) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.is_workspace_member(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.has_workspace_role(uuid, text[]) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_project_member(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.can_read_project(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.can_write_project(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.can_delete_project(uuid) TO authenticated, service_role;

-- ════════════════════════════════════════════════════════════
-- 2. 全表白名单 RLS 终极收口
-- ════════════════════════════════════════════════════════════

DO $$
DECLARE
  pol RECORD;
  col_list TEXT;
  fk_rec RECORD;
BEGIN
  -- ── 2.1 marketplace_components ─────────────────────────────
  IF to_regclass('public.marketplace_components') IS NOT NULL THEN
    ALTER TABLE public.marketplace_components ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'marketplace_components' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.marketplace_components', pol.policyname);
    END LOOP;

    REVOKE ALL ON public.marketplace_components FROM anon;
    GRANT SELECT ON public.marketplace_components TO anon;

    CREATE POLICY "mc_public_read_approved" ON public.marketplace_components
      FOR SELECT TO anon, authenticated
      USING (approved = true);

    CREATE POLICY "mc_owner_read_own" ON public.marketplace_components
      FOR SELECT TO authenticated
      USING (author_id = auth.uid());

    CREATE POLICY "mc_auth_insert_unapproved" ON public.marketplace_components
      FOR INSERT TO authenticated
      WITH CHECK (
        author_id = auth.uid()
        AND approved = false
        AND COALESCE(downloads, 0) = 0
        AND COALESCE(rating, 0) = 0
      );

    CREATE POLICY "mc_owner_update_unapproved" ON public.marketplace_components
      FOR UPDATE TO authenticated
      USING (author_id = auth.uid() AND approved = false)
      WITH CHECK (
        author_id = auth.uid()
        AND approved = false
        AND COALESCE(downloads, 0) = 0
        AND COALESCE(rating, 0) = 0
      );

    CREATE POLICY "mc_owner_delete_own" ON public.marketplace_components
      FOR DELETE TO authenticated
      USING (author_id = auth.uid());

    CREATE POLICY "mc_service_role_all" ON public.marketplace_components
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  -- ── 2.2 marketplace_reviews ────────────────────────────────
  IF to_regclass('public.marketplace_reviews') IS NOT NULL THEN
    ALTER TABLE public.marketplace_reviews ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'marketplace_reviews' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.marketplace_reviews', pol.policyname);
    END LOOP;

    REVOKE ALL ON public.marketplace_reviews FROM anon;
    GRANT SELECT ON public.marketplace_reviews TO anon;

    CREATE POLICY "mr_public_read" ON public.marketplace_reviews
      FOR SELECT TO anon, authenticated
      USING (true);

    CREATE POLICY "mr_auth_insert_own" ON public.marketplace_reviews
      FOR INSERT TO authenticated
      WITH CHECK (
        user_id = auth.uid()
        AND EXISTS (
          SELECT 1
          FROM public.marketplace_components mc
          WHERE mc.id = component_id
            AND mc.approved = true
        )
      );

    CREATE POLICY "mr_owner_delete_own" ON public.marketplace_reviews
      FOR DELETE TO authenticated
      USING (user_id = auth.uid());

    CREATE POLICY "mr_service_role_all" ON public.marketplace_reviews
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);

    CREATE UNIQUE INDEX IF NOT EXISTS idx_mr_component_user_unique
      ON public.marketplace_reviews (component_id, user_id)
      WHERE user_id IS NOT NULL;
  END IF;

  -- ── 2.3 user_tokens / push_topics / sync_queue ─────────────
  IF to_regclass('public.user_tokens') IS NOT NULL THEN
    ALTER TABLE public.user_tokens ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'user_tokens' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.user_tokens', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.user_tokens FROM anon;

    CREATE POLICY "user_tokens_own" ON public.user_tokens
      FOR ALL TO authenticated
      USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

    CREATE POLICY "user_tokens_service_all" ON public.user_tokens
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  IF to_regclass('public.push_topics') IS NOT NULL THEN
    ALTER TABLE public.push_topics ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'push_topics' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.push_topics', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.push_topics FROM anon;

    CREATE POLICY "push_topics_own" ON public.push_topics
      FOR ALL TO authenticated
      USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

    CREATE POLICY "push_topics_service_all" ON public.push_topics
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  IF to_regclass('public.sync_queue') IS NOT NULL THEN
    ALTER TABLE public.sync_queue ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sync_queue' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.sync_queue', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.sync_queue FROM anon;

    CREATE POLICY "sync_queue_own" ON public.sync_queue
      FOR ALL TO authenticated
      USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

    CREATE POLICY "sync_queue_service_all" ON public.sync_queue
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  -- ── 2.4 experiments / experiment_assignments / experiment_events / publish_history ──
  IF to_regclass('public.experiments') IS NOT NULL THEN
    ALTER TABLE public.experiments ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'experiments' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.experiments', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.experiments FROM anon;

    CREATE POLICY "experiments_auth_read_running" ON public.experiments
      FOR SELECT TO authenticated
      USING (status = 'running');

    CREATE POLICY "experiments_service_all" ON public.experiments
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  IF to_regclass('public.experiment_assignments') IS NOT NULL THEN
    ALTER TABLE public.experiment_assignments ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'experiment_assignments' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.experiment_assignments', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.experiment_assignments FROM anon;
    REVOKE INSERT, UPDATE, DELETE ON public.experiment_assignments FROM authenticated;

    CREATE POLICY "experiment_assignments_read_own" ON public.experiment_assignments
      FOR SELECT TO authenticated
      USING (user_id = auth.uid()::text);

    CREATE POLICY "experiment_assignments_service_all" ON public.experiment_assignments
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  IF to_regclass('public.experiment_events') IS NOT NULL THEN
    ALTER TABLE public.experiment_events ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'experiment_events' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.experiment_events', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.experiment_events FROM anon;
    REVOKE INSERT, UPDATE, DELETE ON public.experiment_events FROM authenticated;

    CREATE POLICY "experiment_events_read_own" ON public.experiment_events
      FOR SELECT TO authenticated
      USING (user_id = auth.uid()::text);

    CREATE POLICY "experiment_events_service_all" ON public.experiment_events
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  IF to_regclass('public.publish_history') IS NOT NULL THEN
    ALTER TABLE public.publish_history ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'publish_history' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.publish_history', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.publish_history FROM anon, authenticated;

    CREATE POLICY "publish_history_service_all" ON public.publish_history
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  -- ── 2.5 security_audit_log ─────────────────────────────────
  IF to_regclass('public.security_audit_log') IS NOT NULL THEN
    ALTER TABLE public.security_audit_log ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'security_audit_log' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.security_audit_log', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.security_audit_log FROM anon, authenticated;

    CREATE POLICY "security_audit_log_service_all" ON public.security_audit_log
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  -- ── 2.6 workspaces / workspace_members / workspace_invites ─
  IF to_regclass('public.workspaces') IS NOT NULL THEN
    ALTER TABLE public.workspaces ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'workspaces' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.workspaces', pol.policyname);
    END LOOP;

    -- R11-1：严禁 authenticated 直连 INSERT/DELETE 或改写 owner_id/subscription_tier/member_count，
    -- 仅放行只读 SELECT 与受控安全元数据列的列级 UPDATE（工作区创建/删除/转让均走服务端 service_role）
    REVOKE ALL ON public.workspaces FROM anon, authenticated;
    GRANT SELECT ON public.workspaces TO authenticated;

    SELECT string_agg(format('%I', column_name), ', ')
    INTO col_list
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'workspaces'
      AND column_name IN ('name', 'description', 'logo_url', 'updated_at');

    IF col_list IS NOT NULL AND length(col_list) > 0 THEN
      EXECUTE format('GRANT UPDATE (%s) ON public.workspaces TO authenticated', col_list);
    END IF;

    CREATE POLICY "workspaces_select_member" ON public.workspaces
      FOR SELECT TO authenticated
      USING (public.is_workspace_member(id));

    CREATE POLICY "workspaces_update_admin" ON public.workspaces
      FOR UPDATE TO authenticated
      USING (public.has_workspace_role(id, ARRAY['owner', 'admin']))
      WITH CHECK (public.has_workspace_role(id, ARRAY['owner', 'admin']));

    CREATE POLICY "workspaces_service_all" ON public.workspaces
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  IF to_regclass('public.workspace_members') IS NOT NULL THEN
    ALTER TABLE public.workspace_members ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'workspace_members' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.workspace_members', pol.policyname);
    END LOOP;

    -- R11-1：成员增删改统一经 team-service.ts (service_role) 校验席位上限与计费，收回 authenticated 直写权
    REVOKE ALL ON public.workspace_members FROM anon, authenticated;
    GRANT SELECT ON public.workspace_members TO authenticated;

    CREATE POLICY "workspace_members_select_member" ON public.workspace_members
      FOR SELECT TO authenticated
      USING (public.is_workspace_member(workspace_id));

    CREATE POLICY "workspace_members_service_all" ON public.workspace_members
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  IF to_regclass('public.workspace_invites') IS NOT NULL THEN
    ALTER TABLE public.workspace_invites ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'workspace_invites' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.workspace_invites', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.workspace_invites FROM anon;

    CREATE POLICY "workspace_invites_admin_all" ON public.workspace_invites
      FOR ALL TO authenticated
      USING (public.has_workspace_role(workspace_id, ARRAY['owner', 'admin']))
      WITH CHECK (public.has_workspace_role(workspace_id, ARRAY['owner', 'admin']));

    CREATE POLICY "workspace_invites_service_all" ON public.workspace_invites
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  -- ── 2.7 projects（方案 A 权威工作区 RBAC + workspace_id ON DELETE CASCADE）──
  IF to_regclass('public.projects') IS NOT NULL THEN
    ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'projects' AND column_name = 'workspace_id'
    ) THEN
      ALTER TABLE public.projects ADD COLUMN workspace_id uuid;
    END IF;

    -- 将 projects.workspace_id 外键双保险升级为 ON DELETE CASCADE
    IF to_regclass('public.workspaces') IS NOT NULL THEN
      FOR fk_rec IN
        SELECT c.conname, c.confdeltype
        FROM pg_constraint c
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
        WHERE c.conrelid = 'public.projects'::regclass
          AND c.contype = 'f'
          AND c.confrelid = 'public.workspaces'::regclass
          AND a.attname = 'workspace_id'
      LOOP
        IF fk_rec.confdeltype <> 'c' THEN
          EXECUTE format('ALTER TABLE public.projects DROP CONSTRAINT %I', fk_rec.conname);
        END IF;
      END LOOP;

      IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint c
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
        WHERE c.conrelid = 'public.projects'::regclass
          AND c.contype = 'f'
          AND c.confrelid = 'public.workspaces'::regclass
          AND a.attname = 'workspace_id'
          AND c.confdeltype = 'c'
      ) THEN
        ALTER TABLE public.projects
          ADD CONSTRAINT projects_workspace_id_fkey
          FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE;
      END IF;
    END IF;

    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'projects' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.projects', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.projects FROM anon;

    CREATE POLICY "projects_select_authoritative" ON public.projects
      FOR SELECT TO authenticated
      USING (
        (workspace_id IS NOT NULL AND public.is_workspace_member(workspace_id))
        OR (workspace_id IS NULL AND owner_id = auth.uid())
      );

    CREATE POLICY "projects_insert_authoritative" ON public.projects
      FOR INSERT TO authenticated
      WITH CHECK (
        (workspace_id IS NULL AND owner_id = auth.uid())
        OR (
          workspace_id IS NOT NULL
          AND owner_id = auth.uid()
          AND public.has_workspace_role(workspace_id, ARRAY['owner', 'admin', 'editor'])
        )
      );

    CREATE POLICY "projects_update_authoritative" ON public.projects
      FOR UPDATE TO authenticated
      USING (
        (workspace_id IS NOT NULL AND public.has_workspace_role(workspace_id, ARRAY['owner', 'admin', 'editor']))
        OR (workspace_id IS NULL AND owner_id = auth.uid())
      )
      WITH CHECK (
        (workspace_id IS NOT NULL AND public.has_workspace_role(workspace_id, ARRAY['owner', 'admin', 'editor']))
        OR (workspace_id IS NULL AND owner_id = auth.uid())
      );

    CREATE POLICY "projects_delete_authoritative" ON public.projects
      FOR DELETE TO authenticated
      USING (
        (workspace_id IS NOT NULL AND public.has_workspace_role(workspace_id, ARRAY['owner', 'admin']))
        OR (workspace_id IS NULL AND owner_id = auth.uid())
      );

    CREATE POLICY "projects_service_all" ON public.projects
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  -- ── 2.8 project_members & share_links ──────────────────────
  IF to_regclass('public.project_members') IS NOT NULL THEN
    ALTER TABLE public.project_members ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'project_members' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.project_members', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.project_members FROM anon;

    CREATE POLICY "project_members_select_authorized" ON public.project_members
      FOR SELECT TO authenticated
      USING (
        user_id = auth.uid()
        OR public.is_project_member(project_id)
        OR public.can_read_project(project_id)
      );

    CREATE POLICY "project_members_manage_owner" ON public.project_members
      FOR ALL TO authenticated
      USING (public.can_delete_project(project_id))
      WITH CHECK (public.can_delete_project(project_id));

    CREATE POLICY "project_members_service_all" ON public.project_members
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  IF to_regclass('public.share_links') IS NOT NULL THEN
    ALTER TABLE public.share_links ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'share_links' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.share_links', pol.policyname);
    END LOOP;
    -- 公开分享访问必须经服务端按精确 token 走 service_role 查询，禁止 anon 扫表枚举全部 token
    REVOKE ALL ON public.share_links FROM anon;

    CREATE POLICY "share_links_select_authorized" ON public.share_links
      FOR SELECT TO authenticated
      USING (public.can_read_project(project_id));

    CREATE POLICY "share_links_manage_writer" ON public.share_links
      FOR ALL TO authenticated
      USING (public.can_write_project(project_id))
      WITH CHECK (public.can_write_project(project_id));

    CREATE POLICY "share_links_service_all" ON public.share_links
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  -- ── 2.9 项目子表对齐权威项目权限 ───────────────────────────
  IF to_regclass('public.agent_runs') IS NOT NULL THEN
    ALTER TABLE public.agent_runs ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'agent_runs' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.agent_runs', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.agent_runs FROM anon;
    REVOKE INSERT, UPDATE, DELETE ON public.agent_runs FROM authenticated;

    CREATE POLICY "agent_runs_select_authorized" ON public.agent_runs
      FOR SELECT TO authenticated
      USING (public.can_read_project(project_id));

    CREATE POLICY "agent_runs_service_all" ON public.agent_runs
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  IF to_regclass('public.codegen_runs') IS NOT NULL THEN
    ALTER TABLE public.codegen_runs ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'codegen_runs' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.codegen_runs', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.codegen_runs FROM anon;
    REVOKE INSERT, UPDATE, DELETE ON public.codegen_runs FROM authenticated;

    CREATE POLICY "codegen_runs_select_authorized" ON public.codegen_runs
      FOR SELECT TO authenticated
      USING (public.can_read_project(project_id));

    CREATE POLICY "codegen_runs_service_all" ON public.codegen_runs
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  IF to_regclass('public.usage_logs') IS NOT NULL THEN
    ALTER TABLE public.usage_logs ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'usage_logs' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.usage_logs', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.usage_logs FROM anon;
    REVOKE INSERT, UPDATE, DELETE ON public.usage_logs FROM authenticated;

    CREATE POLICY "usage_logs_select_authorized" ON public.usage_logs
      FOR SELECT TO authenticated
      USING (project_id IS NOT NULL AND public.can_read_project(project_id));

    CREATE POLICY "usage_logs_service_all" ON public.usage_logs
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  IF to_regclass('public.memories') IS NOT NULL THEN
    ALTER TABLE public.memories ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'memories' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.memories', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.memories FROM anon;

    CREATE POLICY "memories_select_authorized" ON public.memories
      FOR SELECT TO authenticated
      USING (public.can_read_project(project_id));

    CREATE POLICY "memories_write_authorized" ON public.memories
      FOR ALL TO authenticated
      USING (public.can_write_project(project_id))
      WITH CHECK (public.can_write_project(project_id));

    CREATE POLICY "memories_service_all" ON public.memories
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  IF to_regclass('public.spec_versions') IS NOT NULL THEN
    ALTER TABLE public.spec_versions ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'spec_versions' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.spec_versions', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.spec_versions FROM anon;

    CREATE POLICY "spec_versions_select_authorized" ON public.spec_versions
      FOR SELECT TO authenticated
      USING (public.can_read_project(project_id));

    CREATE POLICY "spec_versions_insert_writer" ON public.spec_versions
      FOR INSERT TO authenticated
      WITH CHECK (public.can_write_project(project_id));

    CREATE POLICY "spec_versions_service_all" ON public.spec_versions
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  IF to_regclass('public.codegen_versions') IS NOT NULL THEN
    ALTER TABLE public.codegen_versions ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'codegen_versions' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.codegen_versions', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.codegen_versions FROM anon;
    REVOKE INSERT, UPDATE, DELETE ON public.codegen_versions FROM authenticated;

    CREATE POLICY "codegen_versions_select_authorized" ON public.codegen_versions
      FOR SELECT TO authenticated
      USING (public.can_read_project(project_id));

    CREATE POLICY "codegen_versions_service_all" ON public.codegen_versions
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  IF to_regclass('public.codegen_feedback') IS NOT NULL THEN
    ALTER TABLE public.codegen_feedback ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'codegen_feedback' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.codegen_feedback', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.codegen_feedback FROM anon;

    CREATE POLICY "codegen_feedback_select_authorized" ON public.codegen_feedback
      FOR SELECT TO authenticated
      USING (public.can_read_project(project_id));

    CREATE POLICY "codegen_feedback_write_authorized" ON public.codegen_feedback
      FOR ALL TO authenticated
      USING (public.can_write_project(project_id))
      WITH CHECK (public.can_write_project(project_id));

    CREATE POLICY "codegen_feedback_service_all" ON public.codegen_feedback
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  -- ── 2.10 skills（普通登录用户仅可读已发布技能，阻断草稿泄露）──
  IF to_regclass('public.skills') IS NOT NULL THEN
    ALTER TABLE public.skills ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'skills' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.skills', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.skills FROM anon;
    REVOKE INSERT, UPDATE, DELETE ON public.skills FROM authenticated;

    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'skills' AND column_name = 'status'
    ) THEN
      CREATE POLICY "skills_select_published" ON public.skills
        FOR SELECT TO authenticated
        USING (status = 'published');
    END IF;

    CREATE POLICY "skills_service_all" ON public.skills
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  -- ── 2.11 sso_configs（仅 owner/admin 可读非密钥列，彻底禁止读 client_secret_encrypted）──
  IF to_regclass('public.sso_configs') IS NOT NULL THEN
    ALTER TABLE public.sso_configs ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sso_configs' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.sso_configs', pol.policyname);
    END LOOP;

    REVOKE ALL ON public.sso_configs FROM anon, authenticated;

    SELECT string_agg(format('%I', column_name), ', ')
    INTO col_list
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'sso_configs'
      AND column_name <> 'client_secret_encrypted';

    IF col_list IS NOT NULL AND length(col_list) > 0 THEN
      EXECUTE format('GRANT SELECT (%s) ON public.sso_configs TO authenticated', col_list);
    END IF;

    CREATE POLICY "sso_configs_select_admin" ON public.sso_configs
      FOR SELECT TO authenticated
      USING (public.has_workspace_role(workspace_id, ARRAY['owner', 'admin']));

    CREATE POLICY "sso_configs_service_all" ON public.sso_configs
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  -- ── 2.12 R11-2 补齐遗漏敏感表白名单收口 ────────────────────
  -- custom_templates：清除 20260620 USING (true) 泄露草稿，且禁客户端自刷 downloads
  IF to_regclass('public.custom_templates') IS NOT NULL THEN
    ALTER TABLE public.custom_templates ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'custom_templates' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.custom_templates', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.custom_templates FROM anon;
    GRANT SELECT ON public.custom_templates TO anon;

    CREATE POLICY "custom_templates_public_read_published" ON public.custom_templates
      FOR SELECT TO anon, authenticated
      USING (status = 'published');

    CREATE POLICY "custom_templates_owner_read_own" ON public.custom_templates
      FOR SELECT TO authenticated
      USING (user_id = auth.uid());

    CREATE POLICY "custom_templates_owner_insert" ON public.custom_templates
      FOR INSERT TO authenticated
      WITH CHECK (user_id = auth.uid() AND COALESCE(downloads, 0) = 0);

    CREATE POLICY "custom_templates_owner_update" ON public.custom_templates
      FOR UPDATE TO authenticated
      USING (user_id = auth.uid())
      WITH CHECK (user_id = auth.uid());

    CREATE POLICY "custom_templates_owner_delete" ON public.custom_templates
      FOR DELETE TO authenticated
      USING (user_id = auth.uid());

    CREATE POLICY "custom_templates_service_all" ON public.custom_templates
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  -- api_keys & user_github_connections：仅服务端 service_role 访问，封堵自签 * scope 与明文 OAuth token 直读
  IF to_regclass('public.api_keys') IS NOT NULL THEN
    ALTER TABLE public.api_keys ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'api_keys' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.api_keys', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.api_keys FROM anon, authenticated;

    CREATE POLICY "api_keys_service_all" ON public.api_keys
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  IF to_regclass('public.user_github_connections') IS NOT NULL THEN
    ALTER TABLE public.user_github_connections ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'user_github_connections' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.user_github_connections', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.user_github_connections FROM anon, authenticated;

    CREATE POLICY "user_github_connections_service_all" ON public.user_github_connections
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  -- 企业工作区配置与事件表：成员仅只读 SELECT，写操作统一收敛至服务端 service_role（封堵免费工作区抢注 sso_users.email DoS）
  IF to_regclass('public.sso_users') IS NOT NULL THEN
    ALTER TABLE public.sso_users ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sso_users' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.sso_users', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.sso_users FROM anon, authenticated;
    GRANT SELECT ON public.sso_users TO authenticated;

    CREATE POLICY "sso_users_select_member" ON public.sso_users
      FOR SELECT TO authenticated
      USING (public.is_workspace_member(workspace_id));

    CREATE POLICY "sso_users_service_all" ON public.sso_users
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  IF to_regclass('public.sla_incidents') IS NOT NULL THEN
    ALTER TABLE public.sla_incidents ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sla_incidents' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.sla_incidents', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.sla_incidents FROM anon, authenticated;
    GRANT SELECT ON public.sla_incidents TO authenticated;

    CREATE POLICY "sla_incidents_select_member" ON public.sla_incidents
      FOR SELECT TO authenticated
      USING (public.is_workspace_member(workspace_id));

    CREATE POLICY "sla_incidents_service_all" ON public.sla_incidents
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  IF to_regclass('public.sla_configs') IS NOT NULL THEN
    ALTER TABLE public.sla_configs ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sla_configs' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.sla_configs', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.sla_configs FROM anon, authenticated;
    GRANT SELECT ON public.sla_configs TO authenticated;

    CREATE POLICY "sla_configs_select_member" ON public.sla_configs
      FOR SELECT TO authenticated
      USING (public.is_workspace_member(workspace_id));

    CREATE POLICY "sla_configs_service_all" ON public.sla_configs
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  IF to_regclass('public.white_label_configs') IS NOT NULL THEN
    ALTER TABLE public.white_label_configs ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'white_label_configs' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.white_label_configs', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.white_label_configs FROM anon, authenticated;
    GRANT SELECT ON public.white_label_configs TO authenticated;

    CREATE POLICY "white_label_configs_select_member" ON public.white_label_configs
      FOR SELECT TO authenticated
      USING (public.is_workspace_member(workspace_id));

    CREATE POLICY "white_label_configs_service_all" ON public.white_label_configs
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  -- 合伙人与返佣表：全收回 anon/authenticated，仅 service_role 管理
  IF to_regclass('public.partners') IS NOT NULL THEN
    ALTER TABLE public.partners ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'partners' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.partners', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.partners FROM anon, authenticated;

    CREATE POLICY "partners_service_all" ON public.partners
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  IF to_regclass('public.referrals') IS NOT NULL THEN
    ALTER TABLE public.referrals ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'referrals' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.referrals', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.referrals FROM anon, authenticated;

    CREATE POLICY "referrals_service_all" ON public.referrals
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  IF to_regclass('public.partner_payouts') IS NOT NULL THEN
    ALTER TABLE public.partner_payouts ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'partner_payouts' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.partner_payouts', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.partner_payouts FROM anon, authenticated;

    CREATE POLICY "partner_payouts_service_all" ON public.partner_payouts
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  -- user_profiles：动态适配真实主键列名 user_id / id，清 20260620 列名错配遗留策略并收回 anon
  IF to_regclass('public.user_profiles') IS NOT NULL THEN
    ALTER TABLE public.user_profiles ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'user_profiles' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.user_profiles', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.user_profiles FROM anon;

    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'user_profiles' AND column_name = 'user_id'
    ) THEN
      CREATE POLICY "user_profiles_own_all" ON public.user_profiles
        FOR ALL TO authenticated
        USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
    ELSIF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'user_profiles' AND column_name = 'id'
    ) THEN
      CREATE POLICY "user_profiles_own_all" ON public.user_profiles
        FOR ALL TO authenticated
        USING (id = auth.uid()) WITH CHECK (id = auth.uid());
    END IF;

    CREATE POLICY "user_profiles_service_all" ON public.user_profiles
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  -- evals：对齐权威项目只读权限，收回 anon 与客户端写权
  IF to_regclass('public.evals') IS NOT NULL THEN
    ALTER TABLE public.evals ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'evals' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.evals', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.evals FROM anon, authenticated;
    GRANT SELECT ON public.evals TO authenticated;

    CREATE POLICY "evals_select_authorized" ON public.evals
      FOR SELECT TO authenticated
      USING (public.can_read_project(project_id));

    CREATE POLICY "evals_service_all" ON public.evals
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  -- ── 2.13 兜底收权：服务端专用表清空全部旧策略并收回 anon/authenticated ──
  IF to_regclass('public.analytics_events') IS NOT NULL THEN
    ALTER TABLE public.analytics_events ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'analytics_events' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.analytics_events', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.analytics_events FROM anon, authenticated;
    CREATE POLICY "analytics_events_service_all" ON public.analytics_events
      FOR ALL TO service_role USING (true) WITH CHECK (true);
  END IF;
  IF to_regclass('public.analytics_sessions') IS NOT NULL THEN
    ALTER TABLE public.analytics_sessions ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'analytics_sessions' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.analytics_sessions', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.analytics_sessions FROM anon, authenticated;
    CREATE POLICY "analytics_sessions_service_all" ON public.analytics_sessions
      FOR ALL TO service_role USING (true) WITH CHECK (true);
  END IF;
  IF to_regclass('public.analytics_daily_summary') IS NOT NULL THEN
    ALTER TABLE public.analytics_daily_summary ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'analytics_daily_summary' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.analytics_daily_summary', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.analytics_daily_summary FROM anon, authenticated;
    CREATE POLICY "analytics_daily_summary_service_all" ON public.analytics_daily_summary
      FOR ALL TO service_role USING (true) WITH CHECK (true);
  END IF;
  IF to_regclass('public.stripe_events') IS NOT NULL THEN
    ALTER TABLE public.stripe_events ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'stripe_events' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.stripe_events', pol.policyname);
    END LOOP;
    REVOKE ALL ON public.stripe_events FROM anon, authenticated;
    CREATE POLICY "stripe_events_service_all" ON public.stripe_events
      FOR ALL TO service_role USING (true) WITH CHECK (true);
  END IF;
END $$;

-- ════════════════════════════════════════════════════════════
-- 2.14 R11-1 & R11-2 客户端直连 PostgREST 列级与配额防护触发器
-- ════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.extract_managed_backend_json(p_spec jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT COALESCE(
    (
      SELECT jsonb_object_agg(k, v)
      FROM jsonb_each(
        CASE
          WHEN p_spec IS NOT NULL
           AND jsonb_typeof(p_spec) = 'object'
           AND jsonb_typeof(p_spec->'targets') = 'object'
           AND jsonb_typeof(p_spec->'targets'->'backend') = 'object'
          THEN p_spec->'targets'->'backend'
          ELSE '{}'::jsonb
        END
      ) AS t(k, v)
      WHERE k IN ('projectRef', 'url', 'anonKey', 'provisionStatus', 'provisionedAt')
        AND v IS NOT NULL
        AND v <> 'null'::jsonb
        AND v <> '""'::jsonb
    ),
    '{}'::jsonb
  );
$$;

CREATE OR REPLACE FUNCTION public.strip_managed_backend_json(p_spec jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_backend jsonb;
BEGIN
  IF p_spec IS NULL
     OR jsonb_typeof(p_spec) <> 'object'
     OR jsonb_typeof(p_spec->'targets') <> 'object'
     OR jsonb_typeof(p_spec->'targets'->'backend') <> 'object'
  THEN
    RETURN p_spec;
  END IF;

  v_backend := (p_spec->'targets'->'backend')
    - 'projectRef'
    - 'url'
    - 'anonKey'
    - 'provisionStatus'
    - 'provisionedAt';

  RETURN jsonb_set(p_spec, '{targets,backend}', v_backend, false);
END;
$$;

CREATE OR REPLACE FUNCTION public.guard_projects_client_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role text;
  v_limit integer := 3;
  v_existing bigint := 0;
BEGIN
  -- 注意：在 SECURITY DEFINER 触发器中 current_user 恒为函数属主 postgres，
  -- 必须通过 current_setting('role', true)（PostgREST SET LOCAL ROLE）回退 session_user 识别真实调用角色！
  v_caller_role := COALESCE(
    NULLIF(NULLIF(current_setting('role', true), ''), 'none'),
    session_user
  );
  IF v_caller_role IN ('postgres', 'supabase_admin', 'service_role') THEN
    RETURN NEW;
  END IF;

  IF length(coalesce(NEW.idea, '')) > 5000 THEN
    RAISE EXCEPTION 'idea exceeds 5000 character limit' USING ERRCODE = '22001';
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- 强制剥离客户端直连 INSERT 携带的托管后端凭据/projectRef（防 A-06 跨层绕过）
    NEW.spec_override := public.strip_managed_backend_json(NEW.spec_override);

    -- 个人项目直连建项校验真实存量上限（使用实有行数 < projects_limit，与 POST /api/projects 预扣配额零冲突）
    IF NEW.workspace_id IS NULL AND NEW.owner_id IS NOT NULL THEN
      IF to_regclass('public.user_quotas') IS NOT NULL THEN
        SELECT COALESCE(uq.projects_limit, 3)
        INTO v_limit
        FROM public.user_quotas uq
        WHERE uq.user_id = NEW.owner_id;
        IF NOT FOUND THEN
          v_limit := 3;
        END IF;
      END IF;

      IF v_limit >= 0 THEN
        SELECT COUNT(*)
        INTO v_existing
        FROM public.projects p
        WHERE p.owner_id = NEW.owner_id
          AND p.workspace_id IS NULL;

        IF v_existing >= v_limit THEN
          RAISE EXCEPTION 'project quota exceeded' USING ERRCODE = '42501';
        END IF;
      END IF;
    END IF;

    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- 禁止直连 PostgREST 篡改归属工作区或所有者（防工作区 editor 剥离团队项目窃取删库）
    IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
       OR NEW.owner_id IS DISTINCT FROM OLD.owner_id
    THEN
      RAISE EXCEPTION 'cannot reassign project ownership or workspace directly' USING ERRCODE = '42501';
    END IF;

    -- 锁死托管后端受保护键（projectRef/url/anonKey/provisionStatus/provisionedAt）禁止客户端直改或抹除
    IF public.extract_managed_backend_json(NEW.spec_override)
       IS DISTINCT FROM public.extract_managed_backend_json(OLD.spec_override)
    THEN
      RAISE EXCEPTION 'cannot modify managed backend state directly' USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.guard_custom_templates_downloads()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role text;
BEGIN
  v_caller_role := COALESCE(
    NULLIF(NULLIF(current_setting('role', true), ''), 'none'),
    session_user
  );
  IF v_caller_role IN ('postgres', 'supabase_admin', 'service_role') THEN
    RETURN NEW;
  END IF;

  IF NEW.downloads IS DISTINCT FROM OLD.downloads THEN
    RAISE EXCEPTION 'cannot modify downloads directly' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF to_regclass('public.projects') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_guard_projects_client_write ON public.projects;
    CREATE TRIGGER trg_guard_projects_client_write
      BEFORE INSERT OR UPDATE ON public.projects
      FOR EACH ROW
      EXECUTE FUNCTION public.guard_projects_client_write();
  END IF;

  IF to_regclass('public.custom_templates') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_guard_custom_templates_downloads ON public.custom_templates;
    CREATE TRIGGER trg_guard_custom_templates_downloads
      BEFORE UPDATE ON public.custom_templates
      FOR EACH ROW
      EXECUTE FUNCTION public.guard_custom_templates_downloads();
  END IF;
END $$;

-- ════════════════════════════════════════════════════════════
-- 3. SECURITY DEFINER 清理 / 管理 / 统计 / 触发器函数收口
-- ════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.clean_analytics_events()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  deleted_count INTEGER := 0;
BEGIN
  IF to_regclass('public.analytics_events') IS NULL THEN
    RETURN 0;
  END IF;
  DELETE FROM public.analytics_events
  WHERE created_at < now() - INTERVAL '90 days';
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count;
END;
$$;

CREATE OR REPLACE FUNCTION public.update_session_duration()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.event_type = 'session_end'
     AND NEW.session_id IS NOT NULL
     AND NEW.session_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  THEN
    UPDATE public.analytics_sessions
    SET end_time = NEW.created_at,
        duration_seconds = GREATEST(0, EXTRACT(EPOCH FROM (NEW.created_at - start_time))::INTEGER)
    WHERE id = NEW.session_id::uuid
      AND app_id = NEW.app_id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.clean_old_audit_logs()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  deleted_low INTEGER := 0;
  deleted_high INTEGER := 0;
BEGIN
  IF to_regclass('public.security_audit_log') IS NULL THEN
    RETURN 0;
  END IF;

  DELETE FROM public.security_audit_log
  WHERE severity = 'low'
    AND created_at < now() - INTERVAL '90 days';
  GET DIAGNOSTICS deleted_low = ROW_COUNT;

  DELETE FROM public.security_audit_log
  WHERE severity IN ('medium', 'high', 'critical')
    AND created_at < now() - INTERVAL '365 days';
  GET DIAGNOSTICS deleted_high = ROW_COUNT;

  RETURN deleted_low + deleted_high;
END;
$$;

CREATE OR REPLACE FUNCTION public.clean_synced_queue()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  deleted_count INTEGER := 0;
BEGIN
  IF to_regclass('public.sync_queue') IS NULL THEN
    RETURN 0;
  END IF;
  DELETE FROM public.sync_queue
  WHERE synced = true AND created_at < now() - INTERVAL '7 days';
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count;
END;
$$;

CREATE OR REPLACE FUNCTION public.clean_publish_history()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  deleted_count INTEGER := 0;
BEGIN
  IF to_regclass('public.publish_history') IS NULL THEN
    RETURN 0;
  END IF;
  DELETE FROM public.publish_history
  WHERE published_at IS NOT NULL
    AND published_at < now() - INTERVAL '90 days';
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_experiment_variant_counts(p_experiment_id uuid)
RETURNS TABLE (variant text, cnt bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY
  SELECT ea.variant, COUNT(DISTINCT ea.user_id)::BIGINT AS cnt
  FROM public.experiment_assignments ea
  WHERE ea.experiment_id = p_experiment_id
  GROUP BY ea.variant
  ORDER BY ea.variant;
END;
$$;

CREATE OR REPLACE FUNCTION public.increment_component_downloads(comp_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.marketplace_components
  SET downloads = downloads + 1
  WHERE id = comp_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.refresh_component_rating(comp_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.marketplace_components mc
  SET rating = COALESCE(
    (SELECT ROUND(AVG(r.rating)::numeric, 1) FROM public.marketplace_reviews r WHERE r.component_id = comp_id),
    0
  )
  WHERE mc.id = comp_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_refresh_rating()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM public.refresh_component_rating(
    COALESCE(NEW.component_id, OLD.component_id)
  );
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.update_workspace_member_count()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE public.workspaces
    SET member_count = (
      SELECT COUNT(*) FROM public.workspace_members WHERE workspace_id = NEW.workspace_id
    )
    WHERE id = NEW.workspace_id;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE public.workspaces
    SET member_count = (
      SELECT COUNT(*) FROM public.workspace_members WHERE workspace_id = OLD.workspace_id
    )
    WHERE id = OLD.workspace_id;
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.clean_expired_invites()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  cleaned INTEGER := 0;
BEGIN
  IF to_regclass('public.workspace_invites') IS NULL THEN
    RETURN 0;
  END IF;
  UPDATE public.workspace_invites
  SET status = 'expired'
  WHERE status = 'pending' AND expires_at < now();
  GET DIAGNOSTICS cleaned = ROW_COUNT;
  RETURN cleaned;
END;
$$;

CREATE OR REPLACE FUNCTION public.clean_old_versions(keep_count INT DEFAULT 50)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  deleted_total INT := 0;
  deleted_step INT := 0;
  v_keep INT := GREATEST(COALESCE(keep_count, 50), 1);
  rec RECORD;
BEGIN
  IF to_regclass('public.spec_versions') IS NULL THEN
    RETURN 0;
  END IF;

  FOR rec IN
    SELECT DISTINCT project_id FROM public.spec_versions
  LOOP
    DELETE FROM public.spec_versions sv
    WHERE sv.project_id = rec.project_id
      AND sv.id NOT IN (
        SELECT sv2.id
        FROM public.spec_versions sv2
        WHERE sv2.project_id = rec.project_id
        ORDER BY sv2.version_number DESC
        LIMIT v_keep
      );
    GET DIAGNOSTICS deleted_step = ROW_COUNT;
    deleted_total := deleted_total + deleted_step;
  END LOOP;

  RETURN deleted_total;
END;
$$;

REVOKE ALL ON FUNCTION public.clean_analytics_events() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.clean_old_audit_logs() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.clean_synced_queue() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.clean_publish_history() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_experiment_variant_counts(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.increment_component_downloads(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.refresh_component_rating(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.clean_expired_invites() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.clean_old_versions(INT) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.clean_analytics_events() TO service_role;
GRANT EXECUTE ON FUNCTION public.clean_old_audit_logs() TO service_role;
GRANT EXECUTE ON FUNCTION public.clean_synced_queue() TO service_role;
GRANT EXECUTE ON FUNCTION public.clean_publish_history() TO service_role;
GRANT EXECUTE ON FUNCTION public.get_experiment_variant_counts(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.increment_component_downloads(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.refresh_component_rating(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.clean_expired_invites() TO service_role;
GRANT EXECUTE ON FUNCTION public.clean_old_versions(INT) TO service_role;

-- ════════════════════════════════════════════════════════════
-- 4. 月度用量 BIGINT 升级 + SQL SUM 聚合 RPC（A-07, H-13）
-- ════════════════════════════════════════════════════════════

DO $$
BEGIN
  IF to_regclass('public.usage_records') IS NOT NULL THEN
    ALTER TABLE public.usage_records ALTER COLUMN amount TYPE BIGINT;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.get_workspace_monthly_usage(
  p_workspace_id uuid,
  p_start timestamptz,
  p_end timestamptz
)
RETURNS TABLE (
  codegen_count bigint,
  storage_bytes bigint,
  latest_member_count bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY
  SELECT
    COALESCE(SUM(ur.amount) FILTER (WHERE ur.metric = 'codegen'), 0)::bigint AS codegen_count,
    COALESCE(SUM(ur.amount) FILTER (WHERE ur.metric = 'storage'), 0)::bigint AS storage_bytes,
    COALESCE(
      (
        SELECT m.amount::bigint
        FROM public.usage_records m
        WHERE m.workspace_id = p_workspace_id
          AND m.metric = 'members'
          AND m.recorded_at >= p_start
          AND m.recorded_at < p_end
        ORDER BY m.recorded_at DESC, m.id DESC
        LIMIT 1
      ),
      1::bigint
    ) AS latest_member_count
  FROM public.usage_records ur
  WHERE ur.workspace_id = p_workspace_id
    AND ur.recorded_at >= p_start
    AND ur.recorded_at < p_end;
END;
$$;

REVOKE ALL ON FUNCTION public.get_workspace_monthly_usage(uuid, timestamptz, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_workspace_monthly_usage(uuid, timestamptz, timestamptz) TO service_role;

-- ════════════════════════════════════════════════════════════
-- 5. 按 run_id 唯一键防重入的原子计费台账与 RPC（H-12）
-- ════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.codegen_billing_ledger (
  run_id text PRIMARY KEY,
  workspace_id uuid,
  owner_id uuid,
  amount integer NOT NULL DEFAULT 1 CHECK (amount > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.codegen_billing_ledger ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.codegen_billing_ledger FROM anon, authenticated;
GRANT ALL ON public.codegen_billing_ledger TO service_role;

DROP FUNCTION IF EXISTS public.record_codegen_run_billing(text, uuid, uuid, integer);

CREATE OR REPLACE FUNCTION public.record_codegen_run_billing(
  p_run_id text,
  p_workspace_id uuid DEFAULT NULL,
  p_owner_id uuid DEFAULT NULL,
  p_amount integer DEFAULT 1
)
RETURNS TABLE (billed boolean, already_recorded boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_inserted text;
  v_amount integer := COALESCE(p_amount, 0);
BEGIN
  IF p_run_id IS NULL OR btrim(p_run_id) = '' THEN
    RAISE EXCEPTION 'p_run_id 不能为空';
  END IF;

  -- R11-4：非正数量或计费归属全空直接无害返回 (false, false)
  IF v_amount <= 0 OR (p_workspace_id IS NULL AND p_owner_id IS NULL) THEN
    RETURN QUERY SELECT false, false;
    RETURN;
  END IF;

  -- 写账本与子表前先校验工作区/用户仍存在，避免并发删工作区或销户触发 23503 外键异常导致重试死循环
  IF p_workspace_id IS NOT NULL THEN
    IF to_regclass('public.workspaces') IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.workspaces WHERE id = p_workspace_id
    ) THEN
      RETURN QUERY SELECT false, false;
      RETURN;
    END IF;
  ELSIF p_owner_id IS NOT NULL THEN
    IF to_regclass('auth.users') IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM auth.users WHERE id = p_owner_id
    ) THEN
      RETURN QUERY SELECT false, false;
      RETURN;
    END IF;
  END IF;

  INSERT INTO public.codegen_billing_ledger (run_id, workspace_id, owner_id, amount)
  VALUES (btrim(p_run_id), p_workspace_id, p_owner_id, v_amount)
  ON CONFLICT (run_id) DO NOTHING
  RETURNING run_id INTO v_inserted;

  IF v_inserted IS NULL THEN
    RETURN QUERY SELECT false, true;
    RETURN;
  END IF;

  IF p_workspace_id IS NOT NULL THEN
    INSERT INTO public.usage_records (workspace_id, metric, amount)
    VALUES (p_workspace_id, 'codegen', v_amount);
  ELSIF p_owner_id IS NOT NULL THEN
    INSERT INTO public.user_quotas (
      user_id, tier, projects_limit, projects_used, codegen_limit, codegen_used, storage_limit_mb, reset_date
    )
    VALUES (p_owner_id, 'free', 3, 0, 10, 0, 100, current_date + interval '30 days')
    ON CONFLICT (user_id) DO NOTHING;

    UPDATE public.user_quotas
    SET codegen_used = codegen_used + v_amount,
        updated_at = now()
    WHERE user_id = p_owner_id;
  END IF;

  RETURN QUERY SELECT true, false;
END;
$$;

REVOKE ALL ON FUNCTION public.record_codegen_run_billing(text, uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_codegen_run_billing(text, uuid, uuid, integer) TO service_role;

-- ════════════════════════════════════════════════════════════
-- 6. user_quotas 封顶修复 + 无行不丢账 + reset_monthly_quotas 仅清月度代码生成（H-13）
-- ════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.try_increment_projects_used(uid uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  INSERT INTO public.user_quotas (
    user_id, tier, projects_limit, projects_used, codegen_limit, codegen_used, storage_limit_mb, reset_date
  )
  VALUES (uid, 'free', 3, 0, 10, 0, 100, current_date + interval '30 days')
  ON CONFLICT (user_id) DO NOTHING;

  UPDATE public.user_quotas
  SET projects_used = projects_used + 1, updated_at = now()
  WHERE user_id = uid
    AND (projects_limit < 0 OR projects_used < projects_limit);

  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.try_increment_codegen_used(uid uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  INSERT INTO public.user_quotas (
    user_id, tier, projects_limit, projects_used, codegen_limit, codegen_used, storage_limit_mb, reset_date
  )
  VALUES (uid, 'free', 3, 0, 10, 0, 100, current_date + interval '30 days')
  ON CONFLICT (user_id) DO NOTHING;

  -- R11-4：若已到期未及定时重置（消除 00:00~08:05 UTC 时区空窗），在同条原子 UPDATE 内先行惰性归零再自增 1
  UPDATE public.user_quotas
  SET
    codegen_used = CASE
      WHEN reset_date <= current_date THEN 1
      ELSE codegen_used + 1
    END,
    reset_date = CASE
      WHEN reset_date <= current_date THEN current_date + interval '30 days'
      ELSE reset_date
    END,
    updated_at = now()
  WHERE user_id = uid
    AND (
      codegen_limit < 0
      OR (CASE WHEN reset_date <= current_date THEN 0 ELSE codegen_used END) < codegen_limit
    );

  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.increment_projects_used(uid uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  INSERT INTO public.user_quotas (
    user_id, tier, projects_limit, projects_used, codegen_limit, codegen_used, storage_limit_mb, reset_date
  )
  VALUES (uid, 'free', 3, 0, 10, 0, 100, current_date + interval '30 days')
  ON CONFLICT (user_id) DO NOTHING;

  UPDATE public.user_quotas
  SET projects_used = projects_used + 1, updated_at = now()
  WHERE user_id = uid;
END;
$$;

CREATE OR REPLACE FUNCTION public.increment_codegen_used(uid uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  INSERT INTO public.user_quotas (
    user_id, tier, projects_limit, projects_used, codegen_limit, codegen_used, storage_limit_mb, reset_date
  )
  VALUES (uid, 'free', 3, 0, 10, 0, 100, current_date + interval '30 days')
  ON CONFLICT (user_id) DO NOTHING;

  UPDATE public.user_quotas
  SET codegen_used = codegen_used + 1, updated_at = now()
  WHERE user_id = uid;
END;
$$;

CREATE OR REPLACE FUNCTION public.refund_projects_used(uid uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.user_quotas
  SET projects_used = GREATEST(0, projects_used - 1), updated_at = now()
  WHERE user_id = uid;
END;
$$;

CREATE OR REPLACE FUNCTION public.refund_codegen_used(uid uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.user_quotas
  SET codegen_used = GREATEST(0, codegen_used - 1), updated_at = now()
  WHERE user_id = uid;
END;
$$;

CREATE OR REPLACE FUNCTION public.reset_monthly_quotas()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- 仅重置按月计数的 codegen_used，绝不误清累计创建的 projects_used
  UPDATE public.user_quotas
  SET codegen_used = 0,
      reset_date = current_date + interval '30 days',
      updated_at = now()
  WHERE reset_date <= current_date;
END;
$$;

REVOKE ALL ON FUNCTION public.try_increment_projects_used(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.try_increment_codegen_used(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.increment_projects_used(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.increment_codegen_used(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.refund_projects_used(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.refund_codegen_used(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reset_monthly_quotas() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.try_increment_projects_used(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.try_increment_codegen_used(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.increment_projects_used(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.increment_codegen_used(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.refund_projects_used(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.refund_codegen_used(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.reset_monthly_quotas() TO service_role;

-- ════════════════════════════════════════════════════════════
-- 7. 部署锁 Fencing Token（M-12）
-- ════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.project_provision_locks (
  project_id uuid PRIMARY KEY,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  lock_token text
);

ALTER TABLE public.project_provision_locks ADD COLUMN IF NOT EXISTS lock_token text;
ALTER TABLE public.project_provision_locks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.project_provision_locks FROM anon, authenticated;
GRANT ALL ON public.project_provision_locks TO service_role;

-- ════════════════════════════════════════════════════════════
-- 8. 原子加权限流计数 RPC（H-06, M-03）
-- ════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.api_rate_limit_counters (
  bucket_key text NOT NULL,
  action text NOT NULL,
  window_start timestamptz NOT NULL,
  hits bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket_key, action, window_start)
);

ALTER TABLE public.api_rate_limit_counters ALTER COLUMN hits TYPE bigint;
ALTER TABLE public.api_rate_limit_counters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.api_rate_limit_counters FROM anon, authenticated;
GRANT ALL ON public.api_rate_limit_counters TO service_role;

CREATE INDEX IF NOT EXISTS idx_rate_limit_counters_window
  ON public.api_rate_limit_counters (window_start);

DROP FUNCTION IF EXISTS public.rate_limit_hit(text, text, integer, integer);

CREATE OR REPLACE FUNCTION public.rate_limit_hit(
  p_bucket text,
  p_action text,
  p_window_seconds integer,
  p_limit integer,
  p_cost integer DEFAULT 1
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_window_sec integer := GREATEST(COALESCE(p_window_seconds, 1), 1);
  v_cost bigint := GREATEST(COALESCE(p_cost, 1), 1);
  current_window timestamptz;
  total bigint;
BEGIN
  current_window := to_timestamp(floor(extract(epoch FROM now()) / v_window_sec) * v_window_sec);
  INSERT INTO public.api_rate_limit_counters (bucket_key, action, window_start, hits)
  VALUES (p_bucket, p_action, current_window, v_cost)
  ON CONFLICT (bucket_key, action, window_start)
  DO UPDATE SET hits = public.api_rate_limit_counters.hits + v_cost
  RETURNING hits INTO total;

  RETURN total <= p_limit;
END;
$$;

CREATE OR REPLACE FUNCTION public.rate_limit_hit_window(
  p_bucket text,
  p_action text,
  p_window_seconds integer,
  p_limit integer,
  p_cost integer DEFAULT 1
)
RETURNS TABLE (allowed boolean, retry_after_sec integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  now_ts timestamptz := now();
  v_window_sec integer := GREATEST(COALESCE(p_window_seconds, 1), 1);
  v_cost bigint := GREATEST(COALESCE(p_cost, 1), 1);
  current_window timestamptz;
  v_hits bigint;
BEGIN
  current_window := to_timestamp(floor(extract(epoch FROM now_ts) / v_window_sec) * v_window_sec);
  INSERT INTO public.api_rate_limit_counters (bucket_key, action, window_start, hits)
  VALUES (p_bucket, p_action, current_window, v_cost)
  ON CONFLICT (bucket_key, action, window_start)
  DO UPDATE SET hits = public.api_rate_limit_counters.hits + v_cost
  RETURNING hits INTO v_hits;

  IF v_hits <= p_limit THEN
    RETURN QUERY SELECT true, 0;
  ELSE
    RETURN QUERY SELECT
      false,
      GREATEST(1, CEIL(EXTRACT(EPOCH FROM ((current_window + make_interval(secs => v_window_sec)) - now_ts)))::integer);
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.rate_limit_hit(text, text, integer, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rate_limit_hit(text, text, integer, integer, integer) TO service_role;

REVOKE ALL ON FUNCTION public.rate_limit_hit_window(text, text, integer, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rate_limit_hit_window(text, text, integer, integer, integer) TO service_role;

NOTIFY pgrst, 'reload schema';
