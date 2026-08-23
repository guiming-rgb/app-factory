import type { AppSpec } from "@/lib/app-spec/types";
import type { ResearchPack } from "./types";
import { runPhase0Research } from "./pipeline";

/** Phase 0 吸收字段。HEAD AppSpec 尚无 requirements/delivery，先作为本地扩展写入。 */
export type ResearchAbsorbedSpec = AppSpec & {
  requirements?: {
    summary: string;
    targetUsers: string[];
    coreFlows: Array<{
      id: string;
      title: string;
      steps: string[];
      priority: "must" | "should";
    }>;
  };
  delivery?: {
    requiredArtifacts: string[];
    acceptanceCriteria: string[];
    qualityGates: string[];
  };
};

function unique(items: string[]): string[] {
  return [...new Set(items.map((i) => i.trim()).filter(Boolean))];
}

/** 把不做清单、必做差异吸收进 App Spec（limitations / coreFlows / metadata）。 */
export function absorbResearchIntoSpec(spec: AppSpec, pack: ResearchPack): ResearchAbsorbedSpec {
  const current = spec as ResearchAbsorbedSpec;
  const dont = pack.strategy.doNotList;
  const must = pack.strategy.mustDoDifferentiators;
  const limitations = unique([
    ...(current.limitations ?? []),
    ...dont.map((d) => (d.startsWith("不做：") ? d : `不做：${d}`)),
  ]);

  const acceptance = unique([
    ...(current.delivery?.acceptanceCriteria ?? []),
    ...must.map((m) => `必做差异：${m}`),
    "一期不得包含不做清单中的能力",
  ]);

  const existingTitles = new Set(
    (current.requirements?.coreFlows ?? []).map((flow) => flow.title),
  );
  const extraFlows = must
    .filter((m) => !existingTitles.has(m) && !existingTitles.has(`完成${m}`))
    .map((m, index) => ({
      id: `diff_${index + 1}`,
      title: m,
      steps: [`进入${m}`, `完成${m}`],
      priority: "must" as const,
    }));

  return {
    ...current,
    limitations,
    requirements: {
      summary: current.requirements?.summary ?? current.displayName,
      targetUsers: current.requirements?.targetUsers ?? pack.opportunity.audiences,
      coreFlows: [...(current.requirements?.coreFlows ?? []), ...extraFlows],
    },
    delivery: {
      requiredArtifacts: current.delivery?.requiredArtifacts ?? ["source", "preview"],
      acceptanceCriteria: acceptance,
      qualityGates: current.delivery?.qualityGates ?? ["schema", "security"],
    },
    metadata: {
      ...(current.metadata ?? {}),
      research: {
        source: pack.sourceMode,
        industry: pack.industry,
        industryConfidence: pack.industryConfidence,
        redOcean: pack.opportunity.redOcean,
        doNotList: dont,
        mustDoDifferentiators: must,
        obsolescenceRisks: pack.strategy.obsolescenceRisks,
        trademarkNote: pack.frontline.trademarkNote,
      },
    },
  };
}

export function absorbResearchFromIdea(
  spec: AppSpec,
  idea?: string | null,
  title?: string,
): ResearchAbsorbedSpec {
  const pack = runPhase0Research({ idea: idea ?? "", title });
  return absorbResearchIntoSpec(spec, pack);
}
