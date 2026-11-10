import { describe, expect, it } from "vitest";
import { normalizeSpecForCodegen, presentEntities, seedRowsFor } from "@/lib/app-spec/entity-presentation";
import { getTemplateById } from "@/lib/app-spec/template-library";
import type { AppSpec } from "@/lib/app-spec/types";
import { buildPageContext, emitAppSchemaDart, emitKanbanPage } from "@/lib/flutter-codegen/emit-entity-pages";
import { buildWechatContext, emitWechatSchemaJs, wechatPageFiles } from "@/lib/wechat-codegen/emit-entity-pages";
import { buildHarmonyContext, emitHarmonyIndexEts, emitHarmonySchemaEts } from "@/lib/harmony-codegen/emit-entity-pages";

const spec = normalizeSpecForCodegen(getTemplateById("schedule")!.spec) as AppSpec;
const screen = (id: string) => spec.screens.find((item) => item.id === id)!;
const WEEK = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

describe("schedule week view", () => {
  it("shows courses by weekday sorted by start time and keeps the homework calendar", () => {
    expect(screen("timetable")).toMatchObject({ type: "kanban", entity: "course", sort: { field: "start_time", ascending: true } });
    expect(screen("homework_calendar")).toMatchObject({ type: "calendar", entity: "homework" });
    const course = presentEntities(spec).find((item) => item.name === "course")!;
    expect(course.statusField).toBe("day_of_week");
    expect(course.fields.find((field) => field.name === "day_of_week")!.options).toEqual(WEEK);
    expect(seedRowsFor(course).map((row) => row.start_time)).toEqual(["08:00", "10:00", "14:00", "16:00", "19:00", "08:00"]);
  });

  it("passes weekday column order and start-time sorting to all three stacks", () => {
    const flutter = emitKanbanPage(screen("timetable"), buildPageContext(spec));
    expect(flutter).toContain(`columns: const [${WEEK.map((day) => `"${day}"`).join(", ")}]`);
    expect(flutter).toContain('orderBy: "start_time",');
    const wechat = wechatPageFiles(screen("timetable"), buildWechatContext(spec))!.js;
    expect(wechat).toContain('"orderBy": "start_time"');
    expect(wechat).toContain('"columns": [');
    const harmony = emitHarmonyIndexEts(buildHarmonyContext(spec));
    expect(harmony).toContain("columns: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], orderBy: 'start_time', ascending: true");
  });

  it("shows class time and classroom on cards instead of the creation date", () => {
    const course = presentEntities(spec).find((item) => item.name === "course")!;
    expect(course).toMatchObject({ timeStartField: "start_time", timeEndField: "end_time", subtitleField: "classroom" });
    expect(course.dateField).toBeUndefined();
    const homework = presentEntities(spec).find((item) => item.name === "homework")!;
    expect(homework.timeStartField).toBeUndefined();
    expect(emitAppSchemaDart(buildPageContext(spec))).toContain('timeStartField: "start_time",\n  timeEndField: "end_time",');
    const wechat = emitWechatSchemaJs(buildWechatContext(spec));
    expect(wechat).toContain('"timeStartField": "start_time"');
    expect(wechat).toContain('"timeEndField": "end_time"');
    const harmony = emitHarmonySchemaEts(buildHarmonyContext(spec));
    expect(harmony).toContain("e.timeStartField = 'start_time'");
    expect(harmony).toContain("e.timeEndField = 'end_time'");
  });
});
