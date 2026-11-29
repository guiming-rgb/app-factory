import type { AppSpec } from "./types";

const TAB_ELIGIBLE_TYPES = new Set([
  "list",
  "placeholder",
  "detail",
  "dashboard",
  "card_grid",
  "calendar",
  "chart",
]);

const MAX_NORMALIZED_TABS = 5;

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

/** 查找应排在首 Tab 的首页型页面（优先 dashboard，其次 id 为 home/today 的 card_grid） */
function findPrimaryHomeScreen(
  screens: AppSpec["screens"],
): AppSpec["screens"][number] | undefined {
  return (
    screens.find((s) => s.type === "dashboard") ??
    screens.find(
      (s) => (s.id === "home" || s.id === "today") && s.type === "card_grid",
    )
  );
}

/** 将首页 screen 排入 tabs[0]，同时保持总数 <= 5 且保留末尾 profile */
function promoteHomeTab(tabs: string[], homeId: string): string[] {
  const withoutHome = tabs.filter((id) => id !== homeId);
  const promoted = [homeId, ...withoutHome];
  if (promoted.length <= MAX_NORMALIZED_TABS) {
    return promoted;
  }
  const hasProfile = promoted.includes("profile");
  if (!hasProfile) {
    return promoted.slice(0, MAX_NORMALIZED_TABS);
  }
  const withoutProfile = promoted.filter((id) => id !== "profile");
  return [...withoutProfile.slice(0, MAX_NORMALIZED_TABS - 1), "profile"];
}

/** 将 navigation.tabs 规整为存在的、适合做 Tab 的 screen id */
export function normalizeSpecNavigation(
  screens: AppSpec["screens"],
  navigation: unknown,
  minimal: AppSpec
): AppSpec["navigation"] {
  const nav = asRecord(navigation);
  const byId = new Map(screens.map((s) => [s.id, s]));

  const isTabEligible = (id: string) => {
    const screen = byId.get(id);
    return !!screen && TAB_ELIGIBLE_TYPES.has(screen.type);
  };

  let tabs = Array.isArray(nav.tabs)
    ? [...new Set(
        nav.tabs
          .map((item) => String(item ?? "").trim())
          .filter((id) => byId.has(id)),
      )]
    : [];

  tabs = tabs.filter(isTabEligible);

  const primaryHome = findPrimaryHomeScreen(screens);
  if (primaryHome) {
    tabs = promoteHomeTab(tabs, primaryHome.id);
  }

  if (tabs.length < 2) {
    for (const screen of screens) {
      if (!TAB_ELIGIBLE_TYPES.has(screen.type)) {
        continue;
      }
      if (!tabs.includes(screen.id)) {
        tabs.push(screen.id);
      }
      if (tabs.length >= 2) {
        break;
      }
    }
  }

  if (tabs.length < 2) {
    tabs = [...(minimal.navigation?.tabs ?? [])];
  }

  return {
    ...asRecord(minimal.navigation),
    ...nav,
    tabs
  };
}
