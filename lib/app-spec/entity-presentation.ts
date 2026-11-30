import type { AppSpec, AppSpecDerivedField, AppSpecScreen } from "./types";
import { normalizeStatistics } from "./statistics";
import { couponDiscountField, isCouponEntityName, orderCouponFields } from "./checkout-coupon";
import {
  entityTableName,
  listTitleField,
  parseEntities,
  primaryKeyField,
  type AppSpecEntity,
  type AppSpecEntityField
} from "./entity-scaffold";

/**
 * 把 Spec 实体翻译成展示语义：字段怎么显示、怎么输入、谁是标题。
 * 三栈的列表、详情、表单都从这里取，不各写一份。
 */

export type FieldKind =
  | "text"
  | "longText"
  | "integer"
  | "decimal"
  | "money"
  | "rating"
  | "boolean"
  | "date"
  | "dateTime"
  | "image"
  | "gallery"
  | "json"
  | "relation"
  | "choice";

export type PresentedField = {
  name: string;
  label: string;
  kind: FieldKind;
  required: boolean;
  target?: string;
  options: string[];
  inForm: boolean;
};

export type PresentedChild = { table: string; foreignKey: string; label: string };

export type PresentedEntity = {
  name: string;
  table: string;
  label: string;
  fields: PresentedField[];
  derived?: AppSpecDerivedField[];
  titleField: string;
  subtitleField?: string;
  imageField?: string;
  priceField?: string;
  statusField?: string;
  dateField?: string;
  /** 起止时间（课表的上课时间）：列表和看板卡片显示「08:00–09:40」 */
  timeStartField?: string;
  timeEndField?: string;
  /** 视频地址字段：详情页显示播放器 */
  videoField?: string;
  /** 目录型数据：用户只读，由运营管理员在内置后台或控制台维护 */
  readOnly: boolean;
  /** 目录型实体标记：用于生成内置运营管理后台入口 */
  catalog?: boolean;
  /** 用户产生、所有人可读，比如动态、交友资料 */
  public?: boolean;
  /** 互相喜欢才匹配的记录：只能由「喜欢」动作产生，不能手动新建，见 mutual.ts */
  mutual?: boolean;
  /** 流水：系统写入、用户只读的个人数据，见 transfer.ts */
  ledger?: boolean;
  ownerField: string;
  children: PresentedChild[];
  icon: string;
};

