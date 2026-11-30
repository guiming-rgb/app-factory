import fs from "fs/promises";
import path from "path";
import os from "os";

import type { AppSpec } from "@/lib/app-spec/types";
import { renderGeneratedSupabaseReadme } from "@/lib/app-spec/supabase-readme";
import { validateAppSpec } from "@/lib/app-spec/validate";
import {
  formatBackendTargetMarkdown,
  resolveBackendTarget
} from "@/lib/app-spec/backend-target";
import { isTodoAppSpec } from "@/lib/app-spec/detect-todo-app";
import { normalizeSpecForCodegen } from "@/lib/app-spec/entity-presentation";
import {
  emitAppRouterDart,
  pageWidgetRef,
  patchAppTitle,
  patchPubspecName,
  patchWebIndexHtml,
  patchWebManifestJson,
  resolveTabScreens
} from "./dart-emit";
import {
  buildPageContext,
  emitAppMenuDart,
  emitAppSchemaDart,
  emitCalendarPage,
  emitChartPage,
  emitChatPage,
  emitCheckoutPage,
  emitCustomFeaturesDart,
  emitDashboardPage,
  emitEntityDetailPage,
  emitEntityFormPage,
  emitEntityListPage,
  emitKanbanPage,
  emitSwipePage,
  emitWeatherTodayPage,
  usesVideoPlayer
} from "./emit-entity-pages";
import { applyFlutterPageClassName, flutterPageFileName } from "./screen-page-names";
import { emitTodoListPageDart } from "./emit-todo";
import { emitFlutterLoginPage, emitFlutterRegisterPage } from "./emit-auth";
import { emitPolishedWidgetsDart } from "./emit-polished-widgets";
import { emitFlutterMapPage, emitFlutterMapListPage } from "./emit-map";
import {
  emitFlutterWebRTCCallPage,
  emitFlutterBLEScannerPage,
  emitFlutterGamePage,
  emitFlutterARPage
} from "./emit-advanced";
import {
  emitFlutterHealthDashboard,
  emitFlutterMedicalBLEDevice,
  emitFlutterMedicationReminder,
  emitFlutterHIPAACompliance
} from "./emit-medical";
import {
  emitFlutterOBD2Diagnostic,
  emitFlutterCarDashboard,
  emitFlutterTripLogger,
  emitFlutterCarPlayScaffold
} from "./emit-automotive";
import {
  emitFlutterBankingPayment,
  emitFlutterInsuranceClaims,
  emitFlutterKYCVerification
} from "./emit-fintech";
import {
  emitFlutterConsentPage,
  emitFlutterComplianceHubPage,
  shouldGenerateCompliancePages
} from "./emit-compliance";
import { getComplianceFlags } from "@/lib/compliance-flags";
import {
  ensureFlutterPlatformFolders,
  resolveFlutterPlatforms
} from "./ensure-flutter-platforms";
import { attachDesktopReleases } from "./attach-desktop-releases";
import { zipDirectory } from "./zip";

const TEMPLATE_DIR = path.join(
  process.cwd(),
  "templates",
  "flutter-minimal"
);

const SKIP_DIR_NAMES = new Set([
  ".dart_tool",
  ".idea",
  "build",
  ".git",
  "Pods",
  ".gradle"
]);

/** 这些模块没有调用方，还 import 了 pubspec 没声明的包。接入时再连依赖一起生成 */
const SKIP_REL_PATHS = [
  path.join("lib", "core", "push"),
  path.join("lib", "core", "offline"),
  path.join("lib", "core", "analytics"),
];

function shouldSkipCopy(relPath: string): boolean {
  // 生成源、IDE 工程文件和 flutter 工具缓存都不是产物
  if (/\.(mustache|iml)$|(^|\/)(\.DS_Store|\.flutter-plugins(-dependencies)?)$/.test(relPath)) {
    return true;
  }
  if (SKIP_REL_PATHS.includes(relPath)) return true;
  const parts = relPath.split(path.sep);
  return parts.some((p) => SKIP_DIR_NAMES.has(p));
}

