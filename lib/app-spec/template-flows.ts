import type { AppSpec, AppSpecAction, AppSpecChart, AppSpecDerivedField, AppSpecMetric, AppSpecScreen, AppSpecScreenSort, AppSpecWithin } from "./types";
import type { AppSpecMutual } from "./mutual";
import type { AppSpecTransfer } from "./transfer";
import type { AppSpecDirect } from "./direct-chat";

/**
 * 19 套模板的业务流程。模板本身只声明页面和实体，这里把它们串成能走通的流程。
 * 用户只能改自己的行（RLS），所以点赞、收藏这类动作写到用户自己的关联表，不改别人的记录。
 */

type Field = { name: string; type: string; primary?: boolean; required?: boolean; label?: string; options?: string[] };
type Entity = {
  name: string;
  fields: Field[];
  derived?: AppSpecDerivedField[];
  mutual?: AppSpecMutual;
  transfer?: AppSpecTransfer;
  relations?: Array<{ target: string; type: string }>;
};

type TemplateFlow = {
  /** 用户产生、所有人可读的内容，比如动态 */
  public?: string[];
  /** 运营方维护、用户只读的目录，比如商品 */
  catalog?: string[];
  /** 系统写入、用户只能看自己的流水，比如钱包交易 */
  ledger?: string[];
  /** 给已有实体补字段，同名字段会被覆盖 */
  fields?: Record<string, Field[]>;
  entities?: Entity[];
  screens?: AppSpecScreen[];
  dropScreens?: string[];
  dropEntities?: string[];
  /** 屏幕改绑实体 */
  bind?: Record<string, string>;
  /** 新建成功后跳转的屏幕 */
  then?: Record<string, string>;
  sort?: Record<string, AppSpecScreenSort>;
  actions?: Record<string, AppSpecAction[]>;
  metrics?: Record<string, AppSpecMetric[]>;
  derived?: Record<string, AppSpecDerivedField[]>;
  chart?: Record<string, AppSpecChart>;
  /** 互相喜欢才算匹配的实体，见 mutual.ts */
  mutual?: Record<string, AppSpecMutual>;
  /** 实体显示名。同名实体在不同模板里意思不同，比如 match 在交友里是「匹配」、在体育里是「比赛」 */
  labels?: Record<string, string>;
  /** 转账单规则，见 transfer.ts */
  transfer?: Record<string, AppSpecTransfer>;
  /** 私信规则，见 direct-chat.ts */
  direct?: Record<string, AppSpecDirect>;
  /** 列表筛选：屏幕 → 选项字段 */
  filters?: Record<string, string[]>;
  /** 屏幕换展示方式，让页面做到描述里承诺的样子，比如「课表」改成按星期分列 */
  types?: Record<string, string>;
  /** 屏幕 id → 不显示的对象（见 AppSpecScreen.without） */
  without?: Record<string, AppSpecWithin[]>;
};

const id: Field = { name: "id", type: "uuid", primary: true };
const text = (name: string): Field => ({ name, type: "string" });
const uuid = (name: string): Field => ({ name, type: "uuid" });
const number = (name: string): Field => ({ name, type: "float" });
const integer = (name: string): Field => ({ name, type: "int" });
const time = (name: string): Field => ({ name, type: "datetime" });
const choice = (name: string, options: string[]): Field => ({ name, type: "string", options });
const belongsTo = (target: string) => [{ target, type: "belongs_to" }];

const ORDER_STATUS = ["unpaid", "paid", "shipped", "completed", "cancelled"];

const cancelOrder: AppSpecAction = {
  label: "取消",
  kind: "update",
  icon: "cancel_outlined",
  values: { status: "cancelled" },
  confirm: "确定取消吗？",
  message: "已取消",
  when: { status: "unpaid" },
};

const addToCart = (key: string): AppSpecAction => ({
  label: "加入购物车",
  kind: "create",
  icon: "add_shopping_cart",
  entity: "cart_item",
  values: { [key]: "$id", name: "$name", price: "$price", qty: 1 },
  mergeOn: key,
  increment: "qty",
  message: "已加入购物车",
});

