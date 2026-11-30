import { parseEntities, entityTableName, primaryKeyField } from "./entity-scaffold";
import { mutualTriggerSql } from "./mutual";
import { transferTriggerSql } from "./transfer";
import { directTriggerSql } from "./direct-chat";
import type { AppSpec } from "./types";

/**
 * P1: 根据 App Spec 中的 entities 自动生成 Supabase 建表 DDL
 * 包括 CREATE TABLE、RLS 策略和索引
 */

export type DdlBundle = {
  createTables: string;
  rlsPolicies: string;
  fullSql: string;
  tableNames: string[];
  /** 用户只读、由运营方录入的表 */
  catalogTables: string[];
};

/** App Spec 字段类型 → PostgreSQL 类型映射 */
const FIELD_TYPE_MAP: Record<string, string> = {
  string: "text",
  uuid: "uuid default gen_random_uuid()",
  int: "integer",
  integer: "integer",
  float: "double precision",
  number: "double precision",
  bool: "boolean",
  boolean: "boolean",
  datetime: "timestamptz default now()",
  timestamp: "timestamptz default now()",
  date: "date",
  json: "jsonb default '{}'::jsonb",
  text: "text",
  location: "jsonb",          // { lat: number, lng: number, address: string }
  image: "text",              // Supabase Storage 路径
  file: "text"                // Supabase Storage 路径
};

function sqlType(field: { name: string; type: string }): string {
  const t = field.type.toLowerCase();
  // uuid 类型仅在 name 为 "id" 时使用 gen_random_uuid()
  if (t === "uuid" && field.name === "id") {
    return "uuid default gen_random_uuid()";
  }
  if (t === "uuid") {
    return "uuid";
  }
  return FIELD_TYPE_MAP[t] ?? "text";
}

/** 聊天靠成员表开放：房主和用邀请码加入的人能互相看到消息 */
const CHAT_TABLES = [
  `create table if not exists chat_rooms (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id),
  name text not null,
  invite_code text not null unique default substr(replace(gen_random_uuid()::text, '-', ''), 1, 12),
  last_message text,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);`,
  `create table if not exists chat_room_members (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references chat_rooms(id) on delete cascade,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  created_at timestamptz default now(),
  unique (room_id, user_id)
);`,
  `create table if not exists chat_messages (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references chat_rooms(id) on delete cascade,
  user_id uuid not null default auth.uid() references auth.users(id),
  content text not null,
  created_at timestamptz default now()
);`
];

const CHAT_RLS = [
  "alter table chat_rooms enable row level security;",
  "alter table chat_room_members enable row level security;",
  "alter table chat_messages enable row level security;",
  // 策略直接查成员表会递归触发自身的 RLS，所以放进 security definer 函数
  `create or replace function is_chat_member(target uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from chat_room_members where room_id = target and user_id = auth.uid());
$$;`,
  `create or replace function add_chat_room_owner() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into chat_room_members (room_id, user_id) values (new.id, new.owner_id)
  on conflict (room_id, user_id) do nothing;
  return new;
end;
$$;`,
  "drop trigger if exists chat_room_owner_member on chat_rooms;",
  "create trigger chat_room_owner_member after insert on chat_rooms for each row execute function add_chat_room_owner();",
  // 普通成员没有房间的更新权限，最新消息由触发器写
  `create or replace function touch_chat_room() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update chat_rooms set last_message = left(new.content, 200), updated_at = now() where id = new.room_id;
  return new;
end;
$$;`,
  "drop trigger if exists chat_message_touch_room on chat_messages;",
  "create trigger chat_message_touch_room after insert on chat_messages for each row execute function touch_chat_room();",
  // 成员表没有 insert 策略：加入只能走这个函数，必须持有邀请码
  `create or replace function join_chat_room(code text) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  target uuid;
begin
  if auth.uid() is null then
    raise exception '需要登录后才能加入聊天';
  end if;
  select id into target from chat_rooms where invite_code = code;
  if target is null then
    raise exception '邀请码不存在';
  end if;
  insert into chat_room_members (room_id, user_id) values (target, auth.uid())
  on conflict (room_id, user_id) do nothing;
  return target;
end;
$$;`,
  "revoke execute on function join_chat_room(text) from public, anon;",
  "grant execute on function join_chat_room(text) to authenticated;",
  // insert 的 RETURNING 在触发器之前检查 select 策略，所以房主要单独放行
  `create policy "成员可查看聊天室" on chat_rooms for select using (auth.uid() = owner_id or is_chat_member(id));`,
  `create policy "用户可创建自己的聊天室" on chat_rooms for insert with check (auth.uid() = owner_id);`,
  `create policy "房主可更新聊天室" on chat_rooms for update using (auth.uid() = owner_id) with check (auth.uid() = owner_id);`,
  `create policy "房主可删除聊天室" on chat_rooms for delete using (auth.uid() = owner_id);`,
  `create policy "成员可查看成员" on chat_room_members for select using (is_chat_member(room_id));`,
  `create policy "用户可退出聊天室" on chat_room_members for delete using (auth.uid() = user_id);`,
  `create policy "成员可查看消息" on chat_messages for select using (is_chat_member(room_id));`,
  `create policy "成员可发送消息" on chat_messages for insert with check (auth.uid() = user_id and is_chat_member(room_id));`,
  `create policy "用户可更新自己的消息" on chat_messages for update using (auth.uid() = user_id) with check (auth.uid() = user_id);`,
  `create policy "用户可删除自己的消息" on chat_messages for delete using (auth.uid() = user_id);`,
  `do $$
begin
  alter publication supabase_realtime add table chat_messages;
exception
  when duplicate_object or undefined_object then null;
end;
$$;`
];

