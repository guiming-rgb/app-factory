import fs from "fs/promises";
import path from "path";

import { getIndustryEmitConfig } from "@/lib/app-spec/emit-shared";
import { parseEntities, type AppSpecEntity } from "@/lib/app-spec/entity-scaffold";
import type { IndustryCategory } from "@/lib/app-spec/industry";
import type { AppSpec, AppSpecScreen } from "@/lib/app-spec/types";
import { emitHarmonyEntityDetailEts } from "./emit-entity-detail";
import { emitHarmonyEntityListEts } from "./emit-entity-list";
import { emitHarmonyEntityFormEts } from "./emit-form";

/**
 * 行业模板里的跳转目标（pages/TransactionForm 等）不在 Spec 声明的页面里。
 * 鸿蒙跳到未注册页面运行时直接失败，所以这里按目标名补出真实页面并注册。
 */

const JUMP_PATTERN = /(?:pushUrl|replaceUrl)\(\s*\{\s*url:\s*'pages\/(\w+)'/g;

type LinkKind = "detail" | "form" | "list";

function linkKind(component: string): LinkKind {
  if (/Detail$/.test(component)) return "detail";
  if (/(Form|Apply)$/.test(component) || /^Create/.test(component)) return "form";
  return "list";
}

function snakeCase(text: string): string {
  return text
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .toLowerCase();
}

function singular(name: string): string {
  return name.toLowerCase().replace(/s$/, "");
}

function targetStem(component: string): string {
  return component.replace(/(Detail|Form|Apply|Comments)$/, "").replace(/^Create/, "");
}

function linkedEntity(component: string, spec: AppSpec, industry: IndustryCategory): {
  entity: AppSpecEntity;
  declared: boolean;
} {
  const stem = targetStem(component);
  const wanted = singular(snakeCase(stem));
  const declared = parseEntities(spec).find((e) => singular(snakeCase(e.name)) === wanted);
  if (declared) return { entity: declared, declared: true };

  const fallbackName = stem ? snakeCase(stem) : getIndustryEmitConfig(industry)?.tableName ?? "items";
  return {
    entity: {
      name: fallbackName,
      fields: [
        { name: "id", type: "uuid", primary: true },
        { name: "title", type: "string" },
        { name: "note", type: "string" },
        { name: "created_at", type: "datetime" }
      ]
    },
    declared: false
  };
}

function emitLinkedPage(component: string, entity: AppSpecEntity, spec: AppSpec): string {
  const kind = linkKind(component);
  if (kind === "detail") return emitHarmonyEntityDetailEts(entity, component);
  if (kind === "form") return emitHarmonyEntityFormEts(entity, entity.name, component);
  const screen: AppSpecScreen = { id: component, title: entity.name, type: "list", entity: entity.name };
  return emitHarmonyEntityListEts({ ...spec, entities: [entity] }, screen, {
    entry: true,
    componentName: component
  });
}

/** 把跳转目标补全到页面目录，返回需要额外建表的实体 */
export async function closeHarmonyPageLinks(options: {
  pagesDir: string;
  registered: string[];
  spec: AppSpec;
  industry: IndustryCategory;
}): Promise<AppSpecEntity[]> {
  const { pagesDir, registered, spec, industry } = options;
  const extraEntities = new Map<string, AppSpecEntity>();
  const pending = (await fs.readdir(pagesDir)).filter((f) => f.endsWith(".ets"));

  while (pending.length > 0) {
    const file = pending.pop()!;
    const source = await fs.readFile(path.join(pagesDir, file), "utf8");
    for (const [, component] of source.matchAll(JUMP_PATTERN)) {
      const route = `pages/${component}`;
      if (registered.includes(route)) continue;
      const { entity, declared } = linkedEntity(component, spec, industry);
      await fs.writeFile(
        path.join(pagesDir, `${component}.ets`),
        emitLinkedPage(component, entity, spec),
        "utf8"
      );
      registered.push(route);
      pending.push(`${component}.ets`);
      if (!declared) extraEntities.set(entity.name, entity);
    }
  }
  return [...extraEntities.values()];
}
