import "package:flutter/material.dart";
import "package:go_router/go_router.dart";

import "../data/app_repository.dart";
import "../widgets/polished_widgets.dart";
import "entity_format.dart";
import "entity_navigation.dart";
import "entity_schema.dart";
import "entity_statistics.dart";

class EntityFormView extends StatefulWidget {
  const EntityFormView({
    super.key,
    required this.entity,
    required this.title,
    this.itemId,
    this.initial = const {},
    this.successRoute,
  });

  final EntityDef entity;
  final String title;

  /// 有值时是编辑，没有时是新建
  final String? itemId;

  /// 预填字段，比如从详情页带过来的外键
  final Map<String, String> initial;

  /// 新建成功后跳转的路由，默认返回上一页
  final String? successRoute;

  @override
  State<EntityFormView> createState() => _EntityFormViewState();
}

class _EntityFormViewState extends State<EntityFormView> {
  final _formKey = GlobalKey<FormState>();
  final Map<String, TextEditingController> _controllers = {};
  final Map<String, Object?> _values = {};
  bool _loading = false;
  bool _saving = false;
  String? _error;

  EntityDef get _entity => widget.entity;

  @override
  void initState() {
    super.initState();
    for (final field in _entity.formFields) {
      final seed = widget.initial[field.name];
      if (_usesController(field)) {
        _controllers[field.name] = TextEditingController(text: seed ?? "");
      } else if (seed != null) {
        _values[field.name] = seed;
      } else if (field.kind == FieldKind.choice && field.options.isNotEmpty) {
        _values[field.name] = field.options.first;
      }
    }
    final id = widget.itemId;
    if (id != null && id.isNotEmpty) _loadExisting(id);
  }

  @override
  void dispose() {
    for (final controller in _controllers.values) {
      controller.dispose();
    }
    super.dispose();
  }

  bool _usesController(FieldDef field) {
    switch (field.kind) {
      case FieldKind.boolean:
      case FieldKind.date:
      case FieldKind.dateTime:
      case FieldKind.relation:
      case FieldKind.choice:
        return false;
      default:
        return true;
    }
  }

