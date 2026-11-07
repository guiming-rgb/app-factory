import type { AppSpec, AppSpecAction, AppSpecScreen } from "@/lib/app-spec/types";
import type { PresentedEntity } from "@/lib/app-spec/entity-presentation";
import { pageWidgetRef } from "./dart-emit";
import { routePath, type PageContext } from "./emit-entity-pages";
import { pascalCase } from "./screen-page-names";

/**
 * 给每个生成的 App 写一份流程测试：页面能打开、表单能保存、动作能执行、购物车能结算。
 * 门禁用它验证生成物真的能跑，用户拿到后也能自己跑。
 */

/** 这些页面有持续动画或依赖真机能力，只验证能打开，不等动画结束 */
const ANIMATED_TYPES = new Set(["game", "map", "call", "iot", "ar", "medical", "automotive"]);

function quote(text: string): string {
  return `"${text.replace(/[\\"$]/g, (c) => `\\${c}`)}"`;
}

function entityConst(entity: PresentedEntity): string {
  return `entity${pascalCase(entity.name)}`;
}

function findEntity(context: PageContext, name?: string): PresentedEntity | undefined {
  if (!name) return undefined;
  const key = name.toLowerCase();
  return context.entities.find((e) => e.name.toLowerCase() === key);
}

function openScreenTest(screen: AppSpecScreen, context: PageContext): string {
  const path = routePath(screen.id);
  const settle = ANIMATED_TYPES.has(screen.type) ? "shortSettle" : "settle";
  const entity = findEntity(context, screen.entity);
  const route = screen.type === "detail" && entity
    ? `${entityConst(entity)}.detailPath(await firstRowId(tester, ${entityConst(entity)}))`
    : quote(path);
  return `  testWidgets(${quote(`打开 ${screen.id}`)}, (tester) async {
    final router = await boot(tester);
    unawaited(openRouteWith(router, ${route}));
    await ${settle}(tester);
    expect(find.byType(Scaffold), findsWidgets);
  });`;
}

const TEXT_KINDS = new Set(["text", "longText", "image"]);
const NUMBER_KINDS = new Set(["integer", "decimal", "money", "rating"]);

/** 标题和必填字段都填上，否则表单校验不过 */
function formFillLines(entity: PresentedEntity): string {
  const title = entity.fields.find((f) => f.name === entity.titleField);
  const targets = entity.fields.filter(
    (f) => f.inForm && (f.required || f === title) && (TEXT_KINDS.has(f.kind) || NUMBER_KINDS.has(f.kind)),
  );
  return targets
    .map((f) => {
      const value = NUMBER_KINDS.has(f.kind) ? "1" : "流程测试";
      return `    await tester.enterText(find.widgetWithText(TextFormField, ${quote(f.label)}), ${quote(value)});\n`;
    })
    .join("");
}

function createTest(entity: PresentedEntity): string {
  const fill = formFillLines(entity);
  return `  testWidgets(${quote(`新建 ${entity.name}`)}, (tester) async {
    final router = await boot(tester);
    final before = await countRows(tester, ${entityConst(entity)});
    unawaited(openRouteWith(router, ${entityConst(entity)}.newPath()));
    await settle(tester);
${fill}    final save = find.text("保存");
    await tester.ensureVisible(save);
    await tester.pumpAndSettle();
    await tester.tap(save);
    await settle(tester);
    expect(find.textContaining("保存失败"), findsNothing);
    expect(await countRows(tester, ${entityConst(entity)}), before + 1);
  });`;
}

function actionTest(
  screen: AppSpecScreen,
  action: AppSpecAction,
  entity: PresentedEntity,
  context: PageContext,
): string {
  const target = action.kind === "create" ? findEntity(context, action.entity) : undefined;
  const row = action.when
    ? `await rowWhere(tester, ${entityConst(entity)}, {${Object.entries(action.when)
        .map(([key, value]) => `${quote(key)}: ${quote(value)}`)
        .join(", ")}})`
    : `await firstRowId(tester, ${entityConst(entity)})`;
  const open = screen.type === "detail"
    ? `unawaited(openRouteWith(router, ${entityConst(entity)}.detailPath(id)));`
    : `unawaited(openRouteWith(router, ${quote(routePath(screen.id))}));`;
  const counted = target ? `    final before = await countRows(tester, ${entityConst(target)});\n` : "";
  const verify = target
    ? `    expect(await countRows(tester, ${entityConst(target)}), ${action.mergeOn ? "greaterThanOrEqualTo(before)" : "before + 1"});\n`
    : "";
  return `  testWidgets(${quote(`动作 ${screen.id} ${action.label}`)}, (tester) async {
    final router = await boot(tester);
    final id = ${row};
    ${open}
    await settle(tester);
${counted}    final button = find.text(${quote(action.label)}).first;
    await tester.ensureVisible(button);
    await tester.pumpAndSettle();
    await tester.tap(button);
    await settle(tester);
    if (find.text("确定").evaluate().isNotEmpty) {
      await tester.tap(find.text("确定"));
      await settle(tester);
    }
    expect(find.textContaining("操作失败"), findsNothing);
    expect(find.text("这个页面不存在"), findsNothing);
${verify}    expect(id, isNotEmpty);
  });`;
}

