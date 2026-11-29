import { readFileSync } from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  log: [] as string[],
  project: { id: "p1", status: "completed", idea: "x" } as Record<string, unknown>,
  claimCount: 1,
  persisted: [] as Array<Record<string, unknown>>
}));
const provision = vi.hoisted(() => ({
  claim: true,
  backend: {} as Record<string, unknown>,
  create: vi.fn(),
  finish: vi.fn(),
  ddl: vi.fn()
}));

/** 记录调用顺序的假库：prepareProjectWorkflow 和部署路由用到的几种写法 */
vi.mock("@/lib/supabase", () => ({
  getSupabaseAdmin: () => ({
    from: (table: string) => {
      const chain: Record<string, unknown> = {};
      let op = "select";
      let values: Record<string, unknown> = {};
      chain.select = () => chain;
      chain.eq = () => chain;
      chain.in = () => chain;
      chain.delete = () => { op = "delete"; return chain; };
      chain.update = (next: Record<string, unknown>) => { op = "update"; values = next; return chain; };
      chain.single = async () => ({ data: op === "select" ? db.project : null, error: null });
      chain.then = (resolve: (value: unknown) => unknown) => {
        db.log.push(`${op} ${table}${op === "update" ? ` ${Object.keys(values).join(",")}` : ""}`);
        if (op === "update" && table === "projects") {
          const backend = (values.spec_override as { targets?: { backend?: Record<string, unknown> } } | undefined)?.targets?.backend;
          if (backend) {
            db.persisted.push({ ...backend });
          }
        }
        const claim = op === "update" && values.status === "running";
        return resolve({ data: [], error: null, count: claim ? db.claimCount : 1 });
      };
      return chain;
    }
  })
}));
vi.mock("@/lib/usage-logs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/usage-logs")>()),
  archiveUsageLogsForProject: async () => { db.log.push("archive usage_logs"); }
}));

vi.mock("@/lib/auth/require-auth", () => ({
  requireProjectOwner: async () => ({
    supabase: {
      from: () => ({
        update: (values: { spec_override: { targets: { backend: Record<string, unknown> } } }) => ({
          eq: async () => {
            db.persisted.push({ ...values.spec_override.targets.backend });
            return { error: null };
          }
        })
      })
    }
  })
}));
vi.mock("@/lib/auth/require-project-access", () => ({
  fetchProjectWithAccess: async () => ({ ok: true, project: { id: "p1" } })
}));
vi.mock("@/lib/app-spec/resolve-spec", () => ({
  resolveSpecForCodegen: async () => ({ spec: { appName: "demo", targets: { backend: { ...provision.backend } } } })
}));
vi.mock("@/lib/app-spec/generate-ddl", () => ({
  generateCreateTableDDL: () => ({ fullSql: "create table if not exists notes (id uuid);" })
}));
vi.mock("@/lib/supabase/provision-lock", () => ({
  claimProvision: async () => provision.claim,
  releaseProvision: async () => undefined
}));
vi.mock("@/lib/supabase/provision", () => ({
  createSupabaseProject: provision.create,
  finishSupabaseProject: provision.finish,
  runProjectDDL: provision.ddl
}));

import { prepareProjectWorkflow } from "@/lib/workflow";
import { POST as provisionPost } from "@/app/api/projects/[id]/provision/route";

const deploy = () => provisionPost(new NextRequest("http://localhost/api/projects/p1/provision", { method: "POST" }), { params: { id: "p1" } });

beforeEach(() => {
  db.log.length = 0;
  db.persisted.length = 0;
  db.project = { id: "p1", status: "completed", idea: "x" };
  db.claimCount = 1;
  provision.claim = true;
  provision.backend = {};
  provision.create.mockReset();
  provision.finish.mockReset();
  provision.ddl.mockReset();
  provision.ddl.mockResolvedValue({ ok: true, tablesCreated: ["notes"] });
});