/** 昵称：聊天发送人、动态署名都用它。所有人可读，只能写自己的 */
const NICKNAME_TABLE = `create table if not exists nicknames (
  id uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  nickname text not null default '' check (char_length(nickname) <= 20),
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);`;

const NICKNAME_RLS = [
  "alter table nicknames enable row level security;",
  `create policy "所有用户可查看昵称" on nicknames for select using (true);`,
  `create policy "用户可设置自己的昵称" on nicknames for insert with check (auth.uid() = id);`,
  `create policy "用户可修改自己的昵称" on nicknames for update using (auth.uid() = id) with check (auth.uid() = id);`
];

/** 剥离换行与控制字符（含 Unicode 行分隔符），阻断 SQL 单行注释逃逸注入（A-06） */
export function sanitizeSqlCommentLine(value: unknown): string {
  return String(value ?? "")
    .replace(/[\r\n\0\u2028\u2029\x01-\x1f\x7f]+/g, " ")
    .trim()
    .slice(0, 200);
}

const SAFE_SQL_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function assertSafeSqlIdentifier(value: string, label: string): string {
  if (!SAFE_SQL_IDENTIFIER_RE.test(value)) {
    throw new Error(`非法 SQL 标识符（${label}）：${sanitizeSqlCommentLine(value)}`);
  }
  return value;
}

