import type { AppSpec, AppSpecAction, AppSpecAggregateTerm, AppSpecScreen } from "@/lib/app-spec/types";
import { resolveTabScreens } from "@/lib/app-spec/resolve-tabs";
import {
  isUserDataEntity,
  presentEntities,
  seedRowsFor,
  swipeFacts,
  type PresentedEntity,
  type PresentedField,
  type SeedValue
} from "@/lib/app-spec/entity-presentation";
import { findCouponSetup, type CouponSetup } from "@/lib/app-spec/checkout-coupon";
import { flutterPageClassName, pascalCase } from "./screen-page-names";

/**
 * 数据类页面的生成器。页面只是声明，逻辑在模板的 lib/core/entity/ 运行时里：
 * 那部分是手写 Dart，能被分析器和单测验证，不再靠字符串拼业务代码。
 */

const QUOTE = /[\\"$]/g;

function dartString(text: string): string {
  return `"${text.replace(QUOTE, (c) => `\\${c}`).replace(/\n/g, "\\n")}"`;
}

function entityConst(entity: PresentedEntity): string {
  return `entity${pascalCase(entity.name)}`;
}

export function routePath(screenId: string): string {
  if (screenId === "match_list" || screenId === "main_list") return "/matches";
  if (screenId === "profile") return "/profile";
  return `/${screenId.replace(/_/g, "-")}`;
}

export type PageContext = {
  spec: AppSpec;
  entities: PresentedEntity[];
  cart?: CartSetup;
};

type Context = PageContext;

type CartSetup = {
  cart: PresentedEntity;
  order: PresentedEntity;
  priceField: string;
  quantityField: string;
  totalField: string;
  statusField?: string;
  addressField?: string;
  checkoutRoute: string;
  ordersRoute?: string;
  /** 有优惠券实体时结算可选券抵扣 */
  coupon?: CouponSetup;
};

function findEntity(context: Context, name?: string): PresentedEntity | undefined {
  if (!name) return undefined;
  const key = name.toLowerCase();
  return context.entities.find((e) => e.name.toLowerCase() === key || e.table === key);
}

function screensOf(spec: AppSpec, entity: PresentedEntity, type: string): AppSpecScreen[] {
  return spec.screens.filter(
    (s) => s.type === type && s.entity?.toLowerCase() === entity.name.toLowerCase()
  );
}

function findCartSetup(spec: AppSpec, entities: PresentedEntity[]): CartSetup | undefined {
  const checkout = spec.screens.find((s) => s.type === "payment");
  if (!checkout) return undefined;
  const cart = entities.find((e) => /cart|basket/.test(e.name.toLowerCase()));
  const order = entities.find((e) => /order/.test(e.name.toLowerCase()) && e.priceField);
  if (!cart || !order) return undefined;
  const quantityField = cart.fields.find((f) => /^(qty|quantity|count)$/.test(f.name))?.name;
  if (!cart.priceField || !quantityField || !order.priceField) return undefined;
  const orderList = screensOf(spec, order, "list")[0];
  return {
    cart,
    order,
    priceField: cart.priceField,
    quantityField,
    totalField: order.fields.find((f) => /^(total|total_price|amount)$/.test(f.name))?.name
      ?? order.priceField,
    statusField: order.statusField,
    addressField: order.fields.find((f) => f.name === "address")?.name,
    checkoutRoute: routePath(checkout.id),
    ordersRoute: orderList ? routePath(orderList.id) : undefined,
    coupon: findCouponSetup(entities, order)
  };
}

export function buildPageContext(spec: AppSpec): Context {
  const entities = presentEntities(spec);
  return { spec, entities, cart: findCartSetup(spec, entities) };
}

function fieldLiteral(field: PresentedField): string {
  const extras: string[] = [];
  if (field.required) extras.push("required: true");
  if (field.target) extras.push(`target: ${dartString(field.target)}`);
  if (field.options.length > 0) {
    extras.push(`options: [${field.options.map(dartString).join(", ")}]`);
  }
  if (!field.inForm) extras.push("inForm: false");
  const tail = extras.length > 0 ? `, ${extras.join(", ")}` : "";
  return `    FieldDef(${dartString(field.name)}, ${dartString(field.label)}, FieldKind.${field.kind}${tail}),`;
}

function routeArg(name: string, screen?: AppSpecScreen): string {
  return screen ? `\n  ${name}: ${dartString(routePath(screen.id))},` : "";
}

function optionalField(name: string, value?: string): string {
  return value ? `\n  ${name}: ${dartString(value)},` : "";
}

export function aggregateTermLiteral(term: AppSpecAggregateTerm, entities: PresentedEntity[]): string {
  const entity = entities.find((item) => item.name === term.entity);
  if (!entity) throw new Error(`Unknown aggregate entity: ${term.entity}`);
  const parts = [`table: ${dartString(entity.table)}`];
  if (term.sum) parts.push(`sumField: ${dartString(term.sum)}`);
  if (term.sign === -1) parts.push("sign: -1");
  for (const key of ["where", "match"] as const) {
    if (term[key]) parts.push(`${key}: {${Object.entries(term[key]).map(([field, value]) => `${dartString(field)}: ${dartString(value)}`).join(", ")}}`);
  }
  if (term.month) {
    parts.push(`monthField: ${dartString(term.month.field)}`);
    if (term.month.from) parts.push(`monthFrom: ${dartString(term.month.from)}`);
  }
  if (term.dueWithin) parts.push(`dueField: ${dartString(term.dueWithin.field)}, dueDays: ${term.dueWithin.days}`);
  return `AggregateTerm(${parts.join(", ")})`;
}

function entityLiteral(entity: PresentedEntity, spec: AppSpec, entities: PresentedEntity[]): string {
  const children = entity.children
    .map((c) => `    EntityChild(${dartString(c.table)}, ${dartString(c.foreignKey)}, ${dartString(c.label)}),`)
    .join("\n");
  const derived = entity.derived?.map((item) => {
    const parts = [`field: ${dartString(item.field)}`, `label: ${dartString(item.label)}`,
      `terms: [${item.terms.map((term) => aggregateTermLiteral(term, entities)).join(", ")}]`];
    if (item.initial) parts.push(`initial: ${dartString(item.initial)}`);
    if (item.money) parts.push("money: true");
    return `    DerivedField(${parts.join(", ")}),`;
  }).join("\n");
  return `const ${entityConst(entity)} = EntityDef(
  table: ${dartString(entity.table)},
  label: ${dartString(entity.label)},
  titleField: ${dartString(entity.titleField)},
  ownerField: ${dartString(entity.ownerField)},
  icon: ${entity.icon},${entity.readOnly ? "\n  readOnly: true," : ""}${entity.catalog ? "\n  catalog: true," : ""}${optionalField("subtitleField", entity.subtitleField)}${optionalField("imageField", entity.imageField)}${optionalField("priceField", entity.priceField)}${optionalField("statusField", entity.statusField)}${optionalField("dateField", entity.dateField)}${optionalField("timeStartField", entity.timeStartField)}${optionalField("timeEndField", entity.timeEndField)}${routeArg("listRoute", screensOf(spec, entity, "list")[0])}${routeArg("detailRoute", screensOf(spec, entity, "detail")[0])}${routeArg("formRoute", screensOf(spec, entity, "form")[0])}
  fields: [
${entity.fields.map(fieldLiteral).join("\n")}
  ],
  children: [
${children}
  ],${derived ? `\n  derived: [\n${derived}\n  ],` : ""}
);`;
}

function seedLiteral(value: SeedValue): string {
  if (typeof value === "string") return dartString(value);
  if (Array.isArray(value)) return `[${value.map(dartString).join(", ")}]`;
  if (typeof value === "object") return `_daysFromNow(${value.daysFromNow})`;
  return String(value);
}

function seedRows(entity: PresentedEntity): string {
  const rows = seedRowsFor(entity).map((row) => {
    const pairs = Object.entries(row).map(([name, value]) => `${dartString(name)}: ${seedLiteral(value)}`);
    return `      {${pairs.join(", ")}},`;
  });
  return `    ${dartString(entity.table)}: [\n${rows.join("\n")}\n    ],`;
}

export function emitAppSchemaDart(context: Context): string {
  const { entities, spec } = context;
  const hasChat = spec.screens.some((s) => s.type === "chat");
  const registered = entities.map(entityConst);
  if (hasChat) registered.push("chatRoomEntity", "chatMemberEntity", "chatMessageEntity");
  const seeded = entities.filter((e) => !isUserDataEntity(e));
  const seedSource = seeded.map(seedRows).join("\n");
  // 演示数据里没有相对日期时不生成这个函数，否则 dart analyze 报 unused_element
  const daysHelper = seedSource.includes("_daysFromNow(")
    ? `String _daysFromNow(int days) =>
    DateTime.now().add(Duration(days: days)).toIso8601String();

`
    : "";
  return `import "package:flutter/material.dart";

import "../core/entity/entity_schema.dart";
${hasChat ? 'import "../core/entity/chat_views.dart";\n' : ""}
${entities.map((e) => entityLiteral(e, spec, entities)).join("\n\n")}

${daysHelper}/// 没有连接后端时的演示数据，首次打开写入本机
Map<String, List<Map<String, dynamic>>> _seed() => {
${seedSource}
    };

void registerAppSchema() {
  EntityRegistry.register(
    <EntityDef>[${registered.join(", ")}],
    seed: _seed(),
    tabRoutes: const {${resolveTabScreens(spec).map((s) => dartString(routePath(s.id))).join(", ")}},
  );
}

/// 让未使用图标的 Spec 也能通过 import 检查
const appSchemaIcon = Icons.apps;
`;
}

function pageImports(extra: string[] = []): string {
  return [
    'import "package:flutter/material.dart";',
    "",
    ...extra,
    'import "../app_schema.dart";'
  ].join("\n");
}

/** to 可以是屏幕 id，也可以是 new:实体 表示打开该实体的新建表单；都能带查询串 */
function actionRoute(to: string, context: Context): string {
  const [target, query] = to.split("?");
  const suffix = query ? `?${query}` : "";
  if (!target.startsWith("new:")) return routePath(target) + suffix;
  const entity = findEntity(context, target.slice(4));
  if (!entity) throw new Error(`动作指向未声明的实体：${target}`);
  const form = screensOf(context.spec, entity, "form")[0];
  return (form ? routePath(form.id) : `/entity/${entity.table}/new`) + suffix;
}

function actionLiteral(action: AppSpecAction, context: Context): string {
  const kind = `ActionKind.${action.kind}`;
  const parts = [`label: ${dartString(action.label)}`, `kind: ${kind}`];
  if (action.icon) parts.push(`icon: Icons.${action.icon}`);
  const target = findEntity(context, action.entity);
  if (target) parts.push(`target: ${dartString(target.table)}`);
  if (action.values) {
    const entries = Object.entries(action.values).map(([key, value]) => {
      const literal = typeof value === "string" ? dartString(value) : JSON.stringify(value);
      return `${dartString(key)}: ${literal}`;
    });
    parts.push(`values: {${entries.join(", ")}}`);
  }
  if (action.mergeOn) parts.push(`mergeOn: ${dartString(action.mergeOn)}`);
  if (action.increment) parts.push(`incrementField: ${dartString(action.increment)}`);
  if (action.to) parts.push(`route: ${dartString(actionRoute(action.to, context))}`);
  if (action.message) parts.push(`message: ${dartString(action.message)}`);
  if (action.confirm) parts.push(`confirm: ${dartString(action.confirm)}`);
  if (action.when) {
    const entries = Object.entries(action.when)
      .map(([key, value]) => `${dartString(key)}: ${dartString(value)}`);
    parts.push(`visibleWhen: {${entries.join(", ")}}`);
  }
  return `EntityAction(${parts.join(", ")})`;
}

function actionsArg(screen: AppSpecScreen, name: string, context: Context): string {
  const actions = screen.actions ?? [];
  if (actions.length === 0) return "";
  const items = actions.map((a) => `          ${actionLiteral(a, context)},`).join("\n");
  return `\n        ${name}: const [\n${items}\n        ],`;
}

function actionsImport(screen: AppSpecScreen): string[] {
  return (screen.actions ?? []).length > 0
    ? ['import "../../core/entity/entity_actions.dart";']
    : [];
}

function requireEntity(screen: AppSpecScreen, context: Context): PresentedEntity {
  const entity = findEntity(context, screen.entity);
  if (!entity) throw new Error(`屏幕 ${screen.id} 没有绑定实体：${screen.entity ?? "未声明"}`);
  return entity;
}

export function emitEntityListPage(screen: AppSpecScreen, context: Context): string {
  const entity = requireEntity(screen, context);
  const className = flutterPageClassName(screen);
  const cart = context.cart;
  const isCart = cart?.cart.name === entity.name;
  const isOrder = cart?.order.name === entity.name;
  const grid = screen.type === "card_grid";
  const searchOnly = /search|搜索/.test(`${screen.id}${screen.title}`);
  const canCreate = !isCart && !isOrder && !searchOnly && !entity.mutual;
  const imports = [
    'import "../../core/entity/entity_list_view.dart";',
    ...actionsImport(screen),
    ...(isCart ? ['import "../../core/entity/entity_checkout_view.dart";'] : [])
  ];
  const footer = isCart
    ? `\n        footerBuilder: (context, rows, reload) => CartSummaryBar(
          rows: rows,
          priceField: ${dartString(cart.priceField)},
          quantityField: ${dartString(cart.quantityField)},
          checkoutRoute: ${dartString(cart.checkoutRoute)},
        ),`
    : "";
  return `${pageImports(imports)}

class ${className} extends StatelessWidget {
  const ${className}({super.key, this.where = const {}});

  final Map<String, String> where;

  @override
  Widget build(BuildContext context) => EntityListView(
        entity: ${entityConst(entity)},
        title: ${dartString(screen.title)},
        where: where,${grid ? "\n        layout: EntityListLayout.grid," : ""}${canCreate ? "" : "\n        canCreate: false,"}${sortArgs(screen)}${scopeArgs(screen, context)}${actionsArg(screen, "rowActions", context)}${footer}
      );
}
`;
}

/** 范围过滤：只看自己的、只看关注的人的 */
function scopeArgs(screen: AppSpecScreen, context: Context): string {
  const parts: string[] = [];
  if (screen.mine) parts.push("\n        mine: true,");
  const within = screen.within;
  const source = within ? findEntity(context, within.entity) : undefined;
  if (within && source) {
    parts.push(`\n        within: const ListWithin(field: ${dartString(within.field)}, table: ${dartString(source.table)}, value: ${dartString(within.value)}),`);
  }
  if (screen.filters?.length) parts.push(`\n        filters: const [${screen.filters.map(dartString).join(", ")}],`);
  return parts.join("");
}

function sortArgs(screen: AppSpecScreen): string {
  if (!screen.sort) return "";
  const ascending = screen.sort.ascending ? "\n        ascending: true," : "";
  return `\n        orderBy: ${dartString(screen.sort.field)},${ascending}`;
}

export function usesVideoPlayer(context: Context): boolean {
  return context.entities.some((e) => e.videoField) ;
}

export function emitEntityDetailPage(screen: AppSpecScreen, context: Context): string {
  const entity = requireEntity(screen, context);
  const className = flutterPageClassName(screen);
  const video = entity.videoField;
  const videoImport = video ? ['import "../../core/entity/entity_video_box.dart";'] : [];
  const header = video
    ? `\n        headerBuilder: (row) => EntityVideoBox(url: "\${row[${dartString(video)}] ?? ""}"),`
    : "";
  return `${pageImports(['import "../../core/entity/entity_detail_view.dart";', ...videoImport, ...actionsImport(screen)])}

class ${className} extends StatelessWidget {
  const ${className}({super.key, required this.itemId});

  final String itemId;

  @override
  Widget build(BuildContext context) => EntityDetailView(
        entity: ${entityConst(entity)},
        itemId: itemId,
        title: ${dartString(screen.title)},${header}${actionsArg(screen, "actions", context)}
      );
}
`;
}

export function emitEntityFormPage(screen: AppSpecScreen, context: Context): string {
  const entity = requireEntity(screen, context);
  const className = flutterPageClassName(screen);
  return `${pageImports(['import "../../core/entity/entity_form_view.dart";'])}

class ${className} extends StatelessWidget {
  const ${className}({super.key, this.itemId, this.initial = const {}});

  final String? itemId;
  final Map<String, String> initial;

  @override
  Widget build(BuildContext context) => EntityFormView(
        entity: ${entityConst(entity)},
        title: ${dartString(screen.title)},
        itemId: itemId,
        initial: initial,${screen.then ? `\n        successRoute: ${dartString(routePath(screen.then))},` : ""}
      );
}
`;
}

/** 总览页和菜单共用：不在底部 Tab 上的功能入口（总览页调用时排除当前看板自身，防止自指按钮） */
export function secondaryEntries(
  context: Context,
  excludeScreenId?: string,
): Array<{ label: string; route: string; icon: string }> {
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
      return !entity || screensOf(spec, entity, "list").length === 0;
    })
    .map((s) => ({
      label: s.title,
      route: routePath(s.id),
      icon: findEntity(context, s.entity)?.icon ?? "Icons.apps_outlined"
    }));
}