const FIELD_LABELS: Record<string, string> = {
  title: "标题", name: "名称", label: "名称", description: "描述", content: "内容",
  summary: "摘要", note: "备注", notes: "备注", bio: "简介", body: "正文", remark: "备注",
  price: "价格", original_price: "原价", amount: "金额", total: "合计", total_price: "总价",
  balance: "余额", salary: "薪资", salary_min: "最低薪资", salary_max: "最高薪资", fee: "费用",
  cost: "费用", budget: "预算", discount: "优惠", min_order: "起送价", delivery_fee: "配送费",
  price_from: "起价", price_per_night: "每晚价格", consultation_fee: "问诊费",
  status: "状态", stage: "阶段", state: "状态", type: "类型", category: "分类", tag: "标签",
  tags: "标签", priority: "优先级", level: "等级", rating: "评分", score: "分数", stars: "星级",
  sales: "销量", stock: "库存", qty: "数量", quantity: "数量", count: "数量", capacity: "容量",
  likes: "点赞", likes_count: "点赞数", comments: "评论", comments_count: "评论数",
  views: "浏览量", duration: "时长", duration_min: "时长（分钟）", calories: "卡路里",
  weight: "体重", height: "身高", body_fat: "体脂率", chest: "胸围", waist: "腰围",
  address: "地址", city: "城市", country: "国家", location: "位置", phone: "电话", email: "邮箱",
  company: "公司", company_name: "公司", position: "职位", department: "科室", hospital: "医院",
  image: "图片", image_url: "图片", images: "图片", cover: "封面", cover_url: "封面",
  avatar: "头像", avatar_url: "头像", logo: "标志", logo_url: "标志", icon: "图标", photo: "照片",
  url: "链接", link: "链接", video_url: "视频链接", thumbnail: "缩略图",
  date: "日期", time: "时间", start_time: "开始时间", end_time: "结束时间", start_date: "开始日期",
  end_date: "结束日期", deadline: "截止时间", due_date: "截止日期", expire_at: "到期时间",
  check_in: "入住日期", check_out: "离店日期", created_at: "创建时间", updated_at: "更新时间",
  visit_date: "到访日期", close_date: "预计成交", next_remind: "下次提醒", match_date: "比赛时间",
  guests: "人数", room_type: "房型", age: "年龄", gender: "性别", is_default: "默认",
  is_current: "当前", selected: "已选", read: "已读", tracking_number: "物流单号", code: "编码",
  sort_order: "排序", probability: "赢单概率", temp_high: "最高温度", temp_low: "最低温度",
  humidity: "湿度", wind_speed: "风速", condition: "天气", aqi: "空气质量", latitude: "纬度",
  longitude: "经度", diagnosis: "诊断", prescription: "处方", period: "周期", brand: "品牌",
  last4: "尾号", expiry: "有效期", attachment: "附件", teacher: "教师", classroom: "教室",
  credit: "学分", day_of_week: "星期", start_at: "开始时间", end_at: "结束时间", league: "联赛",
  display_name: "昵称", caption: "描述", industry: "行业", source: "来源", urgency: "紧急程度",
  importance: "重要程度", body_part: "部位", instructions: "说明", cuisine: "菜系",
  delivery_time: "配送时长", eta_min: "预计分钟", rider_name: "骑手", experience: "经验",
  education: "学历", size: "规模", resume_url: "简历链接", limit_amount: "额度", spent: "已用",
  month: "月份", currency: "币种", venue: "场馆", points: "积分", played: "场次", won: "胜",
  drawn: "平", lost: "负", goals_for: "进球", goals_against: "失球", filter: "滤镜", saves: "收藏",
  shares: "转发", verified: "已认证", genre: "类型", player_count: "玩家数", is_online: "联网",
  result: "结果", score_diff: "分差", played_at: "时间", read_minutes: "阅读时长",
  matched_at: "匹配时间", watched_at: "观看时间", color: "颜色", home_score: "主队比分",
  away_score: "客队比分", home_team_id: "主队", away_team_id: "客队", player_name: "玩家",
  matched_user_id: "对方", post_count: "动态数", skills: "技能", amenities: "设施",
  repeat: "重复", remaining: "剩余额度", to_account_id: "转入账户", room_id: "聊天",
  author_name: "昵称", original_post_id: "转发自", followee_id: "关注的人",
  resume_id: "简历", target: "目标", progress: "进度", peer_id: "对方"
};

const ENTITY_LABELS: Record<string, string> = {
  product: "商品", category: "分类", cart_item: "购物车商品", order: "订单", review: "评价",
  post: "动态", comment: "评论", topic: "话题", client: "客户", contact: "联系人",
  opportunity: "商机", activity: "跟进记录", article: "文章", course: "课程", exercise: "动作",
  workout: "训练记录", body_measure: "身体数据", restaurant: "餐厅", menu_item: "菜品",
  coupon: "优惠券", hotel: "酒店", booking: "预订", company: "公司", job: "职位",
  application: "投递记录", repair: "报修", payment: "缴费单", notice: "公告", visitor: "访客",
  facility: "设施", homework: "作业", exam: "考试", grade: "成绩", video: "视频",
  account: "账户", transaction: "交易", budget: "预算", department: "科室", doctor: "医生",
  appointment: "预约", medical_record: "病历", city: "城市", forecast: "预报", team: "球队",
  match: "比赛", standing: "积分榜", news: "新闻", photo: "照片", challenge: "话题挑战",
  user_profile: "用户", game: "游戏", game_score: "成绩", match_record: "对战记录",
  payment_method: "支付方式", post_like: "喜欢", bookmark: "收藏", favorite: "收藏",
  watch_record: "观看历史", facility_booking: "设施预约", attendance: "签到记录",
  followed_team: "关注", photo_save: "收藏", achievement: "成就", reminder: "提醒", follow: "关注",
  photo_like: "点赞", photo_comment: "评论", resume: "简历", direct_chat: "私信"
};

