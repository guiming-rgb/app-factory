import type { AppSpec, AppSpecAction, AppSpecScreen } from "@/lib/app-spec/types";
import { resolveTabScreens } from "@/lib/app-spec/resolve-tabs";
import {
  isUserDataEntity,
  presentEntities,
  type PresentedEntity,
  type PresentedField
} from "@/lib/app-spec/entity-presentation";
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

type Context = {
  spec: AppSpec;
  entities: PresentedEntity[];
  cart?: CartSetup;
};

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
    ordersRoute: orderList ? routePath(orderList.id) : undefined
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

function entityLiteral(entity: PresentedEntity, spec: AppSpec): string {
  const children = entity.children
    .map((c) => `    EntityChild(${dartString(c.table)}, ${dartString(c.foreignKey)}, ${dartString(c.label)}),`)
    .join("\n");
  return `const ${entityConst(entity)} = EntityDef(
  table: ${dartString(entity.table)},
  label: ${dartString(entity.label)},
  titleField: ${dartString(entity.titleField)},
  ownerField: ${dartString(entity.ownerField)},
  icon: ${entity.icon},${optionalField("subtitleField", entity.subtitleField)}${optionalField("imageField", entity.imageField)}${optionalField("priceField", entity.priceField)}${optionalField("statusField", entity.statusField)}${optionalField("dateField", entity.dateField)}${routeArg("listRoute", screensOf(spec, entity, "list")[0])}${routeArg("detailRoute", screensOf(spec, entity, "detail")[0])}${routeArg("formRoute", screensOf(spec, entity, "form")[0])}
  fields: [
${entity.fields.map(fieldLiteral).join("\n")}
  ],
  children: [
${children}
  ],
);`;
}

const SAMPLE_MONEY = [29.9, 59, 128, 199, 268, 399];

function seedValue(field: PresentedField, entity: PresentedEntity, index: number): string | null {
  if (field.name === "id") return dartString(`seed-${entity.table}-${index}`);
  if (/^(owner_id|user_id)$/.test(field.name)) return null;
  const order = index + 1;
  switch (field.kind) {
    case "money": return String(SAMPLE_MONEY[index % SAMPLE_MONEY.length]);
    case "rating": return (4.2 + index * 0.1).toFixed(1);
    case "integer": return String(order * 12);
    case "decimal": return (order * 1.5).toFixed(1);
    case "boolean": return index % 2 === 0 ? "true" : "false";
    case "date":
    case "dateTime": return `_daysFromNow(${index - 2})`;
    case "image": return dartString(`https://picsum.photos/seed/${entity.table}${index}/600/400`);
    case "gallery": return `[${dartString(`https://picsum.photos/seed/${entity.table}${index}/600/400`)}]`;
    case "choice": return field.options.length > 0 ? dartString(field.options[index % field.options.length]) : null;
    case "relation": return field.target ? dartString(`seed-${field.target}-${index % 6}`) : null;
    case "longText": return dartString(`${entity.label}${order}的说明内容`);
    case "json": return null;
    default:
      if (field.name === entity.titleField) return dartString(`${entity.label} ${order}`);
      return field.name.endsWith("_id") ? null : dartString(`${field.label} ${order}`);
  }
}

function seedRows(entity: PresentedEntity): string {
  const rows: string[] = [];
  for (let index = 0; index < 6; index++) {
    const pairs = entity.fields
      .map((field) => [field.name, seedValue(field, entity, index)] as const)
      .filter((pair): pair is readonly [string, string] => pair[1] !== null)
      .map(([name, value]) => `${dartString(name)}: ${value}`);
    rows.push(`      {${pairs.join(", ")}},`);
  }
  return `    ${dartString(entity.table)}: [\n${rows.join("\n")}\n    ],`;
}

export function emitAppSchemaDart(context: Context): string {
  const { entities, spec } = context;
  const hasChat = spec.screens.some((s) => s.type === "chat");
  const registered = entities.map(entityConst);
  if (hasChat) registered.push("chatRoomEntity", "chatMessageEntity");
  const seeded = entities.filter((e) => !isUserDataEntity(e));
  return `import "package:flutter/material.dart";

import "../core/entity/entity_schema.dart";
${hasChat ? 'import "../core/entity/chat_views.dart";\n' : ""}
${entities.map((e) => entityLiteral(e, spec)).join("\n\n")}

String _daysFromNow(int days) =>
    DateTime.now().add(Duration(days: days)).toIso8601String();

/// 没有连接后端时的演示数据，首次打开写入本机
Map<String, List<Map<String, dynamic>>> _seed() => {
${seeded.map(seedRows).join("\n")}
    };

void registerAppSchema() {
  EntityRegistry.register(
    <EntityDef>[${registered.join(", ")}],
    seed: _seed(),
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
  if (action.to) {
    const [screenId, query] = action.to.split("?");
    parts.push(`route: ${dartString(routePath(screenId) + (query ? `?${query}` : ""))}`);
  }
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
  const canCreate = !isCart && !isOrder && !searchOnly;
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
        where: where,${grid ? "\n        layout: EntityListLayout.grid," : ""}${canCreate ? "" : "\n        canCreate: false,"}${actionsArg(screen, "rowActions", context)}${footer}
      );
}
`;
}

