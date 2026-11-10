import { readFileSync } from "fs";
import { join } from "path";

/**
 * 门禁共用的行业 spec 夹具。
 * verify-industry-parity 与 verify-generated-apps 用同一份，避免两边漂移。
 */

/** 19 行业定义 — 门禁动态生成用的最小 spec */
export const ALL_INDUSTRIES = [
  { ind: "finance", name: "记账", displayName: "记账本", screens: [{id:"dashboard_view",title:"总览",type:"dashboard"},{id:"transaction_list",title:"账单",type:"list",entity:"transactions"},{id:"add_transaction",title:"记一笔",type:"form",entity:"transactions"}] },
  { ind: "crm", name: "CRM", displayName: "客户管理", screens: [{id:"dashboard",title:"统计",type:"dashboard"},{id:"client_list",title:"客户",type:"list",entity:"contacts"},{id:"kanban",title:"看板",type:"kanban"}] },
  { ind: "fitness", name: "健身", displayName: "健身助手", screens: [{id:"today",title:"今日",type:"dashboard"},{id:"course_list",title:"课程",type:"list",entity:"workouts"},{id:"calendar",title:"日程",type:"calendar"}] },
  { ind: "ecommerce", name: "电商", displayName: "商城", screens: [{id:"home",title:"首页",type:"card_grid"},{id:"product_list",title:"商品",type:"list",entity:"products"},{id:"cart",title:"购物车",type:"list",entity:"cart_items"}] },
  { ind: "education", name: "教育", displayName: "课程表", screens: [{id:"timetable",title:"课表",type:"calendar"},{id:"course_list",title:"课程",type:"list",entity:"courses"},{id:"grades",title:"成绩",type:"list",entity:"grades"}] },
  { ind: "social", name: "社交", displayName: "社区", screens: [{id:"feed",title:"动态",type:"list",entity:"posts"},{id:"create_post",title:"发布",type:"form",entity:"posts"}] },
  { ind: "food", name: "外卖", displayName: "外卖", screens: [{id:"home",title:"首页",type:"card_grid"},{id:"restaurant_list",title:"商家",type:"list",entity:"restaurants"}] },
  { ind: "hotel", name: "酒店", displayName: "酒店预订", screens: [{id:"hotel_list",title:"酒店",type:"list",entity:"hotels"},{id:"booking",title:"预订",type:"form",entity:"bookings"}] },
  { ind: "recruitment", name: "招聘", displayName: "招聘", screens: [{id:"job_list",title:"职位",type:"list",entity:"jobs"},{id:"company_list",title:"公司",type:"list"}] },
  { ind: "property", name: "物业", displayName: "物业", screens: [{id:"home",title:"首页",type:"dashboard"},{id:"repair_list",title:"报修",type:"list",entity:"repairs"}] },
  { ind: "video", name: "影音", displayName: "视频", screens: [{id:"home",title:"首页",type:"card_grid"},{id:"video_list",title:"视频",type:"list",entity:"videos"}] },
  { ind: "weather", name: "天气", displayName: "天气", screens: [{id:"today",title:"今日",type:"dashboard"},{id:"city_list",title:"城市",type:"list",entity:"cities"}] },
  { ind: "sports", name: "体育", displayName: "体育赛事", screens: [{id:"live",title:"直播",type:"card_grid"},{id:"match_list",title:"赛程",type:"list",entity:"matches"}] },
  { ind: "photo", name: "照片", displayName: "照片分享", screens: [{id:"discover",title:"发现",type:"list",entity:"photos"},{id:"upload",title:"发布",type:"form",entity:"photos"}] },
  { ind: "dating", name: "交友", displayName: "交友", screens: [{id:"discover",title:"发现",type:"card_grid"},{id:"profile_detail",title:"详情",type:"detail"}] },
  { ind: "medical", name: "医疗", displayName: "在线问诊", screens: [{id:"home",title:"首页",type:"card_grid"},{id:"doctor_list",title:"医生",type:"list",entity:"doctors"}] },
  { ind: "blog", name: "博客", displayName: "博客", screens: [{id:"feed",title:"推荐",type:"list",entity:"articles"},{id:"category_list",title:"分类",type:"list"}] },
  { ind: "game", name: "游戏", displayName: "休闲游戏", screens: [{id:"play",title:"开始游戏",type:"game"},{id:"scores",title:"排行榜",type:"list",entity:"game_scores"}] },
  { ind: "payment", name: "支付", displayName: "收银台", screens: [{id:"checkout",title:"结算",type:"payment"},{id:"orders",title:"订单",type:"list",entity:"orders"}] },
];