const ICON_RULES: Array<[RegExp, string]> = [
  [/reminder|alarm/, "Icons.notifications_outlined"],
  [/product|goods|item|cart/, "Icons.shopping_bag_outlined"],
  [/order|booking/, "Icons.receipt_long_outlined"],
  [/category|topic|tag/, "Icons.category_outlined"],
  [/post|article|news|notice/, "Icons.article_outlined"],
  [/comment|message|activity/, "Icons.forum_outlined"],
  [/client|contact|user|profile|doctor|visitor/, "Icons.person_outline"],
  [/company|department|facility/, "Icons.apartment_outlined"],
  [/job|application/, "Icons.work_outline"],
  [/course|homework|exam|grade/, "Icons.school_outlined"],
  [/workout|exercise|body/, "Icons.fitness_center_outlined"],
  [/restaurant|menu|food/, "Icons.restaurant_outlined"],
  [/hotel/, "Icons.hotel_outlined"],
  [/repair/, "Icons.build_outlined"],
  [/video/, "Icons.play_circle_outline"],
  [/photo|challenge/, "Icons.photo_camera_outlined"],
  [/account|transaction|budget|payment|coupon/, "Icons.account_balance_wallet_outlined"],
  [/appointment|record/, "Icons.event_note_outlined"],
  [/city|forecast/, "Icons.location_city_outlined"],
  [/match|team|standing|game|score/, "Icons.emoji_events_outlined"]
];

const MONEY_FIELD = /(^|_)(price|amount|total|balance|fee|cost|salary|budget|discount|spent)(_|$)|^min_order$/;
const RATING_FIELD = /^(rating|stars)$/;
const LONG_TEXT_FIELD = /^(description|content|summary|note|notes|bio|body|remark|diagnosis|prescription)$/;
const CHOICE_FIELD = /^(status|stage|state)$/;
const GALLERY_FIELD = /^(images|photos|gallery)$/;
const SYSTEM_FIELD = /^(owner_id|user_id|created_at|updated_at)$/;
/** 发布时系统自动填的署名，不让用户每次自己写 */
const AUTO_FIELD = /^author_name$/;
const SUBTITLE_FIELD = /^(description|summary|content|bio|company|company_name|category|address|city|type|position|note|classroom|location|venue)$/;
// 用户自己记下的东西（训练、体测、病历、作业成绩、报修、访客、对战记录）开局为空，不放假数据
const USER_DATA_ENTITY = /cart|order|booking|appointment|application|favorite|bookmark|like|message|comment|review|follow|save|record|attendance|chat|reminder|resume|workout|measure|homework|exam|grade|repair|visitor/;
const FINANCIAL_USER_DATA_ENTITIES = new Set(["account", "transaction", "budget"]);

/** 用户自己的收藏、购物车，不算记录的子内容 */
const PERSONAL_ENTITY = /cart|bookmark|favorite|like|save|follow|watch_record|attendance/;

const DEFAULT_OPTIONS: Record<string, string[]> = {
  status: ["pending", "in_progress", "completed", "cancelled"],
  stage: ["lead", "qualified", "proposal", "won", "lost"],
  state: ["open", "closed"]
};

function humanize(name: string): string {
  return name.replace(/_id$/, "").replace(/_/g, " ");
}

function fieldLabel(field: AppSpecEntityField): string {
  if (field.label) return field.label;
  const direct = FIELD_LABELS[field.name];
  if (direct) return direct;
  const target = field.name.replace(/_id$/, "");
  return ENTITY_LABELS[target] ?? humanize(field.name);
}

function relationTarget(
  entity: AppSpecEntity,
  field: AppSpecEntityField,
  all: AppSpecEntity[]
): AppSpecEntity | undefined {
  if (!field.name.endsWith("_id")) return undefined;
  const stem = field.name.slice(0, -3).toLowerCase();
  // home_team_id 这种带前缀的外键也指向 team
  return all.find((e) => {
    const name = e.name.toLowerCase();
    return stem === name || stem.endsWith(`_${name}`);
  });
}

function fieldKind(field: AppSpecEntityField): FieldKind {
  const type = field.type.toLowerCase();
  if (type === "image") return "image";
  if (type === "bool" || type === "boolean") return "boolean";
  if (type === "date") return "date";
  if (type === "datetime") return "dateTime";
  if (type === "json") return GALLERY_FIELD.test(field.name) ? "gallery" : "json";
  if (type === "int" || type === "float") {
    if (MONEY_FIELD.test(field.name)) return "money";
    if (RATING_FIELD.test(field.name)) return "rating";
    return type === "int" ? "integer" : "decimal";
  }
  if (field.options?.length || CHOICE_FIELD.test(field.name)) return "choice";
  return LONG_TEXT_FIELD.test(field.name) ? "longText" : "text";
}

