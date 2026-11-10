import { detectIndustry } from "./industry";
import type { PresentedEntity } from "./entity-presentation";
import type { AppSpec } from "./types";

/**
 * 天气类 App 的「今日」页用真实天气接口：城市表提供经纬度。
 * 三栈都用这个判断，Flutter 走 industry-weather 模板，小程序和鸿蒙走运行时的天气页。
 */
export function weatherCityEntity(spec: AppSpec, entities: PresentedEntity[]): PresentedEntity | undefined {
  if (detectIndustry(spec as unknown as Record<string, unknown>) !== "weather") return undefined;
  const located = entities.filter((entity) =>
    entity.fields.some((field) => field.name === "latitude") && entity.fields.some((field) => field.name === "longitude"));
  return located.find((entity) => /city/.test(entity.name.toLowerCase())) ?? located[0];
}
