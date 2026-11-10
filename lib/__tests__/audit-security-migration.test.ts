import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "fs";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** 和 Supabase 一样：anon/authenticated 默认对 public 的表有全部权限，service_role 绕过 RLS */
const SUPABASE_STUB = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
create publication supabase_realtime;
`;

const migration = (name: string) => readFileSync(path.join(process.cwd(), "supabase/migrations", name), "utf8");

async function as<T>(db: PGlite, role: string, run: () => Promise<T>): Promise<T> {
  await db.exec(`set role ${role}`);
  try {
    return await run();
  } finally {
    await db.exec("reset role");
  }
}

async function denied(run: () => Promise<unknown>): Promise<boolean> {
  try {
    await run();
    return false;
  } catch (error) {
    return /permission denied/i.test(String(error));
  }
}

let db: PGlite;

beforeEach(async () => {
  db = new PGlite();
  await db.exec(SUPABASE_STUB);
  await db.exec(migration("20260625_q4_analytics.sql"));
});

afterEach(async () => {
  await db.close();
});

describe("2026-11-10 security migration", () => {
  it("closes the analytics tables that the public anon key could read and write", async () => {
    const insert = "insert into analytics_events (app_id, event_type, event_name) values ('app', 'custom_event', 'x')";
    // 修复前：anon 能读能写
    await as(db, "anon", () => db.query(insert));
    expect((await as(db, "anon", () => db.query("select count(*)::int as n from analytics_events"))).rows).toEqual([{ n: 1 }]);

    await db.exec(migration("20261110_audit_security.sql"));
    expect(await denied(() => as(db, "anon", () => db.query("select * from analytics_events")))).toBe(true);
    expect(await denied(() => as(db, "authenticated", () => db.query(insert)))).toBe(true);
    expect(await denied(() => as(db, "anon", () => db.query("delete from analytics_sessions")))).toBe(true);
    // 服务端照常读写
    await as(db, "service_role", () => db.query(insert));
    expect((await as(db, "service_role", () => db.query("select count(*)::int as n from analytics_events"))).rows).toEqual([{ n: 2 }]);
  });

  it("counts requests atomically per bucket and window, and only the server may call it", async () => {
    await db.exec(migration("20261110_audit_security.sql"));
    const hit = async (bucket: string) =>
      (await as(db, "service_role", () => db.query<{ ok: boolean }>(`select rate_limit_hit('${bucket}', 'api', 60, 2) as ok`))).rows[0].ok;
    expect([await hit("ip:1"), await hit("ip:1"), await hit("ip:1")]).toEqual([true, true, false]);
    expect(await hit("ip:2")).toBe(true);
    expect(await denied(() => as(db, "anon", () => db.query("select rate_limit_hit('ip:3', 'api', 60, 2)")))).toBe(true);
    expect(await denied(() => as(db, "authenticated", () => db.query("select * from api_rate_limit_counters")))).toBe(true);
  });
});