  Future<void> _loadExisting(String id) async {
    setState(() => _loading = true);
    try {
      final row = await AppRepository.get(_entity, id);
      if (!mounted || row == null) return;
      for (final field in _entity.formFields) {
        final value = row[field.name];
        if (_usesController(field)) {
          _controllers[field.name]?.text = value == null ? "" : "$value";
        } else {
          _values[field.name] = value;
        }
      }
    } catch (error) {
      _error = "$error";
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Map<String, dynamic> _collect() {
    final out = <String, dynamic>{};
    for (final field in _entity.formFields) {
      final controller = _controllers[field.name];
      if (controller != null) {
        out[field.name] = parseInput(field, controller.text);
      } else if (_values.containsKey(field.name)) {
        out[field.name] = _values[field.name];
      }
    }
    return out;
  }

  Future<void> _submit() async {
    if (!(_formKey.currentState?.validate() ?? false)) return;
    final router = GoRouter.of(context);
    final messenger = ScaffoldMessenger.of(context);
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      final id = widget.itemId;
      final values = _collect();
      EntityStatistics.validateFormValues(_entity, values);
      if (id != null && id.isNotEmpty) {
        await AppRepository.update(_entity, id, values);
      } else {
        await AppRepository.insert(_entity, values);
      }
      messenger.showSnackBar(const SnackBar(content: Text("已保存")));
      final next = widget.successRoute;
      if (next != null && id == null) {
        replaceRoute(router, next);
      } else if (router.canPop()) {
        router.pop(true);
      }
    } catch (error) {
      if (mounted) setState(() => _error = "保存失败：$error");
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  String? _validate(FieldDef field, String? value) {
    final text = (value ?? "").trim();
    if (field.required && text.isEmpty) return "请填写${field.label}";
    if (text.isEmpty) return null;
    if (field.kind == FieldKind.integer && int.tryParse(text) == null) {
      return "请输入整数";
    }
    final numeric =
        field.kind == FieldKind.decimal ||
        field.kind == FieldKind.money ||
        field.kind == FieldKind.rating;
    if (numeric) {
      final value = double.tryParse(text);
      if (value == null || !value.isFinite) return "请输入有限数字";
    }
    if (_entity.derived.any(
          (derived) =>
              derived.terms.any((term) => term.monthFrom == field.name),
        ) &&
        !EntityStatistics.isValidMonth(text)) {
      return "请输入 YYYY-MM 格式的有效月份";
    }
    return null;
  }

  Future<void> _pickDate(FieldDef field) async {
    final initial =
        DateTime.tryParse("${_values[field.name]}") ?? DateTime.now();
    final date = await showDatePicker(
      context: context,
      initialDate: initial,
      firstDate: DateTime(2000),
      lastDate: DateTime(2100),
    );
    if (date == null || !mounted) return;
    var picked = date;
    if (field.kind == FieldKind.dateTime) {
      final time = await showTimePicker(
        context: context,
        initialTime: TimeOfDay.fromDateTime(initial),
      );
      if (time != null) {
        picked = DateTime(
          date.year,
          date.month,
          date.day,
          time.hour,
          time.minute,
        );
      }
    }
    if (mounted) {
      setState(() => _values[field.name] = picked.toIso8601String());
    }
  }

  Widget _input(FieldDef field) {
    switch (field.kind) {
      case FieldKind.boolean:
        return SwitchListTile(
          contentPadding: EdgeInsets.zero,
          title: Text(field.label),
          value: _values[field.name] == true || _values[field.name] == "true",
          onChanged: (value) => setState(() => _values[field.name] = value),
        );
      case FieldKind.date:
      case FieldKind.dateTime:
        return InkWell(
          onTap: () => _pickDate(field),
          child: InputDecorator(
            decoration: InputDecoration(
              labelText: field.label,
              suffixIcon: const Icon(Icons.calendar_today_outlined),
            ),
            child: Text(formatValue(field, _values[field.name])),
          ),
        );
      case FieldKind.choice:
        return DropdownButtonFormField<String>(
          initialValue: _values[field.name] as String?,
          decoration: InputDecoration(labelText: field.label),
          items: [
            for (final option in field.options)
              DropdownMenuItem(value: option, child: Text(statusLabel(option))),
          ],
          onChanged: (value) => setState(() => _values[field.name] = value),
          validator: (value) => _validate(field, value),
        );
      case FieldKind.relation:
        return _RelationPicker(
          field: field,
          value: _values[field.name]?.toString(),
          onChanged: (value) => setState(() => _values[field.name] = value),
          validator: (value) => _validate(field, value),
        );
      default:
        final long =
            field.kind == FieldKind.longText || field.kind == FieldKind.json;
        final numeric =
            field.kind == FieldKind.integer ||
            field.kind == FieldKind.decimal ||
            field.kind == FieldKind.money ||
            field.kind == FieldKind.rating;
        return TextFormField(
          controller: _controllers[field.name],
          decoration: InputDecoration(
            labelText: field.label,
            hintText: field.kind == FieldKind.image ? "图片链接" : null,
          ),
          keyboardType:
              numeric
                  ? const TextInputType.numberWithOptions(decimal: true)
                  : (long ? TextInputType.multiline : TextInputType.text),
          maxLines: long ? 4 : 1,
          validator: (value) => _validate(field, value),
        );
    }
  }

  @override
  Widget build(BuildContext context) {
    final error = _error;
    return Scaffold(
      appBar: AppBar(title: Text(widget.title)),
      body:
          _loading
              ? const AppLoadingSkeleton()
              : Form(
                key: _formKey,
                child: ListView(
                  padding: const EdgeInsets.all(16),
                  children: [
                    const LocalModeBanner(),
                    for (final field in _entity.formFields) ...[
                      _input(field),
                      const SizedBox(height: 12),
                    ],
                    if (error != null)
                      Padding(
                        padding: const EdgeInsets.only(bottom: 12),
                        child: Text(
                          error,
                          style: TextStyle(
                            color: Theme.of(context).colorScheme.error,
                          ),
                        ),
                      ),
                    FilledButton(
                      onPressed: _saving ? null : _submit,
                      child:
                          _saving
                              ? const SizedBox(
                                width: 20,
                                height: 20,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                ),
                              )
                              : const Text("保存"),
                    ),
                  ],
                ),
              ),
    );
  }
}

class _RelationPicker extends StatefulWidget {
  const _RelationPicker({
    required this.field,
    required this.value,
    required this.onChanged,
    required this.validator,
  });

  final FieldDef field;
  final String? value;
  final ValueChanged<String?> onChanged;
  final FormFieldValidator<String> validator;

  @override
  State<_RelationPicker> createState() => _RelationPickerState();
}

class _RelationPickerState extends State<_RelationPicker> {
  late final Future<List<Map<String, dynamic>>> _rows;
  EntityDef? _target;

  @override
  void initState() {
    super.initState();
    _target = EntityRegistry.byTable(widget.field.target ?? "");
    final target = _target;
    _rows =
        target == null
            ? Future.value(const [])
            : AppRepository.list(target, limit: 200);
  }

  @override
  Widget build(BuildContext context) {
    return FutureBuilder<List<Map<String, dynamic>>>(
      future: _rows,
      builder: (context, snapshot) {
        final rows = snapshot.data ?? const [];
        final target = _target;
        final ids = rows.map((row) => "${row["id"]}").toSet();
        final selected = ids.contains(widget.value) ? widget.value : null;
        return DropdownButtonFormField<String>(
          key: ValueKey("${widget.field.name}-${rows.length}-$selected"),
          initialValue: selected,
          decoration: InputDecoration(labelText: widget.field.label),
          items: [
            for (final row in rows)
              DropdownMenuItem(
                value: "${row["id"]}",
                child: Text(
                  "${row[target?.titleField] ?? row["id"]}",
                  overflow: TextOverflow.ellipsis,
                ),
              ),
          ],
          onChanged: widget.onChanged,
          validator: widget.validator,
        );
      },
    );
  }
}
