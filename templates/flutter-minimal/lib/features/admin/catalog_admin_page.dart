import "package:flutter/material.dart";
import "package:flutter/services.dart";
import "package:go_router/go_router.dart";

import "../../core/data/app_repository.dart";
import "../../core/entity/entity_format.dart";
import "../../core/entity/entity_form_view.dart";
import "../../core/entity/entity_schema.dart";
import "../../core/widgets/polished_widgets.dart";

/// 内置轻量运营管理后台：仅针对 catalog 目录实体开放新增、编辑、删除与上下架。
class CatalogAdminPage extends StatefulWidget {
  const CatalogAdminPage({super.key});

  @override
  State<CatalogAdminPage> createState() => _CatalogAdminPageState();
}

class _CatalogAdminPageState extends State<CatalogAdminPage> {
  final _searchController = TextEditingController();
  late final List<EntityDef> _catalogEntities = EntityRegistry.catalogEntities;
  int _selectedIndex = 0;
  bool _checkingAdmin = true;
  bool _isAdmin = false;
  String? _accountId;
  bool _loading = false;
  String? _error;
  List<Map<String, dynamic>> _rows = [];

  EntityDef? get _currentEntity =>
      _catalogEntities.isEmpty ? null : _catalogEntities[_selectedIndex];

  @override
  void initState() {
    super.initState();
    _initAccess();
  }

  @override
  void dispose() {
    _searchController.dispose();
    super.dispose();
  }

  Future<void> _initAccess() async {
    setState(() {
      _checkingAdmin = true;
      _error = null;
    });
    final isAdmin = await AppRepository.isAppAdmin();
    final accountId = await AppRepository.currentUserId();
    if (!mounted) return;
    setState(() {
      _isAdmin = isAdmin;
      _accountId = accountId;
      _checkingAdmin = false;
    });
    if (isAdmin && _currentEntity != null) {
      await _loadRows();
    }
  }

