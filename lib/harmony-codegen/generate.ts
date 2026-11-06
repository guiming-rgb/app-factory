import fs from "fs/promises";
import path from "path";
import os from "os";

import { countCodegenScreens } from "@/lib/app-spec/resolve-codegen-screens";
import type { AppSpec } from "@/lib/app-spec/types";
import { renderGeneratedSupabaseReadme } from "@/lib/app-spec/supabase-readme";
import { validateAppSpec } from "@/lib/app-spec/validate";
import { resolveCodegenScreens } from "@/lib/app-spec/resolve-codegen-screens";
import { zipDirectory } from "@/lib/codegen/zip";
import { hasPlatformTemplate, renderWidgetTemplate } from "@/lib/codegen/template-renderer";
import {
  buildHarmonyMainPagesJson,
  emitHarmonyPageEts,
  findEntityListScreen,
  harmonyPageComponentName
} from "./emit";
import {
  emitHarmonyEntityDetailEts,
  HARMONY_ENTITY_DETAIL_COMPONENT
} from "./emit-entity-detail";
import { resolveEntityForScreen } from "@/lib/app-spec/entity-scaffold";
import { resolveBackendTarget } from "@/lib/app-spec/backend-target";

const TEMPLATE_DIR = path.join(process.cwd(), "templates", "harmony-minimal");

function harmonyBundleName(appName: string): string {
  const slug = appName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return slug || "app_factory";
}

async function copyTemplate(destDir: string): Promise<void> {
  await fs.cp(TEMPLATE_DIR, destDir, { recursive: true });
}

async function emitHarmonyScreens(
  appDir: string,
  spec: AppSpec,
  industry: string = "generic"
): Promise<number> {
  const screens = resolveCodegenScreens(spec);
  const pagesDir = path.join(appDir, "entry/src/main/ets/pages");

  for (let i = 0; i < screens.length; i++) {
    const screen = screens[i];
    const componentName = harmonyPageComponentName(screen.id, i);
    const filePath = path.join(pagesDir, `${componentName}.ets`);

    // 扩展页面类型路由
    if (screen.type === "dashboard" || screen.type === "card_grid" || screen.type === "calendar" || screen.type === "chart" || screen.type === "kanban" || screen.type === "onboarding" || screen.type === "game" || screen.type === "payment") {
      const ext = await import("./emit-extended");
      let content: string;
      if (screen.type === "dashboard") content = ext.emitHarmonyDashboard(screen, spec);
      else if (screen.type === "card_grid") content = ext.emitHarmonyCardGrid(screen, spec);
      else if (screen.type === "calendar") content = ext.emitHarmonyCalendar(screen, spec);
      else if (screen.type === "chart") content = ext.emitHarmonyChart(screen);
      else if (screen.type === "kanban") content = ext.emitHarmonyKanban(screen);
      else if (screen.type === "onboarding") content = ext.emitHarmonyOnboarding(screen);
      else if (screen.type === "game") content = ext.emitHarmonyGame();
      else content = ext.emitHarmonyPayment();
      await fs.writeFile(filePath, content, "utf8");
    } else {
      // P3-P2: Mustache 优先 — 有行业模板时走渲染，否则 fallback 裸字符串
      const hasMustache =
        industry !== "generic" &&
        (await hasPlatformTemplate("harmony-ets", industry));
      if (hasMustache) {
        const ctx = { industry, displayName: spec.displayName, tableName: screen.entity || "items", primaryColor: "#0D9488", titleField: "title", primaryKey: "id", hasImage: false, screenTitle: screen.title };
        try {
          const rendered = await renderWidgetTemplate(`${industry}_ets`, ctx as any);
          await fs.writeFile(filePath, rendered, "utf8");
        } catch (err) {
          console.warn(
            `[harmony-codegen] Mustache 渲染失败 (industry=${industry}, screen=${screen.id}):`,
            err
          );
          throw err;
        }
      } else {
        await fs.writeFile(filePath, emitHarmonyPageEts(screen, componentName, { entry: true, spec }), "utf8");
      }
    }
  }

  const mainPagesPath = path.join(
    appDir,
    "entry/src/main/resources/base/profile/main_pages.json"
  );
  await fs.writeFile(mainPagesPath, buildHarmonyMainPagesJson(spec), "utf8");

  return screens.length;
}