async function copyTemplate(destDir: string): Promise<void> {
  async function walk(src: string, dest: string, base: string) {
    const entries = await fs.readdir(src, { withFileTypes: true });
    await fs.mkdir(dest, { recursive: true });
    for (const ent of entries) {
      const rel = path.join(base, ent.name);
      if (shouldSkipCopy(rel)) continue;
      const from = path.join(src, ent.name);
      const to = path.join(dest, ent.name);
      if (ent.isDirectory()) {
        await walk(from, to, rel);
      } else if (ent.isFile()) {
        await fs.copyFile(from, to);
      }
    }
  }
  await walk(TEMPLATE_DIR, destDir, "");
}

export type FlutterCodegenResult = {
  outputDir: string;
  appName: string;
  displayName: string;
};

export async function generateFlutterProject(
  specInput: unknown,
  options?: { keepOutput?: boolean }
): Promise<FlutterCodegenResult> {
  const validation = validateAppSpec(specInput);
  if (!validation.ok) {
    throw new Error(`App Spec 校验失败：${validation.errors.join("; ")}`);
  }
  const spec = normalizeSpecForCodegen(validation.spec);

  const outRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), `app-factory-flutter-`)
  );
  const appDir = path.join(outRoot, spec.appName);
  await copyTemplate(appDir);

  // 行业「真模板」注入 — 检测行业类型 → 拷贝专属 models/services/pages/widgets
  const { detectIndustry } = await import("./emit-industry");
  const industry = detectIndustry(spec as unknown as Record<string, unknown>);
  if (industry !== "generic") {
    const { copyIndustryTemplate } = await import("./copy-industry-template");
    const { copied } = await copyIndustryTemplate(appDir, industry);
    if (copied > 0) console.log(`[generateFlutterProject] 注入 ${industry} 行业模板 (${copied} 文件)`);

    const { getIndustryWidgetsDart } = await import("./emit-industry");
    const widgetsDart = await getIndustryWidgetsDart(industry, spec);
    if (widgetsDart) {
      const widgetDir = path.join(appDir, "lib", "features", industry, "widgets");
      await fs.mkdir(widgetDir, { recursive: true });
      await fs.writeFile(
        path.join(widgetDir, `${industry}_widgets.dart`),
        widgetsDart,
        "utf8"
      );
    }
  }

  const flutterPlatforms = resolveFlutterPlatforms(spec);
  const platformEnsure = await ensureFlutterPlatformFolders(
    appDir,
    flutterPlatforms
  );

  await fs.writeFile(
    path.join(appDir, "app_spec.json"),
    JSON.stringify(spec, null, 2),
    "utf8"
  );

  // P1: 生成 Supabase 建表 SQL
  const { generateCreateTableDDL } = await import("@/lib/app-spec/generate-ddl");
  const ddl = generateCreateTableDDL(spec);
  const sqlDir = path.join(appDir, "supabase", "migrations");
  await fs.mkdir(sqlDir, { recursive: true });
  await fs.writeFile(
    path.join(sqlDir, "001_create_tables.sql"),
    ddl.fullSql,
    "utf8"
  );
  await fs.writeFile(
    path.join(appDir, "supabase", "README.md"),
    renderGeneratedSupabaseReadme(ddl.tableNames, { includeCli: true, catalogTables: ddl.catalogTables }),
    "utf8"
  );

  const limitations = spec.limitations?.length
    ? spec.limitations.map((l) => `- ${l}`).join("\n")
    : "- （无）";
  const desktopNote = platformEnsure.ok
    ? `- Flutter 平台: ${flutterPlatforms.join(", ")}（含 macOS / Windows 桌面）\n- macOS 运行: \`flutter run -d macos\`（需 Mac + Xcode）\n- Windows 运行: \`flutter run -d windows\`（需 Windows + Visual Studio 桌面开发）\n`
    : `- Flutter 平台: ${flutterPlatforms.join(", ")}（桌面目录生成: ${platformEnsure.message ?? "未完成"}，可在工程根目录执行 \`flutter create . --platforms=macos,windows\`）\n`;

  await fs.writeFile(
    path.join(appDir, "LIMITATIONS.md"),
    `# 生成说明\n\n- displayName: ${spec.displayName}\n- sourceProjectId: ${spec.sourceProjectId ?? "—"}\n- generatedAt: ${new Date().toISOString()}\n${desktopNote}\n## limitations\n\n${limitations}\n`,
    "utf8"
  );

  const backendTarget = resolveBackendTarget(spec);
  if (backendTarget.connection) {
    const envPath = path.join(appDir, "lib/core/config/env.dart");
    await fs.writeFile(
      envPath,
      `/// 项目级 Supabase 配置；仍可用 --dart-define 覆盖。
class Env {
  static const supabaseUrl = String.fromEnvironment(
    "SUPABASE_URL",
    defaultValue: ${JSON.stringify(backendTarget.connection.url)},
  );

  static const supabaseAnonKey = String.fromEnvironment(
    "SUPABASE_ANON_KEY",
    defaultValue: ${JSON.stringify(backendTarget.connection.anonKey)},
  );

  static bool get hasSupabase =>
      supabaseUrl.isNotEmpty && supabaseAnonKey.isNotEmpty;
}
`,
      "utf8",
    );
  }
  await fs.writeFile(
    path.join(appDir, "BACKEND.md"),
    formatBackendTargetMarkdown(spec, backendTarget),
    "utf8"
  );

  const pubspecPath = path.join(appDir, "pubspec.yaml");
  let pubspecContent = patchPubspecName(
    await fs.readFile(pubspecPath, "utf8"),
    spec.appName,
    spec.displayName
  );
  // 动态依赖注入（根据 screen type 添加所需 package）
  const screenTypes = new Set(spec.screens.map((s) => s.type));
  const extraDeps: string[] = [];
  if (isTodoAppSpec(spec) && !pubspecContent.includes("shared_preferences:")) {
    extraDeps.push("  shared_preferences: ^2.5.3");
  }
  if (screenTypes.has("map")) {
    if (!pubspecContent.includes("flutter_map:")) extraDeps.push("  flutter_map: ^7.0.2");
    if (!pubspecContent.includes("latlong2:")) extraDeps.push("  latlong2: ^0.9.1");
    if (!pubspecContent.includes("geolocator:")) extraDeps.push("  geolocator: ^13.0.2");
  }
  if (screenTypes.has("chat")) {
    // Supabase Realtime 已包含在 supabase_flutter 中
  }
  if (screenTypes.has("call")) {
    if (!pubspecContent.includes("flutter_webrtc:")) extraDeps.push("  flutter_webrtc: ^0.12.0");
  }
  if (screenTypes.has("iot")) {
    if (!pubspecContent.includes("flutter_blue_plus:")) extraDeps.push("  flutter_blue_plus: ^1.35.2");
  }
  if (spec.entities?.some((e) => /video/i.test(String((e as { name?: unknown }).name)))) {
    if (!pubspecContent.includes("video_player:")) extraDeps.push("  video_player: ^2.9.2");
  }
  if (screenTypes.has("game") || industry === "game") {
    if (!pubspecContent.includes("flame:")) extraDeps.push("  flame: ^1.22.0");
  }
  if (screenTypes.has("payment")) {
    // Stripe: 需要 flutter_stripe 但通常由服务端驱动
  }
  if (screenTypes.has("medical")) {
    if (!pubspecContent.includes("health:")) extraDeps.push("  health: ^12.2.0");
  }
  if (screenTypes.has("banking") || screenTypes.has("insurance") || screenTypes.has("kyc")) {
    if (!pubspecContent.includes("flutter_stripe:")) extraDeps.push("  flutter_stripe: ^11.3.0");
  }
  if (extraDeps.length > 0) {
    pubspecContent = pubspecContent.replace(
      /dependencies:\n/,
      `dependencies:\n${extraDeps.join("\n")}\n`
    );
  }
  await fs.writeFile(pubspecPath, pubspecContent, "utf8");
  if (extraDeps.length > 0) {
    // 动态注入了额外依赖时，移除基础模板锁文件，避免 --enforce-lockfile 误报不匹配
    await fs.rm(path.join(appDir, "pubspec.lock"), { force: true });
  }

  // App.dart 主题定制延迟到页面生成后统一处理（含 displayName 和 主题色）

  const todoMode = isTodoAppSpec(spec);
  if (todoMode) {
    const todoDir = path.join(
      appDir,
      "lib",
      "features",
      "todo_list",
      "presentation"
    );
    await fs.mkdir(todoDir, { recursive: true });
    await fs.writeFile(
      path.join(todoDir, "todo_list_page.dart"),
      emitTodoListPageDart(spec.displayName),
      "utf8"
    );
  }

  const generatedPagesDir = path.join(appDir, "lib", "generated", "pages");
  await fs.mkdir(generatedPagesDir, { recursive: true });

  const pageContext = buildPageContext(spec);
  if (!usesVideoPlayer(pageContext)) {
    await fs.rm(path.join(appDir, "lib", "core", "entity", "entity_video_box.dart"), { force: true });
  }
  await fs.writeFile(
    path.join(appDir, "lib", "generated", "app_schema.dart"),
    emitAppSchemaDart(pageContext),
    "utf8"
  );
  await fs.writeFile(
    path.join(appDir, "lib", "generated", "custom_features.dart"),
    emitCustomFeaturesDart(),
    "utf8"
  );
  await fs.writeFile(
    path.join(appDir, "lib", "generated", "app_menu.dart"),
    emitAppMenuDart(pageContext),
    "utf8"
  );

  // 替换标准 Flutter Web 入口标题与描述（保证原样生成物可直接 flutter build web）
  const webDescription = `${spec.displayName} — App 生产工厂生成`;
  const webIndexPath = path.join(appDir, "web", "index.html");
  try {
    const rawHtml = await fs.readFile(webIndexPath, "utf8");
    await fs.writeFile(
      webIndexPath,
      patchWebIndexHtml(rawHtml, spec.displayName, webDescription),
      "utf8"
    );
  } catch {
    /* 模板未含 web/index.html 时跳过 */
  }
  const webManifestPath = path.join(appDir, "web", "manifest.json");
  try {
    const rawManifest = await fs.readFile(webManifestPath, "utf8");
    await fs.writeFile(
      webManifestPath,
      patchWebManifestJson(rawManifest, spec.displayName, webDescription),
      "utf8"
    );
  } catch {
    /* 模板未含 web/manifest.json 时跳过 */
  }

  const { emitAppFlowTestDart } = await import("./emit-flow-test");
  await fs.writeFile(
    path.join(appDir, "test", "app_flow_test.dart"),
    emitAppFlowTestDart(spec, pageContext),
    "utf8"
  );

  type PageEmitter = (screen: AppSpec["screens"][number]) => string | Promise<string>;

  const emitGame: PageEmitter = async (s) => {
    if (industry === "game") {
      const { emitFlutterIndustryGamePage } = await import("./emit-industry-pages");
      return emitFlutterIndustryGamePage(s, spec);
    }
    return emitFlutterGamePage(spec.displayName);
  };

  const pageEmitters: Record<string, PageEmitter> = {
    list: (s) => emitEntityListPage(s, pageContext),
    card_grid: (s) => emitEntityListPage(s, pageContext),
    detail: (s) => emitEntityDetailPage(s, pageContext),
    form: (s) => emitEntityFormPage(s, pageContext),
    dashboard: (s) => industry === "weather" ? emitWeatherTodayPage(s, pageContext) : emitDashboardPage(s, pageContext),
    tabRoot: (s) => emitDashboardPage(s, pageContext),
    placeholder: (s) => emitDashboardPage(s, pageContext),
    chart: (s) => emitChartPage(s, pageContext),
    calendar: (s) => emitCalendarPage(s, pageContext),
    kanban: (s) => emitKanbanPage(s, pageContext),
    swipe: (s) => emitSwipePage(s, pageContext),
    chat: (s) => emitChatPage(s),
    payment: (s) => emitCheckoutPage(s, pageContext),
    game: emitGame,
    onboarding: async (s) => (await import("./emit-extended")).emitFlutterOnboardingPage(s, spec),
    map: (s) => emitFlutterMapPage(s, spec),
    call: () => emitFlutterWebRTCCallPage(),
    iot: () => emitFlutterBLEScannerPage(),
    ar: () => emitFlutterARPage(),
    medical: () => emitFlutterHealthDashboard(spec.displayName),
    automotive: () => emitFlutterCarDashboard(),
    banking: () => emitFlutterBankingPayment(),
    insurance: () => emitFlutterInsuranceClaims(),
    kyc: () => emitFlutterKYCVerification()
  };

  for (const screen of spec.screens) {
    const ref = pageWidgetRef(screen, { spec });
    if (!ref.needsGenerated) continue;
    const emit = pageEmitters[screen.type];
    if (!emit) throw new Error(`屏幕类型没有生成器：${screen.type}`);
    const content = applyFlutterPageClassName(await emit(screen), screen);
    await fs.writeFile(path.join(generatedPagesDir, flutterPageFileName(screen)), content, "utf8");
  }

  // Auth 页面
  const authDir = path.join(appDir, "lib", "features", "auth", "presentation");
  await fs.mkdir(authDir, { recursive: true });
  await fs.writeFile(
    path.join(authDir, "login_page.dart"),
    emitFlutterLoginPage(spec.displayName),
    "utf8"
  );
  await fs.writeFile(
    path.join(authDir, "register_page.dart"),
    emitFlutterRegisterPage(spec.displayName),
    "utf8"
  );

  // 主题系统（15 套预设 + 完整设计 Token）
  const { resolveTheme, emitFlutterTheme } = await import("./emit-theme");
  const theme = resolveTheme(spec.layoutRules as Record<string, unknown> | undefined);
  const themeDir = path.join(appDir, "lib", "core", "theme");
  await fs.mkdir(themeDir, { recursive: true });
  await fs.writeFile(path.join(themeDir, "app_theme.dart"), emitFlutterTheme(theme), "utf8");

  // 更新 app.dart 显示名称（模板已使用主题系统）
  const appDartFilePath = path.join(appDir, "lib", "app.dart");
  let appDartContent = await fs.readFile(appDartFilePath, "utf8");
  appDartContent = patchAppTitle(appDartContent, spec.displayName);
  // i18n 多语言 (P1)
  const { resolveLocale, emitFlutterI18nDart } = await import("./emit-i18n");
  const locale = resolveLocale(spec);
  const i18nDir = path.join(appDir, "lib", "core", "i18n");
  await fs.mkdir(i18nDir, { recursive: true });
  await fs.writeFile(path.join(i18nDir, "app_strings.dart"), emitFlutterI18nDart(locale), "utf8");

  // 精美组件库
  const widgetsDir = path.join(appDir, "lib", "core", "widgets");
  await fs.writeFile(path.join(widgetsDir, "polished_widgets.dart"), emitPolishedWidgetsDart(), "utf8");

  // 隐私政策页面（市场合规）
  const privacyDir = path.join(appDir, "lib", "features", "privacy", "presentation");
  await fs.mkdir(privacyDir, { recursive: true });
  await fs.writeFile(path.join(privacyDir, "privacy_page.dart"), generatePrivacyPage(spec.displayName), "utf8");

  // 合规页面生成（条件性，根据 complianceFlags）
  const complianceFlags = getComplianceFlags(spec as Record<string, unknown> as { complianceFlags?: Record<string, unknown> });
  const complianceRoutes: Array<{ route: string; widget: string; importPath: string }> = [];
  if (shouldGenerateCompliancePages(complianceFlags)) {
    const complianceDir = path.join(appDir, "lib", "features", "compliance", "presentation");
    await fs.mkdir(complianceDir, { recursive: true });

    // 用户同意书（首次启动展示）
    if (complianceFlags.requiresConsentScreen) {
      await fs.writeFile(
        path.join(complianceDir, "consent_page.dart"),
        emitFlutterConsentPage(spec.displayName, complianceFlags as Record<string, unknown>),
        "utf8"
      );
      complianceRoutes.push({
        route: "/consent",
        widget: "ConsentPage",
        importPath: "../features/compliance/presentation/consent_page.dart"
      });
    }

    // 合规信息中心
    await fs.writeFile(
      path.join(complianceDir, "compliance_hub_page.dart"),
      emitFlutterComplianceHubPage(spec.displayName, complianceFlags as Record<string, unknown>),
      "utf8"
    );
    complianceRoutes.push({
      route: "/compliance",
      widget: "ComplianceHubPage",
      importPath: "../features/compliance/presentation/compliance_hub_page.dart"
    });
  }

  await fs.writeFile(appDartFilePath, appDartContent, "utf8");

  const routerPath = path.join(appDir, "lib", "router", "app_router.dart");
  await fs.writeFile(
    routerPath,
    emitAppRouterDart(spec, complianceRoutes.length > 0 ? complianceRoutes : undefined),
    "utf8"
  );

  // 技能代码片段注入 (P1-2)
  try {
    const { getCodegenSnippetsForProject, applySnippetsToFiles } = await import("@/lib/skills/codegen-injection");
    const snippets = await getCodegenSnippetsForProject("flutter");
    if (snippets.length > 0) {
      const files = new Map<string, string>();
      // 读取 pubspec.yaml
      files.set("pubspec.yaml", await fs.readFile(path.join(appDir, "pubspec.yaml"), "utf8"));
      const merged = applySnippetsToFiles(files, snippets);
      if (merged.has("pubspec.yaml")) {
        await fs.writeFile(path.join(appDir, "pubspec.yaml"), merged.get("pubspec.yaml")!, "utf8");
        await fs.rm(path.join(appDir, "pubspec.lock"), { force: true });
      }
      // 页面/组件片段写为新文件（A-01：严格白名单校验 snippet.marker，防路径穿越或覆盖非 .dart 工程配置）
      const safeSnippetMarkerRe = /^[a-z][a-z0-9_]{1,40}\.dart$/;
      const resolvedPagesDir = path.resolve(generatedPagesDir);
      for (const [name, content] of merged) {
        if (name === "pubspec.yaml") continue;
        if (!safeSnippetMarkerRe.test(name)) {
          console.warn(`[generateFlutterProject] 拒绝非法 skill snippet 文件名: ${name}`);
          continue;
        }
        const targetFile = path.resolve(resolvedPagesDir, name);
        if (!targetFile.startsWith(resolvedPagesDir + path.sep)) {
          console.warn(`[generateFlutterProject] 拒绝越界 skill snippet 路径: ${name}`);
          continue;
        }
        await fs.writeFile(targetFile, content, "utf8");
      }
    }
  } catch (e) {
    console.warn("[generateFlutterProject] skill snippets skipped:", e);
  }

  if (!options?.keepOutput) {
    // 调用方负责清理；默认保留供 zip/API 使用
  }

  return {
    outputDir: appDir,
    appName: spec.appName,
    displayName: spec.displayName
  };
}

