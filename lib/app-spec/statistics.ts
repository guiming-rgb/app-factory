import type { AppSpecEntity, AppSpecEntityField } from "./entity-scaffold";
import type {
  AppSpec,
  AppSpecAggregateTerm,
  AppSpecChart,
  AppSpecDerivedField,
  AppSpecMetric
} from "./types";

type ObjectValue = Record<string, unknown>;
const IDENTIFIER = /^[a-z_][a-z0-9_]*$/i;
const NUMBER_TYPES = new Set(["int", "float"]);
const DATE_TYPES = new Set(["date", "datetime"]);
/** 到期统计最多往后看一年 */
const MAX_DUE_DAYS = 366;

function object(value: unknown): ObjectValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as ObjectValue
    : undefined;
}

function onlyKeys(value: ObjectValue, keys: string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && IDENTIFIER.test(value);
}

function entityNamed(entities: readonly AppSpecEntity[], name: unknown): AppSpecEntity | undefined {
  return identifier(name)
    ? entities.find((entity) => entity.name.toLowerCase() === name.toLowerCase())
    : undefined;
}

function field(entity: AppSpecEntity | undefined, name: unknown): AppSpecEntityField | undefined {
  if (!entity || !identifier(name)) return undefined;
  return entity.fields.find((item) => item.name === name)
    ?? (name === "id" ? { name: "id", type: "uuid", primary: true } : undefined);
}

function numericField(entity: AppSpecEntity | undefined, name: unknown): boolean {
  const found = field(entity, name);
  return found !== undefined && NUMBER_TYPES.has(found.type);
}

function stringMap(value: unknown): Record<string, string> | undefined {
  const record = object(value);
  if (!record || Object.entries(record).some(([key, item]) => !identifier(key) || typeof item !== "string")) {
    return undefined;
  }
  return Object.fromEntries(Object.entries(record)) as Record<string, string>;
}

function normalizeTerm(
  value: unknown,
  entities: readonly AppSpecEntity[],
  source?: AppSpecEntity
): AppSpecAggregateTerm | undefined {
  const raw = object(value);
  if (!raw || !onlyKeys(raw, ["entity", "sum", "sign", "where", "match", "month", "dueWithin"])) return undefined;
  const entity = entityNamed(entities, raw.entity);
  if (!entity || (raw.sum !== undefined && !numericField(entity, raw.sum))) return undefined;
  if (raw.sign !== undefined && raw.sign !== 1 && raw.sign !== -1) return undefined;
  const result: AppSpecAggregateTerm = { entity: entity.name };
  if (typeof raw.sum === "string") result.sum = raw.sum;
  if (raw.sign === 1 || raw.sign === -1) result.sign = raw.sign;
  if (raw.where !== undefined) {
    const where = stringMap(raw.where);
    if (!where || Object.keys(where).some((name) => !field(entity, name))) return undefined;
    result.where = where;
  }
  if (raw.match !== undefined) {
    const match = stringMap(raw.match);
    if (!source || !match || Object.entries(match).some(([target, from]) =>
      !field(entity, target) || !field(source, from)
      || (result.where !== undefined && Object.prototype.hasOwnProperty.call(result.where, target)))) return undefined;
    result.match = match;
  }
  if (raw.month !== undefined) {
    const month = object(raw.month);
    if (!month || !onlyKeys(month, ["field", "from"])) return undefined;
    const date = field(entity, month.field);
    if (!date || !DATE_TYPES.has(date.type)) return undefined;
    if (month.from === undefined) {
      // 没有来源行时按设备本地的本月统计，总览的「本月支出」靠它
      result.month = { field: date.name };
    } else {
      const from = field(source, month.from);
      if (!from || from.type !== "string") return undefined;
      result.month = { field: date.name, from: from.name };
    }
  }
  if (raw.dueWithin !== undefined) {
    const due = object(raw.dueWithin);
    if (!due || !onlyKeys(due, ["field", "days"])) return undefined;
    const date = field(entity, due.field);
    const days = due.days;
    if (!date || !DATE_TYPES.has(date.type) || typeof days !== "number" || !Number.isInteger(days)
      || days < 0 || days > MAX_DUE_DAYS) return undefined;
    result.dueWithin = { field: date.name, days };
  }
  return result;
}

