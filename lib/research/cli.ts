import { previewPhase0Research } from "./pipeline";
import { formatResearchMarkdown } from "./format-markdown";
import { absorbResearchFromIdea } from "./inject-spec";
import { buildMinimalSpecFromProject } from "../app-spec/from-project";

function arg(flag: string): string {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return "";
}

const idea = arg("--idea") || "做一款不刷信息流的情绪时钟";
const pack = previewPhase0Research(idea);
const spec = absorbResearchFromIdea(
  buildMinimalSpecFromProject({
    id: "00000000-0000-0000-0000-000000000001",
    title: idea.slice(0, 20) || "试用",
    idea,
  }),
  idea,
  idea.slice(0, 20),
);
process.stdout.write(formatResearchMarkdown(pack));
process.stdout.write("\n\n--- App Spec 已吸收 ---\n");
process.stdout.write("limitations: " + (spec.limitations ?? []).join(" | ") + "\n");
const research = spec.metadata?.research as { doNotList?: string[]; mustDoDifferentiators?: string[] };
process.stdout.write("doNotList: " + (research?.doNotList ?? []).join(" | ") + "\n");
process.stdout.write("mustDo: " + (research?.mustDoDifferentiators ?? []).join(" | ") + "\n");
