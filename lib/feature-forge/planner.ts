import { callLLM } from "@/lib/llm";
import { entityTableName } from "@/lib/app-spec/entity-scaffold";
import { parseJsonFromLlmText } from "@/lib/app-spec/parse-json";
import { fingerprintAppSpec } from "@/lib/app-spec/spec-fingerprint";
import type { AppSpec, AppSpecRequirementFlow } from "@/lib/app-spec/types";
import {
  ALLOWED_MATERIAL_ICONS,
  isValidFeatureId,
  sanitizeCustomEntities,
  sanitizeIcon,
} from "./security-guard";
import {
  FEATURE_FORGE_MAX_FEATURES,
  type FeatureForgeEntryPoint,
  type FeatureForgeFlowDecision,
  type FeatureForgePlan,
  type FeatureForgePlannedItem,
  type ForgeLlmCaller,
} from "./types";

const PLANNER_SYSTEM_PROMPT = `你是 App 生产工厂的差异化功能架构师（Feature Forge Planner）。
你的任务是对比「已有模板骨架」与「用户需求 coreFlows / 必做差异」，判断哪些核心流程已经由模板骨架覆盖，哪些必须写成真正可交互的差异化 Flutter 功能页面，哪些因外部资质/牌照/硬件限制不能由纯前端实现。

严格规则：
1. 只输出唯一一个 JSON 对象，不要 markdown 代码块或多余解释。
2. 最多规划 3 个差异化功能（优先覆盖 priority="must" 且骨架无法通过普通 CRUD 列表/表单满足的独特交互，例如专属计算器、定时呼吸/组间计时器、互动自测评估、多步骤向导、专属可视仪表等）。
3. 凡是需要真实支付牌照、银行直连、医疗处方资质、系统级推送证书、真实第三方私有 API 密钥的能力，必须归类为 "unsupported_external" 并写明原因，严禁假造。
4. featureId 必须为小写英文加下划线（^[a-z][a-z0-9_]{1,32}$），简短表达业务含义。
5. icon 必须从以下白名单选择之一：${[...ALLOWED_MATERIAL_ICONS].join(", ")}。
6. entryPoint 只能是 "dashboard_card" | "profile_menu" | "route_only"（默认优先 "dashboard_card"，让用户进首页就能点开）。
7. 如果功能只需本机偏好存储（SharedPreferences）或读写已有实体，不要加 extraEntities；确实需要独立建表才给 extraEntities（字段 type 仅允许 string/int/float/bool/date/datetime/uuid/json）。

输出 JSON 结构：
{
  "flowDecisions": [
    {
      "flowId": "原 coreFlow.id",
      "disposition": "covered_by_template | planned_for_forge | unsupported_external",
      "reason": "简短中文原因",
      "featureId": "仅 planned_for_forge 时填写"
    }
  ],
  "features": [
    {
      "featureId": "snake_case_id",
      "sourceFlowId": "对应 coreFlow.id",
      "title": "简短中文标题（2~12字）",
      "summary": "具体交互与业务逻辑描述",
      "icon": "Icons.timer_outlined",
      "entryPoint": "dashboard_card",
      "extraEntities": []
    }
  ]
}`;

export function toPascalCase(snake: string): string {
  return snake
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1).toLowerCase())
    .join("");
}

function normalizeFeatureId(raw: unknown, fallbackIndex: number): string {
  const cleaned = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 30);
  if (cleaned && /^[a-z]/.test(cleaned) && isValidFeatureId(cleaned)) {
    return cleaned;
  }
  const prefixed = `feat_${cleaned || fallbackIndex + 1}`.slice(0, 32);
  return isValidFeatureId(prefixed) ? prefixed : `custom_flow_${fallbackIndex + 1}`;
}

function normalizeEntryPoint(raw: unknown): FeatureForgeEntryPoint {
  if (raw === "dashboard_card" || raw === "profile_menu" || raw === "route_only") {
    return raw;
  }
  return "dashboard_card";
}

