import { text } from './EntityFormat'

/**
 * 结算抵扣优惠券。规则和 Flutter、小程序运行时一致：
 * 没过期、满足门槛、发给所有人或发给本人、本人没在未取消的订单里用过；抵扣大的在前。
 * 金额一律按分算，避免 19.9 × 2 这种浮点误差。
 */
export class CouponConfig {
  table: string = ''
  ownerField: string = ''
  discountField: string = ''
  minField: string = ''
  expireField: string = ''
  orderCouponField: string = ''
  orderDiscountField: string = ''
}

export function moneyCents(value: Object | undefined): number {
  if (value === undefined || value === null) return 0
  const raw = String(value).trim()
  if (raw.length === 0) return 0
  const number = Number(raw)
  return Number.isFinite(number) ? Math.round(number * 100) : 0
}

export function centsText(value: number): string {
  const absolute = Math.abs(value)
  const rest = absolute % 100
  return `${value < 0 ? '-' : ''}${Math.floor(absolute / 100)}.${rest < 10 ? '0' : ''}${rest}`
}

/** 只写日期的券当天有效到 24 点；读不出日期的券不发 */
export function couponStillValid(raw: string, now: Date): boolean {
  if (raw.length === 0) return true
  const day = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(raw)
  const deadline = day !== null
    ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]) + 1)
    : new Date(raw)
  return Number.isFinite(deadline.getTime()) && deadline.getTime() > now.getTime()
}

export function eligibleCoupons(config: CouponConfig, coupons: Array<Record<string, Object>>,
  orders: Array<Record<string, Object>>, subtotal: number, statusField: string, userId: string,
  now: Date): Array<Record<string, Object>> {
  const used: Set<string> = new Set<string>()
  orders.forEach((order: Record<string, Object>) => {
    if (statusField.length > 0 && text(order, statusField) === 'cancelled') return
    const id = text(order, config.orderCouponField)
    if (id.length > 0) used.add(id)
  })
  const result = coupons.filter((coupon: Record<string, Object>) => {
    if (moneyCents(coupon[config.discountField]) <= 0) return false
    if (config.minField.length > 0 && subtotal < moneyCents(coupon[config.minField])) return false
    if (config.expireField.length > 0 && !couponStillValid(text(coupon, config.expireField), now)) return false
    const target = config.ownerField.length > 0 ? text(coupon, config.ownerField) : ''
    if (target.length > 0 && target !== userId) return false
    return !used.has(text(coupon, 'id'))
  })
  result.sort((a: Record<string, Object>, b: Record<string, Object>) =>
    moneyCents(b[config.discountField]) - moneyCents(a[config.discountField]))
  return result
}
