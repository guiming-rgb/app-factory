import type { AppSpec } from "./types";

export type WechatLoginMethod = "wechat" | "phone" | "none";

export type WechatSubPackage = {
  root: string;
  pages: string[];
  name?: string;
};

export type WechatMiniProgramTarget = {
  enabled: boolean;
  tabBar: string[];
  loginMethod: WechatLoginMethod;
  subPackages: WechatSubPackage[];
};

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

function normalizeLoginMethod(value: unknown): WechatLoginMethod {
  if (value === "wechat" || value === "phone" || value === "none") {
    return value;
  }
  return "wechat";
}

function normalizeSubPackages(value: unknown): WechatSubPackage[] {
  if (!Array.isArray(value)) return [];
  const out: WechatSubPackage[] = [];
  for (const item of value) {
    const rec = asRecord(item);
    const root = typeof rec.root === "string" ? rec.root.trim() : "";
    const pages = Array.isArray(rec.pages)
      ? rec.pages.filter((p): p is string => typeof p === "string" && !!p.trim())
      : [];
    if (!root || pages.length === 0) continue;
    out.push({
      root: root.replace(/^\/+|\/+$/g, ""),
      pages: pages.map((p) => p.replace(/^\/+/, "")),
      name: typeof rec.name === "string" ? rec.name.trim() : undefined
    });
  }
  return out;
}

const MAX_WECHAT_TAB_BAR = 5;
const PRIMARY_HOME_TYPES = new Set(["dashboard", "card_grid"]);

function cleanTabIds(raw: unknown, validIds: Set<string> | null): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    if (validIds && !validIds.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function alignPrimaryHomeInTabBar(
  tabBar: string[],
  navigationTabs: string[] | undefined,
  screens: AppSpec["screens"] | undefined,
): string[] {
  const firstNavId = navigationTabs?.[0];
  if (!firstNavId || !screens?.length) return tabBar;
  const firstNavScreen = screens.find((s) => s.id === firstNavId);
  if (!firstNavScreen || !PRIMARY_HOME_TYPES.has(firstNavScreen.type)) {
    return tabBar;
  }
  if (tabBar[0] === firstNavId) return tabBar;

  const promoted = [firstNavId, ...tabBar.filter((id) => id !== firstNavId)];
  if (promoted.length <= MAX_WECHAT_TAB_BAR) {
    return promoted;
  }
  if (!promoted.includes("profile")) {
    return promoted.slice(0, MAX_WECHAT_TAB_BAR);
  }
  const withoutProfile = promoted.filter((id) => id !== "profile");
  return [...withoutProfile.slice(0, MAX_WECHAT_TAB_BAR - 1), "profile"];
}

function defaultTabBar(
  partialTabBar: unknown,
  minimalTabBar: unknown,
  navigationTabs: string[] | undefined,
  screens: AppSpec["screens"] | undefined,
): string[] {
  const validIds = screens?.length ? new Set(screens.map((s) => s.id)) : null;

  const partialIds = cleanTabIds(partialTabBar, validIds);
  if (partialIds.length >= 2) {
    return alignPrimaryHomeInTabBar(partialIds, navigationTabs, screens);
  }

  const navIds = cleanTabIds(navigationTabs, validIds);
  if (partialIds.length === 1) {
    const merged = [...new Set([...partialIds, ...navIds])];
    if (merged.length >= 2) {
      return alignPrimaryHomeInTabBar(merged, navigationTabs, screens);
    }
    return alignPrimaryHomeInTabBar(partialIds, navigationTabs, screens);
  }

  if (navIds.length >= 2) {
    return alignPrimaryHomeInTabBar(navIds, navigationTabs, screens);
  }

  const minimalIds = cleanTabIds(minimalTabBar, validIds);
  if (minimalIds.length > 0) {
    return alignPrimaryHomeInTabBar(minimalIds, navigationTabs, screens);
  }

  if (navIds.length > 0) {
    return alignPrimaryHomeInTabBar(navIds, navigationTabs, screens);
  }

  return ["main_list", "profile"];
}

/** 补齐 targets.wechatMiniProgram（阶段 C 完整 Spec） */
export function normalizeWechatMiniProgramTarget(
  partialWechat: unknown,
  minimalWechat: unknown,
  navigationTabs?: string[],
  screens?: AppSpec["screens"],
): WechatMiniProgramTarget {
  const partial = asRecord(partialWechat);
  const minimal = asRecord(minimalWechat);
  const enabled = partial.enabled !== false && minimal.enabled !== false;

  return {
    enabled,
    tabBar: defaultTabBar(
      partial.tabBar,
      minimal.tabBar,
      navigationTabs,
      screens,
    ),
    loginMethod: normalizeLoginMethod(
      partial.loginMethod ?? minimal.loginMethod
    ),
    subPackages: normalizeSubPackages(
      partial.subPackages ?? minimal.subPackages
    )
  };
}
