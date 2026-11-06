import {
  CURRENT_APP_SPEC_VERSION,
  type AppSpec,
  type AppSpecDelivery,
  type AppSpecRequirements,
} from "./types";

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function cloneSpec(spec: AppSpec): AppSpec {
  return JSON.parse(JSON.stringify(spec)) as AppSpec;
}

function deriveRequirements(spec: AppSpec): AppSpecRequirements {
  return {
    summary: `${spec.displayName}：${spec.screens.map((screen) => screen.title).join("、")}`,
    targetUsers: [],
    coreFlows: spec.screens.map((screen, index) => ({
      id: `${screen.id}_flow`,
      title: `完成${screen.title}`,
      steps: [`打开${screen.title}`, `完成${screen.title}的主要操作`],
      priority: index < 3 ? "must" : "should",
    })),
  };
}

function deriveDelivery(spec: AppSpec): AppSpecDelivery {
  const targets = asRecord(spec.targets);
  const flutter = asRecord(targets.flutter);
  const platforms = Array.isArray(flutter.platforms)
    ? flutter.platforms.filter((item): item is string => typeof item === "string")
    : [];
  const artifacts = new Set<AppSpecDelivery["requiredArtifacts"][number]>([
    "source",
    "preview",
  ]);

  if (flutter.enabled !== false && platforms.includes("web")) artifacts.add("web");
  if (flutter.enabled !== false && platforms.includes("android")) {
    artifacts.add("android_apk");
    artifacts.add("android_aab");
  }
  if (flutter.enabled !== false && platforms.includes("ios")) artifacts.add("ios_app");
  if (asRecord(targets.wechatMiniProgram).enabled === true) {
    artifacts.add("wechat_package");
  }
  if (asRecord(targets.harmony).enabled === true) artifacts.add("harmony_hap");

  const qualityGates = new Set<AppSpecDelivery["qualityGates"][number]>([
    "schema",
    "security",
  ]);
  if (flutter.enabled !== false) qualityGates.add("analyze");
  if (asRecord(targets.wechatMiniProgram).enabled === true) {
    qualityGates.add("compile");
  }
  if (artifacts.size > 2) qualityGates.add("build");

  return {
    requiredArtifacts: [...artifacts],
    acceptanceCriteria: spec.screens.map(
      (screen) => `页面「${screen.title}」可访问并完成主要操作`,
    ),
    qualityGates: [...qualityGates],
  };
}

export function migrateAppSpecV01ToV02(spec: AppSpec): AppSpec {
  if (!/^0\.1\.\d+$/.test(spec.specVersion)) {
    throw new Error(`仅支持从 App Spec v0.1 迁移，收到 ${spec.specVersion}`);
  }
  const migrated = cloneSpec(spec);
  return {
    ...migrated,
    specVersion: CURRENT_APP_SPEC_VERSION,
    requirements: migrated.requirements ?? deriveRequirements(migrated),
    delivery: migrated.delivery ?? deriveDelivery(migrated),
    metadata: {
      ...migrated.metadata,
      migratedFrom: spec.specVersion,
    },
  };
}

export function normalizeAppSpecToCurrent(spec: AppSpec): AppSpec {
  if (/^0\.2\.\d+$/.test(spec.specVersion)) return cloneSpec(spec);
  if (/^0\.1\.\d+$/.test(spec.specVersion)) return migrateAppSpecV01ToV02(spec);
  throw new Error(`不支持的 App Spec 版本：${spec.specVersion}`);
}
