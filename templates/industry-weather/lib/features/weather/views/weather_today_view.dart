import "package:flutter/material.dart";

import "../../../core/data/app_repository.dart";
import "../../../core/entity/entity_format.dart";
import "../../../core/entity/entity_navigation.dart";
import "../../../core/entity/entity_schema.dart";
import "../../../core/widgets/polished_widgets.dart";
import "../services/weather_service.dart";

/// 今日天气：用已添加的城市坐标查 Open-Meteo，不需要 API Key
class WeatherTodayView extends StatefulWidget {
  const WeatherTodayView({super.key, required this.title, required this.cities});

  final String title;
  final EntityDef cities;

  @override
  State<WeatherTodayView> createState() => _WeatherTodayViewState();
}

class _WeatherTodayViewState extends State<WeatherTodayView> {
  Map<String, dynamic>? _city;
  Map<String, dynamic>? _current;
  List<Map<String, dynamic>> _hourly = const [];
  List<Map<String, dynamic>> _daily = const [];
  bool _loading = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  double _coordinate(Map<String, dynamic> city, String field) =>
      double.tryParse("${city[field]}") ?? 0;

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final rows = await AppRepository.list(widget.cities, limit: 50);
      if (rows.isEmpty) {
        if (mounted) {
          setState(() {
            _city = null;
            _loading = false;
          });
        }
        return;
      }
      final city = rows.firstWhere(
        (row) => row["is_current"] == true,
        orElse: () => rows.first,
      );
      final lat = _coordinate(city, "latitude");
      final lon = _coordinate(city, "longitude");
      final results = await Future.wait([
        WeatherService.fetchWeather(lat, lon),
        WeatherService.fetchHourlyForecast(lat, lon, days: 2),
        WeatherService.fetchDailyForecast(lat, lon),
      ]);
      if (!mounted) return;
      final weather = results[0] as Map<String, dynamic>?;
      setState(() {
        _city = city;
        _current = weather?["current"] as Map<String, dynamic>?;
        _hourly = (results[1] as List<Map<String, dynamic>>?) ?? const [];
        _daily = (results[2] as List<Map<String, dynamic>>?) ?? const [];
        _error = weather == null ? "暂时拿不到天气数据，请检查网络" : null;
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

  String _degrees(Object? value) {
    final number = num.tryParse("$value");
    return number == null ? "—" : "${number.round()}°";
  }

  Widget _currentCard(ThemeData theme) {
    final current = _current ?? const {};
    final code = (current["weather_code"] as num?)?.toInt() ?? 0;
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(20),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text("${_city?[widget.cities.titleField] ?? ""}", style: theme.textTheme.titleMedium),
            const SizedBox(height: 8),
            Text(_degrees(current["temperature_2m"]), style: theme.textTheme.displayMedium),
            Text(WeatherService.weatherCodeToString(code), style: theme.textTheme.titleSmall),
            const SizedBox(height: 12),
            Text(
              "体感 ${_degrees(current["apparent_temperature"])} · "
              "湿度 ${current["relative_humidity_2m"] ?? "—"}% · "
              "风速 ${current["wind_speed_10m"] ?? "—"} km/h",
              style: theme.textTheme.bodySmall,
            ),
          ],
        ),
      ),
    );
  }

  Widget _hourlyStrip(ThemeData theme) {
    final now = DateTime.now();
    final upcoming = _hourly
        .where((hour) => (DateTime.tryParse("${hour["time"]}") ?? now).isAfter(now))
        .take(24)
        .toList();
    return SizedBox(
      height: 96,
      child: ListView.builder(
        scrollDirection: Axis.horizontal,
        padding: const EdgeInsets.symmetric(horizontal: 12),
        itemCount: upcoming.length,
        itemBuilder: (_, index) {
          final hour = upcoming[index];
          final time = DateTime.tryParse("${hour["time"]}");
          return Padding(
            padding: const EdgeInsets.all(10),
            child: Column(
              children: [
                Text(time == null ? "" : "${time.hour}时", style: theme.textTheme.bodySmall),
                const SizedBox(height: 8),
                Text(_degrees(hour["temperature"]), style: theme.textTheme.titleMedium),
                Text("${hour["precipitation_probability"] ?? 0}%", style: theme.textTheme.labelSmall),
              ],
            ),
          );
        },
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
          : _city == null
              ? AppEmptyState(
                  icon: Icons.location_city_outlined,
                  title: "还没有添加城市",
                  subtitle: "添加城市后显示实时天气",
                  actionLabel: "添加城市",
                  onAction: () async {
                    await openRoute(context, widget.cities.newPath());
                    if (mounted) await _load();
                  },
                )
              : error != null
                  ? AppErrorCard(message: error, onRetry: _load)
                  : RefreshIndicator(
                      onRefresh: _load,
                      child: ListView(
                        children: [
                          const LocalModeBanner(),
                          _currentCard(theme),
                          if (_hourly.isNotEmpty) _hourlyStrip(theme),
                          for (final day in _daily)
                            ListTile(
                              title: Text("${day["date"]}"),
                              subtitle: Text(WeatherService.weatherCodeToString(
                                (day["weather_code"] as int?) ?? 0,
                              )),
                              trailing: Text(
                                "${_degrees(day["temp_min"])} ~ ${_degrees(day["temp_max"])}",
                              ),
                            ),
                        ],
                      ),
                    ),
    );
  }
}