function sanitizePolicyLabel(value: unknown): string {
  return sanitizeSqlCommentLine(value).replace(/["'\\;]/g, "");
}

/** 迁移要能重跑：重新生成 App 后，新增的表才建得出来 */
function repeatable(block: string): string {
  const match = block.match(/^create policy ("[^"]+") on (\S+)/);
  return match ? `drop policy if exists ${match[1]} on ${match[2]};\n${block}` : block;
}

const APP_ADMIN_TABLE = `create table if not exists app_admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  role text not null default 'admin' check (role in ('admin', 'operator')),
  created_at timestamptz default now()
);`;

const APP_ADMIN_RLS_AND_FN = [
  "alter table app_admins enable row level security;",
  "revoke insert, update, delete on app_admins from anon, authenticated;",
  `create policy "用户可查询自己是否为运营管理员" on app_admins for select to authenticated using (auth.uid() = user_id);`,
  `create or replace function public.is_app_admin()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select auth.uid() is not null and (
    coalesce((nullif(current_setting('request.jwt.claims', true), '')::jsonb -> 'app_metadata' ->> 'role'), '') in ('admin', 'operator')
    or exists (
      select 1 from public.app_admins a
      where a.user_id = auth.uid()
        and a.role in ('admin', 'operator')
    )
  );
$$;`,
  "revoke all on function public.is_app_admin() from public;",
  "grant execute on function public.is_app_admin() to authenticated, anon;",
];

function columnDef(field: {
  name: string;
  type: string;
  primary?: boolean;
  required?: boolean;
  defaultSql?: string;
}, catalog = false): string {
  if (field.name === "owner_id" || field.name === "user_id") {
    // 目录数据由运营方在后台录入，这时没有登录用户
    return catalog
      ? `${field.name} uuid references auth.users(id)`
      : `${field.name} uuid not null default auth.uid() references auth.users(id)`;
  }
  const parts: string[] = [field.name, sqlType(field)];
  if (field.primary) {
    parts.push("primary key");
  }
  if (field.required && !field.primary) {
    parts.push("not null");
  }
  if (field.defaultSql) {
    parts.push(`default ${field.defaultSql}`);
  }
  return parts.join(" ");
}

export function generateCreateTableDDL(spec: AppSpec): DdlBundle {
  const entities = parseEntities(spec);
  const tableNames: string[] = [];
  const catalogTables: string[] = [];
  const tableBlocks: string[] = [];
  const foreignKeyBlocks: string[] = [];
  const rlsBlocks: string[] = [];
  const triggerBlocks: string[] = [];
  const hasChat = (spec.screens ?? []).some((s) => s.type === "chat");

  for (const entity of entities) {
    const tableName = assertSafeSqlIdentifier(entityTableName(entity), "tableName");
    tableNames.push(tableName);

    const fieldNames = new Set(entity.fields.map((field) => field.name));
    const existingOwnerField = entity.fields.find(
      (field) => field.name === "owner_id" || field.name === "user_id"
    );
    const userField = assertSafeSqlIdentifier(existingOwnerField?.name ?? "owner_id", "userField");

    // 所有业务表都归属当前认证用户；已有系统字段时不重复生成。
    const allFields = [...entity.fields];
    if (!existingOwnerField) {
      allFields.push({ name: "owner_id", type: "uuid" });
    }
    if (!fieldNames.has("created_at")) {
      allFields.push({ name: "created_at", type: "datetime" });
    }
    if (!fieldNames.has("updated_at")) {
      allFields.push({ name: "updated_at", type: "datetime" });
    }

    for (const f of allFields) {
      assertSafeSqlIdentifier(f.name, `${tableName}.field`);
    }

    const catalog = entity.catalog === true;
    if (catalog) catalogTables.push(tableName);
    const ddlFields: Array<{
      name: string;
      type: string;
      primary?: boolean;
      required?: boolean;
      defaultSql?: string;
    }> = [...allFields];
    if (catalog && !fieldNames.has("is_active")) {
      ddlFields.push({ name: "is_active", type: "boolean", required: true, defaultSql: "true" });
    }
    const columns = ddlFields.map((f) => `  ${columnDef(f, catalog)}`).join(",\n");
    const safeEntityComment = sanitizeSqlCommentLine(entity.name);
    const safePolicyEntity = sanitizePolicyLabel(entity.name);

    const createTable = [
      `-- ${safeEntityComment}`,
      `create table if not exists ${tableName} (`,
      columns,
      ");"
    ].join("\n");

    tableBlocks.push(createTable);

    // 外键关系
    const relations = entity.relations;
    if (Array.isArray(relations) && relations.length > 0) {
      for (const rel of relations) {
        if (typeof rel.target !== "string" || !rel.target.trim()) continue;
        // 查找目标实体获取表名
        const targetEntity = entities.find(
          (e) => e.name.toLowerCase() === rel.target.toLowerCase()
        );
        const targetTable = assertSafeSqlIdentifier(
          targetEntity ? entityTableName(targetEntity) : rel.target + "s",
          "relation.targetTable"
        );
        const fkColumn = assertSafeSqlIdentifier(`${rel.target}_id`, "relation.fkColumn");
        foreignKeyBlocks.push(
          `alter table ${tableName} add column if not exists ${fkColumn} uuid references ${targetTable}(id);`
        );
      }
    }

    // RLS
    rlsBlocks.push(`alter table ${tableName} enable row level security;`);

    // 公开数据所有用户可读；目录数据用户只读，由运营方用后台维护
    rlsBlocks.push(
      entity.public || catalog
        ? `create policy "所有用户可查看${safePolicyEntity}" on ${tableName} for select using (true);`
        : `create policy "用户可查看自己的${safePolicyEntity}" on ${tableName} for select using (auth.uid() = ${userField});`
    );
    // 流水只能由触发器或服务端回调写，用户没有写、改、删的策略
    const ledger = entity.ledger === true;
    if (catalog) {
      rlsBlocks.push(
        `create policy "运营管理员可管理${safePolicyEntity}" on ${tableName} for all to authenticated using (public.is_app_admin()) with check (public.is_app_admin());`
      );
    } else if (!ledger) {
      rlsBlocks.push(
        `create policy "用户可插入自己的${safePolicyEntity}" on ${tableName} for insert with check (auth.uid() = ${userField});`
      );
      rlsBlocks.push(
        `create policy "用户可更新自己的${safePolicyEntity}" on ${tableName} for update using (auth.uid() = ${userField}) with check (auth.uid() = ${userField});`
      );
      rlsBlocks.push(
        `create policy "用户可删除自己的${safePolicyEntity}" on ${tableName} for delete using (auth.uid() = ${userField});`
      );
    }

    // 互相喜欢才匹配：改对方记录、建聊天室要越过 RLS，只能放进触发器
    if (entity.mutual && !catalog) {
      triggerBlocks.push(...mutualTriggerSql(tableName, userField, entity.mutual, hasChat));
    }
    // 转账单：校验对方、金额、余额后给双方各记一笔流水
    const transferLedger = entity.transfer
      ? entities.find((item) => item.name === entity.transfer!.ledger)
      : undefined;
    if (entity.transfer && transferLedger && !catalog) {
      triggerBlocks.push(...transferTriggerSql(tableName, entity, entityTableName(transferLedger), transferLedger, entity.transfer));
    }
    // 私信：找到或建两人聊天室，要有聊天功能
    if (entity.direct && hasChat && !catalog) {
      triggerBlocks.push(...directTriggerSql(tableName, userField, entity.direct));
    }
  }

  if (catalogTables.length > 0) {
    tableBlocks.push(APP_ADMIN_TABLE);
    tableNames.push("app_admins");
    rlsBlocks.unshift(...APP_ADMIN_RLS_AND_FN);
    for (const table of catalogTables) {
      foreignKeyBlocks.push(
        `alter table ${table} add column if not exists is_active boolean not null default true;`
      );
    }
  }

  // 昵称表：每个 App 都有「我的」页，昵称在聊天、署名里都要用
  tableBlocks.push(NICKNAME_TABLE);
  tableNames.push("nicknames");
  rlsBlocks.push(...NICKNAME_RLS);

  // 聊天功能表（如果 Spec 包含 chat screen type）
  if (hasChat) {
    tableBlocks.push(...CHAT_TABLES);
    tableNames.push("chat_rooms", "chat_room_members", "chat_messages");
    rlsBlocks.push(...CHAT_RLS);
  }

  // 地图点位表（如果 Spec 包含 map screen type）
  const hasMap = (spec.screens ?? []).some((s) => s.type === "map");
  if (hasMap) {
    const placesTable = [
      "create table if not exists places (",
      "  id uuid primary key default gen_random_uuid(),",
      "  owner_id uuid not null default auth.uid() references auth.users(id),",
      "  name text not null,",
      "  latitude double precision not null,",
      "  longitude double precision not null,",
      "  address text,",
      "  created_at timestamptz default now()",
      ");"
    ].join("\n");
    tableBlocks.push(placesTable);
    tableNames.push("places");
    rlsBlocks.push("alter table places enable row level security;");
    rlsBlocks.push("create policy \"用户可查看自己的点位\" on places for select using (auth.uid() = owner_id);");
    rlsBlocks.push("create policy \"用户可插入自己的点位\" on places for insert with check (auth.uid() = owner_id);");
    rlsBlocks.push("create policy \"用户可更新自己的点位\" on places for update using (auth.uid() = owner_id) with check (auth.uid() = owner_id);");
    rlsBlocks.push("create policy \"用户可删除自己的点位\" on places for delete using (auth.uid() = owner_id);");
  }

  // 金融保险表（如果 Spec 包含 banking / insurance / kyc screen type）
  const hasFintech = (spec.screens ?? []).some((s) =>
    s.type === "banking" || s.type === "insurance" || s.type === "kyc"
  );
  if (hasFintech) {
    const fintechTables = [
      "create table if not exists insurance_policies (",
      "  id uuid primary key default gen_random_uuid(),",
      "  user_id uuid not null default auth.uid() references auth.users(id),",
      "  type text not null,",
      "  name text not null,",
      "  coverage_amount numeric(12,2),",
      "  premium_amount numeric(12,2),",
      "  status text default 'active',",
      "  created_at timestamptz default now()",
      ");",
      "",
      "create table if not exists insurance_claims (",
      "  id uuid primary key default gen_random_uuid(),",
      "  policy_id uuid references insurance_policies(id),",
      "  user_id uuid not null default auth.uid() references auth.users(id),",
      "  amount numeric(12,2),",
      "  description text,",
      "  status text default 'pending',",
      "  filed_at timestamptz default now(),",
      "  created_at timestamptz default now()",
      ");",
      "",
      "create table if not exists payment_transactions (",
      "  id uuid primary key default gen_random_uuid(),",
      "  user_id uuid not null default auth.uid() references auth.users(id),",
      "  amount numeric(12,2),",
      "  currency text default 'USD',",
      "  method text,",
      "  status text default 'pending',",
      "  created_at timestamptz default now()",
      ");",
      "",
      "create table if not exists kyc_verifications (",
      "  id uuid primary key default gen_random_uuid(),",
      "  user_id uuid not null default auth.uid() references auth.users(id) unique,",
      "  full_name text,",
      "  document_verified boolean default false,",
      "  face_verified boolean default false,",
      "  level text default 'none',",
      "  created_at timestamptz default now()",
      ");"
    ].join("\n");

    tableBlocks.push(fintechTables);
    tableNames.push("insurance_policies", "insurance_claims", "payment_transactions", "kyc_verifications");

    rlsBlocks.push("alter table insurance_policies enable row level security;");
    rlsBlocks.push("alter table insurance_claims enable row level security;");
    rlsBlocks.push("alter table payment_transactions enable row level security;");
    rlsBlocks.push("alter table kyc_verifications enable row level security;");
    for (const [table, label] of [
      ["insurance_policies", "保单"],
      ["insurance_claims", "理赔"],
      ["payment_transactions", "交易"],
      ["kyc_verifications", "KYC"]
    ]) {
      rlsBlocks.push(`create policy "用户可查看自己的${label}" on ${table} for select using (auth.uid() = user_id);`);
      rlsBlocks.push(`create policy "用户可插入自己的${label}" on ${table} for insert with check (auth.uid() = user_id);`);
      rlsBlocks.push(`create policy "用户可更新自己的${label}" on ${table} for update using (auth.uid() = user_id) with check (auth.uid() = user_id);`);
      rlsBlocks.push(`create policy "用户可删除自己的${label}" on ${table} for delete using (auth.uid() = user_id);`);
    }
  }

  // 外键放最后：实体声明顺序不保证被引用的表已经建好
  const createTables = [...tableBlocks, ...foreignKeyBlocks].join("\n\n");
  // 触发器要用到聊天表和函数，放在全部策略之后
  const rlsPolicies = [...rlsBlocks.map(repeatable), ...triggerBlocks].join("\n");
  const fullSql = [
    "-- ======================================",
    `-- App 生产工厂 — 后端 DDL`,
    `-- 生成时间: ${new Date().toISOString()}`,
    `-- 应用名称: ${sanitizeSqlCommentLine(spec.displayName)}`,
    "-- ======================================",
    "",
    createTables,
    "",
    "-- ======================================",
    "-- RLS 策略",
    "-- ======================================",
    "",
    rlsPolicies,
    "",
    "-- ======================================",
    "-- 索引",
    "-- ======================================",
    ...tableNames.map(
      (t) =>
        `create index if not exists idx_${t}_created_at on ${t}(created_at desc);`
    ),
    ""
  ].join("\n");

  return { createTables, rlsPolicies, fullSql, tableNames, catalogTables };
}