function normalizeTerms(
  value: unknown,
  entities: readonly AppSpecEntity[],
  source?: AppSpecEntity
): AppSpecAggregateTerm[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const terms = value.map((term) => normalizeTerm(term, entities, source));
  // 一个无效过滤项必须使整个计算失效，不能继续算剩下的加减项。
  return terms.every((term): term is AppSpecAggregateTerm => term !== undefined) ? terms : undefined;
}

function validLabel(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validMoney(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === "boolean";
}

export function normalizeMetrics(
  value: unknown,
  entities: readonly AppSpecEntity[],
  screens: AppSpec["screens"]
): AppSpecMetric[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): AppSpecMetric[] => {
    const raw = object(item);
    if (!raw || !onlyKeys(raw, ["label", "terms", "money", "to"]) || !validLabel(raw.label) || !validMoney(raw.money)) return [];
    const terms = normalizeTerms(raw.terms, entities);
    if (!terms || (raw.to !== undefined && !screens.some((screen) => screen.id === raw.to))) return [];
    return [{
      label: raw.label.trim(), terms,
      ...(typeof raw.money === "boolean" ? { money: raw.money } : {}),
      ...(typeof raw.to === "string" ? { to: raw.to } : {})
    }];
  });
}

export function normalizeDerivedFields(
  value: unknown,
  source: AppSpecEntity,
  entities: readonly AppSpecEntity[]
): AppSpecDerivedField[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap((item): AppSpecDerivedField[] => {
    const raw = object(item);
    if (!raw || !onlyKeys(raw, ["field", "label", "initial", "terms", "money"])) return [];
    if (!identifier(raw.field) || !numericField(source, raw.field) || seen.has(raw.field)) return [];
    if (!validLabel(raw.label) || !validMoney(raw.money)) return [];
    if (raw.initial !== undefined && !numericField(source, raw.initial)) return [];
    const terms = normalizeTerms(raw.terms, entities, source);
    if (!terms) return [];
    seen.add(raw.field);
    return [{
      field: raw.field, label: raw.label.trim(), terms,
      ...(typeof raw.initial === "string" ? { initial: raw.initial } : {}),
      ...(typeof raw.money === "boolean" ? { money: raw.money } : {})
    }];
  });
}

export function normalizeChart(value: unknown, entity?: AppSpecEntity): AppSpecChart | undefined {
  const raw = object(value);
  if (!raw || !onlyKeys(raw, ["groupBy", "sum", "splitBy", "money"])) return undefined;
  if (!field(entity, raw.groupBy) || !numericField(entity, raw.sum) || !validMoney(raw.money)) return undefined;
  if (raw.splitBy !== undefined && !field(entity, raw.splitBy)) return undefined;
  return {
    groupBy: raw.groupBy as string, sum: raw.sum as string,
    ...(typeof raw.splitBy === "string" ? { splitBy: raw.splitBy } : {}),
    ...(typeof raw.money === "boolean" ? { money: raw.money } : {})
  };
}

/** 仅规范化可选统计元数据，保留实体原字段及其他历史 Spec 属性。 */
export function normalizeStatistics(spec: AppSpec, entities: readonly AppSpecEntity[]): AppSpec {
  return {
    ...spec,
    screens: spec.screens.map((screen) => {
      const result = { ...screen };
      if (screen.metrics !== undefined) result.metrics = normalizeMetrics(screen.metrics, entities, spec.screens);
      if (screen.chart !== undefined) {
        const chart = normalizeChart(screen.chart, entityNamed(entities, screen.entity));
        if (chart) result.chart = chart;
        else delete result.chart;
      }
      return result;
    }),
    ...(spec.entities === undefined ? {} : { entities: spec.entities.map((item) => {
      const raw = object(item);
      if (!raw || raw.derived === undefined) return item;
      const source = entityNamed(entities, raw.name);
      return { ...raw, derived: source ? normalizeDerivedFields(raw.derived, source, entities) : [] };
    }) })
  };
}
