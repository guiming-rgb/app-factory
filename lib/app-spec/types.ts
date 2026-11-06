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

/** 页面上的业务动作：把列表和详情串成流程，比如加入购物车、取消订单 */
export type AppSpecAction = {
  label: string;
  kind: "create" | "update" | "navigate";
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
};

export type AppSpecScreenSort = {
  field: string;
  ascending?: boolean;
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