/** 从 AppSpec 提取待评估的核心流程（requirements.coreFlows + research.mustDoDifferentiators） */
export function collectCandidateFlows(spec: AppSpec): AppSpecRequirementFlow[] {
  const flows: AppSpecRequirementFlow[] = [];
  const seenTitles = new Set<string>();

  for (const flow of spec.requirements?.coreFlows ?? []) {
    if (!flow?.id || !flow?.title) continue;
    const key = flow.title.trim();
    if (!key || seenTitles.has(key)) continue;
    seenTitles.add(key);
    flows.push(flow);
  }

  const research = (spec.metadata as { research?: { mustDoDifferentiators?: unknown } } | undefined)
    ?.research;
  const mustDiffs = Array.isArray(research?.mustDoDifferentiators)
    ? research.mustDoDifferentiators.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : [];

  mustDiffs.forEach((title, idx) => {
    const trimmed = title.trim();
    if (seenTitles.has(trimmed)) return;
    seenTitles.add(trimmed);
    flows.push({
      id: `research_diff_${idx + 1}`,
      title: trimmed,
      steps: [`打开${trimmed}`, `完成${trimmed}`],
      priority: "must",
    });
  });

  // 按 priority 排序：must → should → could
  const weight: Record<AppSpecRequirementFlow["priority"], number> = {
    must: 0,
    should: 1,
    could: 2,
  };
  return flows.sort((a, b) => (weight[a.priority] ?? 2) - (weight[b.priority] ?? 2));
}

function summarizeExistingSkeleton(spec: AppSpec): string {
  const screens = (spec.screens ?? []).map((s) => ({
    id: s.id,
    title: s.title,
    type: s.type,
    entity: s.entity ?? null,
    actions: (s.actions ?? []).map((a) => a.label),
  }));
  const entities = (spec.entities ?? []).map((raw) => {
    const e = raw as { name?: string; fields?: Array<{ name?: string; type?: string }> };
    return {
      name: e.name ?? "",
      fields: (e.fields ?? []).map((f) => `${f.name}:${f.type}`),
    };
  });
  return JSON.stringify(
    {
      appName: spec.appName,
      displayName: spec.displayName,
      summary: spec.requirements?.summary ?? "",
      targetUsers: spec.requirements?.targetUsers ?? [],
      limitations: spec.limitations ?? [],
      existingScreens: screens,
      existingEntities: entities,
    },
    null,
    2
  );
}

type RawPlannerOutput = {
  flowDecisions?: Array<{
    flowId?: string;
    disposition?: string;
    reason?: string;
    featureId?: string;
  }>;
  features?: Array<{
    featureId?: string;
    sourceFlowId?: string;
    title?: string;
    summary?: string;
    icon?: string;
    entryPoint?: string;
    extraEntities?: unknown;
  }>;
};

