import { callLLM } from "@/lib/llm";
import { entityTableName } from "@/lib/app-spec/entity-scaffold";
import { parseJsonFromLlmText } from "@/lib/app-spec/parse-json";
import type { AppSpec } from "@/lib/app-spec/types";
import {
  AI_FIX_MAX_CHARS,
  fitsForAiFix,
  isPlausibleRewrite,
} from "@/lib/codegen/ai-fix-guard";
import { ALLOWED_PACKAGE_IMPORTS, MAX_FILE_LINES } from "./security-guard";
import {
  FEATURE_FORGE_MAX_FILES_PER_FEATURE,
  type FeatureForgePlannedItem,
  type ForgeLlmCaller,
  type ForgedFeatureBundle,
  type ForgedFile,
} from "./types";

export const FEATURE_FORGE_GENERATION_MAX_TOKENS = 8192;

const GENERATOR_SYSTEM_PROMPT = `你是资深的 Flutter (Dart 3.8+ / Material 3) 工程师，负责为 App 生产工厂编写**真正可交互、可直接编译通过**的差异化功能页面。

严格红线（违反任意一条将被安全门禁整项拦截丢弃）：
1. 只输出唯一 JSON 对象：{"files":[{"relativePath":"lib/features/custom/<id>/<name>.dart","content":"完整 Dart 源码"}]}，不要 markdown 外层文字。
2. 最多输出 ${FEATURE_FORGE_MAX_FILES_PER_FEATURE} 个文件，全部必须位于指定目录 lib/features/custom/<featureId>/ 下，单文件严禁超过 ${MAX_FILE_LINES} 行；若复杂交互页预计超过 420 行，请将子组件、计算模型或图表部件拆分到同目录下的第 2～${FEATURE_FORGE_MAX_FILES_PER_FEATURE} 个 .dart 文件，严禁为凑行数删减核心业务逻辑。
3. 入口文件必须声明无参 const 构造的入口 Widget（如 const CustomXxxPage({super.key});），完整包含 Scaffold + AppBar + 真实可交互 UI 与业务逻辑。
4. Import 严格白名单（禁止任何未列出包，严禁 dart:io / dart:ffi / dart:html / dart:js / package:http）：
   ${[...ALLOWED_PACKAGE_IMPORTS].join(", ")}
   相对导入仅允许同目录文件、../../../core/data/*.dart、../../../core/entity/*.dart、../../../core/theme/*.dart、../../../core/widgets/*.dart、../../../generated/app_schema.dart。
5. 持久化优先级：若本功能声明了专属数据库表（extraEntities），必须优先定义对应 EntityDef 并通过 AppRepository 读写该专属表（离线自动落本机、连云自动同步）；仅纯本地计时/偏好项才单独使用 SharedPreferences（key 统一前缀 custom_<featureId>:）；严禁写死假接口 URL 或 API 密钥。
6. 严禁任何占位文案（占位/待实现/敬请期待/Coming soon/Lorem ipsum）与空事件回调（onPressed: () {}）。
7. 代码必须通过 dart analyze 0 ERROR（注意：StatefulWidget 记得在 dispose() 释放 Timer/TextEditingController，异步后检查 mounted，避免未使用变量与非法 const）。`;

const REPAIR_SYSTEM_PROMPT = `你是 Flutter/Dart 局部修复专家。根据编译或安全门禁报错，仅修正报错的自定义功能文件。

规则：
1. 只输出 JSON：{"files":[{"relativePath":"lib/features/custom/<id>/<name>.dart","content":"完整修复后的 Dart 源码"}]}。
2. 禁止删除原本的业务逻辑偷懒敷衍，严禁引入白名单以外的 import、占位文案或空回调。
3. 单文件严禁超过 ${MAX_FILE_LINES} 行；若报行数超限或文件超过 420 行，请将子组件或计算逻辑拆分到同目录 lib/features/custom/<id>/ 下的第 2～${FEATURE_FORGE_MAX_FILES_PER_FEATURE} 个 .dart 文件中（总计不超过 ${FEATURE_FORGE_MAX_FILES_PER_FEATURE} 个文件）。
4. 只修改当前功能目录下的文件，不要尝试修改任何骨架文件或 pubspec.yaml。`;

type RawFilesResponse = {
  files?: Array<{
    relativePath?: unknown;
    content?: unknown;
  }>;
};

function parseFilesResponse(content: string): ForgedFile[] {
  const parsed = parseJsonFromLlmText(content) as RawFilesResponse | null;
  if (!parsed || !Array.isArray(parsed.files)) {
    throw new Error("LLM 未返回有效的 files 数组");
  }
  return parsed.files
    .filter(
      (f): f is { relativePath: string; content: string } =>
        Boolean(f) &&
        typeof f.relativePath === "string" &&
        typeof f.content === "string"
    )
    .map((f) => ({
      relativePath: f.relativePath.trim().replace(/^\/+/, ""),
      content: f.content,
    }));
}

