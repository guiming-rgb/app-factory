import fs from "fs/promises";
import path from "path";
import os from "os";

import type { AppSpec, AppSpecScreen } from "@/lib/app-spec/types";
import { validateAppSpec } from "@/lib/app-spec/validate";
import { renderGeneratedSupabaseReadme } from "@/lib/app-spec/supabase-readme";
import {
  formatBackendTargetMarkdown,
  resolveBackendTarget
} from "@/lib/app-spec/backend-target";
import { isTodoAppSpec } from "@/lib/app-spec/detect-todo-app";
import { zipDirectory } from "@/lib/codegen/zip";
import {
  emitTodoIndexJs,
  emitTodoIndexWxml,
  emitTodoIndexWxss
} from "./emit-todo";
import { normalizeSpecForCodegen } from "@/lib/app-spec/entity-presentation";
import {
  buildAppJson,
  emitGeneratedPageJson,
  listScreenFromSpec,
  patchIndexJsonTitle,
  patchProjectConfigName,
  wechatPagePath
} from "./emit";
import {
  buildWechatContext,
  emitGenericEntityPages,
  emitWechatSchemaJs,
  wechatPageFiles,
  type WechatPageFiles
} from "./emit-entity-pages";

const TEMPLATE_DIR = path.join(
  process.cwd(),
  "templates",
  "wechat-miniprogram-minimal"
);

async function copyTemplate(destDir: string): Promise<void> {
  await fs.cp(TEMPLATE_DIR, destDir, { recursive: true });
}

/** 游戏、引导页和没有购物车的支付页有专门的生成器 */
async function writeSpecialPage(appDir: string, screen: AppSpecScreen): Promise<void> {
  const pagePath = wechatPagePath(screen.id);
  const fileBase = path.join(appDir, pagePath);
  await fs.mkdir(path.dirname(fileBase), { recursive: true });
  const ext = await import("./emit-extended");
  const content = {
    onboarding: { wxml: ext.emitWechatOnboardingWxml(), js: ext.emitWechatOnboardingJs(), wxss: ext.emitWechatChartOnboardingWxss() },
    game: { wxml: ext.emitWechatGameWxml(), js: ext.emitWechatGameJs(), wxss: ext.emitWechatGamePaymentWxss() },
    payment: { wxml: ext.emitWechatPaymentWxml(), js: ext.emitWechatPaymentJs(), wxss: ext.emitWechatGamePaymentWxss() }
  }[screen.type];
  if (!content) throw new Error(`屏幕类型没有生成器：${screen.type}`);
  await fs.writeFile(`${fileBase}.wxml`, content.wxml, "utf8");
  await fs.writeFile(`${fileBase}.js`, content.js, "utf8");
  await fs.writeFile(`${fileBase}.wxss`, content.wxss, "utf8");
  await fs.writeFile(`${fileBase}.json`, emitGeneratedPageJson(screen), "utf8");
}

async function writeEntityPage(appDir: string, files: WechatPageFiles): Promise<void> {
  const fileBase = path.join(appDir, files.path);
  await fs.mkdir(path.dirname(fileBase), { recursive: true });
  await fs.writeFile(`${fileBase}.js`, files.js, "utf8");
  await fs.writeFile(`${fileBase}.wxml`, files.wxml, "utf8");
  await fs.writeFile(`${fileBase}.wxss`, '@import "../../templates/entity.wxss";\n', "utf8");
  await fs.writeFile(
    `${fileBase}.json`,
    JSON.stringify({ navigationBarTitleText: files.title, enablePullDownRefresh: true }, null, 2) + "\n",
    "utf8"
  );
}

export type WechatCodegenResult = {
  outputDir: string;
  appName: string;
  displayName: string;
};

