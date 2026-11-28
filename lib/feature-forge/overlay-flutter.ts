import fs from "fs/promises";
import path from "path";
import { generateCreateTableDDL } from "@/lib/app-spec/generate-ddl";
import type { AppSpec } from "@/lib/app-spec/types";
import { validateFeatureFilePath } from "./security-guard";
import type {
  FeatureForgePlannedItem,
  FeatureForgeReport,
  ForgedFeatureBundle,
} from "./types";

function escapeDartString(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$");
}

/** 校验目标绝对路径严格落在 appDir/lib/features/custom/<featureId> 内且沿途无符号链接 */
async function resolveSafeCustomTarget(
  appDir: string,
  featureId: string,
  relativePath: string
): Promise<string> {
  const pathErr = validateFeatureFilePath(featureId, relativePath);
  if (pathErr) throw new Error(pathErr);

  const rootReal = await fs.realpath(appDir);
  const customBase = path.resolve(rootReal, "lib", "features", "custom");
  const fullTarget = path.resolve(rootReal, relativePath);
  const relFromBase = path.relative(customBase, fullTarget);
  if (relFromBase.startsWith("..") || path.isAbsolute(relFromBase)) {
    throw new Error(`路径越界：${relativePath}`);
  }

  // 检查沿途已有目录不包含符号链接
  const segments = relativePath.split("/");
  let cursor = rootReal;
  for (let i = 0; i < segments.length - 1; i++) {
    cursor = path.join(cursor, segments[i]!);
    try {
      const stat = await fs.lstat(cursor);
      if (stat.isSymbolicLink()) {
        throw new Error(`检测到符号链接目录，拒绝写入：${segments.slice(0, i + 1).join("/")}`);
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
      break;
    }
  }

  return fullTarget;
}

/** 将通过安全检查的单个差异功能写入隔离目录 lib/features/custom/<featureId>/ */
export async function applyFeatureBundleToDir(
  appDir: string,
  bundle: ForgedFeatureBundle
): Promise<void> {
  for (const file of bundle.files) {
    const target = await resolveSafeCustomTarget(
      appDir,
      bundle.item.featureId,
      file.relativePath
    );
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, file.content, "utf8");
  }
}

/** 回滚删除单个失败/被丢弃的差异功能目录 */
export async function removeFeatureFromDir(
  appDir: string,
  featureId: string
): Promise<void> {
  const rootReal = await fs.realpath(appDir);
  const featureDir = path.resolve(rootReal, "lib", "features", "custom", featureId);
  const customBase = path.resolve(rootReal, "lib", "features", "custom");
  const rel = path.relative(customBase, featureDir);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) {
    throw new Error(`非法回滚目录：${featureId}`);
  }
  await fs.rm(featureDir, { recursive: true, force: true });
}

/** 确定性重写骨架预留的 lib/generated/custom_features.dart 注册槽位（不触碰其他骨架文件） */
export async function writeCustomFeaturesRegistry(
  appDir: string,
  activeItems: FeatureForgePlannedItem[]
): Promise<void> {
  const registryPath = path.join(appDir, "lib", "generated", "custom_features.dart");

  if (activeItems.length === 0) {
    await fs.writeFile(
      registryPath,
      `import "package:go_router/go_router.dart";

import "../core/entity/entity_dashboard_view.dart";

/// 差异化功能注册槽位（由 lib/feature-forge 按需覆写，未启用或全部降级时为空列表）
List<RouteBase> buildCustomFeatureRoutes() => const <RouteBase>[];

/// 首页总览与"我的"页共享的差异化功能入口
const customFeatureEntries = <DashboardEntry>[];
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
        `  DashboardEntry("${escapeDartString(item.title)}", "${escapeDartString(item.routePath)}", ${item.icon}),`
    );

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
`;

  await fs.writeFile(registryPath, content, "utf8");
}

/**
 * 为通过验证的差异功能追加确定性 SQL 建表与标准 RLS（禁止 LLM 直接写 SQL）。
 * 重新合并实体并调用 generateCreateTableDDL 覆写 supabase/migrations/001_create_tables.sql，
 * 保证与原骨架表幂等一致。
 */
export async function syncCustomEntitiesDdl(
  appDir: string,
  spec: AppSpec,
  activeItems: FeatureForgePlannedItem[]
): Promise<{ addedTables: string[]; fullSql: string | null }> {
  const extraEntities = activeItems.flatMap((item) => item.extraEntities ?? []);
  if (extraEntities.length === 0) {
    return { addedTables: [], fullSql: null };
  }

  const baseDdl = generateCreateTableDDL(spec);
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

  const sqlPath = path.join(appDir, "supabase", "migrations", "001_create_tables.sql");
  await fs.mkdir(path.dirname(sqlPath), { recursive: true });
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
  await fs.writeFile(
    path.join(appDir, "FEATURE_FORGE_REPORT.md"),
    renderFeatureForgeReportMarkdown(report),
    "utf8"
  );
}
