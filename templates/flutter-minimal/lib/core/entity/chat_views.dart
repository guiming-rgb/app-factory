import "dart:async";

import "package:flutter/material.dart";
import "package:flutter/services.dart";
import "package:supabase_flutter/supabase_flutter.dart";

import "../data/app_repository.dart";
import "../data/nicknames.dart";
import "../supabase/supabase_client.dart";
import "../widgets/polished_widgets.dart";
import "entity_format.dart";
import "entity_schema.dart";
import "entity_statistics.dart";

const chatRoomEntity = EntityDef(
  table: "chat_rooms",
  label: "聊天",
  titleField: "name",
  icon: Icons.chat_bubble_outline,
  fields: [
    FieldDef("id", "ID", FieldKind.text, inForm: false),
    FieldDef("name", "名称", FieldKind.text, required: true),
    FieldDef("invite_code", "邀请码", FieldKind.text, inForm: false),
    FieldDef("last_message", "最新消息", FieldKind.text, inForm: false),
  ],
);

/// 只用于注销时清掉自己的成员记录，加入聊天走 join_chat_room
const chatMemberEntity = EntityDef(
  table: "chat_room_members",
  label: "成员",
  titleField: "user_id",
  ownerField: "user_id",
  fields: [
    FieldDef("id", "ID", FieldKind.text, inForm: false),
    FieldDef("room_id", "聊天", FieldKind.text, inForm: false),
  ],
);

const chatMessageEntity = EntityDef(
  table: "chat_messages",
  label: "消息",
  titleField: "content",
  ownerField: "user_id",
  fields: [
    FieldDef("id", "ID", FieldKind.text, inForm: false),
    FieldDef("room_id", "聊天", FieldKind.text, inForm: false),
    FieldDef("content", "内容", FieldKind.longText, required: true),
  ],
);

class ChatListView extends StatefulWidget {
  const ChatListView({super.key, required this.title, this.route});

  final String title;

  /// 这个页面的路由：Tab 切回来时重新加载，别处新开的聊天才看得到
  final String? route;

  @override
  State<ChatListView> createState() => _ChatListViewState();
}