export async function generateWechatProject(
  specInput: unknown
): Promise<WechatCodegenResult> {
  const validation = validateAppSpec(specInput);
  if (!validation.ok) {
    throw new Error(`App Spec 校验失败：${validation.errors.join("; ")}`);
  }
  const spec = normalizeSpecForCodegen(validation.spec);

  const { detectIndustry } = await import("@/lib/app-spec/industry");
  const industry = detectIndustry(spec as unknown as Record<string, unknown>);

  const outRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), "app-factory-wechat-")
  );
  const appDir = path.join(outRoot, spec.appName);
  await copyTemplate(appDir);

  await fs.writeFile(
    path.join(appDir, "industry.json"),
    JSON.stringify({ industry, servicesModule: "services/industry.js" }, null, 2) + "\n",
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
  await fs.writeFile(
    path.join(appDir, "LIMITATIONS.md"),
    `# 生成说明（微信小程序）\n\n- displayName: ${spec.displayName}\n- sourceProjectId: ${spec.sourceProjectId ?? "—"}\n- generatedAt: ${new Date().toISOString()}\n\n## limitations\n\n${limitations}\n`,
    "utf8"
  );

  const backendTarget = resolveBackendTarget(spec);
  if (backendTarget.connection) {
    const appJsPath = path.join(appDir, "app.js");
    let appJs = await fs.readFile(appJsPath, "utf8");
    appJs = appJs
      .replace(
        /supabaseUrl:\s*"[^"]*"/,
        `supabaseUrl: ${JSON.stringify(backendTarget.connection.url)}`,
      )
      .replace(
        /supabaseAnonKey:\s*"[^"]*"/,
        `supabaseAnonKey: ${JSON.stringify(backendTarget.connection.anonKey)}`,
      );
    await fs.writeFile(appJsPath, appJs, "utf8");
  }
  await fs.writeFile(
    path.join(appDir, "BACKEND.md"),
    formatBackendTargetMarkdown(spec, backendTarget),
    "utf8"
  );

  const appJsonPath = path.join(appDir, "app.json");
  const baseAppJson = JSON.parse(
    await fs.readFile(appJsonPath, "utf8")
  ) as Record<string, unknown>;
  const todoMode = isTodoAppSpec(spec);
  const appJson = buildAppJson(spec, baseAppJson) as Record<string, unknown> & { pages: string[] };

  const projPath = path.join(appDir, "project.config.json");
  const proj = await fs.readFile(projPath, "utf8");
  await fs.writeFile(
    projPath,
    patchProjectConfigName(proj, spec.appName, spec.displayName),
    "utf8"
  );

  const pageContext = buildWechatContext(spec);
  await fs.mkdir(path.join(appDir, "generated"), { recursive: true });
  await fs.writeFile(
    path.join(appDir, "generated", "app_schema.js"),
    emitWechatSchemaJs(pageContext),
    "utf8"
  );

  for (const files of emitGenericEntityPages(pageContext)) {
    await writeEntityPage(appDir, files);
    appJson.pages.push(files.path);
  }

  const listScreen = listScreenFromSpec(spec);
  if (listScreen && todoMode) {
    const indexDir = path.join(appDir, "pages/index");
    const baseWxss = await fs.readFile(path.join(appDir, "app.wxss"), "utf8");
    await fs.writeFile(path.join(indexDir, "index.wxml"), emitTodoIndexWxml(spec.displayName), "utf8");
    await fs.writeFile(path.join(indexDir, "index.js"), emitTodoIndexJs(), "utf8");
    await fs.writeFile(path.join(indexDir, "index.wxss"), `${baseWxss}\n${emitTodoIndexWxss()}`, "utf8");
    await fs.writeFile(
      path.join(indexDir, "index.json"),
      patchIndexJsonTitle(await fs.readFile(path.join(indexDir, "index.json"), "utf8"), listScreen.title),
      "utf8"
    );
  }

  for (const screen of spec.screens) {
    const pagePath = wechatPagePath(screen.id);
    if (pagePath === "pages/profile/profile") continue;
    if (todoMode && pagePath === "pages/index/index") continue;
    const files = wechatPageFiles(screen, pageContext);
    if (files) await writeEntityPage(appDir, files);
    else await writeSpecialPage(appDir, screen);
  }

  // 模板的默认首页只有 Spec 用到时才保留
  if (!appJson.pages.includes("pages/index/index")) {
    await fs.rm(path.join(appDir, "pages/index"), { recursive: true, force: true });
  }

  // Auth 页面
  const { emitWechatLoginPage, emitWechatRegisterPage } = await import("./emit-auth");
  const loginDir = path.join(appDir, "pages", "login");
  const registerDir = path.join(appDir, "pages", "register");
  await fs.mkdir(loginDir, { recursive: true });
  await fs.mkdir(registerDir, { recursive: true });

  const login = emitWechatLoginPage(spec.displayName);
  await fs.writeFile(path.join(loginDir, "login.wxml"), login.wxml, "utf8");
  await fs.writeFile(path.join(loginDir, "login.js"), login.js, "utf8");
  await fs.writeFile(path.join(loginDir, "login.json"), '{"usingComponents":{"privacy-popup":"../../components/privacy-popup/privacy-popup"}}\n', "utf8");
  await fs.writeFile(path.join(loginDir, "login.wxss"), login.wxss, "utf8");

  const register = emitWechatRegisterPage(spec.displayName);
  await fs.writeFile(path.join(registerDir, "register.wxml"), register.wxml, "utf8");
  await fs.writeFile(path.join(registerDir, "register.js"), register.js, "utf8");
  await fs.writeFile(path.join(registerDir, "register.json"), '{"usingComponents":{"privacy-popup":"../../components/privacy-popup/privacy-popup"}}\n', "utf8");
  await fs.writeFile(path.join(registerDir, "register.wxss"), register.wxss, "utf8");

  if (!appJson.pages.includes("pages/login/login")) appJson.pages.push("pages/login/login");
  if (!appJson.pages.includes("pages/register/register")) appJson.pages.push("pages/register/register");

  // 写回 app.json（含新增 page）
  await fs.writeFile(appJsonPath, JSON.stringify(appJson, null, 2) + "\n", "utf8");

  return {
    outputDir: appDir,
    appName: spec.appName,
    displayName: spec.displayName
  };
}

export async function generateWechatZip(specInput: unknown): Promise<{
  buffer: Buffer;
  fileName: string;
  displayName: string;
}> {
  const { outputDir, appName, displayName } =
    await generateWechatProject(specInput);
  try {
    const buffer = await zipDirectory(outputDir);
    return {
      buffer,
      fileName: `${appName}-wechat.zip`,
      displayName
    };
  } finally {
    await fs.rm(path.dirname(outputDir), { recursive: true, force: true });
  }
}
