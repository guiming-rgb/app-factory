import type { AppSpec, AppSpecAction, AppSpecAggregateTerm, AppSpecMetric, AppSpecScreen } from "@/lib/app-spec/types";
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
import { harmonyPageComponentName } from "./emit";

/**
 * 鸿蒙页面生成器。逻辑在模板的 runtime/ 里，生成物只声明绑定的实体和动作。
 * 所有 Tab 放在 pages/Index 的 Tabs 里，其余屏幕各自是路由页。
 */

type CartSetup = {
  cart: PresentedEntity;
  order: PresentedEntity;
  priceField: string;
  quantityField: string;
  totalField: string;
  statusField?: string;
  addressField?: string;
  checkoutScreen: AppSpecScreen;
  orderList?: AppSpecScreen;
  coupon?: CouponSetup;
};

export type HarmonyPageContext = {
  spec: AppSpec;
  entities: PresentedEntity[];
  tabs: AppSpecScreen[];
  cart?: CartSetup;
  /** 天气类 App：「今日」页用真实天气接口 */
  weatherCity?: PresentedEntity;
};

function quote(text: string): string {
  return `'${text.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n")}'`;
}

function pascal(name: string): string {
  return name.split(/[^a-z0-9]+/i).filter(Boolean).map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join("");
}

function sameEntity(screen: AppSpecScreen, entity: PresentedEntity): boolean {
  return screen.entity?.toLowerCase() === entity.name.toLowerCase();
}

function firstScreen(spec: AppSpec, entity: PresentedEntity, type: string): AppSpecScreen | undefined {
  return spec.screens.find((s) => s.type === type && sameEntity(s, entity));
}

function findEntity(context: HarmonyPageContext, name?: string): PresentedEntity | undefined {
  if (!name) return undefined;
  return context.entities.find((e) => e.name.toLowerCase() === name.toLowerCase());
}

/** 非 Tab 屏幕的路由；Tab 屏幕切到 Index 的对应标签 */
function screenRoute(screen: AppSpecScreen, context: HarmonyPageContext): string {
  const tab = context.tabs.findIndex((s) => s.id === screen.id);
  if (tab >= 0) return `pages/Index?tab=${tab}`;
  return `pages/${harmonyPageComponentName(screen.id, 1)}`;
}

function screenById(id: string, context: HarmonyPageContext): AppSpecScreen | undefined {
  return context.spec.screens.find((s) => s.id === id);
}

function findCartSetup(spec: AppSpec, entities: PresentedEntity[]): CartSetup | undefined {
  const checkoutScreen = spec.screens.find((s) => s.type === "payment");
  const cart = entities.find((e) => /cart|basket/.test(e.name.toLowerCase()));
  const order = entities.find((e) => /order/.test(e.name.toLowerCase()) && e.priceField);
  if (!checkoutScreen || !cart || !order || !cart.priceField || !order.priceField) return undefined;
  const quantityField = cart.fields.find((f) => /^(qty|quantity|count)$/.test(f.name))?.name;
  if (!quantityField) return undefined;
  return {
    cart,
    order,
    priceField: cart.priceField,
    quantityField,
    totalField: order.fields.find((f) => /^(total|total_price|amount)$/.test(f.name))?.name ?? order.priceField,
    statusField: order.statusField,
    addressField: order.fields.find((f) => f.name === "address")?.name,
    checkoutScreen,
    orderList: firstScreen(spec, order, "list"),
    coupon: findCouponSetup(entities, order)
  };
}

export function buildHarmonyContext(spec: AppSpec): HarmonyPageContext {
  const hasChat = spec.screens.some((s) => s.type === "chat");
  const entities = [...presentEntities(spec), ...(hasChat ? chatEntities() : [])];
  return {
    spec, entities, tabs: resolveTabScreens(spec), cart: findCartSetup(spec, entities),
    weatherCity: weatherCityEntity(spec, entities)
  };
}

function seedLiteral(value: SeedValue): string {
  if (typeof value === "string") return quote(value);
  if (Array.isArray(value)) return `[${value.map(quote).join(", ")}]`;
  if (typeof value === "object") return `daysFromNow(${value.daysFromNow})`;
  return String(value);
}

