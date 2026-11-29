import { CURRENT_APP_SPEC_VERSION, type AppSpec } from "./types";
import { stripManagedBackendFields } from "./managed-backend";
import { normalizeSpecNavigation } from "./normalize-navigation";
import { normalizeSpecScreens } from "./normalize-screens";
import { normalizeWechatMiniProgramTarget } from "./normalize-wechat-target";

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

/** 用 minimal 模板补齐 LLM 输出中缺失的必填字段 */
export function mergeSpecWithMinimal(
  partial: Record<string, unknown>,
  minimal: AppSpec
): AppSpec {
  const minTargets = asRecord(minimal.targets);
  const minFlutter = asRecord(minTargets.flutter);
  const minHarmony = asRecord(minTargets.harmony);
  const minWechat = asRecord(minTargets.wechatMiniProgram);
  const minBackend = asRecord(minTargets.backend);

  const sanitizedPartial = stripManagedBackendFields(partial) as Record<string, unknown>;
  const targets = asRecord(sanitizedPartial.targets);
  const flutter = asRecord(targets.flutter);
  const harmony = asRecord(targets.harmony);
  const wechat = asRecord(targets.wechatMiniProgram);
  const backend = asRecord(targets.backend);
  const requirements = asRecord(sanitizedPartial.requirements);
  const delivery = asRecord(sanitizedPartial.delivery);

  const screens = normalizeSpecScreens(partial.screens, minimal);
  const navigation = normalizeSpecNavigation(
    screens,
    partial.navigation,
    minimal
  );
  const wechatMiniProgram = normalizeWechatMiniProgramTarget(
    wechat,
    minWechat,
    navigation?.tabs,
    screens,
  );

  return {
    ...minimal,
    ...(partial as Partial<AppSpec>),
    specVersion: CURRENT_APP_SPEC_VERSION,
    appName:
      typeof partial.appName === "string" && /^[a-z][a-z0-9_]*$/.test(partial.appName)
        ? partial.appName.slice(0, 48)
        : minimal.appName,
    displayName:
      typeof partial.displayName === "string" && partial.displayName.trim()
        ? partial.displayName.trim()
        : minimal.displayName,
    targets: {
      ...minTargets,
      ...targets,
      flutter: {
        ...minFlutter,
        ...flutter,
        enabled: flutter.enabled !== false,
        platforms:
          Array.isArray(flutter.platforms) && flutter.platforms.length > 0
            ? flutter.platforms
            : minFlutter.platforms ?? ["ios", "android", "macos", "windows"],
        formFactors:
          Array.isArray(flutter.formFactors) && flutter.formFactors.length > 0
            ? flutter.formFactors
            : minFlutter.formFactors ?? ["phone"]
      },
      harmony: {
        ...minHarmony,
        ...harmony,
        enabled: harmony.enabled !== false,
        formFactors:
          Array.isArray(harmony.formFactors) && harmony.formFactors.length > 0
            ? harmony.formFactors
            : minHarmony.formFactors ?? ["phone", "tablet"]
      },
      wechatMiniProgram,
      backend: {
        ...minBackend,
        ...backend,
        provider:
          typeof backend.provider === "string"
            ? backend.provider
            : minBackend.provider ?? "supabase"
      }
    },
    screens: screens,
    navigation,
    limitations:
      Array.isArray(partial.limitations) && partial.limitations.length > 0
        ? (partial.limitations as string[])
        : minimal.limitations,
    requirements: {
      summary:
        typeof requirements.summary === "string" && requirements.summary.trim()
          ? requirements.summary.trim().slice(0, 500)
          : minimal.requirements?.summary ?? minimal.displayName,
      targetUsers: Array.isArray(requirements.targetUsers)
        ? requirements.targetUsers.filter((item): item is string => typeof item === "string")
        : minimal.requirements?.targetUsers ?? [],
      coreFlows:
        Array.isArray(requirements.coreFlows) && requirements.coreFlows.length > 0
          ? requirements.coreFlows as NonNullable<AppSpec["requirements"]>["coreFlows"]
          : minimal.requirements?.coreFlows ?? [],
    },
    delivery: {
      requiredArtifacts:
        Array.isArray(delivery.requiredArtifacts) && delivery.requiredArtifacts.length > 0
          ? delivery.requiredArtifacts as NonNullable<AppSpec["delivery"]>["requiredArtifacts"]
          : minimal.delivery?.requiredArtifacts ?? ["source", "preview"],
      acceptanceCriteria:
        Array.isArray(delivery.acceptanceCriteria) && delivery.acceptanceCriteria.length > 0
          ? delivery.acceptanceCriteria.filter((item): item is string => typeof item === "string")
          : minimal.delivery?.acceptanceCriteria ?? ["主要页面可访问"],
      qualityGates:
        Array.isArray(delivery.qualityGates) && delivery.qualityGates.length > 0
          ? delivery.qualityGates as NonNullable<AppSpec["delivery"]>["qualityGates"]
          : minimal.delivery?.qualityGates ?? ["schema", "security"],
    },
  };
}