export async function generateFlutterZip(specInput: unknown): Promise<{
  buffer: Buffer;
  fileName: string;
  displayName: string;
}> {
  const { outputDir, appName, displayName } =
    await generateFlutterProject(specInput);
  try {
    await attachDesktopReleases({ appDir: outputDir, appName });
    const buffer = await zipDirectory(outputDir);
    return {
      buffer,
      fileName: `${appName}-flutter.zip`,
      displayName
    };
  } finally {
    await fs.rm(path.dirname(outputDir), { recursive: true, force: true });
  }
}

/** 从 spec.layoutRules 或 metadata 解析主题色 */
function resolveThemeColor(spec: AppSpec): string {
  const layoutRules = (spec.layoutRules ?? {}) as Record<string, unknown>;
  const metadata = (spec.metadata ?? {}) as Record<string, unknown>;
  const color = (layoutRules.primaryColor || metadata.themeColor) as string | undefined;
  if (color && /^[0-9a-fA-F]{6}$/.test(color)) {
    return `const Color(0xFF${color})`;
  }
  // 预设映射
  const themes: Record<string, string> = {
    blue: "Colors.blue",
    green: "Colors.green",
    red: "Colors.red",
    orange: "Colors.orange",
    purple: "Colors.purple",
    pink: "Colors.pink",
    indigo: "Colors.indigo",
    cyan: "Colors.cyan",
    amber: "Colors.amber",
    teal: "Colors.teal",
  };
  const themeName = (layoutRules.theme || metadata.theme || "teal") as string;
  return themes[themeName] ?? "Colors.teal";
}