function entryLiterals(
  context: Context,
  indent: string,
  excludeScreenId?: string,
): string {
  return secondaryEntries(context, excludeScreenId)
    .map((e) => `${indent}DashboardEntry(${dartString(e.label)}, ${dartString(e.route)}, ${e.icon}),`)
    .join("\n");
}

export function emitCustomFeaturesDart(): string {
  return `import "package:go_router/go_router.dart";

import "../core/entity/entity_dashboard_view.dart";

/// 差异化功能注册槽位（由 lib/feature-forge 按需覆写，未启用或全部降级时为空列表）
List<RouteBase> buildCustomFeatureRoutes() => const <RouteBase>[];

/// 首页总览与"我的"页共享的差异化功能入口
const customFeatureEntries = <DashboardEntry>[];

/// 差异化功能新增的云端用户表（供隐私「删除全部数据」同步清理）
const customFeatureTables = <String>[];
`;
}

export function emitAppMenuDart(context: Context): string {
  const literals = entryLiterals(context, "  ");
  return `import "package:flutter/material.dart";

import "../core/entity/entity_dashboard_view.dart";
import "custom_features.dart";

/// 不在底部 Tab 上的功能入口，显示在"我的"页
const appMenuEntries = <DashboardEntry>[
${literals ? `${literals}\n` : ""}  ...customFeatureEntries,
];

/// 让菜单为空的 Spec 也能通过 import 检查
const appMenuIcon = Icons.apps;
`;
}

