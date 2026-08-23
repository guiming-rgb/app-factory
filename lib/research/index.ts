export type {
  ResearchPack,
  OpportunityBrief,
  StrategyBrief,
  FrontlineComparison,
  EvidenceRef,
  WebEvidenceInput,
} from "./types";
export { runPhase0Research, runPhase0ResearchAsync, previewPhase0Research } from "./pipeline";
export { formatResearchMarkdown, buildPhase0AgentSection } from "./format-markdown";
export { absorbResearchIntoSpec, absorbResearchFromIdea } from "./inject-spec";
export { assessGeneratedArtifactQuality } from "./artifact-quality";
export { collectWebEvidence, annotateWebEvidence, isResearchWebEnabled } from "./web-evidence";
export { detectIndustryFromIdea } from "./detect-from-idea";
export { getIndustryPlaybook, INDUSTRY_PLAYBOOKS } from "./industry-playbooks";
