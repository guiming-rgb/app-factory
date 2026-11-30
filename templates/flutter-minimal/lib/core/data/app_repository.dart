import "dart:convert";
import "dart:math";

import "package:shared_preferences/shared_preferences.dart";

import "../config/env.dart";
import "../entity/entity_schema.dart";
import "../supabase/supabase_client.dart";
import "../../generated/custom_features.dart";
import "nicknames.dart";

/// App 的唯一数据入口。
/// 配了 Supabase 走云端；没配走本机存储，装上就能完整使用，数据只留在这台设备。
class AppRepository {
  AppRepository._();

  static const _prefix = "entity_table:";
  static final _random = Random();

  static bool get isCloud => Env.hasSupabase;

  /// 云端登录用户的 id；本机模式没有用户，返回 null
  static Future<String?> currentUserId() async {
    if (!isCloud) return null;
    final client = await supabaseClientWithSession();
    return client?.auth.currentUser?.id;
  }

  /// 是否具备内置运营管理权限；云端严格 Fail-Closed，本机模式默认允许预览
  static Future<bool> isAppAdmin() async {
    if (!isCloud) return true;
    try {
      final client = await supabaseClientWithSession();
      final user = client?.auth.currentUser;
      if (user == null) return false;
      final metaRole = "${user.appMetadata["role"] ?? ""}".toLowerCase();
      if (metaRole == "admin" || metaRole == "operator") return true;
      final row = await client!
          .from("app_admins")
          .select("user_id")
          .eq("user_id", user.id)
          .maybeSingle();
      return row != null;
    } catch (_) {
      return false;
    }
  }

  /// whereIn：字段值在给定集合里，比如「关注的人发的动态」
  static Future<List<Map<String, dynamic>>> list(
    EntityDef entity, {
    Map<String, String> where = const {},
    Map<String, Set<String>> whereIn = const {},
    String search = "",
    String? orderBy,
    bool ascending = false,
    int limit = 20,
    int offset = 0,
    bool includeInactive = false,
  }) async {
    final sortField = orderBy ?? "created_at";
    if (isCloud) {
      final client = await supabaseClientWithSession();
      var query = client!.from(entity.table).select();
      if (entity.catalog && !includeInactive) {
        query = query.eq("is_active", true);
      }
      where.forEach((key, value) => query = query.eq(key, value));
      whereIn.forEach((key, values) => query = query.inFilter(key, values.toList()));
      final fields = entity.searchFields;
      if (search.isNotEmpty && fields.isNotEmpty) {
        final pattern = search.replaceAll(",", " ");
        query = query.or(fields.map((f) => "$f.ilike.%$pattern%").join(","));
      }
      return query
          .order(sortField, ascending: ascending)
          .range(offset, offset + limit - 1);
    }

    final rows = await _readTable(entity.table);
    final term = search.toLowerCase();
    final matched = rows.where((row) {
      if (entity.catalog && !includeInactive && row["is_active"] == false) {
        return false;
      }
      final hit = where.entries.every((e) => "${row[e.key]}" == e.value) &&
          whereIn.entries.every(
            (e) => row[e.key] != null && e.value.contains("${row[e.key]}"),
          );
      if (!hit) return false;
      if (term.isEmpty) return true;
      return entity.searchFields
          .any((f) => "${row[f] ?? ""}".toLowerCase().contains(term));
    }).toList();
    matched.sort((a, b) {
      final order = _compareValues(a[sortField], b[sortField]);
      return ascending ? order : -order;
    });
    return matched.skip(offset).take(limit).toList();
  }

  static Future<Map<String, dynamic>?> get(EntityDef entity, String id) async {
    if (isCloud) {
      final client = await supabaseClientWithSession();
      return client!.from(entity.table).select().eq("id", id).maybeSingle();
    }
    final rows = await _readTable(entity.table);
    for (final row in rows) {
      if ("${row["id"]}" == id) return row;
    }
    return null;
  }

