import "dart:convert";
import "package:flutter/widgets.dart";
import "package:go_router/go_router.dart";

import "../data/app_repository.dart";
import "entity_format.dart";
import "entity_schema.dart";

typedef EntityRowsLoader =
    Future<List<Map<String, dynamic>>> Function(
      EntityDef entity, {
      required int limit,
      required int offset,
    });

/// Stateful shell tabs survive navigation; refresh when their route is visible again.
mixin StatisticsRouteRefresh<T extends StatefulWidget> on State<T> {
  String? get statisticsRoute;
  Future<void> reloadStatistics();
  GoRouter? _statisticsRouter;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final router = GoRouter.maybeOf(context);
    if (identical(router, _statisticsRouter)) return;
    _statisticsRouter?.routerDelegate.removeListener(_statisticsNavigation);
    _statisticsRouter = router;
    router?.routerDelegate.addListener(_statisticsNavigation);
  }

  void _statisticsNavigation() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && statisticsRoute != null &&
          _statisticsRouter?.state.uri.path == statisticsRoute) {
        reloadStatistics();
      }
    });
  }

  @override
  void dispose() {
    _statisticsRouter?.routerDelegate.removeListener(_statisticsNavigation);
    super.dispose();
  }
}

class StatisticGroup {
  const StatisticGroup({required this.label, required this.total, this.split});

  final String label;
  final String? split;
  final double total;

  String get displayLabel =>
      split == null
          ? statusLabel(label)
          : "${statusLabel(split!)} · ${statusLabel(label)}";
}

/// One instance per page load: cache source rows, never calculated display rows.
class EntityStatistics {
  EntityStatistics({EntityRowsLoader? loader}) : _loader = loader ?? _loadPage;

  static const maxSafeInteger = 9007199254740991;
  static const _pageSize = 500;
  final EntityRowsLoader _loader;
  final Map<String, Future<List<Map<String, dynamic>>>> _tables = {};

  static Future<List<Map<String, dynamic>>> _loadPage(
    EntityDef entity, {
    required int limit,
    required int offset,
  }) => AppRepository.list(
    entity,
    orderBy: "id",
    ascending: true,
    limit: limit,
    offset: offset,
  );

  Future<List<Map<String, dynamic>>> allRows(
    EntityDef entity,
  ) => _tables.putIfAbsent(entity.table, () async {
    final rows = <Map<String, dynamic>>[];
    var offset = 0;
    while (true) {
      final page = await _loader(entity, limit: _pageSize, offset: offset);
      if (page.isEmpty) return rows;
      rows.addAll(page);
      // Cloud limits can produce short pages. Only an empty page ends a scan.
      offset += page.length;
    }
  });

  static double numberValue(Object? value) {
    if (value == null || value is String && value.trim().isEmpty) return 0;
    final number =
        value is num
            ? value.toDouble()
            : value is String
            ? double.tryParse(value.trim())
            : null;
    if (number == null || !number.isFinite) {
      throw const FormatException("统计数据包含无效数字");
    }
    _checkRange(number);
    return number;
  }

  static void _checkRange(num value) {
    if (!value.isFinite || value.abs() > maxSafeInteger) {
      throw const FormatException("统计金额或数值超出安全范围");
    }
  }

  static num _units(Object? value, bool money) {
    final number = numberValue(value);
    if (!money) return number;
    final scaled = number.abs() * 100;
    _checkRange(scaled);
    final cents = scaled.round() * (number < 0 ? -1 : 1);
    _checkRange(cents);
    return cents;
  }

  static bool isValidMonth(String value) =>
      RegExp(r"^[0-9]{4}-(0[1-9]|1[0-2])$").hasMatch(value) &&
      int.parse(value.substring(0, 4)) > 0;

  static String _two(int value) => value.toString().padLeft(2, "0");

  static String _dayKey(DateTime date) =>
      "${date.year.toString().padLeft(4, "0")}-${_two(date.month)}-${_two(date.day)}";

