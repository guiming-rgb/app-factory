import fs from "fs/promises";
import path from "path";
import os from "os";

import { countCodegenScreens } from "@/lib/app-spec/resolve-codegen-screens";
import { isTodoAppSpec } from "@/lib/app-spec/detect-todo-app";
import { normalizeSpecForCodegen } from "@/lib/app-spec/entity-presentation";
import { renderGeneratedSupabaseReadme } from "@/lib/app-spec/supabase-readme";
import { validateAppSpec } from "@/lib/app-spec/validate";
import { zipDirectory } from "@/lib/codegen/zip";
import { resolveBackendTarget } from "@/lib/app-spec/backend-target";
import {
  buildHarmonyContext,
  emitGenericHarmonyPages,
  emitHarmonyIndexEts,
  emitHarmonySchemaEts,
  emitHarmonyScreenPage
} from "./emit-entity-pages";
import { emitHarmonyTodoIndexEts } from "./emit-todo";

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

/** 这些工具模块没有调用方，用的 API 也没验证过，接入时再生成 */
const SKIP_FILES = new Set(["OfflineSync.ets", "PushKit.ets", "IAPService.ets", "AnalyticsService.ets"]);

async function copyTemplate(destDir: string): Promise<void> {
  await fs.cp(TEMPLATE_DIR, destDir, {
    recursive: true,
    filter: (source) => !source.endsWith(".mustache") && !SKIP_FILES.has(path.basename(source))
  });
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
  const spec = normalizeSpecForCodegen(validation.spec);
  const bundleName = harmonyBundleName(spec.appName);

  const { detectIndustry } = await import("@/lib/app-spec/industry");
  const industry = detectIndustry(spec as unknown as Record<string, unknown>);

  const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "app-factory-harmony-"));
  const appDir = path.join(outRoot, bundleName);
  await copyTemplate(appDir);
  if (!spec.screens.some((s) => s.type === "chat")) {
    await fs.rm(path.join(appDir, "entry/src/main/ets/runtime/ChatViews.ets"));
  }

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
    renderGeneratedSupabaseReadme(ddl.tableNames, { catalogTables: ddl.catalogTables }),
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

  const pagesDir = path.join(appDir, "entry/src/main/ets/pages");
  await fs.rm(path.join(pagesDir, "industry"), { recursive: true, force: true });

  const context = buildHarmonyContext(spec);
  const generatedDir = path.join(appDir, "entry/src/main/ets/generated");
  await fs.mkdir(generatedDir, { recursive: true });
  await fs.writeFile(path.join(generatedDir, "AppSchema.ets"), emitHarmonySchemaEts(context), "utf8");

  const todoMode = isTodoAppSpec(spec);
  await fs.writeFile(
    path.join(pagesDir, "Index.ets"),
    todoMode ? emitHarmonyTodoIndexEts(spec.displayName) : emitHarmonyIndexEts(context),
    "utf8"
  );

  const routes = ["pages/Index"];
  const tabIds = new Set(context.tabs.map((s) => s.id));
  const routedPages = [
    ...spec.screens.filter((s) => !tabIds.has(s.id)).map((s) => emitHarmonyScreenPage(s, context)),
    ...emitGenericHarmonyPages(context)
  ];
  for (const { component, source } of routedPages) {
    await fs.writeFile(path.join(pagesDir, `${component}.ets`), source, "utf8");
    routes.push(`pages/${component}`);
  }

  const { emitHarmonyLoginPage, emitHarmonyRegisterPage } = await import("./emit-auth");
  await fs.writeFile(path.join(pagesDir, "Login.ets"), emitHarmonyLoginPage(spec.displayName), "utf8");
  await fs.writeFile(path.join(pagesDir, "Register.ets"), emitHarmonyRegisterPage(spec.displayName), "utf8");
  routes.push("pages/Login", "pages/Register");

  await fs.writeFile(
    path.join(appDir, "entry/src/main/resources/base/profile/main_pages.json"),
    JSON.stringify({ src: [...new Set(routes)] }, null, 2) + "\n",
    "utf8"
  );

  return {
    outputDir: appDir,
    appName: spec.appName,
    displayName: spec.displayName,
    bundleName,
    screenCount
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