export type HarmonyCodegenResult = {
  outputDir: string;
  appName: string;
  displayName: string;
  bundleName: string;
  screenCount: number;
};

export async function generateHarmonyProject(
  specInput: unknown
): Promise<HarmonyCodegenResult> {
  const validation = validateAppSpec(specInput);
  if (!validation.ok) {
    throw new Error(`App Spec 校验失败：${validation.errors.join("; ")}`);
  }
  const spec = validation.spec;
  const bundleName = harmonyBundleName(spec.appName);

  const { detectIndustry } = await import("@/lib/app-spec/industry");
  const industry = detectIndustry(spec as unknown as Record<string, unknown>);

  const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "app-factory-harmony-"));
  const appDir = path.join(outRoot, bundleName);
  await copyTemplate(appDir);

  const { emitHarmonyIndustryServicesEts } = await import("./emit-industry-services");
  const servicesDir = path.join(appDir, "entry/src/main/ets/services");
  await fs.mkdir(servicesDir, { recursive: true });
  await fs.writeFile(
    path.join(servicesDir, "IndustryServices.ets"),
    emitHarmonyIndustryServicesEts(industry),
    "utf8"
  );

  await fs.writeFile(
    path.join(appDir, "industry.json"),
    JSON.stringify({ industry, servicesModule: "entry/src/main/ets/services/IndustryServices.ets" }, null, 2) + "\n",
    "utf8"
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
    renderGeneratedSupabaseReadme(ddl.tableNames),
    "utf8"
  );

  const limitations = spec.limitations?.length
    ? spec.limitations.map((l) => `- ${l}`).join("\n")
    : "- （无）";
  const screenCount = countCodegenScreens(spec);
  const backendTarget = resolveBackendTarget(spec);
  const sbUrl = backendTarget.connection?.url || "";
  const sbKey = backendTarget.connection?.anonKey || "";
  const supabaseNote =
    sbUrl && sbKey
      ? "- Supabase：已注入项目级 URL/anon key（DevEco 需网络与表 RLS）\n"
      : "- Supabase：项目尚未配置独立后端，生成物不会连接工厂数据库\n";

  await fs.writeFile(
    path.join(appDir, "LIMITATIONS.md"),
    `# Harmony 生成说明\n\n- displayName: ${spec.displayName}\n- bundleName: ${bundleName}\n- screens: ${screenCount}\n- generatedAt: ${new Date().toISOString()}\n${supabaseNote}\n## 在鸿蒙系统上运行\n\n1. 用 DevEco Studio 打开本工程根目录（含 entry、AppScope）\n2. 连接鸿蒙手机或启动鸿蒙模拟器\n3. 点击 Run 安装到设备\n4. 需网络时确认设备可访问 Supabase（工厂已注入常量时直连 REST）\n\n## limitations\n\n${limitations}\n`,
    "utf8"
  );

  const appScopePath = path.join(appDir, "AppScope", "app.json5");
  let appScope = await fs.readFile(appScopePath, "utf8");
  appScope = appScope.replace(
    /"bundleName":\s*"[^"]*"/,
    `"bundleName": "com.appfactory.${bundleName}"`
  );
  appScope = appScope.replace(
    /"label":\s*"\$string:app_name"/,
    `"label": "${spec.displayName.replace(/"/g, '\\"')}"`
  );
  await fs.writeFile(appScopePath, appScope, "utf8");

  // 注入 Supabase 配置
  const supabaseConfigPath = path.join(appDir, "entry/src/main/ets/utils/SupabaseConfig.ets");
  let supabaseConfig = await fs.readFile(supabaseConfigPath, "utf8");
  supabaseConfig = supabaseConfig
    .replace("__SUPABASE_URL__", sbUrl || "")
    .replace("__SUPABASE_ANON_KEY__", sbKey || "");
  await fs.writeFile(supabaseConfigPath, supabaseConfig, "utf8");

  // 替换 Index.ets 模板占位符
  const indexPath = path.join(appDir, "entry/src/main/ets/pages/Index.ets");
  let indexContent = await fs.readFile(indexPath, "utf8");
  indexContent = indexContent.replace(/__DISPLAY_NAME__/g, spec.displayName);
  await fs.writeFile(indexPath, indexContent, "utf8");

  const emitted = await emitHarmonyScreens(appDir, spec, industry);

  const listScreen = findEntityListScreen(spec);
  if (listScreen) {
    const entity = resolveEntityForScreen(spec, listScreen);
    if (entity) {
      const pagesDir = path.join(appDir, "entry/src/main/ets/pages");
      await fs.writeFile(
        path.join(pagesDir, `${HARMONY_ENTITY_DETAIL_COMPONENT}.ets`),
        emitHarmonyEntityDetailEts(entity),
        "utf8"
      );
    }
  }

  // Auth 页面
  const { emitHarmonyLoginPage, emitHarmonyRegisterPage } = await import("./emit-auth");
  const pagesDir = path.join(appDir, "entry/src/main/ets/pages");
  await fs.writeFile(
    path.join(pagesDir, "Login.ets"),
    emitHarmonyLoginPage(spec.displayName),
    "utf8"
  );
  await fs.writeFile(
    path.join(pagesDir, "Register.ets"),
    emitHarmonyRegisterPage(spec.displayName),
    "utf8"
  );

  // Form 页面（为 form 类型的 screen 生成）
  const formScreens = spec.screens.filter((s) => s.type === "form");
  for (const screen of formScreens) {
    const { emitHarmonyFormPage } = await import("./emit-form");
    const componentName = harmonyPageComponentName(screen.id, formScreens.indexOf(screen) + 100);
    await fs.writeFile(
      path.join(pagesDir, `${componentName}.ets`),
      emitHarmonyFormPage(screen, spec, componentName),
      "utf8"
    );
  }

  // 更新 main_pages.json（添加 auth 和 form 页面）
  const mainPagesPath = path.join(appDir, "entry/src/main/resources/base/profile/main_pages.json");
  const existingPages = JSON.parse(await fs.readFile(mainPagesPath, "utf8")) as { src: string[] };
  const extraRoutes = ["pages/Login", "pages/Register"];
  for (const screen of formScreens) {
    const componentName = harmonyPageComponentName(screen.id, formScreens.indexOf(screen) + 100);
    extraRoutes.push(`pages/${componentName}`);
  }
  for (const route of extraRoutes) {
    if (!existingPages.src.includes(route)) {
      existingPages.src.push(route);
    }
  }
  const { closeHarmonyPageLinks } = await import("./close-page-links");
  const linkedTables = await closeHarmonyPageLinks({
    pagesDir,
    registered: existingPages.src,
    spec,
    industry
  });
  await fs.writeFile(mainPagesPath, JSON.stringify(existingPages, null, 2) + "\n", "utf8");
  if (linkedTables.length > 0) {
    await fs.writeFile(
      path.join(sqlDir, "002_linked_pages.sql"),
      generateCreateTableDDL({ ...spec, entities: linkedTables }).fullSql,
      "utf8"
    );
  }

  return {
    outputDir: appDir,
    appName: spec.appName,
    displayName: spec.displayName,
    bundleName,
    screenCount: emitted
  };
}

export async function generateHarmonyZip(specInput: unknown): Promise<{
  buffer: Buffer;
  fileName: string;
  displayName: string;
}> {
  const { outputDir, appName, displayName, bundleName } =
    await generateHarmonyProject(specInput);
  try {
    const buffer = await zipDirectory(outputDir);
    return {
      buffer,
      fileName: `${bundleName || appName}-harmony.zip`,
      displayName
    };
  } finally {
    await fs.rm(path.dirname(outputDir), { recursive: true, force: true });
  }
}
