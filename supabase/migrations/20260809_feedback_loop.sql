alter table if exists codegen_feedback
  add column if not exists status text not null default 'open'
    check (status in ('open', 'triaged', 'resolved')),
  add column if not exists priority text not null default 'normal'
    check (priority in ('low', 'normal', 'high')),
  add column if not exists resolution text,
  add column if not exists resolved_at timestamptz,
  add column if not exists updated_at timestamptz not null default now();

create index if not exists idx_feedback_run on codegen_feedback(run_id);
create index if not exists idx_feedback_status_priority
  on codegen_feedback(status, priority, created_at desc);

alter table codegen_feedback
  drop constraint if exists codegen_feedback_run_id_fkey;
alter table codegen_feedback
  add constraint codegen_feedback_run_id_fkey
  foreign key (run_id) references codegen_runs(id) on delete set null;

drop policy if exists "公开可提交反馈" on codegen_feedback;
drop policy if exists "公开可查看反馈" on codegen_feedback;
drop policy if exists "项目所有者可提交反馈" on codegen_feedback;
drop policy if exists "项目所有者可查看反馈" on codegen_feedback;

create policy "项目所有者可提交反馈"
  on codegen_feedback for insert
  with check (
    exists (
      select 1 from projects
      where projects.id = codegen_feedback.project_id
        and projects.owner_id = auth.uid()
    )
  );

create policy "项目所有者可查看反馈"
  on codegen_feedback for select
  using (
    exists (
      select 1 from projects
      where projects.id = codegen_feedback.project_id
        and projects.owner_id = auth.uid()
    )
  );
