const store = require("./entity-store");

const MAX_VALUE = Number.MAX_SAFE_INTEGER;
const PAGE_SIZE = 200;

function checked(value) {
  if (!Number.isFinite(value) || Math.abs(value) > MAX_VALUE) throw new Error("统计数值超出安全范围");
  return value;
}

function numeric(value, money) {
  if (value === null || value === undefined || (typeof value === "string" && !value.trim())) return 0;
  if (typeof value !== "number" && typeof value !== "string") throw new Error("统计字段不是有效数字");
  const number = checked(Number(value));
  if (!money) return number;
  const cents = Math.round(Math.abs(number) * 100) * (number < 0 ? -1 : 1);
  if (!Number.isSafeInteger(cents)) throw new Error("金额超出安全范围");
  return cents;
}

function add(total, value, money) {
  const result = checked(total + value);
  if (money && !Number.isSafeInteger(result)) throw new Error("金额超出安全范围");
  return result;
}

function format(total, money) {
  checked(total);
  if (!money) return String(total);
  if (!Number.isSafeInteger(total)) throw new Error("金额超出安全范围");
  const absolute = Math.abs(total);
  return `¥${total < 0 ? "-" : ""}${Math.floor(absolute / 100)}.${String(absolute % 100).padStart(2, "0")}`;
}

function validMonth(value) {
  return typeof value === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

function pad(value) {
  return value < 10 ? `0${value}` : String(value);
}

function dayKey(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 记录日期按本机时区换成 YYYY-MM-DD；只有日期的值原样使用。空值返回 null */
function dateKey(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-(0[1-9]|1[0-2])-\d{2}/.test(value) || Number.isNaN(new Date(value).getTime())) {
    throw new Error("统计日期无效");
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  return dayKey(new Date(value));
}

/** 本机时间的本月 */
function currentMonth(now = new Date()) {
  return dayKey(now).slice(0, 7);
}

/** 今天之后第 days 天 */
function dueLimit(days, now = new Date()) {
  return dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() + days));
}

/** 一次页面加载共享原始表数据；不修改记录，也不跨加载保留缓存。 */
function createScope(dataStore = store) {
  const tables = new Map();

  async function rows(entity) {
    if (!entity || !entity.table) throw new Error("统计实体不存在");
    if (!tables.has(entity.table)) {
      tables.set(entity.table, (async () => {
        const result = [];
        const seen = new Set();
        let offset = 0;
        while (true) {
          const page = await dataStore.list(entity, { orderBy: "id", ascending: true, offset, limit: PAGE_SIZE });
          if (!Array.isArray(page)) throw new Error("统计查询返回了无效数据");
          if (page.length === 0) return result;
          for (const row of page) {
            if (row.id === null || row.id === undefined || seen.has(String(row.id))) {
              throw new Error("统计分页未前进，请刷新重试");
            }
            seen.add(String(row.id));
            result.push(row);
          }
          offset = checked(offset + page.length);
        }
      })());
    }
    return tables.get(entity.table);
  }

  async function total(terms, money, source, initial) {
    let result = numeric(initial, money);
    for (const term of terms) {
      const entity = dataStore.byTable(term.entity);
      if (!entity) throw new Error(`统计实体不存在：${term.entity}`);
      const where = Object.assign({}, term.where || {});
      for (const target of Object.keys(term.match || {})) {
        const value = source && source[term.match[target]];
        if (value === null || value === undefined || value === "") throw new Error("统计关联字段缺失");
        where[target] = value;
      }
      let month = null;
      if (term.month && term.month.from) {
        month = source && source[term.month.from];
        if (!validMonth(month)) throw new Error("预算月份必须为 YYYY-MM");
      } else if (term.month) {
        month = currentMonth();
      }
      const due = term.dueWithin ? dueLimit(term.dueWithin.days) : null;
      for (const row of await rows(entity)) {
        if (!Object.keys(where).every((key) => row[key] !== null && row[key] !== undefined && String(row[key]) === String(where[key]))) continue;
        if (month) {
          const key = dateKey(row[term.month.field]);
          if (!key || key.slice(0, 7) !== month) continue;
        }
        if (due) {
          const key = dateKey(row[term.dueWithin.field]);
          if (!key || key > due) continue;
        }
        const value = term.sum ? numeric(row[term.sum], money) : (money ? 100 : 1);
        result = add(result, value * (term.sign === -1 ? -1 : 1), money);
      }
    }
    return result;
  }

  async function derived(entity, row) {
    const values = {};
    for (const item of entity.derived || []) {
      const amount = await total(item.terms, item.money === true, row, item.initial ? row[item.initial] : 0);
      values[item.field] = { label: item.label, value: format(amount, item.money === true) };
    }
    return values;
  }

  return { rows, total, derived };
}

module.exports = { createScope, numeric, add, format, validMonth, dateKey, currentMonth, dueLimit };
