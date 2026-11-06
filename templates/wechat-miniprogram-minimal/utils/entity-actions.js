const store = require("./entity-store");

/** 业务动作，来自 App Spec 的 screens[].actions。逻辑和 Flutter 运行时一致 */
function resolve(value, row) {
  if (typeof value !== "string" || value.charAt(0) !== "$") return value;
  const key = value.slice(1);
  return key === "now" ? new Date().toISOString() : row[key];
}

function resolveAll(values, row) {
  const out = {};
  Object.keys(values || {}).forEach((key) => {
    out[key] = resolve(values[key], row);
  });
  return out;
}

function resolveRoute(route, row) {
  return route.replace(/\$(\w+)/g, (_, key) => (row[key] === undefined ? "" : row[key]));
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
async function run(action, entity, row, tabPages) {
  if (action.confirm && !(await confirm(action.confirm))) return false;
  try {
    if (action.kind === "create") {
      await createRow(action, row);
    } else if (action.kind === "update") {
      const values = resolveAll(action.values, row);
      if (action.increment) values[action.increment] = (Number(row[action.increment]) || 0) + 1;
      await store.update(entity, row.id, values);
    }
  } catch (error) {
    wx.showToast({ title: `操作失败：${error.message}`, icon: "none" });
    return false;
  }
  if (action.message) wx.showToast({ title: action.message, icon: "success" });
  if (action.route) open(resolveRoute(action.route, row), tabPages);
  return action.kind !== "navigate";
}

module.exports = { run, isVisible, open };
