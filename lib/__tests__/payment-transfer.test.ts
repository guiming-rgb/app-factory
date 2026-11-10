import { describe, expect, it } from "vitest";
import { isUserDataEntity, normalizeSpecForCodegen, presentEntities } from "@/lib/app-spec/entity-presentation";
import { parseEntities, type AppSpecEntity } from "@/lib/app-spec/entity-scaffold";
import { generateCreateTableDDL } from "@/lib/app-spec/generate-ddl";
import { getTemplateById } from "@/lib/app-spec/template-library";
import { normalizeTransfer, transferTriggerSql } from "@/lib/app-spec/transfer";
import type { AppSpec } from "@/lib/app-spec/types";

const spec = normalizeSpecForCodegen(getTemplateById("payment")!.spec) as AppSpec;
const entities = parseEntities(spec);
const order = entities.find((item) => item.name === "transfer_order")!;
const ledger = entities.find((item) => item.name === "transaction")!;
const rule = {
  ledger: "transaction", out: "transfer", in: "transfer_in", completed: "completed",
  credits: ["topup", "transfer_in"], debits: ["transfer", "expense"]
};

describe("payment transfers", () => {
  it("keeps the ledger system-written: users read their own rows but cannot write them", () => {
    expect(ledger.ledger).toBe(true);
    const sql = generateCreateTableDDL(spec).fullSql;
    expect(sql).toContain('create policy "用户可查看自己的transaction" on transactions for select using (auth.uid() = user_id);');
    expect(sql).not.toMatch(/create policy "[^"]+" on transactions for (insert|update|delete)/);
    const presented = presentEntities(spec).find((item) => item.name === "transaction")!;
    expect(presented.readOnly).toBe(true);
    expect(isUserDataEntity(presented)).toBe(true);
  });

  it("executes transfers in a trigger that checks the recipient, amount and balance", () => {
    expect(order.transfer).toEqual(rule);
    const sql = generateCreateTableDDL(spec).fullSql;
    expect(sql).toContain("create trigger transfer_orders_execute before insert on transfer_orders");
    expect(sql).toContain("raise exception '余额不足，当前余额 %'");
    expect(sql).toContain("pg_advisory_xact_lock");
    expect(sql).toContain("when type in ('topup', 'transfer_in') then amount");
  });

  it("shows the balance from completed ledger rows only", () => {
    const balance = spec.screens.find((screen) => screen.id === "balance")!.metrics![0];
    expect(balance).toMatchObject({ label: "账户余额", money: true });
    expect(balance.terms.map((term) => [term.where!.type, term.sign ?? 1, term.where!.status])).toEqual([
      ["topup", 1, "completed"], ["transfer_in", 1, "completed"], ["transfer", -1, "completed"], ["expense", -1, "completed"]
    ]);
    expect(spec.screens.find((screen) => screen.id === "transfer")).toMatchObject({ type: "form", entity: "transfer_order" });
  });

  it.each([
    ["ledger is not system-written", (entity: AppSpecEntity[]) => entity.map((item) => item.name === "transaction" ? { ...item, ledger: false } : item), rule],
    ["out is not a debit", (entity: AppSpecEntity[]) => entity, { ...rule, debits: ["expense"] }],
    ["unknown key", (entity: AppSpecEntity[]) => entity, { ...rule, extra: "x" }],
    ["value is not an identifier", (entity: AppSpecEntity[]) => entity, { ...rule, out: "x'; drop table transactions; --" }],
    ["missing ledger", (entity: AppSpecEntity[]) => entity, { ...rule, ledger: "missing" }]
  ])("drops the rule when %s", (_label, patch, value) => {
    expect(normalizeTransfer(value, order, patch(entities))).toBeUndefined();
  });

  it("writes both sides of the transfer with the note and date when the ledger has them", () => {
    const sql = transferTriggerSql("transfer_orders", order, "transactions", ledger, rule).join("\n");
    expect(sql).toContain("insert into transactions (user_id, type, amount, status, counterparty, note, date, category) values (new.owner_id, 'transfer', new.amount, 'completed', new.counterparty, new.note, now(), '转给 ' || left(new.counterparty::text, 8));");
    expect(sql).toContain("values (new.counterparty, 'transfer_in', new.amount, 'completed', new.owner_id, new.note, now(), '来自 ' || left(new.owner_id::text, 8));");
  });
});
