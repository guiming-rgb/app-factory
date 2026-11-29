import fs from "fs/promises";
import path from "path";
import { entityTableName } from "@/lib/app-spec/entity-scaffold";
import { generateCreateTableDDL } from "@/lib/app-spec/generate-ddl";
import type { AppSpec } from "@/lib/app-spec/types";
import {
  isValidFeatureId,
  sanitizeCustomEntities,
  sanitizeIcon,
  validateFeatureFilePath,
} from "./security-guard";
import type {
  FeatureForgePlannedItem,
  FeatureForgeReport,
  ForgedFeatureBundle,
} from "./types";

/** 路径安全/符号链接拒绝异常：调用方绝不可静默吞掉 */
export class ForgeSecurityPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ForgeSecurityPathError";
  }
}

export function escapeDartString(s: string): string {
  return s
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\$/g, "\\$")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * 逐段检查从 rootReal 到目标路径（含目标文件/目录本身）是否存在任何符号链接。
 * 任一段已存在且为符号链接，立刻抛出 ForgeSecurityPathError，绝不跟随或静默删除。
 */
async function assertNoSymlinkAlongPath(
  rootReal: string,
  segments: string[]
): Promise<string> {
  let cursor = rootReal;
  for (let i = 0; i < segments.length; i++) {
    cursor = path.join(cursor, segments[i]!);
    try {
      const stat = await fs.lstat(cursor);
      if (stat.isSymbolicLink()) {
        throw new ForgeSecurityPathError(
          `检测到符号链接，拒绝访问：${segments.slice(0, i + 1).join("/")}`
        );
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        // 后续路径段尚未创建，拼接完整绝对路径返回
        return path.join(rootReal, ...segments);
      }
      throw err;
    }
  }
  return cursor;
}

/** 递归校验目标目录内不含符号链接（供删除前安全复核） */
async function assertTreeContainsNoSymlinks(dirPath: string): Promise<void> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  for (const ent of entries) {
    const full = path.join(dirPath, ent.name);
    const stat = await fs.lstat(full);
    if (stat.isSymbolicLink()) {
      throw new ForgeSecurityPathError(`目标目录内检测到符号链接，拒绝删除：${ent.name}`);
    }
    if (stat.isDirectory()) {
      await assertTreeContainsNoSymlinks(full);
    }
  }
}

