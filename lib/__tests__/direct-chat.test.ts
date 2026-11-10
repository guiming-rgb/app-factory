import { describe, expect, it } from "vitest";
import { directTriggerSql, normalizeDirect } from "@/lib/app-spec/direct-chat";
import { normalizeSpecForCodegen } from "@/lib/app-spec/entity-presentation";
import { parseEntities, type AppSpecEntity } from "@/lib/app-spec/entity-scaffold";
import { generateCreateTableDDL } from "@/lib/app-spec/generate-ddl";
import { getTemplateById } from "@/lib/app-spec/template-library";
import type { AppSpec } from "@/lib/app-spec/types";

const entity: AppSpecEntity = {
  name: "direct_chat",
  fields: [
    { name: "id", type: "uuid", primary: true },
    { name: "peer_id", type: "uuid" },
    { name: "name", type: "string" },
    { name: "room_id", type: "uuid" }
  ]
};

describe("direct message rule", () => {
  it("keeps a rule pointing at two user-id fields", () => {
    expect(normalizeDirect({ target: "peer_id", room: "room_id" }, entity)).toEqual({ target: "peer_id", room: "room_id" });
  });

  it.each([
    { target: "name", room: "room_id" },
    { target: "peer_id", room: "name" },
    { target: "peer_id", room: "peer_id" },
    { target: "peer_id", room: "room_id", extra: "x" },
    { target: "peer_id; drop table chat_rooms", room: "room_id" }
  ])("drops an invalid rule %j", (rule) => {
    expect(normalizeDirect(rule, entity)).toBeUndefined();
  });

  it("reuses the pair's room in either direction and names new rooms after both nicknames", () => {
    const sql = directTriggerSql("direct_chats", "owner_id", { target: "peer_id", room: "room_id" }).join("\n");
    expect(sql).toContain("(owner_id = new.peer_id and peer_id = new.owner_id)");
    expect(sql).toContain("from nicknames where id = new.owner_id");
    expect(sql).toContain("create trigger direct_chats_open_direct before insert on direct_chats");
  });
});

describe("photo community direct messages", () => {
  const spec = normalizeSpecForCodegen(getTemplateById("photo_share")!.spec) as AppSpec;

  it("opens a DM from a photo and lists DMs in a chat screen", () => {
    const action = spec.screens.find((screen) => screen.id === "photo_detail")!.actions!.find((item) => item.label === "私信")!;
    expect(action).toMatchObject({
      kind: "create", entity: "direct_chat", values: { peer_id: "$user_id" }, mergeOn: "peer_id", to: "messages"
    });
    expect(spec.screens.find((screen) => screen.id === "messages")).toMatchObject({ type: "chat" });
    expect(parseEntities(spec).find((item) => item.name === "direct_chat")!.direct).toEqual({ target: "peer_id", room: "room_id" });
    expect(generateCreateTableDDL(spec).fullSql).toContain("create trigger direct_chats_open_direct");
  });
});