function termLines(name: string, term: AppSpecAggregateTerm, context: HarmonyPageContext): string[] {
  const entity = findEntity(context, term.entity);
  if (!entity) throw new Error(`统计项引用不存在的实体：${term.entity}`);
  const lines = [
    `  const ${name} = new AggregateTerm(${quote(entity.table)})`,
    `  ${name}.sum = ${quote(term.sum ?? "")}`,
    `  ${name}.sign = ${term.sign ?? 1}`
  ];
  for (const [key, value] of Object.entries(term.where ?? {})) lines.push(`  ${name}.where[${quote(key)}] = ${quote(value)}`);
  for (const [key, value] of Object.entries(term.match ?? {})) lines.push(`  ${name}.match[${quote(key)}] = ${quote(value)}`);
  if (term.month) {
    lines.push(
      `  const ${name}Month = new AggregateMonth()`,
      `  ${name}Month.field = ${quote(term.month.field)}`,
      `  ${name}Month.from = ${quote(term.month.from ?? "")}`,
      `  ${name}.month = ${name}Month`
    );
  }
  if (term.dueWithin) {
    lines.push(
      `  const ${name}Due = new AggregateDue()`,
      `  ${name}Due.field = ${quote(term.dueWithin.field)}`,
      `  ${name}Due.days = ${term.dueWithin.days}`,
      `  ${name}.due = ${name}Due`
    );
  }
  return lines;
}

function metricLines(metric: AppSpecMetric, index: number, context: HarmonyPageContext): string {
  const name = `metric${index}`;
  const target = metric.to ? screenById(metric.to, context) : undefined;
  const lines = [
    `  const ${name} = new DashboardMetric()`,
    `  ${name}.label = ${quote(metric.label)}`,
    `  ${name}.money = ${metric.money === true}`,
    `  ${name}.route = ${quote(target ? screenRoute(target, context) : "")}`
  ];
  metric.terms.forEach((term, termIndex) => {
    const termName = `${name}Term${termIndex}`;
    lines.push(...termLines(termName, term, context), `  ${name}.terms.push(${termName})`);
  });
  lines.push(`  list.push(${name})`);
  return lines.join("\n");
}

function entityFunction(entity: PresentedEntity, context: HarmonyPageContext): string {
  const { spec } = context;
  const fn = `entity${pascal(entity.name)}`;
  const list = firstScreen(spec, entity, "list");
  const detail = firstScreen(spec, entity, "detail");
  const form = firstScreen(spec, entity, "form");
  const pagePath = (screen?: AppSpecScreen) =>
    screen && !context.tabs.some((t) => t.id === screen.id) ? screenRoute(screen, context) : "";
  const fields = entity.fields.map((f) => {
    const options = `[${f.options.map(quote).join(", ")}]`;
    return `  e.fields.push(new FieldDef(${quote(f.name)}, ${quote(f.label)}, ${quote(f.kind)}, ${f.required}, ${quote(f.target ?? "")}, ${options}, ${f.inForm}))`;
  });
  const children = entity.children.map(
    (c) => `  e.children.push(new EntityChild(${quote(c.table)}, ${quote(c.foreignKey)}, ${quote(c.label)}))`
  );
  const derived = (entity.derived ?? []).flatMap((field, index) => {
    const name = `derived${index}`;
    const lines = [
      `  const ${name} = new DerivedField()`,
      `  ${name}.field = ${quote(field.field)}`,
      `  ${name}.label = ${quote(field.label)}`,
      `  ${name}.initial = ${quote(field.initial ?? "")}`,
      `  ${name}.money = ${field.money === true}`
    ];
    field.terms.forEach((term, termIndex) => {
      const termName = `${name}Term${termIndex}`;
      lines.push(...termLines(termName, term, context), `  ${name}.terms.push(${termName})`);
    });
    lines.push(`  e.derived.push(${name})`);
    return lines;
  });
  const search = entity.fields
    .filter((f) => f.kind === "text" || f.kind === "longText")
    .map((f) => f.name)
    .slice(0, 3);
  return `function ${fn}(): EntityDef {
  const e = new EntityDef()
  e.table = ${quote(entity.table)}
  e.label = ${quote(entity.label)}
  e.titleField = ${quote(entity.titleField)}
  e.subtitleField = ${quote(entity.subtitleField ?? "")}
  e.imageField = ${quote(entity.imageField ?? "")}
  e.priceField = ${quote(entity.priceField ?? "")}
  e.statusField = ${quote(entity.statusField ?? "")}
  e.dateField = ${quote(entity.dateField ?? "")}
  e.timeStartField = ${quote(entity.timeStartField ?? "")}
  e.timeEndField = ${quote(entity.timeEndField ?? "")}
  e.videoField = ${quote(entity.videoField ?? "")}
  e.readOnly = ${entity.readOnly}
  e.catalog = ${entity.catalog === true}
  e.detailPage = ${quote(pagePath(detail))}
  e.formPage = ${quote(pagePath(form))}
  e.listPage = ${quote(pagePath(list))}
  e.searchFields = [${search.map(quote).join(", ")}]
${[...fields, ...children, ...derived].join("\n")}
  return e
}`;
}

