import "package:flutter/material.dart";

import "../data/app_repository.dart";
import "../widgets/polished_widgets.dart";
import "entity_format.dart";
import "entity_navigation.dart";
import "entity_schema.dart";
import "entity_statistics.dart";

class DashboardMetric {
  const DashboardMetric({
    required this.label,
    this.table = "",
    this.sumField,
    this.money = false,
    this.icon = Icons.insights_outlined,
    this.route,
    this.terms = const [],
  });

  final String label;
  final String table;

  /// 为空时统计条数，否则求和
  final String? sumField;
  final bool money;
  final IconData icon;
  final String? route;
  final List<AggregateTerm> terms;
}

class DashboardEntry {
  const DashboardEntry(this.label, this.route, this.icon);

  final String label;
  final String route;
  final IconData icon;
}

/// 总览页：真实统计 + 功能入口 + 最近记录
class EntityDashboardView extends StatefulWidget {
  const EntityDashboardView({
    super.key,
    required this.title,
    this.metrics = const [],
    this.entries = const [],
    this.recentTable,
    this.route,
  });

  final String title;
  final List<DashboardMetric> metrics;
  final List<DashboardEntry> entries;
  final String? recentTable;
  final String? route;

  @override
  State<EntityDashboardView> createState() => _EntityDashboardViewState();
}

class _EntityDashboardViewState extends State<EntityDashboardView>
    with StatisticsRouteRefresh<EntityDashboardView> {
  @override
  String? get statisticsRoute => widget.route;
  @override
  Future<void> reloadStatistics() => _load();
  List<String> _values = const [];
  List<Map<String, dynamic>> _recent = const [];
  bool _loading = true;
  String? _error;

  EntityDef? get _recentEntity =>
      EntityRegistry.byTable(widget.recentTable ?? "");

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<String> _metricValue(
    DashboardMetric metric,
    EntityStatistics statistics,
  ) async {
    if (metric.terms.isNotEmpty) {
      final value = await statistics.aggregate(
        metric.terms,
        money: metric.money,
      );
      if (metric.money) return "¥${value.toStringAsFixed(2)}";
      // 条数这类整数不显示成 3.0
      return value == value.roundToDouble()
          ? value.toStringAsFixed(0)
          : value.toStringAsFixed(2);
    }
    final entity = EntityRegistry.byTable(metric.table);
    if (entity == null) return "—";
    final sumField = metric.sumField;
    if (sumField == null) return "${await AppRepository.count(entity)}";
    final sum = await statistics.aggregate([
      AggregateTerm(table: metric.table, sumField: sumField),
    ], money: metric.money);
    return metric.money ? "¥${sum.toStringAsFixed(2)}" : sum.toStringAsFixed(0);
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final statistics = EntityStatistics();
      final values = await Future.wait(
        widget.metrics.map((metric) => _metricValue(metric, statistics)),
      );
      final recentEntity = _recentEntity;
      final recent =
          recentEntity == null
              ? const <Map<String, dynamic>>[]
              : await AppRepository.list(recentEntity, limit: 5);
      if (!mounted) return;
      setState(() {
        _values = values;
        _recent = recent;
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

  Future<void> _open(String route) async {
    await openRoute(context, route);
    if (mounted) await _load();
  }

  Widget _metricCard(int index, ThemeData theme) {
    final metric = widget.metrics[index];
    final route = metric.route;
    return Card(
      margin: EdgeInsets.zero,
      child: InkWell(
        onTap: route == null ? null : () => _open(route),
        child: Padding(
          padding: const EdgeInsets.all(14),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              Icon(metric.icon, color: theme.colorScheme.primary),
              const SizedBox(height: 8),
              Text(
                index < _values.length ? _values[index] : "—",
                style: theme.textTheme.titleLarge?.copyWith(
                  fontWeight: FontWeight.w700,
                ),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
              Text(metric.label, style: theme.textTheme.bodySmall),
            ],
          ),
        ),
      ),
    );
  }

  Widget _entryTile(DashboardEntry entry, ThemeData theme) {
    return InkWell(
      onTap: () => _open(entry.route),
      borderRadius: BorderRadius.circular(12),
      child: Column(
        mainAxisAlignment: MainAxisAlignment.center,
        children: [
          CircleAvatar(
            backgroundColor: theme.colorScheme.primaryContainer,
            child: Icon(
              entry.icon,
              color: theme.colorScheme.onPrimaryContainer,
            ),
          ),
          const SizedBox(height: 6),
          Text(
            entry.label,
            style: theme.textTheme.bodySmall,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
        ],
      ),
    );
  }

  Widget _recentSection(ThemeData theme) {
    final entity = _recentEntity;
    if (entity == null || _recent.isEmpty) return const SizedBox.shrink();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 16, 16, 4),
          child: Text("最近${entity.label}", style: theme.textTheme.titleSmall),
        ),
        for (final row in _recent)
          ListTile(
            leading: CircleAvatar(child: Icon(entity.icon, size: 20)),
            title: Text(
              "${row[entity.titleField] ?? "未命名"}",
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
            trailing: const Icon(Icons.chevron_right),
            onTap: () => _open(entity.detailPath("${row["id"]}")),
          ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final error = _error;
    return Scaffold(
      appBar: AppBar(title: Text(widget.title)),
      body:
          _loading
              ? const AppLoadingSkeleton()
              : error != null
              ? AppErrorCard(message: error, onRetry: _load)
              : RefreshIndicator(
                onRefresh: _load,
                child: ListView(
                  children: [
                    const LocalModeBanner(),
                    if (widget.metrics.isNotEmpty)
                      GridView.builder(
                        shrinkWrap: true,
                        physics: const NeverScrollableScrollPhysics(),
                        padding: const EdgeInsets.all(12),
                        gridDelegate:
                            const SliverGridDelegateWithFixedCrossAxisCount(
                              crossAxisCount: 2,
                              childAspectRatio: 1.5,
                              crossAxisSpacing: 10,
                              mainAxisSpacing: 10,
                            ),
                        itemCount: widget.metrics.length,
                        itemBuilder: (_, index) => _metricCard(index, theme),
                      ),
                    if (widget.entries.isNotEmpty)
                      GridView.count(
                        crossAxisCount: 4,
                        shrinkWrap: true,
                        physics: const NeverScrollableScrollPhysics(),
                        padding: const EdgeInsets.symmetric(horizontal: 8),
                        children: [
                          for (final entry in widget.entries)
                            _entryTile(entry, theme),
                        ],
                      ),
                    _recentSection(theme),
                  ],
                ),
              ),
    );
  }
}
