import { detectIndustryFromIdea } from "./detect-from-idea";
import { buildOpportunityBrief } from "./opportunity";
import { buildStrategyBrief } from "./strategy";
import { buildFrontlineComparison } from "./frontline";
import { collectWebEvidence, isResearchWebEnabled } from "./web-evidence";
import type { PublicFetch } from "./web-evidence";
import type { ResearchPack, WebEvidenceInput } from "./types";

export type Phase0Input = {
  idea: string;
  title?: string;
  now?: Date;
  web?: WebEvidenceInput;
};

export function runPhase0Research(input: Phase0Input): ResearchPack {
  const idea = (input.idea ?? "").trim() || (input.title ?? "").trim() || "未命名想法";
  const detected = detectIndustryFromIdea(idea);
  const opportunity = buildOpportunityBrief({
    idea,
    industry: detected.industry,
    web: input.web,
  });
  const strategy = buildStrategyBrief({ idea, industry: detected.industry });
  const frontline = buildFrontlineComparison({
    industry: detected.industry,
    doNotList: strategy.doNotList,
    mustDoDifferentiators: strategy.mustDoDifferentiators,
  });

  return {
    idea,
    industry: detected.industry,
    industryConfidence: detected.confidence,
    sourceMode: input.web?.enabled ? "rules-template+web" : "rules-template",
    opportunity,
    strategy,
    frontline,
    generatedAt: (input.now ?? new Date()).toISOString(),
  };
}

/** 有网且显式开启时才检索；失败不编造数字。 */
export async function runPhase0ResearchAsync(input: Phase0Input & {
  fetchImpl?: PublicFetch;
  webUrls?: string[];
}): Promise<ResearchPack> {
  let web = input.web;
  if (!web && isResearchWebEnabled()) {
    web = await collectWebEvidence({
      query: input.idea,
      enabled: true,
      urls: input.webUrls,
      fetchImpl: input.fetchImpl,
    });
  }
  return runPhase0Research({ ...input, web });
}

export function previewPhase0Research(idea: string): ResearchPack {
  return runPhase0Research({ idea });
}
