import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "fs";
import path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = process.cwd();
const readSql = (dir: "supabase/migrations" | "sql/migrations", file: string) =>
  readFileSync(path.join(ROOT, dir, file), "utf8");

const U_OWNER = "10000000-0000-4000-8000-000000000001";
const U_EDITOR = "10000000-0000-4000-8000-000000000002";
const U_VIEWER = "10000000-0000-4000-8000-000000000003";
const U_EX_CREATOR = "10000000-0000-4000-8000-000000000004";
const U_STRANGER = "10000000-0000-4000-8000-000000000005";

const WS_MAIN = "20000000-0000-4000-8000-000000000001";
const WS_CASCADE = "20000000-0000-4000-8000-000000000002";

const PROJ_WS = "30000000-0000-4000-8000-000000000001";
const PROJ_PERSONAL = "30000000-0000-4000-8000-000000000002";
const PROJ_CASCADE = "30000000-0000-4000-8000-000000000003";

/**
 * 逼真模拟 Supabase Postgres 运行时环境（anon / authenticated / service_role BYPASSRLS + auth.uid()/role()/jwt()）
 */
const SUPABASE_PGLITE_STUB = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;

grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;

create publication supabase_realtime;

create schema auth;
grant usage on schema auth to anon, authenticated, service_role;

create table auth.users (
  id uuid primary key,
  email text
);

create or replace function auth.uid() returns uuid
language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;

create or replace function auth.role() returns text
language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), current_user::text);
$$;

create or replace function auth.jwt() returns jsonb
language sql stable as $$
  select jsonb_build_object(
    'sub', coalesce(current_setting('request.jwt.claim.sub', true), ''),
    'role', coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), current_user::text)
  );
$$;

grant execute on function auth.uid() to anon, authenticated, service_role;
grant execute on function auth.role() to anon, authenticated, service_role;
grant execute on function auth.jwt() to anon, authenticated, service_role;

create or replace function public.gen_random_bytes(n integer) returns bytea
language sql as $$
  select substring(decode(md5(gen_random_uuid()::text) || md5(gen_random_uuid()::text), 'hex') from 1 for greatest(n, 1));
$$;