function presentField(
  entity: AppSpecEntity,
  field: AppSpecEntityField,
  all: AppSpecEntity[]
): PresentedField {
  const system = field.primary === true || SYSTEM_FIELD.test(field.name);
  const target = system ? undefined : relationTarget(entity, field, all);
  if (target) {
    return {
      name: field.name,
      label: fieldLabel(field),
      kind: "relation",
      required: field.required === true,
      target: entityTableName(target),
      options: [],
      inForm: true
    };
  }
  const kind = fieldKind(field);
  // 指向未声明实体的外键用户没法填，JSON 也没有合适的输入方式
  const unfillable = field.name.endsWith("_id") || kind === "json" || kind === "gallery";
  return {
    name: field.name,
    label: fieldLabel(field),
    kind,
    required: field.required === true,
    options: kind === "choice" ? field.options ?? DEFAULT_OPTIONS[field.name] ?? [] : [],
    inForm: !system && !unfillable && !AUTO_FIELD.test(field.name)
  };
}

function entityLabel(entity: AppSpecEntity, spec: AppSpec): string {
  if (entity.label) return entity.label;
  const known = ENTITY_LABELS[entity.name.toLowerCase()];
  if (known) return known;
  const listScreen = spec.screens.find(
    (s) => s.type === "list" && s.entity?.toLowerCase() === entity.name.toLowerCase()
  );
  return listScreen?.title ?? humanize(entity.name);
}

function entityIcon(name: string): string {
  const lower = name.toLowerCase();
  return ICON_RULES.find(([re]) => re.test(lower))?.[1] ?? "Icons.article_outlined";
}

/** 实体关系里声明了外键但字段列表没写的，补上。DDL 会建这一列 */
function withRelationFields(entity: AppSpecEntity): AppSpecEntity {
  const names = new Set(entity.fields.map((f) => f.name));
  const extra = (entity.relations ?? [])
    .filter((r) => typeof r.target === "string" && !names.has(`${r.target}_id`))
    .map((r) => ({ name: `${r.target}_id`, type: "uuid" }));
  return extra.length > 0 ? { ...entity, fields: [...entity.fields, ...extra] } : entity;
}

export function presentEntities(spec: AppSpec): PresentedEntity[] {
  const entities = parseEntities(spec).map(withRelationFields);
  return entities.map((raw) => {
    const hasCreatedAt = raw.fields.some((f) => f.name === "created_at");
    const entity = hasCreatedAt
      ? raw
      : { ...raw, fields: [...raw.fields, { name: "created_at", type: "datetime" }] };
    const calculated = new Set((entity.derived ?? []).filter((item) => item.initial !== item.field).map((item) => item.field));
    const fields = entity.fields.map((f) => {
      const presented = presentField(entity, f, entities);
      return calculated.has(f.name) ? { ...presented, inForm: false } : presented;
    });
    const title = listTitleField(entity);
    const shown = fields.filter((f) => f.inForm);
    const firstOf = (kinds: FieldKind[]) => shown.find((f) => kinds.includes(f.kind))?.name;
    const imageField = fields.find((f) => f.kind === "image" || f.kind === "gallery")?.name;
    const ownerField = entity.fields.some((f) => f.name === "owner_id")
      ? "owner_id"
      : entity.fields.some((f) => f.name === "user_id")
        ? "user_id"
        : "owner_id";
    const subtitleField = shown.find((f) => f.name !== title && SUBTITLE_FIELD.test(f.name))?.name;
    const timeStart = shown.find((f) => f.kind === "text" && /(^|_)start_time$/.test(f.name))?.name;
    const timeEnd = timeStart
      ? shown.find((f) => f.kind === "text" && f.name === timeStart.replace(/start_time$/, "end_time"))?.name
      : undefined;
    const children = entities
      .filter((other) => other.name !== entity.name && !PERSONAL_ENTITY.test(other.name.toLowerCase()))
      .flatMap((other) => {
        const key = `${entity.name}_id`;
        if (!other.fields.some((f) => f.name === key)) return [];
        return [{
          table: entityTableName(other),
          foreignKey: key,
          label: entityLabel(other, spec)
        }];
      });
    return {
      name: entity.name,
      table: entityTableName(entity),
      label: entityLabel(entity, spec),
      fields,
      ...(entity.derived === undefined ? {} : { derived: entity.derived }),
      titleField: title,
      subtitleField,
      imageField,
      priceField: firstOf(["money"]),
      statusField: shown.find((f) => f.kind === "choice")?.name,
      // 创建时间对用户没有信息量，只在没有别的副标题时才显示
      dateField: firstOf(["date", "dateTime"]) ?? (subtitleField || timeStart ? undefined : "created_at"),
      ...(timeStart ? { timeStartField: timeStart } : {}),
      ...(timeEnd ? { timeEndField: timeEnd } : {}),
      videoField: /video/.test(entity.name.toLowerCase())
        ? fields.find((f) => /^(url|video_url)$/.test(f.name))?.name
        : undefined,
      readOnly: entity.catalog === true || entity.ledger === true,
      ...(entity.catalog === true ? { catalog: true } : {}),
      ...(entity.public === true ? { public: true } : {}),
      ...(entity.mutual ? { mutual: true } : {}),
      ...(entity.ledger === true ? { ledger: true } : {}),
      ownerField,
      children,
      icon: entity.mutual ? "Icons.favorite_border" : entityIcon(entity.name)
    };
  });
}

