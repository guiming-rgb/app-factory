import type { AppSpec, AppSpecAction, AppSpecAggregateTerm, AppSpecScreen } from "@/lib/app-spec/types";
import { resolveTabScreens } from "@/lib/app-spec/resolve-tabs";
import {
  chatEntities,
  isUserDataEntity,
  presentEntities,
  swipeFacts,
  seedRowsFor,
  type PresentedEntity,
  type SeedValue
} from "@/lib/app-spec/entity-presentation";
import { findCouponSetup, type CouponSetup } from "@/lib/app-spec/checkout-coupon";
import { weatherCityEntity } from "@/lib/app-spec/weather-city";
import { wechatPagePath } from "./emit";

/**
 * 小程序数据类页面的生成器。逻辑在模板的 utils/entity-page.js，
 * 生成物只声明页面绑定的实体和动作，和 Flutter 走同一份 Spec。
 */

type CartSetup = {
  cart: PresentedEntity;
  order: PresentedEntity;
  priceField: string;
  quantityField: string;
  totalField: string;
  statusField?: string;
  addressField?: string;
  checkoutPage: string;
  ordersPage?: string;
  coupon?: CouponSetup;
};

export type WechatPageContext = {
  spec: AppSpec;
  entities: PresentedEntity[];
  cart?: CartSetup;
  /** 天气类 App：「今日」页用真实天气接口 */
  weatherCity?: PresentedEntity;
};

export type WechatPageFiles = { path: string; js: string; wxml: string; title: string };

function sameEntity(screen: AppSpecScreen, entity: PresentedEntity): boolean {
  return screen.entity?.toLowerCase() === entity.name.toLowerCase();
}

function firstScreen(spec: AppSpec, entity: PresentedEntity, type: string): AppSpecScreen | undefined {
  return spec.screens.find((s) => s.type === type && sameEntity(s, entity));
}

function findEntity(context: WechatPageContext, name?: string): PresentedEntity | undefined {
  if (!name) return undefined;
  return context.entities.find((e) => e.name.toLowerCase() === name.toLowerCase());
}

function findCartSetup(spec: AppSpec, entities: PresentedEntity[]): CartSetup | undefined {
  const checkout = spec.screens.find((s) => s.type === "payment");
  const cart = entities.find((e) => /cart|basket/.test(e.name.toLowerCase()));
  const order = entities.find((e) => /order/.test(e.name.toLowerCase()) && e.priceField);
  if (!checkout || !cart || !order || !cart.priceField || !order.priceField) return undefined;
  const quantityField = cart.fields.find((f) => /^(qty|quantity|count)$/.test(f.name))?.name;
  if (!quantityField) return undefined;
  const orderList = firstScreen(spec, order, "list");
  return {
    cart,
    order,
    priceField: cart.priceField,
    quantityField,
    totalField: order.fields.find((f) => /^(total|total_price|amount)$/.test(f.name))?.name ?? order.priceField,
    statusField: order.statusField,
    addressField: order.fields.find((f) => f.name === "address")?.name,
    checkoutPage: wechatPagePath(checkout.id),
    ordersPage: orderList ? wechatPagePath(orderList.id) : undefined,
    coupon: findCouponSetup(entities, order)
  };
}

export function buildWechatContext(spec: AppSpec): WechatPageContext {
  const hasChat = spec.screens.some((s) => s.type === "chat");
  const entities = [...presentEntities(spec), ...(hasChat ? chatEntities() : [])];
  return { spec, entities, cart: findCartSetup(spec, entities), weatherCity: weatherCityEntity(spec, entities) };
}

function seedLiteral(value: SeedValue): string {
  if (typeof value === "object" && !Array.isArray(value)) return `daysFromNow(${value.daysFromNow})`;
  return JSON.stringify(value);
}

function statisticTerms(terms: AppSpecAggregateTerm[], context: WechatPageContext): AppSpecAggregateTerm[] {
  return terms.map((term) => {
    const entity = findEntity(context, term.entity);
    if (!entity) throw new Error(`统计引用未声明的实体：${term.entity}`);
    return { ...term, entity: entity.table };
  });
}

