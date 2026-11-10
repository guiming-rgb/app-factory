import "package:flutter/material.dart";
import "package:intl/intl.dart";

import "../data/app_repository.dart";
import "entity_schema.dart";

final _dateFormat = DateFormat("yyyy-MM-dd");

/// 起止时间（课表的上课时间），比如「08:00–09:40」；没填开始时间返回空串
String timeRangeText(EntityDef entity, Map<String, dynamic> row) {
  final startField = entity.timeStartField;
  final endField = entity.timeEndField;
  final start = startField == null ? "" : "${row[startField] ?? ""}".trim();
  if (start.isEmpty) return "";
  final end = endField == null ? "" : "${row[endField] ?? ""}".trim();
  return end.isEmpty ? start : "$start–$end";
}
final _dateTimeFormat = DateFormat("yyyy-MM-dd HH:mm");

const _statusLabels = {
  "pending": "待处理",
  "processing": "处理中",
  "in_progress": "进行中",
  "paid": "已支付",
  "unpaid": "待支付",
  "shipped": "已发货",
  "completed": "已完成",
  "done": "已完成",
  "todo": "待办",
  "cancelled": "已取消",
  "canceled": "已取消",
  "active": "进行中",
  "open": "开放中",
  "closed": "已关闭",
  "draft": "草稿",
  "published": "已发布",
  "upcoming": "未开始",
  "live": "进行中",
  "finished": "已结束",
  "success": "成功",
  "failed": "失败",
  "confirmed": "已确认",
  "lead": "线索",
  "qualified": "已验证",
  "proposal": "方案中",
  "won": "赢单",
  "lost": "输单",
  "submitted": "已投递",
  "reviewing": "筛选中",
  "interview": "面试中",
  "rejected": "未通过",
  "hired": "已录用",
  "income": "收入",
  "expense": "支出",
  "transfer": "转账",
  "normal": "普通",
  "urgent": "紧急",
  "liked": "已喜欢",
  "matched": "已匹配",
  "passed": "已跳过",
  "none": "不重复",
  "weekly": "每周",
  "monthly": "每月",
  "cash": "现金",
  "bank": "银行卡",
  "credit": "信用卡",
  "alipay": "支付宝",
  "wechat": "微信",
  "topup": "充值",
  "transfer_in": "转入",
  "female": "女",
  "male": "男",
  "economy": "经济型",
  "comfort": "舒适型",
  "premium": "高档型",
  "luxury": "豪华型",
  "mon": "周一",
  "tue": "周二",
  "wed": "周三",
  "thu": "周四",
  "fri": "周五",
  "sat": "周六",
  "sun": "周日",
};

String statusLabel(String raw) => _statusLabels[raw] ?? raw;

String formatValue(FieldDef field, Object? value) {
  if (value == null || "$value".isEmpty) return "—";
  switch (field.kind) {
    case FieldKind.money:
      final amount = value is num ? value : num.tryParse("$value");
      return amount == null ? "$value" : "¥${amount.toStringAsFixed(2)}";
    case FieldKind.decimal:
      final number = value is num ? value : num.tryParse("$value");
      return number == null ? "$value" : number.toStringAsFixed(2);
    case FieldKind.rating:
      final score = value is num ? value : num.tryParse("$value");
      return score == null ? "$value" : "★ ${score.toStringAsFixed(1)}";
    case FieldKind.boolean:
      return value == true || value == "true" ? "是" : "否";
    case FieldKind.date:
      final parsed = DateTime.tryParse("$value");
      return parsed == null ? "$value" : _dateFormat.format(parsed.toLocal());
    case FieldKind.dateTime:
      final parsed = DateTime.tryParse("$value");
      return parsed == null ? "$value" : _dateTimeFormat.format(parsed.toLocal());
    case FieldKind.choice:
      return statusLabel("$value");
    case FieldKind.json:
    case FieldKind.gallery:
      return value is List ? value.join("、") : "$value";
    default:
      return "$value";
  }
}

/// 把值转成写库的类型；表单里都是字符串
Object? parseInput(FieldDef field, String raw) {
  final text = raw.trim();
  if (text.isEmpty) return null;
  switch (field.kind) {
    case FieldKind.integer:
      return int.tryParse(text);
    case FieldKind.decimal:
    case FieldKind.money:
    case FieldKind.rating:
      return double.tryParse(text);
    default:
      return text;
  }
}

/// 无后端时提示数据只在本机，避免用户以为已经上云
class LocalModeBanner extends StatelessWidget {
  const LocalModeBanner({super.key});

  @override
  Widget build(BuildContext context) {
    if (AppRepository.isCloud) return const SizedBox.shrink();
    final colors = Theme.of(context).colorScheme;
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
      color: colors.secondaryContainer,
      child: Text(
        "本机模式：数据只保存在这台设备，连接云端后可多端同步",
        style: TextStyle(fontSize: 12, color: colors.onSecondaryContainer),
      ),
    );
  }
}

class EntityImage extends StatelessWidget {
  const EntityImage({
    super.key,
    required this.url,
    this.size,
    this.fit = BoxFit.cover,
    this.icon = Icons.image_outlined,
  });

  final String? url;
  final double? size;
  final BoxFit fit;
  final IconData icon;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final fallback = Container(
      width: size,
      height: size,
      color: colors.surfaceContainerHighest,
      alignment: Alignment.center,
      child: Icon(icon, color: colors.onSurfaceVariant),
    );
    final src = url;
    if (src == null || src.isEmpty) return fallback;
    return Image.network(
      src,
      width: size,
      height: size,
      fit: fit,
      errorBuilder: (_, __, ___) => fallback,
    );
  }
}

class StatusChip extends StatelessWidget {
  const StatusChip({super.key, required this.text});

  final String text;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
      decoration: BoxDecoration(
        color: colors.primaryContainer,
        borderRadius: BorderRadius.circular(10),
      ),
      child: Text(
        text,
        style: TextStyle(fontSize: 12, color: colors.onPrimaryContainer),
      ),
    );
  }
}
