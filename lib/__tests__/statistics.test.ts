import { describe, expect, it } from "vitest";
import { generateCreateTableDDL } from "@/lib/app-spec/generate-ddl";
import { isUserDataEntity, normalizeSpecForCodegen, presentEntities, seedRowsFor } from "@/lib/app-spec/entity-presentation";
import { parseEntities, type AppSpecEntity } from "@/lib/app-spec/entity-scaffold";
import { mergeSpecWithMinimal } from "@/lib/app-spec/merge-spec";
import { normalizeDerivedFields, normalizeMetrics } from "@/lib/app-spec/statistics";
import { getTemplateById, TEMPLATE_LIBRARY } from "@/lib/app-spec/template-library";
import type { AppSpec, AppSpecAggregateTerm } from "@/lib/app-spec/types";
import { validateAppSpec } from "@/lib/app-spec/validate";
import { emitAppSchemaDart } from "@/lib/flutter-codegen/emit-entity-pages";

function baseSpec(version = "0.2.0"): AppSpec {
  return {
    specVersion: version,
    appName: "finance_statistics",
    displayName: "记账统计",
    targets: {
      flutter: { enabled: true, platforms: ["web"], formFactors: ["phone"] },
      backend: { provider: "supabase" }
    },
    limitations: [],
    requirements: {
      summary: "记录并查看收支", targetUsers: ["记账用户"],
      coreFlows: [{ id: "record", title: "记账", steps: ["保存账单", "查看统计"], priority: "must" }]
    },
    delivery: { requiredArtifacts: ["source"], acceptanceCriteria: ["统计准确"], qualityGates: ["schema"] },
    navigation: { tabs: ["home", "transaction_list", "report"] },
    screens: [
      { id: "home", title: "总览", type: "dashboard" },
      { id: "transaction_list", title: "账单", type: "list", entity: "transaction" },
      { id: "report", title: "报表", type: "chart", entity: "transaction" }
    ],
    entities: [
      {
        name: "account", fields: [
          { name: "id", type: "uuid", primary: true },
          { name: "name", type: "string" },
          { name: "balance", type: "float", label: "初始余额" }
        ]
      },
      {
        name: "transaction", fields: [
          { name: "id", type: "uuid", primary: true },
          { name: "account_id", type: "uuid" },
          { name: "amount", type: "float" },
          { name: "type", type: "string", options: ["income", "expense"] },
          { name: "category", type: "string" },
          { name: "date", type: "datetime" }
        ], relations: [{ target: "account", type: "belongs_to" }]
      },
      {
        name: "budget", fields: [
          { name: "id", type: "uuid", primary: true },
          { name: "category", type: "string" },
          { name: "limit_amount", type: "float" },
          { name: "spent", type: "float", label: "已用金额" },
          { name: "month", type: "string" }
        ]
      }
    ]
  };
}

function entity(spec: AppSpec, name: string): AppSpecEntity {
  return (spec.entities as AppSpecEntity[]).find((item) => item.name === name)!;
}

function term(type = "expense"): AppSpecAggregateTerm {
  return { entity: "transaction", sum: "amount", where: { type } };
}

function statisticsSpec(version = "0.2.0"): AppSpec {
  const spec = baseSpec(version);
  spec.screens[0].metrics = [
    { label: "累计支出", terms: [term()], money: true, to: "transaction_list" },
    { label: "累计收入", terms: [term("income")], money: true }
  ];
  spec.screens[2].chart = { groupBy: "category", sum: "amount", splitBy: "type", money: true };
  entity(spec, "account").derived = [{
    field: "balance", label: "当前余额", initial: "balance", money: true,
    terms: [
      { ...term("income"), match: { account_id: "id" } },
      { ...term(), sign: -1, match: { account_id: "id" } }
    ]
  }];
  entity(spec, "budget").derived = [{
    field: "spent", label: "预算已用", money: true,
    terms: [{ ...term(), match: { category: "category" }, month: { field: "date", from: "month" } }]
  }];
  return spec;
}