/** 用户自己产生的数据开局为空，目录型数据才放演示内容 */
export function isUserDataEntity(entity: PresentedEntity): boolean {
  const name = entity.name.toLowerCase();
  // 流水在界面上只读，但它是用户自己的数据，开局为空
  if (entity.ledger === true) return true;
  return !entity.readOnly
    && (entity.mutual === true || USER_DATA_ENTITY.test(name) || FINANCIAL_USER_DATA_ENTITIES.has(name));
}

const NEEDS_ENTITY = new Set(["list", "detail", "form", "card_grid", "calendar", "chart", "kanban", "swipe"]);

function synthesizedEntity(name: string): AppSpecEntity {
  return {
    name,
    fields: [
      { name: "id", type: "uuid", primary: true },
      { name: "title", type: "string" },
      { name: "note", type: "string" },
      { name: "created_at", type: "datetime" }
    ]
  };
}

function primaryEntity(entities: AppSpecEntity[]): AppSpecEntity | undefined {
  const score = (entity: AppSpecEntity) =>
    (entity.fields.some((f) => f.type === "image" || GALLERY_FIELD.test(f.name)) ? 2 : 0) +
    (entity.fields.some((f) => MONEY_FIELD.test(f.name)) ? 1 : 0) -
    (USER_DATA_ENTITY.test(entity.name.toLowerCase()) ? 3 : 0);
  return [...entities].sort((a, b) => score(b) - score(a))[0];
}

/**
 * 生成前把 Spec 补全：每个数据屏幕都绑定到真实实体，缺的实体补上。
 * 这样页面查的表和 DDL 建的表永远是同一张。
 */
