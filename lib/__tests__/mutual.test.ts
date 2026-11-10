import { describe, expect, it } from "vitest";
import { isUserDataEntity, normalizeSpecForCodegen, presentEntities, seedRowsFor } from "@/lib/app-spec/entity-presentation";
import { parseEntities, type AppSpecEntity } from "@/lib/app-spec/entity-scaffold";
import { generateCreateTableDDL } from "@/lib/app-spec/generate-ddl";
import { mutualTriggerSql, normalizeMutual } from "@/lib/app-spec/mutual";
import { getTemplateById } from "@/lib/app-spec/template-library";
import type { AppSpec } from "@/lib/app-spec/types";

const match: AppSpecEntity = {
  name: "match",
  fields: [
    { name: "id", type: "uuid", primary: true },
    { name: "user_id", type: "uuid" },
    { name: "matched_user_id", type: "uuid" },
    { name: "name", type: "string" },
    { name: "status", type: "string" },
    { name: "matched_at", type: "datetime" },
    { name: "room_id", type: "uuid" }
  ]
};
const rule = { target: "matched_user_id", status: "status", liked: "liked", matched: "matched", at: "matched_at", name: "name", room: "room_id" };

describe("mutual match rule", () => {
  it("keeps a rule whose fields exist with the right types", () => {
    expect(normalizeMutual(rule, match)).toEqual(rule);
    expect(normalizeMutual({ target: "matched_user_id", status: "status", liked: "liked", matched: "matched" }, match))
      .toEqual({ target: "matched_user_id", status: "status", liked: "liked", matched: "matched" });
  });

  it.each([
    ["missing target", { ...rule, target: "missing" }],
    ["target is not a user id", { ...rule, target: "name" }],
    ["status is not text", { ...rule, status: "matched_at" }],
    ["same value for liked and matched", { ...rule, matched: "liked" }],
    ["value is not an identifier", { ...rule, liked: "liked'; drop table matches; --" }],
    ["time field is text", { ...rule, at: "name" }],
    ["room is not a uuid", { ...rule, room: "name" }],
    ["unknown key", { ...rule, extra: "x" }],
    ["not an object", "matched_user_id"]
  ])("drops the whole rule when %s", (_label, value) => {
    expect(normalizeMutual(value, match)).toBeUndefined();
  });

  it("only creates chat rooms when the app has chat", () => {
    const withChat = mutualTriggerSql("matches", "user_id", rule, true).join("\n");
    const withoutChat = mutualTriggerSql("matches", "user_id", rule, false).join("\n");
    expect(withChat).toContain("insert into chat_rooms");
    expect(withChat).toContain("room_id = matched_room");
    expect(withoutChat).not.toContain("chat_rooms");
    expect(withoutChat).toContain("status = 'matched', matched_at = now()");
    expect(withChat).toContain("where user_id = new.matched_user_id and matched_user_id = new.user_id");
  });
});

describe("dating template", () => {
  const spec = normalizeSpecForCodegen(getTemplateById("dating")!.spec) as AppSpec;

  it("matches only on mutual likes and links the match to a chat room", () => {
    const entity = parseEntities(spec).find((item) => item.name === "match")!;
    expect(entity.mutual).toEqual(rule);
    const sql = generateCreateTableDDL(spec).fullSql;
    expect(sql).toContain("create trigger matches_mutual_match after insert or update of status on matches");
    expect(sql.indexOf("create trigger matches_mutual_match")).toBeGreaterThan(sql.indexOf("create or replace function add_chat_room_owner"));
  });

  it("likes the profile owner, not the profile row, and offers chat once matched", () => {
    const detail = spec.screens.find((screen) => screen.id === "profile_detail")!;
    expect(detail.actions![0]).toMatchObject({
      kind: "create", entity: "match", mergeOn: "matched_user_id",
      values: { matched_user_id: "$user_id", status: "liked" }
    });
    const matches = spec.screens.find((screen) => screen.id === "matches")!;
    expect(matches.actions).toEqual([
      expect.objectContaining({ label: "去聊天", kind: "navigate", to: "chat", when: { status: "matched" } })
    ]);
  });

  it("treats matches as the user's own records, not demo data or sports fixtures", () => {
    const entity = presentEntities(spec).find((item) => item.name === "match")!;
    expect(entity).toMatchObject({ label: "匹配", mutual: true, icon: "Icons.favorite_border" });
    expect(isUserDataEntity(entity)).toBe(true);
    const sports = presentEntities(normalizeSpecForCodegen(getTemplateById("sports")!.spec))
      .find((item) => item.name === "match")!;
    expect(sports.label).toBe("比赛");
    expect(isUserDataEntity(sports)).toBe(false);
  });

  it("gives public demo rows demo authors so likes and follows have a target offline", () => {
    const entities = presentEntities(spec);
    const profiles = seedRowsFor(entities.find((item) => item.name === "user_profile")!);
    expect(profiles.map((row) => row.user_id)).toEqual(
      ["seed-user-1", "seed-user-2", "seed-user-3", "seed-user-4", "seed-user-5", "seed-user-6"]);
    const shop = normalizeSpecForCodegen(getTemplateById("ecommerce")!.spec);
    const product = presentEntities(shop).find((item) => item.name === "product")!;
    expect(seedRowsFor(product).every((row) => row.owner_id === undefined && row.user_id === undefined)).toBe(true);
  });
});