function seedFunction(entity: PresentedEntity): string {
  const fn = `seed${pascal(entity.name)}`;
  if (isUserDataEntity(entity)) {
    return `function ${fn}(): Array<Record<string, Object>> {
  return []
}`;
  }
  const rows = seedRowsFor(entity).map((row, index) => {
    const pairs = Object.entries(row).map(([key, value]) => `${quote(key)}: ${seedLiteral(value)}`);
    return `  const row${index}: Record<string, Object> = { ${pairs.join(", ")} }\n  rows.push(row${index})`;
  });
  return `function ${fn}(): Array<Record<string, Object>> {
  const rows: Array<Record<string, Object>> = []
${rows.join("\n")}
  return rows
}`;
}

function actionRoute(to: string, context: HarmonyPageContext): string {
  const [target, query] = to.split("?");
  if (target.startsWith("new:")) {
    const entity = findEntity(context, target.slice(4));
    if (!entity) throw new Error(`动作指向未声明的实体：${target}`);
    const form = firstScreen(context.spec, entity, "form");
    const base = form ? `${screenRoute(form, context)}?form=1` : `pages/EntityForm?table=${entity.table}`;
    return query ? `${base}&${query}` : base;
  }
  const screen = screenById(target, context);
  if (!screen) throw new Error(`动作指向未声明的屏幕：${target}`);
  const route = screenRoute(screen, context);
  if (!query) return route;
  return `${route}${route.includes("?") ? "&" : "?"}${query}`;
}

function actionLines(action: AppSpecAction, context: HarmonyPageContext, index: number): string {
  const name = `a${index}`;
  const lines = [
    `  const ${name} = new EntityAction()`,
    `  ${name}.label = ${quote(action.label)}`,
    `  ${name}.kind = ${quote(action.kind)}`
  ];
  const target = findEntity(context, action.entity);
  if (target) lines.push(`  ${name}.target = ${quote(target.table)}`);
  for (const [key, value] of Object.entries(action.values ?? {})) {
    const literal = typeof value === "string" ? quote(value) : JSON.stringify(value);
    lines.push(`  ${name}.values[${quote(key)}] = ${literal}`);
  }
  if (action.mergeOn) lines.push(`  ${name}.mergeOn = ${quote(action.mergeOn)}`);
  if (action.increment) lines.push(`  ${name}.increment = ${quote(action.increment)}`);
  if (action.to) lines.push(`  ${name}.route = ${quote(actionRoute(action.to, context))}`);
  if (action.message) lines.push(`  ${name}.message = ${quote(action.message)}`);
  if (action.confirm) lines.push(`  ${name}.confirm = ${quote(action.confirm)}`);
  if (action.swipe) lines.push(`  ${name}.swipe = ${quote(action.swipe)}`);
  for (const [key, value] of Object.entries(action.when ?? {})) {
    lines.push(`  ${name}.when[${quote(key)}] = ${quote(value)}`);
  }
  lines.push(`  list.push(${name})`);
  return lines.join("\n");
}

