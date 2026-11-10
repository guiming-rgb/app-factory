import "package:flutter/material.dart";

import "../data/app_repository.dart";
import "../widgets/polished_widgets.dart";
import "entity_actions.dart";
import "entity_format.dart";
import "entity_list_view.dart" show ListWithin;
import "entity_navigation.dart";
import "entity_schema.dart";
import "entity_statistics.dart";

/// 滑动卡片：一次看一张，右滑或点 ♥ 执行 right 动作，左滑或点 ✕ 执行 left 动作。
/// without 里当前用户记下过的对象和自己不再出现，比如交友发现页不再出现喜欢过、跳过的人。
class EntitySwipeView extends StatefulWidget {
  const EntitySwipeView({
    super.key,
    required this.entity,
    required this.title,
    this.right,
    this.left,
    this.without = const [],
    this.filters = const [],
    this.facts = const [],
    this.route,
  });

  final EntityDef entity;
  final String title;
  final EntityAction? right;
  final EntityAction? left;
  final List<ListWithin> without;
  final List<String> filters;

  /// 卡片上的小标签，比如年龄、所在地、已认证
  final List<String> facts;

  /// 这个页面的路由：Tab 切回来时重新加载
  final String? route;

  @override
  State<EntitySwipeView> createState() => _EntitySwipeViewState();
}

