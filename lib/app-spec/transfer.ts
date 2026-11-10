import type { AppSpecEntity } from "./entity-scaffold";

/**
 * 用户间转账：用户只写一条「转账单」（对方账号、金额、备注），
 * 数据库触发器校验对方存在、金额为正、余额够，再给双方各记一笔流水（转出、转入）。
 * 流水实体是 ledger：用户只能看自己的，不能自己写、改、删，余额才可信。
 */
export type AppSpecTransfer = {
  /** 流水实体，比如 transaction；必须标成 ledger */
  ledger: string;
  /** 流水 type 字段的取值：转出、转入 */
  out: string;
  in: string;
  /** 流水 status 字段里「已完成」的取值 */
  completed: string;
  /** 计入余额的 type 取值：加的、减的 */
  credits: string[];
  debits: string[];
};

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
const KEYS = ["ledger", "out", "in", "completed", "credits", "debits"];

function identifier(value: unknown): value is string {
  return typeof value === "string" && IDENTIFIER.test(value);
}

function identifiers(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(identifier);
}

function typeOf(entity: AppSpecEntity, name: string): string | undefined {
  return entity.fields.find((field) => field.name === name)?.type.toLowerCase();
}

const NUMBER = ["float", "int", "number"];
const TEXT = ["string", "text"];

/** 字段按约定命名：转账单 counterparty/amount/note，流水 type/amount/status/counterparty/note/date */
export function normalizeTransfer(value: unknown, order: AppSpecEntity, entities: readonly AppSpecEntity[]): AppSpecTransfer | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).some((key) => !KEYS.includes(key))) return undefined;
  if (!identifier(raw.ledger) || !identifier(raw.out) || !identifier(raw.in) || !identifier(raw.completed)) return undefined;
  if (!identifiers(raw.credits) || !identifiers(raw.debits) || raw.out === raw.in) return undefined;
  if (!raw.debits.includes(raw.out) || !raw.credits.includes(raw.in)) return undefined;
  const ledger = entities.find((entity) => entity.name === raw.ledger);
  if (!ledger || ledger.ledger !== true || ledger.name === order.name) return undefined;
  if (typeOf(order, "counterparty") !== "uuid" || !NUMBER.includes(typeOf(order, "amount") ?? "")) return undefined;
  if (!TEXT.includes(typeOf(ledger, "type") ?? "") || !TEXT.includes(typeOf(ledger, "status") ?? "")) return undefined;
  if (!NUMBER.includes(typeOf(ledger, "amount") ?? "") || typeOf(ledger, "counterparty") !== "uuid") return undefined;
  return {
    ledger: raw.ledger, out: raw.out, in: raw.in, completed: raw.completed,
    credits: [...raw.credits], debits: [...raw.debits]
  };
}

function owner(entity: AppSpecEntity): string {
  return entity.fields.find((field) => field.name === "owner_id" || field.name === "user_id")?.name ?? "owner_id";
}

const list = (values: string[]) => values.map((value) => `'${value}'`).join(", ");

/** 触发器 SQL。表名、字段名、取值都已按标识符校验，可以直接拼进语句 */
export function transferTriggerSql(
  orderTable: string,
  order: AppSpecEntity,
  ledgerTable: string,
  ledger: AppSpecEntity,
  rule: AppSpecTransfer
): string[] {
  const fn = `${orderTable}_execute`;
  const from = owner(order);
  const to = owner(ledger);
  const hasNote = TEXT.includes(typeOf(order, "note") ?? "") && TEXT.includes(typeOf(ledger, "note") ?? "");
  const hasDate = ["datetime", "timestamp", "date"].includes(typeOf(ledger, "date") ?? "");
  // 流水列表的标题字段：写明转给谁、来自谁（还没有昵称，先用账号前 8 位）
  const hasCategory = TEXT.includes(typeOf(ledger, "category") ?? "");
  const columns = [to, "type", "amount", "status", "counterparty",
    ...(hasNote ? ["note"] : []), ...(hasDate ? ["date"] : []), ...(hasCategory ? ["category"] : [])].join(", ");
  const row = (who: string, type: string, other: string, title: string) =>
    [who, `'${type}'`, "new.amount", `'${rule.completed}'`, other,
      ...(hasNote ? ["new.note"] : []), ...(hasDate ? ["now()"] : []),
      ...(hasCategory ? [`'${title} ' || left(${other}::text, 8)`] : [])].join(", ");
  return [
    `create or replace function ${fn}() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  available double precision;
begin
  if new.counterparty is null or new.counterparty = new.${from} then
    raise exception '请填写对方的收款账号';
  end if;
  if not exists (select 1 from auth.users where id = new.counterparty) then
    raise exception '收款账号不存在';
  end if;
  if new.amount is null or new.amount <= 0 then
    raise exception '转账金额必须大于 0';
  end if;
  -- 同一个人同时发起多笔转账时排队，避免重复扣款
  perform pg_advisory_xact_lock(hashtext('${ledgerTable}:' || new.${from}::text));
  select coalesce(sum(case when type in (${list(rule.credits)}) then amount
                           when type in (${list(rule.debits)}) then -amount else 0 end), 0)
    into available from ${ledgerTable} where ${to} = new.${from} and status = '${rule.completed}';
  if available < new.amount then
    raise exception '余额不足，当前余额 %', round(available::numeric, 2);
  end if;
  insert into ${ledgerTable} (${columns}) values (${row(`new.${from}`, rule.out, "new.counterparty", "转给")});
  insert into ${ledgerTable} (${columns}) values (${row("new.counterparty", rule.in, `new.${from}`, "来自")});
  return new;
end;
$$;`,
    `drop trigger if exists ${fn} on ${orderTable};`,
    `create trigger ${fn} before insert on ${orderTable} for each row execute function ${fn}();`
  ];
}
