import { getSupabaseAdmin } from "@/lib/supabase";

/**
 * P0: Supabase 项目自动创建 + DDL 执行
 * 通过 Supabase Management API 一键建项目、建表、配置 RLS
 */

export type ProvisionResult = {
  ok: boolean;
  tablesCreated: string[];
  sqlExecuted: boolean;
  errors: string[];
  projectRef?: string;
  url?: string;
  anonKey?: string;
};

/**
 * 在当前 Supabase 实例中执行 DDL（CREATE TABLE + RLS）
 * 省去用户手动打开 SQL Editor 的步骤
 */
export async function executeProjectDDL(
  sql: string
): Promise<{ ok: boolean; error?: string }> {
  try {
    const supabase = getSupabaseAdmin();

    // 逐条执行 SQL 语句（用分号分割）
    const statements = sql
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && !s.startsWith("--"));

    for (const statement of statements) {
      const { error } = await supabase.rpc("exec_sql", {
        sql_text: statement + ";",
      }).maybeSingle();

      if (error) {
        // exec_sql 可能不存在，回退到直接 SQL 查询
        // Supabase 默认不允许任意 SQL，需要开启 pg_net 或使用 REST API
        console.warn("[executeProjectDDL] rpc exec_sql not available:", error.message);
        return {
          ok: false,
          error: "请在 Supabase SQL Editor 中手动执行 DDL。或启用 pg_net 扩展后重试。"
        };
      }
    }

    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "DDL 执行失败" };
  }
}

/**
 * 通过 Management API 创建新 Supabase 项目
 * 需要 SUPABASE_ACCESS_TOKEN 环境变量
 */
export async function createSupabaseProject(input: {
  name: string;
  dbPassword: string;
  region?: string;
  organizationId?: string;
}): Promise<{ ok: boolean; projectId?: string; anonKey?: string; url?: string; error?: string }> {
  const token = process.env.SUPABASE_ACCESS_TOKEN?.trim();
  const organizationId =
    input.organizationId?.trim()
    || process.env.SUPABASE_ORGANIZATION_ID?.trim();
  if (!token) {
    return { ok: false, error: "缺少 SUPABASE_ACCESS_TOKEN。请在 Vercel 环境变量中配置。" };
  }
  if (!organizationId) {
    return { ok: false, error: "缺少 SUPABASE_ORGANIZATION_ID，无法创建独立项目。" };
  }

  try {
    // Supabase Management API: POST /v1/projects
    const res = await fetch("https://api.supabase.com/v1/projects", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: input.name.slice(0, 40),
        organization_id: organizationId,
        db_pass: input.dbPassword,
        region: input.region || "ap-southeast-1",
        plan: "free",
      }),
    });

    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      return { ok: false, error: (body as Record<string, unknown>).message as string || `Supabase API 返回 ${res.status}` };
    }

    const project = (await res.json()) as {
      id: string;
      name: string;
      database?: { host: string };
    };

    // 项目已经建好：后面等就绪、取 key 失败也要把 projectId 带回去，调用方记下来，重试时接着做，不再新建
    const url = `https://${project.id}.supabase.co`;
    const finished = await finishProject(token, project.id);
    if (!finished.ok) return { ok: false, projectId: project.id, url, error: finished.error };
    const anonKey = finished.anonKey;

    return {
      ok: true,
      projectId: project.id,
      anonKey,
      url,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "创建 Supabase 项目失败" };
  }
}