/** 校验目标绝对路径严格落在 appDir/lib/features/custom/<featureId> 内且全路径段（含目标文件）无符号链接 */
async function resolveSafeCustomTarget(
  appDir: string,
  featureId: string,
  relativePath: string
): Promise<string> {
  const pathErr = validateFeatureFilePath(featureId, relativePath);
  if (pathErr) throw new ForgeSecurityPathError(pathErr);

  const rootReal = await fs.realpath(appDir);
  const customBase = path.resolve(rootReal, "lib", "features", "custom");
  const fullTarget = path.resolve(rootReal, relativePath);
  const relFromBase = path.relative(customBase, fullTarget);
  if (relFromBase.startsWith("..") || path.isAbsolute(relFromBase)) {
    throw new ForgeSecurityPathError(`路径越界：${relativePath}`);
  }

  const segments = relativePath.split("/");
  await assertNoSymlinkAlongPath(rootReal, segments);

  // 若目标已存在，额外确认是普通文件（非目录、非符号链接、非硬链接）
  try {
    const existing = await fs.lstat(fullTarget);
    if (existing.isSymbolicLink()) {
      throw new ForgeSecurityPathError(`目标文件为符号链接，拒绝写入：${relativePath}`);
    }
    if (existing.isDirectory()) {
      throw new ForgeSecurityPathError(`目标路径是目录，拒绝写入：${relativePath}`);
    }
    if (existing.nlink > 1) {
      throw new ForgeSecurityPathError(`目标文件为硬链接（nlink=${existing.nlink}），拒绝写入：${relativePath}`);
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
  }

  return fullTarget;
}

/**
 * 将通过安全检查的单个差异功能原子写入隔离目录 lib/features/custom/<featureId>/：
 * - 写入前先预检 bundle 内全部目标路径；
 * - 任一文件写入失败时自动全量回滚已写入/覆盖的文件，绝不残留半截脏状态。
 */
export async function applyFeatureBundleToDir(
  appDir: string,
  bundle: ForgedFeatureBundle
): Promise<void> {
  const plannedWrites: Array<{ target: string; content: string }> = [];
  for (const file of bundle.files) {
    const target = await resolveSafeCustomTarget(
      appDir,
      bundle.item.featureId,
      file.relativePath
    );
    plannedWrites.push({ target, content: file.content });
  }

  const backups: Array<{ target: string; existed: boolean; prevContent?: Buffer }> = [];
  try {
    for (const item of plannedWrites) {
      let existed = false;
      let prevContent: Buffer | undefined;
      try {
        prevContent = await fs.readFile(item.target);
        existed = true;
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw err;
        }
      }
      await fs.mkdir(path.dirname(item.target), { recursive: true });
      await fs.writeFile(item.target, item.content, "utf8");
      backups.push({ target: item.target, existed, prevContent });
    }
  } catch (writeErr) {
    for (let idx = backups.length - 1; idx >= 0; idx--) {
      const b = backups[idx]!;
      if (b.existed && b.prevContent !== undefined) {
        await fs.writeFile(b.target, b.prevContent).catch(() => {});
      } else {
        await fs.rm(b.target, { force: true }).catch(() => {});
      }
    }
    throw writeErr;
  }
}

/** 回滚删除单个失败/被丢弃的差异功能目录（先逐段 lstat 拦截任何符号链接，绝不越界删除） */
export async function removeFeatureFromDir(
  appDir: string,
  featureId: string
): Promise<void> {
  if (!isValidFeatureId(featureId)) {
    throw new ForgeSecurityPathError(`非法回滚目录：${featureId}`);
  }
  const rootReal = await fs.realpath(appDir);
  const segments = ["lib", "features", "custom", featureId];
  const featureDir = path.resolve(rootReal, ...segments);
  const customBase = path.resolve(rootReal, "lib", "features", "custom");
  const rel = path.relative(customBase, featureDir);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) {
    throw new ForgeSecurityPathError(`非法回滚目录：${featureId}`);
  }

  await assertNoSymlinkAlongPath(rootReal, segments);

  let stat;
  try {
    stat = await fs.lstat(featureDir);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return;
    }
    throw err;
  }

  if (stat.isSymbolicLink()) {
    throw new ForgeSecurityPathError(`目标目录为符号链接，拒绝删除：${featureId}`);
  }
  if (stat.isDirectory()) {
    await assertTreeContainsNoSymlinks(featureDir);
  }

  await fs.rm(featureDir, { recursive: true, force: true });
}

function collectCustomTableNames(activeItems: FeatureForgePlannedItem[]): string[] {
  const seen = new Set<string>();
  for (const item of activeItems) {
    for (const entity of item.extraEntities ?? []) {
      const table = entityTableName({ name: entity.name, fields: [] });
      if (table) seen.add(table);
    }
  }
  return [...seen];
}