const addOne: AppSpecAction = {
  label: "加一件",
  kind: "update",
  icon: "add",
  increment: "qty",
};

/** 收藏类动作：写到用户自己的关联表，重复收藏不新增 */
const saveTo = (entity: string, key: string, label: string, values: Record<string, unknown>): AppSpecAction => ({
  label,
  kind: "create",
  icon: "bookmark_border",
  entity,
  values: { [key]: "$id", ...values },
  mergeOn: key,
  message: `已${label}`,
});

const openForm = (label: string, icon: string, screen: string, key: string): AppSpecAction => ({
  label,
  kind: "navigate",
  icon,
  to: `${screen}?${key}=$id`,
});

/** 关注作者：记作者的用户 id 和显示名，重复关注不新增 */
const followAuthor = (idField: string, nameField: string): AppSpecAction => ({
  label: "关注作者", kind: "create", icon: "person_add_alt", entity: "follow",
  values: { followee_id: `$${idField}`, name: `$${nameField}` }, mergeOn: "followee_id", message: "已关注",
});

const unfollow: AppSpecAction = {
  label: "取消关注", kind: "delete", icon: "person_remove_outlined", confirm: "确定取消关注吗？", message: "已取消关注",
};

const followEntity: Entity = { name: "follow", fields: [id, uuid("followee_id"), { ...text("name"), label: "昵称" }] };

/** 「关注」页：只看关注的人的内容 */
const followingFeed = (id: string, entity: string, authorField: string): AppSpecScreen => ({
  id, title: "关注", type: "list", entity, within: { field: authorField, entity: "follow", value: "followee_id" },
});

