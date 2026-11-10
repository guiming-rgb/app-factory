import "package:flutter/material.dart";
import "package:go_router/go_router.dart";

import "../data/app_repository.dart";
import "../widgets/polished_widgets.dart";
import "entity_actions.dart";
import "entity_format.dart";
import "entity_navigation.dart";
import "entity_schema.dart";
import "entity_statistics.dart";

class EntityDetailView extends StatefulWidget {
  const EntityDetailView({
    super.key,
    required this.entity,
    required this.itemId,
    this.title,
    this.actions = const [],
    this.canEdit = true,
    this.headerBuilder,
  });

  final EntityDef entity;
  final String itemId;
  final String? title;
  final List<EntityAction> actions;
  final bool canEdit;

  /// 详情页顶部的自定义内容，比如视频播放器
  final Widget Function(Map<String, dynamic> row)? headerBuilder;

  @override
  State<EntityDetailView> createState() => _EntityDetailViewState();
}

class _EntityDetailViewState extends State<EntityDetailView>
    with StatisticsRouteRefresh<EntityDetailView> {
  @override
  String get statisticsRoute => _entity.detailPath(widget.itemId);
  @override
  Future<void> reloadStatistics() => _load();
  Map<String, dynamic>? _row;
  Map<String, dynamic>? _displayRow;
  bool _loading = true;
  String? _error;

  EntityDef get _entity => widget.entity;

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
      final row = await AppRepository.get(_entity, widget.itemId);
      final display =
          row == null
              ? null
              : await EntityStatistics().displayRow(_entity, row);
      if (!mounted) return;
      setState(() {
        _row = row;
        _displayRow = display;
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

  Future<void> _delete() async {
    final router = GoRouter.of(context);
    final answer = await showDialog<bool>(
      context: context,
      builder:
          (dialogContext) => AlertDialog(
            title: Text("删除这条${_entity.label}？"),
            content: const Text("删除后无法恢复"),
            actions: [
              TextButton(
                onPressed: () => Navigator.of(dialogContext).pop(false),
                child: const Text("取消"),
              ),
              FilledButton(
                onPressed: () => Navigator.of(dialogContext).pop(true),
                child: const Text("删除"),
              ),
            ],
          ),
    );
    if (answer != true) return;
    await AppRepository.remove(_entity, widget.itemId);
    router.pop();
  }

  Future<void> _edit() async {
    await openRoute(context, _entity.editPath(widget.itemId));
    if (mounted) await _load();
  }

  List<String> _images(Map<String, dynamic> row) {
    final urls = <String>[];
    for (final field in _entity.fields) {
      if (field.kind == FieldKind.gallery && row[field.name] is List) {
        urls.addAll((row[field.name] as List).map((e) => "$e"));
      } else if (field.kind == FieldKind.image && row[field.name] != null) {
        urls.add("${row[field.name]}");
      }
    }
    return urls.where((url) => url.isNotEmpty).toList();
  }

  Widget _gallery(List<String> urls) {
    return SizedBox(
      height: 240,
      child: PageView.builder(
        itemCount: urls.length,
        itemBuilder:
            (_, index) => EntityImage(url: urls[index], icon: _entity.icon),
      ),
    );
  }

  Widget _header(Map<String, dynamic> row, ThemeData theme) {
    final price = _entity.priceField;
    final status = _entity.statusField;
    return Padding(
      padding: const EdgeInsets.all(16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            "${row[_entity.titleField] ?? "未命名"}",
            style: theme.textTheme.titleLarge?.copyWith(
              fontWeight: FontWeight.w700,
            ),
          ),
          if (price != null && row[price] != null) ...[
            const SizedBox(height: 8),
            if (_entity.derivedField(price) != null)
              Text(
                _entity.displayLabel(price),
                style: theme.textTheme.labelMedium,
              ),
            Text(
              EntityStatistics.displayValue(_entity, price, row[price]),
              style: theme.textTheme.headlineSmall?.copyWith(
                color: theme.colorScheme.primary,
                fontWeight: FontWeight.w700,
              ),
            ),
          ],
          if (status != null && row[status] != null) ...[
            const SizedBox(height: 8),
            StatusChip(text: statusLabel("${row[status]}")),
          ],
        ],
      ),
    );
  }

  bool _showInBody(FieldDef field) {
    if (!field.inForm && _entity.derivedField(field.name) == null) return false;
    if (field.kind == FieldKind.image || field.kind == FieldKind.gallery)
      return false;
    return field.name != _entity.titleField &&
        field.name != _entity.priceField &&
        field.name != _entity.statusField;
  }

  Widget _fieldRow(FieldDef field, Map<String, dynamic> row, ThemeData theme) {
    final value = row[field.name];
    if (field.kind == FieldKind.longText) {
      return Padding(
        padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(field.label, style: theme.textTheme.labelMedium),
            const SizedBox(height: 4),
            Text(formatValue(field, value), style: theme.textTheme.bodyMedium),
          ],
        ),
      );
    }
    if (field.kind == FieldKind.relation && value != null) {
      return _RelationRow(field: field, id: "$value");
    }
    return ListTile(
      dense: true,
      title: Text(
        _entity.displayLabel(field.name),
        style: theme.textTheme.labelMedium,
      ),
      trailing: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 220),
        child: Text(
          EntityStatistics.displayValue(_entity, field.name, value),
          textAlign: TextAlign.end,
          maxLines: 2,
          overflow: TextOverflow.ellipsis,
        ),
      ),
    );
  }

  Widget _actionButton(EntityAction action, Map<String, dynamic> row, bool primary) {
    final label = Text(action.label, maxLines: 1, overflow: TextOverflow.ellipsis);
    return primary
        ? FilledButton.icon(
          onPressed: () => _run(action, row),
          icon: Icon(action.icon),
          label: label,
        )
        : OutlinedButton.icon(
          onPressed: () => _run(action, row),
          icon: Icon(action.icon),
          label: label,
        );
  }

  Widget _actionBar(Map<String, dynamic> row) {
    final actions = widget.actions.where((a) => a.isVisibleFor(row)).toList();
    if (actions.isEmpty) return const SizedBox.shrink();
    return SafeArea(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
        // 三个以内排一行；更多时排成两列，按钮文字不会被挤成竖排
        child: actions.length <= 3
            ? Row(
              children: [
                for (var i = 0; i < actions.length; i++) ...[
                  if (i > 0) const SizedBox(width: 8),
                  Expanded(child: _actionButton(actions[i], row, i == actions.length - 1)),
                ],
              ],
            )
            : LayoutBuilder(
              builder: (context, constraints) {
                final width = (constraints.maxWidth - 8) / 2;
                return Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    for (var i = 0; i < actions.length; i++)
                      SizedBox(
                        width: width,
                        child: _actionButton(actions[i], row, i == actions.length - 1),
                      ),
                  ],
                );
              },
            ),
      ),
    );
  }

  Future<void> _run(EntityAction action, Map<String, dynamic> row) async {
    final changed = await runEntityAction(context, action, _entity, row);
    if (changed && mounted) await _load();
  }

  Widget _body(ThemeData theme) {
    if (_loading) return const AppLoadingSkeleton();
    final error = _error;
    if (error != null) return AppErrorCard(message: error, onRetry: _load);
    final row = _displayRow;
    if (row == null) {
      return AppEmptyState(icon: _entity.icon, title: "这条${_entity.label}不存在");
    }
    final images = _images(row);
    final header = widget.headerBuilder;
    return ListView(
      children: [
        const LocalModeBanner(),
        if (header != null) header(_row!),
        if (header == null && images.isNotEmpty) _gallery(images),
        _header(row, theme),
        const Divider(height: 1),
        for (final field in _entity.fields.where(_showInBody))
          _fieldRow(field, row, theme),
        for (final child in _entity.children)
          ListTile(
            leading: const Icon(Icons.subdirectory_arrow_right),
            title: Text(child.label),
            trailing: const Icon(Icons.chevron_right),
            onTap: () {
              final target = EntityRegistry.byTable(child.table);
              if (target == null) return;
              final uri = Uri(
                path: target.listPath,
                queryParameters: {child.foreignKey: widget.itemId},
              );
              openRoute(context, uri.toString());
            },
          ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final row = _row;
    return Scaffold(
      appBar: AppBar(
        title: Text(widget.title ?? _entity.label),
        actions: [
          if (widget.canEdit && !_entity.readOnly && row != null) ...[
            IconButton(
              onPressed: _edit,
              tooltip: "编辑",
              icon: const Icon(Icons.edit_outlined),
            ),
            IconButton(
              onPressed: _delete,
              tooltip: "删除",
              icon: const Icon(Icons.delete_outline),
            ),
          ],
        ],
      ),
      body: _body(theme),
      bottomNavigationBar: row == null ? null : _actionBar(row),
    );
  }
}

/// 关联字段：显示目标记录的标题，点击打开目标详情
class _RelationRow extends StatelessWidget {
  const _RelationRow({required this.field, required this.id});

  final FieldDef field;
  final String id;

  @override
  Widget build(BuildContext context) {
    final target = EntityRegistry.byTable(field.target ?? "");
    if (target == null) return const SizedBox.shrink();
    return FutureBuilder<Map<String, dynamic>?>(
      future: AppRepository.get(target, id),
      builder: (context, snapshot) {
        final row = snapshot.data;
        return ListTile(
          dense: true,
          title: Text(
            field.label,
            style: Theme.of(context).textTheme.labelMedium,
          ),
          subtitle: Text(
            row == null ? "—" : "${row[target.titleField] ?? "—"}",
          ),
          trailing: const Icon(Icons.chevron_right),
          onTap:
              row == null
                  ? null
                  : () => openRoute(context, target.detailPath(id)),
        );
      },
    );
  }
}
