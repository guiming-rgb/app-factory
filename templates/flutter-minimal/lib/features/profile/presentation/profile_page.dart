import "package:flutter/material.dart";
import "package:flutter/services.dart";
import "package:go_router/go_router.dart";

import "../../../core/config/env.dart";
import "../../../core/data/app_repository.dart";
import "../../../core/data/nicknames.dart";
import "../../../core/entity/entity_navigation.dart";
import "../../../core/entity/entity_schema.dart";
import "../../../core/supabase/supabase_client.dart";
import "../../../generated/app_menu.dart";
import "../../privacy/presentation/privacy_page.dart";

class ProfilePage extends StatefulWidget {
  const ProfilePage({super.key});

  @override
  State<ProfilePage> createState() => _ProfilePageState();
}

class _ProfilePageState extends State<ProfilePage> {
  bool _deleting = false;

  /// 云端账号 ID：别人给你转账、找到你都要用它；本机模式没有
  late final Future<String?> _accountId = AppRepository.currentUserId();

  /// 是否具备目录运营后台权限
  late final Future<bool> _isAdmin = AppRepository.isAppAdmin();
  final List<EntityDef> _catalogEntities = EntityRegistry.catalogEntities;

  /// 昵称：聊天、动态署名都用它
  Future<String> _nickname = Nicknames.mine();

  Future<void> _editNickname() async {
    final messenger = ScaffoldMessenger.of(context);
    final current = await _nickname;
    if (!mounted) return;
    final answer = await showDialog<String>(
      context: context,
      builder: (dialogContext) => _NicknameDialog(initial: current),
    );
    if (answer == null) return;
    try {
      await Nicknames.save(answer);
      setState(() => _nickname = Nicknames.mine());
      messenger.showSnackBar(const SnackBar(content: Text("昵称已保存")));
    } catch (error) {
      messenger.showSnackBar(SnackBar(content: Text("保存失败：$error")));
    }
  }

  String? get _email {
    if (!Env.hasSupabase) return null;
    return supabaseOrNull?.auth.currentUser?.email;
  }

  Future<void> _deleteAll() async {
    final messenger = ScaffoldMessenger.of(context);
    final answer = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text("删除全部数据"),
        content: const Text("你在这个 App 里的全部数据都会被删除，无法恢复。"),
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
            child: const Text("确认删除"),
          ),
        ],
      ),
    );
    if (answer != true) return;
    setState(() => _deleting = true);
    try {
      await AppRepository.deleteAllMyData();
      messenger.showSnackBar(const SnackBar(content: Text("数据已删除")));
    } catch (error) {
      messenger.showSnackBar(SnackBar(content: Text("删除失败：$error")));
    } finally {
      if (mounted) setState(() => _deleting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final email = _email;
    return Scaffold(
      appBar: AppBar(title: const Text("我的")),
      body: ListView(
        children: [
          Container(
            padding: const EdgeInsets.all(24),
            color: theme.colorScheme.primaryContainer,
            child: Column(
              children: [
                CircleAvatar(
                  radius: 36,
                  backgroundColor: theme.colorScheme.primary,
                  child: Icon(Icons.person, size: 36, color: theme.colorScheme.onPrimary),
                ),
                const SizedBox(height: 12),
                Text(
                  email ?? (Env.hasSupabase ? "未登录" : "本机用户"),
                  style: theme.textTheme.titleMedium?.copyWith(fontWeight: FontWeight.bold),
                ),
              ],
            ),
          ),
          FutureBuilder<String>(
            future: _nickname,
            builder: (context, snapshot) => ListTile(
              leading: const Icon(Icons.face_outlined),
              title: const Text("昵称"),
              subtitle: Text(
                (snapshot.data ?? "").isEmpty ? "还没设置，聊天和发布时显示为「用户」" : snapshot.data!,
              ),
              trailing: const Icon(Icons.edit_outlined),
              onTap: _editNickname,
            ),
          ),
          if (Env.hasSupabase)
            FutureBuilder<String?>(
              future: _accountId,
              builder: (context, snapshot) {
                final id = snapshot.data;
                if (id == null) return const SizedBox.shrink();
                return ListTile(
                  leading: const Icon(Icons.badge_outlined),
                  title: const Text("我的账号 ID"),
                  subtitle: SelectableText(id),
                  trailing: IconButton(
                    tooltip: "复制账号 ID",
                    icon: const Icon(Icons.copy),
                    onPressed: () async {
                      final messenger = ScaffoldMessenger.of(context);
                      await Clipboard.setData(ClipboardData(text: id));
                      messenger.showSnackBar(
                        const SnackBar(content: Text("已复制，发给对方即可收款")),
                      );
                    },
                  ),
                );
              },
            ),
          if (_catalogEntities.isNotEmpty)
            FutureBuilder<bool>(
              future: _isAdmin,
              builder: (context, snapshot) {
                if (snapshot.data != true) return const SizedBox.shrink();
                return ListTile(
                  leading: const Icon(Icons.admin_panel_settings_outlined),
                  title: const Text("运营管理后台"),
                  subtitle: Text(
                    "管理${_catalogEntities.map((e) => e.label).join("、")}",
                  ),
                  trailing: const Icon(Icons.chevron_right),
                  onTap: () => context.push("/admin/catalog"),
                );
              },
            ),
          if (Env.hasSupabase && email == null)
            ListTile(
              leading: const Icon(Icons.login),
              title: const Text("登录或注册"),
              trailing: const Icon(Icons.chevron_right),
              onTap: () => context.push("/login"),
            ),
          for (final entry in appMenuEntries)
            ListTile(
              leading: Icon(entry.icon),
              title: Text(entry.label),
              trailing: const Icon(Icons.chevron_right),
              onTap: () => openRoute(context, entry.route),
            ),
          const Divider(),
          ListTile(
            leading: const Icon(Icons.privacy_tip_outlined),
            title: const Text("隐私政策"),
            trailing: const Icon(Icons.chevron_right),
            onTap: () => Navigator.of(context).push(
              MaterialPageRoute(builder: (_) => const PrivacyPage()),
            ),
          ),
          ListTile(
            leading: Icon(Icons.delete_outline, color: theme.colorScheme.error),
            title: Text("删除全部数据", style: TextStyle(color: theme.colorScheme.error)),
            enabled: !_deleting,
            onTap: _deleteAll,
          ),
        ],
      ),
    );
  }
}

/// 改昵称的输入框；控制器放在 State 里，弹窗退场动画时还在用
class _NicknameDialog extends StatefulWidget {
  const _NicknameDialog({required this.initial});

  final String initial;

  @override
  State<_NicknameDialog> createState() => _NicknameDialogState();
}

class _NicknameDialogState extends State<_NicknameDialog> {
  late final TextEditingController _controller = TextEditingController(text: widget.initial);

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
        title: const Text("设置昵称"),
        content: TextField(
          controller: _controller,
          autofocus: true,
          maxLength: Nicknames.maxLength,
          decoration: const InputDecoration(hintText: "别人看到的名字"),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(context).pop(),
            child: const Text("取消"),
          ),
          FilledButton(
            onPressed: () => Navigator.of(context).pop(_controller.text),
            child: const Text("保存"),
          ),
        ],
      );
}