  static Future<Map<String, dynamic>> insert(
    EntityDef entity,
    Map<String, dynamic> input,
  ) async {
    // 署名由系统填：动态、照片的作者昵称不让用户每次自己写
    final values = Map<String, dynamic>.of(input);
    if (!entity.readOnly &&
        entity.field("author_name") != null &&
        "${values["author_name"] ?? ""}".trim().isEmpty) {
      values["author_name"] = await Nicknames.signature();
    }
    if (isCloud) {
      final client = await supabaseClientWithSession();
      final owner = client!.auth.currentUser?.id;
      if (owner == null) throw StateError("请先登录");
      return client
          .from(entity.table)
          .insert({...values, entity.ownerField: owner})
          .select()
          .single();
    }
    final rows = await _readTable(entity.table);
    final now = DateTime.now().toIso8601String();
    final row = <String, dynamic>{
      "id": _newId(),
      "created_at": now,
      "updated_at": now,
      if (entity.catalog && !values.containsKey("is_active")) "is_active": true,
      ...values,
    };
    rows.add(row);
    await _writeTable(entity.table, rows);
    return row;
  }

  static Future<void> update(
    EntityDef entity,
    String id,
    Map<String, dynamic> values,
  ) async {
    if (isCloud) {
      final client = await supabaseClientWithSession();
      await client!.from(entity.table).update(values).eq("id", id);
      return;
    }
    final rows = await _readTable(entity.table);
    for (final row in rows) {
      if ("${row["id"]}" == id) {
        row.addAll(values);
        row["updated_at"] = DateTime.now().toIso8601String();
      }
    }
    await _writeTable(entity.table, rows);
  }

  static Future<void> remove(EntityDef entity, String id) async {
    if (isCloud) {
      final client = await supabaseClientWithSession();
      await client!.from(entity.table).delete().eq("id", id);
      return;
    }
    final rows = await _readTable(entity.table);
    rows.removeWhere((row) => "${row["id"]}" == id);
    await _writeTable(entity.table, rows);
  }

  static Future<int> count(
    EntityDef entity, {
    Map<String, String> where = const {},
  }) async {
    if (isCloud) {
      final client = await supabaseClientWithSession();
      var query = client!.from(entity.table).select("id");
      where.forEach((key, value) => query = query.eq(key, value));
      final response = await query.count();
      return response.count;
    }
    final rows = await list(entity, where: where, limit: 1 << 30);
    return rows.length;
  }

  /// 账号注销：删除当前用户在所有业务表与差异功能表/本地缓存里的数据。
  static Future<void> deleteAllMyData() async {
    final prefs = await SharedPreferences.getInstance();
    if (isCloud) {
      final client = await supabaseClientWithSession();
      final owner = client!.auth.currentUser?.id;
      if (owner == null) return;
      for (final entity in EntityRegistry.all.where((e) => !e.readOnly)) {
        try {
          await client.from(entity.table).delete().eq(entity.ownerField, owner);
        } catch (_) {
          // 单表缺失或尚未建表时容错跳过，避免中断其余用户表数据删除与退出登录
        }
      }
      for (final table in customFeatureTables) {
        try {
          await client.from(table).delete().eq("owner_id", owner);
        } catch (_) {
          // 自定义表尚未迁移时容错跳过，保证清理主流程与 signOut 完整执行
        }
      }
      for (final key in prefs.getKeys().toList()) {
        if (key.startsWith("custom_")) await prefs.remove(key);
      }
      await client.auth.signOut();
      return;
    }
    for (final key in prefs.getKeys().toList()) {
      if (key.startsWith(_prefix) || key.startsWith("custom_")) {
        await prefs.remove(key);
      }
    }
    // 目录不是用户的数据：键已清掉，下次读取时恢复演示内容
    for (final entity in EntityRegistry.all.where((e) => !e.readOnly)) {
      await _writeTable(entity.table, []);
    }
  }

  /// 数字按大小比，否则 100 会排在 9 前面
  static int _compareValues(Object? a, Object? b) {
    if (a is num && b is num) return a.compareTo(b);
    return "${a ?? ""}".compareTo("${b ?? ""}");
  }

  static Future<List<Map<String, dynamic>>> _readTable(String table) async {
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString("$_prefix$table");
    if (raw == null) {
      return EntityRegistry.seedFor(table)
          .map((row) => Map<String, dynamic>.of(row))
          .toList();
    }
    return (jsonDecode(raw) as List<dynamic>)
        .map((row) => Map<String, dynamic>.of(row as Map<String, dynamic>))
        .toList();
  }

  static Future<void> _writeTable(
    String table,
    List<Map<String, dynamic>> rows,
  ) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString("$_prefix$table", jsonEncode(rows));
  }

  static String _newId() {
    final stamp = DateTime.now().microsecondsSinceEpoch.toRadixString(36);
    return "local-$stamp-${_random.nextInt(1 << 32).toRadixString(36)}";
  }
}
