import { describe, expect, it } from "vitest";
import { isUserDataEntity, normalizeSpecForCodegen, presentEntities, seedRowsFor, swipeFacts } from "@/lib/app-spec/entity-presentation";
import { mutualTriggerSql } from "@/lib/app-spec/mutual";
import { getTemplateById } from "@/lib/app-spec/template-library";
import type { AppSpec } from "@/lib/app-spec/types";
import { buildPageContext, emitSwipePage } from "@/lib/flutter-codegen/emit-entity-pages";
import { buildWechatContext, wechatPageFiles } from "@/lib/wechat-codegen/emit-entity-pages";
import { buildHarmonyContext, emitHarmonyIndexEts, emitHarmonySchemaEts } from "@/lib/harmony-codegen/emit-entity-pages";

const spec = normalizeSpecForCodegen(getTemplateById("dating")!.spec) as AppSpec;
const discover = spec.screens.find((screen) => screen.id === "discover")!;
const entity = (name: string) => presentEntities(spec).find((item) => item.name === name)!;

describe("dating swipe cards", () => {
  it("swipes right to like and left to skip, never showing people already handled", () => {
    expect(discover).toMatchObject({ type: "swipe", entity: "user_profile", filters: ["gender"] });
    expect(discover.actions!.map((action) => [action.label, action.swipe, action.entity])).toEqual([
      ["喜欢", "right", "match"], ["跳过", "left", "dislike"]
    ]);
    expect(discover.without).toEqual([
      { field: "user_id", entity: "match", value: "matched_user_id" },
      { field: "user_id", entity: "dislike", value: "disliked_user_id" }
    ]);
    expect(isUserDataEntity(entity("dislike"))).toBe(true);
    expect(entity("dislike").label).toBe("跳过");
  });

  it("shows adult ages and real-looking profiles, with short facts on the card", () => {
    const profile = entity("user_profile");
    const rows = seedRowsFor(profile);
    expect(rows.every((row) => Number(row.age) >= 18)).toBe(true);
    expect(rows.map((row) => row.display_name)).toEqual(["小雨", "阿杰", "林夕", "木子", "晴天", "Leo"]);
    expect(String(rows[0].location)).toContain("·");
    expect(swipeFacts(profile)).toEqual(["age", "location", "verified", "gender"]);
  });

  it("drops scopes and swipe directions that point nowhere", () => {
    const broken = structuredClone(getTemplateById("dating")!.spec) as AppSpec;
    const screen = (broken.screens.find((item) => item.id === "discover") ?? broken.screens[0]);
    Object.assign(screen, {
      type: "swipe", entity: "user_profile",
      without: [{ field: "missing", entity: "match", value: "matched_user_id" }, { field: "user_id", entity: "ghost", value: "x" }],
      actions: [{ label: "喜欢", kind: "create", entity: "match", swipe: "up" }]
    });
    const normalized = normalizeSpecForCodegen(broken).screens.find((item) => item.id === screen.id)!;
    expect(normalized).not.toHaveProperty("without");
    expect(normalized.actions![0]).not.toHaveProperty("swipe");
  });

  it("re-runs the match trigger when a like is merged back into an existing row", () => {
    const sql = mutualTriggerSql("matches", "user_id", { target: "matched_user_id", status: "status", liked: "liked", matched: "matched" }, false).join("\n");
    expect(sql).toContain("after insert or update of status on matches");
  });

  it("emits the swipe deck on all three stacks", () => {
    const flutter = emitSwipePage(discover, buildPageContext(spec));
    expect(flutter).toContain("EntitySwipeView(");
    expect(flutter).toContain('right: const EntityAction(label: "喜欢"');
    expect(flutter).toContain('left: const EntityAction(label: "跳过"');
    expect(flutter).toContain('ListWithin(field: "user_id", table: "dislikes", value: "disliked_user_id")');
    expect(flutter).toContain('facts: const ["age", "location", "verified", "gender"]');
    const wechat = wechatPageFiles(discover, buildWechatContext(spec))!;
    expect(wechat.wxml).toContain("entity-swipe.wxml");
    expect(wechat.js).toContain("swipePage");
    expect(wechat.js).toContain('"table": "dislikes"');
    const harmony = emitHarmonyIndexEts(buildHarmonyContext(spec));
    expect(harmony).toContain("import { SwipeView } from '../runtime/SwipeViews'");
    expect(harmony).toContain("withoutTables: ['matches', 'dislikes']");
    expect(emitHarmonySchemaEts(buildHarmonyContext(spec))).toContain(".swipe = 'right'");
  });
});