const FLOWS: Record<string, TemplateFlow> = {
  ecommerce: {
    catalog: ["category", "product"],
    public: ["review"],
    fields: {
      cart_item: [text("name"), number("price")],
      order: [choice("status", ORDER_STATUS)],
    },
    entities: [
      { name: "review", fields: [id, uuid("product_id"), integer("rating"), text("content")], relations: belongsTo("product") },
    ],
    screens: [{ id: "add_review", title: "写评价", type: "form", entity: "review" }],
    bind: { home: "product" },
    actions: {
      product_detail: [
        openForm("写评价", "rate_review_outlined", "add_review", "product_id"),
        addToCart("product_id"),
      ],
      cart: [addOne],
      order_list: [cancelOrder],
    },
  },
  social: {
    // 点赞公开，动态上的点赞数才是所有人的；「我的喜欢」只看自己的
    public: ["post", "comment", "post_like"],
    catalog: ["topic"],
    fields: { post: [{ ...text("author_name"), label: "昵称" }, uuid("original_post_id")] },
    entities: [
      { name: "comment", fields: [id, uuid("post_id"), text("content")], relations: belongsTo("post") },
      { name: "post_like", fields: [id, uuid("post_id"), text("content")], relations: belongsTo("post") },
      followEntity,
    ],
    screens: [
      { id: "liked_posts", title: "我的喜欢", type: "list", entity: "post_like", mine: true },
      // 只看关注的人发的动态
      followingFeed("following_feed", "post", "user_id"),
      { id: "following", title: "我的关注", type: "list", entity: "follow" },
    ],
    then: { create_post: "feed" },
    actions: {
      post_detail: [
        openForm("评论", "chat_bubble_outline", "new:comment", "post_id"),
        { ...saveTo("post_like", "post_id", "喜欢", { content: "$content" }), icon: "favorite_border" },
        // 转发：带着原文打开发布页，可以加上自己的话，新动态记下转发自哪条
        { label: "转发", kind: "navigate", icon: "repeat", to: "create_post?content=$content&topic_id=$topic_id&original_post_id=$id" },
        followAuthor("user_id", "author_name"),
      ],
      following: [unfollow],
    },
    // 点赞、评论、转发数按关联记录实时统计，不再显示从不更新的存储值
    derived: {
      post: [
        { field: "likes", label: "点赞", terms: [{ entity: "post_like", match: { post_id: "id" } }] },
        { field: "comments", label: "评论", terms: [{ entity: "comment", match: { post_id: "id" } }] },
        { field: "shares", label: "转发", terms: [{ entity: "post", match: { original_post_id: "id" } }] },
      ],
    },
  },
  crm: {
    // 一个客户公司下有多位联系人，详情页能直接看到并添加
    entities: [{
      name: "contact",
      fields: [
        id, uuid("client_id"), { ...text("name"), label: "姓名", required: true },
        text("position"), text("phone"), text("email"), text("note"),
      ],
      relations: belongsTo("client"),
    }],
    screens: [
      { id: "pipeline", title: "销售漏斗", type: "kanban", entity: "opportunity" },
      { id: "funnel_report", title: "商机报表", type: "chart", entity: "opportunity" },
      { id: "contact_list", title: "联系人", type: "list", entity: "contact" },
    ],
    then: { add_client: "client_list" },
    actions: {
      client_detail: [
        openForm("添加联系人", "person_add_alt", "new:contact", "client_id"),
        openForm("添加商机", "add_chart", "new:opportunity", "client_id"),
        openForm("写跟进", "edit_note", "new:activity", "client_id"),
      ],
    },
  },
  blog: {
    catalog: ["category", "article"],
    fields: { article: [{ ...text("author_name"), label: "作者" }] },
    entities: [
      { name: "bookmark", fields: [id, uuid("article_id"), text("title")], relations: belongsTo("article") },
      followEntity,
    ],
    screens: [
      followingFeed("following_articles", "article", "author_id"),
      { id: "following", title: "关注的作者", type: "list", entity: "follow" },
    ],
    bind: { bookmarks: "bookmark" },
    actions: {
      article_detail: [saveTo("bookmark", "article_id", "收藏", { title: "$title" }), followAuthor("author_id", "author_name")],
      following: [unfollow],
    },
  },
  fitness: {
    catalog: ["course", "exercise", "achievement"],
    // 成就：运营方设目标次数，进度按自己的训练打卡实时统计
    entities: [{
      name: "achievement",
      // 说明放详情页，卡片上直接看到进度
      fields: [
        id, { ...text("name"), required: true }, { ...text("detail"), label: "说明" }, { name: "icon", type: "image" },
        { ...integer("target"), label: "目标（次）" }, integer("progress"),
      ],
    }],
    screens: [
      { id: "course_detail", title: "课程详情", type: "detail", entity: "course" },
      { id: "achievement_list", title: "成就", type: "card_grid", entity: "achievement" },
    ],
    derived: { achievement: [{ field: "progress", label: "已练（次）", terms: [{ entity: "workout" }] }] },
    actions: {
      course_detail: [{
        label: "完成训练打卡",
        kind: "create",
        icon: "check_circle_outline",
        entity: "workout",
        values: { course_id: "$id", duration_min: "$duration_min", calories: "$calories", date: "$now" },
        message: "打卡成功",
        to: "workout_log",
      }],
    },
  },
  food_delivery: {
    catalog: ["restaurant", "menu_item", "coupon"],
    fields: {
      cart_item: [text("name"), number("price")],
      order: [choice("status", ORDER_STATUS), text("address")],
    },
    screens: [{ id: "checkout", title: "结算", type: "payment" }],
    bind: { home: "restaurant" },
    actions: {
      menu: [addToCart("menu_item_id")],
      cart: [addOne],
      order_list: [cancelOrder],
    },
  },
  hotel_booking: {
    catalog: ["hotel"],
    fields: {
      booking: [choice("status", ["unpaid", "confirmed", "completed", "cancelled"])],
      hotel: [{ ...choice("grade", ["economy", "comfort", "premium", "luxury"]), label: "档次" }],
    },
    filters: { hotel_list: ["grade"] },
    then: { booking: "my_bookings" },
    actions: {
      hotel_detail: [openForm("立即预订", "event_available", "booking", "hotel_id")],
      my_bookings: [cancelOrder],
    },
  },
  recruitment: {
    catalog: ["company", "job"],
    fields: { application: [choice("status", ["submitted", "reviewing", "interview", "rejected", "hired"]), uuid("resume_id")] },
    // 在线简历：填一次，投递时选用
    entities: [{
      name: "resume",
      fields: [
        id, { ...text("name"), label: "姓名", required: true }, text("phone"), text("email"),
        choice("education", ["本科", "硕士", "博士", "大专", "其他"]), { ...text("experience"), label: "工作经历" },
        { ...text("skills"), label: "技能" }, { ...text("summary"), label: "自我介绍" },
      ],
    }],
    screens: [{ id: "my_resume", title: "我的简历", type: "list", entity: "resume" }],
    then: { apply: "my_applications" },
    actions: {
      job_detail: [openForm("投递简历", "send_outlined", "apply", "job_id")],
    },
  },
  property: {
    catalog: ["notice", "facility"],
    fields: {
      repair: [choice("status", ["pending", "in_progress", "completed"]), choice("urgency", ["normal", "urgent"])],
      payment: [choice("status", ["unpaid", "paid"])],
      visitor: [choice("status", ["pending", "completed"])],
    },
    entities: [
      {
        name: "facility_booking",
        fields: [id, uuid("facility_id"), text("title"), time("start_at"), choice("status", ["pending", "completed", "cancelled"])],
        relations: belongsTo("facility"),
      },
    ],
    screens: [
      { id: "facility_detail", title: "设施详情", type: "detail", entity: "facility" },
      { id: "my_facility_bookings", title: "我的预约", type: "list", entity: "facility_booking" },
      // 管家：业主建聊天、把邀请码给管家，之后直接聊
      { id: "butler", title: "管家", type: "chat" },
    ],
    actions: {
      facility_detail: [openForm("预约", "event_available", "new:facility_booking", "facility_id")],
      payment_list: [{
        label: "标记已缴",
        kind: "update",
        icon: "payments_outlined",
        values: { status: "paid" },
        confirm: "确认已线下缴费？",
        when: { status: "unpaid" },
      }],
    },
  },
  schedule: {
    fields: {
      homework: [choice("status", ["pending", "completed"])],
      // 星期用选项，课表按周一到周日分列
      course: [{ ...choice("day_of_week", ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]), label: "星期" }],
    },
    entities: [
      { name: "attendance", fields: [id, uuid("course_id"), text("title"), time("date")], relations: belongsTo("course") },
    ],
    screens: [
      { id: "course_detail", title: "课程详情", type: "detail", entity: "course" },
      { id: "attendance_list", title: "签到记录", type: "list", entity: "attendance" },
      // 作业按截止日期的日历原来占着「课表」，单独成页保留
      { id: "homework_calendar", title: "作业日历", type: "calendar", entity: "homework" },
    ],
    // 「课表」是周视图：周一到周日各一列，每列按上课时间排
    types: { timetable: "kanban" },
    bind: { timetable: "course" },
    sort: { timetable: { field: "start_time", ascending: true } },
    actions: {
      course_detail: [{
        label: "签到",
        kind: "create",
        icon: "how_to_reg",
        entity: "attendance",
        values: { course_id: "$id", title: "$name", date: "$now" },
        message: "签到成功",
      }],
      homework_list: [{
        label: "标记完成",
        kind: "update",
        icon: "check_circle_outline",
        values: { status: "completed" },
        when: { status: "pending" },
      }],
    },
  },
  entertainment: {
    catalog: ["video"],
    entities: [
      { name: "favorite", fields: [id, uuid("video_id"), text("title")], relations: belongsTo("video") },
      { name: "watch_record", fields: [id, uuid("video_id"), text("title"), text("category"), time("watched_at")], relations: belongsTo("video") },
    ],
    // 推荐：首页按评分排（热门），「猜你喜欢」只看自己看过的分类里的视频
    screens: [{ id: "recommend", title: "猜你喜欢", type: "list", entity: "video", within: { field: "category", entity: "watch_record", value: "category" } }],
    sort: { home: { field: "rating" } },
    bind: { favorites: "favorite", history: "watch_record" },
    actions: {
      video_detail: [
        saveTo("favorite", "video_id", "收藏", { title: "$title" }),
        {
          label: "记入观看历史",
          kind: "create",
          icon: "history",
          entity: "watch_record",
          values: { video_id: "$id", title: "$title", category: "$category", watched_at: "$now" },
          message: "已记入历史",
        },
      ],
    },
  },
  finance_tracker: {
    fields: {
      account: [
        { ...choice("type", ["cash", "bank", "credit", "alipay", "wechat"]), label: "账户类型" },
        { ...number("balance"), label: "初始余额（元）" },
        choice("currency", ["CNY"]),
      ],
      // 转账：从 account_id 转到 to_account_id，两边余额一出一进，不算收支
      transaction: [
        choice("type", ["expense", "income", "transfer"]),
        { ...number("amount"), label: "金额（元）" },
        { ...uuid("to_account_id"), label: "转入账户（仅转账）" },
      ],
      budget: [
        { ...text("month"), label: "月份（YYYY-MM）", required: true },
        { ...number("limit_amount"), label: "预算金额（元）" },
        number("remaining"),
      ],
    },
    // 账单到期提醒：信用卡还款、房租、会员续费，按周或按月顺延
    entities: [{
      name: "reminder",
      fields: [
        id,
        { ...text("title"), label: "提醒事项", required: true },
        { ...number("amount"), label: "金额（元）" },
        text("category"),
        { name: "due_date", type: "date", label: "到期日" },
        choice("status", ["pending", "done"]),
        choice("repeat", ["monthly", "weekly", "none"]),
      ],
    }],
    screens: [{ id: "reminder_list", title: "提醒", type: "list", entity: "reminder" }],
    bind: { home: "transaction", report: "transaction" },
    then: { add_transaction: "transaction_list" },
    sort: { reminder_list: { field: "due_date", ascending: true } },
    actions: {
      reminder_list: [
        {
          label: "记一笔", kind: "navigate", icon: "edit_note",
          to: "add_transaction?amount=$amount&category=$category&note=$title&type=expense",
          when: { status: "pending" },
        },
        {
          label: "已处理", kind: "update", icon: "check_circle_outline",
          values: { status: "done" }, message: "已处理", when: { status: "pending", repeat: "none" },
        },
        {
          label: "已处理，下周再提醒", kind: "update", icon: "update",
          values: { due_date: "$nextWeek:due_date" }, message: "已顺延到下周", when: { status: "pending", repeat: "weekly" },
        },
        {
          label: "已处理，下月再提醒", kind: "update", icon: "update",
          values: { due_date: "$nextMonth:due_date" }, message: "已顺延到下月", when: { status: "pending", repeat: "monthly" },
        },
      ],
    },
    metrics: {
      home: [
        { label: "本月支出", terms: [{ entity: "transaction", sum: "amount", where: { type: "expense" }, month: { field: "date" } }], money: true, to: "transaction_list" },
        { label: "本月收入", terms: [{ entity: "transaction", sum: "amount", where: { type: "income" }, month: { field: "date" } }], money: true, to: "transaction_list" },
        {
          label: "净资产", money: true, to: "account_list",
          terms: [
            { entity: "account", sum: "balance" },
            { entity: "transaction", sum: "amount", where: { type: "income" } },
            { entity: "transaction", sum: "amount", sign: -1, where: { type: "expense" } },
          ],
        },
        { label: "3天内到期提醒", terms: [{ entity: "reminder", where: { status: "pending" }, dueWithin: { field: "due_date", days: 3 } }], to: "reminder_list" },
      ],
    },
    derived: {
      account: [{
        field: "balance", label: "当前余额", initial: "balance", money: true,
        terms: [
          { entity: "transaction", sum: "amount", where: { type: "income" }, match: { account_id: "id" } },
          { entity: "transaction", sum: "amount", sign: -1, where: { type: "expense" }, match: { account_id: "id" } },
          { entity: "transaction", sum: "amount", sign: -1, where: { type: "transfer" }, match: { account_id: "id" } },
          { entity: "transaction", sum: "amount", where: { type: "transfer" }, match: { to_account_id: "id" } },
        ],
      }],
      budget: [
        {
          field: "spent", label: "本月已用", money: true,
          terms: [{ entity: "transaction", sum: "amount", where: { type: "expense" }, match: { category: "category" }, month: { field: "date", from: "month" } }],
        },
        {
          field: "remaining", label: "剩余额度", initial: "limit_amount", money: true,
          terms: [{ entity: "transaction", sum: "amount", sign: -1, where: { type: "expense" }, match: { category: "category" }, month: { field: "date", from: "month" } }],
        },
      ],
    },
    chart: { report: { groupBy: "category", sum: "amount", splitBy: "type", money: true } },
  },
  medical_appointment: {
    catalog: ["department", "doctor"],
    fields: { appointment: [choice("status", ["pending", "completed", "cancelled"])] },
    then: { appointment: "my_appointments" },
    actions: {
      doctor_detail: [openForm("预约挂号", "event_available", "appointment", "doctor_id")],
      my_appointments: [{ ...cancelOrder, when: { status: "pending" } }],
    },
  },
  weather: {
    bind: { today: "city" },
    dropScreens: ["aqi", "life_index", "hourly", "forecast"],
    dropEntities: ["forecast"],
  },
  sports: {
    catalog: ["team", "match", "standing", "news"],
    sort: {
      match_list: { field: "date", ascending: true },
      standings: { field: "points" },
    },
    fields: { match: [text("title"), choice("status", ["upcoming", "live", "finished"])] },
    entities: [
      { name: "followed_team", fields: [id, uuid("team_id"), text("name")], relations: belongsTo("team") },
    ],
    screens: [
      { id: "team_detail", title: "球队详情", type: "detail", entity: "team" },
      { id: "followed_teams", title: "我的关注", type: "list", entity: "followed_team" },
    ],
    bind: { live: "match" },
    actions: {
      team_detail: [{ ...saveTo("followed_team", "team_id", "关注", { name: "$name" }), icon: "star_border" }],
    },
  },
  photo_share: {
    // 点赞、收藏、评论公开，照片上的数字才是所有人的；「我的收藏」「我的点赞」只看自己的
    public: ["photo", "photo_like", "photo_save", "photo_comment"],
    catalog: ["challenge"],
    fields: { photo: [{ ...text("author_name"), label: "昵称" }] },
    entities: [
      { name: "photo_save", fields: [id, uuid("photo_id"), text("caption")], relations: belongsTo("photo") },
      { name: "photo_like", fields: [id, uuid("photo_id"), text("caption")], relations: belongsTo("photo") },
      { name: "photo_comment", fields: [id, uuid("photo_id"), text("content")], relations: belongsTo("photo") },
      followEntity,
      { name: "direct_chat", fields: [id, uuid("peer_id"), { ...text("name"), label: "对方昵称" }, uuid("room_id")] },
    ],
    // 私信：给作者发私信时数据库建两人聊天室（双方昵称命名），之后都在「私信」里聊
    direct: { direct_chat: { target: "peer_id", room: "room_id" } },
    screens: [
      { id: "messages", title: "私信", type: "chat" },
      { id: "saved_photos", title: "我的收藏", type: "list", entity: "photo_save", mine: true },
      { id: "liked_photos", title: "我的点赞", type: "list", entity: "photo_like", mine: true },
      followingFeed("following_photos", "photo", "user_id"),
      { id: "following", title: "我的关注", type: "list", entity: "follow" },
    ],
    then: { upload: "discover" },
    actions: {
      photo_detail: [
        { ...saveTo("photo_like", "photo_id", "点赞", { caption: "$caption" }), icon: "favorite_border" },
        saveTo("photo_save", "photo_id", "收藏", { caption: "$caption" }),
        openForm("评论", "chat_bubble_outline", "new:photo_comment", "photo_id"),
        followAuthor("user_id", "author_name"),
        {
          label: "私信", kind: "create", icon: "mail_outline", entity: "direct_chat",
          values: { peer_id: "$user_id", name: "$author_name" }, mergeOn: "peer_id", message: "已打开私信", to: "messages",
        },
      ],
      following: [unfollow],
    },
    // 点赞、评论、收藏数按关联记录实时统计，不再显示从不更新的存储值
    derived: {
      photo: [
        { field: "likes", label: "点赞", terms: [{ entity: "photo_like", match: { photo_id: "id" } }] },
        { field: "comments", label: "评论", terms: [{ entity: "photo_comment", match: { photo_id: "id" } }] },
        { field: "saves", label: "收藏", terms: [{ entity: "photo_save", match: { photo_id: "id" } }] },
      ],
    },
  },
  dating: {
    public: ["user_profile"],
    fields: {
      match: [text("name"), choice("status", ["liked", "matched", "passed"]), uuid("room_id")],
      user_profile: [choice("gender", ["female", "male"])],
    },
    filters: { discover: ["gender"] },
    // 发现页是滑动卡片：右滑喜欢、左滑跳过；喜欢过、跳过的人和自己都不再出现
    entities: [
      { name: "dislike", fields: [id, uuid("user_id"), uuid("disliked_user_id"), text("name")] },
    ],
    types: { discover: "swipe" },
    without: {
      discover: [
        { field: "user_id", entity: "match", value: "matched_user_id" },
        { field: "user_id", entity: "dislike", value: "disliked_user_id" },
      ],
    },
    // 两个人互相喜欢才算匹配，匹配后自动建两人聊天室（数据库触发器）
    mutual: {
      match: { target: "matched_user_id", status: "status", liked: "liked", matched: "matched", at: "matched_at", name: "name", room: "room_id" },
    },
    labels: { match: "匹配", dislike: "跳过" },
    dropScreens: ["my_profile"],
    bind: { discover: "user_profile" },
    actions: {
      discover: [
        {
          label: "喜欢", kind: "create", icon: "favorite_border", entity: "match", swipe: "right",
          values: { matched_user_id: "$user_id", name: "$display_name", status: "liked" },
          mergeOn: "matched_user_id",
          message: "已喜欢，对方也喜欢你就会匹配",
        },
        {
          label: "跳过", kind: "create", icon: "close", entity: "dislike", swipe: "left",
          values: { disliked_user_id: "$user_id", name: "$display_name" },
          mergeOn: "disliked_user_id",
        },
      ],
      profile_detail: [{
        label: "喜欢",
        kind: "create",
        icon: "favorite_border",
        entity: "match",
        // 记对方的用户 id，不是资料行 id，触发器才能找到对方的那条喜欢
        values: { matched_user_id: "$user_id", name: "$display_name", status: "liked" },
        mergeOn: "matched_user_id",
        message: "已喜欢，对方也喜欢你就会匹配",
      }],
      matches: [{ label: "去聊天", kind: "navigate", icon: "chat_bubble_outline", to: "chat", when: { status: "matched" } }],
    },
  },
  game: {
    catalog: ["game", "achievement"],
    public: ["game_score"],
    sort: { leaderboard: { field: "score" } },
    fields: { game_score: [text("player_name")] },
    entities: [
      { name: "achievement", fields: [id, text("name"), text("description"), { name: "icon", type: "image" }] },
    ],
    screens: [{ id: "play", title: "开始游戏", type: "game" }],
    bind: { game_hub: "game", achievements: "achievement" },
    actions: {
      game_detail: [{ label: "开始游戏", kind: "navigate", icon: "play_arrow", to: "play" }],
    },
  },
  payment: {
    // 流水只能由系统写：充值来自支付机构回调，转出转入来自转账触发器，用户自己记不了收入
    ledger: ["transaction"],
    fields: {
      transaction: [
        choice("type", ["topup", "transfer_in", "transfer", "expense"]),
        choice("status", ["completed", "pending", "failed"]),
        { ...number("amount"), label: "金额（元）" },
        { ...uuid("counterparty"), label: "对方账号" },
      ],
    },
    // 用户发起转账只填转账单；对方账号在对方「我的」页可以复制
    entities: [{
      name: "transfer_order",
      fields: [
        id,
        { ...uuid("counterparty"), label: "收款账号（对方的账号 ID）", required: true },
        { ...number("amount"), label: "转账金额（元）", required: true },
        { ...text("note"), label: "备注" },
      ],
    }],
    transfer: {
      transfer_order: {
        ledger: "transaction", out: "transfer", in: "transfer_in", completed: "completed",
        credits: ["topup", "transfer_in"], debits: ["transfer", "expense"],
      },
    },
    labels: { transfer_order: "转账" },
    dropScreens: ["qr_code"],
    bind: { balance: "transaction", transfer: "transfer_order" },
    then: { transfer: "transaction_list" },
    metrics: {
      balance: [{
        label: "账户余额", money: true, to: "transaction_list",
        terms: [
          { entity: "transaction", sum: "amount", where: { status: "completed", type: "topup" } },
          { entity: "transaction", sum: "amount", where: { status: "completed", type: "transfer_in" } },
          { entity: "transaction", sum: "amount", sign: -1, where: { status: "completed", type: "transfer" } },
          { entity: "transaction", sum: "amount", sign: -1, where: { status: "completed", type: "expense" } },
        ],
      }],
    },
  },
};