/** 确定性重写骨架预留的 lib/generated/custom_features.dart 注册槽位（不触碰其他骨架文件） */
export async function writeCustomFeaturesRegistry(
  appDir: string,
  activeItems: FeatureForgePlannedItem[]
): Promise<void> {
  const rootReal = await fs.realpath(appDir);
  const registryPath = await assertNoSymlinkAlongPath(rootReal, [
    "lib",
    "generated",
    "custom_features.dart",
  ]);
  await fs.mkdir(path.dirname(registryPath), { recursive: true });

  if (activeItems.length === 0) {
    await fs.writeFile(
      registryPath,
      `import "package:go_router/go_router.dart";

import "../core/entity/entity_dashboard_view.dart";

/// 差异化功能注册槽位（由 lib/feature-forge 按需覆写，未启用或全部降级时为空列表）
List<RouteBase> buildCustomFeatureRoutes() => const <RouteBase>[];

/// 首页总览与"我的"页共享的差异化功能入口
const customFeatureEntries = <DashboardEntry>[];

/// 差异化功能新增的云端用户表（供隐私「删除全部数据」同步清理）
const customFeatureTables = <String>[];
`,
      "utf8"
    );
    return;
  }

  const hasVisibleEntries = activeItems.some((item) => item.entryPoint !== "route_only");
  const imports = activeItems.map((item) => {
    const relFromGenerated = `../${item.entryFile.replace(/^lib\//, "")}`;
    return `import "${relFromGenerated}";`;
  });

  const routeLines = activeItems.map(
    (item) => `  GoRoute(
    path: "${escapeDartString(item.routePath)}",
    builder: (_, __) => const ${item.entryWidgetClass}(),
  ),`
  );

  const entryLines = activeItems
    .filter((item) => item.entryPoint !== "route_only")
    .map(
      (item) =>
        `  DashboardEntry("${escapeDartString(item.title)}", "${escapeDartString(item.routePath)}", ${sanitizeIcon(item.icon)}),`
    );

  const customTables = collectCustomTableNames(activeItems);
  const tableLines = customTables.map((t) => `  "${escapeDartString(t)}",`);

  const content = `${hasVisibleEntries ? 'import "package:flutter/material.dart";\n' : ""}import "package:go_router/go_router.dart";

import "../core/entity/entity_dashboard_view.dart";
${imports.join("\n")}

/// 差异化功能注册槽位（由 lib/feature-forge 自动写入，单功能失败已回滚剔除）
List<RouteBase> buildCustomFeatureRoutes() => <RouteBase>[
${routeLines.join("\n")}
];

/// 首页总览与"我的"页共享的差异化功能入口
const customFeatureEntries = <DashboardEntry>[
${entryLines.join("\n")}
];

/// 差异化功能新增的云端用户表（供隐私「删除全部数据」同步清理）
const customFeatureTables = <String>[
${tableLines.join("\n")}
];
`;

  await fs.writeFile(registryPath, content, "utf8");
}

/**
 * 为通过验证的差异功能追加确定性 SQL 建表与标准 RLS（禁止 LLM 直接写 SQL）。
 * 重新合并实体并调用 generateCreateTableDDL 覆写 supabase/migrations/001_create_tables.sql，
 * 当 activeItems 无额外自定义实体时同样以基础 generateCreateTableDDL(spec) 覆写还原（确保回滚 100% 幂等，不残留被丢弃功能的表）。
 */
