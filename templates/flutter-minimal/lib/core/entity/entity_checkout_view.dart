import "package:flutter/material.dart";
import "package:go_router/go_router.dart";

import "../data/app_repository.dart";
import "../supabase/supabase_client.dart";
import "../widgets/polished_widgets.dart";
import "entity_format.dart";
import "entity_navigation.dart";
import "entity_schema.dart";
import "entity_statistics.dart";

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

/// 结算可用的优惠券：券表、抵扣金额、门槛、到期；订单上记用了哪张券、抵了多少
class CheckoutCoupon {
  const CheckoutCoupon({
    required this.entity,
    required this.discountField,
    required this.orderCouponField,
    required this.orderDiscountField,
    this.minField,
    this.expireField,
  });

  final EntityDef entity;
  final String discountField;
  final String? minField;
  final String? expireField;
  final String orderCouponField;
  final String orderDiscountField;
}

/// 金额按分算，避免 19.9 × 2 这种浮点误差
int moneyCents(Object? value) {
  final number = num.tryParse("${value ?? ""}".trim());
  if (number == null || !number.isFinite) return 0;
  return (number * 100).round();
}

String centsText(int cents) => (cents / 100).toStringAsFixed(2);

int cartCents(
  List<Map<String, dynamic>> rows,
  String priceField,
  String quantityField,
) =>
    rows.fold<int>(0, (total, row) {
      final quantity = num.tryParse("${row[quantityField]}") ?? 1;
      return total + (moneyCents(row[priceField]) * quantity).round();
    });

/// 只写日期的券当天有效到 24 点；读不出日期的券不发
bool couponStillValid(Object? value, DateTime now) {
  final text = "${value ?? ""}".trim();
  if (text.isEmpty) return true;
  final parsed = DateTime.tryParse(text);
  if (parsed == null) return false;
  final deadline = RegExp(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$").hasMatch(text)
      ? DateTime(parsed.year, parsed.month, parsed.day + 1)
      : parsed;
  return deadline.isAfter(now);
}

/// 能用的券：没过期、满足门槛、发给所有人或发给本人、本人没在未取消的订单里用过。抵扣大的在前
List<Map<String, dynamic>> eligibleCoupons(
  CheckoutCoupon config,
  List<Map<String, dynamic>> coupons,
  List<Map<String, dynamic>> orders, {
  required int subtotalCents,
  String? statusField,
  String? userId,
  DateTime? now,
}) {
  final moment = now ?? DateTime.now();
  final used = <String>{
    for (final order in orders)
      if (statusField == null || order[statusField] != "cancelled")
        "${order[config.orderCouponField] ?? ""}",
  }..remove("");
  final owner = config.entity.ownerField;
  final result = coupons.where((coupon) {
    if (moneyCents(coupon[config.discountField]) <= 0) return false;
    final min = config.minField;
    if (min != null && subtotalCents < moneyCents(coupon[min])) return false;
    final expire = config.expireField;
    if (expire != null && !couponStillValid(coupon[expire], moment)) return false;
    final target = "${coupon[owner] ?? ""}";
    if (target.isNotEmpty && target != userId) return false;
    return !used.contains("${coupon["id"]}");
  }).toList();
  result.sort(
    (a, b) => moneyCents(b[config.discountField])
        .compareTo(moneyCents(a[config.discountField])),
  );
  return result;
}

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
    this.coupon,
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

  /// 有优惠券时结算页可以选券抵扣
  final CheckoutCoupon? coupon;

  @override
  State<EntityCheckoutView> createState() => _EntityCheckoutViewState();
}

class _EntityCheckoutViewState extends State<EntityCheckoutView> {
  final _address = TextEditingController();
  List<Map<String, dynamic>> _rows = const [];
  List<Map<String, dynamic>> _coupons = const [];
  String? _couponId;
  bool _loading = true;
  bool _submitting = false;
  String? _error;

  int get _subtotal => cartCents(_rows, widget.priceField, widget.quantityField);

  Map<String, dynamic>? get _selectedCoupon {
    for (final row in _coupons) {
      if ("${row["id"]}" == _couponId) return row;
    }
    return null;
  }