export async function generateCustomFeature(input: {
  spec: AppSpec;
  item: FeatureForgePlannedItem;
  llmCaller?: ForgeLlmCaller;
}): Promise<ForgedFeatureBundle> {
  const caller = input.llmCaller ?? callLLM;
  const { spec, item } = input;

  const existingEntitySummary = (spec.entities ?? [])
    .slice(0, 8)
    .map((raw) => {
      const e = raw as { name?: string; fields?: Array<{ name?: string; type?: string }> };
      return `- ${e.name}: ${(e.fields ?? []).map((f) => `${f.name}(${f.type})`).join(", ")}`;
    })
    .join("\n");

  const extraEntitiesBlock =
    item.extraEntities && item.extraEntities.length > 0
      ? [
          "",
          "本功能已确定性生成的专属数据库表（均已启用 owner_id = auth.uid() RLS，支持离线与云端自动切换）：",
          ...item.extraEntities.map((entity) => {
            const tableName = entityTableName({ name: entity.name, fields: [] });
            const fieldDesc = entity.fields
              .map((f) => `${f.name}:${f.type}${f.required ? "(必填)" : ""}`)
              .join(", ");
            return `- 实体 ${entity.name} → 实际数据库表名 "${tableName}" | 字段：${fieldDesc}${entity.public ? "（公开可读，本人可写）" : "（仅本人读写）"}`;
          }),
          '请优先在代码内定义对应的 EntityDef(table: "<表名>", ...) 并调用 AppRepository.list / insert / update / remove 读写上述专属表（引入 ../../../core/data/app_repository.dart 与 ../../../core/entity/entity_schema.dart），不要用 SharedPreferences 绕开专属表导致云表闲置。',
        ].join("\n")
      : "";

  const userPrompt = [
    `产品名称：${spec.displayName}（${spec.appName}）`,
    `功能 ID：${item.featureId}`,
    `功能标题：${item.title}`,
    `业务与交互需求：${item.summary}`,
    `入口文件路径（必须精确一致）：${item.entryFile}`,
    `入口 Widget 类名（必须精确一致，带 const 构造）：${item.entryWidgetClass}`,
    `注册路由：${item.routePath}`,
    "",
    "已有骨架实体（只读参考，如需跨页交互可选用）：",
    existingEntitySummary || "（无）",
    extraEntitiesBlock,
    "",
    "请直接输出包含完整可运行 Flutter 代码的 JSON。",
  ].join("\n");

  const res = await caller({
    systemPrompt: GENERATOR_SYSTEM_PROMPT,
    userPrompt,
    temperature: 0.2,
    maxTokens: FEATURE_FORGE_GENERATION_MAX_TOKENS,
  });

  const files = parseFilesResponse(res.content);
  return { item, files };
}

/** 局部修复单个差异化功能（严格防截断，只喂完整文件，只更新已有/同目录文件） */
export async function repairCustomFeature(input: {
  bundle: ForgedFeatureBundle;
  errorReport: string;
  llmCaller?: ForgeLlmCaller;
}): Promise<{ bundle: ForgedFeatureBundle; appliedCount: number; notes: string[] }> {
  const caller = input.llmCaller ?? callLLM;
  const { bundle, errorReport } = input;
  const notes: string[] = [];

  const originals = new Map<string, string>();
  const fileBlocks: string[] = [];

  for (const file of bundle.files) {
    if (!fitsForAiFix(file.content)) {
      notes.push(
        `${file.relativePath} 长度 ${file.content.length} 超过 ${AI_FIX_MAX_CHARS} 字符上限，跳过自动修错`
      );
      continue;
    }
    originals.set(file.relativePath, file.content);
    fileBlocks.push(`=== ${file.relativePath} ===\n${file.content}`);
  }

  if (originals.size === 0) {
    return { bundle, appliedCount: 0, notes };
  }

  const res = await caller({
    systemPrompt: REPAIR_SYSTEM_PROMPT,
    userPrompt: [
      `功能 ID：${bundle.item.featureId}`,
      `入口文件：${bundle.item.entryFile}（类名：${bundle.item.entryWidgetClass}）`,
      "",
      "=== 报错信息 ===",
      errorReport.slice(-3500),
      "",
      "=== 当前源码（完整） ===",
      fileBlocks.join("\n\n"),
      "",
      "请返回修复后的完整文件 JSON。",
    ].join("\n"),
    temperature: 0.1,
    maxTokens: FEATURE_FORGE_GENERATION_MAX_TOKENS,
  });

  const patchedFiles = parseFilesResponse(res.content);
  const nextByPath = new Map(bundle.files.map((f) => [f.relativePath, f.content]));
  let appliedCount = 0;

  for (const patch of patchedFiles) {
    const original = originals.get(patch.relativePath);
    if (original !== undefined && !isPlausibleRewrite(original, patch.content)) {
      notes.push(`${patch.relativePath} 修复稿过短疑似截断，已拒绝采用`);
      continue;
    }
    // 允许更新完整喂给过 LLM 的文件或同目录新建辅助文件（后续仍由 security-guard 强制审查）
    if (nextByPath.has(patch.relativePath) && original === undefined) {
      notes.push(`${patch.relativePath} 未完整提供给 LLM，拒绝覆盖`);
      continue;
    }
    nextByPath.set(patch.relativePath, patch.content);
    appliedCount++;
  }

  return {
    bundle: {
      item: bundle.item,
      files: [...nextByPath.entries()].map(([relativePath, content]) => ({
        relativePath,
        content,
      })),
    },
    appliedCount,
    notes,
  };
}
