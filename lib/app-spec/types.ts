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

export type AppSpecScreen = {
  id: string;
  title: string;
  type: string;
  children?: string[];
  entity?: string;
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