describe("statistics Spec contract", () => {
  it.each(["0.1.0", "0.2.0"])("keeps existing %s specs compatible", (version) => {
    const spec = baseSpec(version);
    expect(validateAppSpec(spec).ok).toBe(true);
    expect(normalizeSpecForCodegen(spec)).toEqual(spec);
    expect(presentEntities(spec).every((item) => item.derived === undefined)).toBe(true);
  });

  it.each(["0.1.0", "0.2.0"])("validates and retains statistics in %s", (version) => {
    const spec = statisticsSpec(version);
    expect(validateAppSpec(spec).ok).toBe(true);
    expect(normalizeSpecForCodegen(spec)).toEqual(spec);
  });

  it("retains metrics, chart and derived through report merge, validation and codegen normalization", () => {
    const source = statisticsSpec();
    const before = JSON.stringify(source);
    const merged = mergeSpecWithMinimal(source as unknown as Record<string, unknown>, baseSpec());
    const validation = validateAppSpec(merged);
    expect(validation.ok).toBe(true);
    if (!validation.ok) throw new Error(validation.errors.join("; "));
    const normalized = normalizeSpecForCodegen(validation.spec);
    expect(normalized.screens[0].metrics).toEqual(source.screens[0].metrics);
    expect(normalized.screens[2].chart).toEqual(source.screens[2].chart);
    expect(entity(normalized, "account").derived).toEqual(entity(source, "account").derived);
    expect(entity(normalized, "budget").derived).toEqual(entity(source, "budget").derived);
    expect(JSON.stringify(source)).toBe(before);
  });

  it("keeps explicitly empty metrics instead of restoring fallback metrics", () => {
    const partial = statisticsSpec();
    partial.screens[0].metrics = [];
    const merged = mergeSpecWithMinimal(partial as unknown as Record<string, unknown>, statisticsSpec());
    expect(normalizeSpecForCodegen(merged).screens[0].metrics).toEqual([]);
    expect(normalizeSpecForCodegen(baseSpec()).screens[0]).not.toHaveProperty("metrics");
  });

  it.each(["0.1.0", "0.2.0"])("rejects malformed optional statistics shapes in %s", (version) => {
    const cases: unknown[] = [
      null, "count", [{ label: "bad", terms: [] }],
      [{ label: "bad", terms: [{ entity: "transaction", sign: 0 }] }],
      [{ label: "bad", terms: [{ entity: "transaction", where: { type: 5 } }] }],
      [{ label: "bad", terms: [{ entity: "transaction", where: { "type.bad": "expense" } }] }],
      [{ label: "bad", terms: [{ entity: "transaction", match: { account_id: 3 } }] }],
      [{ label: "bad", terms: [{ entity: "transaction", month: { from: "month" } }] }],
      [{ label: "bad", terms: [{ entity: "transaction", dueWithin: { field: "date" } }] }],
      [{ label: "bad", terms: [{ entity: "transaction", dueWithin: { field: "date", days: -1 } }] }],
      [{ label: "bad", terms: [{ entity: "transaction", dueWithin: { field: "date", days: 1.5 } }] }],
      [{ label: "bad", terms: [{ entity: "transaction", expression: "amount*2" }] }]
    ];
    for (const metrics of cases) {
      const spec = baseSpec(version);
      Object.assign(spec.screens[0], { metrics });
      expect(validateAppSpec(spec).ok, JSON.stringify(metrics)).toBe(false);
    }
    const badDerived = statisticsSpec(version);
    Object.assign(entity(badDerived, "account").derived![0], { initial: 7 });
    expect(validateAppSpec(badDerived).ok).toBe(false);
    const badChart = statisticsSpec(version);
    Object.assign(badChart.screens[2].chart!, { splitBy: ["type"] });
    expect(validateAppSpec(badChart).ok).toBe(false);
  });

  it("does not erase malformed screen configuration before schema validation", () => {
    const spec = baseSpec();
    Object.assign(spec.screens[0], { metrics: "invalid" });
    Object.assign(spec.screens[2], { chart: { groupBy: "category" } });
    const merged = mergeSpecWithMinimal(spec as unknown as Record<string, unknown>, baseSpec());
    expect(validateAppSpec(merged).ok).toBe(false);
  });
});

