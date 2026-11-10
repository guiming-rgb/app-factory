const store = require("./entity-store");

function pad(value) {
  return value < 10 ? `0${value}` : String(value);
}

/**
 * 周期提醒顺延：$nextWeek:字段 加 7 天，$nextMonth:字段 加一个月（月底按当月最后一天）。
 * 字段为空或不是日期时从今天起算。只有日期的值仍写回 YYYY-MM-DD。
 */
function shiftDate(unit, current) {
  const text = current === null || current === undefined ? "" : String(current).trim();
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const parsed = !day && text ? new Date(text) : null;
  const valid = parsed && !Number.isNaN(parsed.getTime());
  const base = day
    ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]))
    : valid ? parsed : new Date();
  let next;
  if (unit === "nextWeek") {
    next = new Date(base.getFullYear(), base.getMonth(), base.getDate() + 7, base.getHours(), base.getMinutes());
  } else {
    const lastDay = new Date(base.getFullYear(), base.getMonth() + 2, 0).getDate();
    next = new Date(base.getFullYear(), base.getMonth() + 1, Math.min(base.getDate(), lastDay), base.getHours(), base.getMinutes());
  }
  if (valid) return next.toISOString();
  return `${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}`;
}

/** 业务动作，来自 App Spec 的 screens[].actions。逻辑和 Flutter 运行时一致 */
function resolve(value, row) {
  if (typeof value !== "string" || value.charAt(0) !== "$") return value;
  const key = value.slice(1);
  if (key === "now") return new Date().toISOString();
  const shift = /^(nextWeek|nextMonth):(\w+)$/.exec(key);
  if (shift) return shiftDate(shift[1], row[shift[2]]);
  return row[key];
}

function resolveAll(values, row) {
  const out = {};
  Object.keys(values || {}).forEach((key) => {
    out[key] = resolve(values[key], row);
  });
  return out;
}

/** 路由里的 $字段 换成当前记录的值，值要编码，标题里的空格和 & 才不会把路由弄坏 */
function resolveRoute(route, row) {
  return route.replace(/\$(\w+)/g, (_, key) =>
    encodeURIComponent(row[key] === undefined || row[key] === null ? "" : String(row[key])));
}

function isVisible(action, row) {
  const when = action.when || {};
  return Object.keys(when).every((key) => String(row[key]) === when[key]);
}

function confirm(content) {
  return new Promise((resolvePromise) => {
    wx.showModal({
      content,
      success: (res) => resolvePromise(Boolean(res.confirm))
    });
  });
}

/** tabBar 页面只能 switchTab，且不能带参数 */
function open(route, tabPages) {
  const path = route.split("?")[0].replace(/^\//, "");
  if ((tabPages || []).includes(path)) {
    wx.switchTab({ url: `/${path}` });
    return;
  }
  wx.navigateTo({ url: route.charAt(0) === "/" ? route : `/${route}` });
}

async function createRow(action, row) {
  const target = store.byTable(action.target);
  if (!target) throw new Error(`未知的数据表：${action.target}`);
  const values = resolveAll(action.values, row);
  const key = action.mergeOn ? values[action.mergeOn] : "";
  if (action.mergeOn && (key === null || key === undefined || String(key).trim() === "")) {
    // 比如没有作者的内容点「关注作者」：没有对象可记，不能都并成一条空记录
    throw new Error("这条内容缺少关联信息，无法操作");
  }
  if (action.mergeOn) {
    const existing = await store.list(target, { where: { [action.mergeOn]: values[action.mergeOn] }, limit: 1 });
    if (existing.length > 0) {
      if (action.increment) {
        const current = Number(existing[0][action.increment]) || 0;
        await store.update(target, existing[0].id, { [action.increment]: current + 1 });
      }
      return;
    }
  }
  await store.insert(target, values);
}

/** 执行动作，返回 true 表示数据有变化 */
// quiet 时成功不弹提示（滑动卡片自己在页面上显示），失败照样提示
async function run(action, entity, row, tabPages, quiet) {
  if (action.confirm && !(await confirm(action.confirm))) return false;
  try {
    if (action.kind === "create") {
      await createRow(action, row);
    } else if (action.kind === "update") {
      const values = resolveAll(action.values, row);
      if (action.increment) values[action.increment] = (Number(row[action.increment]) || 0) + 1;
      await store.update(entity, row.id, values);
    } else if (action.kind === "delete") {
      await store.remove(entity, row.id);
    }
  } catch (error) {
    wx.showToast({ title: `操作失败：${error.message}`, icon: "none" });
    return false;
  }
  if (action.message && !quiet) wx.showToast({ title: action.message, icon: "success" });
  if (action.route) open(resolveRoute(action.route, row), tabPages);
  return action.kind !== "navigate";
}

module.exports = { run, isVisible, open, shiftDate };
