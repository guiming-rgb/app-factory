/**
 * 真实执行小程序页面逻辑：用模拟的 wx 跑 Page 对象，走打开页面、表单保存、业务动作、结算。
 * wcc 只管模板语法，这里管 JS 逻辑能不能跑通。
 */
import { readFileSync, existsSync } from "fs";
import { createRequire } from "module";
import { join } from "path";

/** Open-Meteo 的真实返回格式：从今天 0 点起 7 天逐小时、7 天逐日，当前时间是本地时间 */
function openMeteoFixture() {
  const pad = (value) => String(value).padStart(2, "0");
  const day = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const hourly = { time: [], temperature_2m: [], precipitation_probability: [], weather_code: [] };
  for (let hour = 0; hour < 7 * 24; hour++) {
    const at = new Date(midnight.getTime() + hour * 3600000);
    hourly.time.push(`${day(at)}T${pad(at.getHours())}:00`);
    hourly.temperature_2m.push(10 + (hour % 12));
    hourly.precipitation_probability.push(hour % 100);
    hourly.weather_code.push([0, 3, 61][hour % 3]);
  }
  const dates = Array.from({ length: 7 }, (_, index) => day(new Date(midnight.getTime() + index * 86400000)));
  const now = new Date();
  return {
    current: {
      time: `${day(now)}T${pad(now.getHours())}:15`, temperature_2m: 18.4, relative_humidity_2m: 61,
      apparent_temperature: 17.2, wind_speed_10m: 9.6, weather_code: 3
    },
    hourly,
    daily: {
      time: dates, temperature_2m_max: dates.map((_, index) => 20 + index),
      temperature_2m_min: dates.map((_, index) => 10 + index), weather_code: dates.map(() => 61),
      precipitation_sum: dates.map(() => 1.2)
    }
  };
}

function installRuntime(appDir) {
  const storage = new Map();
  const nav = [];
  const toasts = [];
  const weatherCalls = [];
  // tabBar 页面只能 switchTab，navigateTo 和 redirectTo 在真机上会失败
  const appJson = JSON.parse(readFileSync(join(appDir, "app.json"), "utf8"));
  const tabs = new Set((appJson.tabBar?.list ?? []).map((tab) => tab.pagePath));
  const misused = [];
  const pushPage = (options) => {
    if (tabs.has(routeTarget(options.url))) misused.push(options.url);
    nav.push(options.url);
  };
  globalThis.wx = {
    getStorageSync: (key) => (storage.has(key) ? JSON.parse(storage.get(key)) : ""),
    setStorageSync: (key, value) => storage.set(key, JSON.stringify(value)),
    removeStorageSync: (key) => storage.delete(key),
    getSystemInfoSync: () => ({ language: "zh_CN" }),
    showToast: (options) => toasts.push(options.title),
    showModal: (options) => options.success?.({ confirm: true }),
    setNavigationBarTitle: () => {},
    stopPullDownRefresh: () => {},
    navigateTo: pushPage,
    redirectTo: pushPage,
    switchTab: (options) => nav.push(options.url),
    navigateBack: () => nav.push("back"),
    // 只放行天气接口，返回真实格式的数据；业务数据在本机模式不应该走网络
    request: (options) => {
      if (String(options.url || "").startsWith("https://api.open-meteo.com/")) {
        weatherCalls.push(options.url);
        options.success?.({ statusCode: 200, data: openMeteoFixture() });
        return;
      }
      throw new Error("本机模式不应该发网络请求");
    },
  };
  globalThis.getApp = () => ({ globalData: { supabaseUrl: "", supabaseAnonKey: "" } });
  let captured = null;
  globalThis.Page = (options) => {
    captured = options;
  };
  const load = createRequire(join(appDir, "app.js"));
  return { load, nav, misused, toasts, weatherCalls, take: () => captured };
}

/** 把 Page 配置变成可调用的实例，setData 支持 a[0].b 路径 */
function instantiate(options) {
  const page = { ...options, data: JSON.parse(JSON.stringify(options.data ?? {})) };
  page.setData = (patch) => {
    for (const [path, value] of Object.entries(patch)) {
      const keys = path.replace(/\]/g, "").split(/[.[]/);
      let cursor = page.data;
      keys.slice(0, -1).forEach((key) => {
        cursor = cursor[key];
      });
      cursor[keys.at(-1)] = value;
    }
  };
  return page;
}

function event(dataset = {}, value) {
  return { currentTarget: { dataset }, detail: { value } };
}

