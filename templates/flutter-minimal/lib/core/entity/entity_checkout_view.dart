import "package:flutter/material.dart";
import "package:go_router/go_router.dart";

import "../data/app_repository.dart";
import "../widgets/polished_widgets.dart";
import "entity_format.dart";
import "entity_navigation.dart";
import "entity_schema.dart";

/// 购物车底部的合计栏
class CartSummaryBar extends StatelessWidget {
  const CartSummaryBar({
    super.key,
    required this.rows,
    required this.priceField,
    required this.quantityField,
    required this.checkoutRoute,
  });

  final List<Map<String, dynamic>> rows;
  final String priceField;
  final String quantityField;
  final String checkoutRoute;

  @override
  Widget build(BuildContext context) {
    final total = cartTotal(rows, priceField, quantityField);
    final theme = Theme.of(context);
    return SafeArea(
      top: false,
      child: Container(
        padding: const EdgeInsets.fromLTRB(16, 10, 16, 10),
        decoration: BoxDecoration(
          color: theme.colorScheme.surface,
          border: Border(top: BorderSide(color: theme.dividerColor)),
        ),
        child: Row(
          children: [
            Expanded(
              child: Text(
                "合计 ¥${total.toStringAsFixed(2)}",
                style: theme.textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w700),
              ),
            ),
            FilledButton(
              onPressed: rows.isEmpty ? null : () => openRoute(context, checkoutRoute),
              child: const Text("去结算"),
            ),
          ],
        ),
      ),
    );
  }
}

double cartTotal(
  List<Map<String, dynamic>> rows,
  String priceField,
  String quantityField,
) =>
    rows.fold<double>(0, (total, row) {
      final price = num.tryParse("${row[priceField]}") ?? 0;
      final quantity = num.tryParse("${row[quantityField]}") ?? 1;
      return total + price * quantity;
    });

/// 结算：把购物车变成订单，然后清空购物车。
/// 没有接入在线支付时订单保持待支付，界面上明确告知。
class EntityCheckoutView extends StatefulWidget {
  const EntityCheckoutView({
    super.key,
    required this.title,
    required this.cart,
    required this.order,
    required this.priceField,
    required this.quantityField,
    required this.totalField,
    this.statusField,
    this.addressField,
    this.ordersRoute,
  });

  final String title;
  final EntityDef cart;
  final EntityDef order;
  final String priceField;
  final String quantityField;
  final String totalField;
  final String? statusField;
  final String? addressField;
  final String? ordersRoute;

  @override
  State<EntityCheckoutView> createState() => _EntityCheckoutViewState();
}

class _EntityCheckoutViewState extends State<EntityCheckoutView> {
  final _address = TextEditingController();
  List<Map<String, dynamic>> _rows = const [];
  bool _loading = true;
  bool _submitting = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _address.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final rows = await AppRepository.list(widget.cart, limit: 200);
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

