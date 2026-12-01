import AdmZip from "adm-zip";
import { execFileSync } from "child_process";
import fs from "fs/promises";
import { createRequire } from "module";
import os from "os";
import path from "path";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";

const req = createRequire(import.meta.url);
const jsYaml = req("js-yaml") as { load: (s: string) => unknown };
const ts = req("typescript") as {
  transpileModule: (
    input: string,
    opts: { compilerOptions: Record<string, unknown> }
  ) => { outputText: string };
  ModuleKind: { CommonJS: number };
  ScriptTarget: { ES2020: number };
};

import { generateCreateTableDDL } from "@/lib/app-spec/generate-ddl";
import { normalizeSpecForCodegen } from "@/lib/app-spec/entity-presentation";
import { TEMPLATE_LIBRARY } from "@/lib/app-spec/template-library";
import { packForgeVerificationCandidateZip } from "@/lib/codegen/flutter-async-pipeline";
import { generateFlutterProject } from "@/lib/flutter-codegen/generate";
import { generateHarmonyProject } from "@/lib/harmony-codegen/generate";
import { generateWechatProject } from "@/lib/wechat-codegen/generate";

const ROOT = process.cwd();

function getSpec(id: string) {
  const tpl = TEMPLATE_LIBRARY.find((item) => item.id === id);
  if (!tpl) throw new Error(`Missing template ${id}`);
  return normalizeSpecForCodegen(tpl.spec);
}

