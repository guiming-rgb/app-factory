import type { AppSpec, AppSpecScreen } from "@/lib/app-spec/types";
import { isTodoAppSpec } from "@/lib/app-spec/detect-todo-app";
import { isListScreen } from "@/lib/app-spec/resolve-list-screen";
import { resolveTabScreens } from "@/lib/app-spec/resolve-tabs";
import { routePath } from "./emit-entity-pages";
import {
  flutterPageClassName,
  flutterPageFileName,
  pascalCase
} from "./screen-page-names";

export { pascalCase, resolveTabScreens };

const PROFILE_TAB_ID = "profile";

/** "我的"页有专门的实现，其余 placeholder 屏幕生成总览页 */
function isProfileScreen(screen: AppSpecScreen): boolean {
  return screen.id === PROFILE_TAB_ID ||
    (screen.type === "placeholder" && /profile|mine|account/.test(screen.id));
}

export function pageWidgetRef(
  screen: AppSpecScreen,
  options?: { spec?: AppSpec }
): {
  importPath: string;
  className: string;
  needsGenerated: boolean;
} {
  if (options?.spec && isTodoAppSpec(options.spec) && isListScreen(screen, options.spec)) {
    return {
      importPath: "../features/todo_list/presentation/todo_list_page.dart",
      className: "TodoListPage",
      needsGenerated: false
    };
  }
  if (isProfileScreen(screen)) {
    return {
      importPath: "../features/profile/presentation/profile_page.dart",
      className: "ProfilePage",
      needsGenerated: false
    };
  }
  return {
    importPath: `../generated/pages/${flutterPageFileName(screen)}`,
    className: flutterPageClassName(screen),
    needsGenerated: true
  };
}

function tabIcon(screen: AppSpecScreen): string {
  if (isProfileScreen(screen)) return "Icons.person";
  if (screen.type === "list") return "Icons.list_alt";
  if (screen.type === "chat") return "Icons.chat_bubble_outline";
  if (screen.type === "dashboard" || screen.type === "chart") return "Icons.insights_outlined";
  return "Icons.widgets_outlined";
}

/** 页面怎么接路由参数：详情要 id，表单要编辑 id 和预填，列表要过滤条件 */
function goRoute(screen: AppSpecScreen, spec: AppSpec, indent: string): string {
  const ref = pageWidgetRef(screen, { spec });
  const path = routePath(screen.id);
  const generated = ref.needsGenerated;
  if (screen.type === "detail" && generated) {
    return `${indent}GoRoute(
${indent}  path: "${path}/:itemId",
${indent}  builder: (context, state) => ${ref.className}(
${indent}    itemId: state.pathParameters["itemId"] ?? "",
${indent}  ),
${indent}),`;
  }
  if (screen.type === "form" && generated) {
    return `${indent}GoRoute(
${indent}  path: "${path}",
${indent}  builder: (context, state) => ${ref.className}(
${indent}    itemId: state.uri.queryParameters["id"],
${indent}    initial: state.uri.queryParameters,
${indent}  ),
${indent}),`;
  }
  if ((screen.type === "list" || screen.type === "card_grid") && generated) {
    return `${indent}GoRoute(
${indent}  path: "${path}",
${indent}  builder: (context, state) => ${ref.className}(
${indent}    where: state.uri.queryParameters,
${indent}  ),
${indent}),`;
  }
  return `${indent}GoRoute(
${indent}  path: "${path}",
${indent}  builder: (context, state) => const ${ref.className}(),
${indent}),`;
}

/** 没有声明详情页或表单页的实体走这组通用路由 */
const ENTITY_ROUTES = `        GoRoute(
          path: "/entity/:table/new",
          builder: (context, state) {
            final entity = EntityRegistry.byTable(state.pathParameters["table"] ?? "");
            if (entity == null) return const _MissingPage();
            return EntityFormView(
              entity: entity,
              title: entity.label,
              itemId: state.uri.queryParameters["id"],
              initial: state.uri.queryParameters,
            );
          },
        ),
        GoRoute(
          path: "/entity/:table/:id",
          builder: (context, state) {
            final entity = EntityRegistry.byTable(state.pathParameters["table"] ?? "");
            if (entity == null) return const _MissingPage();
            return EntityDetailView(
              entity: entity,
              itemId: state.pathParameters["id"] ?? "",
            );
          },
        ),
        GoRoute(
          path: "/entity/:table",
          builder: (context, state) {
            final entity = EntityRegistry.byTable(state.pathParameters["table"] ?? "");
            if (entity == null) return const _MissingPage();
            return EntityListView(
              entity: entity,
              title: entity.label,
              where: state.uri.queryParameters,
            );
          },
        ),`;

