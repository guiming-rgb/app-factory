import { describe, expect, it } from "vitest";
import {
  isUserDataEntity,
  normalizeSpecForCodegen,
  presentEntities,
} from "@/lib/app-spec/entity-presentation";
import { generateCreateTableDDL } from "@/lib/app-spec/generate-ddl";
import { renderGeneratedSupabaseReadme } from "@/lib/app-spec/supabase-readme";
import { TEMPLATE_LIBRARY } from "@/lib/app-spec/template-library";
import type { AppSpec } from "@/lib/app-spec/types";

describe("目录型数据和排序", () => {
  const entity = (name: string, extra: Record<string, unknown> = {}) => ({
    name,
    fields: [
      { name: "id", type: "uuid", primary: true },
      { name: "owner_id", type: "uuid" },
      { name: "title", type: "string" },
      { name: "score", type: "int" },
    ],
    ...extra,
  });
  const spec = (entities: unknown[], screens: unknown[] = []) =>
    ({
      specVersion: "0.2",
      appName: "demo",
      displayName: "Demo",
      entities,
      screens,
      navigation: { tabs: [] },
    }) as unknown as AppSpec;

  it("目录表所有人可读，用户没有写入策略，后台能录入", () => {
    const ddl = generateCreateTableDDL(spec([entity("product", { catalog: true })]));
    expect(ddl.catalogTables).toEqual(["products"]);
    expect(ddl.fullSql).toContain("on products for select using (true)");
    expect(ddl.fullSql).not.toMatch(/on products for (insert|update|delete)/);
    expect(ddl.fullSql).toMatch(/owner_id uuid references auth\.users\(id\)/);
    expect(ddl.fullSql).not.toMatch(/owner_id uuid not null/);
  });

  it("公开表所有人可读，写入仍只限本人", () => {
    const { fullSql } = generateCreateTableDDL(spec([entity("review", { public: true })]));
    expect(fullSql).toContain("on reviews for select using (true)");
    expect(fullSql).toContain("on reviews for insert with check (auth.uid() = owner_id)");
    expect(fullSql).toContain("on reviews for delete using (auth.uid() = owner_id)");
  });

  it("目录实体标记只读，收藏和购物车不算详情页的子内容", () => {
    const presented = presentEntities(
      spec([
        entity("product", { catalog: true }),
        entity("cart_item", { relations: [{ target: "product", type: "belongs_to" }] }),
        entity("review", { relations: [{ target: "product", type: "belongs_to" }] }),
      ]),
    );
    const product = presented.find((e) => e.name === "product");
    expect(product?.readOnly).toBe(true);
    expect(product?.children.map((c) => c.table)).toEqual(["reviews"]);
    expect(presented.find((e) => e.name === "review")?.readOnly).toBe(false);
  });

  it("目录实体总有演示内容，即使名字像用户数据", () => {
    const [favorite] = presentEntities(spec([entity("favorite", { catalog: true })]));
    expect(isUserDataEntity(favorite)).toBe(false);
  });

  it("排序字段不存在时退回默认排序", () => {
    const screens = [
      { id: "ok", title: "榜", type: "list", entity: "score_row", sort: { field: "score" } },
      { id: "bad", title: "榜", type: "list", entity: "score_row", sort: { field: "nope" } },
    ];
    const normalized = normalizeSpecForCodegen(spec([entity("score_row")], screens));
    expect(normalized.screens[0].sort).toEqual({ field: "score" });
    expect(normalized.screens[1].sort).toBeUndefined();
  });

  it("每个模板的排序字段都真实存在，且没有动作写目录表", () => {
    for (const template of TEMPLATE_LIBRARY) {
      const normalized = normalizeSpecForCodegen(template.spec);
      const declared = template.spec.screens.filter((s) => s.sort).length;
      expect(normalized.screens.filter((s) => s.sort).length).toBe(declared);
      const entities = normalized.entities as Array<{ name: string; catalog?: boolean }>;
      const catalog = new Set(entities.filter((e) => e.catalog).map((e) => e.name));
      for (const screen of normalized.screens) {
        if (screen.type === "form") expect(catalog.has(screen.entity ?? "")).toBe(false);
        for (const action of screen.actions ?? []) {
          if (action.kind === "navigate") continue;
          expect(catalog.has(action.entity ?? screen.entity ?? "")).toBe(false);
        }
      }
    }
  });

  it("游戏排行榜按分数排序，赛程按时间正序", () => {
    const sortOf = (template: string, screen: string) =>
      TEMPLATE_LIBRARY.find((t) => t.id === template)?.spec.screens.find((s) => s.id === screen)?.sort;
    expect(sortOf("game", "leaderboard")).toEqual({ field: "score" });
    expect(sortOf("sports", "match_list")).toEqual({ field: "date", ascending: true });
  });

  it("生成物 README 列出要录入的目录表", () => {
    const readme = renderGeneratedSupabaseReadme(["products", "orders"], { catalogTables: ["products"] });
    expect(readme).toContain("上线前录入目录数据");
    expect(readme).toContain("- **products**");
    expect(renderGeneratedSupabaseReadme(["orders"])).not.toContain("上线前录入目录数据");
  });
});
