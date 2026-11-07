/**
 * B2: Flutter extended 页 Mustache 上下文构建
 */
import type { AppSpec, AppSpecScreen } from "@/lib/app-spec/types";
import { escapeDartString } from "@/lib/flutter-codegen/emit-extended/shared";
import { flutterPageClassName } from "@/lib/flutter-codegen/screen-page-names";

export function buildOnboardingPageContext(
  screen: AppSpecScreen,
  _spec: AppSpec,
): Record<string, string> {
  return {
    className: flutterPageClassName(screen),
    title: escapeDartString(screen.title),
  };
}