function dashboardMetrics(context: Context, screen: AppSpecScreen): string {
  if (screen.metrics !== undefined) {
    return screen.metrics.map((metric) => {
      const parts = [`label: ${dartString(metric.label)}`,
        `terms: [${metric.terms.map((term) => aggregateTermLiteral(term, context.entities)).join(", ")}]`];
      if (metric.money) parts.push("money: true");
      if (metric.to) parts.push(`route: ${dartString(routePath(metric.to))}`);
      return `          DashboardMetric(${parts.join(", ")}),`;
    }).join("\n");
  }
  const candidates = [...context.entities]
    .sort((a, b) => Number(isUserDataEntity(a)) - Number(isUserDataEntity(b)))
    .slice(0, 4);
  return candidates
    .map((entity) => {
      const route = screensOf(context.spec, entity, "list")[0];
      const parts = [
        `label: ${dartString(`全部${entity.label}`)}`,
        `table: ${dartString(entity.table)}`,
        `icon: ${entity.icon}`
      ];
      if (route) parts.push(`route: ${dartString(routePath(route.id))}`);
      return `          DashboardMetric(${parts.join(", ")}),`;
    })
    .join("\n");
}

export function emitDashboardPage(screen: AppSpecScreen, context: Context): string {
  const className = flutterPageClassName(screen);
  const recent = findEntity(context, screen.entity) ?? context.entities[0];
  const literals = entryLiterals(context, "          ", screen.id);
  return `import "package:flutter/material.dart";

import "../../core/entity/entity_dashboard_view.dart";
${screen.metrics?.length ? 'import "../../core/entity/entity_schema.dart";\n' : ""}import "../custom_features.dart";

class ${className} extends StatelessWidget {
  const ${className}({super.key});

  @override
  Widget build(BuildContext context) => EntityDashboardView(
        title: ${dartString(screen.title)},
        route: ${dartString(routePath(screen.id))},
        metrics: const [
${dashboardMetrics(context, screen)}
        ],
        entries: const [
${literals ? `${literals}\n` : ""}          ...customFeatureEntries,
        ],${recent ? `\n        recentTable: ${dartString(recent.table)},` : ""}
      );
}
`;
}