function visibility(name: string, flow: TemplateFlow): { public?: boolean; catalog?: boolean; ledger?: boolean } {
  return {
    ...(flow.public?.includes(name) ? { public: true } : {}),
    ...(flow.catalog?.includes(name) ? { catalog: true } : {}),
    ...(flow.ledger?.includes(name) ? { ledger: true } : {}),
  };
}

function patchEntities(entities: Entity[], flow: TemplateFlow): Entity[] {
  const kept = entities.filter((entity) => !flow.dropEntities?.includes(entity.name));
  const patched = kept.map((entity) => {
    const extra = flow.fields?.[entity.name] ?? [];
    const names = new Set(extra.map((f) => f.name));
    return {
      ...entity,
      fields: [...entity.fields.filter((f) => !names.has(f.name)), ...extra],
      ...visibility(entity.name, flow),
      ...(flow.derived?.[entity.name] === undefined ? {} : { derived: flow.derived[entity.name] }),
      ...(flow.mutual?.[entity.name] === undefined ? {} : { mutual: flow.mutual[entity.name] }),
      ...(flow.labels?.[entity.name] === undefined ? {} : { label: flow.labels[entity.name] }),
    };
  });
  const added = (flow.entities ?? []).map((entity) => ({
    ...entity,
    ...visibility(entity.name, flow),
    ...(flow.derived?.[entity.name] === undefined ? {} : { derived: flow.derived[entity.name] }),
    ...(flow.mutual?.[entity.name] === undefined ? {} : { mutual: flow.mutual[entity.name] }),
    ...(flow.transfer?.[entity.name] === undefined ? {} : { transfer: flow.transfer[entity.name] }),
    ...(flow.direct?.[entity.name] === undefined ? {} : { direct: flow.direct[entity.name] }),
    ...(flow.labels?.[entity.name] === undefined ? {} : { label: flow.labels[entity.name] }),
  }));
  return [...patched, ...added];
}

