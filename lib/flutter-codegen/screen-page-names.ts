import type { AppSpecScreen } from "@/lib/app-spec/types";

/**
 * Flutter 页面命名的唯一来源。
 * 路由（pageWidgetRef）和所有 emitter 都从这里取类名和文件名，不许两边各写一套。
 */

export function pascalCase(id: string): string {
  return id
    .split(/[_-]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join("");
}

/** 屏幕类型 → 页面类名后缀 + 文件名后缀 */
const TYPED_PAGES: Record<string, { classSuffix: string; fileSuffix: string }> = {
  map: { classSuffix: "MapPage", fileSuffix: "_map_page" },
  chat: { classSuffix: "ChatListPage", fileSuffix: "_chat_page" },
  call: { classSuffix: "CallPage", fileSuffix: "_call_page" },
  payment: { classSuffix: "CheckoutPage", fileSuffix: "_payment_page" },
  iot: { classSuffix: "BLEScannerPage", fileSuffix: "_iot_page" },
  game: { classSuffix: "GamePage", fileSuffix: "_game_page" },
  ar: { classSuffix: "ARViewPage", fileSuffix: "_ar_page" },
  medical: { classSuffix: "HealthDashboardPage", fileSuffix: "_medical_page" },
  automotive: { classSuffix: "CarDashboardPage", fileSuffix: "_auto_page" },
  banking: { classSuffix: "BankingPaymentPage", fileSuffix: "_banking_page" },
  insurance: { classSuffix: "InsurancePage", fileSuffix: "_insurance_page" },
  kyc: { classSuffix: "KYCVerificationPage", fileSuffix: "_kyc_page" },
  dashboard: { classSuffix: "DashboardPage", fileSuffix: "_dashboard_page" },
  card_grid: { classSuffix: "CardGridPage", fileSuffix: "_grid_page" },
  calendar: { classSuffix: "CalendarPage", fileSuffix: "_calendar_page" },
  chart: { classSuffix: "ChartPage", fileSuffix: "_chart_page" },
  kanban: { classSuffix: "KanbanPage", fileSuffix: "_kanban_page" },
  swipe: { classSuffix: "SwipePage", fileSuffix: "_swipe_page" },
  onboarding: { classSuffix: "OnboardingPage", fileSuffix: "_onboarding_page" },
  detail: { classSuffix: "DetailPage", fileSuffix: "_detail_page" },
  form: { classSuffix: "FormPage", fileSuffix: "_form_page" },
};

type ScreenRef = Pick<AppSpecScreen, "id" | "type">;

export function isTypedFlutterPage(type: string): boolean {
  return type in TYPED_PAGES;
}

export function flutterPageClassName(screen: ScreenRef): string {
  const typed = TYPED_PAGES[screen.type];
  return `${pascalCase(screen.id)}${typed?.classSuffix ?? "Page"}`;
}

export function flutterPageFileName(screen: ScreenRef): string {
  const typed = TYPED_PAGES[screen.type];
  return `${screen.id}${typed?.fileSuffix ?? "_page"}.dart`;
}

/** 写死类名的 emitter：生成后要改成 flutterPageClassName 的结果 */
const FIXED_CLASS_NAMES: Record<string, string> = {
  chat: "ChatListPage",
  call: "CallPage",
  payment: "CheckoutPage",
  iot: "BLEScannerPage",
  game: "GamePage",
  ar: "ARViewPage",
  medical: "HealthDashboardPage",
  automotive: "CarDashboardPage",
  banking: "BankingPaymentPage",
  insurance: "InsurancePage",
  kyc: "KYCVerificationPage",
};

/** 把写死的页面类名（含 _XxxState）换成路由引用的类名 */
export function applyFlutterPageClassName(content: string, screen: ScreenRef): string {
  const fixed = FIXED_CLASS_NAMES[screen.type];
  if (!fixed) return content;
  const target = flutterPageClassName(screen);
  const pattern = new RegExp(`(?<![A-Za-z0-9])(_?)${fixed}(State)?\\b`, "g");
  return content.replace(pattern, (_, prefix: string, state?: string) =>
    `${prefix}${target}${state ?? ""}`,
  );
}