  int get _discount {
    final coupon = widget.coupon;
    final selected = _selectedCoupon;
    if (coupon == null || selected == null) return 0;
    final value = moneyCents(selected[coupon.discountField]);
    return value > _subtotal ? _subtotal : value;
  }

  int get _total => _subtotal - _discount;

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
      var coupons = const <Map<String, dynamic>>[];
      final coupon = widget.coupon;
      if (coupon != null) {
        // 券和订单都读全量，判断哪张已经用过
        final statistics = EntityStatistics();
        final userId = AppRepository.isCloud
            ? (await supabaseClientWithSession())?.auth.currentUser?.id
            : null;
        coupons = eligibleCoupons(
          coupon,
          await statistics.allRows(coupon.entity),
          await statistics.allRows(widget.order),
          subtotalCents: cartCents(rows, widget.priceField, widget.quantityField),
          statusField: widget.statusField,
          userId: userId,
        );
      }
      if (!mounted) return;
      setState(() {
        _rows = rows;
        _coupons = coupons;
        // 默认用抵扣最多的那张
        _couponId = coupons.isEmpty ? null : "${coupons.first["id"]}";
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
      final statusField = widget.statusField;
      final coupon = widget.coupon;
      final selected = _selectedCoupon;
      await AppRepository.insert(widget.order, {
        widget.totalField: _total / 100,
        if (statusField != null) statusField: "unpaid",
        if (addressField != null) addressField: _address.text.trim(),
        if (coupon != null && selected != null) ...{
          coupon.orderCouponField: "${selected["id"]}",
          coupon.orderDiscountField: _discount / 100,
        },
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

  Widget _couponTile(String? id, String title, String? subtitle) => ListTile(
        contentPadding: EdgeInsets.zero,
        leading: Icon(
          _couponId == id ? Icons.radio_button_checked : Icons.radio_button_unchecked,
        ),
        title: Text(title),
        subtitle: subtitle == null ? null : Text(subtitle),
        onTap: () => setState(() => _couponId = id),
      );

  String? _couponNote(CheckoutCoupon coupon, Map<String, dynamic> row) {
    final parts = <String>[];
    final min = coupon.minField;
    if (min != null && moneyCents(row[min]) > 0) {
      parts.add("满¥${centsText(moneyCents(row[min]))}可用");
    }
    final expire = coupon.expireField;
    final field = expire == null ? null : coupon.entity.field(expire);
    if (expire != null && field != null && "${row[expire] ?? ""}".isNotEmpty) {
      parts.add("${formatValue(field, row[expire])} 到期");
    }
    return parts.isEmpty ? null : parts.join(" · ");
  }

  List<Widget> _couponSection(ThemeData theme) {
    final coupon = widget.coupon;
    if (coupon == null) return const [];
    return [
      Text("优惠券", style: theme.textTheme.titleSmall),
      if (_coupons.isEmpty)
        const Padding(
          padding: EdgeInsets.symmetric(vertical: 8),
          child: Text("暂无可用优惠券"),
        )
      else ...[
        _couponTile(null, "不使用优惠券", null),
        for (final row in _coupons)
          _couponTile(
            "${row["id"]}",
            "${row[coupon.entity.titleField] ?? "优惠券"} · 减¥${centsText(moneyCents(row[coupon.discountField]))}",
            _couponNote(coupon, row),
          ),
      ],
      const Divider(),
    ];
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final cart = widget.cart;
    final discount = _discount;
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
                    ..._couponSection(theme),
                    if (widget.addressField != null) ...[
                      TextField(
                        controller: _address,
                        decoration: const InputDecoration(labelText: "收货地址"),
                      ),
                      const SizedBox(height: 12),
                    ],
                    if (discount > 0) ...[
                      Text("商品金额 ¥${centsText(_subtotal)}"),
                      Text(
                        "优惠 -¥${centsText(discount)}",
                        style: TextStyle(color: theme.colorScheme.primary),
                      ),
                      const SizedBox(height: 4),
                    ],
                    Text(
                      "合计 ¥${centsText(_total)}",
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
