import "package:fl_chart/fl_chart.dart";
import "package:flutter/material.dart";

import "../widgets/polished_widgets.dart";
import "entity_format.dart";
import "entity_schema.dart";
import "entity_statistics.dart";

/// 报表页：按分组字段汇总数值字段
class EntityChartView extends StatefulWidget {
  const EntityChartView({
    super.key,
    required this.entity,
    required this.title,
    required this.groupField,
    this.valueField,
    this.splitField,
    this.money = false,
    this.route,
  });

  final EntityDef entity;
  final String title;
  final String groupField;

  /// 为空时统计条数
  final String? valueField;
  final String? splitField;
  final bool money;
  final String? route;

  @override
  State<EntityChartView> createState() => _EntityChartViewState();
}

class _EntityChartViewState extends State<EntityChartView>
    with StatisticsRouteRefresh<EntityChartView> {
  @override
  String? get statisticsRoute => widget.route;
  @override
  Future<void> reloadStatistics() => _load();
  List<StatisticGroup> _groups = const [];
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
      final groups = await EntityStatistics().groups(
        widget.entity,
        groupField: widget.groupField,
        valueField: widget.valueField,
        splitField: widget.splitField,
        money: widget.money,
      );
      if (!mounted) return;
      setState(() {
        _groups = groups;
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
    final bars = _groups.take(8).toList();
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
                    if (index < 0 || index >= bars.length) {
                      return const SizedBox.shrink();
                    }
                    return Padding(
                      padding: const EdgeInsets.only(top: 6),
                      child: Text(
                        bars[index].displayLabel,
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
              for (var i = 0; i < bars.length; i++)
                BarChartGroupData(
                  x: i,
                  barRods: [
                    BarChartRodData(
                      toY: bars[i].total,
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
      body:
          _loading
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
                    if (_groups.length > 8)
                      const Padding(
                        padding: EdgeInsets.all(16),
                        child: Text("图表展示金额最高的 8 类，完整分类明细见下方"),
                      ),
                    _chart(theme),
                    const SizedBox(height: 12),
                    for (final group in _groups)
                      ListTile(
                        dense: true,
                        title: Text(group.displayLabel),
                        trailing: Text(
                          "${widget.money ? "¥" : ""}${group.total.toStringAsFixed(2)}",
                        ),
                      ),
                  ],
                ),
              ),
    );
  }
}
