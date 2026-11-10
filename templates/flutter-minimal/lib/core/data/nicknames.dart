import "package:shared_preferences/shared_preferences.dart";

import "../supabase/supabase_client.dart";
import "app_repository.dart";

/// 昵称：聊天里的发送人、动态和照片的署名都用它。
/// 云端存 nicknames 表（所有人可读、只能改自己的），本机模式存在这台设备上。
class Nicknames {
  Nicknames._();

  static const _localKey = "my_nickname";
  static const maxLength = 20;
  static final Map<String, String> _cache = {};

  /// 自己的昵称，没设过返回空串
  static Future<String> mine() async {
    if (!AppRepository.isCloud) {
      final prefs = await SharedPreferences.getInstance();
      return prefs.getString(_localKey) ?? "";
    }
    final client = await supabaseClientWithSession();
    final id = client?.auth.currentUser?.id;
    if (client == null || id == null) return "";
    final cached = _cache[id];
    if (cached != null) return cached;
    final row = await client.from("nicknames").select("nickname").eq("id", id).maybeSingle();
    final name = "${row?["nickname"] ?? ""}";
    _cache[id] = name;
    return name;
  }

  static Future<void> save(String nickname) async {
    final name = nickname.trim();
    if (name.isEmpty || name.length > maxLength) {
      throw ArgumentError("昵称要 1 到 $maxLength 个字");
    }
    if (!AppRepository.isCloud) {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(_localKey, name);
      return;
    }
    final client = await supabaseClientWithSession();
    final id = client?.auth.currentUser?.id;
    if (client == null || id == null) throw StateError("请先登录");
    await client.from("nicknames").upsert({"id": id, "nickname": name});
    _cache[id] = name;
  }

  /// 批量查别人的昵称；查不到的显示「用户」加账号前 4 位
  static Future<Map<String, String>> lookup(Iterable<String> ids) async {
    final all = ids.where((id) => id.isNotEmpty).toSet();
    final missing = all.where((id) => !_cache.containsKey(id)).toList();
    if (missing.isNotEmpty && AppRepository.isCloud) {
      final client = await supabaseClientWithSession();
      if (client != null) {
        final rows = await client.from("nicknames").select("id,nickname").inFilter("id", missing);
        for (final row in rows) {
          _cache["${row["id"]}"] = "${row["nickname"] ?? ""}";
        }
      }
    }
    return {for (final id in all) id: display(id)};
  }

  static String display(String id) {
    final name = _cache[id] ?? "";
    if (name.isNotEmpty) return name;
    return "用户 ${id.length > 4 ? id.substring(0, 4) : id}";
  }

  /// 发帖署名：有昵称用昵称；云端没设时用「用户 + 账号前 4 位」；本机模式用「我」
  static Future<String> signature() async {
    final name = await mine();
    if (name.isNotEmpty) return name;
    if (!AppRepository.isCloud) return "我";
    final id = await AppRepository.currentUserId();
    return id == null ? "" : display(id);
  }
}
