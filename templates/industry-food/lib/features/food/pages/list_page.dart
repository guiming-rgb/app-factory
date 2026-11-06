import 'package:flutter/material.dart';
import 'package:supabase_flutter/supabase_flutter.dart';
import '../../../core/theme/app_theme.dart';
import '../../../core/widgets/polished_widgets.dart';
import '../../../core/supabase/supabase_client.dart';
import 'detail_page.dart';
import 'form_page.dart';

class RestaurantListPage extends StatefulWidget {
  const RestaurantListPage({super.key});
  @override
  State<RestaurantListPage> createState() => _RestaurantListPageState();
}

class _RestaurantListPageState extends State<RestaurantListPage> {
  final _searchCtrl = TextEditingController();
  List<Map<String,dynamic>> _items = [];
  bool _loading = true;
  String? _error;

  @override
  void initState() { super.initState(); _load(); }
  @override
  void dispose() { _searchCtrl.dispose(); super.dispose(); }

  Future<void> _load([String? search]) async {
    setState(() { _loading = true; _error = null; });
    try {
      final client = supabaseOrNull;
      if (client == null) {
        var items = _sampleData();
        if (search != null && search.isNotEmpty) {
          final q = search.toLowerCase();
          items = items.where((item) {
            final name = (item['name'] ?? item['title'] ?? '').toString().toLowerCase();
            return name.contains(q);
          }).toList();
        }
        setState(() { _items = items; _loading = false; });
        return;
      }
      var q = client.from("restaurants").select("*");
      if (search != null && search.isNotEmpty) q = q.ilike("name", "%$search%");
      final rows = await q.order("created_at",ascending:false).limit(50);
      setState(() { _items = List<Map<String,dynamic>>.from(rows as List); _loading = false; });
    } catch (e) {
      setState(() { _error = e.toString(); _loading = false; });
    }
  }

  List<Map<String, dynamic>> _sampleData() {
    final now = DateTime.now().toIso8601String();
    return [
      {'id': 'demo-1', 'name': '示例数据 A', 'title': '示例数据 A', 'created_at': now},
      {'id': 'demo-2', 'name': '示例数据 B', 'title': '示例数据 B', 'created_at': now},
    ];
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text("Restaurant")),
      body: Column(children: [
        AppSearchBar(controller: _searchCtrl, onChanged: (v) => _load(v)),
        Expanded(child: _loading ? const AppLoadingSkeleton() :
          _error != null ? AppErrorCard(message: _error!, onRetry: () => _load()) :
          _items.isEmpty ? const AppEmptyState(icon: Icons.inbox, title: "暂无数据", subtitle: "点击右下角 + 添加") :
          RefreshIndicator(onRefresh: () => _load(), child: ListView.builder(
            itemCount: _items.length, itemBuilder: (_, i) {
              final item = _items[i];
              return Card(child: ListTile(
                title: Text((item['name']??item['title']??item['id']??'').toString()),
                subtitle: Text(item['created_at']?.toString()??''),
                trailing: const Icon(Icons.chevron_right),
                onTap: () => Navigator.push(context, MaterialPageRoute(builder: (_) => RestaurantDetailPage(itemId: (item['id'] ?? '').toString()))),
              ));
            }
          )),
        ),
      ]),
      floatingActionButton: FloatingActionButton(onPressed: () => Navigator.push(context, MaterialPageRoute(builder: (_) => const RestaurantFormPage())).then((_) => _load()), child: const Icon(Icons.add)),
    );
  }
}
