-- 2026-11-10 审计 MEDIUM 修复（计费）。
-- D1-9 配额 RPC：原写法先 select 再 update，select 没有加锁，并发请求都读到同一个旧值、全部通过，
-- 免费版 3 个项目的上限可以被并发突破。改成单条条件 UPDATE：并发的第二个请求会等第一个提交，
-- 再用新值重新判断条件。首次使用先 INSERT ... ON CONFLICT DO NOTHING 建行（并发时只有一个插入成功）。
-- 付费档不受上限约束的规则不变（tier <> 'free'）。

create or replace function try_increment_projects_used(uid uuid)
returns boolean language plpgsql as $$
begin
  insert into user_quotas (user_id, tier, projects_limit, projects_used, codegen_limit, codegen_used, storage_limit_mb, reset_date)
  values (uid, 'free', 3, 0, 10, 0, 100, current_date + interval '30 days')
  on conflict (user_id) do nothing;
  update user_quotas set projects_used = projects_used + 1, updated_at = now()
  where user_id = uid and (projects_used < projects_limit or tier <> 'free');
  return found;
end; $$;

create or replace function try_increment_codegen_used(uid uuid)
returns boolean language plpgsql as $$
begin
  insert into user_quotas (user_id, tier, projects_limit, projects_used, codegen_limit, codegen_used, storage_limit_mb, reset_date)
  values (uid, 'free', 3, 0, 10, 0, 100, current_date + interval '30 days')
  on conflict (user_id) do nothing;
  update user_quotas set codegen_used = codegen_used + 1, updated_at = now()
  where user_id = uid and (codegen_used < codegen_limit or tier <> 'free');
  return found;
end; $$;

notify pgrst, 'reload schema';
