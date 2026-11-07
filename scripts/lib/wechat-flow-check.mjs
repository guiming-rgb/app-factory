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
        for (const field of entity.fields) {
          if (!field.inForm) continue;
          const text = ["text", "longText"].includes(field.kind) ? "流程测试" : "";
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

  return errors;
}
