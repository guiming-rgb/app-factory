-- 2026-11-10 审计 MEDIUM 修复（安全）。
-- 表可能分散在 sql/migrations 和 supabase/migrations，用 to_regclass 防止缺表时报错。

-- D6-6 埋点表：原策略 FOR ALL USING (true) WITH CHECK (true) 没有限定角色，
-- 持公开的 anon key 就能读、写、删全部埋点。服务端用 service_role 访问（绕过 RLS），
-- 删掉策略并收回 anon/authenticated 的表权限即可。
DO $$
BEGIN
  IF to_regclass('public.analytics_events') IS NOT NULL THEN
    DROP POLICY IF EXISTS "service_role_all_events" ON analytics_events;
    REVOKE ALL ON analytics_events FROM anon, authenticated;
  END IF;
  IF to_regclass('public.analytics_sessions') IS NOT NULL THEN
    DROP POLICY IF EXISTS "service_role_all_sessions" ON analytics_sessions;
    REVOKE ALL ON analytics_sessions FROM anon, authenticated;
  END IF;
END $$;

-- D6-9 限流计数：原做法先 count 再不等待地 insert，并发突发能整体越过上限；
-- 而且 api_rate_limit_events.action 只允许 generate/codegen，全局 API（action=api）和
-- 埋点（action=analytics）的计数一条都写不进去，这两个限流从来没生效过。
-- 改成按固定窗口原子自增：一条 INSERT ... ON CONFLICT DO UPDATE ... RETURNING。
CREATE TABLE IF NOT EXISTS api_rate_limit_counters (
  bucket_key text NOT NULL,
  action text NOT NULL,
  window_start timestamptz NOT NULL,
  hits integer NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket_key, action, window_start)
);

ALTER TABLE api_rate_limit_counters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON api_rate_limit_counters FROM anon, authenticated;

CREATE INDEX IF NOT EXISTS idx_rate_limit_counters_window
  ON api_rate_limit_counters (window_start);

-- 记一次访问，返回这一窗口内是否还在上限以内
CREATE OR REPLACE FUNCTION rate_limit_hit(
  p_bucket text,
  p_action text,
  p_window_seconds integer,
  p_limit integer
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  current_window timestamptz;
  total integer;
BEGIN
  current_window := to_timestamp(floor(extract(epoch FROM now()) / p_window_seconds) * p_window_seconds);
  INSERT INTO api_rate_limit_counters (bucket_key, action, window_start, hits)
  VALUES (p_bucket, p_action, current_window, 1)
  ON CONFLICT (bucket_key, action, window_start)
  DO UPDATE SET hits = api_rate_limit_counters.hits + 1
  RETURNING hits INTO total;
  RETURN total <= p_limit;
END;
$$;

REVOKE ALL ON FUNCTION rate_limit_hit(text, text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION rate_limit_hit(text, text, integer, integer) TO service_role;

COMMENT ON TABLE api_rate_limit_counters IS '2026-11-10 固定窗口限流计数（全局 API、埋点）；仅服务端经 rate_limit_hit() 访问';

NOTIFY pgrst, 'reload schema';
