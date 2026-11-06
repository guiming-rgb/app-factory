import "package:flutter/material.dart";

import "../data/app_repository.dart";
import "../widgets/polished_widgets.dart";
import "entity_format.dart";
import "entity_navigation.dart";
import "entity_schema.dart";

/// 看板：按状态分列，长按卡片换列
class EntityKanbanView extends StatefulWidget {
  const EntityKanbanView({
    super.key,
    required this.entity,
    required this.title,
    required this.statusField,
    required this.columns,
  });

  final EntityDef entity;
  final String title;
  final String statusField;
  final List<String> columns;

  @override
  State<EntityKanbanView> createState() => _EntityKanbanViewState();
}

class _EntityKanbanViewState extends State<EntityKanbanView> {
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
      final rows = await AppRepository.list(widget.entity, limit: 500);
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