  Future<void> _loadRows() async {
    final entity = _currentEntity;
    if (entity == null) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final rows = await AppRepository.list(
        entity,
        search: _searchController.text.trim(),
        includeInactive: true,
        limit: 100,
      );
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

  Future<void> _openForm({String? itemId}) async {
    final entity = _currentEntity;
    if (entity == null) return;
    final saved = await Navigator.of(context).push<bool>(
      MaterialPageRoute(
        builder: (_) => EntityFormView(
          entity: entity,
          title: itemId == null ? "新增${entity.label}" : "编辑${entity.label}",
          itemId: itemId,
        ),
      ),
    );
    if (saved == true && mounted) {
      await _loadRows();
    }
  }

  Future<void> _toggleActive(Map<String, dynamic> row) async {
    final entity = _currentEntity;
    if (entity == null) return;
    final id = "${row["id"] ?? ""}";
    if (id.isEmpty) return;
    final nextActive = row["is_active"] == false;
    final messenger = ScaffoldMessenger.of(context);
    try {
      await AppRepository.update(entity, id, {"is_active": nextActive});
      if (!mounted) return;
      messenger.showSnackBar(
        SnackBar(content: Text(nextActive ? "已上架" : "已下架")),
      );
      await _loadRows();
    } catch (error) {
      if (!mounted) return;
      messenger.showSnackBar(SnackBar(content: Text("操作失败：$error")));
    }
  }

  Future<void> _deleteRow(Map<String, dynamic> row) async {
    final entity = _currentEntity;
    if (entity == null) return;
    final id = "${row["id"] ?? ""}";
    if (id.isEmpty) return;
    final title = "${row[entity.titleField] ?? entity.label}";
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text("删除${entity.label}"),
        content: Text("确认删除「$title」吗？删除后无法恢复。"),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text("取消"),
          ),
          FilledButton(
            style: FilledButton.styleFrom(
              backgroundColor: Theme.of(dialogContext).colorScheme.error,
            ),
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: const Text("删除"),
          ),
        ],
      ),
    );
    if (confirmed != true) return;
    if (!mounted) return;
    final messenger = ScaffoldMessenger.of(context);
    try {
      await AppRepository.remove(entity, id);
      if (!mounted) return;
      messenger.showSnackBar(const SnackBar(content: Text("已删除")));
      await _loadRows();
    } catch (error) {
      if (!mounted) return;
      messenger.showSnackBar(SnackBar(content: Text("删除失败：$error")));
    }
  }

  String _subtitle(EntityDef entity, Map<String, dynamic> row) {
    final parts = <String>[];
    final price = entity.priceField;
    if (price != null && row[price] != null) {
      final field = entity.field(price);
      if (field != null) parts.add(formatValue(field, row[price]));
    }
    final sub = entity.subtitleField;
    if (sub != null && "${row[sub] ?? ""}".trim().isNotEmpty) {
      parts.add("${row[sub]}");
    }
    return parts.join(" · ");
  }

  Widget _accessDeniedView(ThemeData theme) {
    final accountId = _accountId;
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Card(
          child: Padding(
            padding: const EdgeInsets.all(20),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(Icons.lock_outline, size: 48, color: theme.colorScheme.error),
                const SizedBox(height: 12),
                Text("仅运营管理员可访问", style: theme.textTheme.titleMedium),
                const SizedBox(height: 8),
                const Text(
                  "请在 Supabase SQL Editor 将当前账号加入 app_admins 表，或设置 app_metadata.role = 'admin'。",
                  textAlign: TextAlign.center,
                ),
                if (accountId != null && accountId.isNotEmpty) ...[
                  const SizedBox(height: 12),
                  SelectableText(accountId, style: theme.textTheme.bodySmall),
                  TextButton.icon(
                    onPressed: () async {
                      final messenger = ScaffoldMessenger.of(context);
                      await Clipboard.setData(ClipboardData(text: accountId));
                      messenger.showSnackBar(
                        const SnackBar(content: Text("已复制账号 ID")),
                      );
                    },
                    icon: const Icon(Icons.copy, size: 16),
                    label: const Text("复制账号 ID"),
                  ),
                ],
                const SizedBox(height: 12),
                Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    OutlinedButton(
                      onPressed: () => context.push("/login"),
                      child: const Text("切换账号登录"),
                    ),
                    const SizedBox(width: 12),
                    FilledButton(
                      onPressed: _initAccess,
                      child: const Text("重新检查权限"),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final entity = _currentEntity;
    return Scaffold(
      appBar: AppBar(title: const Text("运营管理后台")),
      body: _checkingAdmin
          ? const AppLoadingSkeleton()
          : !_isAdmin
          ? _accessDeniedView(theme)
          : entity == null
          ? const AppEmptyState(
              icon: Icons.inventory_2_outlined,
              title: "当前应用没有目录实体",
            )
          : Column(
              children: [
                if (!AppRepository.isCloud)
                  Container(
                    width: double.infinity,
                    padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
                    color: theme.colorScheme.secondaryContainer,
                    child: const Text(
                      "本机预览模式：连接 Supabase 后自动校验 app_admins 运营权限",
                      style: TextStyle(fontSize: 12),
                    ),
                  ),
                if (_catalogEntities.length > 1)
                  SingleChildScrollView(
                    scrollDirection: Axis.horizontal,
                    padding: const EdgeInsets.fromLTRB(16, 12, 16, 4),
                    child: Row(
                      children: [
                        for (var i = 0; i < _catalogEntities.length; i++)
                          Padding(
                            padding: const EdgeInsets.only(right: 8),
                            child: ChoiceChip(
                              label: Text(_catalogEntities[i].label),
                              selected: i == _selectedIndex,
                              onSelected: (selected) {
                                if (!selected || i == _selectedIndex) return;
                                setState(() {
                                  _selectedIndex = i;
                                  _searchController.clear();
                                });
                                _loadRows();
                              },
                            ),
                          ),
                      ],
                    ),
                  ),
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 8, 16, 4),
                  child: TextField(
                    controller: _searchController,
                    onChanged: (_) => _loadRows(),
                    decoration: InputDecoration(
                      hintText: "搜索${entity.label}…",
                      prefixIcon: const Icon(Icons.search, size: 20),
                      border: OutlineInputBorder(
                        borderRadius: BorderRadius.circular(12),
                      ),
                      isDense: true,
                    ),
                  ),
                ),
                Expanded(
                  child: _loading
                      ? const AppLoadingSkeleton()
                      : _error != null
                      ? AppErrorCard(message: _error!, onRetry: _loadRows)
                      : _rows.isEmpty
                      ? AppEmptyState(
                          icon: entity.icon,
                          title: "还没有${entity.label}",
                          subtitle: "点击右下角添加第一条${entity.label}",
                        )
                      : RefreshIndicator(
                          onRefresh: _loadRows,
                          child: ListView.builder(
                            padding: const EdgeInsets.fromLTRB(12, 8, 12, 96),
                            itemCount: _rows.length,
                            itemBuilder: (_, index) {
                              final row = _rows[index];
                              final id = "${row["id"] ?? ""}";
                              final isActive = row["is_active"] != false;
                              final title = "${row[entity.titleField] ?? "未命名"}";
                              final sub = _subtitle(entity, row);
                              return Card(
                                child: ListTile(
                                  title: Text(title, maxLines: 1, overflow: TextOverflow.ellipsis),
                                  subtitle: Text(
                                    sub.isEmpty
                                        ? (isActive ? "已上架" : "已下架")
                                        : "${isActive ? "已上架" : "已下架"} · $sub",
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                  ),
                                  trailing: Row(
                                    mainAxisSize: MainAxisSize.min,
                                    children: [
                                      TextButton(
                                        key: ValueKey("admin-toggle-$id"),
                                        onPressed: () => _toggleActive(row),
                                        child: Text(isActive ? "下架" : "上架"),
                                      ),
                                      IconButton(
                                        key: ValueKey("admin-edit-$id"),
                                        tooltip: "编辑",
                                        icon: const Icon(Icons.edit_outlined),
                                        onPressed: () => _openForm(itemId: id),
                                      ),
                                      IconButton(
                                        key: ValueKey("admin-delete-$id"),
                                        tooltip: "删除",
                                        icon: const Icon(Icons.delete_outline),
                                        onPressed: () => _deleteRow(row),
                                      ),
                                    ],
                                  ),
                                ),
                              );
                            },
                          ),
                        ),
                ),
              ],
            ),
      floatingActionButton: _isAdmin && entity != null
          ? FloatingActionButton.extended(
              heroTag: null,
              onPressed: () => _openForm(),
              icon: const Icon(Icons.add),
              label: Text("新增${entity.label}"),
            )
          : null,
    );
  }
}
