import "package:flutter/material.dart";

/// 字段的展示和输入方式。由 App Spec 的字段类型和字段名推导。
enum FieldKind {
  text,
  longText,
  integer,
  decimal,
  money,
  rating,
  boolean,
  date,
  dateTime,
  image,
  gallery,
  json,
  relation,
  choice,
}

class FieldDef {
  const FieldDef(
    this.name,
    this.label,
    this.kind, {
    this.required = false,
    this.target,
    this.options = const [],
    this.inForm = true,
  });

  final String name;
  final String label;
  final FieldKind kind;
  final bool required;

  /// relation 字段指向的表
  final String? target;
  final List<String> options;

  /// 系统字段不进表单
  final bool inForm;
}

/// 详情页底部的子实体入口，比如餐厅下的菜单
class EntityChild {
  const EntityChild(this.table, this.foreignKey, this.label);

  final String table;
  final String foreignKey;
  final String label;
}

class EntityDef {
  const EntityDef({
    required this.table,
    required this.label,
    required this.fields,
    required this.titleField,
    this.subtitleField,
    this.imageField,
    this.priceField,
    this.statusField,
    this.dateField,
    this.ownerField = "owner_id",
    this.children = const [],
    this.listRoute,
    this.detailRoute,
    this.formRoute,
    this.icon = Icons.article_outlined,
    this.readOnly = false,
  });

  final String table;
  final String label;
  final List<FieldDef> fields;
  final String titleField;
  final String? subtitleField;
  final String? imageField;
  final String? priceField;
  final String? statusField;
  final String? dateField;
  final String ownerField;
  final List<EntityChild> children;
  final String? listRoute;
  final String? detailRoute;
  final String? formRoute;
  final IconData icon;

  /// 目录型数据：用户只读，由运营方在后台维护
  final bool readOnly;

  FieldDef? field(String name) {
    for (final f in fields) {
      if (f.name == name) return f;
    }
    return null;
  }

  List<FieldDef> get formFields => fields.where((f) => f.inForm).toList();

  List<String> get searchFields => fields
      .where((f) => f.kind == FieldKind.text || f.kind == FieldKind.longText)
      .map((f) => f.name)
      .take(3)
      .toList();

  String get listPath => listRoute ?? "/entity/$table";

  String detailPath(String id) =>
      detailRoute != null ? "$detailRoute/$id" : "/entity/$table/$id";

  String newPath([Map<String, String> prefill = const {}]) {
    final base = formRoute ?? "/entity/$table/new";
    if (prefill.isEmpty) return base;
    return Uri(path: base, queryParameters: prefill).toString();
  }

  String editPath(String id) {
    final base = formRoute ?? "/entity/$table/new";
    return Uri(path: base, queryParameters: {"id": id}).toString();
  }
}

/// 实体注册表：generated/app_schema.dart 在启动时写入。
class EntityRegistry {
  EntityRegistry._();

  static final Map<String, EntityDef> _byTable = {};
  static Map<String, List<Map<String, dynamic>>> _seed = const {};
  static Set<String> _tabRoutes = const {};

  static void register(
    Iterable<EntityDef> entities, {
    Map<String, List<Map<String, dynamic>>> seed = const {},
    Set<String> tabRoutes = const {},
  }) {
    for (final entity in entities) {
      _byTable[entity.table] = entity;
    }
    _seed = seed;
    _tabRoutes = tabRoutes;
  }

  static bool isTabRoute(String route) =>
      _tabRoutes.contains(Uri.parse(route).path);

  static EntityDef? byTable(String table) => _byTable[table];

  static Iterable<EntityDef> get all => _byTable.values;

  static List<Map<String, dynamic>> seedFor(String table) =>
      _seed[table] ?? const [];
}
