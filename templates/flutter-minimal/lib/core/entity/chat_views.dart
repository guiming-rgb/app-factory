import "dart:async";

import "package:flutter/material.dart";
import "package:supabase_flutter/supabase_flutter.dart";

import "../data/app_repository.dart";
import "../supabase/supabase_client.dart";
import "../widgets/polished_widgets.dart";
import "entity_format.dart";
import "entity_schema.dart";

const chatRoomEntity = EntityDef(
  table: "chat_rooms",
  label: "聊天",
  titleField: "name",
  icon: Icons.chat_bubble_outline,
  fields: [
    FieldDef("id", "ID", FieldKind.text, inForm: false),
    FieldDef("name", "名称", FieldKind.text, required: true),
    FieldDef("last_message", "最新消息", FieldKind.text, inForm: false),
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
  const ChatListView({super.key, required this.title});

  final String title;

  @override
  State<ChatListView> createState() => _ChatListViewState();
}

class _ChatListViewState extends State<ChatListView> {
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
    final controller = TextEditingController();
    final name = await showDialog<String>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text("新建聊天"),
        content: TextField(
          controller: controller,
          autofocus: true,
          decoration: const InputDecoration(labelText: "聊天名称"),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(),
            child: const Text("取消"),
          ),
          FilledButton(
            onPressed: () => Navigator.of(dialogContext).pop(controller.text.trim()),
            child: const Text("创建"),
          ),
        ],
      ),
    );
    controller.dispose();
    if (name == null || name.isEmpty) return;
    await AppRepository.insert(chatRoomEntity, {"name": name});
    if (mounted) await _load();
  }

  @override
  Widget build(BuildContext context) {
    final error = _error;
    return Scaffold(
      appBar: AppBar(title: Text(widget.title)),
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
    if (!mounted) return;
    setState(() {
      _messages = rows;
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
      await AppRepository.update(chatRoomEntity, widget.roomId, {
        "last_message": text,
      });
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

  Widget _bubble(Map<String, dynamic> message, ThemeData theme) {
    return Align(
      alignment: Alignment.centerRight,
      child: Container(
        margin: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        constraints: const BoxConstraints(maxWidth: 280),
        decoration: BoxDecoration(
          color: theme.colorScheme.primaryContainer,
          borderRadius: BorderRadius.circular(12),
        ),
        child: Text("${message["content"] ?? ""}"),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(title: Text(widget.roomName)),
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
