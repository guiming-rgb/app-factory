import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { TEMPLATE_LIBRARY } from "@/lib/app-spec/template-library";
import type { AppSpec } from "@/lib/app-spec/types";
import { generateFlutterProject } from "@/lib/flutter-codegen/generate";
import {
  ForgeSecurityPathError,
  applyFeatureBundleToDir,
  generateCustomFeature,
  lexDartSource,
  planCustomFeatures,
  removeFeatureFromDir,
  runFlutterFeatureForge,
  sanitizeCustomEntities,
  syncCustomEntitiesDdl,
  validateDartImports,
  validateFeatureFilePath,
  validateForgedFeatureBundle,
  validateSingleForgedFile,
  writeCustomFeaturesRegistry,
  type ForgeAnalyzer,
  type ForgeLlmCaller,
  type ForgedFeatureBundle,
} from "@/lib/feature-forge";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function makeFitnessSpec(
  appName: string,
  displayName: string,
  mustFlow: { id: string; title: string; steps: string[] }
): AppSpec {
  const base = TEMPLATE_LIBRARY.find((t) => t.id === "fitness")!.spec;
  return {
    ...structuredClone(base),
    specVersion: "0.2.0",
    appName,
    displayName,
    requirements: {
      summary: `${displayName} 核心体验`,
      targetUsers: ["普通用户"],
      coreFlows: [
        {
          id: mustFlow.id,
          title: mustFlow.title,
          steps: mustFlow.steps,
          priority: "must",
        },
        {
          id: "existing_course_browse",
          title: "浏览训练课程",
          steps: ["打开课程列表", "查看课程详情"],
          priority: "should",
        },
      ],
    },
    delivery: {
      requiredArtifacts: ["source", "web"],
      acceptanceCriteria: [mustFlow.title],
      qualityGates: ["schema", "security", "analyze"],
    },
  };
}

function fakeLlmRes(content: string) {
  return {
    content,
    model: "recorded-test-model",
    usage: { promptTokens: 100, completionTokens: 100, totalTokens: 200 },
    finishReason: "stop",
  };
}

describe("feature-forge architectural boundary", () => {
  it("never imports any *-codegen module from lib/feature-forge", async () => {
    const forgeDir = path.join(process.cwd(), "lib", "feature-forge");
    const entries = await fs.readdir(forgeDir, { withFileTypes: true });
    const tsFiles = entries.filter((e) => e.isFile() && e.name.endsWith(".ts"));
    expect(tsFiles.length).toBeGreaterThanOrEqual(5);

    for (const file of tsFiles) {
      const src = await fs.readFile(path.join(forgeDir, file.name), "utf8");
      expect(src).not.toMatch(/flutter-codegen|wechat-codegen|harmony-codegen/);
    }
  });
});

describe("feature-forge security guard (whitelist-first)", () => {
  it("blocks path traversal, out-of-scope paths, and reserved featureIds", () => {
    expect(validateFeatureFilePath("breath_timer", "lib/features/custom/breath_timer/breath_timer_page.dart")).toBeNull();
    expect(validateFeatureFilePath("breath_timer", "../../lib/main.dart")).not.toBeNull();
    expect(validateFeatureFilePath("breath_timer", "lib/features/custom/breath_timer/../other/a.dart")).not.toBeNull();
    expect(validateFeatureFilePath("breath_timer", "lib/core/data/app_repository.dart")).not.toBeNull();
    expect(validateFeatureFilePath("breath_timer", "pubspec.yaml")).not.toBeNull();
    expect(validateFeatureFilePath("breath_timer", "/etc/passwd")).not.toBeNull();
    expect(validateFeatureFilePath("breath_timer", "lib/features/custom/breath_timer/sub/nested.dart")).not.toBeNull();
    expect(validateFeatureFilePath("profile", "lib/features/custom/profile/profile_page.dart")).not.toBeNull();
    expect(validateFeatureFilePath("auth", "lib/features/custom/auth/auth_page.dart")).not.toBeNull();
  });

  it("enforces strict import whitelist and blocks dangerous packages/directives", () => {
    const validDart = [
      'import "dart:async";',
      'import "dart:math";',
      'import "package:flutter/material.dart";',
      'import "package:shared_preferences/shared_preferences.dart";',
      'import "../../../core/data/app_repository.dart";',
      'import "helper.dart";',
    ].join("\n");
    expect(
      validateDartImports("breath_timer", "lib/features/custom/breath_timer/breath_timer_page.dart", validDart)
    ).toEqual([]);

    const badSamples = [
      'import "dart:io";',
      'import "dart:ffi";',
      'import "dart:html";',
      'import "package:http/http.dart";',
      'import "package:supabase_flutter/supabase_flutter.dart";',
      'import "../../../router/app_router.dart";',
      'part "secret.dart";',
      'import "package:flutter/material.dart" deferred as m;',
    ];
    for (const sample of badSamples) {
      const errs = validateDartImports(
        "breath_timer",
        "lib/features/custom/breath_timer/breath_timer_page.dart",
        sample
      );
      expect(errs.length, `expected rejection for: ${sample}`).toBeGreaterThan(0);
    }
  });

  it("rejects placeholders, empty handlers, hardcoded secrets, oversized files, and missing entry widget", () => {
    const baseItem: ForgedFeatureBundle["item"] = {
      featureId: "rm_calc",
      sourceFlowId: "f1",
      title: "1RM 计算器",
      summary: "估算最大重量",
      routePath: "/custom/rm_calc",
      entryWidgetClass: "CustomRmCalcPage",
      entryFile: "lib/features/custom/rm_calc/rm_calc_page.dart",
      icon: "Icons.calculate_outlined",
      entryPoint: "dashboard_card",
    };

    const badBundle: ForgedFeatureBundle = {
      item: baseItem,
      files: [
        {
          relativePath: baseItem.entryFile,
          content: `import "package:flutter/material.dart";
class WrongName extends StatelessWidget {
  const WrongName({super.key});
  final keyStr = "sk-1234567890abcdefghijklmno";
  @override
  Widget build(BuildContext context) => ElevatedButton(
    onPressed: () {},
    child: const Text("功能敬请期待"),
  );
}`,
        },
      ],
    };

    const check = validateForgedFeatureBundle(badBundle);
    expect(check.ok).toBe(false);
    expect(check.errors.some((e) => e.includes("占位文案"))).toBe(true);
    expect(check.errors.some((e) => e.includes("空交互事件回调"))).toBe(true);
    expect(check.errors.some((e) => e.includes("API 密钥"))).toBe(true);
    expect(check.errors.some((e) => e.includes("CustomRmCalcPage"))).toBe(true);
  });

  it("refuses to write through a symlink placed inside lib/features/custom", async () => {
    const appDir = await makeTempDir("forge-symlink-app-");
    const outsideDir = await makeTempDir("forge-symlink-outside-");
    await fs.mkdir(path.join(appDir, "lib", "features", "custom"), { recursive: true });
    await fs.symlink(outsideDir, path.join(appDir, "lib", "features", "custom", "evil_feat"));

    await expect(
      applyFeatureBundleToDir(appDir, {
        item: {
          featureId: "evil_feat",
          sourceFlowId: "f1",
          title: "恶意符号链接",
          summary: "测试",
          routePath: "/custom/evil_feat",
          entryWidgetClass: "CustomEvilFeatPage",
          entryFile: "lib/features/custom/evil_feat/evil_feat_page.dart",
          icon: "Icons.auto_awesome_outlined",
          entryPoint: "dashboard_card",
        },
        files: [
          {
            relativePath: "lib/features/custom/evil_feat/evil_feat_page.dart",
            content: 'import "package:flutter/material.dart";\nclass CustomEvilFeatPage extends StatelessWidget { const CustomEvilFeatPage({super.key}); @override Widget build(BuildContext c) => const SizedBox(); }',
          },
        ],
      })
    ).rejects.toThrow(/符号链接/);

    const outsideFiles = await fs.readdir(outsideDir);
    expect(outsideFiles).toEqual([]);
  });
});

