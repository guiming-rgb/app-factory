import { TRADEMARK_NOTE, getIndustryPlaybook } from "./industry-playbooks";
import type { FrontlineComparison } from "./types";

/** 选 2–3 个一线参照，做有/无/我们怎么更好。禁止抄商标图标。 */
export function buildFrontlineComparison(input: {
  industry: string;
  doNotList: string[];
  mustDoDifferentiators: string[];
}): FrontlineComparison {
  const playbook = getIndustryPlaybook(input.industry);
  const competitors = playbook.competitors.slice(0, 3);
  const matrix = playbook.matrixFeatures.map((feature) => {
    const cells = competitors.map((c) => c.features[feature] ?? "部分");
    let ourBetter = `我们把「${feature}」做成一期可验收的差异，而不是抄参照产品的皮肤。`;
    if (/资讯|信息流|推荐|发现|滑卡|直播|热榜|大厅/.test(feature)) {
      ourBetter = `参照产品靠「${feature}」留存；我们按不做清单直接不做，把时间留给主动作。`;
    } else if (/空状态|打开即|直达|本地|隐私|不诊断|适龄/.test(feature)) {
      ourBetter = `一线产品常弱于「${feature}」；我们把它列为必做差异。`;
    }
    return { feature, cells, ourBetter };
  });

  return {
    competitors,
    matrix,
    trademarkNote: TRADEMARK_NOTE,
  };
}