class _ChatListViewState extends State<ChatListView>
    with StatisticsRouteRefresh<ChatListView> {
  @override
  String? get statisticsRoute => widget.route;
  @override
  Future<void> reloadStatistics() => _load();

  List<Map<String, dynamic>> _rooms = const [];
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
      final rooms = await AppRepository.list(
        chatRoomEntity,
        orderBy: "updated_at",
        limit: 50,
      );
      if (!mounted) return;
      setState(() {
        _rooms = rooms;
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

  Future<void> _create() async {
    final name = await showDialog<String>(
      context: context,
      builder: (_) => const _ChatPromptDialog(
        title: "新建聊天",
        label: "聊天名称",
        action: "创建",
      ),
    );
    if (name == null || name.isEmpty) return;
    await AppRepository.insert(chatRoomEntity, {"name": name});
    if (mounted) await _load();
  }

  Future<void> _join() async {
    final code = await showDialog<String>(
      context: context,
      builder: (_) => const _ChatPromptDialog(
        title: "加入聊天",
        label: "邀请码",
        action: "加入",
      ),
    );
    if (code == null || code.isEmpty || !mounted) return;
    final messenger = ScaffoldMessenger.of(context);
    try {
      final client = await supabaseClientWithSession();
      await client!.rpc("join_chat_room", params: {"code": code});
      if (mounted) await _load();
    } catch (_) {
      messenger.showSnackBar(
        const SnackBar(content: Text("邀请码不对，或者网络有问题")),
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    final error = _error;
    return Scaffold(
      appBar: AppBar(
        title: Text(widget.title),
        actions: [
          if (AppRepository.isCloud)
            IconButton(
              onPressed: _join,
              tooltip: "输入邀请码",
              icon: const Icon(Icons.group_add_outlined),
            ),
        ],
      ),
      body: _loading
          ? const AppLoadingSkeleton()
          : error != null
              ? AppErrorCard(message: error, onRetry: _load)
              : _rooms.isEmpty
                  ? const AppEmptyState(
                      icon: Icons.chat_bubble_outline,
                      title: "还没有聊天",
                      subtitle: "点右下角开始第一段对话",
                    )
                  : RefreshIndicator(
                      onRefresh: _load,
                      child: ListView.builder(
                        itemCount: _rooms.length,
                        itemBuilder: (_, index) {
                          final room = _rooms[index];
                          final name = "${room["name"] ?? "聊天"}";
                          return ListTile(
                            leading: CircleAvatar(
                              child: Text(name.isEmpty ? "?" : name.substring(0, 1)),
                            ),
                            title: Text(name),
                            subtitle: Text(
                              "${room["last_message"] ?? ""}",
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                            onTap: () async {
                              await Navigator.of(context).push(MaterialPageRoute(
                                builder: (_) => ChatRoomView(
                                  roomId: "${room["id"]}",
                                  roomName: name,
                                ),
                              ));
                              if (mounted) await _load();
                            },
                          );
                        },
                      ),
                    ),
      floatingActionButton: FloatingActionButton(
        heroTag: null,
        onPressed: _create,
        tooltip: "新建聊天",
        child: const Icon(Icons.add_comment_outlined),
      ),
    );
  }
}

/// 输入框的控制器要活过弹窗的退场动画，所以放在 State 里
class _ChatPromptDialog extends StatefulWidget {
  const _ChatPromptDialog({
    required this.title,
    required this.label,
    required this.action,
  });

  final String title;
  final String label;
  final String action;

  @override
  State<_ChatPromptDialog> createState() => _ChatPromptDialogState();
}

class _ChatPromptDialogState extends State<_ChatPromptDialog> {
  final _controller = TextEditingController();

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: Text(widget.title),
      content: TextField(
        controller: _controller,
        autofocus: true,
        decoration: InputDecoration(labelText: widget.label),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text("取消"),
        ),
        FilledButton(
          onPressed: () => Navigator.of(context).pop(_controller.text.trim()),
          child: Text(widget.action),
        ),
      ],
    );
  }
}

class ChatRoomView extends StatefulWidget {
  const ChatRoomView({super.key, required this.roomId, required this.roomName});

  final String roomId;
  final String roomName;

  @override
  State<ChatRoomView> createState() => _ChatRoomViewState();
}

class _ChatRoomViewState extends State<ChatRoomView> {
  final _input = TextEditingController();
  final _scroll = ScrollController();
  List<Map<String, dynamic>> _messages = [];
  Map<String, String> _names = const {};
  RealtimeChannel? _channel;
  bool _loading = true;
  bool _sending = false;

  @override
  void initState() {
    super.initState();
    _load();
    _subscribe();
  }

  @override
  void dispose() {
    _channel?.unsubscribe();
    _input.dispose();
    _scroll.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    final rows = await AppRepository.list(
      chatMessageEntity,
      where: {"room_id": widget.roomId},
      ascending: true,
      limit: 200,
    );
    final names = await Nicknames.lookup(rows.map((m) => "${m["user_id"] ?? ""}"));
    if (!mounted) return;
    setState(() {
      _messages = rows;
      _names = names;
      _loading = false;
    });
    _toBottom();
  }

  void _subscribe() {
    final client = supabaseOrNull;
    if (client == null) return;
    _channel = client.channel("room_${widget.roomId}")
      ..onPostgresChanges(
        event: PostgresChangeEvent.insert,
        schema: "public",
        table: chatMessageEntity.table,
        filter: PostgresChangeFilter(
          type: PostgresChangeFilterType.eq,
          column: "room_id",
          value: widget.roomId,
        ),
        callback: (payload) {
          if (!mounted) return;
          final record = payload.newRecord;
          final seen = _messages.any((m) => "${m["id"]}" == "${record["id"]}");
          if (seen) return;
          setState(() => _messages = [..._messages, record]);
          _toBottom();
          // 新来的发送人补查昵称
          Nicknames.lookup(["${record["user_id"] ?? ""}"]).then((names) {
            if (mounted) setState(() => _names = {..._names, ...names});
          });
        },
      )
      ..subscribe();
  }

  void _toBottom() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (_scroll.hasClients) _scroll.jumpTo(_scroll.position.maxScrollExtent);
    });
  }

  Future<void> _send() async {
    final text = _input.text.trim();
    if (text.isEmpty || _sending) return;
    final messenger = ScaffoldMessenger.of(context);
    setState(() => _sending = true);
    try {
      final row = await AppRepository.insert(chatMessageEntity, {
        "room_id": widget.roomId,
        "content": text,
      });
      // 云端由数据库触发器更新，普通成员没有改聊天室的权限
      if (!AppRepository.isCloud) {
        await AppRepository.update(chatRoomEntity, widget.roomId, {
          "last_message": text,
        });
      }
      _input.clear();
      if (!mounted) return;
      final seen = _messages.any((m) => "${m["id"]}" == "${row["id"]}");
      if (!seen) setState(() => _messages = [..._messages, row]);
      _toBottom();
    } catch (error) {
      messenger.showSnackBar(SnackBar(content: Text("发送失败：$error")));
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  Future<void> _invite() async {
    final room = await AppRepository.get(chatRoomEntity, widget.roomId);
    final code = "${room?["invite_code"] ?? ""}";
    if (!mounted || code.isEmpty) return;
    await showDialog<void>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text("邀请好友"),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Text("把邀请码发给好友，对方在聊天页右上角输入后就能加入。"),
            const SizedBox(height: 12),
            SelectableText(
              code,
              style: Theme.of(dialogContext).textTheme.titleLarge,
            ),
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(),
            child: const Text("关闭"),
          ),
          FilledButton(
            onPressed: () async {
              await Clipboard.setData(ClipboardData(text: code));
              if (dialogContext.mounted) Navigator.of(dialogContext).pop();
            },
            child: const Text("复制"),
          ),
        ],
      ),
    );
  }

  Widget _bubble(Map<String, dynamic> message, ThemeData theme) {
    final me = supabaseOrNull?.auth.currentUser?.id;
    final sender = "${message["user_id"] ?? ""}";
    final mine = me == null || sender == me;
    return Align(
      alignment: mine ? Alignment.centerRight : Alignment.centerLeft,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment:
            mine ? CrossAxisAlignment.end : CrossAxisAlignment.start,
        children: [
          if (!mine)
            Padding(
              padding: const EdgeInsets.only(left: 14, top: 4),
              child: Text(_names[sender] ?? Nicknames.display(sender), style: theme.textTheme.labelSmall),
            ),
          Container(
            margin: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
            constraints: const BoxConstraints(maxWidth: 280),
            decoration: BoxDecoration(
              color: mine
                  ? theme.colorScheme.primaryContainer
                  : theme.colorScheme.surfaceContainerHighest,
              borderRadius: BorderRadius.circular(12),
            ),
            child: Text("${message["content"] ?? ""}"),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(
        title: Text(widget.roomName),
        actions: [
          if (AppRepository.isCloud)
            IconButton(
              onPressed: _invite,
              tooltip: "邀请好友",
              icon: const Icon(Icons.person_add_alt_outlined),
            ),
        ],
      ),
      body: Column(
        children: [
          const LocalModeBanner(),
          Expanded(
            child: _loading
                ? const AppLoadingSkeleton()
                : _messages.isEmpty
                    ? const AppEmptyState(
                        icon: Icons.forum_outlined,
                        title: "发送第一条消息",
                      )
                    : ListView.builder(
                        controller: _scroll,
                        itemCount: _messages.length,
                        itemBuilder: (_, index) => _bubble(_messages[index], theme),
                      ),
          ),
          SafeArea(
            top: false,
            child: Padding(
              padding: const EdgeInsets.all(8),
              child: Row(
                children: [
                  Expanded(
                    child: TextField(
                      controller: _input,
                      textInputAction: TextInputAction.send,
                      onSubmitted: (_) => _send(),
                      decoration: const InputDecoration(hintText: "输入消息"),
                    ),
                  ),
                  IconButton(
                    onPressed: _sending ? null : _send,
                    tooltip: "发送",
                    icon: const Icon(Icons.send),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}