describe("statistics reference normalization", () => {
  it.each([
    { entity: "missing", sum: "amount" },
    { entity: "transaction", sum: "missing" },
    { entity: "transaction", sum: "category" },
    { entity: "transaction", sum: "amount", where: { typo: "expense" } },
    { entity: "transaction", sum: "amount", match: { account_id: "id" } },
    { entity: "transaction", sum: "amount", month: { field: "date", from: "month" } }
  ])("drops an entire metric when a term has an invalid reference: %j", (invalidTerm) => {
    const spec = statisticsSpec();
    spec.screens[0].metrics = [{ label: "净额", terms: [term("income"), invalidTerm] }];
    expect(validateAppSpec(spec).ok).toBe(true);
    expect(normalizeSpecForCodegen(spec).screens[0].metrics).toEqual([]);
  });

  it("keeps current-month and due-date metrics without a source row", () => {
    const spec = baseSpec();
    const metrics = normalizeMetrics([
      { label: "本月支出", terms: [{ ...term(), month: { field: "date" } }], money: true },
      { label: "三天内", terms: [{ entity: "transaction", dueWithin: { field: "date", days: 3 } }] }
    ], parseEntities(spec), spec.screens);
    expect(metrics).toEqual([
      { label: "本月支出", terms: [{ ...term(), month: { field: "date" } }], money: true },
      { label: "三天内", terms: [{ entity: "transaction", dueWithin: { field: "date", days: 3 } }] }
    ]);
  });

  it.each([
    { month: { field: "category" } },
    { dueWithin: { field: "category", days: 3 } },
    { dueWithin: { field: "missing", days: 3 } },
    { dueWithin: { field: "date", days: 367 } },
    { dueWithin: { field: "date", days: 3, extra: true } }
  ])("drops a metric whose date filter is not a valid date field or range: %j", (patch) => {
    const spec = baseSpec();
    expect(normalizeMetrics([{ label: "失效", terms: [{ entity: "transaction", ...patch }] }], parseEntities(spec), spec.screens)).toEqual([]);
  });

  it("drops unknown destination routes and keeps valid count metrics", () => {
    const spec = baseSpec();
    const metrics = normalizeMetrics([
      { label: "失效入口", terms: [term()], to: "unknown" },
      { label: "账单数量", terms: [{ entity: "transaction" }] }
    ], parseEntities(spec), spec.screens);
    expect(metrics).toEqual([{ label: "账单数量", terms: [{ entity: "transaction" }] }]);
  });

  const invalidRowFilters: Partial<AppSpecAggregateTerm>[] = [
    { match: { missing: "id" } },
    { match: { account_id: "missing" } },
    { where: { account_id: "fixed" }, match: { account_id: "id" } },
    { month: { field: "amount", from: "name" } },
    { month: { field: "date", from: "balance" } },
    { month: { field: "date", from: "missing" } }
  ];
  it.each(invalidRowFilters)("drops derived fields with invalid row filters: %j", (patch) => {
    const spec = statisticsSpec();
    entity(spec, "account").derived![0].terms[0] = { ...term(), ...patch };
    const normalized = normalizeSpecForCodegen(spec);
    expect(entity(normalized, "account").derived).toEqual([]);
    expect(parseEntities(spec).find((item) => item.name === "account")!.derived).toEqual([]);
  });

  it("allows the implicit system id as the source of a relation match", () => {
    const spec = statisticsSpec();
    const account = entity(spec, "account");
    account.fields = account.fields.filter((item) => item.name !== "id");
    expect(normalizeDerivedFields(account.derived, account, parseEntities(spec))).toEqual(account.derived);
  });

  it("rejects missing or nonnumeric derived and initial fields without adding columns", () => {
    const spec = statisticsSpec();
    const account = entity(spec, "account");
    const original = account.derived![0];
    expect(normalizeDerivedFields([
      { ...original, field: "new_balance" },
      { ...original, field: "name" },
      { ...original, initial: "name" },
      { ...original, initial: "missing" }
    ], account, parseEntities(spec))).toEqual([]);
  });

  it.each([
    { groupBy: "missing", sum: "amount" },
    { groupBy: "category", sum: "type" },
    { groupBy: "category", sum: "amount", splitBy: "missing" }
  ])("drops a chart with invalid field references: %j", (chart) => {
    const spec = baseSpec();
    spec.screens[2].chart = chart;
    expect(normalizeSpecForCodegen(spec).screens[2]).not.toHaveProperty("chart");
  });
});