function routeTarget(url) {
  return url.replace(/^\//, "").split("?")[0];
}

async function checkStatisticsHelpers(statistics, errors) {
  const entity = { table: "statistics_probe" };
  const data = Array.from({ length: 1001 }, (_, index) => ({ id: String(index).padStart(4, "0"), amount: "0.01" }));
  let calls = 0;
  const scope = statistics.createScope({
    byTable: () => entity,
    async list(_entity, options) {
      calls += 1;
      if (options.orderBy !== "id" || options.ascending !== true) throw new Error("统计分页未按 id 稳定排序");
      return data.slice(options.offset, options.offset + 37);
    }
  });
  const terms = [{ entity: entity.table, sum: "amount" }];
  const amount = await scope.total(terms, true);
  if (statistics.format(amount, true) !== "¥10.01") errors.push("统计短页或超过1000条时金额错误");
  const before = calls;
  await scope.total(terms, true);
  if (calls !== before) errors.push("同次页面统计没有复用表缓存");

  const rejects = async (label, operation) => {
    try { await operation(); errors.push(`统计未拒绝${label}`); } catch { /* 预期拒绝 */ }
  };
  const onePage = (rows) => statistics.createScope({
    byTable: () => entity,
    list: async (_entity, options) => options.offset === 0 ? rows : []
  });
  await rejects("查询失败", () => statistics.createScope({ byTable: () => entity, list: async () => { throw new Error("查询失败"); } }).total(terms, true));
  await rejects("重复分页", () => statistics.createScope({ byTable: () => entity, list: async () => [{ id: "same", amount: 1 }] }).total(terms, true));
  await rejects("非法数字", () => onePage([{ id: "bad", amount: "not-a-number" }]).total(terms, true));
  await rejects("金额溢出", () => onePage([{ id: "large", amount: Number.MAX_SAFE_INTEGER }]).total(terms, true));
  await rejects("累计溢出", () => onePage([{ id: "a", amount: 60000000000000 }, { id: "b", amount: 60000000000000 }]).total(terms, true));
  await rejects("无效初始值", () => onePage([]).total(terms, true, {}, Infinity));
  await rejects("无效月份", () => onePage([]).total([{ ...terms[0], month: { field: "date", from: "month" } }], true, { month: "2026-13" }));
  await rejects("缺失关联", () => onePage([]).total([{ ...terms[0], match: { account_id: "id" } }], true, {}));
  const nullSum = await onePage([{ id: "null", amount: null }, { id: "a", amount: 0.1 }, { id: "b", amount: 0.2 }]).total(terms, true);
  if (statistics.format(nullSum, true) !== "¥0.30") errors.push("统计未正确处理空值或分单位金额");
}

function dayKey(date) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 本月和到期统计跟着今天走：用相对今天的日期造数据，换哪天跑都成立 */
async function checkTimeFilters(statistics, spec, errors) {
  const now = new Date();
  for (const screen of spec.screens) {
    for (const metric of screen.metrics || []) {
      for (const term of metric.terms) {
        if (!(term.month && !term.month.from) && !term.dueWithin) continue;
        const base = Object.assign({}, term.where || {}, term.sum ? { [term.sum]: 1 } : {});
        const rows = term.dueWithin
          ? [0, term.dueWithin.days, term.dueWithin.days + 1, -1].map((days, index) => Object.assign({
            id: `due${index}`,
            [term.dueWithin.field]: dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() + days))
          }, base))
          : [
            Object.assign({ id: "now", [term.month.field]: now.toISOString() }, base),
            Object.assign({ id: "old", [term.month.field]: dayKey(new Date(now.getTime() - 40 * 86400000)) }, base)
          ];
        rows.push(Object.assign({ id: "empty" }, base));
        const probe = { table: "time_probe" };
        const scope = statistics.createScope({
          byTable: () => probe,
          list: async (_entity, options) => rows.slice(options.offset, options.offset + options.limit)
        });
        const total = await scope.total([Object.assign({}, term, { entity: probe.table })], false);
        const expected = term.dueWithin ? 3 : 1;
        if (total !== expected) errors.push(`${screen.id}「${metric.label}」时间过滤错误：${total}，应为 ${expected}`);
      }
    }
  }
}

const DATE_SHIFT = /^\$(nextWeek|nextMonth):(\w+)$/;

