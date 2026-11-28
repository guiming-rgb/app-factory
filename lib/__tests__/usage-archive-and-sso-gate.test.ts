import { readFileSync } from "fs";
import path from "path";
import { NextRequest } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { getProjectUsageSummary } from "@/lib/usage-logs";
import { GET as ssoGet, POST as ssoPost } from "@/app/api/enterprise/sso/route";
import { POST as ssoExchangePost } from "@/app/api/enterprise/sso/exchange/route";

type FakeUsageRow = {
  id: string;
  project_id: string;
  agent_run_id: string | null;
  agent_code: string | null;
  event_type: string;
  duration_ms: number | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
};

function makeUsageClient(rows: FakeUsageRow[]): SupabaseClient {
  return {
    from: (table: string) => {
      if (table !== "usage_logs") throw new Error(`unexpected table ${table}`);
      const filters: Array<(row: FakeUsageRow) => boolean> = [];
      const chain: Record<string, unknown> = {};
      chain.select = () => chain;
      chain.eq = (col: keyof FakeUsageRow, val: unknown) => {
        filters.push((row) => row[col] === val);
        return chain;
      };
      chain.not = (col: keyof FakeUsageRow, op: string, val: unknown) => {
        if (op === "is" && val === null) {
          filters.push((row) => row[col] !== null);
        }
        return chain;
      };
      chain.order = () => chain;
      chain.then = (resolve: (value: unknown) => unknown) =>
        resolve({
          data: rows.filter((row) => filters.every((fn) => fn(row))),
          error: null,
        });
      return chain;
    },
  } as unknown as SupabaseClient;
}