describe("derived display fields", () => {
  it("keeps DDL and raw entity fields unchanged", () => {
    const original = baseSpec();
    const spec = statisticsSpec();
    const normalized = normalizeSpecForCodegen(spec);
    const sql = (value: AppSpec) => generateCreateTableDDL(value).fullSql.replace(/^-- 生成时间: .*$/m, "");
    expect(sql(normalized)).toBe(sql(original));
    for (const name of ["account", "transaction", "budget"]) {
      expect(entity(normalized, name).fields).toEqual(entity(original, name).fields);
    }
  });

  it("hides computed spent from forms while preserving the editable opening balance and its label", () => {
    const presented = presentEntities(statisticsSpec());
    const account = presented.find((item) => item.name === "account")!;
    const budget = presented.find((item) => item.name === "budget")!;
    expect(account.fields.find((item) => item.name === "balance")).toMatchObject({ label: "初始余额", inForm: true });
    expect(account.derived![0]).toMatchObject({ field: "balance", label: "当前余额", initial: "balance" });
    expect(budget.fields.find((item) => item.name === "spent")).toMatchObject({ label: "已用金额", inForm: false });
    expect(budget.derived![0].label).toBe("预算已用");
  });

  it("edits the initial source field but hides a separate derived target", () => {
    const spec = statisticsSpec();
    const budget = entity(spec, "budget");
    budget.fields.push({ name: "opening_spent", type: "float" });
    budget.derived![0].initial = "opening_spent";
    const presented = presentEntities(spec).find((item) => item.name === "budget")!;
    expect(presented.fields.find((item) => item.name === "spent")!.inForm).toBe(false);
    expect(presented.fields.find((item) => item.name === "opening_spent")!.inForm).toBe(true);
  });
});