/** 隐私政策页面（市场合规） */
function generatePrivacyPage(displayName: string): string {
  const name = displayName.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `import "package:flutter/material.dart";

class PrivacyPage extends StatelessWidget {
  const PrivacyPage({super.key});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text("隐私政策")),
      body: ListView(padding: const EdgeInsets.all(24), children: [
        const Icon(Icons.shield, size: 48, color: Colors.teal),
        const SizedBox(height: 16),
        Text("${name} 隐私政策", style: Theme.of(context).textTheme.headlineSmall?.copyWith(fontWeight: FontWeight.bold)),
        const SizedBox(height: 16),
        _section("1. 信息收集", "我们仅收集您主动提供的必要信息，包括邮箱地址（用于账号注册）和应用使用数据（用于改进服务）。"),
        _section("2. 数据存储", "您的数据存储在 Supabase 云数据库中，采用行级安全（RLS）策略进行隔离保护。数据传输全程加密。"),
        _section("3. 数据使用", "您的数据仅用于提供应用核心功能，不会出售或分享给第三方。"),
        _section("4. 数据删除", "您可以在\\"我的\\"页随时删除全部数据，删除后不可恢复。"),
        _section("5. 合规声明", "本应用遵循 GDPR（欧盟通用数据保护条例）和《个人信息保护法》的相关规定。"),
      ]),
    );
  }

  Widget _section(String title, String body) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 16),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text(title, style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 15)),
        const SizedBox(height: 4),
        Text(body, style: const TextStyle(color: Colors.black87, height: 1.6)),
      ]),
    );
  }
}
`;
}

