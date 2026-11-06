import "package:flutter/widgets.dart";
import "package:go_router/go_router.dart";

import "entity_schema.dart";

/// Tab 页在 Shell 里，从外层页面 push 过去会造出第二个 Shell，页面 key 冲突。
Future<void> openRoute(BuildContext context, String route) async {
  await openRouteWith(GoRouter.of(context), route);
}

Future<void> openRouteWith(GoRouter router, String route) async {
  if (EntityRegistry.isTabRoute(route)) {
    router.go(route);
    return;
  }
  await router.push(route);
}

/// 新建成功后跳走，不留在表单页
void replaceRoute(GoRouter router, String route) {
  if (EntityRegistry.isTabRoute(route)) {
    router.go(route);
  } else {
    router.pushReplacement(route);
  }
}