function entityLiteral(entity: PresentedEntity, context: WechatPageContext): string {
  const { spec } = context;
  const list = firstScreen(spec, entity, "list");
  const detail = firstScreen(spec, entity, "detail");
  const form = firstScreen(spec, entity, "form");
  return JSON.stringify({
    table: entity.table,
    label: entity.label,
    titleField: entity.titleField,
    subtitleField: entity.subtitleField,
    imageField: entity.imageField,
    priceField: entity.priceField,
    statusField: entity.statusField,
    dateField: entity.dateField,
    timeStartField: entity.timeStartField,
    timeEndField: entity.timeEndField,
    videoField: entity.videoField,
    readOnly: entity.readOnly,
    catalog: entity.catalog === true,
    ownerField: entity.ownerField,
    searchFields: entity.fields
      .filter((f) => f.kind === "text" || f.kind === "longText")
      .map((f) => f.name)
      .slice(0, 3),
    fields: entity.fields,
    derived: entity.derived?.map((item) => ({ ...item, terms: statisticTerms(item.terms, context) })),
    children: entity.children,
    listPage: list ? wechatPagePath(list.id) : undefined,
    detailPage: detail ? wechatPagePath(detail.id) : undefined,
    formPage: form ? wechatPagePath(form.id) : undefined
  }, null, 2);
}

function secondaryScreens(
  context: WechatPageContext,
  excludeScreenId?: string,
): AppSpecScreen[] {
  const { spec } = context;
  const tabIds = new Set(resolveTabScreens(spec).map((s) => s.id));
  return spec.screens
    .filter((s) => !tabIds.has(s.id))
    .filter((s) => !excludeScreenId || s.id !== excludeScreenId)
    .filter((s) => !["detail", "tabRoot", "placeholder"].includes(s.type))
    .filter((s) => !(context.cart && s.type === "payment"))
    .filter((s) => {
      if (s.type !== "form") return true;
      const entity = findEntity(context, s.entity);
      return !entity || !firstScreen(spec, entity, "list");
    });
}

function menuEntries(
  context: WechatPageContext,
  excludeScreenId?: string,
): Array<{ label: string; page: string }> {
  return secondaryScreens(context, excludeScreenId).map((s) => ({
    label: s.title,
    page: wechatPagePath(s.id),
  }));
}

export function emitWechatSchemaJs(context: WechatPageContext): string {
  const { entities, spec } = context;
  const entries = entities
    .map((e) => `  ${JSON.stringify(e.name.toLowerCase())}: ${entityLiteral(e, context)}`)
    .join(",\n");
  const seed = entities
    .filter((e) => !isUserDataEntity(e))
    .map((e) => {
      const rows = seedRowsFor(e).map((row) => {
        const pairs = Object.entries(row).map(([key, value]) => `${JSON.stringify(key)}: ${seedLiteral(value)}`);
        return `      { ${pairs.join(", ")} }`;
      });
      return `    ${JSON.stringify(e.table)}: [\n${rows.join(",\n")}\n    ]`;
    })
    .join(",\n");
  const tabPages = resolveTabScreens(spec).map((s) => wechatPagePath(s.id));
  return `/** 生成物：实体声明。改业务请改 App Spec 后重新生成 */
function daysFromNow(days) {
  return new Date(Date.now() + days * 86400000).toISOString();
}

module.exports = {
  entities: {
${entries}
  },
  /** 没有连接后端时的演示内容 */
  seed() {
    return {
${seed}
    };
  },
  tabPages: ${JSON.stringify(tabPages)},
  menu: ${JSON.stringify(menuEntries(context))}
};
`;
}

function actionRoute(to: string, context: WechatPageContext): string {
  const [target, query] = to.split("?");
  const suffix = query ? `?${query}` : "";
  if (!target.startsWith("new:")) return wechatPagePath(target) + suffix;
  const entity = findEntity(context, target.slice(4));
  if (!entity) throw new Error(`动作指向未声明的实体：${target}`);
  const form = firstScreen(context.spec, entity, "form");
  if (form) return wechatPagePath(form.id) + suffix;
  return `pages/entity-form/entity-form?table=${entity.table}${query ? `&${query}` : ""}`;
}

function actionConfig(action: AppSpecAction, context: WechatPageContext): Record<string, unknown> {
  return {
    label: action.label,
    kind: action.kind,
    target: findEntity(context, action.entity)?.table,
    values: action.values,
    mergeOn: action.mergeOn,
    increment: action.increment,
    route: action.to ? actionRoute(action.to, context) : undefined,
    message: action.message,
    confirm: action.confirm,
    when: action.when
  };
}

function requireEntity(screen: AppSpecScreen, context: WechatPageContext): PresentedEntity {
  const entity = findEntity(context, screen.entity);
  if (!entity) throw new Error(`屏幕 ${screen.id} 没有绑定实体：${screen.entity ?? "未声明"}`);
  return entity;
}

function page(factory: string, config: unknown): string {
  return `const { ${factory} } = require("../../utils/entity-page");

Page(${factory}(${JSON.stringify(config, null, 2)}));
`;
}

function include(name: string): string {
  return `<include src="../../templates/entity-${name}.wxml" />\n`;
}

