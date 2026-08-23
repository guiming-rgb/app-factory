import {
  getIndustryPlaybook,
  type IndustryPlaybook,
} from "./industry-playbooks";
import {
  ideaLooksLikeMindfulClock,
  ideaLooksSaturatedUtility,
  ideaRefusesFeed,
} from "./detect-from-idea";
import type { EvidenceRef, OpportunityBrief, RedOceanLevel, WebEvidenceInput } from "./types";

function unique(items: string[]): string[] {
  return [...new Set(items.map((i) => i.trim()).filter(Boolean))];
}

function extractAudiencesFromIdea(idea: string): string[] {
  const line = idea
    .split(/\r?\n/)
    .find((item) => item.trim().startsWith("目标用户："));
  if (!line) return [];
  return line
    .slice(line.indexOf("：") + 1)
    .split(/[、，,；;和及]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 6);
}

export function decideRedOcean(input: {
  idea: string;
  playbook: IndustryPlaybook;
}): { level: RedOceanLevel; reason: string } {
  const { idea, playbook } = input;
  if (ideaRefusesFeed(idea) || ideaLooksLikeMindfulClock(idea)) {
    return {
      level: "niche",
      reason: "想法自带「不做信息流 / 单一主动作」约束，按利基而不是综合平台评估。",
    };
  }
  if (ideaLooksSaturatedUtility(idea)) {
    return {
      level: "red",
      reason: "系统自带或万能工具壳即可替代，属于饱和品类。",
    };
  }
  return { level: playbook.defaultRedOcean, reason: playbook.redOceanReason };
}

function sanitizeEvidence(items: EvidenceRef[]): EvidenceRef[] {
  return items.map((item) => {
    const looksNumeric = /\d/.test(item.value);
    if (looksNumeric && !item.source) {
      return {
        ...item,
        verified: false,
        value: `${item.value}（未核实）`,
      };
    }
    if (looksNumeric && item.source && item.verified !== true) {
      return { ...item, verified: false, value: `${item.value}（未核实）` };
    }
    return item;
  });
}

/** 规则机会简报：无网/无 key 不编造下载量。 */
export function buildOpportunityBrief(input: {
  idea: string;
  industry: string;
  web?: WebEvidenceInput;
}): OpportunityBrief {
  const playbook = getIndustryPlaybook(input.industry);
  const red = decideRedOcean({ idea: input.idea, playbook });
  const audiences = unique([
    ...extractAudiencesFromIdea(input.idea),
    ...playbook.audiences,
  ]);

  const evidence: EvidenceRef[] = [
    {
      label: "评估方式",
      value: "规则 + 行业模板，未引用商店下载量",
      source: "lib/research/industry-playbooks.ts",
      verified: true,
    },
  ];

  if (input.web?.enabled) {
    evidence.push(...sanitizeEvidence(input.web.items));
    if (input.web.error) {
      evidence.push({
        label: "网络检索",
        value: `已尝试但失败：${input.web.error}`,
        verified: false,
      });
    }
  } else {
    evidence.push({
      label: "网络检索",
      value: "未启用（无网或未开 RESEARCH_WEB_ENABLED），故不给下载量数字",
      verified: true,
    });
  }

  const notes = [
    "收费点是可能路径，不代表已接通 Stripe 或应用商店内购。",
    "红海判断来自品类常识与想法约束，不是市场份额统计。",
  ];

  return {
    industry: playbook.industry,
    audiences,
    alternatives: [...playbook.alternatives],
    pricingPoints: [...playbook.pricingPoints],
    regulatoryRedlines: [...playbook.regulatoryRedlines],
    redOcean: red.level,
    redOceanReason: red.reason,
    evidence,
    notes,
  };
}