describe("one-click backend deploy", () => {
  it("re-runs only the DDL after a failed attempt, instead of saying it already exists", async () => {
    provision.backend = { projectRef: "ref1", url: "https://ref1.supabase.co", anonKey: "anon", provisionStatus: "ddl_failed" };
    const response = await deploy();
    expect(response.status).toBe(200);
    expect(provision.create).not.toHaveBeenCalled();
    expect(provision.ddl).toHaveBeenCalledWith("ref1", expect.stringContaining("create table"));
    expect(db.persisted.at(-1)).toMatchObject({ provisionStatus: "ready" });
  });

  it("does not create a second cloud project while one deploy is running", async () => {
    provision.claim = false;
    expect((await deploy()).status).toBe(409);
    expect(provision.create).not.toHaveBeenCalled();
  });

  it("records the cloud project as soon as it exists, and resumes without creating another", async () => {
    provision.create.mockResolvedValue({ ok: false, projectId: "ref2", url: "https://ref2.supabase.co", error: "读取 API key 失败" });
    expect((await deploy()).status).toBe(502);
    expect(db.persisted[0]).toMatchObject({ projectRef: "ref2", provisionStatus: "keys_pending" });

    provision.backend = { ...db.persisted[0] };
    provision.create.mockClear();
    provision.finish.mockResolvedValue({ ok: true, url: "https://ref2.supabase.co", anonKey: "anon2" });
    expect((await deploy()).status).toBe(200);
    expect(provision.create).not.toHaveBeenCalled();
    expect(provision.finish).toHaveBeenCalledWith("ref2");
    expect(db.persisted.at(-1)).toMatchObject({ projectRef: "ref2", anonKey: "anon2", provisionStatus: "ready" });
  });

  it("reports an existing backend only when it is really ready", async () => {
    provision.backend = { projectRef: "ref1", url: "u", anonKey: "a", provisionStatus: "ready" };
    const body = await (await deploy()).json();
    expect(body).toMatchObject({ alreadyProvisioned: true });
    expect(provision.ddl).not.toHaveBeenCalled();
  });
});

describe("regenerating a project report", () => {
  it("claims the run before archiving usage logs and deleting old agent_runs (never deleting usage_logs)", async () => {
    await prepareProjectWorkflow("p1", { forceRegenerate: true });
    const claim = db.log.findIndex((entry) => entry.startsWith("update projects") && entry.includes("status"));
    const archive = db.log.indexOf("archive usage_logs");
    const cleanup = db.log.indexOf("delete agent_runs");
    expect(claim).toBeGreaterThanOrEqual(0);
    expect(archive).toBeGreaterThan(claim);
    expect(cleanup).toBeGreaterThan(archive);
    expect(db.log).not.toContain("delete usage_logs");
  });

  it("keeps the old records when another request already took the run", async () => {
    db.claimCount = 0;
    await expect(prepareProjectWorkflow("p1", { forceRegenerate: true })).rejects.toThrow();
    expect(db.log).not.toContain("archive usage_logs");
    expect(db.log).not.toContain("delete agent_runs");
  });
});

describe("agent completion order", () => {
  it("marks the agent run completed before logging usage, and never fails a finished run over logging", () => {
    const source = readFileSync(path.join(process.cwd(), "lib/workflow.ts"), "utf8");
    const body = source.slice(source.indexOf("export async function runProjectWorkflowAgent"));
    // 写完成状态的那次 update（以输出落库为准，函数前面的提前返回里也有 status: "completed"）
    const completed = body.indexOf("output: llmResult.content");
    const usage = body.indexOf("await insertUsageLog(");
    expect(completed).toBeGreaterThan(0);
    expect(usage).toBeGreaterThan(completed);
    expect(body.slice(completed, usage)).toContain("try {");
  });
});

describe("spec version numbering", () => {
  it("can save versions at all, numbering them per project", async () => {
    const { PGlite } = await import("@electric-sql/pglite");
    const pg = new PGlite();
    await pg.exec(`
      create table projects (id uuid primary key, owner_id uuid, workspace_id uuid);
      create schema auth;
      create table auth.users (id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
      create function auth.role() returns text language sql stable as $$ select 'authenticated' $$;
      create role authenticated nologin; create role anon nologin;
      insert into projects values ('00000000-0000-4000-8000-000000000001');
    `);
    const migration = (name: string) => readFileSync(path.join(process.cwd(), "supabase/migrations", name), "utf8");
    await pg.exec(migration("20260625_q5_versioning.sql"));
    const insert = () => pg.query<{ version_number: number }>(
      "insert into spec_versions (project_id, spec) values ('00000000-0000-4000-8000-000000000001', '{}') returning version_number"
    );
    // 原触发器 search_path 为空却没写 schema：一条都存不进去
    await expect(insert()).rejects.toThrow(/spec_versions/);
    await pg.exec(migration("20261110_audit_provision.sql").replace(/NOTIFY pgrst.*$/m, ""));
    expect((await insert()).rows[0].version_number).toBe(1);
    expect((await insert()).rows[0].version_number).toBe(2);
    await pg.close();
  });
});