export function normalizeSpecForCodegen(spec: AppSpec): AppSpec {
  const entities = parseEntities(spec);
  const byName = new Map(entities.map((e) => [e.name.toLowerCase(), e]));
  const added: AppSpecEntity[] = [];
  const ensure = (name: string) => {
    const key = name.toLowerCase();
    if (!byName.has(key)) {
      const entity = synthesizedEntity(name);
      byName.set(key, entity);
      added.push(entity);
    }
  };

  const screens = spec.screens.map((original): AppSpecScreen => {
    // 搜索页的本质是可检索的列表，不是新建表单
    const isSearch = original.type === "form" && /search|搜索/.test(`${original.id}${original.title}`);
    const screen = isSearch ? { ...original, type: "list" } : original;
    if (!NEEDS_ENTITY.has(screen.type)) return screen;
    const declared = screen.entity?.trim();
    if (declared) {
      ensure(declared);
      return screen;
    }
    const primary = primaryEntity([...byName.values()]);
    if ((screen.type !== "list" || isSearch) && primary) return { ...screen, entity: primary.name };
    const name = screen.id.replace(/_list$/, "");
    ensure(name);
    return { ...screen, entity: name };
  });

  // 支付屏幕要有地方记订单
  const needsOrder = spec.screens.some((s) => s.type === "payment");
  const hasOrder = [...byName.keys()].some((name) => /order|payment|transaction/.test(name));
  if (needsOrder && !hasOrder) {
    added.push({
      name: "order",
      fields: [
        { name: "id", type: "uuid", primary: true },
        { name: "title", type: "string" },
        { name: "amount", type: "float" },
        { name: "status", type: "string", options: ["unpaid", "paid", "cancelled"] },
        { name: "created_at", type: "datetime" }
      ]
    });
  }

  // 同名实体只留第一份：重复的 create policy 会让迁移失败
  const seen = new Set<string>();
  const unique = [...(spec.entities ?? []), ...added].filter((raw) => {
    const name = String((raw as { name?: unknown })?.name ?? "").toLowerCase();
    if (seen.has(name)) return false;
    seen.add(name);
    return true;
  });

  // 排序字段不存在时云端查询会直接报错，退回默认排序
  const hasField = (screen: AppSpecScreen, field: string) =>
    byName.get(screen.entity?.toLowerCase() ?? "")?.fields.some((f) => f.name === field) ?? false;
  const sorted = screens.map((screen) => {
    if (!screen.sort || hasField(screen, screen.sort.field)) return screen;
    const { sort: _dropped, ...rest } = screen;
    return rest;
  });
  // 范围过滤引用的实体或字段不存在时整条去掉，否则列表永远是空的
  const fieldOf = (entity: string, field: string) =>
    byName.get(entity.toLowerCase())?.fields.some((item) => item.name === field) ?? false;
  const checked = sorted.map((screen) => {
    const within = screen.within;
    const valid = within !== undefined && typeof within === "object"
      && typeof within.field === "string" && typeof within.entity === "string" && typeof within.value === "string"
      && hasField(screen, within.field) && fieldOf(within.entity, within.value);
    const next = { ...screen };
    if (within !== undefined && !valid) delete next.within;
    // 排除范围同理：引用的实体或字段不存在的那条去掉
    if (screen.without !== undefined) {
      const kept = Array.isArray(screen.without)
        ? screen.without.filter((item) => item !== null && typeof item === "object"
          && typeof item.field === "string" && typeof item.entity === "string" && typeof item.value === "string"
          && hasField(screen, item.field) && fieldOf(item.entity, item.value))
        : [];
      if (kept.length > 0) next.without = kept;
      else delete next.without;
    }
    // 滑动方向只认左右
    if (screen.actions?.some((action) => action.swipe !== undefined && action.swipe !== "right" && action.swipe !== "left")) {
      next.actions = screen.actions.map((action) => {
        if (action.swipe === undefined || action.swipe === "right" || action.swipe === "left") return action;
        const { swipe: _dropped, ...rest } = action;
        return rest;
      });
    }
    if (screen.mine !== undefined && screen.mine !== true) delete next.mine;
    // 筛选只认本实体上带选项的字段，其余丢掉
    if (screen.filters !== undefined) {
      const fields = byName.get(screen.entity?.toLowerCase() ?? "")?.fields ?? [];
      const kept = Array.isArray(screen.filters)
        ? screen.filters.filter((name) => fields.some((field) => field.name === name && (field.options?.length ?? 0) > 0))
        : [];
      if (kept.length > 0) next.filters = kept;
      else delete next.filters;
    }
    return next;
  });

  const paid = needsOrder ? unique.map(withPaymentFields) : unique;
  const normalized: AppSpec = {
    ...spec,
    screens: checked,
    entities: needsOrder ? withCouponFields(paid) : paid
  };
  return normalizeStatistics(normalized, parseEntities(normalized));
}

/**
 * 购物车结算又有优惠券时，订单要能记用了哪张券、抵了多少。
 * 订单的认法和三栈生成器找购物车订单一致：名字带 order、有金额字段的第一个实体。
 */
function withCouponFields(entities: unknown[]): unknown[] {
  const list = entities as AppSpecEntity[];
  const hasCart = list.some((entity) => /cart|basket/.test(String(entity?.name).toLowerCase()));
  const coupon = list.find((entity) => isCouponEntityName(String(entity?.name)) && couponDiscountField(entity));
  const order = list.find((entity) =>
    /order/.test(String(entity?.name).toLowerCase()) && !isCouponEntityName(String(entity?.name))
    && (entity.fields ?? []).some((field) => MONEY_FIELD.test(field.name)));
  if (!hasCart || !coupon || !order) return entities;
  const { couponField, discountField } = orderCouponFields(coupon);
  const names = new Set(order.fields.map((field) => field.name));
  const extra = [
    ...(names.has(couponField) ? [] : [{ name: couponField, type: "uuid" }]),
    ...(names.has(discountField) ? [] : [{ name: discountField, type: "float" }])
  ];
  if (extra.length === 0) return entities;
  return entities.map((raw) => raw === order ? { ...order, fields: [...order.fields, ...extra] } : raw);
}

/** 订单类实体没有金额字段时补上，否则支付页没地方写 */
function withPaymentFields(raw: unknown): unknown {
  const entity = raw as AppSpecEntity;
  if (!/order|payment|transaction/.test(String(entity?.name).toLowerCase())) return raw;
  const fields = entity.fields ?? [];
  if (fields.some((f) => MONEY_FIELD.test(f.name))) return raw;
  const extra = [{ name: "amount", type: "float" }];
  if (!fields.some((f) => f.name === "status")) {
    extra.push({ name: "status", type: "string" });
  }
  return { ...entity, fields: [...fields, ...extra] };
}

