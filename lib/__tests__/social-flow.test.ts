import { describe, expect, it } from "vitest";
import { isUserDataEntity, normalizeSpecForCodegen, presentEntities } from "@/lib/app-spec/entity-presentation";
import { parseEntities } from "@/lib/app-spec/entity-scaffold";
import { generateCreateTableDDL } from "@/lib/app-spec/generate-ddl";
import { getTemplateById } from "@/lib/app-spec/template-library";
import type { AppSpec } from "@/lib/app-spec/types";
import { buildPageContext, emitEntityListPage } from "@/lib/flutter-codegen/emit-entity-pages";
import { buildWechatContext, wechatPageFiles } from "@/lib/wechat-codegen/emit-entity-pages";
import { buildHarmonyContext, emitHarmonyScreenPage } from "@/lib/harmony-codegen/emit-entity-pages";

const spec = normalizeSpecForCodegen(getTemplateById("social")!.spec) as AppSpec;
const screen = (id: string) => spec.screens.find((item) => item.id === id)!;

describe("social template", () => {
  it("follows the post author and lists only followed authors' posts", () => {
    const actions = screen("post_detail").actions!;
    expect(actions.find((action) => action.label === "关注作者")).toMatchObject({
      kind: "create", entity: "follow", values: { followee_id: "$user_id", name: "$author_name" }, mergeOn: "followee_id"
    });
    expect(screen("following_feed")).toMatchObject({
      type: "list", entity: "post", within: { field: "user_id", entity: "follow", value: "followee_id" }
    });
    expect(screen("following").actions).toEqual([
      expect.objectContaining({ label: "取消关注", kind: "delete", confirm: expect.any(String) })
    ]);
    const follow = presentEntities(spec).find((item) => item.name === "follow")!;
    expect(follow.label).toBe("关注");
    expect(isUserDataEntity(follow)).toBe(true);
  });

  it("reposts by opening the post form with the original content and a link back", () => {
    const repost = screen("post_detail").actions!.find((action) => action.label === "转发")!;
    expect(repost).toMatchObject({ kind: "navigate", to: "create_post?content=$content&topic_id=$topic_id&original_post_id=$id" });
    const post = presentEntities(spec).find((item) => item.name === "post")!;
    expect(post.fields.find((field) => field.name === "original_post_id")).toMatchObject({ kind: "relation", target: "posts", label: "转发自" });
  });

  it("counts likes, comments and reposts from records anyone can see", () => {
    const post = parseEntities(spec).find((item) => item.name === "post")!;
    expect(post.derived!.map((item) => [item.field, item.terms[0].entity, item.terms[0].match])).toEqual([
      ["likes", "post_like", { post_id: "id" }],
      ["comments", "comment", { post_id: "id" }],
      ["shares", "post", { original_post_id: "id" }]
    ]);
    expect(generateCreateTableDDL(spec).fullSql).toContain('create policy "所有用户可查看post_like" on post_likes for select using (true);');
    expect(screen("liked_posts").mine).toBe(true);
  });

  it("passes the list scopes to all three stacks", () => {
    const flutter = emitEntityListPage(screen("following_feed"), buildPageContext(spec));
    expect(flutter).toContain('within: const ListWithin(field: "user_id", table: "follows", value: "followee_id")');
    expect(emitEntityListPage(screen("liked_posts"), buildPageContext(spec))).toContain("mine: true,");
    const wechat = wechatPageFiles(screen("following_feed"), buildWechatContext(spec))!.js;
    expect(wechat).toContain('"table": "follows"');
    const harmony = emitHarmonyScreenPage(screen("following_feed"), buildHarmonyContext(spec)).source;
    expect(harmony).toContain("withinTable: 'follows'");
    expect(emitHarmonyScreenPage(screen("liked_posts"), buildHarmonyContext(spec)).source).toContain("mineField: 'owner_id'");
  });
});

describe("list scope normalization", () => {
  it("drops a scope that points at a missing entity or field", () => {
    const broken = structuredClone(getTemplateById("social")!.spec);
    const feed = broken.screens.find((item) => item.id === "following_feed")!;
    feed.within = { field: "user_id", entity: "follow", value: "missing" };
    Object.assign(broken.screens.find((item) => item.id === "liked_posts")!, { mine: "yes" });
    const normalized = normalizeSpecForCodegen(broken);
    expect(normalized.screens.find((item) => item.id === "following_feed")).not.toHaveProperty("within");
    expect(normalized.screens.find((item) => item.id === "liked_posts")).not.toHaveProperty("mine");
  });
});
