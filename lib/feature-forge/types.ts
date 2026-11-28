import type { AppSpec } from "@/lib/app-spec/types";
import type { LlmCallParams, LlmCallResult } from "@/lib/llm";

export const FEATURE_FORGE_MAX_FEATURES = 3;
export const FEATURE_FORGE_MAX_FILES_PER_FEATURE = 3;
export const FEATURE_FORGE_MAX_TOTAL_FILES = 9;
export const FEATURE_FORGE_MAX_REPAIR_ROUNDS = 2;

export type FeatureForgeEntryPoint =
  | "dashboard_card"
  | "profile_menu"
  | "route_only";

export type FeatureForgeEntityFieldType =
  | "string"
  | "int"
  | "float"
  | "bool"
  | "date"
  | "datetime"
  | "uuid"
  | "json";

export type FeatureForgeCustomEntityField = {
  name: string;
  type: FeatureForgeEntityFieldType;
  required?: boolean;
};

/**
 * 差异功能可选追加的自定义业务表（仅结构化 JSON，交由确定性 DDL 生成器产出 SQL 与标准 RLS；
 * 禁止 LLM 手写任意 SQL）。
 */
export type FeatureForgeCustomEntity = {
  name: string;
  fields: FeatureForgeCustomEntityField[];
  public?: boolean;
};

export type FeatureForgePlannedItem = {
  featureId: string;
  sourceFlowId: string;
  title: string;
  summary: string;
  routePath: string;
  entryWidgetClass: string;
  entryFile: string;
  icon: string;
  entryPoint: FeatureForgeEntryPoint;
  extraEntities?: FeatureForgeCustomEntity[];
};

export type FeatureForgeFlowDisposition =
  | "covered_by_template"
  | "planned_for_forge"
  | "unsupported_external";

export type FeatureForgeFlowDecision = {
  flowId: string;
  title: string;
  priority: "must" | "should" | "could";
  disposition: FeatureForgeFlowDisposition;
  reason: string;
  featureId?: string;
};

export type FeatureForgePlan = {
  specFingerprint: string;
  items: FeatureForgePlannedItem[];
  flowDecisions: FeatureForgeFlowDecision[];
  /** 因超出单次预算上限而被跳过的计划项 */
  overflowItems: Array<{
    sourceFlowId: string;
    title: string;
    reason: string;
  }>;
};

export type ForgedFile = {
  relativePath: string;
  content: string;
};

export type ForgedFeatureBundle = {
  item: FeatureForgePlannedItem;
  files: ForgedFile[];
};

export type FeatureForgeItemOutcomeStatus =
  | "covered_by_template"
  | "forged_passed"
  | "forged_dropped"
  | "unsupported_external";

export type FeatureForgeItemOutcome = {
  status: FeatureForgeItemOutcomeStatus;
  sourceFlowId: string;
  title: string;
  featureId?: string;
  routePath?: string;
  files?: string[];
  repairRounds?: number;
  reason: string;
  securityErrors?: string[];
  analyzeErrors?: string[];
};

export type FeatureForgeSkipReason =
  | "disabled"
  | "no_compiler"
  | "baseline_failed"
  | "no_uncovered_flows"
  | "planner_failed";

export type FeatureForgeReport = {
  status: "applied" | "partial" | "skipped" | "all_dropped";
  skipReason?: FeatureForgeSkipReason;
  specFingerprint: string;
  maxFeatures: number;
  maxRepairRounds: number;
  forgedCount: number;
  droppedCount: number;
  addedTables: string[];
  items: FeatureForgeItemOutcome[];
};

export type ForgeAnalyzeResult = {
  status: "passed" | "failed" | "skipped";
  output?: string;
  reason?: string;
};

/** 依赖反转：编译静态检查器（只编译/分析，绝不执行不可信 LLM 产出） */
export type ForgeAnalyzer = (
  appDir: string
) => Promise<ForgeAnalyzeResult> | ForgeAnalyzeResult;

export type ForgeLlmCaller = (params: LlmCallParams) => Promise<LlmCallResult>;

export type RunFlutterFeatureForgeInput = {
  appDir: string;
  spec: AppSpec;
  enabled?: boolean;
  maxFeatures?: number;
  maxRepairRounds?: number;
  analyzer?: ForgeAnalyzer;
  llmCaller?: ForgeLlmCaller;
};