  /// 记录日期按本机时区换成 YYYY-MM-DD；只有日期的值原样使用。空值返回 null
  static String? dateKey(Object? value) {
    if (value == null || "$value".trim().isEmpty) return null;
    final text = "$value".trim();
    final parsed = DateTime.tryParse(text);
    if (parsed == null ||
        text.length < 10 ||
        !isValidMonth(text.substring(0, 7))) {
      throw const FormatException("统计数据包含无效日期");
    }
    if (RegExp(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$").hasMatch(text)) return text;
    return _dayKey(parsed.toLocal());
  }

  /// 本机时间的本月，YYYY-MM
  static String currentMonth([DateTime? now]) =>
      _dayKey(now ?? DateTime.now()).substring(0, 7);

  /// 今天之后第 days 天，YYYY-MM-DD
  static String dueLimit(int days, [DateTime? now]) {
    final today = now ?? DateTime.now();
    return _dayKey(DateTime(today.year, today.month, today.day + days));
  }

  static void validateFormValues(
    EntityDef entity,
    Map<String, dynamic> values,
  ) {
    for (final field in entity.formFields) {
      if (!values.containsKey(field.name)) continue;
      if ({
        FieldKind.integer,
        FieldKind.decimal,
        FieldKind.money,
        FieldKind.rating,
      }.contains(field.kind)) {
        final money =
            field.kind == FieldKind.money ||
            entity.derived.any(
              (derived) => derived.money && derived.initial == field.name,
            );
        _units(values[field.name], money);
      }
    }
    for (final derived in entity.derived) {
      for (final term in derived.terms) {
        final source = term.monthFrom;
        if (source != null &&
            values.containsKey(source) &&
            !isValidMonth("${values[source] ?? ""}")) {
          throw FormatException(
            "${entity.field(source)?.label ?? source}须为 YYYY-MM",
          );
        }
      }
    }
  }

  Future<double> aggregate(
    List<AggregateTerm> terms, {
    bool money = false,
    Map<String, dynamic>? row,
    Object? initial,
  }) async {
    num total = _units(initial, money);
    for (final term in terms) {
      if (term.sign != 1 && term.sign != -1) {
        throw const FormatException("统计加减项无效");
      }
      final entity = EntityRegistry.byTable(term.table);
      if (entity == null) throw StateError("未知统计数据表：${term.table}");
      final filters = <String, String>{...term.where};
      for (final match in term.match.entries) {
        final source = row?[match.value];
        if (source == null) throw FormatException("缺少统计关联值：${match.value}");
        filters[match.key] = "$source";
      }
      String? month;
      final monthField = term.monthField;
      if (term.monthFrom != null) {
        month = "${row?[term.monthFrom] ?? ""}";
        if (monthField == null || !isValidMonth(month)) {
          throw const FormatException("统计月份须为 YYYY-MM");
        }
      } else if (monthField != null) {
        month = currentMonth();
      }
      final dueField = term.dueField;
      final due = dueField == null ? null : dueLimit(term.dueDays);
      for (final record in await allRows(entity)) {
        if (!filters.entries.every(
          (filter) =>
              record[filter.key] != null &&
              "${record[filter.key]}" == filter.value,
        )) {
          continue;
        }
        if (month != null) {
          final key = dateKey(record[monthField]);
          if (key == null || key.substring(0, 7) != month) continue;
        }
        if (due != null) {
          final key = dateKey(record[dueField]);
          if (key == null || key.compareTo(due) > 0) continue;
        }
        total +=
            _units(term.sumField == null ? 1 : record[term.sumField], money) *
            term.sign;
        _checkRange(total);
      }
    }
    return money ? total / 100 : total.toDouble();
  }

  Future<Map<String, dynamic>> displayRow(
    EntityDef entity,
    Map<String, dynamic> raw,
  ) async {
    final display = Map<String, dynamic>.of(raw);
    for (final derived in entity.derived) {
      final value = await aggregate(
        derived.terms,
        money: derived.money,
        row: raw,
        initial: derived.initial == null ? null : raw[derived.initial],
      );
      // 点赞数这类整数字段显示成 3，不是 3.0
      display[derived.field] = !derived.money &&
              entity.field(derived.field)?.kind == FieldKind.integer &&
              value == value.roundToDouble()
          ? value.round()
          : value;
    }
    return display;
  }

  Future<List<Map<String, dynamic>>> displayRows(
    EntityDef entity,
    List<Map<String, dynamic>> rows,
  ) => Future.wait(rows.map((row) => displayRow(entity, row)));

  Future<List<StatisticGroup>> groups(
    EntityDef entity, {
    required String groupField,
    String? valueField,
    String? splitField,
    bool money = false,
  }) async {
    final totals = <String, num>{};
    final labels = <String, List<String?>>{};
    for (final row in await allRows(entity)) {
      final label = "${row[groupField] ?? "未分类"}";
      final split = splitField == null ? null : "${row[splitField] ?? "未分类"}";
      final key = jsonEncode([split, label]);
      labels[key] = [split, label];
      final total =
          (totals[key] ?? 0) +
          _units(valueField == null ? 1 : row[valueField], money);
      _checkRange(total);
      totals[key] = total;
    }
    return totals.entries
        .map(
          (entry) => StatisticGroup(
            label: labels[entry.key]![1]!,
            split: labels[entry.key]![0],
            total: money ? entry.value / 100 : entry.value.toDouble(),
          ),
        )
        .toList()
      ..sort((a, b) => b.total.compareTo(a.total));
  }

  static String displayValue(EntityDef entity, String field, Object? value) =>
      entity.derivedField(field)?.money == true
          ? "¥${numberValue(value).toStringAsFixed(2)}"
          : formatValue(entity.field(field)!, value);
}
