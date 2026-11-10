import type { AppSpecEntity } from "./entity-scaffold";

/**
 * 私信：用户写一条私信记录（对方是谁），数据库触发器找到这两人已有的聊天室，
 * 没有就建一个只有这两人的聊天室，用双方昵称命名，再把房间 id 记回这条记录。
 * 用户只能写自己的记录（RLS），把对方加进聊天室只能在触发器里做。
 */
export type AppSpecDirect = {
  /** 记对方用户 id 的字段 */
  target: string;
  /** 记聊天室 id 的字段 */
  room: string;
};

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

function identifier(value: unknown): value is string {
  return typeof value === "string" && IDENTIFIER.test(value);
}

export function normalizeDirect(value: unknown, entity: AppSpecEntity): AppSpecDirect | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).some((key) => key !== "target" && key !== "room")) return undefined;
  if (!identifier(raw.target) || !identifier(raw.room) || raw.target === raw.room) return undefined;
  const type = (name: string) => entity.fields.find((field) => field.name === name)?.type.toLowerCase();
  if (type(raw.target) !== "uuid" || type(raw.room) !== "uuid") return undefined;
  return { target: raw.target, room: raw.room };
}

/** 触发器 SQL。字段名已按标识符校验，可以直接拼进语句；昵称表每个 App 都有 */
export function directTriggerSql(table: string, owner: string, rule: AppSpecDirect): string[] {
  const fn = `${table}_open_direct`;
  const name = (who: string) =>
    `coalesce((select nullif(nickname, '') from nicknames where id = new.${who}), '用户 ' || left(new.${who}::text, 4))`;
  return [
    `create or replace function ${fn}() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  existing uuid;
begin
  if new.${rule.target} is null or new.${rule.target} = new.${owner} then
    raise exception '请选择要私信的人';
  end if;
  if not exists (select 1 from auth.users where id = new.${rule.target}) then
    raise exception '对方账号不存在';
  end if;
  -- 两人之间只留一个聊天室：谁先发起都复用
  select ${rule.room} into existing from ${table}
   where ${rule.room} is not null
     and ((${owner} = new.${owner} and ${rule.target} = new.${rule.target})
       or (${owner} = new.${rule.target} and ${rule.target} = new.${owner}))
   limit 1;
  if existing is null then
    insert into chat_rooms (owner_id, name)
    values (new.${owner}, ${name(owner)} || ' 和 ' || ${name(rule.target)})
    returning id into existing;
    insert into chat_room_members (room_id, user_id) values (existing, new.${rule.target})
    on conflict (room_id, user_id) do nothing;
  end if;
  new.${rule.room} := existing;
  return new;
end;
$$;`,
    `drop trigger if exists ${fn} on ${table};`,
    `create trigger ${fn} before insert on ${table} for each row execute function ${fn}();`
  ];
}
