import { getIndustryPlaybook } from "./industry-playbooks";
import {
  ideaLooksLikeMindfulClock,
  ideaRefusesFeed,
} from "./detect-from-idea";
import type { StrategyBrief } from "./types";

function unique(items: string[]): string[] {
  return [...new Set(items.map((i) => i.trim()).filter(Boolean))];
}

function extractRequestedFeatures(idea: string): string[] {
  const line = idea
    .split(/\r?\n/)
    .find((item) => item.trim().startsWith("必须实现："));
  if (!line) return [];
  return line
    .slice(line.indexOf("：") + 1)
    .split(/[、，,；;和及]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 6);
}

/** 战略：差异化、不做清单、一期/二期、过时风险。 */
export function buildStrategyBrief(input: {
  idea: string;
  industry: string;
}): StrategyBrief {
  const playbook = getIndustryPlaybook(input.industry);
  const idea = input.idea ?? "";

  const doNotList = [...playbook.doNotList];
  const mustDo = [...playbook.mustDoDifferentiators];
  const differentiation = [...playbook.differentiation];
  const obsolescence = [...playbook.obsolescenceRisks];

  if (ideaRefusesFeed(idea) || ideaLooksLikeMindfulClock(idea)) {
    doNotList.unshift("永不资讯流");
    mustDo.unshift("主屏即主动作，不经过推荐流");
    differentiation.unshift("对标良辰「永不资讯流」：首页只服务一个主动作");
  }

  if (/过期 API|停用|废弃/.test(idea)) {
    obsolescence.unshift("想法已提示存在过期接口依赖，一期必须可降级离线");
  }

  const requested = extractRequestedFeatures(idea);
  const phase1 = unique([...requested.slice(0, 3), ...playbook.phase1]).slice(0, 6);
  const phase2 = unique([...playbook.phase2, ...requested.slice(3)]).slice(0, 6);

  return {
    differentiation: unique(differentiation),
    doNotList: unique(doNotList),
    mustDoDifferentiators: unique(mustDo),
    phase1,
    phase2,
    obsolescenceRisks: unique(obsolescence),
  };
}