export function buildIndustrySpec({ ind, displayName, screens }, prefix = "parity") {
  const tabHome = { id: "home", title: "首页", type: "tabRoot" };
  const profile = { id: "profile", title: "我的", type: "placeholder" };
  const middle = screens.filter((s) => s.id !== "home" && s.id !== "profile");
  const mergedScreens = [tabHome, ...middle, profile];
  const firstTab = middle[0]?.id || "list";

  return {
    specVersion: "0.1.0",
    appName: `${prefix}_${ind}`,
    displayName,
    targets: {
      flutter: { enabled: true, platforms: ["ios","android","web"], formFactors: ["phone"] },
      backend: { provider: "supabase" },
      harmony: { enabled: true, formFactors: ["phone"] },
      wechatMiniProgram: { enabled: true }
    },
    screens: mergedScreens,
    entities: middle.filter(s => s.entity).map(s => ({
      name: s.entity || "items",
      fields: [{ name: "id", type: "uuid", primary: true }, { name: "title", type: "string" }, { name: "created_at", type: "datetime" }],
    })),
    navigation: { tabs: ["home", firstTab, "profile"].slice(0, 3) },
    limitations: ["门禁验证"],
    metadata: { category: ind }
  };
}

/** LLM 产出的 spec 可能用到任何屏幕类型，这份夹具让每个 emitter 都过真编译 */
const ALL_SCREEN_TYPES = [
  "list", "detail", "form", "dashboard", "card_grid", "calendar", "chart", "kanban", "swipe",
  "onboarding", "map", "chat", "call", "payment", "iot", "game", "ar", "medical",
  "automotive", "banking", "insurance", "kyc",
];

export function buildAllScreenTypesSpec() {
  const fields = [
    { name: "id", type: "uuid", primary: true },
    { name: "title", type: "string" },
    { name: "price", type: "float" },
    { name: "status", type: "string" },
    { name: "image_url", type: "image" },
    { name: "starts_at", type: "datetime" },
    { name: "created_at", type: "datetime" },
  ];
  const screens = [
    { id: "home", title: "首页", type: "tabRoot" },
    ...ALL_SCREEN_TYPES.map((type) => ({
      id: `s_${type}`,
      title: `"${type}" 页`,
      type,
      entity: ["list", "detail", "form", "card_grid", "calendar", "chart", "kanban", "swipe", "dashboard"].includes(type)
        ? "widgets"
        : undefined,
    })),
    { id: "profile", title: "我的", type: "placeholder" },
  ];
  return {
    specVersion: "0.1.0",
    appName: "gate_all_screens",
    displayName: "全\"类型\"校验",
    targets: {
      flutter: { enabled: true, platforms: ["ios", "android", "web"], formFactors: ["phone"] },
      backend: { provider: "supabase" },
      harmony: { enabled: true, formFactors: ["phone"] },
      wechatMiniProgram: { enabled: true },
    },
    screens,
    entities: [{ name: "widgets", fields }],
    navigation: { tabs: ["home", "s_list", "profile"] },
    limitations: ["门禁验证"],
    metadata: {},
  };
}

/** 全部门禁规格：19 个模板、19 个行业、全屏幕类型和 schema 样例 */
export async function loadAllFixtures(root, filter) {
  const { TEMPLATE_LIBRARY } = await import("../../lib/app-spec/template-library.ts");
  const fixtures = [
    ...TEMPLATE_LIBRARY.map((t) => ({ id: `template:${t.id}`, spec: t.spec })),
    ...ALL_INDUSTRIES.map((i) => ({
      id: `industry:${i.ind}`,
      spec: buildIndustrySpec(i, "gate"),
    })),
    { id: "screens:all-types", spec: buildAllScreenTypesSpec() },
    ...["valid-minimal", "valid-todo-minimal", "valid-shooter-minimal", "valid-wechat-full"].map((name) => ({
      id: `example:${name}`,
      spec: JSON.parse(readFileSync(join(root, "docs/schemas/examples", `${name}.json`), "utf8")),
    })),
  ];
  if (!filter) return fixtures;
  return fixtures.filter((f) => filter.some((word) => f.id.includes(word)));
}