describe("Stage 3C-A: 内置运营管理后台与 pubspec.lock 锁死", () => {
  it("DDL 在真实 PGlite 中阻断普通用户与伪造 user_metadata，仅放行 app_admins 与 app_metadata 运营管理员", async () => {
    const ecommerce = getSpec("ecommerce");
    const ddl = generateCreateTableDDL(ecommerce);
    expect(ddl.catalogTables).toContain("products");
    expect(ddl.tableNames).toContain("app_admins");
    expect(ddl.fullSql).toContain("is_active boolean not null default true");
    expect(ddl.fullSql).toContain("public.is_app_admin()");

    const todoDdl = generateCreateTableDDL(getSpec("finance_tracker"));
    expect(todoDdl.catalogTables).toEqual([]);
    expect(todoDdl.tableNames).not.toContain("app_admins");
    expect(todoDdl.fullSql).not.toContain("public.is_app_admin()");

    const db = new PGlite();
    try {
      await db.exec(`
        create schema auth;
        create table auth.users (id uuid primary key);
        create function auth.uid() returns uuid language sql stable as $$
          select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
        $$;
        create role authenticated nologin;
        create role anon nologin;
        grant usage on schema public, auth to authenticated, anon;
        alter default privileges in schema public grant all on tables to authenticated, anon;
        create publication supabase_realtime;
      `);
      await db.exec(ddl.fullSql);
      await db.exec(ddl.fullSql);

      const userNormal = "10000000-0000-4000-8000-000000000001";
      const userAdmin = "10000000-0000-4000-8000-000000000002";
      const userJwtAdmin = "10000000-0000-4000-8000-000000000003";
      await db.exec(
        `insert into auth.users (id) values ('${userNormal}'), ('${userAdmin}'), ('${userJwtAdmin}');`
      );
      await db.query("insert into app_admins (user_id) values ($1)", [userAdmin]);

      // 普通用户即使在 user_metadata 伪造 role=admin，仍被 RLS 拒绝写目录与写 app_admins
      await db.exec("set role authenticated");
      await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userNormal]);
      await db.query("select set_config('request.jwt.claims', $1, false)", [
        JSON.stringify({ sub: userNormal, user_metadata: { role: "admin" } }),
      ]);
      await expect(
        db.query("insert into products (name) values ('黑产商品')")
      ).rejects.toThrow(/row-level security/i);
      await expect(
        db.query("insert into app_admins (user_id) values ($1)", [userNormal])
      ).rejects.toThrow(/permission denied|row-level security/i);
      await db.exec("reset role");

      // app_admins 白名单管理员可新增、下架、恢复上架与删除
      await db.exec("set role authenticated");
      await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userAdmin]);
      await db.query("select set_config('request.jwt.claims', '', false)");
      const ins = await db.query<{ id: string; is_active: boolean }>(
        "insert into products (name) values ('运营商品A') returning id, is_active"
      );
      expect(ins.rows[0]?.is_active).toBe(true);
      await db.query("update products set is_active = false where id = $1", [ins.rows[0].id]);
      const off = await db.query<{ is_active: boolean }>(
        "select is_active from products where id = $1",
        [ins.rows[0].id]
      );
      expect(off.rows[0]?.is_active).toBe(false);
      await db.query("delete from products where id = $1", [ins.rows[0].id]);
      await db.exec("reset role");

      // 服务端受控 app_metadata.role=admin 也可管理目录
      await db.exec("set role authenticated");
      await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userJwtAdmin]);
      await db.query("select set_config('request.jwt.claims', $1, false)", [
        JSON.stringify({ sub: userJwtAdmin, app_metadata: { role: "admin" } }),
      ]);
      const ins2 = await db.query<{ id: string }>(
        "insert into products (name) values ('运营商品B') returning id"
      );
      expect(ins2.rows[0]?.id).toBeTruthy();
      await db.exec("reset role");
    } finally {
      await db.close();
    }
  });

  it("三栈生成物对目录型应用生成运营后台入口与路由，非目录应用保持零污染", async () => {
    const ecommerce = getSpec("ecommerce");
    const finance = getSpec("finance_tracker");

    const flEcom = await generateFlutterProject(ecommerce, { keepOutput: true });
    const flTodo = await generateFlutterProject(finance, { keepOutput: true });
    const wxEcom = await generateWechatProject(ecommerce);
    const wxTodo = await generateWechatProject(finance);
    const hmEcom = await generateHarmonyProject(ecommerce);
    const hmTodo = await generateHarmonyProject(finance);

    try {
      const flEcomRouter = await fs.readFile(path.join(flEcom.outputDir, "lib/router/app_router.dart"), "utf8");
      const flEcomSchema = await fs.readFile(path.join(flEcom.outputDir, "lib/generated/app_schema.dart"), "utf8");
      const flEcomFlow = await fs.readFile(path.join(flEcom.outputDir, "test/app_flow_test.dart"), "utf8");
      expect(flEcomRouter).toContain('"/admin/catalog"');
      expect(flEcomSchema).toContain("catalog: true");
      expect(flEcomFlow).toContain("运营管理后台增删改与上下架");

      const flTodoRouter = await fs.readFile(path.join(flTodo.outputDir, "lib/router/app_router.dart"), "utf8");
      expect(flTodoRouter).not.toContain("/admin/catalog");

      const wxEcomJson = JSON.parse(await fs.readFile(path.join(wxEcom.outputDir, "app.json"), "utf8")) as { pages: string[] };
      const wxTodoJson = JSON.parse(await fs.readFile(path.join(wxTodo.outputDir, "app.json"), "utf8")) as { pages: string[] };
      expect(wxEcomJson.pages).toContain("pages/entity-admin/entity-admin");
      expect(wxTodoJson.pages).not.toContain("pages/entity-admin/entity-admin");

      const hmEcomPages = JSON.parse(
        await fs.readFile(path.join(hmEcom.outputDir, "entry/src/main/resources/base/profile/main_pages.json"), "utf8")
      ) as { src: string[] };
      const hmTodoPages = JSON.parse(
        await fs.readFile(path.join(hmTodo.outputDir, "entry/src/main/resources/base/profile/main_pages.json"), "utf8")
      ) as { src: string[] };
      expect(hmEcomPages.src).toContain("pages/EntityAdmin");
      expect(hmTodoPages.src).not.toContain("pages/EntityAdmin");
    } finally {
      for (const dir of [
        flEcom.outputDir,
        flTodo.outputDir,
        wxEcom.outputDir,
        wxTodo.outputDir,
        hmEcom.outputDir,
        hmTodo.outputDir,
      ]) {
        await fs.rm(path.dirname(dir), { recursive: true, force: true }).catch(() => {});
      }
    }
  });

  it("templates/flutter-minimal/pubspec.lock 存在、打包进基础候选 ZIP，并在注入额外依赖时自动剥离避免锁错配", async () => {
    const templateLock = await fs.readFile(
      path.join(ROOT, "templates/flutter-minimal/pubspec.lock"),
      "utf8"
    );
    expect(templateLock).toContain("supabase_flutter:");
    expect(templateLock).toContain("go_router:");

    const fitness = getSpec("fitness");
    const baseOut = await generateFlutterProject(fitness, { keepOutput: true });
    const mapSpec = structuredClone(fitness);
    mapSpec.screens.push({ id: "map_probe", title: "附近", type: "map" });
    const mapOut = await generateFlutterProject(mapSpec, { keepOutput: true });

    try {
      const baseLock = await fs.readFile(path.join(baseOut.outputDir, "pubspec.lock"), "utf8");
      expect(baseLock).toBe(templateLock);

      const candZipBuf = await packForgeVerificationCandidateZip(baseOut.outputDir);
      const candZip = new AdmZip(candZipBuf);
      expect(candZip.getEntries().some((e) => e.entryName === "pubspec.lock")).toBe(true);

      await expect(fs.access(path.join(mapOut.outputDir, "pubspec.lock"))).rejects.toThrow();
    } finally {
      await fs.rm(path.dirname(baseOut.outputDir), { recursive: true, force: true }).catch(() => {});
      await fs.rm(path.dirname(mapOut.outputDir), { recursive: true, force: true }).catch(() => {});
    }
  });

  it("flutter-forge-verify.yml 与 CI/发布工作流强制 --enforce-lockfile，且 Python 解压器放行根目录 pubspec.lock 并仍拒子目录 pubspec.lock", async () => {
    const forgeWf = await fs.readFile(
      path.join(ROOT, ".github/workflows/flutter-forge-verify.yml"),
      "utf8"
    );
    expect(forgeWf).toContain("pubspec_lock_sha256");
    expect(forgeWf).toContain("flutter pub get --enforce-lockfile");

    const ciWf = await fs.readFile(path.join(ROOT, ".github/workflows/ci.yml"), "utf8");
    expect(ciWf).toContain("flutter pub get --enforce-lockfile");

    const doc = jsYaml.load(forgeWf) as {
      jobs: { "verify-flutter-forge": { steps: Array<{ run?: string }> } };
    };
    const unpackRun = doc.jobs["verify-flutter-forge"].steps[2].run ?? "";
    const pyMatch = unpackRun.match(/python3 - <<'PY'\n([\s\S]*?)\nPY/);
    expect(pyMatch).toBeTruthy();
    const pyCode = pyMatch![1];

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "forge-lock-py-"));
    try {
      const zipOk = new AdmZip();
      zipOk.addFile("pubspec.yaml", Buffer.from("name: demo\n"));
      zipOk.addFile("pubspec.lock", Buffer.from("packages: {}\n"));
      zipOk.addFile("analysis_options.yaml", Buffer.from("include: package:flutter_lints/flutter.yaml\n"));
      zipOk.addFile("lib/main.dart", Buffer.from("void main() {}\n"));
      const okZipPath = path.join(tmpDir, "ok.zip");
      zipOk.writeZip(okZipPath);

      const appOut = path.join(tmpDir, "app-ok");
      await fs.mkdir(appOut, { recursive: true });
      const scriptOk = pyCode
        .replace('"/tmp/candidate.zip"', JSON.stringify(okZipPath))
        .replace('"/tmp/flutter-app"', JSON.stringify(appOut));
      execFileSync("python3", ["-c", scriptOk], { stdio: "pipe" });
      expect(await fs.readFile(path.join(appOut, "pubspec.lock"), "utf8")).toBe("packages: {}\n");

      const zipNested = new AdmZip();
      zipNested.addFile("pubspec.yaml", Buffer.from("name: demo\n"));
      zipNested.addFile("analysis_options.yaml", Buffer.from("include: package:flutter_lints/flutter.yaml\n"));
      zipNested.addFile("lib/pubspec.lock", Buffer.from("packages: {}\n"));
      const badZipPath = path.join(tmpDir, "nested.zip");
      zipNested.writeZip(badZipPath);

      const appBad = path.join(tmpDir, "app-bad");
      await fs.mkdir(appBad, { recursive: true });
      const scriptBad = pyCode
        .replace('"/tmp/candidate.zip"', JSON.stringify(badZipPath))
        .replace('"/tmp/flutter-app"', JSON.stringify(appBad));
      expect(() => execFileSync("python3", ["-c", scriptBad], { stdio: "pipe" })).toThrow();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("F-3CA-01/02: 鸿蒙云端 EntityStore.update 在含必填列目录表上局部上下架成功，且微信与鸿蒙 isAppAdmin 兼容 app_metadata.role", async () => {
    const fitness = getSpec("fitness");
    const hmFit = await generateHarmonyProject(fitness);
    const wxEcom = await generateWechatProject(getSpec("ecommerce"));
    const ddl = generateCreateTableDDL(fitness);
    const db = new PGlite();
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "stage3ca-f01-02-"));

    try {
      await db.exec(`
        create schema auth;
        create table auth.users (id uuid primary key);
        create function auth.uid() returns uuid language sql stable as $$
          select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
        $$;
        create role authenticated nologin;
        create role anon nologin;
        grant usage on schema public, auth to authenticated, anon;
        alter default privileges in schema public grant all on tables to authenticated, anon;
        create publication supabase_realtime;
      `);
      await db.exec(ddl.fullSql);

      const userNormal = "20000000-0000-4000-8000-000000000001";
      const userJwtAdmin = "20000000-0000-4000-8000-000000000002";
      const userTableAdmin = "20000000-0000-4000-8000-000000000003";
      await db.exec(
        `insert into auth.users (id) values ('${userNormal}'), ('${userJwtAdmin}'), ('${userTableAdmin}');`
      );
      await db.query("insert into app_admins (user_id) values ($1)", [userTableAdmin]);
      const inserted = (
        await db.query<{ id: string }>("insert into achievements (name) values ('首跑勋章') returning id")
      ).rows[0];

      // 1) 在真实节点运行时执行生成的鸿蒙 EntityStore.ets，以 PGlite 模拟 PostgREST
      const etsRoot = path.join(hmFit.outputDir, "entry/src/main/ets");
      const transpile = (src: string) =>
        ts.transpileModule(src, {
          compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
        }).outputText;

      await fs.mkdir(path.join(tmpDir, "runtime"), { recursive: true });
      await fs.mkdir(path.join(tmpDir, "utils"), { recursive: true });

      const entitySchemaSrc = await fs.readFile(path.join(etsRoot, "runtime/EntitySchema.ets"), "utf8");
      const entityFormatSrc = await fs.readFile(path.join(etsRoot, "runtime/EntityFormat.ets"), "utf8");
      const entityStoreSrc = (await fs.readFile(path.join(etsRoot, "runtime/EntityStore.ets"), "utf8"))
        .replace("import preferences from '@ohos.data.preferences'", "const preferences = { getPreferences: async () => ({ get: async () => '', put: async () => {}, flush: async () => {} }) };")
        .replace("import common from '@ohos.app.ability.common'", "");

      await fs.writeFile(path.join(tmpDir, "runtime/EntitySchema.js"), transpile(entitySchemaSrc), "utf8");
      await fs.writeFile(path.join(tmpDir, "runtime/EntityFormat.js"), transpile(entityFormatSrc), "utf8");
      await fs.writeFile(path.join(tmpDir, "runtime/EntityStore.js"), transpile(entityStoreSrc), "utf8");

      let activeClaims = { sub: userJwtAdmin, app_metadata: { role: "admin" } as Record<string, unknown> };
      let rpcNotFound = false;

      (globalThis as Record<string, unknown>).__hmTestBridge = {
        userId: () => activeClaims.sub,
        request: async (reqPath: string, opts?: { method?: string; upsert?: boolean; body?: Record<string, unknown> }) => {
          await db.exec("set role authenticated");
          await db.query("select set_config('request.jwt.claim.sub', $1, false)", [activeClaims.sub]);
          await db.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify(activeClaims)]);
          try {
            if (reqPath === "rpc/is_app_admin") {
              if (rpcNotFound) throw new Error("Supabase HTTP 404: function not found");
              return (await db.query<{ ok: boolean }>("select public.is_app_admin() as ok")).rows[0]?.ok ?? false;
            }
            if (reqPath.startsWith("app_admins?select=user_id")) {
              return (await db.query("select user_id from app_admins where user_id = auth.uid() limit 1")).rows;
            }
            if (reqPath.startsWith("achievements?select=*&id=eq.")) {
              const id = decodeURIComponent(reqPath.split("id=eq.")[1].split("&")[0]);
              return (await db.query("select * from achievements where id = $1 limit 1", [id])).rows;
            }
            if (reqPath === "achievements?on_conflict=id" && opts?.method === "POST" && opts?.upsert) {
              const body = opts.body ?? {};
              const cols = Object.keys(body);
              const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(", ");
              const updates = cols.filter((c) => c !== "id").map((c) => `${c} = excluded.${c}`).join(", ");
              const res = await db.query(
                `insert into achievements (${cols.join(", ")}) values (${placeholders}) on conflict (id) do update set ${updates} returning *`,
                cols.map((c) => body[c])
              );
              return res.rows;
            }
            throw new Error(`Unexpected Harmony request: ${reqPath}`);
          } finally {
            await db.exec("reset role");
          }
        },
      };

      await fs.writeFile(
        path.join(tmpDir, "utils/SupabaseConfig.js"),
        `
        exports.RequestOptions = class RequestOptions { constructor() { this.method = 'GET'; this.body = null; this.upsert = false; } };
        exports.SupabaseConfig = {
          isConfigured: () => true,
          ensureSession: async () => 'tok',
          userId: () => globalThis.__hmTestBridge.userId(),
          request: (p, o) => globalThis.__hmTestBridge.request(p, o),
        };
        `,
        "utf8"
      );

      const { EntityStore } = req(path.join(tmpDir, "runtime/EntityStore.js")) as {
        EntityStore: {
          isAppAdmin: () => Promise<boolean>;
          update: (entity: unknown, id: string, values: Record<string, unknown>) => Promise<void>;
        };
      };
      const { EntityDef, FieldDef } = req(path.join(tmpDir, "runtime/EntitySchema.js")) as {
        EntityDef: new () => { table: string; catalog: boolean; fields: unknown[] };
        FieldDef: new (...args: unknown[]) => unknown;
      };

      const achDef = new EntityDef();
      achDef.table = "achievements";
      achDef.catalog = true;
      achDef.fields = [new FieldDef("name", "名称", "text", true, "", [], true)];

      // app_metadata.role=admin 走 rpc/is_app_admin 放行，普通用户拒绝，旧库 RPC 404 回退 app_admins
      expect(await EntityStore.isAppAdmin()).toBe(true);
      activeClaims = { sub: userNormal, app_metadata: {} };
      expect(await EntityStore.isAppAdmin()).toBe(false);
      rpcNotFound = true;
      activeClaims = { sub: userTableAdmin, app_metadata: {} };
      expect(await EntityStore.isAppAdmin()).toBe(true);
      rpcNotFound = false;

      // 关键：仅传 { is_active: false } 局部更新带 NOT NULL 列 name 的目录表，不再触发 not-null constraint 失败
      activeClaims = { sub: userJwtAdmin, app_metadata: { role: "admin" } };
      await EntityStore.update(achDef, inserted.id, { is_active: false });
      const updated = (
        await db.query<{ name: string; is_active: boolean }>(
          "select name, is_active from achievements where id = $1",
          [inserted.id]
        )
      ).rows[0];
      expect(updated).toEqual({ name: "首跑勋章", is_active: false });

      // 2) 验证微信端 utils/entity-store.js 的 isAppAdmin() 兼容 app_metadata.role 与旧库回退
      const prevWx = (globalThis as Record<string, unknown>).wx;
      const prevGetApp = (globalThis as Record<string, unknown>).getApp;
      try {
        const wxStorage = new Map<string, unknown>([
          ["supabase_access_token", "jwt-token"],
          ["supabase_user_id", userJwtAdmin],
        ]);
        let wxMode: "rpc_true" | "rpc_false" | "rpc_404_admin" | "rpc_404_normal" = "rpc_true";
        (globalThis as Record<string, unknown>).getApp = () => ({
          globalData: { supabaseUrl: "https://demo.supabase.co", supabaseAnonKey: "anon-key" },
        });
        (globalThis as Record<string, unknown>).wx = {
          getStorageSync: (k: string) => wxStorage.get(k) ?? "",
          setStorageSync: (k: string, v: unknown) => wxStorage.set(k, v),
          removeStorageSync: (k: string) => wxStorage.delete(k),
          request: (opts: {
            url: string;
            success?: (res: { statusCode: number; data: unknown }) => void;
          }) => {
            if (opts.url.endsWith("/rest/v1/rpc/is_app_admin")) {
              if (wxMode === "rpc_true") return opts.success?.({ statusCode: 200, data: true });
              if (wxMode === "rpc_false") return opts.success?.({ statusCode: 200, data: false });
              return opts.success?.({ statusCode: 404, data: { message: "not found" } });
            }
            if (opts.url.includes("/rest/v1/app_admins?")) {
              const rows = wxMode === "rpc_404_admin" ? [{ user_id: userTableAdmin }] : [];
              return opts.success?.({ statusCode: 200, data: rows });
            }
            return opts.success?.({ statusCode: 500, data: {} });
          },
        };
        const wxStorePath = path.join(wxEcom.outputDir, "utils/entity-store.js");
        delete req.cache[req.resolve(wxStorePath)];
        const wxStore = req(wxStorePath) as { isAppAdmin: () => Promise<boolean> };
        expect(await wxStore.isAppAdmin()).toBe(true);
        wxMode = "rpc_false";
        expect(await wxStore.isAppAdmin()).toBe(false);
        wxMode = "rpc_404_admin";
        expect(await wxStore.isAppAdmin()).toBe(true);
        wxMode = "rpc_404_normal";
        expect(await wxStore.isAppAdmin()).toBe(false);
      } finally {
        (globalThis as Record<string, unknown>).wx = prevWx;
        (globalThis as Record<string, unknown>).getApp = prevGetApp;
        delete (globalThis as Record<string, unknown>).__hmTestBridge;
      }
    } finally {
      await db.close();
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      await fs.rm(path.dirname(hmFit.outputDir), { recursive: true, force: true }).catch(() => {});
      await fs.rm(path.dirname(wxEcom.outputDir), { recursive: true, force: true }).catch(() => {});
    }
  });
});
