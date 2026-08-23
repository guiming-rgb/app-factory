import type { ResearchPack } from "./types";

function bullets(items: string[]): string {
  return items.map((item) => `- ${item}`).join("\n");
}

/** 注入 9 Agent 上下文与最终报告的第 0 阶段正文。 */
export function formatResearchMarkdown(pack: ResearchPack): string {
  const o = pack.opportunity;
  const s = pack.strategy;
  const f = pack.frontline;
  const header = [
    "# 第 0 阶段：机会 / 战略 / 一线比对",
    "",
    `行业：${pack.industry}（置信 ${pack.industryConfidence}）`,
    `来源：${pack.sourceMode === "rules-template" ? "规则+行业模板（未检索商店数字）" : "规则+行业模板+可选公开页（数字须带来源或标未核实）"}`,
    "",
    "## 机会简报",
    "",
    "### 人群",
    bullets(o.audiences),
    "",
    "### 替代方案",
    bullets(o.alternatives),
    "",
    "### 收费点",
    bullets(o.pricingPoints),
    "",
    "### 监管红线",
    bullets(o.regulatoryRedlines),
    "",
    `### 是否红海：${o.redOcean === "red" ? "红海" : o.redOcean === "niche" ? "利基/可做" : "混合"}`,
    "",
    o.redOceanReason,
    "",
    "### 证据",
    bullets(
      o.evidence.map((e) =>
        `${e.label}：${e.value}${e.source ? `（来源：${e.source}）` : ""}${e.verified ? "" : "（未核实）"}`,
      ),
    ),
    "",
    bullets(o.notes),
    "",
    "## 战略研究",
    "",
    "### 差异化",
    bullets(s.differentiation),
    "",
    "### 不做清单",
    bullets(s.doNotList),
    "",
    "### 必做差异",
    bullets(s.mustDoDifferentiators),
    "",
    "### 一期",
    bullets(s.phase1),
    "",
    "### 二期",
    bullets(s.phase2),
    "",
    "### 过时风险",
    bullets(s.obsolescenceRisks),
    "",
    "## 一线比对",
    "",
    `参照：${f.competitors.map((c) => `${c.label}（${c.referenceName}）`).join("、")}`,
    "",
    "| 能力 | " + f.competitors.map((c) => c.label).join(" | ") + " | 我们怎么更好 |",
    "| --- | " + f.competitors.map(() => "---").join(" | ") + " | --- |",
    ...f.matrix.map(
      (row) =>
        `| ${row.feature} | ${row.cells.join(" | ")} | ${row.ourBetter} |`,
    ),
    "",
    f.trademarkNote,
    "",
    "后续 9 个 Agent 必须吸收「不做清单」与「必做差异」，不得改写成资讯流/红海同质功能。",
  ];
  return header.join("\n");
}

export function buildPhase0AgentSection(pack: ResearchPack): string {
  return `## phase0_research\n\n${formatResearchMarkdown(pack)}`;
}
