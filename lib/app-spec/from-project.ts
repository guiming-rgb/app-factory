import { CURRENT_APP_SPEC_VERSION, type AppSpec } from "./types";
import { absorbResearchFromIdea } from "@/lib/research/inject-spec";

function toAppName(title: string): string {
  const slug = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (/^[a-z][a-z0-9_]*$/.test(slug)) return slug.slice(0, 48);
  return `app_${slug.replace(/[^a-z0-9]/g, "").slice(0, 32) || "factory"}`;
}

function extractStructuredLine(idea: string, label: string): string {
  const line = idea
    .split(/\r?\n/)
    .find((item) => item.trim().startsWith(`${label}：`));
  return line?.slice(line.indexOf("：") + 1).trim() ?? "";
}

function splitFeatures(value: string): string[] {
  return value
    .split(/[、，,；;和及]/)
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 6);
}

function inferScreenType(feature: string): string {
  if (/预约|日历|排期|课程安排/.test(feature)) return "calendar";
  if (/统计|趋势|看板|数据/.test(feature)) return "dashboard";
  if (/打卡|记录|填写|提交|新增|创建/.test(feature)) return "form";
  if (/地图|位置/.test(feature)) return "map";
  if (/聊天|消息/.test(feature)) return "chat";
  return "list";
}

/** 从工厂项目记录生成最小可校验 App Spec（PoC，待报告→Spec Agent 替代） */
export function buildMinimalSpecFromProject(project: {
  id: string;
  title: string;
  idea?: string | null;
}): AppSpec {
  const displayName = (project.title || "未命名应用").trim();
  const listTitle = displayName.length > 24 ? `${displayName.slice(0, 22)}…` : displayName;
  const idea = String(project.idea ?? "");
  const summary = extractStructuredLine(idea, "应用想法") || idea || `${displayName}应用`;
  const targetUsers = splitFeatures(extractStructuredLine(idea, "目标用户"));
  const requestedFeatures = splitFeatures(extractStructuredLine(idea, "必须实现"));
  const features = requestedFeatures.length > 0 ? requestedFeatures : [listTitle];
  const featureScreens = features.map((feature, index) => ({
    id: `feature_${index + 1}`,
    title: feature.slice(0, 32),
    type: inferScreenType(feature),
  }));
  const primaryScreenId = featureScreens[0].id;
  const tabs = [primaryScreenId, "profile"];

  const spec: AppSpec = {
    specVersion: CURRENT_APP_SPEC_VERSION,
    appName: toAppName(displayName),
    displayName,
    sourceProjectId: project.id,
    targets: {
      flutter: {
        enabled: true,
        platforms: ["ios", "android", "macos", "windows", "web"],
        formFactors: ["phone", "tablet"]
      },
      harmony: { enabled: true, formFactors: ["phone", "tablet"] },
      backend: { provider: "supabase" },
      wechatMiniProgram: {
        enabled: true,
        tabBar: tabs,
        loginMethod: "wechat",
        subPackages: []
      }
    },
    entities: [],
    screens: [
      {
        id: "home",
        title: "首页",
        type: "tabRoot",
        children: [primaryScreenId]
      },
      ...featureScreens,
      {
        id: "profile",
        title: "我的",
        type: "placeholder"
      }
    ],
    navigation: { tabs },
    roles: [],
    auth: {
      provider: "supabase",
      methods: ["email"],
      roles: ["user"]
    },
    api: [],
    layoutRules: {},
    complianceFlags: { templateLimited: true },
    limitations: [
      "由 App 生产工厂 PoC 从项目标题自动生成，非 8-Agent 结构化抽取",
      project.idea
        ? `原始想法摘要：${String(project.idea).slice(0, 200)}`
        : "未提供 idea 字段"
    ],
    requirements: {
      summary: summary.slice(0, 500),
      targetUsers,
      coreFlows: features.map((feature, index) => ({
        id: `feature_${index + 1}_flow`,
        title: `完成${feature}`,
        steps: [`进入${feature}`, `完成${feature}的主要操作`],
        priority: index === 0 ? "must" : "should",
      })),
    },
    delivery: {
      requiredArtifacts: [
        "source",
        "preview",
        "web",
        "android_apk",
        "android_aab",
        "ios_app",
        "wechat_package",
        "harmony_hap",
      ],
      acceptanceCriteria: [
        ...features.map((feature) => `用户可以完成「${feature}」`),
        "Flutter、微信小程序和鸿蒙工程通过各自质量门禁",
        "仅真实构建通过的产物可标记为可交付",
      ],
      qualityGates: ["schema", "security", "analyze", "compile", "build"],
    },
    metadata: {
      locale: "zh-CN",
      generatedBy: "app-factory-codegen-poc",
      flutterTemplateVersion: "minimal-0.1.0",
      wechatTemplateVersion: "minimal-0.1.0"
    }
  };

  return absorbResearchFromIdea(spec, project.idea, displayName);
}
