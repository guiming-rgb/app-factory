import { describe, expect, it } from "vitest";
import { normalizeSpecForCodegen, presentEntities, seedRowsFor } from "@/lib/app-spec/entity-presentation";
import { getTemplateById } from "@/lib/app-spec/template-library";
import type { AppSpec } from "@/lib/app-spec/types";
import { buildWechatContext, wechatPageFiles } from "@/lib/wechat-codegen/emit-entity-pages";
import { buildHarmonyContext, emitHarmonyIndexEts } from "@/lib/harmony-codegen/emit-entity-pages";

const weather = normalizeSpecForCodegen(getTemplateById("weather")!.spec) as AppSpec;
const finance = normalizeSpecForCodegen(getTemplateById("finance_tracker")!.spec) as AppSpec;

describe("weather today page", () => {
  it("uses the real forecast page in the mini program instead of a record-count dashboard", () => {
    const today = weather.screens.find((screen) => screen.id === "today")!;
    const files = wechatPageFiles(today, buildWechatContext(weather))!;
    expect(files.js).toContain("weatherPage");
    expect(files.js).toContain('"entity": "city"');
    expect(files.wxml).toContain("entity-weather.wxml");
    const home = finance.screens.find((screen) => screen.id === "home")!;
    expect(wechatPageFiles(home, buildWechatContext(finance))!.js).toContain("dashboardPage");
  });

  it("uses the real forecast view on HarmonyOS and imports it only where needed", () => {
    const index = emitHarmonyIndexEts(buildHarmonyContext(weather));
    expect(index).toContain("WeatherView({ cityTable: 'cities'");
    expect(index).toContain("import { WeatherView } from '../runtime/WeatherViews'");
    expect(emitHarmonyIndexEts(buildHarmonyContext(finance))).not.toContain("WeatherViews");
  });

  it("names demo cities after their coordinates so the forecast matches the city", () => {
    const city = presentEntities(weather).find((entity) => entity.name === "city")!;
    const rows = seedRowsFor(city);
    expect(rows.map((row) => [row.name, row.latitude])).toEqual([
      ["北京", 39.9], ["上海", 31.2], ["广州", 23.1], ["深圳", 22.5], ["成都", 30.6], ["杭州", 30.3]
    ]);
    const hotel = presentEntities(normalizeSpecForCodegen(getTemplateById("hotel_booking")!.spec)).find((entity) => entity.name === "hotel")!;
    expect(seedRowsFor(hotel)[0].name).not.toBe("北京");
  });
});