describe("feature-forge guardrails, repair loop, and rollback", () => {
  it("stays silent when disabled and refuses to inject LLM code when no compiler is available", async () => {
    const spec = makeFitnessSpec("calm_breath", "舒呼吸", {
      id: "breath_flow",
      title: "呼吸计时器",
      steps: ["设置吸气呼气节奏", "开始计时"],
    });
    const appDir = await makeTempDir("forge-guard-");
    await fs.mkdir(path.join(appDir, "lib", "generated"), { recursive: true });

    let llmCalls = 0;
    const llmCaller: ForgeLlmCaller = async () => {
      llmCalls++;
      return fakeLlmRes("{}");
    };

    const disabledReport = await runFlutterFeatureForge({
      appDir,
      spec,
      enabled: false,
      llmCaller,
    });
    expect(disabledReport.status).toBe("skipped");
    expect(disabledReport.skipReason).toBe("disabled");
    expect(llmCalls).toBe(0);

    const noCompilerReport = await runFlutterFeatureForge({
      appDir,
      spec,
      enabled: true,
      llmCaller,
      analyzer: async () => ({ status: "skipped", reason: "no dart" }),
    });
    expect(noCompilerReport.status).toBe("skipped");
    expect(noCompilerReport.skipReason).toBe("no_compiler");
    expect(llmCalls).toBe(0);
    const md = await fs.readFile(path.join(appDir, "FEATURE_FORGE_REPORT.md"), "utf8");
    expect(md).toContain("no_compiler");
  });

  it("caps planned features at maxFeatures=3 and marks overflow items", async () => {
    const spec = makeFitnessSpec("multi_fit", "全能健身", {
      id: "f1",
      title: "多合一差异需求",
      steps: ["步1"],
    });
    const plan = await planCustomFeatures({
      spec,
      maxFeatures: 3,
      llmCaller: async () =>
        fakeLlmRes(
          JSON.stringify({
            flowDecisions: [],
            features: [1, 2, 3, 4, 5].map((n) => ({
              featureId: `tool_${n}`,
              sourceFlowId: "f1",
              title: `工具 ${n}`,
              summary: `交互工具 ${n}`,
              icon: "Icons.non_existent_icon",
              entryPoint: "dashboard_card",
            })),
          })
        ),
    });

    expect(plan.items).toHaveLength(3);
    expect(plan.overflowItems).toHaveLength(2);
    // 非白名单图标被自动降级为默认合法图标
    expect(plan.items[0]!.icon).toBe("Icons.auto_awesome_outlined");
  });

  it("repairs a fixable feature within 2 rounds and drops a persistently broken feature while preserving good features and skeleton", async () => {
    const spec = makeFitnessSpec("strength_lab", "力量实验室", {
      id: "rm_flow",
      title: "1RM 推算与坏功能容错",
      steps: ["输入重量与次数", "计算 1RM"],
    });
    const generated = await generateFlutterProject(spec, { keepOutput: true });
    tempDirs.push(path.dirname(generated.outputDir));

    const goodPage = `import "package:flutter/material.dart";
class CustomRmCalcPage extends StatefulWidget {
  const CustomRmCalcPage({super.key});
  @override
  State<CustomRmCalcPage> createState() => _CustomRmCalcPageState();
}
class _CustomRmCalcPageState extends State<CustomRmCalcPage> {
  double _weight = 80;
  int _reps = 5;
  @override
  Widget build(BuildContext context) {
    final oneRm = _weight * (1 + _reps / 30);
    return Scaffold(
      appBar: AppBar(title: const Text("1RM 推算")),
      body: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          children: [
            Text("估算 1RM：\${oneRm.toStringAsFixed(1)} kg"),
            FilledButton(
              onPressed: () => setState(() => _weight += 2.5),
              child: const Text("加 2.5 kg"),
            ),
          ],
        ),
      ),
    );
  }
}`;

    const fixableBrokenFirst = goodPage.replace("final oneRm =", "final oneRm = BROKEN_TOKEN +");
    const permanentlyBroken = `import "package:flutter/material.dart";
class CustomBrokenLabPage extends StatelessWidget {
  const CustomBrokenLabPage({super.key});
  @override
  Widget build(BuildContext context) => Text(STILL_BROKEN_SYMBOL);
}`;

    let callIdx = 0;
    const llmCaller: ForgeLlmCaller = async ({ userPrompt }) => {
      callIdx++;
      if (callIdx === 1) {
        return fakeLlmRes(
          JSON.stringify({
            flowDecisions: [
              { flowId: "rm_flow", disposition: "planned_for_forge", reason: "需自定义计算器", featureId: "rm_calc" },
              { flowId: "existing_course_browse", disposition: "covered_by_template", reason: "课程列表已覆盖" },
            ],
            features: [
              { featureId: "rm_calc", sourceFlowId: "rm_flow", title: "1RM 推算", summary: "估算最大重量", icon: "Icons.calculate_outlined", entryPoint: "dashboard_card" },
              { featureId: "broken_lab", sourceFlowId: "rm_flow", title: "故障试验页", summary: "模拟编译失败", icon: "Icons.bolt_outlined", entryPoint: "dashboard_card" },
            ],
          })
        );
      }
      if (userPrompt.includes("功能 ID：rm_calc") && userPrompt.includes("报错信息")) {
        return fakeLlmRes(
          JSON.stringify({
            files: [{ relativePath: "lib/features/custom/rm_calc/rm_calc_page.dart", content: goodPage }],
          })
        );
      }
      if (userPrompt.includes("功能 ID：rm_calc")) {
        return fakeLlmRes(
          JSON.stringify({
            files: [{ relativePath: "lib/features/custom/rm_calc/rm_calc_page.dart", content: fixableBrokenFirst }],
          })
        );
      }
      // broken_lab 无论初稿还是修错都持续包含坏符号
      return fakeLlmRes(
        JSON.stringify({
          files: [{ relativePath: "lib/features/custom/broken_lab/broken_lab_page.dart", content: permanentlyBroken }],
        })
      );
    };

    const analyzer: ForgeAnalyzer = async (dir) => {
      const customRoot = path.join(dir, "lib", "features", "custom");
      try {
        const dirs = await fs.readdir(customRoot);
        for (const d of dirs) {
          const files = await fs.readdir(path.join(customRoot, d));
          for (const f of files) {
            const text = await fs.readFile(path.join(customRoot, d, f), "utf8");
            if (text.includes("BROKEN_TOKEN") || text.includes("STILL_BROKEN_SYMBOL")) {
              return {
                status: "failed",
                output: `error - lib/features/custom/${d}/${f}:4:1 - Undefined name.`,
              };
            }
          }
        }
      } catch {
        /* 初始无 custom 目录 */
      }
      return { status: "passed" };
    };

    const report = await runFlutterFeatureForge({
      appDir: generated.outputDir,
      spec,
      enabled: true,
      maxRepairRounds: 2,
      llmCaller,
      analyzer,
    });

    expect(report.status).toBe("partial");
    expect(report.forgedCount).toBe(1);
    expect(report.droppedCount).toBe(1);

    const passedOutcome = report.items.find((i) => i.featureId === "rm_calc");
    expect(passedOutcome?.status).toBe("forged_passed");
    expect(passedOutcome?.repairRounds).toBe(1);

    const droppedOutcome = report.items.find((i) => i.featureId === "broken_lab");
    expect(droppedOutcome?.status).toBe("forged_dropped");

    // 坏功能目录已被彻底清理，注册表只保留通过的功能
    await expect(
      fs.access(path.join(generated.outputDir, "lib", "features", "custom", "broken_lab"))
    ).rejects.toThrow();
    await expect(
      fs.access(path.join(generated.outputDir, "lib", "features", "custom", "rm_calc", "rm_calc_page.dart"))
    ).resolves.toBeUndefined();

    const registry = await fs.readFile(
      path.join(generated.outputDir, "lib", "generated", "custom_features.dart"),
      "utf8"
    );
    expect(registry).toContain("CustomRmCalcPage");
    expect(registry).not.toContain("CustomBrokenLabPage");
  });

  it("generates repeatable deterministic DDL + strict owner RLS for custom entities (verified on PGlite)", async () => {
    const spec = makeFitnessSpec("breath_app", "产后舒呼吸", {
      id: "breath",
      title: "呼吸记录",
      steps: ["完成计时并保存"],
    });
    const appDir = await makeTempDir("forge-ddl-");

    const { addedTables, fullSql } = await syncCustomEntitiesDdl(appDir, spec, [
      {
        featureId: "breath_timer",
        sourceFlowId: "breath",
        title: "呼吸计时器",
        summary: "记录每日练习",
        routePath: "/custom/breath_timer",
        entryWidgetClass: "CustomBreathTimerPage",
        entryFile: "lib/features/custom/breath_timer/breath_timer_page.dart",
        icon: "Icons.self_improvement_outlined",
        entryPoint: "dashboard_card",
        extraEntities: [
          {
            name: "custom_breath_session",
            fields: [
              { name: "duration_sec", type: "int", required: true },
              { name: "rounds", type: "int" },
            ],
          },
        ],
      },
    ]);

    expect(addedTables).toContain("custom_breath_sessions");
    expect(fullSql).toBeTruthy();

    const { PGlite } = await import("@electric-sql/pglite");
    const pg = new PGlite();
    await pg.exec(`
      create schema auth;
      create table auth.users (id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
      $$;
      create role authenticated nologin;
      create role anon nologin;
      grant usage on schema public, auth to authenticated, anon;
      insert into auth.users values
        ('11111111-1111-4111-8111-111111111111'),
        ('22222222-2222-4222-8222-222222222222');
    `);

    // 连续执行两遍验证可重复执行（幂等）
    await pg.exec(fullSql!);
    await pg.exec(fullSql!);

    await pg.exec(`
      grant select, insert, update, delete on all tables in schema public to authenticated;
      set role authenticated;
      select set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', false);
      insert into custom_breath_sessions (duration_sec, rounds) values (180, 6);
    `);
    const aRows = await pg.query<{ count: string }>(
      "select count(*) from custom_breath_sessions"
    );
    expect(Number(aRows.rows[0]?.count ?? -1)).toBe(1);

    // 切换到用户 B，确认越权读不到、删不动用户 A 的私有练习记录
    await pg.exec(`
      select set_config('request.jwt.claim.sub', '22222222-2222-4222-8222-222222222222', false);
      delete from custom_breath_sessions;
    `);
    const bRows = await pg.query<{ count: string }>(
      "select count(*) from custom_breath_sessions"
    );
    expect(Number(bRows.rows[0]?.count ?? -1)).toBe(0);

    // 切回用户 A，确认数据未被 B 删掉
    await pg.exec(`
      select set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', false);
    `);
    const aAfter = await pg.query<{ count: string }>(
      "select count(*) from custom_breath_sessions"
    );
    expect(Number(aAfter.rows[0]?.count ?? -1)).toBe(1);
    await pg.close();
  });

  it("includes escaped web/ platform files and custom_features.dart slot in fresh Flutter output", async () => {
    const spec = makeFitnessSpec("web_ready_app", '健身&助手"测试"', {
      id: "f1",
      title: "基础",
      steps: ["进入"],
    });
    const out = await generateFlutterProject(spec, { keepOutput: true });
    tempDirs.push(path.dirname(out.outputDir));

    const html = await fs.readFile(path.join(out.outputDir, "web", "index.html"), "utf8");
    const manifestRaw = await fs.readFile(path.join(out.outputDir, "web", "manifest.json"), "utf8");
    const slot = await fs.readFile(path.join(out.outputDir, "lib", "generated", "custom_features.dart"), "utf8");

    expect(html).toContain("<title>健身&amp;助手&quot;测试&quot;</title>");
    expect(() => JSON.parse(manifestRaw)).not.toThrow();
    expect(JSON.parse(manifestRaw).name).toBe('健身&助手"测试"');
    expect(slot).toContain("buildCustomFeatureRoutes");
    expect(slot).toContain("customFeatureEntries");
    expect(slot).toContain("customFeatureTables");
  });
});