export { primaryKeyField };

export type SeedValue = string | number | boolean | string[] | { daysFromNow: number };

const SAMPLE_MONEY = [29.9, 59, 128, 199, 268, 399];
const SAMPLE_DISCOUNT = [5, 8, 10, 15, 20, 30];
const SAMPLE_MIN_ORDER = [20, 30, 40, 60, 80, 120];
const SAMPLE_START = ["08:00", "10:00", "14:00", "16:00", "19:00", "08:00"];
const SAMPLE_END = ["09:40", "11:40", "15:40", "17:40", "20:40", "09:40"];
/** 北京、上海、广州、深圳、成都、杭州 */
const SAMPLE_CITIES = [[39.9, 116.4], [31.2, 121.5], [23.1, 113.3], [22.5, 114.1], [30.6, 104.1], [30.3, 120.2]];
const SAMPLE_CITY_NAMES = ["北京", "上海", "广州", "深圳", "成都", "杭州"];
/** 年龄用成年人的：交友资料尤其不能出现未成年 */
const SAMPLE_AGES = [24, 28, 31, 26, 33, 29];
/** 个人资料（有昵称或自我介绍）的演示内容，性别和选项顺序女、男交替对得上 */
const SAMPLE_NICKNAMES = ["小雨", "阿杰", "林夕", "木子", "晴天", "Leo"];
const SAMPLE_BIOS = [
  "喜欢徒步和咖啡，周末常去看展",
  "程序员，养了一只橘猫，想找人一起打羽毛球",
  "做设计的，最近在学做饭",
  "热爱旅行，去过二十多个城市",
  "健身三年，也爱看书和老电影",
  "音乐节常客，想认识有趣的人",
];
const SAMPLE_DISTRICTS = ["北京·朝阳", "上海·静安", "广州·天河", "深圳·南山", "成都·锦江", "杭州·西湖"];

function isPersonProfile(entity: PresentedEntity): boolean {
  return entity.fields.some((field) => field.name === "bio" || field.name === "display_name" || field.name === "nickname");
}
const SAMPLE_VIDEO = "https://flutter.github.io/assets-for-api-docs/assets/videos/bee.mp4";

function seedValue(field: PresentedField, entity: PresentedEntity, index: number): SeedValue | null {
  if (field.name === "id") return `seed-${entity.table}-${index}`;
  // 公开内容的演示行算演示用户发的，本机模式下点喜欢、关注作者才有对象
  if (/^(owner_id|user_id)$/.test(field.name)) return entity.public ? `seed-user-${index + 1}` : null;
  // 目录里的文章由 3 位演示作者写，关注一位能看到他的多篇
  if (field.name === "author_id") return `seed-user-${(index % 3) + 1}`;
  if (field.name === "author_name") return entity.public ? `${field.label} ${index + 1}` : `${field.label} ${(index % 3) + 1}`;
  const order = index + 1;
  const image = `https://picsum.photos/seed/${entity.table}${index}/600/400`;
  // 城市的名字和坐标对上，天气查到的就是这座城市
  if (field.name === entity.titleField && /city/.test(entity.name.toLowerCase())
    && entity.fields.some((item) => item.name === "latitude")) {
    return SAMPLE_CITY_NAMES[index % SAMPLE_CITY_NAMES.length];
  }
  if (field.name === "latitude") return SAMPLE_CITIES[index % SAMPLE_CITIES.length][0];
  if (field.name === "longitude") return SAMPLE_CITIES[index % SAMPLE_CITIES.length][1];
  if (field.name === entity.videoField) return SAMPLE_VIDEO;
  if (field.kind === "money" && field.name === "discount") return SAMPLE_DISCOUNT[index % SAMPLE_DISCOUNT.length];
  // 课程时间用真实的上下课时间，周视图按它排
  if (field.kind === "text" && /(^|_)start_time$/.test(field.name)) return SAMPLE_START[index % SAMPLE_START.length];
  if (field.kind === "text" && /(^|_)end_time$/.test(field.name)) return SAMPLE_END[index % SAMPLE_END.length];
  if (field.kind === "money" && field.name === "min_order") return SAMPLE_MIN_ORDER[index % SAMPLE_MIN_ORDER.length];
  if (field.kind === "integer" && field.name === "age") return SAMPLE_AGES[index % SAMPLE_AGES.length];
  if (isPersonProfile(entity)) {
    if (/^(display_name|nickname)$/.test(field.name)) return SAMPLE_NICKNAMES[index % SAMPLE_NICKNAMES.length];
    if (field.name === "bio") return SAMPLE_BIOS[index % SAMPLE_BIOS.length];
    if (field.name === "location") return SAMPLE_DISTRICTS[index % SAMPLE_DISTRICTS.length];
  }
  if (field.name === entity.titleField && isCouponEntityName(entity.name)) {
    const position = index % SAMPLE_DISCOUNT.length;
    return `满${SAMPLE_MIN_ORDER[position]}减${SAMPLE_DISCOUNT[position]}`;
  }
  switch (field.kind) {
    case "money": return SAMPLE_MONEY[index % SAMPLE_MONEY.length];
    case "rating": return Number((4.2 + index * 0.1).toFixed(1));
    case "integer": return order * 12;
    case "decimal": return order * 1.5;
    case "boolean": return index % 2 === 0;
    case "date":
    case "dateTime": return { daysFromNow: index - 2 };
    case "image": return image;
    case "gallery": return [image];
    case "choice": return field.options.length > 0 ? field.options[index % field.options.length] : null;
    // 指向自己这张表的关联（比如「转发自」）不填，否则每条演示内容都成了转发自己
    case "relation": return field.target && field.target !== entity.table ? `seed-${field.target}-${index % 6}` : null;
    case "longText": return `${entity.label}${order}的说明内容`;
    case "json": return null;
    default:
      if (field.name === entity.titleField) return `${entity.label} ${order}`;
      return field.name.endsWith("_id") ? null : `${field.label} ${order}`;
  }
}