function secondaryScreens(context: HarmonyPageContext): AppSpecScreen[] {
  const { spec } = context;
  const tabIds = new Set(context.tabs.map((s) => s.id));
  return spec.screens
    .filter((s) => !tabIds.has(s.id))
    .filter((s) => !["detail", "tabRoot", "placeholder"].includes(s.type))
    .filter((s) => !(context.cart && s.type === "payment"))
    .filter((s) => {
      if (s.type !== "form") return true;
      const entity = findEntity(context, s.entity);
      return !entity || !firstScreen(spec, entity, "list");
    });
}

export function emitHarmonySchemaEts(context: HarmonyPageContext): string {
  const { entities, spec } = context;
  const actionCases = spec.screens
    .filter((s) => (s.actions ?? []).length > 0)
    .map((s) => `  if (screenId === ${quote(s.id)}) {
${(s.actions ?? []).map((a, i) => actionLines(a, context, i)).join("\n")}
  }`)
    .join("\n");
  const menu = secondaryScreens(context)
    .map((s) => `    new MenuEntry(${quote(s.title)}, ${quote(screenRoute(s, context))}),`)
    .join("\n");
  const metrics = [...entities]
    .sort((a, b) => Number(isUserDataEntity(a)) - Number(isUserDataEntity(b)))
    .slice(0, 4)
    .map((entity) => {
      const list = firstScreen(spec, entity, "list");
      return `    new DashboardMetric(${quote(`全部${entity.label}`)}, ${quote(entity.table)}, ${quote(list ? screenRoute(list, context) : "")}),`;
    })
    .join("\n");
  const metricCases = spec.screens.filter((screen) => screen.metrics !== undefined).map((screen) => `  if (screenId === ${quote(screen.id)}) {
    const list: DashboardMetric[] = []
${(screen.metrics ?? []).map((metric, index) => metricLines(metric, index, context)).join("\n")}
    return list
  }`).join("\n");
  const chartCases = spec.screens.filter((screen) => screen.type === "chart").map((screen) => {
    const entity = findEntity(context, screen.entity);
    if (!entity) throw new Error(`屏幕 ${screen.id} 没有绑定实体`);
    const groupBy = screen.chart?.groupBy ?? entity.statusField
      ?? entity.fields.find((field) => /category|type|group/.test(field.name))?.name ?? entity.titleField;
    const sum = screen.chart?.sum ?? entity.priceField
      ?? entity.fields.find((field) => field.kind === "integer" || field.kind === "decimal")?.name ?? "";
    return `  if (screenId === ${quote(screen.id)}) {
    chart.groupBy = ${quote(groupBy)}
    chart.sum = ${quote(sum)}
    chart.splitBy = ${quote(screen.chart?.splitBy ?? "")}
    chart.money = ${screen.chart?.money === true}
  }`;
  }).join("\n");
  return `import {
  AggregateDue, AggregateMonth, AggregateTerm, ChartConfig, DashboardMetric, DerivedField,
  EntityAction, EntityChild, EntityDef, EntityRegistry, FieldDef, MenuEntry
} from '../runtime/EntitySchema'

function daysFromNow(days: number): string {
  return new Date(Date.now() + days * 86400000).toISOString()
}

${entities.map((e) => entityFunction(e, context)).join("\n\n")}

${entities.map(seedFunction).join("\n\n")}

export function registerAppSchema(): void {
${entities.map((e) => `  EntityRegistry.register(entity${pascal(e.name)}(), seed${pascal(e.name)}())`).join("\n")}
}

export function actionsFor(screenId: string): EntityAction[] {
  const list: EntityAction[] = []
${actionCases}
  return list
}

export function menuEntries(excludeRoute: string = ''): MenuEntry[] {
  const entries: MenuEntry[] = [
${menu}
  ]
  if (excludeRoute.length === 0) return entries
  return entries.filter((item: MenuEntry): boolean => item.route !== excludeRoute)
}

export function dashboardMetrics(screenId: string): DashboardMetric[] {
${metricCases}
  return [
${metrics}
  ]
}

export function chartFor(screenId: string): ChartConfig {
  const chart = new ChartConfig()
${chartCases}
  return chart
}
`;
}

