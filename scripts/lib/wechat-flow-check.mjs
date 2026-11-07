/**
 * 真实执行小程序页面逻辑：用模拟的 wx 跑 Page 对象，走打开页面、表单保存、业务动作、结算。
 * wcc 只管模板语法，这里管 JS 逻辑能不能跑通。
 */
import { readFileSync, existsSync } from "fs";
import { createRequire } from "module";
import { join } from "path";

function installRuntime(appDir) {
  const storage = new Map();
  const nav = [];
  const toasts = [];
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
    request: () => {
      throw new Error("本机模式不应该发网络请求");
    },
  };
  globalThis.getApp = () => ({ globalData: { supabaseUrl: "", supabaseAnonKey: "" } });
  let captured = null;
  globalThis.Page = (options) => {
    captured = options;
  };
  const load = createRequire(join(appDir, "app.js"));
  return { load, nav, misused, toasts, take: () => captured };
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
        const monthFields = new Set((entity.derived || []).flatMap((item) => item.terms.filter((term) => term.month).map((term) => term.month.from)));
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

      for (const [index, action] of (screen.actions ?? []).entries()) {
        const row = action.when
          ? await store.insert(entity, { [entity.titleField]: "流程测试", ...action.when })
          : { id: await firstId(entity) };
        const page = await reload(pagePath, screen.type === "detail" ? { id: row.id } : {});
        runtime.toasts.length = 0;
        if (screen.type === "detail") {
          await page.onTapAction(event({ index }));
        } else {
          await page.onTapRowAction(event({ id: row.id, index }));
        }
        const failure = runtime.toasts.find((text) => String(text).startsWith("操作失败"));
        if (failure) errors.push(`${screen.id} 动作「${action.label}」：${failure}`);
        checkNav(`${screen.id} 动作「${action.label}」`);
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
      } catch (error) {
        errors.push(`结算流程抛错：${error.message}`);
      }
    }
  }

  if (spec.screens.some((screen) => screen.metrics !== undefined || screen.chart !== undefined)
    || Object.values(schema.entities).some((entity) => entity.derived && entity.derived.length > 0)) {
    try {
      await checkStatisticsHelpers(runtime.load("./utils/entity-statistics"), errors);
    } catch (error) {
      errors.push(`统计边界验证失败：${error.message}`);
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
      const account = await store.insert(accountEntity, { name: "统计账户", balance: 100 });
      const budget = await store.insert(budgetEntity, { category: "统计分类", limit_amount: 200, spent: 0, month: "2026-11" });
      const form = async (entity, values, id) => {
        const page = await reload(entity.formPage || "pages/entity-form/entity-form", { table: entity.table, ...(id ? { id } : {}) });
        for (const [name, value] of Object.entries(values)) page.onInput(event({ name }, value));
        await page.onSubmit();
        if (page.data.error) throw new Error(page.data.error);
      };
      await form(transaction, { account_id: account.id, amount: "12.34", type: "expense", category: "统计分类", date: "2026-11-06" });
      await form(transaction, { account_id: account.id, amount: "50", type: "income", category: "统计分类", date: "2026-11-06" });
      await form(transaction, { account_id: account.id, amount: "7", type: "expense", category: "其他分类", date: "2026-11-06" });
      await form(transaction, { account_id: account.id, amount: "20", type: "expense", category: "统计分类", date: "2026-10-06" });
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
      await verify("新增后", "¥39.34", "¥110.66", "¥12.34");
      const chart = spec.screens.find((screen) => screen.entity === "transaction" && screen.chart && screen.chart.splitBy === "type");
      if (chart) {
        const page = await reload(appJson.pages.find((path) => path.endsWith(`/${chart.id}`)), {});
        const expenseGroup = page.data.groups.find((group) => group.key === "支出 · 统计分类");
        const incomeGroup = page.data.groups.find((group) => group.key === "收入 · 统计分类");
        if (page.data.error || expenseGroup?.total !== "¥32.34" || incomeGroup?.total !== "¥50.00") errors.push("报表没有按分类分别统计收入和支出");
      }
      await form(transaction, { amount: "22.34" }, expense.id);
      await verify("修改后", "¥49.34", "¥100.66", "¥22.34");
      const deletePage = await reload("pages/entity-detail/entity-detail", { table: transaction.table, id: expense.id });
      // wx.showModal 的回调异步执行，等待真实删除完成后再读取统计。
      const originalModal = wx.showModal;
      let deletion;
      wx.showModal = (options) => { deletion = options.success({ confirm: true }); };
      try { deletePage.onTapDelete(); await deletion; } finally { wx.showModal = originalModal; }
      await verify("删除后", "¥27.00", "¥123.00", "¥0.00");
      if (budgetEntity.derived && budgetEntity.derived.length > 0) {
        const edit = await reload("pages/entity-form/entity-form", { table: budgetEntity.table, id: budget.id });
        if (edit.data.fields.some((item) => item.name === "spent")) errors.push("派生预算字段进入了编辑表单");
        edit.onInput(event({ name: "month" }, "2026-13"));
        await edit.onSubmit();
        if (!edit.data.error || (await store.get(budgetEntity, budget.id)).month !== "2026-11") errors.push("预算表单保存了非法月份");
      }
      const badForm = await reload(transaction.formPage || "pages/entity-form/entity-form", { table: transaction.table });
      const beforeBad = await store.count(transaction);
      badForm.onInput(event({ name: "amount" }, "Infinity"));
      await badForm.onSubmit();
      if (!badForm.data.error || await store.count(transaction) !== beforeBad) errors.push("账单表单没有拒绝非有限金额");
      const invalid = await store.insert(transaction, { account_id: account.id, amount: "bad", type: "expense", category: "统计分类", date: "2026-11-06" });
      const failedHome = await reload(homePath, {});
      if (!failedHome.data.error) errors.push("统计失败被伪装成零金额");
      await store.remove(transaction, invalid.id);
      checkNav("财务流程后");
    } catch (error) {
      errors.push(`财务统计流程失败：${error.message}`);
    }
  }

  return errors;
}