describe("usage_logs archival across regenerations", () => {
  it("separates current generation from archived generations while preserving all-time cost totals", async () => {
    const client = makeUsageClient([
      {
        id: "u1",
        project_id: "p1",
        agent_run_id: null, // 第 1 代已归档
        agent_code: "ceo",
        event_type: "llm_call",
        duration_ms: 1200,
        prompt_tokens: 400,
        completion_tokens: 600,
        total_tokens: 1000,
        metadata: { original_agent_run_id: "run-gen1" },
        created_at: "2026-11-10T01:00:00Z",
      },
      {
        id: "u2",
        project_id: "p1",
        agent_run_id: null, // 第 1 代旧技能注入记录不应混入当前代次
        agent_code: "ceo",
        event_type: "skill_injection",
        duration_ms: null,
        prompt_tokens: null,
        completion_tokens: null,
        total_tokens: null,
        metadata: { bound_skill_codes: ["s1"], injected_skill_codes: ["s1"], missing_skill_codes: [], skill_names: [] },
        created_at: "2026-11-10T01:00:01Z",
      },
      {
        id: "u3",
        project_id: "p1",
        agent_run_id: "run-gen2", // 第 2 代当前活跃
        agent_code: "pm",
        event_type: "llm_call",
        duration_ms: 800,
        prompt_tokens: 200,
        completion_tokens: 300,
        total_tokens: 500,
        metadata: { original_agent_run_id: "run-gen2" },
        created_at: "2026-11-10T02:00:00Z",
      },
      {
        id: "u4",
        project_id: "p1",
        agent_run_id: "run-gen2",
        agent_code: "pm",
        event_type: "skill_injection",
        duration_ms: null,
        prompt_tokens: null,
        completion_tokens: null,
        total_tokens: null,
        metadata: { bound_skill_codes: ["s2"], injected_skill_codes: ["s2"], missing_skill_codes: [], skill_names: [] },
        created_at: "2026-11-10T02:00:01Z",
      },
    ]);

    const summary = await getProjectUsageSummary("p1", client);
    expect(summary).not.toBeNull();
    expect(summary!.llmCallCount).toBe(1);
    expect(summary!.totalTokens).toBe(500);
    expect(summary!.totalDurationMs).toBe(800);
    expect(summary!.byAgent).toEqual([{ agentCode: "pm", durationMs: 800, totalTokens: 500 }]);
    expect(summary!.skillInjections).toHaveLength(1);
    expect(summary!.skillInjections[0].agentRunId).toBe("run-gen2");

    expect(summary!.archivedLlmCallCount).toBe(1);
    expect(summary!.archivedTotalTokens).toBe(1000);
    expect(summary!.allTimeLlmCallCount).toBe(2);
    expect(summary!.allTimeTotalTokens).toBe(1500);
    expect(summary!.allTimeTotalDurationMs).toBe(2000);
  });

  it("preserves historical usage_logs rows in Postgres when old agent_runs are deleted during regeneration", async () => {
    const { PGlite } = await import("@electric-sql/pglite");
    const pg = new PGlite();
    await pg.exec(`
      create table projects (id uuid primary key);
      create table agent_runs (id uuid primary key, project_id uuid not null references projects(id) on delete cascade);
      create table usage_logs (
        id uuid primary key,
        project_id uuid not null references projects(id) on delete cascade,
        agent_run_id uuid references agent_runs(id) on delete set null,
        agent_code text,
        event_type text not null default 'llm_call',
        total_tokens int,
        metadata jsonb default '{}'::jsonb
      );
      insert into projects values ('00000000-0000-4000-8000-000000000010');
      insert into agent_runs values ('00000000-0000-4000-8000-000000000101', '00000000-0000-4000-8000-000000000010');
      insert into usage_logs values (
        '00000000-0000-4000-8000-000000001001',
        '00000000-0000-4000-8000-000000000010',
        '00000000-0000-4000-8000-000000000101',
        'ceo',
        'llm_call',
        2500,
        '{"original_agent_run_id":"00000000-0000-4000-8000-000000000101"}'::jsonb
      );
    `);

    // 模拟 prepareProjectWorkflow：归档 usage_logs + 删除旧 agent_runs
    await pg.exec(`
      update usage_logs set agent_run_id = null
        where project_id = '00000000-0000-4000-8000-000000000010' and agent_run_id is not null;
      delete from agent_runs where project_id = '00000000-0000-4000-8000-000000000010';
    `);

    // 插入第 2 代运行记录与用量
    await pg.exec(`
      insert into agent_runs values ('00000000-0000-4000-8000-000000000102', '00000000-0000-4000-8000-000000000010');
      insert into usage_logs values (
        '00000000-0000-4000-8000-000000001002',
        '00000000-0000-4000-8000-000000000010',
        '00000000-0000-4000-8000-000000000102',
        'ceo',
        'llm_call',
        1800,
        '{"original_agent_run_id":"00000000-0000-4000-8000-000000000102"}'::jsonb
      );
    `);

    const allRows = await pg.query<{
      agent_run_id: string | null;
      total_tokens: number;
      metadata: { original_agent_run_id?: string };
    }>("select agent_run_id, total_tokens, metadata from usage_logs order by id");

    expect(allRows.rows).toHaveLength(2);
    expect(allRows.rows[0].agent_run_id).toBeNull();
    expect(allRows.rows[0].total_tokens).toBe(2500);
    expect(allRows.rows[0].metadata.original_agent_run_id).toBe("00000000-0000-4000-8000-000000000101");
    expect(allRows.rows[1].agent_run_id).toBe("00000000-0000-4000-8000-000000000102");
    expect(allRows.rows[1].total_tokens).toBe(1800);
    await pg.close();
  });
});

describe("enterprise SSO temporarily disabled gate", () => {
  it("blocks initiating enterprise SSO login with 501 and sets no sso_state cookie", async () => {
    const res = await ssoGet(
      new NextRequest("http://localhost/api/enterprise/sso?workspaceId=ws1&action=login")
    );
    expect(res.status).toBe(501);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("blocks configuring/enabling enterprise SSO with 501", async () => {
    const res = await ssoPost(
      new NextRequest("http://localhost/api/enterprise/sso", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workspaceId: "ws1",
          provider: "oidc",
          metadataUrl: "https://idp.example.com",
          domain: "example.com",
        }),
      })
    );
    expect(res.status).toBe(501);
  });

  it("rejects /api/enterprise/sso/exchange with 501 and clears any stale sso_exchange cookie", async () => {
    const res = await ssoExchangePost();
    expect(res.status).toBe(501);
    expect(res.headers.get("set-cookie")).toContain("sso_exchange=;");
    const body = (await res.json()) as { token?: string; error?: string };
    expect(body.token).toBeUndefined();
    expect(body.error).toContain("暂未开放");
  });

  it("login page no longer writes unusable enterprise_sso_token into sessionStorage", () => {
    const loginSource = readFileSync(
      path.join(process.cwd(), "app/login/page.tsx"),
      "utf8"
    );
    expect(loginSource).not.toContain("enterprise_sso_token");
  });
});