function patchScreens(screens: AppSpecScreen[], flow: TemplateFlow): AppSpecScreen[] {
  return [...screens, ...(flow.screens ?? [])]
    .filter((screen) => !flow.dropScreens?.includes(screen.id))
    .map((screen) => ({
      ...screen,
      ...(flow.types?.[screen.id] ? { type: flow.types[screen.id] } : {}),
      ...(flow.bind?.[screen.id] ? { entity: flow.bind[screen.id] } : {}),
      ...(flow.then?.[screen.id] ? { then: flow.then[screen.id] } : {}),
      ...(flow.sort?.[screen.id] ? { sort: flow.sort[screen.id] } : {}),
      ...(flow.actions?.[screen.id] ? { actions: flow.actions[screen.id] } : {}),
      ...(flow.metrics?.[screen.id] === undefined ? {} : { metrics: flow.metrics[screen.id] }),
      ...(flow.chart?.[screen.id] === undefined ? {} : { chart: flow.chart[screen.id] }),
      ...(flow.filters?.[screen.id] === undefined ? {} : { filters: flow.filters[screen.id] }),
      ...(flow.without?.[screen.id] === undefined ? {} : { without: flow.without[screen.id] }),
    }));
}

export function applyTemplateFlow(templateId: string, spec: AppSpec): AppSpec {
  const flow = FLOWS[templateId];
  if (!flow) return spec;
  const tabs = (spec.navigation?.tabs ?? []).filter((tab) => !flow.dropScreens?.includes(tab));
  return {
    ...spec,
    entities: patchEntities((spec.entities ?? []) as Entity[], flow),
    screens: patchScreens(spec.screens, flow),
    navigation: { ...spec.navigation, tabs },
  };
}
