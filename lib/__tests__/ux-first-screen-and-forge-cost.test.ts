import fs from "fs/promises";
import path from "path";
import { describe, expect, it, vi } from "vitest";

import { mergeSpecWithMinimal } from "@/lib/app-spec/merge-spec";
import { REPORT_SPEC_SYSTEM } from "@/lib/app-spec/prompts/report-to-spec";
import type { AppSpec } from "@/lib/app-spec/types";
import { validateAppSpec } from "@/lib/app-spec/validate";
import { generateFlutterProject } from "@/lib/flutter-codegen/generate";
import { flutterPageFileName } from "@/lib/flutter-codegen/screen-page-names";
import { harmonyPageComponentName } from "@/lib/harmony-codegen/emit";
import { generateHarmonyProject } from "@/lib/harmony-codegen/generate";
import { wechatPagePath } from "@/lib/wechat-codegen/emit";
import { generateWechatProject } from "@/lib/wechat-codegen/generate";
import {
  FEATURE_FORGE_GENERATION_MAX_TOKENS,
  generateCustomFeature,
  repairCustomFeature,
} from "@/lib/feature-forge/generator";
import {
  MAX_FEATURE_BYTES,
  MAX_FILE_BYTES,
  MAX_FILE_LINES,
  validateSingleForgedFile,
} from "@/lib/feature-forge/security-guard";
import type { FeatureForgePlannedItem } from "@/lib/feature-forge/types";

function minimalTemplateSpec(): AppSpec {
  return {
    specVersion: "0.2.0",
    appName: "minimal_demo",
    displayName: "最小模板",
    targets: {
      flutter: {
        enabled: true,
        platforms: ["ios", "android", "macos", "windows"],
        formFactors: ["phone"],
      },
      harmony: { enabled: true, formFactors: ["phone"] },
      wechatMiniProgram: {
        enabled: true,
        tabBar: ["main_list", "profile"],
        loginMethod: "wechat",
        subPackages: [],
      },
      backend: { provider: "supabase" },
    },
    entities: [
      {
        name: "workout_log",
        fields: [
          { name: "title", type: "string", required: true },
          { name: "duration_min", type: "int" },
        ],
      },
      {
        name: "note_item",
        fields: [{ name: "title", type: "string", required: true }],
      },
    ],
    screens: [
      { id: "main_list", title: "记录", type: "list", entity: "workout_log" },
      { id: "profile", title: "我的", type: "placeholder" },
    ],
    navigation: { tabs: ["main_list", "profile"] },
    roles: [],
    auth: { provider: "supabase", methods: ["email"], roles: ["user"] },
    api: [],
    requirements: {
      summary: "产后修复与训练记录应用",
      targetUsers: ["产后妈妈"],
      coreFlows: [
        { id: "log_workout", title: "记录训练", steps: ["打开列表", "新增记录"], priority: "must" },
      ],
    },
    delivery: {
      requiredArtifacts: ["source", "preview"],
      acceptanceCriteria: ["核心页面可访问"],
      qualityGates: ["schema", "security"],
    },
    limitations: ["首版不含支付"],
  };
}

