import "package:flutter/material.dart";
import "package:table_calendar/table_calendar.dart";

import "../data/app_repository.dart";
import "../widgets/polished_widgets.dart";
import "entity_format.dart";
import "entity_navigation.dart";
import "entity_schema.dart";

/// 日历页：按日期字段把记录放到日历上
class EntityCalendarView extends StatefulWidget {
  const EntityCalendarView({
    super.key,
    required this.entity,
    required this.title,
    required this.dateField,
  });

  final EntityDef entity;
  final String title;
  final String dateField;

  @override
  State<EntityCalendarView> createState() => _EntityCalendarViewState();
}

class _EntityCalendarViewState extends State<EntityCalendarView> {
  final Map<DateTime, List<Map<String, dynamic>>> _events = {};
  DateTime _focused = DateTime.now();
  DateTime _selected = DateTime.now();
  bool _loading = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  DateTime _day(DateTime date) => DateTime(date.year, date.month, date.day);

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final rows = await AppRepository.list(widget.entity, limit: 1000);
      _events.clear();
      for (final row in rows) {
        final date = DateTime.tryParse("${row[widget.dateField]}");
        if (date == null) continue;
        _events.putIfAbsent(_day(date.toLocal()), () => []).add(row);
      }
      if (mounted) setState(() => _loading = false);
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _error = "$error";
        _loading = false;
      });
    }
  }

  List<Map<String, dynamic>> _rowsOn(DateTime day) => _events[_day(day)] ?? const [];

  Future<void> _create() async {
    await openRoute(context, widget.entity.newPath({
      widget.dateField: _selected.toIso8601String(),
    }));
    if (mounted) await _load();
  }

  @override
  Widget build(BuildContext context) {
    final error = _error;
    final entity = widget.entity;
    final rows = _rowsOn(_selected);
    return Scaffold(
      appBar: AppBar(title: Text(widget.title)),
      body: _loading
          ? const AppLoadingSkeleton()
          : error != null
              ? AppErrorCard(message: error, onRetry: _load)
              : Column(
                  children: [
                    const LocalModeBanner(),
                    TableCalendar<Map<String, dynamic>>(
                      firstDay: DateTime(2000),
                      lastDay: DateTime(2100),
                      focusedDay: _focused,
                      locale: "zh_CN",
                      selectedDayPredicate: (day) => isSameDay(day, _selected),
                      eventLoader: _rowsOn,
                      onDaySelected: (selected, focused) => setState(() {
                        _selected = selected;
                        _focused = focused;
                      }),
                      onPageChanged: (focused) => _focused = focused,
                    ),
                    const Divider(height: 1),
                    Expanded(
                      child: rows.isEmpty
                          ? AppEmptyState(
                              icon: entity.icon,
                              title: "这一天没有${entity.label}",
                            )
                          : ListView.builder(
                              itemCount: rows.length,
                              itemBuilder: (_, index) {
                                final row = rows[index];
                                return ListTile(
                                  leading: Icon(entity.icon),
                                  title: Text("${row[entity.titleField] ?? "未命名"}"),
                                  subtitle: Text(formatValue(
                                    entity.field(widget.dateField) ??
                                        const FieldDef("", "", FieldKind.dateTime),
                                    row[widget.dateField],
                                  )),
                                  trailing: const Icon(Icons.chevron_right),
                                  onTap: () async {
                                    await openRoute(context, entity.detailPath("${row["id"]}"));
                                    if (mounted) await _load();
                                  },
                                );
                              },
                            ),
                    ),
                  ],
                ),
      floatingActionButton: FloatingActionButton(
        heroTag: null,
        onPressed: _create,
        tooltip: "添加${entity.label}",
        child: const Icon(Icons.add),
      ),
    );
  }
}
