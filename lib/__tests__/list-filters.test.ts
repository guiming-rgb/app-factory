import { describe, expect, it } from "vitest";
import { normalizeSpecForCodegen } from "@/lib/app-spec/entity-presentation";
import { getTemplateById } from "@/lib/app-spec/template-library";
import type { AppSpec } from "@/lib/app-spec/types";
import { buildPageContext, emitEntityListPage } from "@/lib/flutter-codegen/emit-entity-pages";
import { buildWechatContext, wechatPageFiles } from "@/lib/wechat-codegen/emit-entity-pages";
import { buildHarmonyContext, emitHarmonyIndexEts } from "@/lib/harmony-codegen/emit-entity-pages";

const dating = normalizeSpecForCodegen(getTemplateById("dating")!.spec) as AppSpec;
const hotel = normalizeSpecForCodegen(getTemplateById("hotel_booking")!.spec) as AppSpec;
const screen = (spec: AppSpec, id: string) => spec.screens.find((item) => item.id === id)!;

describe("list filters", () => {
  it("filters dating profiles by gender and hotels by grade", () => {
    expect(screen(dating, "discover").filters).toEqual(["gender"]);
    expect(screen(hotel, "hotel_list").filters).toEqual(["grade"]);
  });

  it("passes the filter fields to all three stacks", () => {
    expect(emitEntityListPage(screen(dating, "discover"), buildPageContext(dating))).toContain('filters: const ["gender"],');
    expect(wechatPageFiles(screen(hotel, "hotel_list"), buildWechatContext(hotel))!.js).toContain('"filters": [');
    expect(emitHarmonyIndexEts(buildHarmonyContext(dating))).toContain("filterFields: ['gender']");
  });

  it("drops filters on fields without options or missing from the entity", () => {
    const broken = structuredClone(getTemplateById("dating")!.spec);
    Object.assign(broken.screens.find((item) => item.id === "discover")!, { filters: ["bio", "missing"] });
    expect(normalizeSpecForCodegen(broken).screens.find((item) => item.id === "discover")).not.toHaveProperty("filters");
  });
});
