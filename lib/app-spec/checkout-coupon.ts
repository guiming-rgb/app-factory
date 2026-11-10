import type { AppSpecEntity, AppSpecEntityField } from "./entity-scaffold";
import type { PresentedEntity } from "./entity-presentation";

/**
 * 结算抵扣优惠券：有购物车结算、又有优惠券实体的 App 自动开启。
 * 三栈运行时按同一套规则判断哪些券能用，这里只负责找出字段。
 */

export type CouponSetup = {
  coupon: PresentedEntity;
  /** 抵扣金额 */
  discountField: string;
  /** 满多少可用 */
  minField?: string;
  /** 到期时间 */
  expireField?: string;
  /** 订单上记用了哪张券 */
  orderCouponField: string;
  /** 订单上记抵了多少 */
  orderDiscountField: string;
};

const COUPON_ENTITY = /coupon|voucher/;
const DISCOUNT_FIELD = /^(discount|amount|value)$/;
const MIN_FIELD = /^(min_order|min_amount|threshold)$/;
const EXPIRE_FIELD = /^(expire_at|expires_at|expiry|valid_until|end_date|end_at)$/;
const NUMBER_TYPES = new Set(["int", "float"]);

export function isCouponEntityName(name: string): boolean {
  return COUPON_ENTITY.test(name.toLowerCase());
}

/** 订单上记券的两个字段名 */
export function orderCouponFields(coupon: { name: string }): { couponField: string; discountField: string } {
  return { couponField: `${coupon.name}_id`, discountField: "discount" };
}

/** Spec 层：优惠券实体有没有能当抵扣金额的数字字段 */
export function couponDiscountField(entity: AppSpecEntity): AppSpecEntityField | undefined {
  return entity.fields.find((field) => DISCOUNT_FIELD.test(field.name) && NUMBER_TYPES.has(field.type.toLowerCase()));
}

export function findCouponSetup(entities: PresentedEntity[], order: PresentedEntity): CouponSetup | undefined {
  const coupon = entities.find((entity) => entity.name !== order.name && isCouponEntityName(entity.name));
  if (!coupon) return undefined;
  const discountField = coupon.fields.find((field) => field.kind === "money" && DISCOUNT_FIELD.test(field.name))?.name;
  const names = orderCouponFields(coupon);
  const orderCouponField = order.fields.find((field) => field.name === names.couponField)?.name;
  const orderDiscountField = order.fields.find((field) => field.name === names.discountField && field.kind === "money")?.name;
  if (!discountField || !orderCouponField || !orderDiscountField) return undefined;
  return {
    coupon,
    discountField,
    minField: coupon.fields.find((field) => field.kind === "money" && MIN_FIELD.test(field.name))?.name,
    expireField: coupon.fields.find((field) =>
      (field.kind === "date" || field.kind === "dateTime") && EXPIRE_FIELD.test(field.name))?.name,
    orderCouponField,
    orderDiscountField
  };
}