/** 等项目就绪（避免刚创建就读 key、执行 SQL 的竞态），再取 anon key */
async function finishProject(token: string, projectId: string): Promise<{ ok: true; anonKey: string } | { ok: false; error: string }> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const statusRes = await fetch(
      `https://api.supabase.com/v1/projects/${projectId}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (statusRes.ok) {
      const status = (await statusRes.json()) as { status?: string };
      if (status.status === "ACTIVE_HEALTHY") break;
    }
    if (attempt === 29) return { ok: false, error: "Supabase 项目已创建，但等待就绪超时，请稍后重试" };
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  const keysRes = await fetch(
    `https://api.supabase.com/v1/projects/${projectId}/api-keys`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (keysRes.ok) {
    const keys = (await keysRes.json()) as Array<{ name: string; api_key: string }>;
    const anon = keys.find((k) => k.name === "anon");
    if (anon?.api_key) return { ok: true, anonKey: anon.api_key };
  }
  return { ok: false, error: "Supabase 项目已创建，但读取 API key 失败，请稍后重试" };
}

/** 已建好但没拿到 key 的项目：重试时接着等就绪、取 key */
export async function finishSupabaseProject(projectRef: string): Promise<{ ok: boolean; url: string; anonKey?: string; error?: string }> {
  const token = process.env.SUPABASE_ACCESS_TOKEN?.trim();
  const url = `https://${projectRef}.supabase.co`;
  if (!token) return { ok: false, url, error: "缺少 SUPABASE_ACCESS_TOKEN" };
  const finished = await finishProject(token, projectRef);
  return finished.ok ? { ok: true, url, anonKey: finished.anonKey } : { ok: false, url, error: finished.error };
}

/** 在已有项目上执行（或重跑）DDL；生成的 DDL 建表用 if not exists、策略先 drop 再建，可重复执行 */
export async function runProjectDDL(projectRef: string, sql: string): Promise<{ ok: boolean; tablesCreated: string[]; error?: string }> {
  const result = await executeManagedProjectDDL(projectRef, sql);
  const tablesCreated = result.ok
    ? [...sql.matchAll(/create table if not exists (\w+)/gi)].map((match) => match[1])
    : [];
  return { ok: result.ok, tablesCreated, error: result.error };
}

async function executeManagedProjectDDL(
  projectRef: string,
  sql: string,
): Promise<{ ok: boolean; error?: string }> {
  const token = process.env.SUPABASE_ACCESS_TOKEN?.trim();
  if (!token) return { ok: false, error: "缺少 SUPABASE_ACCESS_TOKEN" };
  const response = await fetch(
    `https://api.supabase.com/v1/projects/${projectRef}/database/query`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query: sql }),
    },
  );
  if (response.ok) return { ok: true };
  const body = await response.json().catch(() => ({}));
  return {
    ok: false,
    error:
      (body as Record<string, unknown>).message as string
      || `Management API 返回 ${response.status}`,
  };
}

/**
 * 一键部署：创建 Supabase 项目 + 执行 DDL
 */
export async function provisionSupabaseBackend(input: {
  appName: string;
  sql: string;
  dbPassword: string;
  region?: string;
}): Promise<ProvisionResult> {
  const errors: string[] = [];
  const tablesCreated: string[] = [];

  const created = await createSupabaseProject({
    name: input.appName,
    dbPassword: input.dbPassword,
    region: input.region,
  });
  if (!created.ok || !created.projectId || !created.url || !created.anonKey) {
    return {
      ok: false,
      tablesCreated,
      sqlExecuted: false,
      errors: [created.error || "创建项目级 Supabase 后端失败"],
    };
  }

  const ddlResult = await executeManagedProjectDDL(created.projectId, input.sql);
  if (ddlResult.ok) {
    const tableMatches = input.sql.matchAll(/create table if not exists (\w+)/gi);
    for (const match of tableMatches) tablesCreated.push(match[1]);
    return {
      ok: true,
      tablesCreated,
      sqlExecuted: true,
      errors: [],
      projectRef: created.projectId,
      url: created.url,
      anonKey: created.anonKey,
    };
  }

  errors.push(`独立项目 DDL 执行失败: ${ddlResult.error}`);
  return {
    ok: false,
    tablesCreated,
    sqlExecuted: false,
    errors,
    projectRef: created.projectId,
    url: created.url,
    anonKey: created.anonKey,
  };
}
