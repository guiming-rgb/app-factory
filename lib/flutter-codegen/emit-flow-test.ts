import type { AppSpec, AppSpecAction, AppSpecAggregateTerm, AppSpecScreen } from "@/lib/app-spec/types";
import type { PresentedEntity } from "@/lib/app-spec/entity-presentation";
import { resolveTabScreens } from "@/lib/app-spec/resolve-tabs";
import { pageWidgetRef } from "./dart-emit";
import { aggregateTermLiteral, routePath, type PageContext } from "./emit-entity-pages";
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
  const monthFields = new Set(entity.derived?.flatMap((derived) =>
    derived.terms.flatMap((term) => term.month?.from ? [term.month.from] : [])) ?? []);
  const targets = entity.fields.filter(
    (f) => f.inForm && (f.required || f === title || monthFields.has(f.name)) && (TEXT_KINDS.has(f.kind) || NUMBER_KINDS.has(f.kind)),
  );
  return targets
    .map((f) => {
      const value = monthFields.has(f.name) ? "2026-11" : NUMBER_KINDS.has(f.kind) ? "1" : "流程测试";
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
  const counted = target
    ? `    final before = await countRows(tester, ${entityConst(target)});\n`
    : action.kind === "delete" ? `    final before = await countRows(tester, ${entityConst(entity)});\n` : "";
  const verify = target
    ? `    expect(await countRows(tester, ${entityConst(target)}), ${action.mergeOn ? "greaterThanOrEqualTo(before)" : "before + 1"});\n`
    : action.kind === "delete" ? `    expect(await countRows(tester, ${entityConst(entity)}), before - 1);\n` : "";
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

const DATE_SHIFT = /^\$(nextWeek|nextMonth):(\w+)$/;

/** 周期提醒顺延：1 月 31 日加一周是 2 月 7 日，加一个月落到 2 月最后一天 */
function dateShiftTests(screen: AppSpecScreen, entity: PresentedEntity): string[] {
  return (screen.actions ?? []).flatMap((action) => {
    if (action.kind !== "update") return [];
    return Object.entries(action.values ?? {}).flatMap(([field, value]) => {
      const shift = typeof value === "string" ? DATE_SHIFT.exec(value) : null;
      if (!shift) return [];
      const expected = shift[1] === "nextWeek" ? "2026-02-07" : "2026-02-28";
      const when = Object.entries(action.when ?? {}).map(([key, item]) => `${quote(key)}: ${quote(item)}, `).join("");
      return [`  testWidgets(${quote(`顺延 ${screen.id} ${action.label}`)}, (tester) async {
    final router = await boot(tester);
    final id = await rowWhere(tester, ${entityConst(entity)}, {${when}${quote(shift[2])}: "2026-01-31"});
    unawaited(openRouteWith(router, ${quote(routePath(screen.id))}));
    await settle(tester);
    final button = find.text(${quote(action.label)}).first;
    await tester.ensureVisible(button);
    await tester.pumpAndSettle();
    await tester.tap(button);
    await settle(tester);
    if (find.text("确定").evaluate().isNotEmpty) {
      await tester.tap(find.text("确定"));
      await settle(tester);
    }
    final row = await tester.runAsync(() => AppRepository.get(${entityConst(entity)}, id));
    expect(row![${quote(field)}], ${quote(expected)});
  });`];
    });
  });
}

function timeTerms(context: PageContext): Array<{ label: string; term: AppSpecAggregateTerm }> {
  return context.spec.screens.flatMap((screen) => (screen.metrics ?? []).flatMap((metric) =>
    metric.terms
      .filter((term) => (term.month && !term.month.from) || term.dueWithin)
      .map((term) => ({ label: `${screen.id} ${metric.label}`, term }))));
}

/** 本月和到期统计跟着今天走：用相对今天的日期造数据，换哪天跑都成立 */
function timeFilterTests(context: PageContext): string[] {
  return timeTerms(context).map(({ label, term }) => {
    const base = Object.entries(term.where ?? {}).map(([key, value]) => `${quote(key)}: ${quote(value)}, `).join("")
      + (term.sum ? `${quote(term.sum)}: 1, ` : "");
    const literal = aggregateTermLiteral(term, context.entities);
    const rows = term.dueWithin
      ? [
          ["today", "0"], ["edge", String(term.dueWithin.days)], ["late", String(term.dueWithin.days + 1)], ["overdue", "-1"]
        ].map(([id, days]) => `      {"id": ${quote(id)}, ${base}${quote(term.dueWithin!.field)}: key(DateTime(now.year, now.month, now.day + ${days}))},`)
      : [
          `      {"id": "now", ${base}${quote(term.month!.field)}: now.toIso8601String()},`,
          `      {"id": "old", ${base}${quote(term.month!.field)}: key(now.subtract(const Duration(days: 40)))},`
        ];
    return `  test(${quote(`时间统计 ${label}`)}, () async {
    final now = DateTime.now();
    String key(DateTime date) =>
        "\${date.year.toString().padLeft(4, "0")}-\${date.month.toString().padLeft(2, "0")}-\${date.day.toString().padLeft(2, "0")}";
    final rows = <Map<String, dynamic>>[
${rows.join("\n")}
      {"id": "empty", ${base}},
    ];
    final statistics = EntityStatistics(loader: (entity, {required int limit, required int offset}) async {
      return rows.skip(offset).take(limit).toList();
    });
    expect(await statistics.aggregate([${literal}]), ${term.dueWithin ? 3 : 1});
  });`;
  });
}

/** 筛选：点一个选项只看这类，再点一次恢复 */
function filterTest(screen: AppSpecScreen, context: PageContext): string {
  const entity = findEntity(context, screen.entity);
  const name = screen.filters?.[0];
  const field = entity?.fields.find((item) => item.name === name);
  if (!entity || !name || !field || field.options.length < 2) return "";
  const key = quote(name);
  const title = quote(entity.titleField);
  return `  testWidgets(${quote(`筛选 ${screen.id}`)}, (tester) async {
    final router = await boot(tester);
    final rows = await tester.runAsync(() => AppRepository.list(${entityConst(entity)}, limit: 100));
    final first = rows!.first;
    final other = rows.firstWhere((row) => row[${key}] != null && "\${row[${key}]}" != "\${first[${key}]}");
    final chip = find.byKey(ValueKey("filter-${name}-\${other[${key}]}"));
    unawaited(openRouteWith(router, ${quote(routePath(screen.id))}));
    await settle(tester);
    expect(find.text("\${first[${title}]}"), findsWidgets);
    await tester.tap(chip);
    await settle(tester);
    expect(find.text("\${other[${title}]}"), findsWidgets);
    expect(find.text("\${first[${title}]}"), findsNothing);
    await tester.tap(chip);
    await settle(tester);
    expect(find.text("\${first[${title}]}"), findsWidgets);
  });`;
}

/**
 * 滑动卡片：右滑执行右滑动作、点 ✕ 执行左滑动作，每次换下一张；
 * 有排除范围时切走再回来，处理过的不再出现
 */
function swipeTest(screen: AppSpecScreen, context: PageContext): string {
  const entity = findEntity(context, screen.entity);
  if (!entity) return "";
  const right = screen.actions?.find((item) => item.swipe === "right");
  const left = screen.actions?.find((item) => item.swipe === "left");
  const target = (action?: AppSpecAction) => (action?.kind === "create" ? findEntity(context, action.entity) : undefined);
  const liked = target(right);
  const passed = target(left);
  const before = (name: string, table?: PresentedEntity) =>
    table ? `    final ${name} = await countRows(tester, ${entityConst(table)});\n` : "";
  const after = (name: string, table?: PresentedEntity) =>
    table ? `    expect(await countRows(tester, ${entityConst(table)}), ${name} + 1);\n` : "";
  const tabs = resolveTabScreens(context.spec).map((item) => item.id);
  const away = tabs.includes(screen.id) ? tabs.find((id) => id !== screen.id) : undefined;
  const leave = away ? `    unawaited(openRouteWith(router, ${quote(routePath(away))}));\n    await settle(tester);\n` : "";
  const revisit = screen.without?.length && (liked || passed)
    ? `${leave}    unawaited(openRouteWith(router, ${quote(routePath(screen.id))}));
    await settle(tester);
    expect(top(), third);
`
    : "";
  return `  testWidgets(${quote(`滑动 ${screen.id}`)}, (tester) async {
    final router = await boot(tester);
    unawaited(openRouteWith(router, ${quote(routePath(screen.id))}));
    await settle(tester);
    String top() => tester.widget<Text>(find.byKey(const ValueKey("swipe-title"))).data ?? "";
    final first = top();
${before("likedBefore", liked)}${before("passedBefore", passed)}    await tester.drag(find.byKey(const ValueKey("swipe-card")), const Offset(400, 0));
    await settle(tester);
    final second = top();
    expect(second, isNot(first));
${after("likedBefore", liked)}    await tester.tap(find.byTooltip(${quote(left?.label ?? "跳过")}));
    await settle(tester);
    final third = top();
    expect(third, isNot(second));
${after("passedBefore", passed)}${revisit}  });`;
}

/** 「关注」这类范围列表：没关注时为空，关注了一个人只出现他的内容 */
function withinTest(screen: AppSpecScreen, context: PageContext): string {
  const within = screen.within;
  const entity = findEntity(context, screen.entity);
  const source = within ? findEntity(context, within.entity) : undefined;
  if (!within || !entity || !source) return "";
  const title = quote(entity.titleField);
  const field = quote(within.field);
  return `  testWidgets(${quote(`范围 ${screen.id}`)}, (tester) async {
    final router = await boot(tester);
    final rows = await tester.runAsync(() => AppRepository.list(${entityConst(entity)}, limit: 100));
    final picked = rows!.firstWhere((row) => row[${field}] != null);
    final other = rows.firstWhere((row) => row[${field}] != null && row[${field}] != picked[${field}]);
    unawaited(openRouteWith(router, ${quote(routePath(screen.id))}));
    await settle(tester);
    expect(find.text("\${picked[${title}]}"), findsNothing);
    await tester.runAsync(() => AppRepository.insert(${entityConst(source)}, {${quote(within.value)}: "\${picked[${field}]}"}));
    unawaited(openRouteWith(router, ${quote(routePath(screen.id))}));
    await settle(tester);
    expect(find.text("\${picked[${title}]}"), findsWidgets);
    expect(find.text("\${other[${title}]}"), findsNothing);
  });`;
}

/** 发布动态、照片时系统自动署名：没设昵称是「我」，设了用昵称 */
function nicknameTest(context: PageContext): string {
  const entity = context.entities.find((item) => !item.readOnly && item.fields.some((field) => field.name === "author_name"));
  if (!entity) return "";
  return `  testWidgets("发布时自动署名昵称", (tester) async {
    final first = await tester.runAsync(() => AppRepository.insert(${entityConst(entity)}, {${quote(entity.titleField)}: "未设昵称"}));
    expect(first!["author_name"], "我");
    await tester.runAsync(() => Nicknames.save("小明"));
    final second = await tester.runAsync(() => AppRepository.insert(${entityConst(entity)}, {${quote(entity.titleField)}: "设了昵称"}));
    expect(second!["author_name"], "小明");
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

/** 结算用券：自动选最优、能取消、过期和不够门槛的不出现、用过的不能再用 */
function couponTest(context: PageContext): string {
  const cart = context.cart;
  const coupon = cart?.coupon;
  if (!cart || !coupon) return "";
  const couponEntity = entityConst(coupon.coupon);
  const cartEntity = entityConst(cart.cart);
  const values = (title: string, discount: number, minimum: number, days: number) => {
    const parts = [`${quote(coupon.coupon.titleField)}: ${quote(title)}`, `${quote(coupon.discountField)}: ${discount}`];
    if (coupon.minField) parts.push(`${quote(coupon.minField)}: ${minimum}`);
    if (coupon.expireField) parts.push(`${quote(coupon.expireField)}: DateTime.now().add(const Duration(days: ${days})).toIso8601String()`);
    return `{${parts.join(", ")}}`;
  };
  const cartRow = `{${quote(cart.cart.titleField)}: "流程测试商品", ${quote(cart.priceField)}: 19.9, ${quote(cart.quantityField)}: 2}`;
  const address = cart.addressField
    ? `    await tester.enterText(find.widgetWithText(TextField, "收货地址"), "测试地址");\n`
    : "";
  return `  testWidgets("结算用优惠券抵扣，一张券只用一次", (tester) async {
    final router = await boot(tester);
    final couponId = await tester.runAsync(() async {
      for (final row in await AppRepository.list(${couponEntity}, limit: 500)) {
        await AppRepository.remove(${couponEntity}, "\${row["id"]}");
      }
${coupon.expireField ? `      await AppRepository.insert(${couponEntity}, ${values("已过期券", 20, 0, -1)});\n` : ""}${coupon.minField ? `      await AppRepository.insert(${couponEntity}, ${values("门槛太高", 15, 100, 7)});\n` : ""}      final usable = await AppRepository.insert(${couponEntity}, ${values("满30减10", 10, 30, 7)});
      await AppRepository.insert(${cartEntity}, ${cartRow});
      return "\${usable["id"]}";
    });
    unawaited(openRouteWith(router, ${quote(cart.checkoutRoute)}));
    await settle(tester);
    expect(find.text("合计 ¥29.80"), findsOneWidget);
    expect(find.textContaining("已过期券"), findsNothing);
    expect(find.textContaining("门槛太高"), findsNothing);
    await tester.tap(find.text("不使用优惠券"));
    await tester.pumpAndSettle();
    expect(find.text("合计 ¥39.80"), findsOneWidget);
    await tester.tap(find.textContaining("满30减10"));
    await tester.pumpAndSettle();
    expect(find.text("合计 ¥29.80"), findsOneWidget);
${address}    final submit = find.text("提交订单");
    await tester.ensureVisible(submit);
    await tester.pumpAndSettle();
    await tester.tap(submit);
    await settle(tester);
    final orders = await tester.runAsync(() => AppRepository.list(${entityConst(cart.order)}, limit: 10));
    expect(orders, hasLength(1));
    expect(orders!.single[${quote(cart.totalField)}], 29.8);
    expect(orders.single[${quote(coupon.orderDiscountField)}], 10);
    expect("\${orders.single[${quote(coupon.orderCouponField)}]}", couponId);
    await tester.runAsync(() => AppRepository.insert(${cartEntity}, ${cartRow}));
    unawaited(openRouteWith(router, ${quote(cart.checkoutRoute)}));
    await settle(tester);
    expect(find.text("合计 ¥39.80"), findsOneWidget);
    expect(find.text("暂无可用优惠券"), findsOneWidget);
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
  if (screen.type === "kanban") return kanbanSortTest(screen, entity, context);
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

/**
 * 看板（比如周视图课表）：同一列插三条乱序记录（中、早、晚），
 * 页面上要从上到下排成早、中、晚；有起止时间的卡片要显示「07:00–08:00」
 */
function kanbanSortTest(screen: AppSpecScreen, entity: PresentedEntity, context: PageContext): string {
  const sort = screen.sort!;
  const field = quote(sort.field);
  const status = entity.statusField ?? "status";
  const column = entity.fields.find((f) => f.name === status)?.options?.[0] ?? "pending";
  const kind = entity.fields.find((f) => f.name === sort.field)?.kind;
  const numeric = kind !== undefined && NUMBER_KINDS.has(kind);
  const open = `    unawaited(openRouteWith(router, ${quote(routePath(screen.id))}));
    await settle(tester);
    final view = tester.widget<EntityKanbanView>(find.byType(EntityKanbanView));
    expect(view.orderBy, ${field});
    expect(view.ascending, ${sort.ascending === true});
`;
  const head = `  testWidgets(${quote(`排序 ${screen.id}`)}, (tester) async {
    final router = await boot(tester);
`;
  if (!numeric && kind !== "text") return `${head}${open}  });`;
  const titles = ["排序早", "排序中", "排序晚"];
  const values = numeric ? ["10", "50", "90"] : ["07:00", "12:00", "21:00"].map(quote);
  const ends = ["08:00", "13:00", "22:00"].map(quote);
  const end = entity.timeStartField === sort.field ? entity.timeEndField : undefined;
  const rows = [1, 0, 2]
    .map((i) => `      {${quote(entity.titleField)}: ${quote(titles[i])}, ${field}: ${values[i]}, ${quote(status)}: ${quote(column)}${end ? `, ${quote(end)}: ${ends[i]}` : ""}},`)
    .join("\n");
  const expected = sort.ascending ? titles : [...titles].reverse();
  // 课表是 Tab 时启动就加载过了：先切到别的 Tab 再切回来，重新显示时要刷新出新加的课
  const tabs = resolveTabScreens(context.spec).map((item) => item.id);
  const away = tabs.includes(screen.id) ? tabs.find((id) => id !== screen.id) : undefined;
  const visit = (id: string) => `    unawaited(openRouteWith(router, ${quote(routePath(id))}));
    await settle(tester);
`;
  const before = away ? visit(screen.id) : "";
  const leave = away ? visit(away) : "";
  return `${head}${before}    for (final row in <Map<String, dynamic>>[
${rows}
    ]) {
      await tester.runAsync(() => AppRepository.insert(${entityConst(entity)}, row));
    }
${leave}${open}    final tops = [${expected.map(quote).join(", ")}].map((title) => tester.getTopLeft(find.text(title)).dy).toList();
    expect(tops[0] < tops[1] && tops[1] < tops[2], isTrue, reason: ${quote(`列内要按 ${sort.field} 从上到下排`)} + ": \$tops");
${end ? `    expect(find.text("07:00–08:00"), findsOneWidget);\n` : ""}  });`;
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

function hasStatistics(context: PageContext): boolean {
  return context.spec.screens.some((screen) => screen.metrics !== undefined || screen.chart !== undefined)
    || context.entities.some((entity) => (entity.derived?.length ?? 0) > 0);
}

/** 用可控分页数据验证完整读取与错误传播，不依赖服务器默认页长。 */
function statisticsTests(context: PageContext): string[] {
  if (!hasStatistics(context)) return [];
  const entity = context.entities.find((candidate) => candidate.fields.some((field) => field.name === "amount"));
  if (!entity) return [];
  const reference = entityConst(entity);
  return [
    `  test("金额统计读取超过千条及服务端短页", () async {
    final rows = List<Map<String, dynamic>>.generate(1005, (index) => {
      "id": index.toString().padLeft(6, "0"), "amount": 0.1, "type": "income",
    });
    final offsets = <int>[];
    final statistics = EntityStatistics(loader: (entity, {required int limit, required int offset}) async {
      offsets.add(offset);
      return rows.skip(offset).take(37).toList();
    });
    final value = await statistics.aggregate([
      AggregateTerm(table: ${reference}.table, sumField: "amount", where: const {"type": "income"}),
    ], money: true);
    expect(value, 100.5);
    expect(offsets.last, 1005);
    final calls = offsets.length;
    expect(await statistics.allRows(${reference}), hasLength(1005));
    expect(offsets, hasLength(calls));
  });`,
    `  test("统计读取失败和非法金额必须抛错", () async {
    final terms = [AggregateTerm(table: ${reference}.table, sumField: "amount")];
    final failed = EntityStatistics(loader: (entity, {required int limit, required int offset}) async {
      throw StateError("统计读取失败");
    });
    await expectLater(failed.aggregate(terms, money: true), throwsA(anything));
    for (final invalid in <Object>[double.infinity, double.nan, "不是金额", 90071992547410.0]) {
      final invalidData = EntityStatistics(loader: (entity, {required int limit, required int offset}) async {
        return offset == 0 ? [{"id": "invalid", "amount": invalid}] : [];
      });
      await expectLater(invalidData.aggregate(terms, money: true), throwsA(anything));
    }
  });`,
    `  test("报表统计保留超过八个分类", () async {
    final rows = List<Map<String, dynamic>>.generate(12, (index) => {
      "id": "$index", "category": "分类$index", "amount": 1,
    });
    final statistics = EntityStatistics(loader: (entity, {required int limit, required int offset}) async {
      return rows.skip(offset).take(3).toList();
    });
    final groups = await statistics.groups(${reference}, groupField: "category", valueField: "amount", money: true);
    expect(groups, hasLength(12));
    expect(groups.fold<double>(0, (total, group) => total + group.total), 12);
  });`,
  ];
}

/** 真实表单记账，再通过页面验证收支、派生余额与预算随改账/删账变化。 */
function financeFlowTest(context: PageContext): string {
  const account = findEntity(context, "account");
  const transaction = findEntity(context, "transaction");
  const budget = findEntity(context, "budget");
  const home = context.spec.screens.find((screen) => screen.type === "dashboard" && screen.metrics?.length);
  const report = context.spec.screens.find((screen) => screen.chart?.splitBy === "type");
  if (!account?.derived?.length || !budget?.derived?.length || !transaction || !home || !report) return "";
  const amount = transaction.fields.find((field) => field.name === "amount");
  const initialBalance = account.fields.find((field) => field.name === "balance");
  const spent = budget.fields.find((field) => field.name === "spent");
  if (!amount || !initialBalance || !spent) return "";
  const transfer = transaction.fields.find((field) => field.name === "to_account_id")
    && transaction.fields.find((field) => field.name === "type")?.options.includes("transfer");
  return `  testWidgets("记账后总览、余额和预算随修改删除更新", (tester) async {
    // 总览统计本月，账单日期和预算月份都跟着今天走
    final month = DateTime.now().toIso8601String().substring(0, 7);
    await tester.runAsync(() => AppRepository.deleteAllMyData());
    final accountRow = await tester.runAsync(() => AppRepository.insert(${entityConst(account)}, {
      "name": "现金", "balance": 100, "currency": "CNY",
    }));
    final budgetRow = await tester.runAsync(() => AppRepository.insert(${entityConst(budget)}, {
      "category": "餐饮", "month": month, "limit_amount": 500, "spent": 999,
    }));
    final accountId = "\${accountRow!["id"]}";
    final budgetId = "\${budgetRow!["id"]}";
    final router = await boot(tester);
    Future<void> show(String route) async {
      unawaited(openRouteWith(router, route));
      await settle(tester);
    }
    Future<void> saveAmount(String value) async {
      await tester.enterText(find.widgetWithText(TextFormField, ${quote(amount.label)}), value);
      final save = find.text("保存");
      await tester.ensureVisible(save);
      await tester.tap(save);
      await settle(tester);
      expect(find.textContaining("保存失败"), findsNothing);
    }
    Future<void> addEntry(String type, String category, String amount) async {
      await show(${entityConst(transaction)}.newPath({
        "account_id": accountId, "type": type, "category": category, "date": "$month-01T12:00:00",
      }));
      await saveAmount(amount);
    }
    await addEntry("expense", "餐饮", "20.25");
    await addEntry("income", "工资", "1000");
    await show(${quote(routePath(home.id))});
    expect(find.text("¥1000.00"), findsWidgets);
    expect(find.text("¥20.25"), findsWidgets);
    await show(${entityConst(account)}.detailPath(accountId));
    expect(find.textContaining("1079.75"), findsWidgets);
    await show(${entityConst(account)}.editPath(accountId));
    final initial = tester.widget<TextFormField>(find.widgetWithText(TextFormField, ${quote(initialBalance.label)}));
    expect(double.parse(initial.controller!.text), 100);
    await show(${entityConst(budget)}.detailPath(budgetId));
    expect(find.textContaining("20.25"), findsWidgets);
    await show(${entityConst(budget)}.editPath(budgetId));
    expect(find.widgetWithText(TextFormField, ${quote(spent.label)}), findsNothing);
    await show(${quote(routePath(report.id))});
    expect(find.textContaining("餐饮"), findsWidgets);
    expect(find.textContaining("工资"), findsWidgets);
    final expenseRows = await tester.runAsync(() => AppRepository.list(${entityConst(transaction)}, where: const {"type": "expense"}));
    final expenseId = "\${expenseRows!.single["id"]}";
    await show(${entityConst(transaction)}.editPath(expenseId));
    await saveAmount("10.10");
    await show(${quote(routePath(home.id))});
    expect(find.text("¥10.10"), findsWidgets);
    await show(${entityConst(account)}.detailPath(accountId));
    expect(find.textContaining("1089.90"), findsWidgets);
    await show(${entityConst(budget)}.detailPath(budgetId));
    expect(find.textContaining("10.10"), findsWidgets);
    await show(${entityConst(transaction)}.detailPath(expenseId));
    await tester.tap(find.byTooltip("删除"));
    await settle(tester);
    await tester.tap(find.text("删除").last);
    await settle(tester);
    await show(${quote(routePath(home.id))});
    expect(find.text("¥0.00"), findsWidgets);
    await show(${entityConst(account)}.detailPath(accountId));
    expect(find.textContaining("1100.00"), findsWidgets);
    await show(${entityConst(budget)}.detailPath(budgetId));
    expect(find.textContaining("0.00"), findsWidgets);
    final unchangedAccount = await tester.runAsync(() => AppRepository.get(${entityConst(account)}, accountId));
    final unchangedBudget = await tester.runAsync(() => AppRepository.get(${entityConst(budget)}, budgetId));
    expect(unchangedAccount!["balance"], 100);
    expect(unchangedBudget!["spent"], 999);
  });

  test("预算按月份分类统计，账户余额只关联本账户", () async {
    final rows = <Map<String, dynamic>>[
      {"id": "1", "account_id": "a", "amount": 20.25, "type": "expense", "category": "餐饮", "date": "2026-11-06"},
      {"id": "2", "account_id": "a", "amount": 1000, "type": "income", "category": "餐饮", "date": "2026-11-06"},
      {"id": "3", "account_id": "a", "amount": 30, "type": "expense", "category": "餐饮", "date": "2026-12-01"},
      {"id": "4", "account_id": "b", "amount": 7, "type": "expense", "category": "餐饮", "date": "2026-11-30"},
    ];
    final statistics = EntityStatistics(loader: (entity, {required int limit, required int offset}) async {
      expect(entity.table, ${entityConst(transaction)}.table);
      return rows.skip(offset).take(2).toList();
    });
    final original = <String, dynamic>{"id": "a", "balance": 100};
    final displayed = await statistics.displayRow(${entityConst(account)}, original);
    expect(displayed["balance"], 1049.75);
    expect(original["balance"], 100);
    final november = await statistics.displayRow(${entityConst(budget)}, {"category": "餐饮", "month": "2026-11", "spent": 999});
    final december = await statistics.displayRow(${entityConst(budget)}, {"category": "餐饮", "month": "2026-12"});
    final other = await statistics.displayRow(${entityConst(budget)}, {"category": "交通", "month": "2026-11"});
    expect(november["spent"], 27.25);
    expect(december["spent"], 30);
    expect(other["spent"], 0);
    final groups = await statistics.groups(${entityConst(transaction)}, groupField: "category", valueField: "amount", splitField: "type", money: true);
    expect(groups, hasLength(2));
    expect(groups.map((group) => group.total), unorderedEquals([57.25, 1000]));
    expect(groups.any((group) => group.displayLabel.contains("收入")), isTrue);
    expect(groups.any((group) => group.displayLabel.contains("支出")), isTrue);
  });${transfer ? `

  test("账户之间转账两边余额一出一进，不算收支", () async {
    final rows = <Map<String, dynamic>>[
      {"id": "1", "account_id": "a", "to_account_id": "b", "amount": 30, "type": "transfer", "category": "转账", "date": "2026-11-06"},
      {"id": "2", "account_id": "a", "amount": 5, "type": "expense", "category": "餐饮", "date": "2026-11-06"},
    ];
    final statistics = EntityStatistics(loader: (entity, {required int limit, required int offset}) async {
      expect(entity.table, ${entityConst(transaction)}.table);
      return rows.skip(offset).take(limit).toList();
    });
    final from = await statistics.displayRow(${entityConst(account)}, {"id": "a", "balance": 100});
    final to = await statistics.displayRow(${entityConst(account)}, {"id": "b", "balance": 0});
    expect(from["balance"], 65);
    expect(to["balance"], 30);
    final spent = await statistics.aggregate([
      AggregateTerm(table: ${entityConst(transaction)}.table, sumField: "amount", where: const {"type": "expense"}),
    ], money: true);
    expect(spent, 5);
  });` : ""}`;
}

function catalogAdminTest(context: PageContext): string {
  const catalog = context.entities.find((entity) => entity.catalog === true);
  if (!catalog) return "";
  const fill = formFillLines(catalog);
  return `  testWidgets("运营管理后台增删改与上下架", (tester) async {
    final router = await boot(tester);
    final before = await countRows(tester, ${entityConst(catalog)});
    unawaited(openRouteWith(router, "/admin/catalog"));
    await settle(tester);
    final addButton = find.text(${quote(`新增${catalog.label}`)});
    await tester.ensureVisible(addButton);
    await tester.tap(addButton);
    await settle(tester);
${fill}    final save = find.text("保存");
    await tester.ensureVisible(save);
    await tester.pumpAndSettle();
    await tester.tap(save);
    await settle(tester);
    expect(find.textContaining("保存失败"), findsNothing);
    expect(await countRows(tester, ${entityConst(catalog)}), before + 1);
    final allRows = await tester.runAsync(() => AppRepository.list(${entityConst(catalog)}, includeInactive: true, limit: 100));
    final created = allRows!.firstWhere((row) => "\${row[${quote(catalog.titleField)}]}" == "流程测试");
    final createdId = "\${created["id"]}";
    final toggle = find.byKey(ValueKey("admin-toggle-$createdId"));
    await tester.ensureVisible(toggle);
    await tester.pumpAndSettle();
    await tester.tap(toggle);
    await settle(tester);
    final activeRows = await tester.runAsync(() => AppRepository.list(${entityConst(catalog)}, limit: 100));
    expect(activeRows!.any((row) => "\${row["id"]}" == createdId), isFalse);
    await tester.tap(toggle);
    await settle(tester);
    final restoredRows = await tester.runAsync(() => AppRepository.list(${entityConst(catalog)}, limit: 100));
    expect(restoredRows!.any((row) => "\${row["id"]}" == createdId), isTrue);
    final deleteBtn = find.byKey(ValueKey("admin-delete-$createdId"));
    await tester.ensureVisible(deleteBtn);
    await tester.tap(deleteBtn);
    await settle(tester);
    await tester.tap(find.text("删除").last);
    await settle(tester);
    expect(await countRows(tester, ${entityConst(catalog)}), before);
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
    // 滑动卡片的动作在「滑动」用例里测
    for (const action of screen.type === "swipe" ? [] : screen.actions ?? []) {
      tests.push(actionTest(screen, action, entity, context));
    }
    tests.push(...dateShiftTests(screen, entity));
  }
  tests.push(...spec.screens.filter((s) => s.sort).map((s) => sortTest(s, context)).filter(Boolean));
  tests.push(...spec.screens.filter((s) => s.within).map((s) => withinTest(s, context)).filter(Boolean));
  tests.push(...spec.screens.filter((s) => s.filters?.length).map((s) => filterTest(s, context)).filter(Boolean));
  tests.push(...spec.screens.filter((s) => s.type === "swipe").map((s) => swipeTest(s, context)).filter(Boolean));
  tests.push(...spec.screens.filter((s) => s.type === "chat").slice(0, 1).map(chatTest));
  const checkout = checkoutTest(context);
  if (checkout) tests.push(checkout);
  const coupon = couponTest(context);
  if (coupon) tests.push(coupon);
  const nickname = nicknameTest(context);
  if (nickname) tests.push(nickname);
  tests.push(...statisticsTests(context));
  tests.push(...timeFilterTests(context));
  const finance = financeFlowTest(context);
  if (finance) tests.push(finance);
  const catalogAdmin = catalogAdminTest(context);
  if (catalogAdmin) tests.push(catalogAdmin);
  return tests;
}

export function emitAppFlowTestDart(spec: AppSpec, context: PageContext): string {
  const pkg = spec.appName;
  const tests = collectTests(context).join("\n\n");
  const helpers = helperBlocks(tests);
  const body = `${helpers}\n${tests}`;
  // 辅助函数按需生成后，这两个 import 也可能用不到
  const repositoryImport = (body.includes("AppRepository") ? `import "package:${pkg}/core/data/app_repository.dart";\n` : "")
    + (/\bNicknames\b/.test(body) ? `import "package:${pkg}/core/data/nicknames.dart";\n` : "");
  const schemaImport = /\b(EntityDef|AggregateTerm)\b/.test(body) ? `import "package:${pkg}/core/entity/entity_schema.dart";\n` : "";
  return `import "dart:async";

import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";
import "package:go_router/go_router.dart";
import "package:intl/date_symbol_data_local.dart";
import "package:shared_preferences/shared_preferences.dart";

${repositoryImport}${spec.screens.some((s) => s.type === "chat") ? `import "package:${pkg}/core/entity/chat_views.dart";\n` : ""}${spec.screens.some((s) => s.sort && s.type !== "kanban") ? `import "package:${pkg}/core/entity/entity_list_view.dart";\n` : ""}${spec.screens.some((s) => s.sort && s.type === "kanban") ? `import "package:${pkg}/core/entity/entity_kanban_view.dart";\n` : ""}import "package:${pkg}/core/entity/entity_navigation.dart";
${schemaImport}${/\bEntityStatistics\b/.test(body) ? `import "package:${pkg}/core/entity/entity_statistics.dart";\n` : ""}\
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

${body}
}
`;
}

/** 测试辅助函数只在被用到时生成，否则 dart analyze 报 unused_element */
const HELPERS: Array<{ name: string; source: string; needs?: string[] }> = [
  {
    name: "settle",
    source: `  /// 等异步数据和 SnackBar 结束
  Future<void> settle(WidgetTester tester) async {
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump(const Duration(seconds: 5));
    await tester.pumpAndSettle();
  }`,
  },
  {
    name: "shortSettle",
    source: `  Future<void> shortSettle(WidgetTester tester) async {
    await tester.pump(const Duration(seconds: 1));
  }`,
  },
  {
    name: "countRows",
    source: `  Future<int> countRows(WidgetTester tester, EntityDef entity) async {
    final count = await tester.runAsync(() => AppRepository.count(entity));
    return count ?? 0;
  }`,
  },
  {
    name: "rowWhere",
    source: `  Future<String> rowWhere(
    WidgetTester tester,
    EntityDef entity,
    Map<String, String> values,
  ) async {
    final row = await tester.runAsync(() => AppRepository.insert(entity, {
          entity.titleField: "流程测试",
          ...values,
        }));
    return "\${row?["id"]}";
  }`,
  },
  {
    name: "firstRowId",
    needs: ["rowWhere"],
    source: `  Future<String> firstRowId(WidgetTester tester, EntityDef entity) async {
    final rows = await tester.runAsync(() => AppRepository.list(entity, limit: 1));
    if (rows != null && rows.isNotEmpty) return "\${rows.first["id"]}";
    return rowWhere(tester, entity, const {});
  }`,
  },
];

function helperBlocks(tests: string): string {
  const used = new Set(HELPERS.filter((helper) => tests.includes(`${helper.name}(`)).map((helper) => helper.name));
  for (const helper of HELPERS) {
    if (used.has(helper.name)) helper.needs?.forEach((name) => used.add(name));
  }
  return HELPERS.filter((helper) => used.has(helper.name)).map((helper) => `${helper.source}\n`).join("\n");
}