export function emitEntityDetailPage(screen: AppSpecScreen, context: Context): string {
  const entity = requireEntity(screen, context);
  const className = flutterPageClassName(screen);
  return `${pageImports(['import "../../core/entity/entity_detail_view.dart";', ...actionsImport(screen)])}

class ${className} extends StatelessWidget {
  const ${className}({super.key, required this.itemId});

  final String itemId;

  @override
  Widget build(BuildContext context) => EntityDetailView(
        entity: ${entityConst(entity)},
        itemId: itemId,
        title: ${dartString(screen.title)},${actionsArg(screen, "actions", context)}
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
        initial: initial,
      );
}
`;
}

/** 总览页和菜单共用：不在底部 Tab 上的功能入口 */
export function secondaryEntries(context: Context): Array<{ label: string; route: string; icon: string }> {
  const { spec } = context;
  const tabIds = new Set(resolveTabScreens(spec).map((s) => s.id));
  return spec.screens
    .filter((s) => !tabIds.has(s.id))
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

function entryLiterals(context: Context, indent: string): string {
  return secondaryEntries(context)
    .map((e) => `${indent}DashboardEntry(${dartString(e.label)}, ${dartString(e.route)}, ${e.icon}),`)
    .join("\n");
}

export function emitAppMenuDart(context: Context): string {
  return `import "package:flutter/material.dart";

import "../core/entity/entity_dashboard_view.dart";

/// 不在底部 Tab 上的功能入口，显示在"我的"页
const appMenuEntries = <DashboardEntry>[
${entryLiterals(context, "  ")}
];

/// 让菜单为空的 Spec 也能通过 import 检查
const appMenuIcon = Icons.apps;
`;
}

function dashboardMetrics(context: Context): string {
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
  return `import "package:flutter/material.dart";

import "../../core/entity/entity_dashboard_view.dart";

class ${className} extends StatelessWidget {
  const ${className}({super.key});

  @override
  Widget build(BuildContext context) => EntityDashboardView(
        title: ${dartString(screen.title)},
        metrics: const [
${dashboardMetrics(context)}
        ],
        entries: const [
${entryLiterals(context, "          ")}
        ],${recent ? `\n        recentTable: ${dartString(recent.table)},` : ""}
      );
}
`;
}

export function emitChartPage(screen: AppSpecScreen, context: Context): string {
  const entity = requireEntity(screen, context);
  const className = flutterPageClassName(screen);
  const group = entity.statusField
    ?? entity.fields.find((f) => /category|type|group/.test(f.name))?.name
    ?? entity.titleField;
  const value = entity.priceField
    ?? entity.fields.find((f) => f.kind === "integer" || f.kind === "decimal")?.name;
  return `${pageImports(['import "../../core/entity/entity_chart_view.dart";'])}

class ${className} extends StatelessWidget {
  const ${className}({super.key});

  @override
  Widget build(BuildContext context) => EntityChartView(
        entity: ${entityConst(entity)},
        title: ${dartString(screen.title)},
        groupField: ${dartString(group)},${value ? `\n        valueField: ${dartString(value)},` : ""}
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
        columns: const [${columns.map(dartString).join(", ")}],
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
  Widget build(BuildContext context) => ChatListView(title: ${dartString(screen.title)});
}
`;
}

export function emitCheckoutPage(screen: AppSpecScreen, context: Context): string | null {
  const cart = context.cart;
  if (!cart) return null;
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
        totalField: ${dartString(cart.totalField)},${optionalField("statusField", cart.statusField).replace("\n  ", "\n        ")}${optionalField("addressField", cart.addressField).replace("\n  ", "\n        ")}${cart.ordersRoute ? `\n        ordersRoute: ${dartString(cart.ordersRoute)},` : ""}
      );
}
`;
}
