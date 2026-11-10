import type { AppSpecEntity } from "./entity-scaffold";

/**
 * 互相喜欢才算匹配：A 给 B、B 给 A 各写一条「喜欢」后，两条记录都改成「已匹配」，
 * 有聊天功能时再建一个只有这两个人的聊天室。
 * 用户只能写自己的记录（RLS），所以改对方记录、建聊天室都在数据库触发器里做。
 */
export type AppSpecMutual = {
  /** 记对方用户 id 的字段 */
  target: string;
  /** 状态字段，以及「喜欢」「已匹配」两个取值 */
  status: string;
  liked: string;
  matched: string;
  /** 匹配时间 */
  at?: string;
  /** 记对方昵称的字段，聊天室用两边昵称命名 */
  name?: string;
  /** 记聊天室 id 的字段 */
  room?: string;
};

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
const KEYS = ["target", "status", "liked", "matched", "at", "name", "room"];
const OPTIONAL_TYPES: Record<"at" | "name" | "room", string[]> = {
  at: ["datetime", "timestamp", "date"],
  name: ["string", "text"],
  room: ["uuid"]
};

function identifier(value: unknown): value is string {
  return typeof value === "string" && IDENTIFIER.test(value);
}

/** 字段都存在、类型对得上才保留；任何一项不对整条规则作废，不生成半截触发器 */
export function normalizeMutual(value: unknown, entity: AppSpecEntity): AppSpecMutual | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).some((key) => !KEYS.includes(key))) return undefined;
  if (!identifier(raw.target) || !identifier(raw.status) || !identifier(raw.liked) || !identifier(raw.matched)) return undefined;
  if (raw.liked === raw.matched) return undefined;
  const type = (name: string) => entity.fields.find((field) => field.name === name)?.type.toLowerCase();
  if (type(raw.target) !== "uuid" || !["string", "text"].includes(type(raw.status) ?? "")) return undefined;
  const rule: AppSpecMutual = { target: raw.target, status: raw.status, liked: raw.liked, matched: raw.matched };
  for (const key of ["at", "name", "room"] as const) {
    const name = raw[key];
    if (name === undefined) continue;
    if (!identifier(name) || !OPTIONAL_TYPES[key].includes(type(name) ?? "")) return undefined;
    rule[key] = name;
  }
  return rule;
}

/** 触发器 SQL。字段名和取值都已按标识符校验，可以直接拼进语句 */
export function mutualTriggerSql(table: string, owner: string, rule: AppSpecMutual, withChat: boolean): string[] {
  const fn = `${table}_mutual_match`;
  const room = withChat ? rule.room : undefined;
  const label = (row: "other_row" | "new") =>
    rule.name ? `coalesce(nullif(${row}.${rule.name}, ''), '对方')` : "'对方'";
  const assignments = [
    `${rule.status} = '${rule.matched}'`,
    ...(rule.at ? [`${rule.at} = now()`] : []),
    ...(room ? [`${room} = matched_room`] : [])
  ].join(", ");
  const chat = room
    ? `
  matched_room := other_row.${room};
  if matched_room is null then
    insert into chat_rooms (owner_id, name)
    values (new.${owner}, ${label("other_row")} || ' 和 ' || ${label("new")})
    returning id into matched_room;
    insert into chat_room_members (room_id, user_id) values (matched_room, new.${rule.target})
    on conflict (room_id, user_id) do nothing;
  end if;`
    : "";
  return [
    `create or replace function ${fn}() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  other_row ${table}%rowtype;
  matched_room uuid;
begin
  if new.${rule.status} is distinct from '${rule.liked}' or new.${rule.target} is null or new.${rule.target} = new.${owner} then
    return new;
  end if;
  select * into other_row from ${table}
   where ${owner} = new.${rule.target} and ${rule.target} = new.${owner}
     and ${rule.status} in ('${rule.liked}', '${rule.matched}')
   order by created_at limit 1;
  if not found then
    return new;
  end if;${chat}
  update ${table} set ${assignments} where id in (new.id, other_row.id);
  return new;
end;
$$;`,
    `drop trigger if exists ${fn} on ${table};`,
    // 改成喜欢也要配对：再点一次喜欢会把已匹配的记录合并回「喜欢」，要能恢复成已匹配
    `create trigger ${fn} after insert or update of ${rule.status} on ${table} for each row execute function ${fn}();`
  ];
}