  Future<void> _submit() async {
    final addressField = widget.addressField;
    if (addressField != null && _address.text.trim().isEmpty) {
      setState(() => _error = "请填写收货地址");
      return;
    }
    final router = GoRouter.of(context);
    final messenger = ScaffoldMessenger.of(context);
    setState(() {
      _submitting = true;
      _error = null;
    });
    try {
      final total = cartTotal(_rows, widget.priceField, widget.quantityField);
      final statusField = widget.statusField;
      await AppRepository.insert(widget.order, {
        widget.totalField: total,
        if (statusField != null) statusField: "unpaid",
        if (addressField != null) addressField: _address.text.trim(),
      });
      for (final row in _rows) {
        await AppRepository.remove(widget.cart, "${row["id"]}");
      }
      messenger.showSnackBar(const SnackBar(content: Text("订单已提交")));
      final route = widget.ordersRoute;
      if (route != null) {
        replaceRoute(router, route);
      } else {
        router.pop();
      }
    } catch (error) {
      if (mounted) setState(() => _error = "提交失败：$error");
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final cart = widget.cart;
    final total = cartTotal(_rows, widget.priceField, widget.quantityField);
    final error = _error;
    final priceDef = cart.field(widget.priceField);
    return Scaffold(
      appBar: AppBar(title: Text(widget.title)),
      body: _loading
          ? const AppLoadingSkeleton()
          : _rows.isEmpty
              ? AppEmptyState(icon: cart.icon, title: "没有待结算的${cart.label}")
              : ListView(
                  padding: const EdgeInsets.all(16),
                  children: [
                    for (final row in _rows)
                      ListTile(
                        contentPadding: EdgeInsets.zero,
                        title: Text("${row[cart.titleField] ?? "未命名"}"),
                        subtitle: Text("数量 ${row[widget.quantityField] ?? 1}"),
                        trailing: Text(
                          priceDef == null ? "" : formatValue(priceDef, row[widget.priceField]),
                        ),
                      ),
                    const Divider(),
                    if (widget.addressField != null) ...[
                      TextField(
                        controller: _address,
                        decoration: const InputDecoration(labelText: "收货地址"),
                      ),
                      const SizedBox(height: 12),
                    ],
                    Text(
                      "合计 ¥${total.toStringAsFixed(2)}",
                      style: theme.textTheme.titleLarge?.copyWith(fontWeight: FontWeight.w700),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      "未接入在线支付，提交后订单状态为待支付",
                      style: theme.textTheme.bodySmall,
                    ),
                    if (error != null) ...[
                      const SizedBox(height: 8),
                      Text(error, style: TextStyle(color: theme.colorScheme.error)),
                    ],
                    const SizedBox(height: 16),
                    FilledButton(
                      onPressed: _submitting ? null : _submit,
                      child: Text(_submitting ? "提交中…" : "提交订单"),
                    ),
                  ],
                ),
    );
  }
}

/// 收银台：没有购物车的 App 用它记一笔待支付订单
class EntityPaymentView extends StatefulWidget {
  const EntityPaymentView({
    super.key,
    required this.title,
    required this.order,
    required this.amountField,
    this.statusField,
    this.ordersRoute,
  });

  final String title;
  final EntityDef order;
  final String amountField;
  final String? statusField;
  final String? ordersRoute;

  @override
  State<EntityPaymentView> createState() => _EntityPaymentViewState();
}

class _EntityPaymentViewState extends State<EntityPaymentView> {
  final _amount = TextEditingController();
  bool _saving = false;
  String? _error;

  @override
  void dispose() {
    _amount.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    final amount = double.tryParse(_amount.text.trim());
    if (amount == null || !amount.isFinite || amount <= 0) {
      setState(() => _error = "请输入有效金额");
      return;
    }
    final router = GoRouter.of(context);
    final messenger = ScaffoldMessenger.of(context);
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      final statusField = widget.statusField;
      await AppRepository.insert(widget.order, {
        widget.amountField: amount,
        if (statusField != null) statusField: "unpaid",
      });
      messenger.showSnackBar(const SnackBar(content: Text("订单已创建")));
      final route = widget.ordersRoute;
      if (route != null) {
        replaceRoute(router, route);
      } else {
        _amount.clear();
      }
    } catch (error) {
      if (mounted) setState(() => _error = "创建失败：$error");
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final error = _error;
    return Scaffold(
      appBar: AppBar(title: Text(widget.title)),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          TextField(
            controller: _amount,
            keyboardType: const TextInputType.numberWithOptions(decimal: true),
            decoration: const InputDecoration(labelText: "金额", prefixText: "¥ "),
          ),
          const SizedBox(height: 8),
          Text("未接入在线支付，提交后订单状态为待支付", style: theme.textTheme.bodySmall),
          if (error != null) ...[
            const SizedBox(height: 8),
            Text(error, style: TextStyle(color: theme.colorScheme.error)),
          ],
          const SizedBox(height: 16),
          FilledButton(
            onPressed: _saving ? null : _submit,
            child: Text(_saving ? "提交中…" : "创建订单"),
          ),
        ],
      ),
    );
  }
}