export function emitChartPage(screen: AppSpecScreen, context: Context): string {
  const entity = requireEntity(screen, context);
  const className = flutterPageClassName(screen);
  const group = screen.chart?.groupBy ?? entity.statusField
    ?? entity.fields.find((f) => /category|type|group/.test(f.name))?.name
    ?? entity.titleField;
  const value = screen.chart?.sum ?? entity.priceField
    ?? entity.fields.find((f) => f.kind === "integer" || f.kind === "decimal")?.name;
  return `${pageImports(['import "../../core/entity/entity_chart_view.dart";'])}

class ${className} extends StatelessWidget {
  const ${className}({super.key});

  @override
  Widget build(BuildContext context) => EntityChartView(
        entity: ${entityConst(entity)},
        title: ${dartString(screen.title)},
        route: ${dartString(routePath(screen.id))},
        groupField: ${dartString(group)},${value ? `\n        valueField: ${dartString(value)},` : ""}${screen.chart?.splitBy ? `\n        splitField: ${dartString(screen.chart.splitBy)},` : ""}${screen.chart?.money ? "\n        money: true," : ""}
      );
}
`;
}

export function emitCalendarPage(screen: AppSpecScreen, context: Context): string {
  const entity = requireEntity(screen, context);
  const className = flutterPageClassName(screen);
  return `${pageImports(['import "../../core/entity/entity_calendar_view.dart";'])}

class ${className} extends StatelessWidget {
  const ${className}({super.key});

  @override
  Widget build(BuildContext context) => EntityCalendarView(
        entity: ${entityConst(entity)},
        title: ${dartString(screen.title)},
        dateField: ${dartString(entity.dateField ?? "created_at")},
      );
}
`;
}