function checkoutTest(context: PageContext): string {
  const cart = context.cart;
  if (!cart) return amountPaymentTest(context);
  const address = cart.addressField
    ? `    await tester.enterText(find.widgetWithText(TextField, "收货地址"), "测试地址");\n`
    : "";
  return `  testWidgets("购物车结算生成订单", (tester) async {
    final router = await boot(tester);
    await tester.runAsync(() => AppRepository.insert(${entityConst(cart.cart)}, {
      ${quote(cart.cart.titleField)}: "流程测试商品",
      ${quote(cart.priceField)}: 19.9,
      ${quote(cart.quantityField)}: 2,
    }));
    final orders = await countRows(tester, ${entityConst(cart.order)});
    unawaited(openRouteWith(router, ${quote(cart.checkoutRoute)}));
    await settle(tester);
    expect(find.textContaining("39.80"), findsOneWidget);
${address}    await tester.tap(find.text("提交订单"));
    await settle(tester);
    expect(await countRows(tester, ${entityConst(cart.order)}), orders + 1);
    expect(await countRows(tester, ${entityConst(cart.cart)}), 0);
  });`;
}

function amountPaymentTest(context: PageContext): string {
  const screen = context.spec.screens.find((s) => s.type === "payment");
  if (!screen) return "";
  const order = context.entities.find((e) => /order|payment|transaction/.test(e.name.toLowerCase()) && e.priceField);
  if (!order) return "";
  const orders = context.spec.screens.find((s) => s.type === "list" && s.entity?.toLowerCase() === order.name.toLowerCase());
  const paymentRoute = quote(routePath(screen.id));
  const status = order.statusField
    ? `    expect(created[${quote(order.statusField)}], "unpaid");\n`
    : "";
  const destination = orders
    ? `    expect(router.state.uri.path, ${quote(routePath(orders.id))});\n`
    : `    expect(router.state.uri.path, ${paymentRoute});\n    expect(tester.widget<TextField>(amountInput).controller!.text, isEmpty);\n`;
  return `  testWidgets("金额下单拒绝无效数值并生成订单", (tester) async {
    final router = await boot(tester);
    final before = await countRows(tester, ${entityConst(order)});
    unawaited(openRouteWith(router, ${paymentRoute}));
    await settle(tester);
    final amountInput = find.widgetWithText(TextField, "金额");
    for (final invalid in [List.filled(400, "9").join(), "Infinity", "NaN"]) {
      await tester.enterText(amountInput, invalid);
      await tester.tap(find.text("创建订单"));
      await settle(tester);
      expect(find.text("请输入有效金额"), findsOneWidget);
      expect(await countRows(tester, ${entityConst(order)}), before);
      expect(router.state.uri.path, ${paymentRoute});
    }
    await tester.enterText(amountInput, "12.34");
    await tester.tap(find.text("创建订单"));
    await settle(tester);
    expect(find.textContaining("创建失败"), findsNothing);
    expect(await countRows(tester, ${entityConst(order)}), before + 1);
    final saved = await tester.runAsync(() => AppRepository.list(${entityConst(order)}, limit: 1));
    expect(saved, hasLength(1));
    final created = saved!.single;
    expect(created[${quote(order.priceField ?? "amount")}], 12.34);
${status}${destination}  });`;
}

function sortTest(screen: AppSpecScreen, context: PageContext): string {
  const entity = context.entities.find((e) => e.name.toLowerCase() === screen.entity?.toLowerCase());
  if (!entity || !screen.sort) return "";
  const field = quote(screen.sort.field);
  const kind = entity.fields.find((f) => f.name === screen.sort?.field)?.kind;
  const numeric = kind !== undefined && NUMBER_KINDS.has(kind);
  const order = numeric
    ? `    await AppRepository.insert(${entityConst(entity)}, {${field}: 9});
    await AppRepository.insert(${entityConst(entity)}, {${field}: 100});
    final rows = await AppRepository.list(${entityConst(entity)}, orderBy: ${field}, limit: 500);
    expect(rows.first[${field}], ${screen.sort.ascending ? "isNot(100)" : "100"});
`
    : "";
  return `  testWidgets(${quote(`排序 ${screen.id}`)}, (tester) async {
    final router = await boot(tester);
    unawaited(openRouteWith(router, ${quote(routePath(screen.id))}));
    await settle(tester);
    final view = tester.widget<EntityListView>(find.byType(EntityListView));
    expect(view.orderBy, ${field});
${order}  });`;
}

