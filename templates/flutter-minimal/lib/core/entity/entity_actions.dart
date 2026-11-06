import "package:flutter/material.dart";
import "package:go_router/go_router.dart";

import "../data/app_repository.dart";
import "entity_navigation.dart";
import "entity_schema.dart";

enum ActionKind {
  /// 由当前记录生成一条关联记录：加入购物车、收藏、报名
  create,

  /// 改当前记录的字段：取消订单、标记完成
  update,

  /// 跳到别的页面，可以带上当前记录的字段
  navigate,
}

/// 业务动作的声明。来自 App Spec 的 screens[].actions。
/// values 里以 $ 开头的字符串取当前记录的字段，$now 是当前时间。
class EntityAction {
  const EntityAction({
    required this.label,
    required this.kind,
    this.icon = Icons.bolt_outlined,
    this.target,
    this.values = const {},
    this.mergeOn,
    this.incrementField,
    this.route,
    this.message,
    this.confirm,
    this.visibleWhen = const {},
  });

  final String label;
  final ActionKind kind;
  final IconData icon;

  /// create 写入的表
  final String? target;
  final Map<String, Object?> values;

  /// create 时已存在同值记录就不再新增
  final String? mergeOn;

  /// 配合 mergeOn：已存在时给这个字段加一
  final String? incrementField;

  /// 成功后跳转的路由，可含 $id
  final String? route;
  final String? message;
  final String? confirm;

  /// 只在当前记录这些字段等于给定值时显示
  final Map<String, String> visibleWhen;

  bool isVisibleFor(Map<String, dynamic> row) =>
      visibleWhen.entries.every((e) => "${row[e.key]}" == e.value);
}

Object? _resolve(Object? value, Map<String, dynamic> row) {
  if (value is! String || !value.startsWith(r"$")) return value;
  final key = value.substring(1);
  if (key == "now") return DateTime.now().toIso8601String();
  return row[key];
}

Map<String, dynamic> _resolveAll(
  Map<String, Object?> values,
  Map<String, dynamic> row,
) =>
    values.map((key, value) => MapEntry(key, _resolve(value, row)));

String _resolveRoute(String route, Map<String, dynamic> row) => route
    .replaceAllMapped(RegExp(r"\$(\w+)"), (m) => "${row[m.group(1)] ?? ""}");

Future<bool> _confirm(BuildContext context, String text) async {
  final answer = await showDialog<bool>(
    context: context,
    builder: (dialogContext) => AlertDialog(
      content: Text(text),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(dialogContext).pop(false),
          child: const Text("取消"),
        ),
        FilledButton(
          onPressed: () => Navigator.of(dialogContext).pop(true),
          child: const Text("确定"),
        ),
      ],
    ),
  );
  return answer ?? false;
}

Future<void> _createRow(EntityAction action, Map<String, dynamic> row) async {
  final target = EntityRegistry.byTable(action.target ?? "");
  if (target == null) throw StateError("未知的数据表：${action.target}");
  final values = _resolveAll(action.values, row);
  final mergeOn = action.mergeOn;
  if (mergeOn != null) {
    final existing = await AppRepository.list(
      target,
      where: {mergeOn: "${values[mergeOn]}"},
      limit: 1,
    );
    if (existing.isNotEmpty) {
      final increment = action.incrementField;
      if (increment != null) {
        final current = existing.first[increment];
        await AppRepository.update(target, "${existing.first["id"]}", {
          increment: (current is num ? current : 0) + 1,
        });
      }
      return;
    }
  }
  await AppRepository.insert(target, values);
}

/// 执行动作。返回 true 表示数据有变化，调用方要刷新。
Future<bool> runEntityAction(
  BuildContext context,
  EntityAction action,
  EntityDef entity,
  Map<String, dynamic> row,
) async {
  final messenger = ScaffoldMessenger.of(context);
  final router = GoRouter.of(context);
  final confirm = action.confirm;
  if (confirm != null && !await _confirm(context, confirm)) return false;
  try {
    switch (action.kind) {
      case ActionKind.create:
        await _createRow(action, row);
      case ActionKind.update:
        final values = _resolveAll(action.values, row);
        final increment = action.incrementField;
        if (increment != null) {
          final current = row[increment];
          values[increment] = (current is num ? current : 0) + 1;
        }
        await AppRepository.update(entity, "${row["id"]}", values);
      case ActionKind.navigate:
        break;
    }
  } catch (error) {
    messenger.showSnackBar(SnackBar(content: Text("操作失败：$error")));
    return false;
  }
  final message = action.message;
  if (message != null) {
    messenger.showSnackBar(SnackBar(content: Text(message)));
  }
  final route = action.route;
  if (route != null) await openRouteWith(router, _resolveRoute(route, row));
  return action.kind != ActionKind.navigate;
}