export function emitKanbanPage(screen: AppSpecScreen, context: Context): string {
  const entity = requireEntity(screen, context);
  const className = flutterPageClassName(screen);
  const status = entity.statusField ?? "status";
  const options = entity.fields.find((f) => f.name === status)?.options ?? [];
  const columns = options.length > 0 ? options : ["pending", "in_progress", "completed"];
  return `${pageImports(['import "../../core/entity/entity_kanban_view.dart";'])}

class ${className} extends StatelessWidget {
  const ${className}({super.key});

  @override
  Widget build(BuildContext context) => EntityKanbanView(
        entity: ${entityConst(entity)},
        title: ${dartString(screen.title)},
        statusField: ${dartString(status)},
        columns: const [${columns.map(dartString).join(", ")}],${sortArgs(screen)}
        route: ${dartString(routePath(screen.id))},
      );
}
`;
}

/** 滑动卡片：右滑、左滑各执行一个动作，记下过的对象不再出现 */
export function emitSwipePage(screen: AppSpecScreen, context: Context): string {
  const entity = requireEntity(screen, context);
  const className = flutterPageClassName(screen);
  const swipe = (side: "right" | "left") => {
    const action = screen.actions?.find((item) => item.swipe === side);
    return action ? `\n        ${side}: const ${actionLiteral(action, context)},` : "";
  };
  const without = (screen.without ?? []).flatMap((item) => {
    const source = findEntity(context, item.entity);
    return source
      ? [`ListWithin(field: ${dartString(item.field)}, table: ${dartString(source.table)}, value: ${dartString(item.value)})`]
      : [];
  });
  const facts = swipeFacts(entity);
  // 只引用用到的，否则 dart analyze 报 unused_import
  const hasAction = screen.actions?.some((item) => item.swipe === "right" || item.swipe === "left") ?? false;
  return `${pageImports([
    ...(hasAction ? ['import "../../core/entity/entity_actions.dart";'] : []),
    ...(without.length > 0 ? ['import "../../core/entity/entity_list_view.dart" show ListWithin;'] : []),
    'import "../../core/entity/entity_swipe_view.dart";',
  ])}

class ${className} extends StatelessWidget {
  const ${className}({super.key});

  @override
  Widget build(BuildContext context) => EntitySwipeView(
        entity: ${entityConst(entity)},
        title: ${dartString(screen.title)},${swipe("right")}${swipe("left")}${without.length > 0 ? `\n        without: const [${without.join(", ")}],` : ""}${screen.filters?.length ? `\n        filters: const [${screen.filters.map(dartString).join(", ")}],` : ""}${facts.length > 0 ? `\n        facts: const [${facts.map(dartString).join(", ")}],` : ""}
        route: ${dartString(routePath(screen.id))},
      );
}
`;
}