class _EntitySwipeViewState extends State<EntitySwipeView>
    with StatisticsRouteRefresh<EntitySwipeView>, SingleTickerProviderStateMixin {
  @override
  String? get statisticsRoute => widget.route;
  @override
  Future<void> reloadStatistics() => _load();

  static const _pageSize = 50;
  static const _deckSize = 20;

  /// 滑过这个距离就算做了决定
  static const _threshold = 110.0;

  final Map<String, String> _filterValues = {};
  late final AnimationController _motion = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 220),
  );
  Animation<Offset>? _flight;
  List<Map<String, dynamic>> _cards = const [];
  Offset _drag = Offset.zero;
  bool _loading = true;
  bool _busy = false;
  String? _error;

  /// 按钮下面的一行提示：开始是操作说明，喜欢之后换成动作的提示语
  String? _hint;

  EntityDef get _entity => widget.entity;

  @override
  void initState() {
    super.initState();
    _motion.addListener(() {
      final flight = _flight;
      if (flight != null) setState(() => _drag = flight.value);
    });
    _load();
  }

  @override
  void dispose() {
    _motion.dispose();
    super.dispose();
  }

  /// 当前用户在 without 每张表里记下的取值：本表字段 → 不再出现的值
  Future<Map<String, Set<String>>> _excluded(String? me) async {
    final statistics = EntityStatistics();
    final excluded = <String, Set<String>>{};
    for (final scope in widget.without) {
      final source = EntityRegistry.byTable(scope.table);
      if (source == null) continue;
      final values = excluded.putIfAbsent(scope.field, () => <String>{});
      for (final row in await statistics.allRows(source)) {
        if (me != null && "${row[source.ownerField]}" != me) continue;
        final value = row[scope.value];
        if (value != null && "$value".isNotEmpty) values.add("$value");
      }
    }
    return excluded;
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final me = AppRepository.isCloud ? await AppRepository.currentUserId() : null;
      final excluded = await _excluded(me);
      final cards = <Map<String, dynamic>>[];
      // 一页页往下取，攒够一叠或者取完为止
      for (var offset = 0; cards.length < _deckSize; offset += _pageSize) {
        final page = await AppRepository.list(
          _entity,
          where: Map<String, String>.of(_filterValues),
          limit: _pageSize,
          offset: offset,
        );
        for (final row in page) {
          if (me != null && "${row[_entity.ownerField]}" == me) continue;
          final seen = excluded.entries
              .any((entry) => entry.value.contains("${row[entry.key]}"));
          if (!seen) cards.add(row);
        }
        if (page.length < _pageSize) break;
      }
      if (!mounted) return;
      setState(() {
        _cards = cards;
        _drag = Offset.zero;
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

  Future<void> _animateTo(Offset end) async {
    _flight = Tween<Offset>(begin: _drag, end: end)
        .animate(CurvedAnimation(parent: _motion, curve: Curves.easeOut));
    await _motion.forward(from: 0);
    _flight = null;
  }

  /// right 为 true 是喜欢，否则跳过；动作失败时卡片回到原位
  Future<void> _decide(bool right) async {
    if (_busy || _cards.isEmpty) return;
    final row = _cards.first;
    final width = MediaQuery.sizeOf(context).width;
    setState(() => _busy = true);
    await _animateTo(Offset(right ? width * 1.5 : -width * 1.5, _drag.dy));
    final action = right ? widget.right : widget.left;
    var done = true;
    if (action != null && mounted) {
      done = await runEntityAction(context, action, _entity, row, quiet: true);
    }
    if (!mounted) return;
    setState(() {
      _busy = false;
      _drag = Offset.zero;
      if (done) _cards = _cards.skip(1).toList();
      if (done && action?.message != null) _hint = action?.message;
    });
    if (_cards.isEmpty) await _load();
  }

  void _onPanUpdate(DragUpdateDetails details) {
    if (_busy) return;
    setState(() => _drag += details.delta);
  }

  Future<void> _onPanEnd(DragEndDetails details) async {
    if (_busy) return;
    final speed = details.velocity.pixelsPerSecond.dx;
    if (_drag.dx > _threshold || speed > 900) return _decide(true);
    if (_drag.dx < -_threshold || speed < -900) return _decide(false);
    await _animateTo(Offset.zero);
  }

  Future<void> _open(Map<String, dynamic> row) async {
    await openRoute(context, _entity.detailPath("${row["id"]}"));
    if (mounted) await _load();
  }

  String? _imageUrl(Map<String, dynamic> row) {
    final field = _entity.imageField;
    if (field == null) return null;
    final value = row[field];
    if (value is List) return value.isEmpty ? null : "${value.first}";
    return value == null ? null : "$value";
  }

  List<String> _facts(Map<String, dynamic> row) {
    final facts = <String>[];
    for (final name in widget.facts) {
      final field = _entity.field(name);
      final value = row[name];
      if (field == null || value == null || "$value".isEmpty) continue;
      if (field.kind == FieldKind.boolean) {
        if (value == true || value == "true") facts.add(field.label);
      } else if (name == "age") {
        facts.add("$value岁");
      } else {
        facts.add(formatValue(field, value));
      }
    }
    return facts;
  }

  Widget _card(Map<String, dynamic> row, {required bool top}) {
    final theme = Theme.of(context);
    final subtitleField = _entity.subtitleField;
    final subtitle = subtitleField == null ? "" : "${row[subtitleField] ?? ""}";
    final facts = _facts(row);
    return Card(
      key: top ? const ValueKey("swipe-card") : null,
      clipBehavior: Clip.antiAlias,
      elevation: top ? 4 : 1,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(20)),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Expanded(
            child: EntityImage(url: _imageUrl(row), icon: _entity.icon),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 12, 16, 16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  "${row[_entity.titleField] ?? "未命名"}",
                  key: top ? const ValueKey("swipe-title") : null,
                  style: theme.textTheme.headlineSmall,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                if (facts.isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.only(top: 8),
                    child: Wrap(
                      spacing: 6,
                      runSpacing: 6,
                      children: [for (final fact in facts) StatusChip(text: fact)],
                    ),
                  ),
                if (subtitle.isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.only(top: 8),
                    child: Text(
                      subtitle,
                      maxLines: 3,
                      overflow: TextOverflow.ellipsis,
                      style: theme.textTheme.bodyMedium,
                    ),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  /// 拖动时卡片角上的「喜欢」「跳过」
  Widget _stamp(String text, Color color, {required bool left}) {
    return Positioned(
      top: 24,
      left: left ? 24 : null,
      right: left ? null : 24,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
        decoration: BoxDecoration(
          border: Border.all(color: color, width: 3),
          borderRadius: BorderRadius.circular(8),
        ),
        child: Text(
          text,
          style: TextStyle(color: color, fontSize: 24, fontWeight: FontWeight.bold),
        ),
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
      padding: const EdgeInsets.fromLTRB(16, 8, 16, 0),
      child: Row(children: chips),
    );
  }

  Widget _deck() {
    final error = _error;
    if (_loading) return const AppLoadingSkeleton();
    if (error != null) return AppErrorCard(message: error, onRetry: _load);
    if (_cards.isEmpty) {
      return AppEmptyState(
        icon: Icons.style_outlined,
        title: "暂时没有新的${_entity.label}了",
        subtitle: widget.filters.isEmpty ? "过一会儿再来看看" : "换个筛选条件试试",
      );
    }
    final top = _cards.first;
    final next = _cards.length > 1 ? _cards[1] : null;
    final width = MediaQuery.sizeOf(context).width;
    final leftLabel = widget.left?.label ?? "跳过";
    final rightLabel = widget.right?.label ?? "喜欢";
    return Column(
      children: [
        Expanded(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(16, 12, 16, 8),
            child: Stack(
              children: [
                if (next != null)
                  Positioned.fill(
                    child: Transform.scale(scale: 0.95, child: _card(next, top: false)),
                  ),
                Positioned.fill(
                  child: GestureDetector(
                    onTap: () => _open(top),
                    onPanUpdate: _onPanUpdate,
                    onPanEnd: _onPanEnd,
                    child: Transform.translate(
                      offset: _drag,
                      child: Transform.rotate(
                        angle: _drag.dx / width * 0.35,
                        child: Stack(
                          children: [
                            Positioned.fill(child: _card(top, top: true)),
                            if (_drag.dx > 24) _stamp(rightLabel, Colors.green, left: true),
                            if (_drag.dx < -24) _stamp(leftLabel, Colors.redAccent, left: false),
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
        Padding(
          padding: const EdgeInsets.only(bottom: 8),
          child: Row(
            mainAxisAlignment: MainAxisAlignment.spaceEvenly,
            children: [
              IconButton.filledTonal(
                tooltip: leftLabel,
                iconSize: 32,
                onPressed: _busy ? null : () => _decide(false),
                icon: const Icon(Icons.close),
              ),
              IconButton.filled(
                tooltip: rightLabel,
                iconSize: 32,
                onPressed: _busy ? null : () => _decide(true),
                icon: const Icon(Icons.favorite),
              ),
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
          child: Text(
            _hint ?? "右滑$rightLabel，左滑$leftLabel",
            key: const ValueKey("swipe-hint"),
            textAlign: TextAlign.center,
            style: Theme.of(context).textTheme.bodySmall,
          ),
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text(widget.title)),
      body: Column(
        children: [
          const LocalModeBanner(),
          if (widget.filters.isNotEmpty) _filterBar(),
          Expanded(child: _deck()),
        ],
      ),
    );
  }
}