// ═══════════════════════════════════════════════════════════════════
// Sandbox helpers (moved from lib/sandbox/flutter.ts to break cycle)
// ═══════════════════════════════════════════════════════════════════

export async function loadSpecFromFile(
  specPath: string = "docs/schemas/examples/valid-minimal.json"
): Promise<import("@/lib/app-spec/types").AppSpec> {
  const fs = await import("fs/promises");
  const pathModule = await import("path");
  const { validateAppSpec } = await import("@/lib/app-spec/validate");
  const fullPath = pathModule.join(process.cwd(), specPath);
  const spec = JSON.parse(await fs.readFile(fullPath, "utf8"));
  const validation = validateAppSpec(spec);
  if (!validation.ok) {
    throw new Error(`Spec invalid: ${validation.errors.join("; ")}`);
  }
  return validation.spec;
}

export async function prepareSandboxOutput(options: {
  specPath?: string;
  outDir: string;
}): Promise<{ outDir: string; appName: string }> {
  const spec = await loadSpecFromFile(options.specPath);
  const outDir = options.outDir;
  const fs = await import("fs/promises");
  const pathModule = await import("path");
  await fs.rm(outDir, { recursive: true, force: true }).catch((err) => console.warn("[generate] sandbox cleanup failed:", err));
  const { outputDir, appName } = await generateFlutterProject(spec);
  await fs.cp(outputDir, outDir, { recursive: true });
  await fs.rm(pathModule.dirname(outputDir), { recursive: true, force: true });
  return { outDir, appName };
}
