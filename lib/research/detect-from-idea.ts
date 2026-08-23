import { detectIndustryWithConfidence } from "@/lib/app-spec/industry";
import type { IndustryCategory, IndustryDetectionResult } from "@/lib/app-spec/industry";

/** 用现有行业规则扫 idea 文本，不另起一套关键词。 */
export function detectIndustryFromIdea(idea: string): IndustryDetectionResult {
  const text = (idea ?? "").trim();
  return detectIndustryWithConfidence({
    displayName: text.slice(0, 80) || "未命名",
    appName: "idea_probe",
    screens: [],
    metadata: {},
  });
}

export function ideaLooksLikeMindfulClock(idea: string): boolean {
  return /情绪|心情|时钟|闹钟|良辰|不刷|资讯流|信息流/.test(idea);
}

export function ideaRefusesFeed(idea: string): boolean {
  return /永不资讯流|不做信息流|不做资讯|不刷信息流|不刷资讯|无信息流|无资讯流/.test(idea);
}

export function ideaLooksSaturatedUtility(idea: string): boolean {
  return /手电筒|计算器|单位换算|通用待办|todo list|万能工具/.test(idea.toLowerCase());
}

export type { IndustryCategory, IndustryDetectionResult };