export function emitAppRouterDart(
  spec: AppSpec,
  complianceRoutes?: Array<{ route: string; widget: string; importPath: string }>
): string {
  const tabs = resolveTabScreens(spec);
  const imports = new Set<string>();
  const branches: string[] = [];
  const extraRoutes: string[] = [];

  for (const screen of tabs) {
    imports.add(`import "${pageWidgetRef(screen, { spec }).importPath}";`);
    branches.push(`          StatefulShellBranch(
            routes: [
${goRoute(screen, spec, "              ")}
            ],
          ),`);
  }

  const nonTabScreens = (spec.screens ?? []).filter(
    (s) => !tabs.some((t) => t.id === s.id)
  );
  for (const screen of nonTabScreens) {
    imports.add(`import "${pageWidgetRef(screen, { spec }).importPath}";`);
    extraRoutes.push(goRoute(screen, spec, "        "));
  }

  imports.add('import "../features/auth/presentation/login_page.dart";');
  imports.add('import "../features/auth/presentation/register_page.dart";');
  extraRoutes.push(`        GoRoute(path: "/login", builder: (_, __) => const LoginPage()),`);
  extraRoutes.push(`        GoRoute(path: "/register", builder: (_, __) => const RegisterPage()),`);

  const hasCatalog = (spec.entities ?? []).some(
    (e) => (e as { catalog?: boolean }).catalog === true
  );
  if (hasCatalog) {
    imports.add('import "../features/admin/catalog_admin_page.dart";');
    extraRoutes.push(`        GoRoute(path: "/admin/catalog", builder: (_, __) => const CatalogAdminPage()),`);
  }

  if (complianceRoutes) {
    for (const er of complianceRoutes) {
      imports.add(`import "${er.importPath}";`);
      extraRoutes.push(`        GoRoute(path: "${er.route}", builder: (_, __) => const ${er.widget}()),`);
    }
  }
  extraRoutes.push(ENTITY_ROUTES);

  const destinations = tabs
    .map(
      (s) => `                NavigationDestination(
                  icon: Icon(${tabIcon(s)}),
                  label: "${escapeDartString(s.title)}",
                ),`
    )
    .join("\n");

  const initial = routePath(tabs[0]?.id ?? "main_list");

  return `import "package:flutter/material.dart";
import "package:go_router/go_router.dart";

import "../core/entity/entity_detail_view.dart";
import "../core/entity/entity_form_view.dart";
import "../core/entity/entity_list_view.dart";
import "../core/entity/entity_schema.dart";
import "../generated/custom_features.dart";
${[...imports].join("\n")}

final GlobalKey<NavigatorState> rootNavigatorKey = GlobalKey<NavigatorState>();

class _MissingPage extends StatelessWidget {
  const _MissingPage();

  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(),
        body: const Center(child: Text("这个页面不存在")),
      );
}

GoRouter createAppRouter() {
  return GoRouter(
    navigatorKey: rootNavigatorKey,
    initialLocation: "${initial}",
    routes: [
      StatefulShellRoute.indexedStack(
        builder: (context, state, navigationShell) {
          return Scaffold(
            body: navigationShell,
            bottomNavigationBar: NavigationBar(
              selectedIndex: navigationShell.currentIndex,
              onDestinationSelected: navigationShell.goBranch,
              destinations: const [
${destinations}
              ],
            ),
          );
        },
        branches: [
${branches.join("\n")}
        ],
      ),
      ...buildCustomFeatureRoutes(),
${extraRoutes.join("\n")}
    ],
  );
}
`;
}

export function escapeDartString(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$");
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function patchWebIndexHtml(
  content: string,
  displayName: string,
  description: string
): string {
  return content
    .replaceAll("{{projectName}}", escapeHtml(displayName))
    .replaceAll("{{description}}", escapeHtml(description));
}

export function patchWebManifestJson(
  content: string,
  displayName: string,
  description: string
): string {
  const esc = (s: string) => JSON.stringify(s).slice(1, -1);
  return content
    .replaceAll("{{projectName}}", esc(displayName))
    .replaceAll("{{description}}", esc(description));
}

export function patchAppTitle(content: string, displayName: string): string {
  const escaped = escapeDartString(displayName);
  return content.replace(
    /title: "[^"]*"/,
    `title: "${escaped}"`
  );
}

export function patchPubspecName(
  content: string,
  appName: string,
  displayName: string
): string {
  const safeName = appName.replace(/[^a-z0-9_]/g, "_").slice(0, 64) || "app_factory";
  const desc = escapeYamlString(
    `${displayName} — App 生产工厂生成（App Spec v0.1）`
  );
  return content
    .replace(/^name: .+$/m, `name: ${safeName}`)
    .replace(/^description: .+$/m, `description: "${desc}"`);
}

function escapeYamlString(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}