-- 底座核心表（与生产 Supabase 表结构对齐）
create table public.projects (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  idea text,
  status text default 'pending',
  owner_id uuid references auth.users(id),
  final_report text,
  spec_override jsonb,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

create table public.agent_runs (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects(id) on delete cascade,
  agent_name text,
  status text default 'pending',
  created_at timestamptz default now()
);

create table public.codegen_runs (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects(id) on delete cascade,
  target text default 'flutter',
  status text default 'queued',
  created_at timestamptz default now()
);

create table public.memories (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects(id) on delete cascade,
  content text not null,
  created_at timestamptz default now()
);

create table public.usage_logs (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects(id) on delete set null,
  tokens integer default 0,
  created_at timestamptz default now()
);

create table public.codegen_feedback (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects(id) on delete cascade,
  rating integer default 5,
  comment text,
  created_at timestamptz default now()
);

create table public.skills (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  name text not null,
  status text not null default 'draft',
  content text,
  created_at timestamptz default now()
);

insert into auth.users (id, email) values
  ('${U_OWNER}', 'owner@example.com'),
  ('${U_EDITOR}', 'editor@example.com'),
  ('${U_VIEWER}', 'viewer@example.com'),
  ('${U_EX_CREATOR}', 'ex-creator@example.com'),
  ('${U_STRANGER}', 'stranger@example.com');
`;

function stripNotify(sql: string): string {
  return sql.replace(/^\s*NOTIFY\s+pgrst\s*,.*$/gim, "");
}

async function asRole<T>(
  db: PGlite,
  role: "anon" | "authenticated" | "service_role",
  userId: string | null,
  fn: () => Promise<T>,
): Promise<T> {
  await db.exec(
    `SELECT set_config('request.jwt.claim.sub', '${userId ?? ""}', false);
     SELECT set_config('request.jwt.claim.role', '${role}', false);
     SET ROLE ${role};`,
  );
  try {
    return await fn();
  } finally {
    await db.exec(
      `RESET ROLE;
       SELECT set_config('request.jwt.claim.sub', '', false);
       SELECT set_config('request.jwt.claim.role', '', false);`,
    );
  }
}

async function expectDenied(run: () => Promise<unknown>): Promise<void> {
  let err: unknown = null;
  try {
    await run();
  } catch (e) {
    err = e;
  }
  expect(err, "预期数据库拒绝该越权操作（permission denied 或 RLS 42501）").not.toBeNull();
  expect(String(err)).toMatch(/permission denied|row-level security policy/i);
}

describe("批次 S2 数据库加固迁移 · 真实 PGlite 四身份 + 双遍幂等实测", () => {
  let db: PGlite;

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(SUPABASE_PGLITE_STUB);

    // 按真实历史顺序加载遗留迁移（含原高危宽泛 RLS 与自连接恒真策略）
    // 注：sql/migrations/20260601_workspaces.sql 原文件 L9 在建表前引用 workspace_members，
    // 先加载 supabase/migrations/20260625_q5_workspace.sql 建好团队表，再补齐 projects.workspace_id 无级联外键与旧版恒真策略以还原真实线上状态
    const legacyMigrations: Array<["supabase/migrations" | "sql/migrations", string]> = [
      ["supabase/migrations", "20260625_q5_workspace.sql"],
      ["sql/migrations", "20260601_share_links.sql"],
      ["sql/migrations", "20260601_project_collaboration.sql"],
      ["sql/migrations", "20260601_quotas_billing.sql"],
      ["sql/migrations", "20260601_rpc_functions.sql"],
      ["sql/migrations", "20260702_atomic_quota_rpc.sql"],
      ["supabase/migrations", "20260625_q2_m3_push_offline.sql"],
      ["supabase/migrations", "20260625_q4_analytics.sql"],
      ["supabase/migrations", "20260625_q4_marketplace.sql"],
      ["supabase/migrations", "20260625_q4_publishing_abtest.sql"],
      ["supabase/migrations", "20260625_q5_versioning.sql"],
      ["supabase/migrations", "20260625_q6_billing.sql"],
      ["supabase/migrations", "20260625_q6_enterprise.sql"],
      ["supabase/migrations", "20261106_audit_rls_hardening.sql"],
      ["supabase/migrations", "20261110_audit_security.sql"],
      ["supabase/migrations", "20261110_audit_billing.sql"],
      ["supabase/migrations", "20261110_audit_provision.sql"],
    ];

    for (const [dir, file] of legacyMigrations) {
      let sql = stripNotify(readSql(dir, file));
      if (file === "20260625_q4_marketplace.sql") {
        // PG17 将 array_to_string 标为 STABLE，仅测试夹具加载旧表时把 GENERATED 列改为普通列，保留其全部原 RLS 策略与函数
        sql = sql.replace(
          /ALTER TABLE marketplace_components ADD COLUMN IF NOT EXISTS fts TSVECTOR[\s\S]*?STORED;/,
          "ALTER TABLE marketplace_components ADD COLUMN IF NOT EXISTS fts TSVECTOR;",
        );
      }
      await db.exec(sql);
      if (file === "20260625_q5_workspace.sql") {
        // 复现 20260601_workspaces.sql L24 恒真自连接策略 + L28 无 ON DELETE CASCADE 的 workspace_id 外键
        await db.exec(`
          CREATE POLICY "admin 可管理" ON public.workspace_members FOR ALL USING (
            auth.uid() IN (SELECT user_id FROM public.workspace_members WHERE workspace_id = workspace_id AND role = 'admin')
          );
          ALTER TABLE public.projects ADD COLUMN IF NOT EXISTS workspace_id uuid REFERENCES public.workspaces(id);
        `);
      }
    }

    // 加载 security_audit_log 表与原高危 FOR ALL USING (true) 策略（跳过旧文件第 95 行 PG 语法错函数体，验证 S2 重建修复）
    await db.exec(`
      CREATE TABLE IF NOT EXISTS public.security_audit_log (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        app_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'low',
        user_id TEXT,
        ip_address TEXT,
        details JSONB DEFAULT '{}',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      ALTER TABLE public.security_audit_log ENABLE ROW LEVEL SECURITY;
      CREATE POLICY "service_role_full_access" ON public.security_audit_log FOR ALL USING (true) WITH CHECK (true);
    `);

    // 连续执行两遍 S2 迁移，验证 100% 幂等且零报错
    const s2Sql = stripNotify(readSql("supabase/migrations", "20261128_audit_hardening_s2.sql"));
    await db.exec(s2Sql);
    await db.exec(s2Sql);

    // 植入多租户夹具数据（使用 service_role）
    await asRole(db, "service_role", null, async () => {
      await db.exec(`
        INSERT INTO public.workspaces (id, name, owner_id) VALUES
          ('${WS_MAIN}', 'Core Team', '${U_OWNER}'),
          ('${WS_CASCADE}', 'Cascade Team', '${U_OWNER}');

        INSERT INTO public.workspace_members (workspace_id, user_id, role) VALUES
          ('${WS_MAIN}', '${U_OWNER}', 'owner'),
          ('${WS_MAIN}', '${U_EDITOR}', 'editor'),
          ('${WS_MAIN}', '${U_VIEWER}', 'viewer'),
          ('${WS_CASCADE}', '${U_OWNER}', 'owner');

        -- PROJ_WS 原创建者是 U_EX_CREATOR，但已被移出 WS_MAIN
        INSERT INTO public.projects (id, title, owner_id, workspace_id) VALUES
          ('${PROJ_WS}', 'Team Secret Project', '${U_EX_CREATOR}', '${WS_MAIN}'),
          ('${PROJ_PERSONAL}', 'Owner Personal Project', '${U_OWNER}', NULL),
          ('${PROJ_CASCADE}', 'Will Cascade Project', '${U_OWNER}', '${WS_CASCADE}');

        INSERT INTO public.agent_runs (project_id, agent_name) VALUES ('${PROJ_WS}', 'pm');
        INSERT INTO public.codegen_runs (project_id, target) VALUES ('${PROJ_WS}', 'flutter');
        INSERT INTO public.memories (project_id, content) VALUES ('${PROJ_WS}', 'secret memory');
        INSERT INTO public.usage_logs (project_id, tokens) VALUES ('${PROJ_WS}', 1200);
        INSERT INTO public.spec_versions (project_id, spec) VALUES ('${PROJ_WS}', '{"v":1}');
        INSERT INTO public.codegen_versions (project_id, run_id, platform, spec_snapshot) VALUES ('${PROJ_WS}', 'run-cv-1', 'flutter', '{}');
        INSERT INTO public.codegen_feedback (project_id, rating, comment) VALUES ('${PROJ_WS}', 5, 'great');

        INSERT INTO public.share_links (project_id, token) VALUES ('${PROJ_WS}', 'tok-super-secret-share');
        INSERT INTO public.project_members (project_id, user_id, role) VALUES ('${PROJ_WS}', '${U_OWNER}', 'editor');

        INSERT INTO public.skills (slug, name, status, content) VALUES
          ('pub-skill', 'Published Skill', 'published', 'ok'),
          ('draft-skill', 'Internal Draft', 'draft', 'secret draft');

        INSERT INTO public.sso_configs (workspace_id, provider, enabled, metadata_url, domain, client_id, client_secret_encrypted) VALUES
          ('${WS_MAIN}', 'oidc', true, 'https://idp.example.com/.well-known/openid-configuration', 'corp.example.com', 'cid-1', 'enc:top-secret-key');

        INSERT INTO public.user_tokens (user_id, token, platform) VALUES
          ('${U_OWNER}', 'tok-owner', 'ios');
        INSERT INTO public.push_topics (user_id, topic, platform) VALUES ('${U_OWNER}', 'alerts', 'ios');
        INSERT INTO public.sync_queue (user_id, table_name, operation, payload, synced, created_at) VALUES
          ('${U_OWNER}', 'notes', 'INSERT', '{}', true, now() - interval '10 days');

        INSERT INTO public.experiments (id, name, variants, status) VALUES
          ('40000000-0000-4000-8000-000000000001', 'exp-running', ARRAY['A','B'], 'running'),
          ('40000000-0000-4000-8000-000000000002', 'exp-draft', ARRAY['A','B'], 'draft');
        INSERT INTO public.experiment_assignments (experiment_id, user_id, variant) VALUES
          ('40000000-0000-4000-8000-000000000001', '${U_OWNER}', 'A');
        INSERT INTO public.experiment_events (experiment_id, user_id, variant, event_name) VALUES
          ('40000000-0000-4000-8000-000000000001', '${U_OWNER}', 'A', 'click');
        INSERT INTO public.publish_history (app_name, platform, version, status, store_response, published_at) VALUES
          ('app1', 'ios', '1.0.0', 'published', '{"internal":"secret"}', now() - interval '120 days');
        INSERT INTO public.security_audit_log (app_id, event_type, severity, details, created_at) VALUES
          ('${PROJ_WS}', 'login_fail', 'low', '{"ip":"1.2.3.4"}', now() - interval '120 days');
      `);
    });
  });

  afterAll(async () => {
    await db.close();
  });

  it("supabase/migrations 与 sql/migrations 两份 S2 迁移文件字节完全一致", () => {
    const a = readSql("supabase/migrations", "20261128_audit_hardening_s2.sql");
    const b = readSql("sql/migrations", "20261128_audit_hardening_s2.sql");
    expect(a).toBe(b);
  });

  it("A-05 / 方案 A：projects、workspace_members 与子表无自递归，彻底封堵离职原创建者与陌生人，精准区分 viewer/editor/owner", async () => {
    // 1. anon 全拒
    await expectDenied(() => asRole(db, "anon", null, () => db.query("SELECT * FROM public.projects")));
    await expectDenied(() => asRole(db, "anon", null, () => db.query("SELECT * FROM public.workspace_members")));
    await expectDenied(() => asRole(db, "anon", null, () => db.query("SELECT * FROM public.share_links")));
    await expectDenied(() => asRole(db, "anon", null, () => db.query("SELECT * FROM public.project_members")));

    // 2. 已被移出工作区的原创建者 U_EX_CREATOR 虽仍是 projects.owner_id，但对团队项目及子表 0 可见
    const exProj = await asRole(db, "authenticated", U_EX_CREATOR, () =>
      db.query(`SELECT id FROM public.projects WHERE id = '${PROJ_WS}'`),
    );
    expect(exProj.rows).toHaveLength(0);
    const exMem = await asRole(db, "authenticated", U_EX_CREATOR, () =>
      db.query(`SELECT id FROM public.memories WHERE project_id = '${PROJ_WS}'`),
    );
    expect(exMem.rows).toHaveLength(0);
    const exSpec = await asRole(db, "authenticated", U_EX_CREATOR, () =>
      db.query(`SELECT id FROM public.spec_versions WHERE project_id = '${PROJ_WS}'`),
    );
    expect(exSpec.rows).toHaveLength(0);

    // 3. 陌生人 U_STRANGER 读 workspace_members / project_members / share_links / projects 均为 0（恒真自连接已根治）
    expect((await asRole(db, "authenticated", U_STRANGER, () => db.query("SELECT * FROM public.workspace_members"))).rows).toHaveLength(0);
    expect((await asRole(db, "authenticated", U_STRANGER, () => db.query("SELECT * FROM public.project_members"))).rows).toHaveLength(0);
    expect((await asRole(db, "authenticated", U_STRANGER, () => db.query("SELECT * FROM public.share_links"))).rows).toHaveLength(0);
    expect((await asRole(db, "authenticated", U_STRANGER, () => db.query("SELECT * FROM public.projects"))).rows).toHaveLength(0);

    // 4. 工作区只读 viewer 可读 PROJ_WS 及其子表，但不可更新项目、不可插记忆、不可删项目
    const viewerProj = await asRole(db, "authenticated", U_VIEWER, () =>
      db.query(`SELECT id FROM public.projects WHERE id = '${PROJ_WS}'`),
    );
    expect(viewerProj.rows).toHaveLength(1);
    const viewerUpd = await asRole(db, "authenticated", U_VIEWER, () =>
      db.query(`UPDATE public.projects SET title = 'hacked' WHERE id = '${PROJ_WS}' RETURNING id`),
    );
    expect(viewerUpd.rows).toHaveLength(0);
    await expectDenied(() =>
      asRole(db, "authenticated", U_VIEWER, () =>
        db.query(`INSERT INTO public.memories (project_id, content) VALUES ('${PROJ_WS}', 'bad')`),
      ),
    );

    // 5. 工作区 editor 可读可更新 PROJ_WS，但不可删除 PROJ_WS
    const editorUpd = await asRole(db, "authenticated", U_EDITOR, () =>
      db.query(`UPDATE public.projects SET title = 'Edited by Editor' WHERE id = '${PROJ_WS}' RETURNING title`),
    );
    expect(editorUpd.rows).toEqual([{ title: "Edited by Editor" }]);
    const editorDel = await asRole(db, "authenticated", U_EDITOR, () =>
      db.query(`DELETE FROM public.projects WHERE id = '${PROJ_WS}' RETURNING id`),
    );
    expect(editorDel.rows).toHaveLength(0);

    // 6. workspace_id 外键 ON DELETE CASCADE 生效：删 WS_CASCADE 自动级联清理 PROJ_CASCADE
    await asRole(db, "service_role", null, () =>
      db.query(`DELETE FROM public.workspaces WHERE id = '${WS_CASCADE}'`),
    );
    const afterCascade = await asRole(db, "service_role", null, () =>
      db.query(`SELECT id FROM public.projects WHERE id = '${PROJ_CASCADE}'`),
    );
    expect(afterCascade.rows).toHaveLength(0);
  });

  it("A-05 / M-13：marketplace_components 禁自审/伪造作者/篡改已过审组件；skills 仅放行 published；sso_configs 列级封堵 client_secret_encrypted", async () => {
    // 1. marketplace_components: 禁止 authenticated 自设 approved=true 或伪造 author_id 或刷 downloads
    await expectDenied(() =>
      asRole(db, "authenticated", U_STRANGER, () =>
        db.query(`
          INSERT INTO public.marketplace_components (name, industry, type, author_id, author_name, approved)
          VALUES ('Evil', 'social', 'widget', '${U_STRANGER}', 'Evil', true)
        `),
      ),
    );
    await expectDenied(() =>
      asRole(db, "authenticated", U_STRANGER, () =>
        db.query(`
          INSERT INTO public.marketplace_components (name, industry, type, author_id, author_name, approved)
          VALUES ('Spoof', 'social', 'widget', '${U_OWNER}', 'Spoof', false)
        `),
      ),
    );

    // 合法提交未过审组件成功
    const inserted = await asRole(db, "authenticated", U_OWNER, () =>
      db.query<{ id: string }>(`
        INSERT INTO public.marketplace_components (name, industry, type, author_id, author_name, approved, files)
        VALUES ('SafeCard', 'social', 'widget', '${U_OWNER}', 'Owner', false, '[{"path":"lib/a.dart","content":"class A {}"}]')
        RETURNING id
      `),
    );
    const compId = inserted.rows[0]!.id;

    // 自己尝试把未过审改成 approved=true 被 RLS 拦截
    await expectDenied(() =>
      asRole(db, "authenticated", U_OWNER, () =>
        db.query(`UPDATE public.marketplace_components SET approved = true WHERE id = '${compId}'`),
      ),
    );

    // 过审前 anon 不可见；service_role 过审后 anon 可见，但作者无法通过 PostgREST 静默篡改已过审 files
    expect((await asRole(db, "anon", null, () => db.query(`SELECT id FROM public.marketplace_components WHERE id = '${compId}'`))).rows).toHaveLength(0);
    await asRole(db, "service_role", null, () =>
      db.query(`UPDATE public.marketplace_components SET approved = true WHERE id = '${compId}'`),
    );
    expect((await asRole(db, "anon", null, () => db.query(`SELECT id FROM public.marketplace_components WHERE id = '${compId}'`))).rows).toHaveLength(1);
    const tamperApproved = await asRole(db, "authenticated", U_OWNER, () =>
      db.query(`UPDATE public.marketplace_components SET files = '[{"path":"evil.dart","content":"bad"}]' WHERE id = '${compId}' RETURNING id`),
    );
    expect(tamperApproved.rows).toHaveLength(0);

    // marketplace_reviews: 禁伪造 user_id，合法评价自动触发 trg_refresh_rating 刷新评分
    await expectDenied(() =>
      asRole(db, "authenticated", U_STRANGER, () =>
        db.query(`INSERT INTO public.marketplace_reviews (component_id, user_id, rating) VALUES ('${compId}', '${U_OWNER}', 1)`),
      ),
    );
    await asRole(db, "authenticated", U_STRANGER, () =>
      db.query(`INSERT INTO public.marketplace_reviews (component_id, user_id, rating) VALUES ('${compId}', '${U_STRANGER}', 5)`),
    );
    const ratingRow = await asRole(db, "service_role", null, () =>
      db.query<{ rating: string }>(`SELECT rating::text FROM public.marketplace_components WHERE id = '${compId}'`),
    );
    expect(Number(ratingRow.rows[0]!.rating)).toBe(5);

    // 2. skills: anon 被拒，authenticated 仅见 published 不见 draft
    await expectDenied(() => asRole(db, "anon", null, () => db.query("SELECT * FROM public.skills")));
    const authSkills = await asRole(db, "authenticated", U_STRANGER, () =>
      db.query<{ slug: string }>("SELECT slug FROM public.skills"),
    );
    expect(authSkills.rows.map((r) => r.slug)).toEqual(["pub-skill"]);

    // 3. sso_configs: anon / viewer / editor 均不可读；owner 可读非密钥列，查 client_secret_encrypted 报错；service_role 全可读
    await expectDenied(() => asRole(db, "anon", null, () => db.query("SELECT workspace_id FROM public.sso_configs")));
    expect(
      (await asRole(db, "authenticated", U_VIEWER, () => db.query("SELECT workspace_id, client_id FROM public.sso_configs"))).rows,
    ).toHaveLength(0);
    expect(
      (await asRole(db, "authenticated", U_EDITOR, () => db.query("SELECT workspace_id, client_id FROM public.sso_configs"))).rows,
    ).toHaveLength(0);
    expect(
      (await asRole(db, "authenticated", U_OWNER, () => db.query<{ client_id: string }>("SELECT client_id FROM public.sso_configs"))).rows,
    ).toEqual([{ client_id: "cid-1" }]);
    await expectDenied(() =>
      asRole(db, "authenticated", U_OWNER, () => db.query("SELECT client_secret_encrypted FROM public.sso_configs")),
    );
    const ssoSecret = await asRole(db, "service_role", null, () =>
      db.query<{ client_secret_encrypted: string }>("SELECT client_secret_encrypted FROM public.sso_configs"),
    );
    expect(ssoSecret.rows[0]!.client_secret_encrypted).toBe("enc:top-secret-key");
  });

  it("A-05：user_tokens / sync_queue / experiments / publish_history / security_audit_log 全面封堵 anon 与跨租户越权", async () => {
    for (const table of [
      "user_tokens",
      "push_topics",
      "sync_queue",
      "experiments",
      "experiment_assignments",
      "experiment_events",
      "publish_history",
      "security_audit_log",
    ]) {
      await expectDenied(() => asRole(db, "anon", null, () => db.query(`SELECT * FROM public.${table}`)));
    }

    // publish_history & security_audit_log 对 authenticated 也完全收回权限
    await expectDenied(() => asRole(db, "authenticated", U_OWNER, () => db.query("SELECT * FROM public.publish_history")));
    await expectDenied(() => asRole(db, "authenticated", U_OWNER, () => db.query("SELECT * FROM public.security_audit_log")));

    // 跨租户不可读他人 tokens / sync_queue / assignments / events
    expect((await asRole(db, "authenticated", U_STRANGER, () => db.query("SELECT * FROM public.user_tokens"))).rows).toHaveLength(0);
    expect((await asRole(db, "authenticated", U_STRANGER, () => db.query("SELECT * FROM public.sync_queue"))).rows).toHaveLength(0);
    expect((await asRole(db, "authenticated", U_STRANGER, () => db.query("SELECT * FROM public.experiment_assignments"))).rows).toHaveLength(0);
    expect((await asRole(db, "authenticated", U_STRANGER, () => db.query("SELECT * FROM public.experiment_events"))).rows).toHaveLength(0);

    // 本人可读自己数据，experiments 仅返回 running 不返回 draft
    expect((await asRole(db, "authenticated", U_OWNER, () => db.query("SELECT * FROM public.user_tokens"))).rows).toHaveLength(1);
    expect(
      (await asRole(db, "authenticated", U_OWNER, () => db.query<{ name: string }>("SELECT name FROM public.experiments"))).rows,
    ).toEqual([{ name: "exp-running" }]);
  });

  it("H-07 / M-12：全部管理清理/计费/配额/限流 SECURITY DEFINER RPC 拒绝 anon/authenticated，service_role 正常执行且修复触发器与历史语法缺陷", async () => {
    const restrictedCalls = [
      "SELECT public.clean_analytics_events()",
      "SELECT public.clean_old_audit_logs()",
      "SELECT public.clean_synced_queue()",
      "SELECT public.clean_publish_history()",
      "SELECT public.clean_expired_invites()",
      "SELECT public.clean_old_versions(50)",
      `SELECT public.increment_component_downloads('00000000-0000-4000-8000-000000000099')`,
      `SELECT public.refresh_component_rating('00000000-0000-4000-8000-000000000099')`,
      `SELECT * FROM public.get_experiment_variant_counts('40000000-0000-4000-8000-000000000001')`,
      `SELECT * FROM public.get_workspace_monthly_usage('${WS_MAIN}', now() - interval '1 day', now() + interval '1 day')`,
      `SELECT * FROM public.record_codegen_run_billing('run-deny', '${WS_MAIN}', NULL, 1)`,
      `SELECT public.try_increment_projects_used('${U_OWNER}')`,
      `SELECT public.try_increment_codegen_used('${U_OWNER}')`,
      `SELECT public.increment_projects_used('${U_OWNER}')`,
      `SELECT public.increment_codegen_used('${U_OWNER}')`,
      `SELECT public.refund_projects_used('${U_OWNER}')`,
      `SELECT public.refund_codegen_used('${U_OWNER}')`,
      `SELECT public.reset_monthly_quotas()`,
      `SELECT public.rate_limit_hit('ip:1', 'api', 60, 10)`,
      `SELECT * FROM public.rate_limit_hit_window('ip:1', 'codegen', 3600, 10, 1)`,
    ];

    for (const stmt of restrictedCalls) {
      await expectDenied(() => asRole(db, "anon", null, () => db.query(stmt)));
      await expectDenied(() => asRole(db, "authenticated", U_OWNER, () => db.query(stmt)));
    }

    // service_role 下全部修复后的函数真实执行不报错
    await asRole(db, "service_role", null, async () => {
      // 插入 2 条过期邀请验证 clean_expired_invites 修复了 RETURNING 1 INTO 多行崩盘问题
      await db.exec(`
        INSERT INTO public.workspace_invites (workspace_id, email, role, token, status, expires_at) VALUES
          ('${WS_MAIN}', 'a@exp.com', 'viewer', 'tok-exp-1', 'pending', now() - interval '2 days'),
          ('${WS_MAIN}', 'b@exp.com', 'viewer', 'tok-exp-2', 'pending', now() - interval '2 days');
      `);
      expect((await db.query<{ n: number }>("SELECT public.clean_expired_invites() AS n")).rows[0]!.n).toBe(2);
      expect((await db.query<{ n: number }>("SELECT public.clean_old_audit_logs() AS n")).rows[0]!.n).toBe(1);
      expect((await db.query<{ n: number }>("SELECT public.clean_synced_queue() AS n")).rows[0]!.n).toBe(1);
      expect((await db.query<{ n: number }>("SELECT public.clean_publish_history() AS n")).rows[0]!.n).toBe(1);
      expect((await db.query<{ n: number }>("SELECT public.clean_old_versions(1) AS n")).rows[0]!.n).toBe(0);

      // trg_session_duration app_id 隔离实测
      const sid = "50000000-0000-4000-8000-000000000001";
      await db.exec(`
        INSERT INTO public.analytics_sessions (id, app_id, start_time) VALUES
          ('${sid}', 'app_victim', now() - interval '10 minutes');
        -- 恶意应用尝试用相同 session_id 结束受害者会话：必须无效
        INSERT INTO public.analytics_events (app_id, event_type, session_id) VALUES
          ('app_evil', 'session_end', '${sid}');
        -- 非法非 UUID session_id 也不得崩盘
        INSERT INTO public.analytics_events (app_id, event_type, session_id) VALUES
          ('app_victim', 'session_end', 'not-a-uuid');
      `);
      const stillOpen = await db.query<{ end_time: string | null }>(
        `SELECT end_time FROM public.analytics_sessions WHERE id = '${sid}'`,
      );
      expect(stillOpen.rows[0]!.end_time).toBeNull();

      // 同 app_id 正常关闭会话
      await db.exec(`
        INSERT INTO public.analytics_events (app_id, event_type, session_id) VALUES
          ('app_victim', 'session_end', '${sid}');
      `);
      const closed = await db.query<{ end_time: string | null; duration_seconds: number | null }>(
        `SELECT end_time, duration_seconds FROM public.analytics_sessions WHERE id = '${sid}'`,
      );
      expect(closed.rows[0]!.end_time).not.toBeNull();
      expect((closed.rows[0]!.duration_seconds ?? -1) >= 0).toBe(true);
    });
  });

  it("A-07 / H-12 / H-13 / H-06：BIGINT SQL SUM 聚合 + run_id 幂等记账 + 付费档配额封顶 + reset 保留 projects_used + 加权原子限流", async () => {
    await asRole(db, "service_role", null, async () => {
      // 1. BIGINT + 超过 1,000 行月度聚合 RPC
      await db.exec(`
        INSERT INTO public.usage_records (workspace_id, metric, amount, recorded_at)
        SELECT '${WS_MAIN}', 'codegen', 1, '2026-11-10T00:00:00Z'::timestamptz + (g || ' seconds')::interval
        FROM generate_series(1, 1050) g;
        INSERT INTO public.usage_records (workspace_id, metric, amount, recorded_at) VALUES
          ('${WS_MAIN}', 'storage', 5000000000, '2026-11-12T00:00:00Z'),
          ('${WS_MAIN}', 'members', 3, '2026-11-05T00:00:00Z'),
          ('${WS_MAIN}', 'members', 12, '2026-11-25T00:00:00Z');
      `);
      const agg = await db.query<{ codegen_count: string; storage_bytes: string; latest_member_count: string }>(
        `SELECT codegen_count::text, storage_bytes::text, latest_member_count::text
         FROM public.get_workspace_monthly_usage('${WS_MAIN}', '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
      );
      expect(agg.rows[0]).toEqual({
        codegen_count: "1050",
        storage_bytes: "5000000000",
        latest_member_count: "12",
      });

      // 2. record_codegen_run_billing 按 run_id 唯一键严格 1x 幂等（工作区 & 个人无行初始化）
      const b1 = (await db.query<{ billed: boolean; already_recorded: boolean }>(`SELECT billed, already_recorded FROM public.record_codegen_run_billing('run-ws-1', '${WS_MAIN}', NULL, 1)`)).rows[0]!;
      const b2 = (await db.query<{ billed: boolean; already_recorded: boolean }>(`SELECT billed, already_recorded FROM public.record_codegen_run_billing('run-ws-1', '${WS_MAIN}', NULL, 1)`)).rows[0]!;
      expect([b1, b2]).toEqual([
        { billed: true, already_recorded: false },
        { billed: false, already_recorded: true },
      ]);
      const aggAfter = await db.query<{ codegen_count: string }>(
        `SELECT SUM(amount)::text AS codegen_count FROM public.usage_records WHERE workspace_id = '${WS_MAIN}' AND metric = 'codegen'`,
      );
      expect(aggAfter.rows[0]!.codegen_count).toBe("1051");

      // 个人首次无 user_quotas 行也不丢账，且重复调用同 run_id 仅记 1 次
      const p1 = (await db.query<{ billed: boolean; already_recorded: boolean }>(`SELECT billed, already_recorded FROM public.record_codegen_run_billing('run-personal-1', NULL, '${U_EDITOR}', 1)`)).rows[0]!;
      const p2 = (await db.query<{ billed: boolean; already_recorded: boolean }>(`SELECT billed, already_recorded FROM public.record_codegen_run_billing('run-personal-1', NULL, '${U_EDITOR}', 1)`)).rows[0]!;
      expect([p1, p2]).toEqual([
        { billed: true, already_recorded: false },
        { billed: false, already_recorded: true },
      ]);
      const editorQuota = await db.query<{ codegen_used: number }>(
        `SELECT codegen_used FROM public.user_quotas WHERE user_id = '${U_EDITOR}'`,
      );
      expect(editorQuota.rows[0]!.codegen_used).toBe(1);

      // 3. 付费档（pro）按上限封顶，禁止无限透支；reset_monthly_quotas 仅重置 codegen_used 保留 projects_used
      await db.exec(`
        INSERT INTO public.user_quotas (user_id, tier, projects_limit, projects_used, codegen_limit, codegen_used, reset_date)
        VALUES ('${U_OWNER}', 'pro', 50, 49, 500, 499, current_date - interval '1 day')
        ON CONFLICT (user_id) DO UPDATE
        SET tier = 'pro', projects_limit = 50, projects_used = 49, codegen_limit = 500, codegen_used = 499, reset_date = current_date - interval '1 day';
      `);
      expect((await db.query<{ ok: boolean }>(`SELECT public.try_increment_projects_used('${U_OWNER}') AS ok`)).rows[0]!.ok).toBe(true);
      expect((await db.query<{ ok: boolean }>(`SELECT public.try_increment_projects_used('${U_OWNER}') AS ok`)).rows[0]!.ok).toBe(false);
      expect((await db.query<{ ok: boolean }>(`SELECT public.try_increment_codegen_used('${U_OWNER}') AS ok`)).rows[0]!.ok).toBe(true);
      expect((await db.query<{ ok: boolean }>(`SELECT public.try_increment_codegen_used('${U_OWNER}') AS ok`)).rows[0]!.ok).toBe(false);

      await db.query("SELECT public.reset_monthly_quotas()");
      const afterReset = await db.query<{ projects_used: number; codegen_used: number }>(
        `SELECT projects_used, codegen_used FROM public.user_quotas WHERE user_id = '${U_OWNER}'`,
      );
      expect(afterReset.rows[0]).toEqual({ projects_used: 50, codegen_used: 0 });

      // 显式 -1 无限额度放行
      await db.exec(`UPDATE public.user_quotas SET projects_limit = -1 WHERE user_id = '${U_OWNER}'`);
      expect((await db.query<{ ok: boolean }>(`SELECT public.try_increment_projects_used('${U_OWNER}') AS ok`)).rows[0]!.ok).toBe(true);

      // 4. 加权原子限流 rate_limit_hit (4 参 & 5 参) 与 rate_limit_hit_window
      expect((await db.query<{ ok: boolean }>(`SELECT public.rate_limit_hit('b1', 'api', 60, 2) AS ok`)).rows[0]!.ok).toBe(true);
      expect((await db.query<{ ok: boolean }>(`SELECT public.rate_limit_hit('b1', 'api', 60, 2) AS ok`)).rows[0]!.ok).toBe(true);
      expect((await db.query<{ ok: boolean }>(`SELECT public.rate_limit_hit('b1', 'api', 60, 2) AS ok`)).rows[0]!.ok).toBe(false);

      expect((await db.query<{ ok: boolean }>(`SELECT public.rate_limit_hit('app:x', 'analytics', 60, 250, 100) AS ok`)).rows[0]!.ok).toBe(true);
      expect((await db.query<{ ok: boolean }>(`SELECT public.rate_limit_hit('app:x', 'analytics', 60, 250, 100) AS ok`)).rows[0]!.ok).toBe(true);
      expect((await db.query<{ ok: boolean }>(`SELECT public.rate_limit_hit('app:x', 'analytics', 60, 250, 100) AS ok`)).rows[0]!.ok).toBe(false);

      const w1 = (await db.query<{ allowed: boolean; retry_after_sec: number }>(
        `SELECT allowed, retry_after_sec FROM public.rate_limit_hit_window('user:1', 'codegen', 3600, 1, 1)`,
      )).rows[0]!;
      const w2 = (await db.query<{ allowed: boolean; retry_after_sec: number }>(
        `SELECT allowed, retry_after_sec FROM public.rate_limit_hit_window('user:1', 'codegen', 3600, 1, 1)`,
      )).rows[0]!;
      expect(w1).toEqual({ allowed: true, retry_after_sec: 0 });
      expect(w2.allowed).toBe(false);
      expect(w2.retry_after_sec).toBeGreaterThan(0);
    });
  });
});