function listFiles(screen: AppSpecScreen, context: WechatPageContext): WechatPageFiles {
  const entity = requireEntity(screen, context);
  const cart = context.cart;
  const isCart = cart?.cart.name === entity.name;
  const isOrder = cart?.order.name === entity.name;
  const searchOnly = /search|搜索/.test(`${screen.id}${screen.title}`);
  return {
    path: wechatPagePath(screen.id),
    title: screen.title,
    wxml: include("list"),
    js: page("listPage", {
      entity: entity.name.toLowerCase(),
      title: screen.title,
      grid: screen.type === "card_grid",
      canCreate: !isCart && !isOrder && !searchOnly && !entity.mutual,
      orderBy: screen.sort?.field,
      ascending: screen.sort?.ascending,
      mine: screen.mine === true ? true : undefined,
      filters: screen.filters?.length ? screen.filters : undefined,
      within: screen.within && findEntity(context, screen.within.entity)
        ? { field: screen.within.field, table: findEntity(context, screen.within.entity)!.table, value: screen.within.value }
        : undefined,
      rowActions: (screen.actions ?? []).map((a) => actionConfig(a, context)),
      cart: isCart
        ? { priceField: cart.priceField, quantityField: cart.quantityField, checkoutPage: cart.checkoutPage }
        : undefined
    })
  };
}

/** 滑动卡片：右滑、左滑各执行一个动作，记下过的对象不再出现 */
function swipeFiles(screen: AppSpecScreen, context: WechatPageContext): WechatPageFiles {
  const entity = requireEntity(screen, context);
  const side = (name: "right" | "left") => {
    const action = screen.actions?.find((item) => item.swipe === name);
    return action ? actionConfig(action, context) : undefined;
  };
  const without = (screen.without ?? []).flatMap((item) => {
    const source = findEntity(context, item.entity);
    return source ? [{ field: item.field, table: source.table, value: item.value }] : [];
  });
  return {
    path: wechatPagePath(screen.id),
    title: screen.title,
    wxml: include("swipe"),
    js: page("swipePage", {
      entity: entity.name.toLowerCase(),
      title: screen.title,
      right: side("right"),
      left: side("left"),
      without: without.length > 0 ? without : undefined,
      filters: screen.filters?.length ? screen.filters : undefined,
      facts: swipeFacts(entity)
    })
  };
}

function detailFiles(screen: AppSpecScreen, context: WechatPageContext): WechatPageFiles {
  const entity = requireEntity(screen, context);
  return {
    path: wechatPagePath(screen.id),
    title: screen.title,
    wxml: include("detail"),
    js: page("detailPage", {
      entity: entity.name.toLowerCase(),
      title: screen.title,
      actions: (screen.actions ?? []).map((a) => actionConfig(a, context))
    })
  };
}

function formFiles(screen: AppSpecScreen, context: WechatPageContext): WechatPageFiles {
  const entity = requireEntity(screen, context);
  return {
    path: wechatPagePath(screen.id),
    title: screen.title,
    wxml: include("form"),
    js: page("formPage", {
      entity: entity.name.toLowerCase(),
      title: screen.title,
      then: screen.then ? wechatPagePath(screen.then) : undefined
    })
  };
}

function dashboardFiles(screen: AppSpecScreen, context: WechatPageContext): WechatPageFiles {
  const metrics = screen.metrics !== undefined ? screen.metrics.map((metric) => ({
    label: metric.label,
    terms: statisticTerms(metric.terms, context),
    money: metric.money,
    page: metric.to ? wechatPagePath(metric.to) : undefined
  })) : [...context.entities]
    .sort((a, b) => Number(isUserDataEntity(a)) - Number(isUserDataEntity(b)))
    .slice(0, 4)
    .map((entity) => {
      const list = firstScreen(context.spec, entity, "list");
      return {
        label: `全部${entity.label}`,
        table: entity.table,
        page: list ? wechatPagePath(list.id) : undefined
      };
    });
  const recent = findEntity(context, screen.entity) ?? context.entities[0];
  return {
    path: wechatPagePath(screen.id),
    title: screen.title,
    wxml: include("dashboard"),
    js: page("dashboardPage", {
      title: screen.title,
      metrics,
      entries: menuEntries(context, screen.id),
      recentTable: recent?.table
    })
  };
}

