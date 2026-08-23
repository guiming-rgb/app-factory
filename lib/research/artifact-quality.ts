import type { CodegenTarget } from "@/lib/codegen/format-run-quality";

export type ArtifactQualityCheck = {
  ok: boolean;
  detail: string;
};

export type ArtifactQualityReport = {
  ok: boolean;
  target: CodegenTarget;
  launchPath: ArtifactQualityCheck;
  emptyState: ArtifactQualityCheck;
  privacyPage: ArtifactQualityCheck;
  versionAndMinOs: ArtifactQualityCheck;
  warnings: string[];
  errors: string[];
};

function nameHit(names: string[], re: RegExp): boolean {
  return names.some((n) => re.test(n.replace(/\\/g, "/")));
}

function contentHit(contents: Record<string, string> | undefined, re: RegExp): boolean {
  if (!contents) return false;
  return Object.values(contents).some((text) => re.test(text));
}

function findContent(contents: Record<string, string> | undefined, nameRe: RegExp): string {
  if (!contents) return "";
  for (const [name, text] of Object.entries(contents)) {
    if (nameRe.test(name.replace(/\\/g, "/"))) return text;
  }
  return "";
}

/**
 * 生成物质检：启动路径、空状态、隐私页、版本与最低系统。
 * 缺启动路径视为不能跑（error）；其余记 warning，避免旧产物误杀。
 */
export function assessGeneratedArtifactQuality(input: {
  target: CodegenTarget;
  names: string[];
  contents?: Record<string, string>;
}): ArtifactQualityReport {
  const { target, names, contents } = input;
  const warnings: string[] = [];
  const errors: string[] = [];

  let launchOk = false;
  let launchDetail = "";
  if (target === "flutter") {
    launchOk = nameHit(names, /lib\/main\.dart$/) && nameHit(names, /app_router\.dart|router\//);
    launchDetail = launchOk
      ? "存在 lib/main.dart 与路由"
      : "缺少 Flutter 启动路径（lib/main.dart 或 router）";
  } else if (target === "wechat") {
    launchOk = nameHit(names, /app\.json$/) && nameHit(names, /(^|\/)pages\//);
    launchDetail = launchOk ? "存在 app.json 与 pages/" : "缺少小程序启动路径（app.json / pages）";
  } else {
    launchOk = nameHit(names, /EntryAbility\.ets$/) && nameHit(names, /\/pages\/.+\.ets$/);
    launchDetail = launchOk
      ? "存在 EntryAbility.ets 与 pages/*.ets"
      : "缺少鸿蒙启动路径（EntryAbility / pages）";
  }
  if (!launchOk) errors.push(launchDetail);

  const emptyOk =
    nameHit(names, /empty_state|EmptyState|empty-state/i) ||
    contentHit(contents, /AppEmptyState|EmptyState|暂无数据|空状态/);
  const emptyDetail = emptyOk
    ? "检测到空状态文案或组件"
    : "未检测到空状态（EmptyState / 暂无数据）";
  if (!emptyOk) warnings.push(emptyDetail);

  const privacyOk =
    nameHit(names, /privacy|consent|隐私/i) ||
    contentHit(contents, /隐私政策|隐私同意|ConsentPage|PrivacyPage/);
  const privacyDetail = privacyOk
    ? "检测到隐私/同意页"
    : "未检测到隐私页（privacy / 同意书）";
  if (!privacyOk) warnings.push(privacyDetail);

  let versionOk = false;
  let versionDetail = "未检测到版本或最低系统";
  if (target === "flutter") {
    const pub = findContent(contents, /pubspec\.yaml$/);
    const gradle = findContent(contents, /build\.gradle(\.kts)?$/);
    const hasVersion = /version:\s*\S+/.test(pub) || nameHit(names, /pubspec\.yaml$/);
    const hasMin =
      /sdk:\s*\S+/.test(pub) ||
      /minSdk/.test(gradle) ||
      nameHit(names, /android\/app\/build\.gradle/);
    versionOk = hasVersion && hasMin;
    versionDetail = versionOk
      ? "pubspec 版本与最低 SDK 线索存在"
      : "缺少 pubspec version 或 minSdk/environment.sdk";
  } else if (target === "wechat") {
    const cfg = findContent(contents, /project\.config\.json$/);
    const app = findContent(contents, /app\.json$/);
    versionOk =
      nameHit(names, /project\.config\.json$/) &&
      (/"libVersion"|libVersion|pages/.test(cfg + app) || nameHit(names, /app\.json$/));
    versionDetail = versionOk
      ? "存在 project.config.json / app.json"
      : "缺少小程序版本配置（project.config.json）";
  } else {
    const profile = findContent(contents, /build-profile\.json5$|app\.json5$/);
    versionOk =
      nameHit(names, /build-profile\.json5$|AppScope\/app\.json5$/) &&
      (/versionName|compatibleSdkVersion/.test(profile) ||
        nameHit(names, /build-profile\.json5$/));
    versionDetail = versionOk
      ? "存在 versionName / compatibleSdkVersion 线索"
      : "缺少鸿蒙版本或 compatibleSdkVersion";
  }
  if (!versionOk) warnings.push(versionDetail);

  return {
    ok: errors.length === 0,
    target,
    launchPath: { ok: launchOk, detail: launchDetail },
    emptyState: { ok: emptyOk, detail: emptyDetail },
    privacyPage: { ok: privacyOk, detail: privacyDetail },
    versionAndMinOs: { ok: versionOk, detail: versionDetail },
    warnings,
    errors,
  };
}