/** 屏幕对应的运行时组件调用。source 决定列表过滤、详情 id 这些值从哪来 */
function viewCall(screen: AppSpecScreen, context: HarmonyPageContext, routed: boolean): string {
  const { spec } = context;
  const refresh = "refreshKey: this.refreshKey";
  const entity = findEntity(context, screen.entity);
  const hasCatalog = context.entities.some((item) => item.catalog === true);
  if (screen.id === "profile") {
    return hasCatalog
      ? "ProfileView({ entries: menuEntries(), adminRoute: 'pages/EntityAdmin' })"
      : "ProfileView({ entries: menuEntries() })";
  }
  switch (screen.type) {
    case "chat":
      return `ChatRoomsView({ ${refresh} })`;
    case "list":
    case "card_grid": {
      if (!entity) throw new Error(`屏幕 ${screen.id} 没有绑定实体`);
      const cart = context.cart;
      const isCart = cart?.cart.name === entity.name;
      const isOrder = cart?.order.name === entity.name;
      const searchOnly = /search|搜索/.test(`${screen.id}${screen.title}`);
      const args = [
        `table: ${quote(entity.table)}`,
        `title: ${quote(screen.title)}`,
        `canCreate: ${!isCart && !isOrder && !searchOnly && !entity.mutual}`,
        `rowActions: actionsFor(${quote(screen.id)})`,
        refresh
      ];
      if (routed) args.push("whereField: routeParam('whereField')", "whereValue: routeParam('whereValue')");
      if (screen.sort) args.push(`orderBy: ${quote(screen.sort.field)}`, `ascending: ${screen.sort.ascending === true}`);
      if (screen.mine) args.push(`mineField: ${quote(entity.ownerField)}`);
      if (screen.filters?.length) args.push(`filterFields: [${screen.filters.map(quote).join(", ")}]`);
      const within = screen.within;
      const source = within ? findEntity(context, within.entity) : undefined;
      if (within && source) {
        args.push(`withinField: ${quote(within.field)}`, `withinTable: ${quote(source.table)}`, `withinValue: ${quote(within.value)}`);
      }
      if (isCart && cart) {
        args.push(
          `priceField: ${quote(cart.priceField)}`,
          `quantityField: ${quote(cart.quantityField)}`,
          `checkoutRoute: ${quote(screenRoute(cart.checkoutScreen, context))}`
        );
      }
      return `EntityListView({ ${args.join(", ")} })`;
    }
    case "detail":
      if (!entity) throw new Error(`屏幕 ${screen.id} 没有绑定实体`);
      return `EntityDetailView({ table: ${quote(entity.table)}, itemId: routeParam('id'), actions: actionsFor(${quote(screen.id)}), ${refresh} })`;
    case "form": {
      if (!entity) throw new Error(`屏幕 ${screen.id} 没有绑定实体`);
      const next = screen.then ? screenById(screen.then, context) : undefined;
      return `EntityFormView({ table: ${quote(entity.table)}, itemId: routeParam('id'), initial: routeParams(), nextRoute: ${quote(next ? screenRoute(next, context) : "")} })`;
    }
    case "chart":
    case "calendar":
    case "kanban": {
      if (!entity) throw new Error(`屏幕 ${screen.id} 没有绑定实体`);
      const byDay = screen.type === "calendar";
      const groupField = byDay
        ? entity.dateField ?? "created_at"
        : entity.statusField ?? entity.fields.find((f) => /category|type|group/.test(f.name))?.name ?? entity.titleField;
      const valueField = screen.type === "chart"
        ? entity.priceField ?? entity.fields.find((f) => f.kind === "integer" || f.kind === "decimal")?.name ?? ""
        : "";
      const chart = screen.type === "chart" ? `, chart: chartFor(${quote(screen.id)})` : "";
      const columns = screen.type === "kanban" ? entity.fields.find((field) => field.name === groupField)?.options ?? [] : [];
      const kanban = columns.length > 0 ? `, columns: [${columns.map(quote).join(", ")}]` : "";
      const order = screen.sort ? `, orderBy: ${quote(screen.sort.field)}, ascending: ${screen.sort.ascending === true}` : "";
      return `GroupedView({ table: ${quote(entity.table)}, groupField: ${quote(groupField)}, valueField: ${quote(valueField)}, byDay: ${byDay}${chart}${kanban}${order}, ${refresh} })`;
    }
    case "swipe": {
      if (!entity) throw new Error(`屏幕 ${screen.id} 没有绑定实体`);
      const list = (values: string[]) => `[${values.map(quote).join(", ")}]`;
      const sources = (screen.without ?? []).flatMap((item) => {
        const source = findEntity(context, item.entity);
        return source ? [{ field: item.field, table: source.table, value: item.value, owner: source.ownerField }] : [];
      });
      const args = [
        `table: ${quote(entity.table)}`,
        `ownerField: ${quote(entity.ownerField)}`,
        `actions: actionsFor(${quote(screen.id)})`,
        `facts: ${list(swipeFacts(entity))}`,
        refresh
      ];
      if (sources.length > 0) {
        args.push(
          `withoutFields: ${list(sources.map((item) => item.field))}`,
          `withoutTables: ${list(sources.map((item) => item.table))}`,
          `withoutValues: ${list(sources.map((item) => item.value))}`,
          `withoutOwners: ${list(sources.map((item) => item.owner))}`
        );
      }
      if (screen.filters?.length) args.push(`filterFields: ${list(screen.filters)}`);
      return `SwipeView({ ${args.join(", ")} })`;
    }
    case "payment": {
      const cart = context.cart;
      if (cart) {
        const orders = cart.orderList ? screenRoute(cart.orderList, context) : "";
        const coupon = cart.coupon;
        const couponArgs = coupon
          ? `, couponTable: ${quote(coupon.coupon.table)}, couponOwnerField: ${quote(coupon.coupon.ownerField)}, couponDiscountField: ${quote(coupon.discountField)}, couponMinField: ${quote(coupon.minField ?? "")}, couponExpireField: ${quote(coupon.expireField ?? "")}, orderCouponField: ${quote(coupon.orderCouponField)}, orderDiscountField: ${quote(coupon.orderDiscountField)}`
          : "";
        return `CheckoutView({ cartTable: ${quote(cart.cart.table)}, orderTable: ${quote(cart.order.table)}, priceField: ${quote(cart.priceField)}, quantityField: ${quote(cart.quantityField)}, totalField: ${quote(cart.totalField)}, statusField: ${quote(cart.statusField ?? "")}, addressField: ${quote(cart.addressField ?? "")}, ordersRoute: ${quote(orders)}${couponArgs} })`;
      }
      const order = context.entities.find((e) => /order|payment|transaction/.test(e.name.toLowerCase()) && e.priceField);
      if (!order) throw new Error("支付屏幕没有可写入的订单实体");
      const list = context.spec.screens.find((s) => s.type === "list" && s.entity?.toLowerCase() === order.name.toLowerCase());
      const orders = list ? screenRoute(list, context) : "";
      return `PaymentView({ table: ${quote(order.table)}, amountField: ${quote(order.priceField ?? "amount")}, statusField: ${quote(order.statusField ?? "")}, ordersRoute: ${quote(orders)} })`;
    }
    case "game": {
      const scores = context.entities.find((e) => /score/.test(e.name.toLowerCase()));
      return `GameView({ scoreTable: ${quote(scores?.table ?? "")} })`;
    }
    default: {
      if (screen.type === "dashboard" && context.weatherCity) {
        return `WeatherView({ cityTable: ${quote(context.weatherCity.table)}, ${refresh} })`;
      }
      const recent = findEntity(context, screen.entity) ?? context.entities[0];
      const selfRoute = screenRoute(screen, context);
      return `DashboardView({ metrics: dashboardMetrics(${quote(screen.id)}), entries: menuEntries(${quote(selfRoute)}), recentTable: ${quote(recent?.table ?? "")}, ${refresh} })`;
    }
  }
}