export async function planCustomFeatures(input: {
  spec: AppSpec;
  maxFeatures?: number;
  llmCaller?: ForgeLlmCaller;
}): Promise<FeatureForgePlan> {
  const specFingerprint = fingerprintAppSpec(input.spec);
  const maxFeatures = Math.max(
    1,
    Math.min(input.maxFeatures ?? FEATURE_FORGE_MAX_FEATURES, FEATURE_FORGE_MAX_FEATURES)
  );
  const candidateFlows = collectCandidateFlows(input.spec);

  if (candidateFlows.length === 0) {
    return {
      specFingerprint,
      items: [],
      flowDecisions: [],
      overflowItems: [],
    };
  }

  const caller = input.llmCaller ?? callLLM;
  const userPrompt = [
    "=== 当前已生成的模板骨架 ===",
    summarizeExistingSkeleton(input.spec),
    "",
    "=== 待评估的核心需求流程（coreFlows）===",
    JSON.stringify(candidateFlows, null, 2),
    "",
    `本次最多规划 ${maxFeatures} 个差异化功能，请严格输出 JSON。`,
  ].join("\n");

  const llmRes = await caller({
    systemPrompt: PLANNER_SYSTEM_PROMPT,
    userPrompt,
    temperature: 0.15,
  });

  const parsed = parseJsonFromLlmText(llmRes.content) as RawPlannerOutput | null;
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Feature Forge Planner 未返回有效 JSON");
  }

  const existingEntityNames = new Set<string>();
  for (const e of input.spec.entities ?? []) {
    const rawName = String((e as { name?: unknown }).name ?? "").trim();
    if (!rawName) continue;
    existingEntityNames.add(rawName.toLowerCase());
    const tbl = entityTableName({ name: rawName, fields: [] });
    if (tbl) existingEntityNames.add(tbl.toLowerCase());
  }

  const flowMap = new Map(candidateFlows.map((f) => [f.id, f]));
  const rawFeatures = Array.isArray(parsed.features) ? parsed.features : [];
  const usedIds = new Set<string>();
  const items: FeatureForgePlannedItem[] = [];
  const overflowItems: FeatureForgePlan["overflowItems"] = [];

  for (let i = 0; i < rawFeatures.length; i++) {
    const raw = rawFeatures[i];
    if (!raw || typeof raw !== "object") continue;

    const title = String(raw.title ?? "").trim().slice(0, 24);
    const summary = String(raw.summary ?? "").trim().slice(0, 300);
    if (!title || !summary) continue;

    const sourceFlowId =
      typeof raw.sourceFlowId === "string" && raw.sourceFlowId.trim()
        ? raw.sourceFlowId.trim()
        : candidateFlows[Math.min(i, candidateFlows.length - 1)]!.id;

    if (items.length >= maxFeatures) {
      overflowItems.push({
        sourceFlowId,
        title,
        reason: `超出单次差异化功能预算上限（最多 ${maxFeatures} 个），留待后续扩展`,
      });
      continue;
    }

    let featureId = normalizeFeatureId(raw.featureId, i);
    while (usedIds.has(featureId)) {
      featureId = `${featureId.slice(0, 28)}_${usedIds.size + 1}`;
    }
    usedIds.add(featureId);

    const pascal = toPascalCase(featureId);
    const extraEntities = sanitizeCustomEntities(raw.extraEntities, existingEntityNames);
    for (const ent of extraEntities) {
      existingEntityNames.add(ent.name.toLowerCase());
      const tbl = entityTableName({ name: ent.name, fields: [] });
      if (tbl) existingEntityNames.add(tbl.toLowerCase());
    }

    items.push({
      featureId,
      sourceFlowId,
      title,
      summary,
      routePath: `/custom/${featureId}`,
      entryWidgetClass: `Custom${pascal}Page`,
      entryFile: `lib/features/custom/${featureId}/${featureId}_page.dart`,
      icon: sanitizeIcon(raw.icon),
      entryPoint: normalizeEntryPoint(raw.entryPoint),
      ...(extraEntities.length > 0 ? { extraEntities } : {}),
    });
  }

  const plannedByFlow = new Map(items.map((item) => [item.sourceFlowId, item]));
  const rawDecisionMap = new Map(
    (Array.isArray(parsed.flowDecisions) ? parsed.flowDecisions : [])
      .filter((d) => d && typeof d.flowId === "string")
      .map((d) => [d.flowId!, d])
  );

  const flowDecisions: FeatureForgeFlowDecision[] = candidateFlows.map((flow) => {
    const planned = plannedByFlow.get(flow.id);
    if (planned) {
      return {
        flowId: flow.id,
        title: flow.title,
        priority: flow.priority,
        disposition: "planned_for_forge",
        reason: `规划为独立差异功能「${planned.title}」`,
        featureId: planned.featureId,
      };
    }

    const raw = rawDecisionMap.get(flow.id);
    if (raw?.disposition === "unsupported_external") {
      return {
        flowId: flow.id,
        title: flow.title,
        priority: flow.priority,
        disposition: "unsupported_external",
        reason: String(raw.reason ?? "涉及外部资质、硬件或第三方账号，暂无法自动实现").trim(),
      };
    }

    return {
      flowId: flow.id,
      title: flow.title,
      priority: flow.priority,
      disposition: "covered_by_template",
      reason: String(raw?.reason ?? "已由现有模板骨架页面与实体运行时覆盖").trim(),
    };
  });

  // 保底：如果 LLM 返回了不在 candidateFlows 里的 sourceFlowId，也把对应 item 追踪进来
  for (const item of items) {
    if (!flowMap.has(item.sourceFlowId)) {
      flowDecisions.push({
        flowId: item.sourceFlowId,
        title: item.title,
        priority: "must",
        disposition: "planned_for_forge",
        reason: `规划为独立差异功能「${item.title}」`,
        featureId: item.featureId,
      });
    }
  }

  return {
    specFingerprint,
    items,
    flowDecisions,
    overflowItems,
  };
}