export function emitChatPage(screen: AppSpecScreen): string {
  const className = flutterPageClassName(screen);
  return `import "package:flutter/material.dart";

import "../../core/entity/chat_views.dart";

class ${className} extends StatelessWidget {
  const ${className}({super.key});

  @override
  Widget build(BuildContext context) => ChatListView(title: ${dartString(screen.title)}, route: ${dartString(routePath(screen.id))});
}
`;
}

function emitAmountPaymentPage(screen: AppSpecScreen, context: Context): string {
  const order = context.entities.find((e) => /order|payment|transaction/.test(e.name.toLowerCase()) && e.priceField);
  if (!order) throw new Error("支付屏幕没有可写入的订单实体");
  const className = flutterPageClassName(screen);
  const orders = screensOf(context.spec, order, "list")[0];
  return `${pageImports(['import "../../core/entity/entity_checkout_view.dart";'])}

class ${className} extends StatelessWidget {
  const ${className}({super.key});

  @override
  Widget build(BuildContext context) => EntityPaymentView(
        title: ${dartString(screen.title)},
        order: ${entityConst(order)},
        amountField: ${dartString(order.priceField ?? "amount")},${order.statusField ? `\n        statusField: ${dartString(order.statusField)},` : ""}${orders ? `\n        ordersRoute: ${dartString(routePath(orders.id))},` : ""}
      );
}
`;
}