function groupedFiles(screen: AppSpecScreen, context: WechatPageContext): WechatPageFiles {
  const entity = requireEntity(screen, context);
  const byDay = screen.type === "calendar";
  const groupField = byDay
    ? entity.dateField ?? "created_at"
    : entity.statusField
      ?? entity.fields.find((f) => /category|type|group/.test(f.name))?.name
      ?? entity.titleField;
  const valueField = screen.type === "chart"
    ? entity.priceField ?? entity.fields.find((f) => f.kind === "integer" || f.kind === "decimal")?.name
    : undefined;
  return {
    path: wechatPagePath(screen.id),
    title: screen.title,
    wxml: include("grouped"),
    js: page("groupedPage", {
      entity: entity.name.toLowerCase(),
      title: screen.title,
      groupField,
      valueField,
      byDay,
      chart: screen.chart,
      // 看板列按选项顺序，组内按屏幕排序
      columns: screen.type === "kanban" ? entity.fields.find((field) => field.name === groupField)?.options : undefined,
      orderBy: screen.sort?.field,
      ascending: screen.sort?.ascending
    })
  };
}

function amountPaymentFiles(screen: AppSpecScreen, context: WechatPageContext): WechatPageFiles {
  const order = context.entities.find((e) => /order|payment|transaction/.test(e.name.toLowerCase()) && e.priceField);
  if (!order) throw new Error("支付屏幕没有可写入的订单实体");
  return {
    path: wechatPagePath(screen.id),
    title: screen.title,
    wxml: include("amount"),
    js: page("amountPaymentPage", {
      title: screen.title,
      order: order.name.toLowerCase(),
      amountField: order.priceField,
      statusField: order.statusField,
      ordersPage: orderListPage(order, context)
    })
  };
}

function orderListPage(order: PresentedEntity, context: WechatPageContext): string | undefined {
  const list = firstScreen(context.spec, order, "list");
  return list ? wechatPagePath(list.id) : undefined;
}

function checkoutFiles(screen: AppSpecScreen, context: WechatPageContext): WechatPageFiles {
  const cart = context.cart;
  if (!cart) return amountPaymentFiles(screen, context);
  return {
    path: wechatPagePath(screen.id),
    title: screen.title,
    wxml: include("checkout"),
    js: page("checkoutPage", {
      title: screen.title,
      cart: cart.cart.name.toLowerCase(),
      order: cart.order.name.toLowerCase(),
      priceField: cart.priceField,
      quantityField: cart.quantityField,
      totalField: cart.totalField,
      statusField: cart.statusField,
      addressField: cart.addressField,
      ordersPage: cart.ordersPage,
      coupon: cart.coupon ? {
        table: cart.coupon.coupon.table,
        ownerField: cart.coupon.coupon.ownerField,
        discountField: cart.coupon.discountField,
        minField: cart.coupon.minField,
        expireField: cart.coupon.expireField,
        orderCouponField: cart.coupon.orderCouponField,
        orderDiscountField: cart.coupon.orderDiscountField
      } : undefined
    })
  };
}

/** 返回 null 表示这个屏幕类型由专门的生成器负责 */
export function wechatPageFiles(screen: AppSpecScreen, context: WechatPageContext): WechatPageFiles | null {
  switch (screen.type) {
    case "list":
    case "card_grid":
      return listFiles(screen, context);
    case "swipe":
      return swipeFiles(screen, context);
    case "chat":
      return chatFiles(screen);
    case "detail":
      return detailFiles(screen, context);
    case "form":
      return formFiles(screen, context);
    case "chart":
    case "calendar":
    case "kanban":
      return groupedFiles(screen, context);
    case "payment":
      return checkoutFiles(screen, context);
    case "game":
    case "onboarding":
      return null;
    case "dashboard":
      return context.weatherCity ? weatherFiles(screen, context.weatherCity) : dashboardFiles(screen, context);
    default:
      return dashboardFiles(screen, context);
  }
}

function weatherFiles(screen: AppSpecScreen, city: PresentedEntity): WechatPageFiles {
  return {
    path: wechatPagePath(screen.id),
    title: screen.title,
    wxml: include("weather"),
    js: page("weatherPage", { entity: city.name.toLowerCase(), title: screen.title })
  };
}

function chatFiles(screen: AppSpecScreen): WechatPageFiles {
  return {
    path: wechatPagePath(screen.id),
    title: screen.title,
    wxml: include("list"),
    js: page("chatRoomsPage", { title: screen.title })
  };
}

export function emitGenericEntityPages(context: WechatPageContext): WechatPageFiles[] {
  const stub = (name: string, factory: string): WechatPageFiles => ({
    path: `pages/entity-${name}/entity-${name}`,
    title: "",
    wxml: include(name),
    js: page(factory, {})
  });
  const pages = [stub("list", "listPage"), stub("detail", "detailPage"), stub("form", "formPage")];
  if (context.entities.some((e) => e.catalog === true)) {
    pages.push(stub("admin", "adminPage"));
  }
  return context.spec.screens.some((s) => s.type === "chat") ? [...pages, stub("chat", "chatRoomPage")] : pages;
}