describe("Round 8 UX-1 ~ UX-4: First-screen dashboard, three-stack no-self-link & Forge cost/lines", () => {
  it("UX-1a: promotes dashboard / home card_grid to tabs[0] and wechat tabBar[0], drops invalid tabBar IDs, and caps tabs at 5 preserving profile", () => {
    const partial = {
      specVersion: "0.2.0",
      appName: "postpartum_care",
      displayName: "暖汐产后修复",
      screens: [
        { id: "overview", title: "首页总览", type: "dashboard", entity: "workout_log" },
        { id: "workout_log", title: "训练记录", type: "list", entity: "workout_log" },
        { id: "plan_cal", title: "计划日历", type: "calendar", entity: "workout_log" },
        { id: "profile", title: "我的", type: "placeholder" },
      ],
      // 故意把 dashboard 排除出 tabs，并在 wechat tabBar 夹带非法 ID
      navigation: { tabs: ["workout_log", "plan_cal", "profile"] },
      targets: {
        wechatMiniProgram: {
          enabled: true,
          tabBar: ["ghost_missing_tab", "workout_log", "profile"],
          loginMethod: "wechat",
          subPackages: [],
        },
      },
    };

    const merged = mergeSpecWithMinimal(partial, minimalTemplateSpec());
    expect(validateAppSpec(merged).ok).toBe(true);
    expect(merged.navigation?.tabs?.[0]).toBe("overview");
    expect(merged.navigation?.tabs).toEqual([
      "overview",
      "workout_log",
      "plan_cal",
      "profile",
    ]);
    expect(
      (merged.targets?.wechatMiniProgram as { tabBar?: string[] } | undefined)?.tabBar,
    ).toEqual(["overview", "workout_log", "profile"]);

    // 超过 5 个 Tab 时，首页置顶且保留末尾 profile
    const overflowPartial = {
      ...partial,
      screens: [
        { id: "home", title: "首页", type: "card_grid", entity: "workout_log" },
        { id: "t1", title: "页1", type: "list", entity: "workout_log" },
        { id: "t2", title: "页2", type: "list", entity: "workout_log" },
        { id: "t3", title: "页3", type: "list", entity: "workout_log" },
        { id: "t4", title: "页4", type: "list", entity: "workout_log" },
        { id: "profile", title: "我的", type: "placeholder" },
      ],
      navigation: { tabs: ["t1", "t2", "t3", "t4", "profile"] },
      targets: {
        wechatMiniProgram: {
          enabled: true,
          tabBar: ["t1", "t2", "t3", "t4", "profile"],
          loginMethod: "wechat",
          subPackages: [],
        },
      },
    };
    const mergedOverflow = mergeSpecWithMinimal(overflowPartial, minimalTemplateSpec());
    expect(mergedOverflow.navigation?.tabs).toEqual(["home", "t1", "t2", "t3", "profile"]);
    expect(
      (mergedOverflow.targets?.wechatMiniProgram as { tabBar?: string[] } | undefined)?.tabBar,
    ).toEqual(["home", "t1", "t2", "t3", "profile"]);

    // 提示词不再限制 tabs 仅限 list/placeholder/detail，且明确要求 dashboard/card_grid 置顶
    expect(REPORT_SPEC_SYSTEM).not.toContain("type 为 list/placeholder/detail");
    expect(REPORT_SPEC_SYSTEM).toContain("navigation.tabs[0]");
    expect(REPORT_SPEC_SYSTEM).toContain("tabBar[0]");
  });

  it("UX-1b: Flutter, WeChat, and Harmony dashboard pages never render a self-referential entry while keeping the entry in profile menu", async () => {
    const spec: AppSpec = {
      ...minimalTemplateSpec(),
      appName: "dual_board_app",
      displayName: "双看板测试",
      screens: [
        { id: "main_list", title: "训练记录", type: "list", entity: "workout_log" },
        { id: "extra_board", title: "经营总览", type: "dashboard", entity: "workout_log" },
        { id: "note_list", title: "灵感笔记", type: "list", entity: "note_item" },
        { id: "profile", title: "我的", type: "placeholder" },
      ],
      navigation: { tabs: ["main_list", "profile"] },
      targets: {
        ...minimalTemplateSpec().targets,
        wechatMiniProgram: {
          enabled: true,
          tabBar: ["main_list", "profile"],
          loginMethod: "wechat",
          subPackages: [],
        },
      },
    };

    const [fl, wx, hm] = await Promise.all([
      generateFlutterProject(spec),
      generateWechatProject(spec),
      generateHarmonyProject(spec),
    ]);

    try {
      const extraScreen = { id: "extra_board", title: "经营总览", type: "dashboard" as const };
      // 1) Flutter: extra_board 页不包含指向 /extra-board 的自指入口，但 app_menu.dart 保留它
      const flDash = await fs.readFile(
        path.join(fl.outputDir, "lib/generated/pages", flutterPageFileName(extraScreen)),
        "utf8",
      );
      const flMenu = await fs.readFile(
        path.join(fl.outputDir, "lib/generated/app_menu.dart"),
        "utf8",
      );
      expect(flDash).toContain('"/note-list"');
      expect(flDash).not.toContain('DashboardEntry("经营总览", "/extra-board"');
      expect(flMenu).toContain('DashboardEntry("经营总览", "/extra-board"');

      // 2) WeChat: extra_board 页的 entries 不包含指向自身的 pages/extra_board/extra_board
      const wxDashPath = wechatPagePath("extra_board");
      const wxNotePath = wechatPagePath("note_list");
      const wxDash = await fs.readFile(
        path.join(wx.outputDir, `${wxDashPath}.js`),
        "utf8",
      );
      const wxSchema = await fs.readFile(
        path.join(wx.outputDir, "generated/app_schema.js"),
        "utf8",
      );
      expect(wxDash).toContain(wxNotePath);
      expect(wxDash).not.toContain(wxDashPath);
      expect(wxSchema).toContain(wxDashPath);

      // 3) Harmony: AppSchema.ets 的 menuEntries 支持 excludeRoute，且路由看板页传入自身路由过滤
      const hmComp = harmonyPageComponentName("extra_board", 1);
      const hmSchema = await fs.readFile(
        path.join(hm.outputDir, "entry/src/main/ets/generated/AppSchema.ets"),
        "utf8",
      );
      const hmDash = await fs.readFile(
        path.join(hm.outputDir, `entry/src/main/ets/pages/${hmComp}.ets`),
        "utf8",
      );
      expect(hmSchema).toContain("export function menuEntries(excludeRoute: string = ''): MenuEntry[]");
      expect(hmSchema).toContain("item.route !== excludeRoute");
      expect(hmDash).toContain(`entries: menuEntries('pages/${hmComp}')`);
    } finally {
      await Promise.all([
        fs.rm(path.dirname(fl.outputDir), { recursive: true, force: true }),
        fs.rm(path.dirname(wx.outputDir), { recursive: true, force: true }),
        fs.rm(path.dirname(hm.outputDir), { recursive: true, force: true }),
      ]);
    }
  });

  it("UX-2 & UX-4: generateCustomFeature & repairCustomFeature pass maxTokens=8192 and prioritize AppRepository for extraEntities", async () => {
    const calls: Array<{ systemPrompt: string; userPrompt: string; maxTokens?: number }> = [];
    const llmCaller = vi.fn(async (params: any) => {
      calls.push({
        systemPrompt: params.systemPrompt,
        userPrompt: params.userPrompt,
        maxTokens: params.maxTokens,
      });
      return {
        content: JSON.stringify({
          files: [
            {
              relativePath: "lib/features/custom/diastasis_check/diastasis_check_page.dart",
              content:
                'import "package:flutter/material.dart";\nclass CustomDiastasisCheckPage extends StatelessWidget {\n  const CustomDiastasisCheckPage({super.key});\n  @override Widget build(BuildContext context) => const Scaffold(body: Text("自测结果"));\n}\n',
            },
          ],
        }),
        model: "deepseek-chat",
        usage: {
          promptTokens: 100,
          completionTokens: 200,
          totalTokens: 300,
        },
        finishReason: "stop",
        durationMs: 50,
      };
    });

    const item: FeatureForgePlannedItem = {
      featureId: "diastasis_check",
      sourceFlowId: "flow_diastasis",
      title: "腹直肌分离自测",
      summary: "分步测量并写入专属表",
      routePath: "/custom/diastasis_check",
      entryWidgetClass: "CustomDiastasisCheckPage",
      entryFile: "lib/features/custom/diastasis_check/diastasis_check_page.dart",
      icon: "Icons.healing_outlined",
      entryPoint: "dashboard_card",
      extraEntities: [
        {
          name: "DiastasisRecord",
          fields: [
            { name: "gap_fingers", type: "float", required: true },
            { name: "measured_on", type: "date" },
          ],
        },
      ],
    };

    const bundle = await generateCustomFeature({
      spec: minimalTemplateSpec(),
      item,
      llmCaller,
    });
    expect(FEATURE_FORGE_GENERATION_MAX_TOKENS).toBe(8192);
    expect(calls[0]?.maxTokens).toBe(8192);
    // UX-4: systemPrompt 与 userPrompt 均明确优先使用 AppRepository 读写专属表
    expect(calls[0]?.systemPrompt).toContain("优先定义对应 EntityDef 并通过 AppRepository 读写该专属表");
    expect(calls[0]?.userPrompt).toContain("不要用 SharedPreferences 绕开专属表导致云表闲置");
    // UX-3: 提示词引导 > 420 行拆分为多文件，并声明 650 行上限
    expect(calls[0]?.systemPrompt).toContain("650 行");
    expect(calls[0]?.systemPrompt).toContain("420 行");

    await repairCustomFeature({
      bundle,
      errorReport: "line 530 exceeds limit",
      llmCaller,
    });
    expect(calls[1]?.maxTokens).toBe(8192);
    expect(calls[1]?.systemPrompt).toContain("650 行");
    expect(calls[1]?.systemPrompt).toContain("拆分到同目录");
  });

  it("UX-3: security-guard raises MAX_FILE_LINES to 650 (530 lines pass, 651 lines rejected) without relaxing byte limits", () => {
    expect(MAX_FILE_LINES).toBe(650);
    expect(MAX_FILE_BYTES).toBe(20 * 1024);
    expect(MAX_FEATURE_BYTES).toBe(45 * 1024);

    const buildDartOfLines = (totalLines: number) => {
      const header = [
        'import "package:flutter/material.dart";',
        "",
        "class CustomCostPricingPage extends StatelessWidget {",
        "  const CustomCostPricingPage({super.key});",
        "  @override",
        "  Widget build(BuildContext context) {",
        '    return const Scaffold(body: Text("成本测算"));',
        "  }",
      ];
      const padCount = totalLines - header.length - 1;
      const body = Array.from({ length: padCount }, (_, i) => `  static const int v${i} = ${i};`);
      return [...header, ...body, "}"].join("\n");
    };

    const dart530 = buildDartOfLines(530);
    expect(dart530.split("\n").length).toBe(530);
    expect(Buffer.byteLength(dart530, "utf8")).toBeLessThan(MAX_FILE_BYTES);
    const errors530 = validateSingleForgedFile("cost_pricing", {
      relativePath: "lib/features/custom/cost_pricing/cost_pricing_page.dart",
      content: dart530,
    });
    expect(errors530).toEqual([]);

    const dart651 = buildDartOfLines(651);
    expect(dart651.split("\n").length).toBe(651);
    expect(Buffer.byteLength(dart651, "utf8")).toBeLessThan(MAX_FILE_BYTES);
    const errors651 = validateSingleForgedFile("cost_pricing", {
      relativePath: "lib/features/custom/cost_pricing/cost_pricing_page.dart",
      content: dart651,
    });
    expect(errors651.length).toBeGreaterThan(0);
    expect(errors651.some((e: string) => e.includes("650"))).toBe(true);
  });
});
