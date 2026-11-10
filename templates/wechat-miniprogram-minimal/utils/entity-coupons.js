/**
 * 结算抵扣优惠券。规则和 Flutter、鸿蒙运行时一致：
 * 没过期、满足门槛、发给所有人或发给本人、本人没在未取消的订单里用过；抵扣大的在前。
 * 金额一律按分算，避免 19.9 × 2 这种浮点误差。
 */
function cents(value) {
  if (value === null || value === undefined || value === "") return 0;
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number * 100) : 0;
}

function centsText(value) {
  const absolute = Math.abs(value);
  return `${value < 0 ? "-" : ""}${Math.floor(absolute / 100)}.${String(absolute % 100).padStart(2, "0")}`;
}

/** 只写日期的券当天有效到 24 点；读不出日期的券不发 */
function stillValid(value, now) {
  if (value === null || value === undefined || value === "") return true;
  const text = String(value).trim();
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const deadline = day ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]) + 1) : new Date(text);
  return !Number.isNaN(deadline.getTime()) && deadline.getTime() > now.getTime();
}

function eligible(config, coupons, orders, options) {
  const now = options.now || new Date();
  const used = new Set(orders
    .filter((order) => !options.statusField || order[options.statusField] !== "cancelled")
    .map((order) => String(order[config.orderCouponField] || ""))
    .filter(Boolean));
  return coupons
    .filter((coupon) => {
      if (cents(coupon[config.discountField]) <= 0) return false;
      if (config.minField && options.subtotal < cents(coupon[config.minField])) return false;
      if (config.expireField && !stillValid(coupon[config.expireField], now)) return false;
      const target = config.ownerField ? String(coupon[config.ownerField] || "") : "";
      if (target && target !== String(options.userId || "")) return false;
      return !used.has(String(coupon.id));
    })
    .sort((a, b) => cents(b[config.discountField]) - cents(a[config.discountField]));
}

/** 选择器里的一行：券名 减¥10.00 · 满¥30.00可用 */
function label(config, titleField, coupon) {
  const parts = [`${coupon[titleField] || "优惠券"} 减¥${centsText(cents(coupon[config.discountField]))}`];
  if (config.minField && cents(coupon[config.minField]) > 0) parts.push(`满¥${centsText(cents(coupon[config.minField]))}可用`);
  return parts.join(" · ");
}

module.exports = { cents, centsText, eligible, label, stillValid };