/** 今日天气用真实接口，不读本地表 */
export function emitWeatherTodayPage(screen: AppSpecScreen, context: Context): string {
  const city = context.entities.find((e) => /city/.test(e.name.toLowerCase()) || e.fields.some((f) => f.name === "latitude"));
  if (!city) return emitDashboardPage(screen, context);
  const className = flutterPageClassName(screen);
  return `${pageImports(['import "../../features/weather/views/weather_today_view.dart";'])}

class ${className} extends StatelessWidget {
  const ${className}({super.key});

  @override
  Widget build(BuildContext context) => WeatherTodayView(
        title: ${dartString(screen.title)},
        cities: ${entityConst(city)},
      );
}
`;
}

function couponArg(coupon?: CouponSetup): string {
  if (!coupon) return "";
  const optional = [
    coupon.minField ? `\n          minField: ${dartString(coupon.minField)},` : "",
    coupon.expireField ? `\n          expireField: ${dartString(coupon.expireField)},` : ""
  ].join("");
  return `\n        coupon: const CheckoutCoupon(
          entity: ${entityConst(coupon.coupon)},
          discountField: ${dartString(coupon.discountField)},
          orderCouponField: ${dartString(coupon.orderCouponField)},
          orderDiscountField: ${dartString(coupon.orderDiscountField)},${optional}
        ),`;
}

export function emitCheckoutPage(screen: AppSpecScreen, context: Context): string {
  const cart = context.cart;
  if (!cart) return emitAmountPaymentPage(screen, context);
  const className = flutterPageClassName(screen);
  return `${pageImports(['import "../../core/entity/entity_checkout_view.dart";'])}

class ${className} extends StatelessWidget {
  const ${className}({super.key});

  @override
  Widget build(BuildContext context) => EntityCheckoutView(
        title: ${dartString(screen.title)},
        cart: ${entityConst(cart.cart)},
        order: ${entityConst(cart.order)},
        priceField: ${dartString(cart.priceField)},
        quantityField: ${dartString(cart.quantityField)},
        totalField: ${dartString(cart.totalField)},${optionalField("statusField", cart.statusField).replace("\n  ", "\n        ")}${optionalField("addressField", cart.addressField).replace("\n  ", "\n        ")}${cart.ordersRoute ? `\n        ordersRoute: ${dartString(cart.ordersRoute)},` : ""}${couponArg(cart.coupon)}
      );
}
`;
}