export async function syncCustomEntitiesDdl(
  appDir: string,
  spec: AppSpec,
  activeItems: FeatureForgePlannedItem[]
): Promise<{ addedTables: string[]; fullSql: string | null }> {
  const baseDdl = generateCreateTableDDL(spec);
  const existingNames = new Set<string>(
    baseDdl.tableNames.map((t) => t.toLowerCase())
  );
  for (const e of spec.entities ?? []) {
    const rawName = String((e as { name?: unknown }).name ?? "").trim();
    if (!rawName) continue;
    existingNames.add(rawName.toLowerCase());
    const tbl = entityTableName({ name: rawName, fields: [] });
    if (tbl) existingNames.add(tbl.toLowerCase());
  }

  // 入口二次运行 sanitizeCustomEntities（防脏缓存/外部注入绕过 planner 直接碰撞基础私有表或注入系统列）
  const extraEntities = [];
  for (const item of activeItems) {
    const cleaned = sanitizeCustomEntities(item.extraEntities, existingNames);
    for (const ent of cleaned) {
      extraEntities.push(ent);
      existingNames.add(ent.name.toLowerCase());
      const tbl = entityTableName({ name: ent.name, fields: [] });
      if (tbl) existingNames.add(tbl.toLowerCase());
    }
  }

  const rootReal = await fs.realpath(appDir);
  const sqlPath = await assertNoSymlinkAlongPath(rootReal, [
    "supabase",
    "migrations",
    "001_create_tables.sql",
  ]);
  await fs.mkdir(path.dirname(sqlPath), { recursive: true });

  if (extraEntities.length === 0) {
    await fs.writeFile(sqlPath, baseDdl.fullSql, "utf8");
    return { addedTables: [], fullSql: baseDdl.fullSql };
  }

  const baseTableSet = new Set(baseDdl.tableNames);

  const mappedExtra = extraEntities.map((entity) => ({
    name: entity.name,
    public: entity.public === true,
    fields: [
      { name: "id", type: "uuid", primary: true },
      ...entity.fields.map((f) => ({
        name: f.name,
        type: f.type,
        ...(f.required ? { required: true } : {}),
      })),
    ],
  }));

  const mergedSpec: AppSpec = {
    ...spec,
    entities: [...(spec.entities ?? []), ...mappedExtra],
  };

  const mergedDdl = generateCreateTableDDL(mergedSpec);
  const addedTables = mergedDdl.tableNames.filter((t) => !baseTableSet.has(t));

  await fs.writeFile(sqlPath, mergedDdl.fullSql, "utf8");

  return { addedTables, fullSql: mergedDdl.fullSql };
}

/** 输出面向用户与验收的覆盖报告 FEATURE_FORGE_REPORT.md */
export function renderFeatureForgeReportMarkdown(report: FeatureForgeReport): string {
  const statusLabel: Record<FeatureForgeReport["status"], string> = {
    applied: "全部差异功能已通过安全审查与编译验证",
    partial: "部分差异功能已通过并集成，其余失败项已丢弃保底骨架",
    skipped: `未执行差异功能写入（原因：${report.skipReason ?? "未知"}），已交付确定性骨架`,
    all_dropped: "差异功能均未通过安全/编译验证，已全部回滚丢弃并交付确定性骨架",
  };

  const lines: string[] = [
    "# 差异化功能覆盖报告（Feature Forge）",
    "",
    `- 状态：**${report.status}** — ${statusLabel[report.status]}`,
    `- Spec 指纹：\`${report.specFingerprint.slice(0, 16)}\``,
    `- 预算上限：最多 ${report.maxFeatures} 个功能 / 每功能修错最多 ${report.maxRepairRounds} 轮`,
    `- 产出统计：通过 **${report.forgedCount}** 个，丢弃 **${report.droppedCount}** 个${
      report.addedTables.length > 0 ? `，新增受控 RLS 数据表：${report.addedTables.join(", ")}` : ""
    }`,
    "",
    "## 核心流程覆盖明细",
    "",
  ];

  if (report.items.length === 0) {
    lines.push("- （无待评估的差异化流程）");
  } else {
    lines.push("| 流程 ID | 功能标题 | 处置状态 | 路由 | 说明 |");
    lines.push("|---|---|---|---|---|");
    for (const item of report.items) {
      const safeReason = item.reason.replace(/\|/g, "\\|").replace(/\n/g, " ");
      lines.push(
        `| \`${item.sourceFlowId}\` | ${item.title} | \`${item.status}\` | ${item.routePath ? `\`${item.routePath}\`` : "—"} | ${safeReason} |`
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}

export async function writeFeatureForgeReport(
  appDir: string,
  report: FeatureForgeReport
): Promise<void> {
  const rootReal = await fs.realpath(appDir);
  const reportPath = await assertNoSymlinkAlongPath(rootReal, ["FEATURE_FORGE_REPORT.md"]);
  await fs.writeFile(reportPath, renderFeatureForgeReportMarkdown(report), "utf8");
}