export async function runWechatFlows(appDir) {
  const errors = [];
  const appJson = JSON.parse(readFileSync(join(appDir, "app.json"), "utf8"));
  const spec = JSON.parse(readFileSync(join(appDir, "app_spec.json"), "utf8"));
  const runtime = installRuntime(appDir);
  const schema = runtime.load("./generated/app_schema.js");
  const store = runtime.load("./utils/entity-store.js");

  const open = async (pagePath, query = {}) => {
    runtime.load(`./${pagePath}.js`);
    const page = instantiate(runtime.take());
    await page.onLoad?.(query);
    await page.onShow?.();
    return page;
  };

  const checkNav = (label) => {
    for (const url of runtime.nav) {
      if (url === "back") continue;
      const target = routeTarget(url);
      if (!appJson.pages.includes(target)) errors.push(`${label} 跳到未注册页面：${target}`);
    }
    runtime.nav.length = 0;
    for (const url of runtime.misused.splice(0)) {
      errors.push(`${label} 用 navigateTo 或 redirectTo 打开 tabBar 页面：${url}`);
    }
  };

  // 打开每个页面。require 有缓存，Page 只在首次加载时注册，要清掉
  const req = createRequire(join(appDir, "app.js"));
  const reload = async (pagePath, query) => {
    const file = req.resolve(`./${pagePath}.js`);
    delete req.cache[file];
    delete runtime.load.cache?.[file];
    return open(pagePath, query);
  };

  const firstId = async (entity) => {
    const rows = await store.list(entity, { limit: 1 });
    if (rows.length > 0) return rows[0].id;
    return (await store.insert(entity, { [entity.titleField]: "流程测试" })).id;
  };

  for (const pagePath of appJson.pages) {
    if (!existsSync(join(appDir, `${pagePath}.js`))) {
      errors.push(`${pagePath} 没有页面文件`);
      continue;
    }
    if (/entity-(list|detail|form|chat)|login|register/.test(pagePath)) continue;
    const screen = spec.screens.find((s) => pagePath.endsWith(`/${s.id}`));
    try {
      const key = screen?.entity?.toLowerCase();
      const entity = key ? schema.entities[key] : undefined;
      const query = screen?.type === "detail" && entity ? { id: await firstId(entity) } : {};
      const page = await reload(pagePath, query);
      if (page.data.error) errors.push(`${pagePath} 加载失败：${page.data.error}`);
    } catch (error) {
      errors.push(`${pagePath} 打开时抛错：${error.message}`);
    }
  }

  // 天气：今日页用真实接口，显示 24 小时和 7 天，切换城市按该城市坐标重新查
  for (const pagePath of appJson.pages) {
    const file = join(appDir, `${pagePath}.js`);
    if (!existsSync(file) || !readFileSync(file, "utf8").includes("weatherPage")) continue;
    try {
      runtime.weatherCalls.length = 0;
      const page = await reload(pagePath, {});
      const forecast = page.data.forecast;
      if (page.data.error || !forecast) errors.push(`${pagePath} 天气没有加载出来：${page.data.error}`);
      else {
        if (forecast.hours.length !== 24 || forecast.days.length !== 7) errors.push(`${pagePath} 逐小时或 7 天预报条数不对`);
        if (forecast.temp !== 18 || forecast.label !== "多云" || forecast.days[0].weekday !== "今天") errors.push(`${pagePath} 当前天气解析错误`);
        const cityEntity = Object.values(schema.entities).find((entity) => entity.fields.some((field) => field.name === "latitude"));
        const cities = (await store.list(cityEntity, { limit: 50, orderBy: "name", ascending: true }))
          .filter((row) => row.latitude !== null && row.latitude !== undefined && row.latitude !== "" && Number.isFinite(Number(row.latitude)));
        const second = cities[1];
        if (page.data.cities.length < 2 || !second) errors.push(`${pagePath} 没有可切换的城市`);
        else {
          await page.onPickCity(event({}, 1));
          const last = runtime.weatherCalls.at(-1) || "";
          if (!last.includes(`latitude=${second.latitude}`) || !last.includes(`longitude=${second.longitude}`)) {
            errors.push(`${pagePath} 切换城市后没有按该城市坐标查天气`);
          }
        }
      }
    } catch (error) {
      errors.push(`${pagePath} 天气流程抛错：${error.message}`);
    }
  }

  const paymentScreen = spec.screens.find((s) => s.type === "payment");
  const paymentPath = paymentScreen && appJson.pages.find((p) => p.endsWith(`/${paymentScreen.id}`));
  if (paymentPath) {
    try {
      const page = await reload(paymentPath, {});
      if (page.onAmountInput) {
        for (const invalid of [
          { label: "Infinity", value: "Infinity" },
          { label: "超长数字串", value: "9".repeat(400) },
        ]) {
          const beforeInvalid = await store.count(page.order);
          page.onAmountInput(event({}, invalid.value));
          await page.onSubmit();
          if (!page.data.error) errors.push(`金额下单未拒绝${invalid.label}`);
          if ((await store.count(page.order)) !== beforeInvalid) errors.push(`非法金额${invalid.label}写入了订单`);
        }
        const before = await store.count(page.order);
        page.onAmountInput(event({}, "12.5"));
        await page.onSubmit();
        if (page.data.error) errors.push(`金额下单失败：${page.data.error}`);
        if ((await store.count(page.order)) !== before + 1) errors.push("金额下单没有写入订单");
        checkNav("金额下单后");
      }
    } catch (error) {
      errors.push(`金额下单抛错：${error.message}`);
    }
  }

  const chatScreen = spec.screens.find((s) => s.type === "chat");
  if (chatScreen) {
    const chatPage = "pages/entity-chat/entity-chat";
    if (!appJson.pages.includes(chatPage)) errors.push("有聊天屏幕但没有注册聊天页");
    try {
      const room = await store.insert(schema.entities.chat_room, { name: "流程测试" });
      const rooms = await reload(appJson.pages.find((p) => p.endsWith(`/${chatScreen.id}`)), {});
      rooms.onTapRow({ currentTarget: { dataset: { id: room.id } } });
      checkNav("聊天列表");
      const page = await reload(chatPage, { id: room.id, name: "%E6%B5%81%E7%A8%8B" });
      page.onDraft(event({}, "你好"));
      await page.onSend();
      if (page.data.messages.length !== 1 || !page.data.messages[0].mine) {
        errors.push("聊天发送后没有显示消息");
      }
      const stored = await store.get(schema.entities.chat_room, room.id);
      if (stored.last_message !== "你好") errors.push("聊天列表的最新消息没有更新");
      page.onUnload();
    } catch (error) {
      errors.push(`聊天流程抛错：${error.message}`);
    }
  }

  for (const screen of spec.screens) {
    const key = screen.entity?.toLowerCase();
    const entity = key ? schema.entities[key] : undefined;
    if (!entity) continue;
    const pagePath = appJson.pages.find((p) => p.endsWith(`/${screen.id}`));
    if (!pagePath) continue;
    try {
      if (screen.type === "form") {
        const before = await store.count(entity);
        const page = await reload(pagePath, {});
        const monthFields = new Set((entity.derived || []).flatMap((item) => item.terms.filter((term) => term.month && term.month.from).map((term) => term.month.from)));
        for (const field of entity.fields) {
          if (!field.inForm) continue;
          const text = monthFields.has(field.name) ? "2026-11" : (["text", "longText"].includes(field.kind) ? "流程测试" : "");
          const number = ["integer", "decimal", "money", "rating"].includes(field.kind) ? "1" : "";
          if (text || number) page.onInput(event({ name: field.name }, text || number));
        }
        await page.onSubmit();
        if (page.data.error) errors.push(`${screen.id} 表单保存失败：${page.data.error}`);
        if ((await store.count(entity)) !== before + 1) errors.push(`${screen.id} 表单没有写入数据`);
        checkNav(`${screen.id} 保存后`);
      }

      // 滑动卡片的动作在下面「滑动卡片」里查
      for (const [index, action] of (screen.type === "swipe" ? [] : screen.actions ?? []).entries()) {
        const row = action.when
          ? await store.insert(entity, { [entity.titleField]: "流程测试", ...action.when })
          : { id: await firstId(entity) };
        const page = await reload(pagePath, screen.type === "detail" ? { id: row.id } : {});
        runtime.toasts.length = 0;
        const before = await store.count(entity);
        if (screen.type === "detail") {
          await page.onTapAction(event({ index }));
        } else {
          await page.onTapRowAction(event({ id: row.id, index }));
        }
        const failure = runtime.toasts.find((text) => String(text).startsWith("操作失败"));
        if (failure) errors.push(`${screen.id} 动作「${action.label}」：${failure}`);
        if (action.kind === "delete" && (await store.count(entity)) !== before - 1) {
          errors.push(`${screen.id} 动作「${action.label}」没有删掉记录`);
        }
        checkNav(`${screen.id} 动作「${action.label}」`);
      }

      // 「关注」这类范围列表：没关注时为空，关注了一个人只出现他的内容
      if (screen.within && screen.type === "list") {
        const source = schema.entities[screen.within.entity.toLowerCase()];
        const rows = await store.list(entity, { limit: 100 });
        const picked = rows.find((row) => row[screen.within.field] != null);
        const other = rows.find((row) => row[screen.within.field] != null && row[screen.within.field] !== picked?.[screen.within.field]);
        for (const row of await store.list(source, { limit: 1000 })) await store.remove(source, row.id);
        const empty = await reload(pagePath, {});
        if (empty.data.rows.length !== 0) errors.push(`${screen.id} 没关注任何人时列表不是空的`);
        await store.insert(source, { [screen.within.value]: picked[screen.within.field] });
        const scoped = await reload(pagePath, {});
        const ids = scoped.data.rows.map((row) => row.id);
        if (!ids.includes(picked.id) || (other && ids.includes(other.id))) errors.push(`${screen.id} 没有只显示关注对象的内容`);
      }

      // 滑动卡片：右滑、点 ✕ 各执行一次动作并换下一张；处理过的不再出现；筛选只剩这一类
      if (screen.type === "swipe") {
        const source = readFileSync(join(appDir, `${pagePath}.js`), "utf8");
        const config = JSON.parse(source.slice(source.indexOf("swipePage(") + "swipePage(".length, source.lastIndexOf("}") + 1));
        const target = (action) => (action && action.kind === "create" && action.target ? store.byTable(action.target) : null);
        const liked = target(config.right);
        const passed = target(config.left);
        const count = async (table) => (table ? store.count(table) : 0);
        const page = await reload(pagePath, {});
        const first = page.data.card;
        if (!first || !page.data.next) {
          errors.push(`${screen.id} 滑动卡片不够两张，验证不了`);
        } else {
          runtime.toasts.length = 0;
          const likedBefore = await count(liked);
          page.onTouchStart({ touches: [{ clientX: 10 }] });
          page.onTouchMove({ touches: [{ clientX: 210 }] });
          await page.onTouchEnd();
          const second = page.data.card;
          if (!second || second.id === first.id) errors.push(`${screen.id} 右滑后没有换下一张`);
          if (liked && (await count(liked)) !== likedBefore + 1) errors.push(`${screen.id} 右滑没有执行「${config.right.label}」`);
          if (config.right && config.right.message && page.data.hint !== config.right.message) {
            errors.push(`${screen.id} 右滑后按钮下面没有显示「${config.right.message}」`);
          }
          const passedBefore = await count(passed);
          await page.onTapLeft();
          const third = page.data.card;
          if (second && (!third || third.id === second.id)) errors.push(`${screen.id} 点 ✕ 后没有换下一张`);
          if (passed && (await count(passed)) !== passedBefore + 1) errors.push(`${screen.id} 点 ✕ 没有执行「${config.left.label}」`);
          const failure = runtime.toasts.find((text) => String(text).startsWith("操作失败"));
          if (failure) errors.push(`${screen.id} 滑动卡片：${failure}`);
          if (config.without && (liked || passed)) {
            const again = await reload(pagePath, {});
            const ids = again.cards.map((row) => String(row.id));
            if (ids.includes(String(first.id)) || (second && ids.includes(String(second.id)))) {
              errors.push(`${screen.id} 喜欢过、跳过的又出现了`);
            }
          }
        }
        if (screen.filters && screen.filters.length > 0) {
          const name = screen.filters[0];
          const fresh = await reload(pagePath, {});
          const values = [...new Set(fresh.cards.map((row) => row[name]).filter((value) => value !== null && value !== undefined))];
          if (values.length < 2) errors.push(`${screen.id} 筛选前只有一类，验证不了筛选`);
          else {
            await fresh.onTapFilter(event({ name, value: values[1] }));
            if (fresh.cards.length === 0 || fresh.cards.some((row) => String(row[name]) !== String(values[1]))) {
              errors.push(`${screen.id} 筛选后混入了别的类`);
            }
            await fresh.onTapFilter(event({ name, value: values[1] }));
            if (!fresh.cards.some((row) => String(row[name]) === String(values[0]))) errors.push(`${screen.id} 取消筛选后没有恢复`);
          }
        }
      }

      // 看板（比如周视图课表）：列按选项顺序，列内按排序字段，卡片显示起止时间
      if (screen.type === "kanban") {
        const source = readFileSync(join(appDir, `${pagePath}.js`), "utf8");
        const config = JSON.parse(source.slice(source.indexOf("groupedPage(") + "groupedPage(".length, source.lastIndexOf("}") + 1));
        const order = config.columns || [];
        const sort = screen.sort;
        if (sort && (config.orderBy !== sort.field || Boolean(config.ascending) !== Boolean(sort.ascending))) {
          errors.push(`${screen.id} 看板没有按 ${sort.field} 排序`);
        }
        // 同一列插三条乱序记录（中、早、晚），页面要排成早、中、晚
        const kind = sort ? (entity.fields.find((item) => item.name === sort.field) || {}).kind : undefined;
        const numeric = ["integer", "decimal", "money", "rating"].includes(kind);
        const titles = ["排序早", "排序中", "排序晚"];
        const timed = Boolean(sort && entity.timeStartField === sort.field && entity.timeEndField);
        const probes = [];
        if (sort && order.length > 0 && (numeric || kind === "text")) {
          const values = numeric ? [10, 50, 90] : ["07:00", "12:00", "21:00"];
          const ends = ["08:00", "13:00", "22:00"];
          // 页面先按 id 取数：id 顺序和期望顺序正好相反，不排序就一定排错
          const position = (index) => (sort.ascending ? index : 2 - index);
          for (const index of [1, 0, 2]) {
            const row = {
              id: `zz-sort-probe-${2 - position(index)}`,
              [entity.titleField]: titles[index], [sort.field]: values[index], [config.groupField]: order[0]
            };
            if (timed) row[entity.timeEndField] = ends[index];
            probes.push(await store.insert(entity, row));
          }
        }
        const page = await reload(pagePath, {});
        const raws = page.data.groups.map((group) => group.raw);
        const ranks = raws.map((raw) => order.indexOf(raw)).filter((index) => index >= 0);
        if (order.length > 0 && ranks.some((rank, index) => index > 0 && rank < ranks[index - 1])) {
          errors.push(`${screen.id} 看板列没有按选项顺序排：${raws.join(",")}`);
        }
        if (probes.length > 0) {
          const expected = sort.ascending ? titles : [...titles].reverse();
          const column = page.data.groups.find((group) => group.raw === order[0]);
          const shown = column ? column.rows.map((row) => row.title).filter((title) => titles.includes(title)) : [];
          if (shown.join(",") !== expected.join(",")) errors.push(`${screen.id} 列内没有按${sort.field}排序：${shown.join(",")}`);
          const early = column && column.rows.find((row) => row.title === "排序早");
          if (timed && !String((early && early.subtitle) || "").includes("07:00–08:00")) {
            errors.push(`${screen.id} 卡片没有显示起止时间：${early ? early.subtitle : "找不到这条"}`);
          }
          for (const row of probes) await store.remove(entity, row.id);
        }
      }

      // 筛选：点一个选项只看这类，再点一次恢复
      if (screen.filters && screen.filters.length > 0 && (screen.type === "list" || screen.type === "card_grid")) {
        const name = screen.filters[0];
        const page = await reload(pagePath, {});
        const values = [...new Set(page.rawRows.map((row) => row[name]).filter((value) => value !== null && value !== undefined))];
        if (values.length < 2) errors.push(`${screen.id} 筛选前只有一类，验证不了筛选`);
        else {
          await page.onTapFilter(event({ name, value: values[1] }));
          if (page.rawRows.length === 0 || page.rawRows.some((row) => String(row[name]) !== String(values[1]))) {
            errors.push(`${screen.id} 筛选后混入了别的类`);
          }
          await page.onTapFilter(event({ name, value: values[1] }));
          if (!page.rawRows.some((row) => String(row[name]) === String(values[0]))) errors.push(`${screen.id} 取消筛选后没有恢复`);
        }
      }

      // 周期提醒顺延：1 月 31 日加一周是 2 月 7 日，加一个月落到 2 月最后一天
      for (const [index, action] of (screen.actions ?? []).entries()) {
        if (action.kind !== "update") continue;
        for (const [field, value] of Object.entries(action.values || {})) {
          const shift = typeof value === "string" ? DATE_SHIFT.exec(value) : null;
          if (!shift) continue;
          const row = await store.insert(entity, { [entity.titleField]: "顺延测试", ...(action.when || {}), [shift[2]]: "2026-01-31" });
          const page = await reload(pagePath, screen.type === "detail" ? { id: row.id } : {});
          if (screen.type === "detail") await page.onTapAction(event({ index }));
          else await page.onTapRowAction(event({ id: row.id, index }));
          const expected = shift[1] === "nextWeek" ? "2026-02-07" : "2026-02-28";
          const stored = (await store.get(entity, row.id))[field];
          if (stored !== expected) errors.push(`${screen.id} 动作「${action.label}」顺延后是 ${stored}，应为 ${expected}`);
          checkNav(`${screen.id} 顺延「${action.label}」`);
        }
      }
    } catch (error) {
      errors.push(`${screen.id} 流程抛错：${error.message}`);
    }
  }

  const checkout = spec.screens.find((s) => s.type === "payment");
  const cartKey = Object.keys(schema.entities).find((k) => /cart|basket/.test(k));
  const orderKey = Object.keys(schema.entities).find((k) => /order/.test(k));
  if (checkout && cartKey && orderKey) {
    const pagePath = appJson.pages.find((p) => p.endsWith(`/${checkout.id}`));
    const source = readFileSync(join(appDir, `${pagePath}.js`), "utf8");
    if (source.includes("checkoutPage")) {
      try {
        const cart = schema.entities[cartKey];
        const order = schema.entities[orderKey];
        for (const row of await store.list(cart, { limit: 1000 })) await store.remove(cart, row.id);
        await store.insert(cart, { [cart.titleField]: "流程测试商品", [cart.priceField]: 19.9, qty: 2 });
        const before = await store.count(order);
        const page = await reload(pagePath, {});
        if (page.data.total !== "39.80") errors.push(`结算金额错误：${page.data.total}`);
        page.onAddressInput(event({}, "测试地址"));
        await page.onSubmit();
        if (page.data.error) errors.push(`结算失败：${page.data.error}`);
        if ((await store.count(order)) !== before + 1) errors.push("结算没有生成订单");
        if ((await store.count(cart)) !== 0) errors.push("结算后购物车没有清空");
        checkNav("结算后");

        // 结算用券：自动选最优、能取消、过期和不够门槛的不出现、用过的不能再用
        if (page.couponConfig) {
          const config = page.couponConfig;
          const couponEntity = store.byTable(config.table);
          for (const row of await store.list(couponEntity, { limit: 1000 })) await store.remove(couponEntity, row.id);
          const make = (title, discount, minimum, days) => store.insert(couponEntity, Object.assign(
            { [couponEntity.titleField]: title, [config.discountField]: discount },
            config.minField ? { [config.minField]: minimum } : {},
            config.expireField ? { [config.expireField]: new Date(Date.now() + days * 86400000).toISOString() } : {}
          ));
          if (config.expireField) await make("已过期券", 20, 0, -1);
          if (config.minField) await make("门槛太高", 15, 100, 7);
          const usable = await make("满30减10", 10, 30, 7);
          await store.insert(cart, { [cart.titleField]: "优惠测试商品", [cart.priceField]: 19.9, qty: 2 });
          const couponPage = await reload(pagePath, {});
          if (couponPage.data.total !== "29.80" || couponPage.data.discount !== "10.00") {
            errors.push(`优惠券没有自动抵扣：合计 ${couponPage.data.total}`);
          }
          if (couponPage.data.couponLabels.some((label) => /已过期券|门槛太高/.test(label))) errors.push("不可用的优惠券出现在结算页");
          couponPage.onPickCoupon(event({}, 0));
          if (couponPage.data.total !== "39.80") errors.push("不使用优惠券后金额没有恢复");
          couponPage.onPickCoupon(event({}, 1));
          couponPage.onAddressInput(event({}, "测试地址"));
          const beforeCoupon = await store.count(order);
          await couponPage.onSubmit();
          const created = (await store.list(order, { limit: 1000 }))
            .find((row) => String(row[config.orderCouponField]) === String(usable.id));
          if ((await store.count(order)) !== beforeCoupon + 1 || !created
            || Number(created[order.priceField]) !== 29.8 || Number(created[config.orderDiscountField]) !== 10) {
            errors.push("用券订单的金额或券记录不对");
          }
          await store.insert(cart, { [cart.titleField]: "优惠测试商品", [cart.priceField]: 19.9, qty: 2 });
          const again = await reload(pagePath, {});
          if (again.data.total !== "39.80" || again.data.couponLabels.length > 1) errors.push("同一张优惠券可以重复使用");
          for (const row of await store.list(cart, { limit: 1000 })) await store.remove(cart, row.id);
          checkNav("优惠券结算后");
        }
      } catch (error) {
        errors.push(`结算流程抛错：${error.message}`);
      }
    }
  }

  if (spec.screens.some((screen) => screen.metrics !== undefined || screen.chart !== undefined)
    || Object.values(schema.entities).some((entity) => entity.derived && entity.derived.length > 0)) {
    try {
      await checkStatisticsHelpers(runtime.load("./utils/entity-statistics"), errors);
      await checkTimeFilters(runtime.load("./utils/entity-statistics"), spec, errors);
    } catch (error) {
      errors.push(`统计边界验证失败：${error.message}`);
    }
  }

  // 发布动态、照片时系统自动署名：没设昵称是「我」，设了用昵称；「我的」页显示昵称
  const signed = Object.values(schema.entities).find((entity) => !entity.readOnly && entity.fields.some((field) => field.name === "author_name"));
  if (signed) {
    try {
      const nicknames = runtime.load("./utils/nicknames");
      const first = await store.insert(signed, { [signed.titleField]: "未设昵称" });
      if (first.author_name !== "我") errors.push("没设昵称时发布没有署名「我」");
      await nicknames.save("小明");
      const second = await store.insert(signed, { [signed.titleField]: "设了昵称" });
      if (second.author_name !== "小明") errors.push("发布没有自动署名昵称");
      const profile = await reload("pages/profile/profile", {});
      if (profile.data.nickname !== "小明") errors.push("「我的」页没有显示昵称");
      if (signed.fields.find((field) => field.name === "author_name").inForm) errors.push("署名字段还让用户自己填");
    } catch (error) {
      errors.push(`署名流程抛错：${error.message}`);
    }
  }

  const financeHome = spec.screens.find((screen) => screen.metrics && screen.metrics.some((metric) =>
    metric.terms.some((term) => term.entity === "transaction" && term.where && term.where.type === "expense")));
  if (financeHome && schema.entities.transaction && schema.entities.account && schema.entities.budget) {
    try {
      const statistics = runtime.load("./utils/entity-statistics");
      const transaction = schema.entities.transaction;
      const accountEntity = schema.entities.account;
      const budgetEntity = schema.entities.budget;
      for (const entity of [transaction, accountEntity, budgetEntity]) {
        for (const row of await statistics.createScope().rows(entity)) await store.remove(entity, row.id);
      }
      // 总览统计本月：本月记三笔、上月记一笔，换哪天跑都成立
      const today = new Date();
      const month = dayKey(today).slice(0, 7);
      const lastMonth = dayKey(new Date(today.getFullYear(), today.getMonth() - 1, 6));
      const account = await store.insert(accountEntity, { name: "统计账户", balance: 100 });
      const budget = await store.insert(budgetEntity, { category: "统计分类", limit_amount: 200, spent: 0, month });
      const form = async (entity, values, id) => {
        const page = await reload(entity.formPage || "pages/entity-form/entity-form", { table: entity.table, ...(id ? { id } : {}) });
        for (const [name, value] of Object.entries(values)) page.onInput(event({ name }, value));
        await page.onSubmit();
        if (page.data.error) throw new Error(page.data.error);
      };
      await form(transaction, { account_id: account.id, amount: "12.34", type: "expense", category: "统计分类", date: `${month}-01` });
      await form(transaction, { account_id: account.id, amount: "50", type: "income", category: "统计分类", date: `${month}-01` });
      await form(transaction, { account_id: account.id, amount: "7", type: "expense", category: "其他分类", date: `${month}-01` });
      await form(transaction, { account_id: account.id, amount: "20", type: "expense", category: "统计分类", date: lastMonth });
      const rows = await statistics.createScope().rows(transaction);
      const expense = rows.find((row) => row.type === "expense" && Number(row.amount) === 12.34);
      const homePath = financeHome.id === "home" ? "pages/index/index" : appJson.pages.find((path) => path.endsWith(`/${financeHome.id}`));
      const expenseMetric = financeHome.metrics.find((metric) => metric.terms.some((term) => term.where && term.where.type === "expense"));
      const incomeMetric = financeHome.metrics.find((metric) => metric.terms.some((term) => term.where && term.where.type === "income"));
      const verify = async (label, expenseAmount, balance, spent) => {
        const home = await reload(homePath, {});
        if (home.data.error) throw new Error(home.data.error);
        const metric = (name) => home.data.metrics.find((item) => item.label === name)?.value;
        if (metric(expenseMetric.label) !== expenseAmount || (incomeMetric && metric(incomeMetric.label) !== "¥50.00")) errors.push(`${label}总览收支错误`);
        if (accountEntity.derived && accountEntity.derived.length > 0) {
          const detail = await reload("pages/entity-detail/entity-detail", { table: accountEntity.table, id: account.id });
          if (detail.data.error || detail.data.view.price !== balance || detail.data.view.priceLabel !== accountEntity.derived[0].label) errors.push(`${label}账户派生余额错误`);
          if (Number(detail.row.balance) !== 100) errors.push("账户详情动作使用了派生后的数据");
          if (Number((await store.get(accountEntity, account.id)).balance) !== 100) errors.push("账户派生余额写回了初始余额");
          const list = await reload(accountEntity.listPage || "pages/entity-list/entity-list", { table: accountEntity.table });
          if (Number(list.rawRows.find((row) => row.id === account.id)?.balance) !== 100
            || list.data.rows.find((row) => row.id === account.id)?.price !== balance) errors.push("账户列表混用了派生展示和原始记录");
          const edit = await reload("pages/entity-form/entity-form", { table: accountEntity.table, id: account.id });
          if (Number(edit.values.balance) !== 100) errors.push("账户表单错误地编辑派生余额");
        }
        if (budgetEntity.derived && budgetEntity.derived.length > 0) {
          const detail = await reload("pages/entity-detail/entity-detail", { table: budgetEntity.table, id: budget.id });
          const shown = detail.data.view && detail.data.view.fields.find((item) => item.name === "spent");
          if (detail.data.error || !shown || shown.value !== spent || shown.label !== budgetEntity.derived[0].label) errors.push(`${label}预算月份或分类统计错误`);
          const list = await reload(budgetEntity.listPage || "pages/entity-list/entity-list", { table: budgetEntity.table });
          const subtitle = list.data.rows.find((row) => row.id === budget.id)?.subtitle || "";
          const summary = `${budgetEntity.derived[0].label} ${spent}`;
          if (list.data.error || subtitle.split(summary).length !== 2) errors.push(`${label}预算列表未明确显示一次已用金额`);
          if (Number((await store.get(budgetEntity, budget.id)).spent) !== 0) errors.push("预算派生金额写回了原始记录");
        }
      };
      const monthly = expenseMetric.terms.every((term) => term.month && !term.month.from);
      await verify("新增后", monthly ? "¥19.34" : "¥39.34", "¥110.66", "¥12.34");
      const chart = spec.screens.find((screen) => screen.entity === "transaction" && screen.chart && screen.chart.splitBy === "type");
      if (chart) {
        const page = await reload(appJson.pages.find((path) => path.endsWith(`/${chart.id}`)), {});
        const expenseGroup = page.data.groups.find((group) => group.key === "支出 · 统计分类");
        const incomeGroup = page.data.groups.find((group) => group.key === "收入 · 统计分类");
        if (page.data.error || expenseGroup?.total !== "¥32.34" || incomeGroup?.total !== "¥50.00") errors.push("报表没有按分类分别统计收入和支出");
      }
      await form(transaction, { amount: "22.34" }, expense.id);
      await verify("修改后", monthly ? "¥29.34" : "¥49.34", "¥100.66", "¥22.34");
      const deletePage = await reload("pages/entity-detail/entity-detail", { table: transaction.table, id: expense.id });
      // wx.showModal 的回调异步执行，等待真实删除完成后再读取统计。
      const originalModal = wx.showModal;
      let deletion;
      wx.showModal = (options) => { deletion = options.success({ confirm: true }); };
      try { deletePage.onTapDelete(); await deletion; } finally { wx.showModal = originalModal; }
      await verify("删除后", monthly ? "¥7.00" : "¥27.00", "¥123.00", "¥0.00");
      if (budgetEntity.derived && budgetEntity.derived.length > 0) {
        const edit = await reload("pages/entity-form/entity-form", { table: budgetEntity.table, id: budget.id });
        if (edit.data.fields.some((item) => item.name === "spent")) errors.push("派生预算字段进入了编辑表单");
        edit.onInput(event({ name: "month" }, "2026-13"));
        await edit.onSubmit();
        if (!edit.data.error || (await store.get(budgetEntity, budget.id)).month !== month) errors.push("预算表单保存了非法月份");
      }
      const badForm = await reload(transaction.formPage || "pages/entity-form/entity-form", { table: transaction.table });
      const beforeBad = await store.count(transaction);
      badForm.onInput(event({ name: "amount" }, "Infinity"));
      await badForm.onSubmit();
      if (!badForm.data.error || await store.count(transaction) !== beforeBad) errors.push("账单表单没有拒绝非有限金额");
      const invalid = await store.insert(transaction, { account_id: account.id, amount: "bad", type: "expense", category: "统计分类", date: `${month}-01` });
      const failedHome = await reload(homePath, {});
      if (!failedHome.data.error) errors.push("统计失败被伪装成零金额");
      await store.remove(transaction, invalid.id);
      // 账户之间转账：转出账户减、转入账户加，不算支出
      if ((accountEntity.derived || []).some((item) => item.terms.some((term) => term.match && term.match.to_account_id))) {
        const rows = [
          { id: "1", account_id: "a", to_account_id: "b", amount: 30, type: "transfer", category: "转账", date: "2026-11-06" },
          { id: "2", account_id: "a", amount: 5, type: "expense", category: "餐饮", date: "2026-11-06" }
        ];
        const scope = statistics.createScope({
          byTable: () => transaction,
          list: async (_entity, options) => rows.slice(options.offset, options.offset + options.limit)
        });
        const from = await scope.derived(accountEntity, { id: "a", balance: 100 });
        const to = await scope.derived(accountEntity, { id: "b", balance: 0 });
        const spentTotal = await scope.total([{ entity: transaction.table, sum: "amount", where: { type: "expense" } }], true);
        if (from.balance.value !== "¥65.00" || to.balance.value !== "¥30.00") errors.push("账户间转账没有一出一进");
        if (statistics.format(spentTotal, true) !== "¥5.00") errors.push("账户间转账被算成了支出");
      }
      checkNav("财务流程后");
    } catch (error) {
      errors.push(`财务统计流程失败：${error.message}`);
    }
  }

  // 运营管理后台：带目录实体时支持增删改与上下架，下架后普通列表不可见
  const catalogEntity = Object.values(schema.entities).find((entity) => entity.catalog === true);
  if (catalogEntity) {
    try {
      const profile = await reload("pages/profile/profile", {});
      if (!profile.data.showCatalogAdmin) errors.push("目录应用「我的」页未显示运营管理后台入口");
      profile.onTapCatalogAdmin();
      checkNav("运营管理后台入口");
      const admin = await reload("pages/entity-admin/entity-admin", {});
      if (!admin.data.isAdmin || admin.data.error) errors.push("运营管理后台本机预览不可用");
      const before = await store.count(catalogEntity);
      const added = await store.insert(catalogEntity, { [catalogEntity.titleField]: "运营测试项" });
      await admin.load();
      await admin.onTapToggleActive(event({ id: added.id, active: 1 }));
      const activeList = await store.list(catalogEntity, { limit: 100 });
      if (activeList.some((row) => row.id === added.id)) errors.push("下架后的目录项仍出现在普通列表");
      await admin.onTapToggleActive(event({ id: added.id, active: 0 }));
      const restoredList = await store.list(catalogEntity, { limit: 100 });
      if (!restoredList.some((row) => row.id === added.id)) errors.push("重新上架后目录项未恢复显示");
      const originalModal = wx.showModal;
      let deletion;
      wx.showModal = (options) => { deletion = options.success({ confirm: true }); };
      try { admin.onTapDelete(event({ id: added.id })); await deletion; } finally { wx.showModal = originalModal; }
      if (await store.count(catalogEntity) !== before) errors.push("运营管理后台删除目录项后数量未恢复");
    } catch (error) {
      errors.push(`运营管理后台流程失败：${error.message}`);
    }
  }

  return errors;
}