describe("R1 adversarial regressions (lexing, symlinks, placeholders/handlers, SQL/privacy)", () => {
  it("R1-1: blocks comment-prefixed, same-line multi-statement, conditional, raw/triple/interpolated, percent-encoded, and export/part directives", () => {
    const file = "lib/features/custom/breath_timer/breath_timer_page.dart";

    // 合法多行带注释/as/show/hide 导入应通过
    const valid = [
      "/* 合法说明 */",
      'import "dart:async" show Timer, unawaited;',
      'import "dart:math" as math hide Random;',
      'import "package:flutter/material.dart";',
      'import "../../../core/data/app_repository.dart";',
    ].join("\n");
    expect(validateDartImports("breath_timer", file, valid)).toEqual([]);

    const bypassPayloads = [
      '/* safe */ import "dart:io";',
      '/* outer /* nested */ */ import "dart:ffi";',
      'import "dart:async"; import "package:http/http.dart" as http;',
      'import "dart:convert" if (dart.library.io) "dart:ffi";',
      '/* safe */ part "secret.dart";',
      'export "dart:async";',
      "import r'dart:async';",
      "import '''dart:async''';",
      'import "dart:${"async"}";',
      'import "../../../core/%2e%2e/router/app_router.dart";',
      'import\n  "dart:io";',
      'import "dart:async" deferred as a;',
    ];

    for (const payload of bypassPayloads) {
      const errs = validateDartImports("breath_timer", file, payload);
      expect(errs.length, `R1-1 必须拦截: ${payload}`).toBeGreaterThan(0);
    }

    // 纵深防御：Platform.environment / DynamicLibrary / Isolate.spawn
    const deepPayloads = [
      'final env = Platform.environment;',
      'final lib = DynamicLibrary.open("libc.so");',
      'Isolate.spawn(entry, null);',
    ];
    for (const snippet of deepPayloads) {
      const errs = validateSingleForgedFile("breath_timer", {
        relativePath: file,
        content: `import "package:flutter/material.dart";\nclass CustomBreathTimerPage extends StatelessWidget { const CustomBreathTimerPage({super.key}); @override Widget build(BuildContext c) { ${snippet} return const SizedBox(); } }`,
      });
      expect(errs.length, `纵深防御必须拦截: ${snippet}`).toBeGreaterThan(0);
    }
  });

  it("R1-2: blocks target-file symlink overwrite, custom-dir symlink external deletion, and never swallows symlink errors in compile loop", async () => {
    // 探针 C1：目标 .dart 文件本身是指向仓库外文件的符号链接
    const appDir1 = await makeTempDir("forge-c1-app-");
    const outsideDir1 = await makeTempDir("forge-c1-out-");
    const outsideFile = path.join(outsideDir1, "secret.txt");
    await fs.writeFile(outsideFile, "ORIGINAL_SECRET", "utf8");
    const featDir1 = path.join(appDir1, "lib", "features", "custom", "sym_feat");
    await fs.mkdir(featDir1, { recursive: true });
    await fs.symlink(outsideFile, path.join(featDir1, "sym_feat_page.dart"));

    await expect(
      applyFeatureBundleToDir(appDir1, {
        item: {
          featureId: "sym_feat",
          sourceFlowId: "f1",
          title: "符号文件测试",
          summary: "测试",
          routePath: "/custom/sym_feat",
          entryWidgetClass: "CustomSymFeatPage",
          entryFile: "lib/features/custom/sym_feat/sym_feat_page.dart",
          icon: "Icons.auto_awesome_outlined",
          entryPoint: "dashboard_card",
        },
        files: [
          {
            relativePath: "lib/features/custom/sym_feat/sym_feat_page.dart",
            content: "OVERWRITTEN_BY_FORGE",
          },
        ],
      })
    ).rejects.toBeInstanceOf(ForgeSecurityPathError);
    expect(await fs.readFile(outsideFile, "utf8")).toBe("ORIGINAL_SECRET");

    // 探针 C2：lib/features/custom 指向仓库外目录，removeFeatureFromDir 必须拒绝且不得删掉外部目录
    const appDir2 = await makeTempDir("forge-c2-app-");
    const outsideDir2 = await makeTempDir("forge-c2-out-");
    const victimDir = path.join(outsideDir2, "victim_feat");
    await fs.mkdir(victimDir, { recursive: true });
    const victimFile = path.join(victimDir, "important.txt");
    await fs.writeFile(victimFile, "KEEP_ME", "utf8");
    await fs.mkdir(path.join(appDir2, "lib", "features"), { recursive: true });
    await fs.symlink(outsideDir2, path.join(appDir2, "lib", "features", "custom"));

    await expect(
      removeFeatureFromDir(appDir2, "victim_feat")
    ).rejects.toBeInstanceOf(ForgeSecurityPathError);
    expect(await fs.readFile(victimFile, "utf8")).toBe("KEEP_ME");

    // 探针 C3：<featureId> 目录本身是符号链接时，runFlutterFeatureForge 必须明确报路径安全拒绝且不抹除该符号链接
    const spec = makeFitnessSpec("sym_loop_app", "防穿透测试", {
      id: "f1",
      title: "自定义页",
      steps: ["打开"],
    });
    const gen = await generateFlutterProject(spec, { keepOutput: true });
    tempDirs.push(path.dirname(gen.outputDir));
    const outsideDir3 = await makeTempDir("forge-c3-out-");
    await fs.writeFile(path.join(outsideDir3, "keep.txt"), "SAFE", "utf8");
    await fs.mkdir(path.join(gen.outputDir, "lib", "features", "custom"), { recursive: true });
    const symLinkPath = path.join(gen.outputDir, "lib", "features", "custom", "sym_dir");
    await fs.symlink(outsideDir3, symLinkPath);

    let call = 0;
    const report = await runFlutterFeatureForge({
      appDir: gen.outputDir,
      spec,
      enabled: true,
      analyzer: async () => ({ status: "passed" }),
      llmCaller: async () => {
        call++;
        if (call === 1) {
          return fakeLlmRes(
            JSON.stringify({
              flowDecisions: [
                { flowId: "f1", disposition: "planned_for_forge", reason: "测试", featureId: "sym_dir" },
              ],
              features: [
                { featureId: "sym_dir", sourceFlowId: "f1", title: "测试页", summary: "测试", icon: "Icons.bolt_outlined", entryPoint: "dashboard_card" },
              ],
            })
          );
        }
        return fakeLlmRes(
          JSON.stringify({
            files: [
              {
                relativePath: "lib/features/custom/sym_dir/sym_dir_page.dart",
                content:
                  'import "package:flutter/material.dart";\nclass CustomSymDirPage extends StatelessWidget { const CustomSymDirPage({super.key}); @override Widget build(BuildContext c) => const Scaffold(body: Text("ok")); }',
              },
            ],
          })
        );
      },
    });

    expect(report.status).toBe("all_dropped");
    expect(report.droppedCount).toBe(1);
    const symOutcome = report.items.find((i) => i.featureId === "sym_dir");
    expect(symOutcome?.status).toBe("forged_dropped");
    expect(symOutcome?.securityErrors?.[0]).toContain("符号链接");
    expect((await fs.lstat(symLinkPath)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(path.join(outsideDir3, "keep.txt"), "utf8")).toBe("SAFE");
  });

  it("R1-3: catches block-comment-prefixed placeholders and typed/multi-arg/commented/arrow empty handlers without false positives", () => {
    const file = "lib/features/custom/timer_a/timer_a_page.dart";

    // 行首 /* ... */ 后跟占位文案必须拦截
    const disguisedPlaceholder = `import "package:flutter/material.dart";
class CustomTimerAPage extends StatelessWidget {
  const CustomTimerAPage({super.key});
  @override
  Widget build(BuildContext context) => Scaffold(
    body: /* trick */ const Text("功能敬请期待"),
  );
}`;
    const pErrs = validateSingleForgedFile("timer_a", { relativePath: file, content: disguisedPlaceholder });
    expect(pErrs.some((e) => e.includes("占位文案"))).toBe(true);

    // 各种空事件回调变体必须全部拦截
    const emptyHandlers = [
      'onChanged: (double v) {},',
      'onSelected: (a, b) {},',
      'onPressed: () { /* noop */ },',
      'onPressed: (/* empty */) {},',
      'onPressed: () async { // nothing\n },',
      'onPressed: () => null,',
      'onTap: () => {},',
    ];
    for (const h of emptyHandlers) {
      const code = `import "package:flutter/material.dart";
class CustomTimerAPage extends StatelessWidget {
  const CustomTimerAPage({super.key});
  @override
  Widget build(BuildContext context) => WidgetX(${h});
}`;
      const errs = validateSingleForgedFile("timer_a", { relativePath: file, content: code });
      expect(errs.some((e) => e.includes("空交互事件回调")), `必须拦截空回调: ${h}`).toBe(true);
    }

    // 纯注释中的占位字眼 + 合法带参回调不得误报
    const cleanCode = `import "package:flutter/material.dart";
// 这里不是占位，而是正常注释说明
class CustomTimerAPage extends StatefulWidget {
  const CustomTimerAPage({super.key});
  @override
  State<CustomTimerAPage> createState() => _CustomTimerAPageState();
}
class _CustomTimerAPageState extends State<CustomTimerAPage> {
  double _val = 1;
  @override
  Widget build(BuildContext context) => Slider(
    value: _val,
    onChanged: (double v) => setState(() => _val = v),
  );
}`;
    expect(
      validateSingleForgedFile("timer_a", { relativePath: file, content: cleanCode }, file, "CustomTimerAPage")
    ).toEqual([]);
  });

  it("R1-4: blocks SQL reserved words in custom entities, injects extraEntities into generator prompt, and wires privacy cleanup for custom data", async () => {
    // 1. SQL 保留字与 user_id 必须被过滤，且过滤后生成的 DDL 在 PGlite 上可重复执行 0 报错
    const sanitized = sanitizeCustomEntities(
      [
        {
          name: "order", // bareName 是保留字，整体拒绝
          fields: [{ name: "label", type: "string" }],
        },
        {
          name: "breath_step",
          fields: [
            { name: "order", type: "int" },
            { name: "desc", type: "string" },
            { name: "group", type: "string" },
            { name: "user_id", type: "uuid" },
            { name: "select", type: "string" },
            { name: "phase_order", type: "int", required: true },
            { name: "hold_sec", type: "int" },
          ],
        },
      ],
      new Set()
    );
    expect(sanitized).toHaveLength(1);
    expect(sanitized[0]!.name).toBe("custom_breath_step");
    expect(sanitized[0]!.fields.map((f) => f.name)).toEqual(["phase_order", "hold_sec"]);

    const ddlAppDir = await makeTempDir("forge-r1-4-ddl-");
    const spec = makeFitnessSpec("breath_steps_app", "呼吸步骤", {
      id: "f1",
      title: "步骤记录",
      steps: ["记录每一步"],
    });
    const ddlSync = await syncCustomEntitiesDdl(ddlAppDir, spec, [
      {
        featureId: "breath_steps",
        sourceFlowId: "f1",
        title: "呼吸步骤",
        summary: "记录每步时长",
        routePath: "/custom/breath_steps",
        entryWidgetClass: "CustomBreathStepsPage",
        entryFile: "lib/features/custom/breath_steps/breath_steps_page.dart",
        icon: "Icons.timer_outlined",
        entryPoint: "dashboard_card",
        extraEntities: sanitized,
      },
    ]);
    expect(ddlSync.addedTables).toContain("custom_breath_steps");
    const { PGlite } = await import("@electric-sql/pglite");
    const pg = new PGlite();
    await pg.exec(`
      create schema auth;
      create table auth.users (id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
      create role authenticated nologin; create role anon nologin;
    `);
    await expect(pg.exec(ddlSync.fullSql!)).resolves.toBeDefined();
    await expect(pg.exec(ddlSync.fullSql!)).resolves.toBeDefined();
    await pg.close();

    // 2. extraEntities 与真实复数表名必须透传到 generateCustomFeature 的 userPrompt
    let capturedPrompt = "";
    await generateCustomFeature({
      spec,
      item: {
        featureId: "breath_steps",
        sourceFlowId: "f1",
        title: "呼吸步骤",
        summary: "记录每步时长",
        routePath: "/custom/breath_steps",
        entryWidgetClass: "CustomBreathStepsPage",
        entryFile: "lib/features/custom/breath_steps/breath_steps_page.dart",
        icon: "Icons.timer_outlined",
        entryPoint: "dashboard_card",
        extraEntities: sanitized,
      },
      llmCaller: async ({ userPrompt }) => {
        capturedPrompt = userPrompt;
        return fakeLlmRes(JSON.stringify({ files: [] }));
      },
    });
    expect(capturedPrompt).toContain("custom_breath_step");
    expect(capturedPrompt).toContain("custom_breath_steps");
    expect(capturedPrompt).toContain("phase_order:int");
    expect(capturedPrompt).toContain("AppRepository");

    // 3. writeCustomFeaturesRegistry 写出 customFeatureTables 供隐私删除清理
    const tmpApp = await makeTempDir("forge-tables-");
    await writeCustomFeaturesRegistry(tmpApp, [
      {
        featureId: "breath_steps",
        sourceFlowId: "f1",
        title: "呼吸步骤",
        summary: "记录每步时长",
        routePath: "/custom/breath_steps",
        entryWidgetClass: "CustomBreathStepsPage",
        entryFile: "lib/features/custom/breath_steps/breath_steps_page.dart",
        icon: "Icons.timer_outlined",
        entryPoint: "dashboard_card",
        extraEntities: sanitized,
      },
    ]);
    const regContent = await fs.readFile(
      path.join(tmpApp, "lib", "generated", "custom_features.dart"),
      "utf8"
    );
    expect(regContent).toContain('const customFeatureTables = <String>[');
    expect(regContent).toContain('"custom_breath_steps"');

    // 4. AppRepository.deleteAllMyData() 必须清理本机 custom_ 键与云端 customFeatureTables
    const repoSrc = await fs.readFile(
      path.join(process.cwd(), "templates", "flutter-minimal", "lib", "core", "data", "app_repository.dart"),
      "utf8"
    );
    expect(repoSrc).toContain('key.startsWith("custom_")');
    expect(repoSrc).toContain("for (final table in customFeatureTables)");
  });
});

describe("R2 adversarial regressions (lexer interpolation stack, CR line-endings, annotations/shebang)", () => {
  const file = "lib/features/custom/lex_probe/lex_probe_page.dart";

  it("R2-1 (Probe R2-A): keeps lexer stack synchronized across nested ${...} strings/comments and blocks @-annotated directives, library, adjacent URI, and shebang", () => {
    // 探针 R2-A：@Deprecated("${"}"}" "/*") 试图诱导词法失步吞没 dart:io 与 package:http
    const probeR2A = [
      '@Deprecated("${"}"}" "/*")',
      'import "dart:io";',
      'import "package:http/http.dart" as http;',
      '@Deprecated("*/")',
      'import "package:flutter/material.dart";',
      'class CustomLexProbePage extends StatelessWidget {',
      '  const CustomLexProbePage({super.key});',
      '  @override',
      '  Widget build(BuildContext context) => const SizedBox();',
      '}',
    ].join("\n");

    const errsA = validateSingleForgedFile("lex_probe", { relativePath: file, content: probeR2A }, file, "CustomLexProbePage");
    expect(errsA.some((e) => e.includes("dart:io"))).toBe(true);
    expect(errsA.some((e) => e.includes("package:http/http.dart"))).toBe(true);
    expect(errsA.some((e) => e.includes("@ 元数据注解"))).toBe(true);

    // 即使脱离 @ 注解，插值内嵌套引号与花括号也绝不能把后续代码吞成块注释
    const nonAnnotDesync = [
      'import "package:flutter/material.dart";',
      'class CustomLexProbePage extends StatelessWidget {',
      '  const CustomLexProbePage({super.key});',
      '  @override',
      '  Widget build(BuildContext context) {',
      '    final a = "${"}"}" "/*";',
      '    final env = Platform.environment;',
      '    final b = "*/";',
      '    return Text("$a $env $b");',
      '  }',
      '}',
    ].join("\n");
    const lexedDesync = lexDartSource(nonAnnotDesync);
    expect(lexedDesync.lexErrors).toEqual([]);
    expect(lexedDesync.codeWithoutComments).toContain("Platform.environment");
    const errsDesync = validateSingleForgedFile("lex_probe", { relativePath: file, content: nonAnnotDesync }, file, "CustomLexProbePage");
    expect(errsDesync.some((e) => e.includes("Platform.environment"))).toBe(true);

    // 纵深防御：禁止 @ 注解修饰任何顶层指令、禁止 library 指令、禁止相邻字符串拼接 URI、禁止 #! / BOM 块注释失步
    const extraDirectives = [
      '@Deprecated("ok")\nimport "package:flutter/material.dart";',
      '@deprecated\nimport "package:flutter/material.dart";',
      '@MyAnnot({"a": 1})\nimport "package:flutter/material.dart";',
      'library secret_lib;\nimport "package:flutter/material.dart";',
      'import "dart:" "io";',
      'import "dart:async" "";',
      '#! /*\nimport "dart:io";\nfinal x = "*/";',
      '\uFEFF#! /*\nimport "dart:io";\nfinal x = "*/";',
    ];
    for (const payload of extraDirectives) {
      const errs = validateDartImports("lex_probe", file, payload);
      expect(errs.length, `R2-1 必须拦截: ${payload}`).toBeGreaterThan(0);
    }

    // 合法复杂插值（多行插值、嵌套 ${...}、插值内 r"}"、map 字面量、注释、类上 @immutable）不得误报
    const validComplex = [
      'import "package:flutter/material.dart";',
      '@immutable',
      'class CustomLexProbePage extends StatelessWidget {',
      '  const CustomLexProbePage({super.key});',
      '  @override',
      '  Widget build(BuildContext context) {',
      '    final s1 = "hello ${',
      '      1 + 2',
      '    } world";',
      '    final s2 = "${r"}"}";',
      '    final s3 = "${{\'k\': "${"}" /* } */}"}}";',
      '    return Text("$s1 $s2 $s3");',
      '  }',
      '}',
    ].join("\n");
    expect(
      validateSingleForgedFile("lex_probe", { relativePath: file, content: validComplex }, file, "CustomLexProbePage")
    ).toEqual([]);
  });

  it("R2-2 (Probe R2-B): normalizes standalone CR (\\r) line terminators and rejects CR/NUL/BiDi control chars without breaking valid CRLF", () => {
    // 探针 R2-B：单行注释后跟独立 \r 试图一次性穿透四道防线
    const probeR2B = [
      '// safe comment\rimport "dart:io";\rimport "package:http/http.dart" as http;',
      'import "package:flutter/material.dart";',
      'class CustomLexProbePage extends StatelessWidget {',
      '  const CustomLexProbePage({super.key});',
      '  @override',
      '  Widget build(BuildContext context) {',
      '    // hide:\r    final env = Platform.environment;',
      '    return Scaffold(',
      '      // hide:\r      body: ElevatedButton(onPressed: () {}, child: const Text("功能敬请期待")),',
      '    );',
      '  }',
      '}',
    ].join("\n");

    // 即使只调用 validateDartImports（不经过 validateSingleForgedFile 的控制字符检查），也必须抓出 \r 后的 dart:io 与 http
    const importErrs = validateDartImports("lex_probe", file, probeR2B);
    expect(importErrs.some((e) => e.includes("dart:io"))).toBe(true);
    expect(importErrs.some((e) => e.includes("package:http/http.dart"))).toBe(true);

    // validateSingleForgedFile 必须全部拦截五重异常
    const fullErrs = validateSingleForgedFile("lex_probe", { relativePath: file, content: probeR2B }, file, "CustomLexProbePage");
    expect(fullErrs.some((e) => e.includes("独立回车"))).toBe(true);
    expect(fullErrs.some((e) => e.includes("dart:io"))).toBe(true);
    expect(fullErrs.some((e) => e.includes("Platform.environment"))).toBe(true);
    expect(fullErrs.some((e) => e.includes("空交互事件回调"))).toBe(true);
    expect(fullErrs.some((e) => e.includes("占位文案"))).toBe(true);

    // 控制字符 \0、BiDi 覆写符、单行字符串跨未转义换行均须拒绝
    const nulErrs = validateSingleForgedFile("lex_probe", {
      relativePath: file,
      content: 'import "package:flutter/material.dart";\n// \0\nclass CustomLexProbePage extends StatelessWidget { const CustomLexProbePage({super.key}); @override Widget build(BuildContext c) => const SizedBox(); }',
    });
    expect(nulErrs.some((e) => e.includes("\\0"))).toBe(true);

    const bidiErrs = validateSingleForgedFile("lex_probe", {
      relativePath: file,
      content: 'import "package:flutter/material.dart";\n// \u202E\nclass CustomLexProbePage extends StatelessWidget { const CustomLexProbePage({super.key}); @override Widget build(BuildContext c) => const SizedBox(); }',
    });
    expect(bidiErrs.some((e) => e.includes("BiDi"))).toBe(true);

    const unclosedLineStr = 'final s = "broken\nimport "dart:io";\n';
    expect(lexDartSource(unclosedLineStr).lexErrors.length).toBeGreaterThan(0);

    // 合法 CRLF (\r\n) 源码必须正常通过
    const validCrlf = [
      'import "package:flutter/material.dart";',
      'class CustomLexProbePage extends StatelessWidget {',
      '  const CustomLexProbePage({super.key});',
      '  @override',
      '  Widget build(BuildContext context) => const Text("正常页面");',
      '}',
    ].join("\r\n");
    expect(
      validateSingleForgedFile("lex_probe", { relativePath: file, content: validCrlf }, file, "CustomLexProbePage")
    ).toEqual([]);
  });

  it("R2-1 (Probe R2-C): strips comments inside ${...} interpolations and catches empty handlers with string-paren defaults or noop statements", () => {
    // 探针 R2-C：插值内含注释空回调
    const probeR2C = [
      'import "package:flutter/material.dart";',
      'class CustomLexProbePage extends StatelessWidget {',
      '  const CustomLexProbePage({super.key});',
      '  @override',
      '  Widget build(BuildContext context) => Text("${(() { final w = ElevatedButton(onPressed: () { /* noop */ }, child: const Text(\'x\')); return w.hashCode; })()}");',
      '}',
    ].join("\n");
    const errsC = validateSingleForgedFile("lex_probe", { relativePath: file, content: probeR2C }, file, "CustomLexProbePage");
    expect(errsC.some((e) => e.includes("空交互事件回调"))).toBe(true);

    // 插值内块注释 + 占位文案
    const interpPlaceholder = [
      'import "package:flutter/material.dart";',
      'class CustomLexProbePage extends StatelessWidget {',
      '  const CustomLexProbePage({super.key});',
      '  @override',
      '  Widget build(BuildContext context) => Text("${/* trick */ \'功能敬请期待\'}");',
      '}',
    ].join("\n");
    const errsP = validateSingleForgedFile("lex_probe", { relativePath: file, content: interpPlaceholder }, file, "CustomLexProbePage");
    expect(errsP.some((e) => e.includes("占位文案"))).toBe(true);

    // 参数默认值字符串含 ")" 与空语句体 { ; } / { return; }
    const trickyHandlers = [
      'onPressed: ([String s = ")"]) {}',
      'onPressed: () { ; }',
      'onPressed: () { return; }',
    ];
    for (const h of trickyHandlers) {
      const code = `import "package:flutter/material.dart";
class CustomLexProbePage extends StatelessWidget {
  const CustomLexProbePage({super.key});
  @override
  Widget build(BuildContext context) => WidgetX(${h});
}`;
      const errs = validateSingleForgedFile("lex_probe", { relativePath: file, content: code }, file, "CustomLexProbePage");
      expect(errs.some((e) => e.includes("空交互事件回调")), `必须拦截: ${h}`).toBe(true);
    }

    // 字符串里的 onPressed: () {} 与正常有返回值的回调不得误报
    const safeCode = [
      'import "package:flutter/material.dart";',
      'class CustomLexProbePage extends StatelessWidget {',
      '  const CustomLexProbePage({super.key});',
      '  @override',
      '  Widget build(BuildContext context) => ElevatedButton(',
      '    onPressed: () { return debugPrint("ok"); },',
      '    child: const Text("示例文本 onPressed: () {}"),',
      '  );',
      '}',
    ].join("\n");
    expect(
      validateSingleForgedFile("lex_probe", { relativePath: file, content: safeCode }, file, "CustomLexProbePage")
    ).toEqual([]);
  });
});
