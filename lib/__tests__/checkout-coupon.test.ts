import { describe, expect, it } from "vitest";
import { findCouponSetup } from "@/lib/app-spec/checkout-coupon";
import { normalizeSpecForCodegen, presentEntities, seedRowsFor } from "@/lib/app-spec/entity-presentation";
import { generateCreateTableDDL } from "@/lib/app-spec/generate-ddl";
import { parseEntities } from "@/lib/app-spec/entity-scaffold";
import { getTemplateById } from "@/lib/app-spec/template-library";
import { buildPageContext, emitCheckoutPage } from "@/lib/flutter-codegen/emit-entity-pages";
import { buildWechatContext, wechatPageFiles } from "@/lib/wechat-codegen/emit-entity-pages";
import { buildHarmonyContext, emitHarmonyScreenPage } from "@/lib/harmony-codegen/emit-entity-pages";

function templateSpec(id: string) {
  return normalizeSpecForCodegen(getTemplateById(id)!.spec);
}

describe("checkout coupons", () => {
  it("adds coupon and discount fields to the food delivery order and finds the coupon rules", () => {
    const spec = templateSpec("food_delivery");
    const order = parseEntities(spec).find((entity) => entity.name === "order")!;
    expect(order.fields.filter((field) => ["coupon_id", "discount"].includes(field.name))
      .map((field) => ({ name: field.name, type: field.type })))
      .toEqual([{ name: "coupon_id", type: "uuid" }, { name: "discount", type: "float" }]);
    const entities = presentEntities(spec);
    const setup = findCouponSetup(entities, entities.find((entity) => entity.name === "order")!);
    expect(setup).toMatchObject({
      discountField: "discount", minField: "min_order", expireField: "expire_at",
      orderCouponField: "coupon_id", orderDiscountField: "discount"
    });
    expect(setup!.coupon.table).toBe("coupons");
    expect(generateCreateTableDDL(spec).fullSql).toMatch(/coupon_id uuid,\n\s+discount double precision/);
  });

  it("leaves shops without coupons unchanged", () => {
    const spec = templateSpec("ecommerce");
    const order = parseEntities(spec).find((entity) => entity.name === "order")!;
    expect(order.fields.some((field) => field.name === "coupon_id" || field.name === "discount")).toBe(false);
    expect(buildPageContext(spec).cart?.coupon).toBeUndefined();
  });

  it("seeds readable coupons whose title matches the discount and threshold", () => {
    const coupon = presentEntities(templateSpec("food_delivery")).find((entity) => entity.name === "coupon")!;
    const rows = seedRowsFor(coupon);
    expect(rows.map((row) => [row.code, row.discount, row.min_order])).toEqual([
      ["满20减5", 5, 20], ["满30减8", 8, 30], ["满40减10", 10, 40],
      ["满60减15", 15, 60], ["满80减20", 20, 80], ["满120减30", 30, 120]
    ]);
  });

  it("passes the coupon rules to all three checkout pages", () => {
    const spec = templateSpec("food_delivery");
    const checkout = spec.screens.find((screen) => screen.type === "payment")!;
    expect(emitCheckoutPage(checkout, buildPageContext(spec))).toContain("coupon: const CheckoutCoupon(");
    const wechat = wechatPageFiles(checkout, buildWechatContext(spec))!;
    expect(wechat.js).toContain('"coupon": {');
    expect(wechat.js).toContain('"orderCouponField": "coupon_id"');
    const harmony = emitHarmonyScreenPage(checkout, buildHarmonyContext(spec)).source;
    expect(harmony).toContain("couponTable: 'coupons'");
    expect(harmony).toContain("orderDiscountField: 'discount'");
  });
});
