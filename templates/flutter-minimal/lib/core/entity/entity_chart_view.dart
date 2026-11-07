import "package:fl_chart/fl_chart.dart";
import "package:flutter/material.dart";

import "../data/app_repository.dart";
import "../widgets/polished_widgets.dart";
import "entity_format.dart";
import "entity_schema.dart";

/// 报表页：按分组字段汇总数值字段
class EntityChartView extends StatefulWidget {
  const EntityChartView({
    super.key,
    required this.entity,
    required this.title,
    required this.groupField,
    this.valueField,
  });

  final EntityDef entity;
  final String title;
  final String groupField;

  /// 为空时统计条数
  final String? valueField;

  @override
  State<EntityChartView> createState() => _EntityChartViewState();
}

class _EntityChartViewState extends State<EntityChartView> {
  List<MapEntry<String, double>> _groups = const [];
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
      final rows = await AppRepository.list(widget.entity, limit: 1000);
      final totals = <String, double>{};
      final valueField = widget.valueField;
      for (final row in rows) {
        final key = "${row[widget.groupField] ?? "未分类"}";
        final value = valueField == null
            ? 1.0
            : (num.tryParse("${row[valueField]}") ?? 0).toDouble();
        totals[key] = (totals[key] ?? 0) + value;
      }
      final groups = totals.entries.toList()
        ..sort((a, b) => b.value.compareTo(a.value));
      if (!mounted) return;
      setState(() {
        _groups = groups.take(8).toList();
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

  Widget _chart(ThemeData theme) {
    return SizedBox(
      height: 240,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 16, 16, 0),
        child: BarChart(
          BarChartData(
            borderData: FlBorderData(show: false),
            gridData: const FlGridData(show: false),
            titlesData: FlTitlesData(
              topTitles: const AxisTitles(),
              rightTitles: const AxisTitles(),
              leftTitles: const AxisTitles(),
              bottomTitles: AxisTitles(
                sideTitles: SideTitles(
                  showTitles: true,
                  getTitlesWidget: (value, _) {
                    final index = value.toInt();
                    if (index < 0 || index >= _groups.length) {
                      return const SizedBox.shrink();
                    }
                    return Padding(
                      padding: const EdgeInsets.only(top: 6),
                      child: Text(
                        statusLabel(_groups[index].key),
                        style: const TextStyle(fontSize: 10),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    );
                  },
                ),
              ),
            ),
            barGroups: [
              for (var i = 0; i < _groups.length; i++)
                BarChartGroupData(
                  x: i,
                  barRods: [
                    BarChartRodData(
                      toY: _groups[i].value,
                      width: 18,
                      color: theme.colorScheme.primary,
                      borderRadius: BorderRadius.circular(4),
                    ),
                  ],
                ),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final error = _error;
    return Scaffold(
      appBar: AppBar(title: Text(widget.title)),
      body: _loading
          ? const AppLoadingSkeleton()
          : error != null
              ? AppErrorCard(message: error, onRetry: _load)
              : _groups.isEmpty
                  ? AppEmptyState(
                      icon: Icons.bar_chart,
                      title: "还没有可统计的${widget.entity.label}",
                      subtitle: "添加记录后这里会自动汇总",
                    )
                  : RefreshIndicator(
                      onRefresh: _load,
                      child: ListView(
                        children: [
                          const LocalModeBanner(),
                          _chart(theme),
                          const SizedBox(height: 12),
                          for (final group in _groups)
                            ListTile(
                              dense: true,
                              title: Text(statusLabel(group.key)),
                              trailing: Text(group.value.toStringAsFixed(2)),
                            ),
                        ],
                      ),
                    ),
    );
  }
}