const VIEW_IMPORTS = `import {
  CheckoutView, DashboardView, EntityDetailView, EntityFormView, EntityListView, GameView,
  GroupedView, PaymentView, ProfileView
} from '../runtime/EntityViews'
import { routeParam, routeParams } from '../runtime/RouteParams'
import { actionsFor, chartFor, dashboardMetrics, menuEntries } from '../generated/AppSchema'`;

const VIEW_IMPORTS_WITH_ADMIN = `import {
  CatalogAdminView, CheckoutView, DashboardView, EntityDetailView, EntityFormView, EntityListView, GameView,
  GroupedView, PaymentView, ProfileView
} from '../runtime/EntityViews'
import { routeParam, routeParams } from '../runtime/RouteParams'
import { actionsFor, chartFor, dashboardMetrics, menuEntries } from '../generated/AppSchema'`;

export function emitHarmonyIndexEts(context: HarmonyPageContext): string {
  const contents = context.tabs
    .map((screen) => `      TabContent() {
        ${viewCall(screen, context, false)}
      }.tabBar(${quote(screen.title)})`)
    .join("\n");
  return `${viewImports(contents)}

@Entry
@Component
struct Index {
  @State refreshKey: number = 0
  private controller: TabsController = new TabsController()

  onPageShow(): void {
    this.refreshKey += 1
    const tab = routeParam('tab')
    if (tab.length > 0) this.controller.changeIndex(Number(tab))
  }

  build() {
    Tabs({ barPosition: BarPosition.End, controller: this.controller }) {
${contents}
    }
    .barMode(BarMode.Fixed)
    .onChange(() => {
      this.refreshKey += 1
    })
  }
}
`;
}

