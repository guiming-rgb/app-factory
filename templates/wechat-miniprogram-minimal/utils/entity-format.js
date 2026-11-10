const STATUS_LABELS = {
  pending: "待处理", processing: "处理中", in_progress: "进行中", paid: "已支付", unpaid: "待支付",
  shipped: "已发货", completed: "已完成", done: "已完成", todo: "待办", cancelled: "已取消",
  canceled: "已取消", active: "进行中", open: "开放中", closed: "已关闭", draft: "草稿",
  published: "已发布", upcoming: "未开始", live: "进行中", finished: "已结束", success: "成功",
  failed: "失败", confirmed: "已确认", lead: "线索", qualified: "已验证", proposal: "方案中",
  won: "赢单", lost: "输单", submitted: "已投递", reviewing: "筛选中", interview: "面试中",
  rejected: "未通过", hired: "已录用", income: "收入", expense: "支出", transfer: "转账",
  normal: "普通", urgent: "紧急", liked: "已喜欢", matched: "已匹配", passed: "已跳过",
  none: "不重复", weekly: "每周", monthly: "每月",
  cash: "现金", bank: "银行卡", credit: "信用卡", alipay: "支付宝", wechat: "微信",
  topup: "充值", transfer_in: "转入", female: "女", male: "男",
  economy: "经济型", comfort: "舒适型", premium: "高档型", luxury: "豪华型",
  mon: "周一", tue: "周二", wed: "周三", thu: "周四", fri: "周五", sat: "周六", sun: "周日"
};

function statusLabel(raw) {
  return STATUS_LABELS[raw] || String(raw);
}

function pad(number) {
  return number < 10 ? `0${number}` : String(number);
}

function formatDate(value, withTime) {
  if (!withTime && /^\d{4}-\d{2}-\d{2}$/.test(String(value))) return String(value);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return withTime ? `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}` : day;
}

function formatValue(field, value) {
  if (value === null || value === undefined || value === "") return "—";
  switch (field.kind) {
    case "money": {
      const amount = Number(value);
      return Number.isNaN(amount) ? String(value) : `¥${amount.toFixed(2)}`;
    }
    case "decimal": {
      const number = Number(value);
      return Number.isNaN(number) ? String(value) : number.toFixed(2);
    }
    case "rating": {
      const score = Number(value);
      return Number.isNaN(score) ? String(value) : `★ ${score.toFixed(1)}`;
    }
    case "boolean":
      return value === true || value === "true" ? "是" : "否";
    case "date":
      return formatDate(value, false);
    case "dateTime":
      return formatDate(value, true);
    case "choice":
      return statusLabel(value);
    case "json":
    case "gallery":
      return Array.isArray(value) ? value.join("、") : String(value);
    default:
      return String(value);
  }
}

/** 表单输入都是字符串，写库前转成字段类型 */
function parseInput(field, raw) {
  const text = String(raw === undefined || raw === null ? "" : raw).trim();
  if (!text) return null;
  if (field.kind === "integer") {
    const value = parseInt(text, 10);
    return Number.isNaN(value) ? null : value;
  }
  if (field.kind === "decimal" || field.kind === "money" || field.kind === "rating") {
    const value = parseFloat(text);
    return Number.isNaN(value) ? null : value;
  }
  return text;
}

function firstImage(entity, row) {
  const value = entity.imageField ? row[entity.imageField] : null;
  if (Array.isArray(value)) return value[0] || "";
  return value || "";
}

function field(entity, name) {
  return entity.fields.find((item) => item.name === name);
}

/** 列表行的展示数据：WXML 不能调方法，全部在这里算好 */
// 起止时间（课表的上课时间），比如「08:00–09:40」；没填开始时间返回空串
function timeRange(entity, row) {
  const value = (name) => (name && row[name] !== undefined && row[name] !== null ? String(row[name]).trim() : "");
  const start = value(entity.timeStartField);
  if (!start) return "";
  const end = value(entity.timeEndField);
  return end ? `${start}–${end}` : start;
}

function rowView(entity, row, derived = {}) {
  const display = (name) => derived[name] ? derived[name].value : formatValue(field(entity, name), row[name]);
  const parts = [];
  const time = timeRange(entity, row);
  if (time) parts.push(time);
  if (entity.subtitleField && (derived[entity.subtitleField] || row[entity.subtitleField])) {
    const value = derived[entity.subtitleField];
    parts.push(value ? `${value.label} ${value.value}` : display(entity.subtitleField));
  }
  for (const [name, value] of Object.entries(derived)) {
    if (![entity.titleField, entity.priceField, entity.subtitleField].includes(name)) {
      parts.push(`${value.label} ${value.value}`);
    }
  }
  if (entity.dateField && row[entity.dateField] && field(entity, entity.dateField)) {
    parts.push(formatValue(field(entity, entity.dateField), row[entity.dateField]));
  }
  return {
    id: row.id,
    title: derived[entity.titleField] ? derived[entity.titleField].value : row[entity.titleField] || "未命名",
    subtitle: parts.join(" · "),
    image: firstImage(entity, row),
    price: entity.priceField && (derived[entity.priceField] || (row[entity.priceField] !== undefined && row[entity.priceField] !== null))
      ? display(entity.priceField)
      : "",
    priceLabel: entity.priceField && derived[entity.priceField] ? derived[entity.priceField].label : "",
    status: entity.statusField && row[entity.statusField] ? statusLabel(row[entity.statusField]) : ""
  };
}

module.exports = { statusLabel, formatValue, parseInput, firstImage, field, rowView, timeRange };
