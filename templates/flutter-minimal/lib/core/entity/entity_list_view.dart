import "dart:async";

import "package:flutter/material.dart";

import "../data/app_repository.dart";
import "../widgets/polished_widgets.dart";
import "entity_actions.dart";
import "entity_format.dart";
import "entity_navigation.dart";
import "entity_schema.dart";
import "entity_statistics.dart";

enum EntityListLayout { list, grid }

/// 只显示另一张表里列出的对象的内容：本表 field 的值要出现在 table 的 value 字段里
class ListWithin {
  const ListWithin({
    required this.field,
    required this.table,
    required this.value,
  });

  final String field;
  final String table;
  final String value;
}

typedef _ListScope = ({Map<String, String> where, Map<String, Set<String>> whereIn});

class EntityListView extends StatefulWidget {
  const EntityListView({
    super.key,
    required this.entity,
    required this.title,
    this.where = const {},
    this.layout = EntityListLayout.list,
    this.rowActions = const [],
    this.canCreate = true,
    this.orderBy,
    this.ascending = false,
    this.footerBuilder,
    this.mine = false,
    this.within,
    this.filters = const [],
  });

  final EntityDef entity;
  final String title;
  final Map<String, String> where;
  final EntityListLayout layout;
  final List<EntityAction> rowActions;
  final bool canCreate;

  /// 排序字段，缺省按创建时间
  final String? orderBy;
  final bool ascending;

  /// 只看自己的记录：公开内容的「我的」列表。本机模式只有自己，不过滤
  final bool mine;

  /// 只看关注的人这类范围；范围里没有对象时列表为空
  final ListWithin? within;

  /// 可筛选的选项字段，比如性别、酒店档次：点一个选项只看这类，再点一次取消
  final List<String> filters;

  /// 列表底部的汇总栏，比如购物车结算。拿到当前全部记录和刷新回调。
  final Widget Function(
    BuildContext context,
    List<Map<String, dynamic>> rows,
    VoidCallback reload,
  )?
  footerBuilder;

  @override
  State<EntityListView> createState() => _EntityListViewState();
}