/** ChatViews.ets 只在有聊天的 App 里，别的页面不能引用它 */
function viewImports(body: string): string {
  const weather = (body.includes("WeatherView(") ? "import { WeatherView } from '../runtime/WeatherViews'\n" : "")
    + (body.includes("SwipeView(") ? "import { SwipeView } from '../runtime/SwipeViews'\n" : "");
  const views = body.includes("CatalogAdminView(") ? VIEW_IMPORTS_WITH_ADMIN : VIEW_IMPORTS;
  if (!body.includes("ChatRoom")) return `${weather}${views}`;
  return `${weather}import { ChatRoomsView, ChatRoomView } from '../runtime/ChatViews'\n${views}`;
}

function routedPage(component: string, title: string, body: string): string {
  return `${viewImports(body)}

@Entry
@Component
struct ${component} {
  @State refreshKey: number = 0

  onPageShow(): void {
    this.refreshKey += 1
  }

  build() {
    Column() {
      Text(${quote(title)}).fontSize(20).fontWeight(FontWeight.Bold).width('100%').padding(16)
      Column() {
        ${body}
      }.layoutWeight(1).width('100%')
    }.width('100%').height('100%')
  }
}
`;
}

export function emitHarmonyScreenPage(screen: AppSpecScreen, context: HarmonyPageContext): { component: string; source: string } {
  const component = harmonyPageComponentName(screen.id, 1);
  return { component, source: routedPage(component, screen.title, viewCall(screen, context, true)) };
}

/** 没有声明专门页面的实体走这三个通用页，表名从路由参数取 */
export function emitGenericHarmonyPages(context: HarmonyPageContext): Array<{ component: string; source: string }> {
  const refresh = "refreshKey: this.refreshKey";
  const chat = context.spec.screens.some((s) => s.type === "chat")
    ? [{ component: "ChatRoom", source: routedPage("ChatRoom", "聊天", "ChatRoomView({ roomId: routeParam('id') })") }]
    : [];
  const admin = context.entities.some((e) => e.catalog === true)
    ? [{ component: "EntityAdmin", source: routedPage("EntityAdmin", "运营管理后台", `CatalogAdminView({ ${refresh} })`) }]
    : [];
  return [
    ...chat,
    ...admin,
    {
      component: "EntityList",
      source: routedPage("EntityList", "列表", `EntityListView({ table: routeParam('table'), title: '', whereField: routeParam('whereField'), whereValue: routeParam('whereValue'), ${refresh} })`)
    },
    {
      component: "EntityDetail",
      source: routedPage("EntityDetail", "详情", `EntityDetailView({ table: routeParam('table'), itemId: routeParam('id'), ${refresh} })`)
    },
    {
      component: "EntityForm",
      source: routedPage("EntityForm", "编辑", "EntityFormView({ table: routeParam('table'), itemId: routeParam('id'), initial: routeParams() })")
    }
  ];
}