function chatTest(screen: AppSpecScreen): string {
  return `  testWidgets("聊天新建并发送消息", (tester) async {
    final router = await boot(tester);
    unawaited(openRouteWith(router, ${quote(routePath(screen.id))}));
    await settle(tester);
    await tester.tap(find.byTooltip("新建聊天"));
    await settle(tester);
    await tester.enterText(find.byType(TextField).last, "周末约饭");
    await tester.tap(find.text("创建"));
    await settle(tester);
    await tester.tap(find.text("周末约饭"));
    await settle(tester);
    await tester.enterText(find.byType(TextField).last, "你好");
    await tester.tap(find.byTooltip("发送"));
    await settle(tester);
    expect(find.text("你好"), findsOneWidget);
    expect(await countRows(tester, chatMessageEntity), 1);
  });`;
}

function collectTests(context: PageContext): string[] {
  const { spec, entities } = context;
  const screens = spec.screens.filter((s) => pageWidgetRef(s, { spec }).needsGenerated);
  const tests = screens.map((s) => openScreenTest(s, context));
  const creatable = entities.filter((entity) => {
    const isFlowOutput = context.cart?.cart.name === entity.name || context.cart?.order.name === entity.name;
    return !isFlowOutput && !entity.readOnly && entity.fields.some((f) => f.inForm);
  });
  tests.push(...creatable.map(createTest));
  for (const screen of spec.screens) {
    const entity = findEntity(context, screen.entity);
    if (!entity) continue;
    for (const action of screen.actions ?? []) {
      tests.push(actionTest(screen, action, entity, context));
    }
  }
  tests.push(...spec.screens.filter((s) => s.sort).map((s) => sortTest(s, context)).filter(Boolean));
  tests.push(...spec.screens.filter((s) => s.type === "chat").slice(0, 1).map(chatTest));
  const checkout = checkoutTest(context);
  if (checkout) tests.push(checkout);
  return tests;
}

export function emitAppFlowTestDart(spec: AppSpec, context: PageContext): string {
  const pkg = spec.appName;
  return `import "dart:async";

import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";
import "package:go_router/go_router.dart";
import "package:intl/date_symbol_data_local.dart";
import "package:shared_preferences/shared_preferences.dart";

import "package:${pkg}/core/data/app_repository.dart";
${spec.screens.some((s) => s.type === "chat") ? `import "package:${pkg}/core/entity/chat_views.dart";\n` : ""}${spec.screens.some((s) => s.sort) ? `import "package:${pkg}/core/entity/entity_list_view.dart";\n` : ""}import "package:${pkg}/core/entity/entity_navigation.dart";
import "package:${pkg}/core/entity/entity_schema.dart";
import "package:${pkg}/core/theme/app_theme.dart";
import "package:${pkg}/generated/app_schema.dart";
import "package:${pkg}/router/app_router.dart";

/// 工厂生成的流程测试。运行：flutter test test/app_flow_test.dart
void main() {
  setUpAll(() async {
    await initializeDateFormatting("zh_CN");
    registerAppSchema();
  });

  setUp(() => SharedPreferences.setMockInitialValues({}));

  Future<GoRouter> boot(WidgetTester tester) async {
    tester.view.physicalSize = const Size(1179, 2556);
    tester.view.devicePixelRatio = 3;
    addTearDown(tester.view.reset);
    final router = createAppRouter();
    await tester.pumpWidget(MaterialApp.router(
      routerConfig: router,
      theme: createAppTheme().copyWith(splashFactory: NoSplash.splashFactory),
    ));
    await tester.pump(const Duration(milliseconds: 100));
    return router;
  }

  /// 等异步数据和 SnackBar 结束
  Future<void> settle(WidgetTester tester) async {
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump(const Duration(seconds: 5));
    await tester.pumpAndSettle();
  }

  Future<void> shortSettle(WidgetTester tester) async {
    await tester.pump(const Duration(seconds: 1));
  }

  Future<int> countRows(WidgetTester tester, EntityDef entity) async {
    final count = await tester.runAsync(() => AppRepository.count(entity));
    return count ?? 0;
  }

  Future<String> rowWhere(
    WidgetTester tester,
    EntityDef entity,
    Map<String, String> values,
  ) async {
    final row = await tester.runAsync(() => AppRepository.insert(entity, {
          entity.titleField: "流程测试",
          ...values,
        }));
    return "\${row?["id"]}";
  }

  Future<String> firstRowId(WidgetTester tester, EntityDef entity) async {
    final rows = await tester.runAsync(() => AppRepository.list(entity, limit: 1));
    if (rows != null && rows.isNotEmpty) return "\${rows.first["id"]}";
    return rowWhere(tester, entity, const {});
  }

${collectTests(context).join("\n\n")}
}
`;
}
