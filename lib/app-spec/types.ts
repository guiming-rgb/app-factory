/** App Spec — Generator / Validator 共用类型 */

export const CURRENT_APP_SPEC_VERSION = "0.2.0" as const;

export type AppSpecRequirementFlow = {
  id: string;
  title: string;
  steps: string[];
  priority: "must" | "should" | "could";
};

export type AppSpecRequirements = {
  summary: string;
  targetUsers: string[];
  coreFlows: AppSpecRequirementFlow[];
};

export type AppSpecDelivery = {
  requiredArtifacts: Array<
    | "source"
    | "preview"
    | "web"
    | "android_apk"
    | "android_aab"
    | "ios_app"
    | "wechat_package"
    | "harmony_hap"
  >;
  acceptanceCriteria: string[];
  qualityGates: Array<
    "schema" | "security" | "analyze" | "compile" | "build"
  >;
};

export type WechatLoginMethod = "wechat" | "phone" | "none";

export type WechatSubPackage = {
  root: string;
  pages: string[];
  name?: string;
};

export type WechatMiniProgramTarget = {
  enabled: boolean;
  tabBar?: string[];
  loginMethod?: WechatLoginMethod;
  subPackages?: WechatSubPackage[];
};

export type BackendTargetSpec = {
  provider: "supabase" | "nest" | "custom";
  regionHint?: string;
};

/** 页面上的业务动作：把列表和详情串成流程，比如加入购物车、取消订单、取消关注 */
export type AppSpecAction = {
  label: string;
  /** delete 删除当前这条记录，只能删自己的（RLS） */
  kind: "create" | "update" | "navigate" | "delete";
  /** Material 图标名，如 add_shopping_cart */
  icon?: string;
  /** create 写入的实体 */
  entity?: string;
  /** 写入的字段；"$field" 取当前记录，"$now" 取当前时间 */
  values?: Record<string, unknown>;
  /** create 时同值记录已存在就不再新增 */
  mergeOn?: string;
  /** 配合 mergeOn，已存在时这个字段加一 */
  increment?: string;
  /** 成功后跳转的屏幕 id，可带查询串，如 add_review?product_id=$id */
  to?: string;
  message?: string;
  confirm?: string;
  /** 只在当前记录字段等于这些值时显示 */
  when?: Record<string, string>;
  /** 滑动卡片页（swipe）：right 是右滑或点 ♥，left 是左滑或点 ✕，比如交友的喜欢和跳过 */
  swipe?: "right" | "left";
};

/** 有限统计项；match/month 仅在实体行的派生显示中使用。 */
export type AppSpecAggregateTerm = {
  entity: string;
  /** 省略时计数，否则求和。 */
  sum?: string;
  sign?: 1 | -1;
  where?: Record<string, string>;
  /** 查询实体字段 → 当前行字段。 */
  match?: Record<string, string>;
  /** 日期字段按月份匹配：有 from 时取当前行 from 字段保存的 YYYY-MM，没有 from 时取设备本地的本月。 */
  month?: { field: string; from?: string };
  /** 日期字段不晚于今天之后 days 天（含已过期）；日期为空的记录不计入。 */
  dueWithin?: { field: string; days: number };
};

export type AppSpecMetric = {
  label: string;
  terms: AppSpecAggregateTerm[];
  money?: boolean;
  to?: string;
};

/** 只覆盖展示副本，不修改存储值或增加数据库字段。 */
export type AppSpecDerivedField = {
  field: string;
  label: string;
  initial?: string;
  terms: AppSpecAggregateTerm[];
  money?: boolean;
};

export type AppSpecChart = {
  groupBy: string;
  sum: string;
  splitBy?: string;
  money?: boolean;
};

export type AppSpecScreen = {
  id: string;
  title: string;
  type: string;
  children?: string[];
  entity?: string;
  actions?: AppSpecAction[];
  /** 表单新建成功后跳转的屏幕 id */
  then?: string;
  /** 列表的排序，缺省按创建时间倒序 */
  sort?: AppSpecScreenSort;
  /** 未声明时保留自动计数；显式空数组表示不显示指标。 */
  metrics?: AppSpecMetric[];
  chart?: AppSpecChart;
  /** 只显示当前用户自己的记录，用于公开实体的「我的」列表 */
  mine?: boolean;
  within?: AppSpecWithin;
  /** 不显示另一张表里当前用户已经记下的对象，比如交友发现页不再出现已喜欢、已跳过的人 */
  without?: AppSpecWithin[];
  /** 列表顶部的筛选：这些选项字段各一排选项，比如性别、酒店档次 */
  filters?: string[];
};

export type AppSpecScreenSort = {
  field: string;
  ascending?: boolean;
};

/** 列表只显示另一张表里列出的对象的内容，比如「关注」页只看关注的人发的动态 */
export type AppSpecWithin = {
  /** 本列表实体上用来比对的字段，比如动态的 user_id */
  field: string;
  /** 提供取值的实体，比如 follow */
  entity: string;
  /** 取值字段，比如 follow 的 followee_id */
  value: string;
};

export type AppSpec = {
  specVersion: string;
  appName: string;
  displayName: string;
  sourceProjectId?: string;
  targets?: Record<string, unknown>;
  entities?: unknown[];
  screens: AppSpecScreen[];
  navigation?: { tabs?: string[] };
  roles?: unknown[];
  auth?: Record<string, unknown>;
  api?: unknown[];
  layoutRules?: Record<string, unknown>;
  complianceFlags?: Record<string, unknown>;
  limitations?: string[];
  requirements?: AppSpecRequirements;
  delivery?: AppSpecDelivery;
  metadata?: Record<string, unknown>;
};