class _EntityListViewState extends State<EntityListView>
    with StatisticsRouteRefresh<EntityListView> {
  @override
  String get statisticsRoute => _entity.listPath;
  @override
  Future<void> reloadStatistics() => _load();
  static const _pageSize = 20;

  final _scroll = ScrollController();
  final _search = TextEditingController();
  Timer? _debounce;
  List<Map<String, dynamic>> _rows = [];
  final Map<String, Map<String, dynamic>> _display = {};
  EntityStatistics _statistics = EntityStatistics();
  _ListScope? _scope;
  final Map<String, String> _filterValues = {};
  bool _loading = true;
  bool _loadingMore = false;
  bool _hasMore = true;
  String? _error;

  EntityDef get _entity => widget.entity;

  bool get _canCreate => widget.canCreate && !_entity.readOnly;

  @override
  void initState() {
    super.initState();
    _scroll.addListener(_onScroll);
    _load();
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _scroll.dispose();
    _search.dispose();
    super.dispose();
  }

  void _onScroll() {
    final nearEnd = _scroll.position.extentAfter < 240;
    if (nearEnd && _hasMore && !_loadingMore && !_loading) _loadMore();
  }

  /// 范围过滤的条件；返回 null 表示范围里没有对象（没登录、还没关注任何人）
  Future<_ListScope?> _loadScope(EntityStatistics statistics) async {
    final where = Map<String, String>.of(widget.where)..addAll(_filterValues);
    if (widget.mine && AppRepository.isCloud) {
      final me = await AppRepository.currentUserId();
      if (me == null) return null;
      where[_entity.ownerField] = me;
    }
    final within = widget.within;
    if (within == null) return (where: where, whereIn: const <String, Set<String>>{});
    final source = EntityRegistry.byTable(within.table);
    if (source == null) return null;
    final values = <String>{
      for (final row in await statistics.allRows(source))
        if (row[within.value] != null && "${row[within.value]}".isNotEmpty)
          "${row[within.value]}",
    };
    if (values.isEmpty) return null;
    return (where: where, whereIn: {within.field: values});
  }

  Future<void> _load() async {
    final statistics = EntityStatistics();
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final scope = await _loadScope(statistics);
      final rows = scope == null
          ? <Map<String, dynamic>>[]
          : await AppRepository.list(
              _entity,
              where: scope.where,
              whereIn: scope.whereIn,
              search: _search.text.trim(),
              orderBy: widget.orderBy,
              ascending: widget.ascending,
              limit: _pageSize,
            );
      final display = await statistics.displayRows(_entity, rows);
      if (!mounted) return;
      setState(() {
        _statistics = statistics;
        _scope = scope;
        _display.clear();
        for (final row in display) {
          _display["${row["id"]}"] = row;
        }
        _rows = rows;
        _hasMore = rows.length == _pageSize;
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

  Future<void> _loadMore() async {
    final scope = _scope;
    if (scope == null) return;
    setState(() => _loadingMore = true);
    try {
      final rows = await AppRepository.list(
        _entity,
        where: scope.where,
        whereIn: scope.whereIn,
        search: _search.text.trim(),
        orderBy: widget.orderBy,
        ascending: widget.ascending,
        limit: _pageSize,
        offset: _rows.length,
      );
      final display = await _statistics.displayRows(_entity, rows);
      if (!mounted) return;
      setState(() {
        _rows = [..._rows, ...rows];
        for (final row in display) {
          _display["${row["id"]}"] = row;
        }
        _hasMore = rows.length == _pageSize;
      });
    } catch (error) {
      if (mounted) setState(() => _error = "$error");
    } finally {
      if (mounted) setState(() => _loadingMore = false);
    }
  }

  void _onSearchChanged(String _) {
    _debounce?.cancel();
    _debounce = Timer(const Duration(milliseconds: 300), _load);
  }

  Future<void> _open(Map<String, dynamic> row) async {
    await openRoute(context, _entity.detailPath("${row["id"]}"));
    if (mounted) await _load();
  }

  Future<void> _create() async {
    await openRoute(context, _entity.newPath(widget.where));
    if (mounted) await _load();
  }

  Future<bool> _confirmDelete(Map<String, dynamic> row) async {
    final title = "${row[_entity.titleField] ?? ""}";
    final answer = await showDialog<bool>(
      context: context,
      builder:
          (dialogContext) => AlertDialog(
            title: const Text("删除这条记录？"),
            content: Text(title),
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
    if (answer != true) return false;
    await AppRepository.remove(_entity, "${row["id"]}");
    if (mounted) setState(() => _rows.remove(row));
    return true;
  }

  String _subtitle(Map<String, dynamic> row) {
    final parts = <String>[];
    final time = timeRangeText(_entity, row);
    if (time.isNotEmpty) parts.add(time);
    final subtitle = _entity.subtitleField;
    if (subtitle != null) {
      final field = _entity.field(subtitle);
      if (field != null && row[subtitle] != null) {
        parts.add(formatValue(field, row[subtitle]));
      }
    }
    // 统计值（已用、点赞数、进度）比日期重要，先放；和小程序一致
    for (final derived in _entity.derived) {
      if (derived.field != _entity.priceField) {
        parts.add(
          "${derived.label}：${EntityStatistics.displayValue(_entity, derived.field, row[derived.field])}",
        );
      }
    }
    final date = _entity.dateField;
    if (date != null && row[date] != null) {
      final field = _entity.field(date);
      if (field != null) parts.add(formatValue(field, row[date]));
    }
    return parts.join(" · ");
  }

  Widget? _trailing(Map<String, dynamic> row) {
    final children = <Widget>[];
    final price = _entity.priceField;
    if (price != null && row[price] != null) {
      if (_entity.derivedField(price) != null) {
        children.add(
          Text(
            _entity.displayLabel(price),
            style: Theme.of(context).textTheme.labelSmall,
          ),
        );
      }
      children.add(
        Text(
          EntityStatistics.displayValue(_entity, price, row[price]),
          style: TextStyle(
            fontWeight: FontWeight.w600,
            color: Theme.of(context).colorScheme.primary,
          ),
        ),
      );
    }
    final status = _entity.statusField;
    if (status != null && row[status] != null) {
      children.add(StatusChip(text: statusLabel("${row[status]}")));
    }
    if (children.isEmpty) return null;
    return Column(
      mainAxisAlignment: MainAxisAlignment.center,
      crossAxisAlignment: CrossAxisAlignment.end,
      children: children,
    );
  }

  String? _imageUrl(Map<String, dynamic> row) {
    final field = _entity.imageField;
    if (field == null) return null;
    final value = row[field];
    if (value is List) return value.isEmpty ? null : "${value.first}";
    return value == null ? null : "$value";
  }

  Widget _rowActionBar(Map<String, dynamic> row) {
    final actions =
        widget.rowActions.where((a) => a.isVisibleFor(row)).toList();
    if (actions.isEmpty) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 0, 12, 8),
      child: Wrap(
        spacing: 8,
        children: [
          for (final action in actions)
            ActionChip(
              avatar: Icon(action.icon, size: 16),
              label: Text(action.label),
              onPressed: () async {
                final changed = await runEntityAction(
                  context,
                  action,
                  _entity,
                  row,
                );
                if (changed && mounted) await _load();
              },
            ),
        ],
      ),
    );
  }

  Widget _listTile(Map<String, dynamic> row) {
    final display = _display["${row["id"]}"] ?? row;
    final hasImage = _entity.imageField != null;
    final subtitle = _subtitle(display);
    return Dismissible(
      key: ValueKey("${row["id"]}"),
      direction:
          _entity.readOnly
              ? DismissDirection.none
              : DismissDirection.endToStart,
      background: Container(
        alignment: Alignment.centerRight,
        padding: const EdgeInsets.only(right: 24),
        color: Theme.of(context).colorScheme.errorContainer,
        child: const Icon(Icons.delete_outline),
      ),
      confirmDismiss: (_) => _confirmDelete(row),
      child: Card(
        child: Column(
          children: [
            ListTile(
              leading:
                  hasImage
                      ? ClipRRect(
                        borderRadius: BorderRadius.circular(8),
                        child: EntityImage(
                          url: _imageUrl(display),
                          size: 56,
                          icon: _entity.icon,
                        ),
                      )
                      : CircleAvatar(child: Icon(_entity.icon, size: 20)),
              title: Text(
                "${display[_entity.titleField] ?? "未命名"}",
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
              subtitle:
                  subtitle.isEmpty
                      ? null
                      : Text(
                        subtitle,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                      ),
              trailing: _trailing(display),
              onTap: () => _open(row),
            ),
            _rowActionBar(row),
          ],
        ),
      ),
    );
  }

  Widget _gridCard(Map<String, dynamic> row) {
    final display = _display["${row["id"]}"] ?? row;
    final theme = Theme.of(context);
    final price = _entity.priceField;
    return Card(
      clipBehavior: Clip.antiAlias,
      margin: EdgeInsets.zero,
      child: InkWell(
        onTap: () => _open(row),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            AspectRatio(
              aspectRatio: 1.3,
              child: EntityImage(url: _imageUrl(display), icon: _entity.icon),
            ),
            Padding(
              padding: const EdgeInsets.all(10),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    "${display[_entity.titleField] ?? "未命名"}",
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.titleSmall,
                  ),
                  const SizedBox(height: 4),
                  if (price != null && display[price] != null)
                    Text(
                      "${_entity.derivedField(price) == null ? "" : "${_entity.displayLabel(price)}："}${EntityStatistics.displayValue(_entity, price, display[price])}",
                      style: TextStyle(
                        fontWeight: FontWeight.w700,
                        color: theme.colorScheme.primary,
                      ),
                    )
                  else
                    Text(
                      _subtitle(display),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: theme.textTheme.bodySmall,
                    ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _content() {
    if (_loading) return const AppLoadingSkeleton();
    final error = _error;
    if (error != null) {
      return AppErrorCard(message: error, onRetry: _load);
    }
    if (_rows.isEmpty) {
      return AppEmptyState(
        icon: _entity.icon,
        title: "还没有${_entity.label}",
        subtitle: _canCreate ? "点右下角添加第一条" : "有新内容时会显示在这里",
      );
    }
    if (widget.layout == EntityListLayout.grid) {
      return RefreshIndicator(
        onRefresh: _load,
        child: GridView.builder(
          controller: _scroll,
          padding: const EdgeInsets.all(12),
          gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
            crossAxisCount: 2,
            childAspectRatio: 0.8,
            crossAxisSpacing: 10,
            mainAxisSpacing: 10,
          ),
          itemCount: _rows.length,
          itemBuilder: (_, index) => _gridCard(_rows[index]),
        ),
      );
    }
    return RefreshIndicator(
      onRefresh: _load,
      child: ListView.builder(
        controller: _scroll,
        padding: const EdgeInsets.only(bottom: 88),
        itemCount: _rows.length + (_hasMore ? 1 : 0),
        itemBuilder: (_, index) {
          if (index == _rows.length) {
            return const Padding(
              padding: EdgeInsets.all(16),
              child: Center(child: CircularProgressIndicator()),
            );
          }
          return _listTile(_rows[index]);
        },
      ),
    );
  }

  Widget _filterBar() {
    final chips = <Widget>[];
    for (final name in widget.filters) {
      final field = _entity.field(name);
      if (field == null) continue;
      for (final option in field.options) {
        chips.add(Padding(
          padding: const EdgeInsets.only(right: 8),
          child: FilterChip(
            key: ValueKey("filter-$name-$option"),
            label: Text(statusLabel(option)),
            selected: _filterValues[name] == option,
            onSelected: (selected) {
              setState(() {
                if (selected) {
                  _filterValues[name] = option;
                } else {
                  _filterValues.remove(name);
                }
              });
              _load();
            },
          ),
        ));
      }
    }
    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 4),
      child: Row(children: chips),
    );
  }

  @override
  Widget build(BuildContext context) {
    final searchable = _entity.searchFields.isNotEmpty;
    final footer = widget.footerBuilder;
    return Scaffold(
      appBar: AppBar(title: Text(widget.title)),
      body: Column(
        children: [
          const LocalModeBanner(),
          if (searchable)
            AppSearchBar(controller: _search, onChanged: _onSearchChanged),
          if (widget.filters.isNotEmpty) _filterBar(),
          Expanded(child: _content()),
          if (footer != null && !_loading) footer(context, _rows, _load),
        ],
      ),
      floatingActionButton:
          _canCreate
              ? FloatingActionButton(
                heroTag: null,
                onPressed: _create,
                tooltip: "添加${_entity.label}",
                child: const Icon(Icons.add),
              )
              : null,
    );
  }
}
