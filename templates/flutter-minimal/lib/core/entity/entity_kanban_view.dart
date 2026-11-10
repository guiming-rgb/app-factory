import "package:flutter/material.dart";

import "../data/app_repository.dart";
import "../widgets/polished_widgets.dart";
import "entity_format.dart";
import "entity_navigation.dart";
import "entity_schema.dart";
import "entity_statistics.dart";

/// 看板：按状态分列，长按卡片换列
class EntityKanbanView extends StatefulWidget {
  const EntityKanbanView({
    super.key,
    required this.entity,
    required this.title,
    required this.statusField,
    required this.columns,
    this.orderBy,
    this.ascending = false,
    this.route,
  });

  final EntityDef entity;
  final String title;
  final String statusField;
  final List<String> columns;

  /// 每列里的排序，比如课表按上课时间
  final String? orderBy;
  final bool ascending;

  /// 这个页面的路由：Tab 切回来时重新加载，别处新加的记录才看得到
  final String? route;

  @override
  State<EntityKanbanView> createState() => _EntityKanbanViewState();
}

class _EntityKanbanViewState extends State<EntityKanbanView>
    with StatisticsRouteRefresh<EntityKanbanView> {
  @override
  String? get statisticsRoute => widget.route;
  @override
  Future<void> reloadStatistics() => _load();

  List<Map<String, dynamic>> _rows = const [];
  bool _loading = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final rows = await AppRepository.list(
        widget.entity,
        orderBy: widget.orderBy,
        ascending: widget.ascending,
        limit: 500,
      );
      if (!mounted) return;
      setState(() {
        _rows = rows;
        _loading = false;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _error = "$error";
        _loading = false;
      });
    }
  }

  Future<void> _move(Map<String, dynamic> row) async {
    final picked = await showModalBottomSheet<String>(
      context: context,
      builder: (sheetContext) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            for (final column in widget.columns)
              ListTile(
                title: Text(statusLabel(column)),
                trailing: row[widget.statusField] == column
                    ? const Icon(Icons.check)
                    : null,
                onTap: () => Navigator.of(sheetContext).pop(column),
              ),
          ],
        ),
      ),
    );
    if (picked == null || picked == row[widget.statusField]) return;
    await AppRepository.update(widget.entity, "${row["id"]}", {
      widget.statusField: picked,
    });
    if (mounted) await _load();
  }

  /// 卡片副标题：上课时间、教室这类一眼要看的信息
  String _subtitle(Map<String, dynamic> row) {
    final entity = widget.entity;
    final parts = <String>[];
    final time = timeRangeText(entity, row);
    if (time.isNotEmpty) parts.add(time);
    final name = entity.subtitleField;
    final field = name == null ? null : entity.field(name);
    if (name != null && field != null && "${row[name] ?? ""}".isNotEmpty) {
      parts.add(formatValue(field, row[name]));
    }
    return parts.join(" · ");
  }

  Widget _column(String column, ThemeData theme) {
    final entity = widget.entity;
    final rows =
        _rows.where((row) => "${row[widget.statusField]}" == column).toList();
    return Container(
      width: 260,
      margin: const EdgeInsets.all(8),
      decoration: BoxDecoration(
        color: theme.colorScheme.surfaceContainerHighest.withValues(alpha: 0.4),
        borderRadius: BorderRadius.circular(12),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Padding(
            padding: const EdgeInsets.all(12),
            child: Text(
              "${statusLabel(column)} · ${rows.length}",
              style: theme.textTheme.titleSmall,
            ),
          ),
          Expanded(
            child: ListView(
              children: [
                for (final row in rows)
                  Card(
                    child: ListTile(
                      title: Text(
                        "${row[entity.titleField] ?? "未命名"}",
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                      ),
                      subtitle: _subtitle(row).isEmpty
                          ? null
                          : Text(
                              _subtitle(row),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                      onTap: () async {
                        await openRoute(context, entity.detailPath("${row["id"]}"));
                        if (mounted) await _load();
                      },
                      onLongPress: () => _move(row),
                    ),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final error = _error;
    final entity = widget.entity;
    return Scaffold(
      appBar: AppBar(title: Text(widget.title)),
      body: _loading
          ? const AppLoadingSkeleton()
          : error != null
              ? AppErrorCard(message: error, onRetry: _load)
              : Column(
                  children: [
                    const LocalModeBanner(),
                    Expanded(
                      child: ListView(
                        scrollDirection: Axis.horizontal,
                        children: [
                          for (final column in widget.columns) _column(column, theme),
                        ],
                      ),
                    ),
                  ],
                ),
      floatingActionButton: FloatingActionButton(
        heroTag: null,
        onPressed: () async {
          await openRoute(context, entity.newPath({
            widget.statusField: widget.columns.first,
          }));
          if (mounted) await _load();
        },
        tooltip: "添加${entity.label}",
        child: const Icon(Icons.add),
      ),
    );
  }
}