/**
 * 滑动卡片上的一排小标签：标题、介绍、图片之外的短字段，比如年龄、所在地、已认证、性别。
 * 最多 4 个，按字段顺序
 */
export function swipeFacts(entity: PresentedEntity): string[] {
  const skip = new Set([entity.titleField, entity.subtitleField, entity.imageField, entity.ownerField, "id"]);
  return entity.fields
    .filter((field) => field.inForm && !skip.has(field.name) && !field.name.endsWith("_id"))
    .filter((field) => ["choice", "integer", "decimal", "text", "boolean"].includes(field.kind))
    .map((field) => field.name)
    .slice(0, 4);
}

/** 没连后端时的演示内容，三栈共用。用户自己产生的数据不放演示内容 */
export function seedRowsFor(entity: PresentedEntity): Array<Record<string, SeedValue>> {
  const rows: Array<Record<string, SeedValue>> = [];
  for (let index = 0; index < 6; index++) {
    const row: Record<string, SeedValue> = {};
    for (const field of entity.fields) {
      const value = seedValue(field, entity, index);
      if (value !== null) row[field.name] = value;
    }
    rows.push(row);
  }
  return rows;
}

/** 聊天表由 DDL 单独建，微信和鸿蒙按普通实体展示：聊天列表 → 消息列表 */
export function chatEntities(): PresentedEntity[] {
  const base = {
    dateField: "created_at",
    ownerField: "owner_id",
    icon: "Icons.chat_bubble_outline",
  };
  const id: PresentedField = { name: "id", label: "ID", kind: "text", required: false, options: [], inForm: false };
  const created: PresentedField = { name: "created_at", label: "时间", kind: "dateTime", required: false, options: [], inForm: false };
  return [
    {
      ...base,
      readOnly: false,
      name: "chat_room",
      table: "chat_rooms",
      label: "聊天",
      titleField: "name",
      fields: [
        id,
        { name: "name", label: "名称", kind: "text", required: true, options: [], inForm: true },
        { name: "invite_code", label: "邀请码", kind: "text", required: false, options: [], inForm: false },
        { name: "last_message", label: "最新消息", kind: "text", required: false, options: [], inForm: false },
        created,
      ],
      children: [],
    },
    {
      ...base,
      readOnly: false,
      name: "chat_room_member",
      table: "chat_room_members",
      label: "成员",
      titleField: "user_id",
      ownerField: "user_id",
      fields: [
        id,
        { name: "room_id", label: "聊天", kind: "text", required: false, options: [], inForm: false },
        created,
      ],
      children: [],
    },
    {
      ...base,
      readOnly: false,
      name: "chat_message",
      table: "chat_messages",
      label: "消息",
      titleField: "content",
      ownerField: "user_id",
      fields: [
        id,
        { name: "room_id", label: "聊天", kind: "relation", required: false, target: "chat_rooms", options: [], inForm: true },
        { name: "content", label: "内容", kind: "longText", required: true, options: [], inForm: true },
        created,
      ],
      children: [],
    },
  ];
}
