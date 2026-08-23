/** Phase 0：机会 / 战略 / 一线比对 */

export type ResearchSourceMode = "rules-template" | "rules-template+web";

export type EvidenceRef = {
  label: string;
  /** 数字或事实必须带来源；无来源则 verified=false */
  value: string;
  source?: string;
  verified: boolean;
};

export type RedOceanLevel = "red" | "mixed" | "niche";

export type OpportunityBrief = {
  industry: string;
  audiences: string[];
  alternatives: string[];
  pricingPoints: string[];
  regulatoryRedlines: string[];
  redOcean: RedOceanLevel;
  redOceanReason: string;
  evidence: EvidenceRef[];
  notes: string[];
};

export type StrategyBrief = {
  differentiation: string[];
  doNotList: string[];
  mustDoDifferentiators: string[];
  phase1: string[];
  phase2: string[];
  obsolescenceRisks: string[];
};

export type FeatureCell = "有" | "无" | "部分";

export type FrontlineCompetitor = {
  /** 品类称呼，禁止当作商标/图标素材去抄 */
  label: string;
  /** 一线参照（文字名，仅用于比对，不复制视觉） */
  referenceName: string;
  features: Record<string, FeatureCell>;
};

export type FrontlineComparison = {
  competitors: FrontlineCompetitor[];
  matrix: Array<{
    feature: string;
    cells: FeatureCell[];
    ourBetter: string;
  }>;
  trademarkNote: string;
};

export type ResearchPack = {
  idea: string;
  industry: string;
  industryConfidence: number;
  sourceMode: ResearchSourceMode;
  opportunity: OpportunityBrief;
  strategy: StrategyBrief;
  frontline: FrontlineComparison;
  generatedAt: string;
};

export type WebEvidenceInput = {
  enabled: boolean;
  items: EvidenceRef[];
  error?: string;
};