describe("financial template statistics", () => {
  function templateSpec(id: string): AppSpec {
    return normalizeSpecForCodegen(getTemplateById(id)!.spec);
  }

  it("shows this month's income and expense, net worth and due reminders on the finance overview", () => {
    const home = templateSpec("finance_tracker").screens.find((screen) => screen.id === "home")!;
    expect(home.metrics!.map((metric) => metric.label)).toEqual(["本月支出", "本月收入", "净资产", "3天内到期提醒"]);
    for (const type of ["income", "expense"]) {
      const metric = home.metrics!.find((item) => item.terms.some((item) => item.where?.type === type))!;
      expect(metric).toMatchObject({ money: true, to: "transaction_list" });
      expect(metric.label).toMatch(type === "income" ? /本月收入/ : /本月支出/);
      expect(metric.terms).toEqual([{ entity: "transaction", sum: "amount", where: { type }, month: { field: "date" } }]);
    }
    const net = home.metrics!.find((metric) => metric.label === "净资产")!;
    expect(net).toMatchObject({ money: true, to: "account_list" });
    expect(net.terms).toEqual([
      { entity: "account", sum: "balance" },
      { entity: "transaction", sum: "amount", where: { type: "income" } },
      { entity: "transaction", sum: "amount", sign: -1, where: { type: "expense" } }
    ]);
    const due = home.metrics!.find((metric) => metric.label === "3天内到期提醒")!;
    expect(due).toEqual({
      label: "3天内到期提醒", to: "reminder_list",
      terms: [{ entity: "reminder", where: { status: "pending" }, dueWithin: { field: "due_date", days: 3 } }]
    });
  });

  it("lists bill reminders by due date with record, finish and roll-forward actions", () => {
    const spec = templateSpec("finance_tracker");
    const list = spec.screens.find((screen) => screen.id === "reminder_list")!;
    expect(list).toMatchObject({ type: "list", entity: "reminder", sort: { field: "due_date", ascending: true } });
    const reminder = presentEntities(spec).find((item) => item.name === "reminder")!;
    expect(isUserDataEntity(reminder)).toBe(true);
    expect(reminder.fields.find((field) => field.name === "due_date")).toMatchObject({ kind: "date", label: "到期日" });
    expect(reminder.statusField).toBe("status");
    const actions = Object.fromEntries(list.actions!.map((action) => [action.label, action]));
    expect(actions["记一笔"]).toMatchObject({ kind: "navigate", to: "add_transaction?amount=$amount&category=$category&note=$title&type=expense" });
    expect(actions["已处理"]).toMatchObject({ values: { status: "done" }, when: { status: "pending", repeat: "none" } });
    expect(actions["已处理，下周再提醒"]).toMatchObject({ values: { due_date: "$nextWeek:due_date" }, when: { status: "pending", repeat: "weekly" } });
    expect(actions["已处理，下月再提醒"]).toMatchObject({ values: { due_date: "$nextMonth:due_date" }, when: { status: "pending", repeat: "monthly" } });
  });

  it("adds income and subtracts expense only for the current account, retaining its opening balance", () => {
    const account = entity(templateSpec("finance_tracker"), "account");
    expect(account.derived).toHaveLength(1);
    const balance = account.derived![0];
    expect(balance).toMatchObject({ field: "balance", initial: "balance", label: "当前余额", money: true });
    expect(balance.terms.map((item) => ({
      entity: item.entity, sum: item.sum, type: item.where?.type, sign: item.sign ?? 1, match: item.match
    }))).toEqual([
      { entity: "transaction", sum: "amount", type: "income", sign: 1, match: { account_id: "id" } },
      { entity: "transaction", sum: "amount", type: "expense", sign: -1, match: { account_id: "id" } },
      { entity: "transaction", sum: "amount", type: "transfer", sign: -1, match: { account_id: "id" } },
      { entity: "transaction", sum: "amount", type: "transfer", sign: 1, match: { to_account_id: "id" } }
    ]);
    const target = presentEntities(templateSpec("finance_tracker"))
      .find((item) => item.name === "transaction")!.fields.find((field) => field.name === "to_account_id");
    expect(target).toMatchObject({ kind: "relation", target: "accounts", inForm: true });
  });

  it("derives budget usage from expense amounts in the same category and YYYY-MM month", () => {
    const budget = entity(templateSpec("finance_tracker"), "budget");
    expect(budget.derived).toHaveLength(2);
    expect(budget.derived![1]).toMatchObject({ field: "remaining", label: "剩余额度", initial: "limit_amount", money: true });
    expect(budget.derived![1].terms).toEqual([{
      entity: "transaction", sum: "amount", sign: -1, where: { type: "expense" },
      match: { category: "category" }, month: { field: "date", from: "month" }
    }]);
    const spent = budget.derived![0];
    expect(spent).toMatchObject({ field: "spent", label: "本月已用", money: true });
    expect(spent.initial).toBeUndefined();
    expect(spent.terms).toHaveLength(1);
    expect(spent.terms[0]).toMatchObject({
      entity: "transaction", sum: "amount", where: { type: "expense" },
      match: { category: "category" }, month: { field: "date", from: "month" }
    });
    expect(spent.terms[0].sign ?? 1).toBe(1);
  });

  it("keeps income and expense separate even when they share a report category", () => {
    const report = templateSpec("finance_tracker").screens.find((screen) => screen.id === "report")!;
    expect(report).toMatchObject({
      entity: "transaction", type: "chart",
      chart: { groupBy: "category", sum: "amount", splitBy: "type", money: true }
    });
    const transaction = entity(templateSpec("finance_tracker"), "transaction");
    expect(transaction.fields.find((field) => field.name === "type")!.options).toEqual(["expense", "income", "transfer"]);
  });

  it("computes the wallet balance from completed top-ups and transfers only, excluding pending rows", () => {
    const balance = templateSpec("payment").screens.find((screen) => screen.id === "balance")!;
    const total = balance.metrics![0];
    expect(total).toMatchObject({ label: "账户余额", money: true, to: "transaction_list" });
    expect(total.terms.map((item) => ({
      entity: item.entity, sum: item.sum, where: item.where, sign: item.sign ?? 1
    })).sort((a, b) => a.where!.type.localeCompare(b.where!.type))).toEqual([
      { entity: "transaction", sum: "amount", where: { type: "expense", status: "completed" }, sign: -1 },
      { entity: "transaction", sum: "amount", where: { type: "topup", status: "completed" }, sign: 1 },
      { entity: "transaction", sum: "amount", where: { type: "transfer", status: "completed" }, sign: -1 },
      { entity: "transaction", sum: "amount", where: { type: "transfer_in", status: "completed" }, sign: 1 }
    ]);
    expect(entity(templateSpec("payment"), "transaction").fields.find((field) => field.name === "status")!.options)
      .toEqual(["completed", "pending", "failed"]);
  });

  it("requires the budget month, edits the opening balance, and keeps calculated usage out of forms", () => {
    const presented = presentEntities(templateSpec("finance_tracker"));
    const account = presented.find((item) => item.name === "account")!;
    const budget = presented.find((item) => item.name === "budget")!;
    expect(account.fields.find((field) => field.name === "balance"))
      .toMatchObject({ label: expect.stringMatching(/^初始余额/), inForm: true });
    expect(budget.fields.find((field) => field.name === "month")).toMatchObject({ required: true, inForm: true });
    expect(budget.fields.find((field) => field.name === "spent")).toMatchObject({ inForm: false });
  });

  it.each([
    ["finance_tracker", ["account", "transaction", "budget", "reminder"]],
    ["payment", ["transaction"]]
  ] as const)("starts %s financial records empty in generated apps", (id, names) => {
    const spec = templateSpec(id);
    const entities = presentEntities(spec);
    const schema = emitAppSchemaDart({ spec, entities });
    const seeds = schema.split("_seed() => {")[1].split("\n    };")[0];
    for (const name of names) {
      const presented = entities.find((item) => item.name === name)!;
      expect(isUserDataEntity(presented)).toBe(true);
      expect(seeds).not.toContain(JSON.stringify(presented.table) + ":");
    }
  });

  it("preserves automatic statistics and catalogue seed data for other templates", () => {
    // 社交的点赞、评论、转发数是派生统计，见 social-flow.test.ts
    // 健身的成就进度也是派生统计
    for (const template of TEMPLATE_LIBRARY.filter((item) => !["finance_tracker", "payment", "social", "photo_share", "fitness"].includes(item.id))) {
      const spec = normalizeSpecForCodegen(template.spec);
      for (const screen of spec.screens) {
        expect(screen.metrics, `${template.id}.${screen.id} metrics`).toBeUndefined();
        expect(screen.chart, `${template.id}.${screen.id} chart`).toBeUndefined();
      }
      expect(parseEntities(spec).every((item) => item.derived === undefined)).toBe(true);
    }
    const spec = templateSpec("ecommerce");
    const entities = presentEntities(spec);
    const product = entities.find((item) => item.name === "product")!;
    expect(isUserDataEntity(product)).toBe(false);
    expect(seedRowsFor(product).length).toBeGreaterThan(0);
    expect(emitAppSchemaDart({ spec, entities }).split("_seed() => {")[1]).toContain(JSON.stringify(product.table) + ":");
  });
});
