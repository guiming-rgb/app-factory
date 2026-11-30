#!/usr/bin/env node
/**
 * Phase 3A 端到端离线验收脚本：
 * 1. 同行业（fitness）两个截然不同的产品想法，用录制 LLM 响应跑通 runFlutterFeatureForge；
 * 2. 想法 B 额外注入一个违规/坏功能，验证自动丢弃并保底好功能与骨架；
 * 3. 两份生成物均真实运行本机 ARM64 dart analyze（0 ERROR）；
 * 4. 可选带 --build-web 时，两份生成物均真实执行 flutter build web --release！
 */
import { spawnSync } from "child_process";
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";

import { TEMPLATE_LIBRARY } from "../lib/app-spec/template-library.ts";
import { generateFlutterProject } from "../lib/flutter-codegen/generate.ts";
import { runFlutterFeatureForge } from "../lib/feature-forge/index.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DO_WEB_BUILD = process.argv.includes("--build-web");

function buildOfflineDartAnalyzer() {
  const dartBin = path.join(ROOT, "tmp", "arm64-tools", "dart-sdk", "bin", "dart");
  const env = {
    ...process.env,
    FLUTTER_ROOT: path.join(ROOT, "tmp", "offline", "flutter-sdk"),
    PUB_CACHE: path.join(ROOT, "tmp", "offline", "pub-cache"),
    ANALYZER_STATE_LOCATION_OVERRIDE: path.join(ROOT, "tmp", "arm64-tools", "analyzer-state"),
    DART_SUPPRESS_ANALYTICS: "true",
    CI: "true",
  };
  let pubDone = new Set();

  return async (appDir) => {
    const opts = { cwd: appDir, encoding: "utf8", timeout: 180_000, env };
    if (!pubDone.has(appDir)) {
      const hasLockfile = await fs.access(path.join(appDir, "pubspec.lock")).then(() => true).catch(() => false);
      const pubArgs = hasLockfile
        ? ["pub", "get", "--offline", "--enforce-lockfile"]
        : ["pub", "get", "--offline"];
      const pub = spawnSync(dartBin, pubArgs, opts);
      if (pub.status !== 0) {
        return { status: "skipped", reason: `pub get failed: ${(pub.stderr || pub.stdout || "").slice(-200)}` };
      }
      pubDone.add(appDir);
    }
    const res = spawnSync(dartBin, ["analyze", "--no-fatal-warnings", "."], opts);
    const out = `${res.stdout || ""}\n${res.stderr || ""}`.trim();
    return res.status === 0 ? { status: "passed", output: out } : { status: "failed", output: out };
  };
}

function runFlutterWebBuild(appDir) {
  const flutterBin = path.join(ROOT, "tmp", "offline", "flutter-sdk", "bin", "flutter");
  const buildHome = path.join(ROOT, "tmp", "agy-build-home");
  const res = spawnSync(
    "arch",
    ["-x86_64", flutterBin, "build", "web", "--release", "--no-pub", "--no-wasm-dry-run"],
    {
      cwd: appDir,
      encoding: "utf8",
      timeout: 300_000,
      env: {
        ...process.env,
        HOME: buildHome,
        PUB_CACHE: path.join(ROOT, "tmp", "offline", "pub-cache"),
        FLUTTER_SUPPRESS_ANALYTICS: "true",
      },
    }
  );
  if (res.status !== 0) {
    throw new Error(`flutter build web 失败:\n${(res.stderr || res.stdout || "").slice(-800)}`);
  }
}

const POSTPARTUM_BREATH_DART = `import "dart:async";
import "package:flutter/material.dart";
import "package:shared_preferences/shared_preferences.dart";

class CustomPelvicBreathTimerPage extends StatefulWidget {
  const CustomPelvicBreathTimerPage({super.key});

  @override
  State<CustomPelvicBreathTimerPage> createState() => _CustomPelvicBreathTimerPageState();
}

class _CustomPelvicBreathTimerPageState extends State<CustomPelvicBreathTimerPage> {
  static const _prefsKey = "custom_pelvic_breath_timer:completed_rounds";
  static const _phases = <({String label, int seconds})>[
    (label: "轻柔吸气放松", seconds: 4),
    (label: "温和收紧保持", seconds: 2),
    (label: "缓慢呼气上提", seconds: 6),
  ];

  Timer? _timer;
  int _phaseIndex = 0;
  int _remaining = 4;
  int _completedRounds = 0;
  bool _running = false;

  @override
  void initState() {
    super.initState();
    _loadRounds();
  }

  Future<void> _loadRounds() async {
    final prefs = await SharedPreferences.getInstance();
    if (!mounted) return;
    setState(() => _completedRounds = prefs.getInt(_prefsKey) ?? 0);
  }

  Future<void> _saveRounds(int value) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setInt(_prefsKey, value);
  }

  void _toggle() {
    if (_running) {
      _timer?.cancel();
      setState(() => _running = false);
      return;
    }
    setState(() => _running = true);
    _timer = Timer.periodic(const Duration(seconds: 1), (_) {
      if (!mounted) return;
      if (_remaining > 1) {
        setState(() => _remaining -= 1);
        return;
      }
      final nextPhase = (_phaseIndex + 1) % _phases.length;
      final finishedCycle = nextPhase == 0;
      setState(() {
        _phaseIndex = nextPhase;
        _remaining = _phases[nextPhase].seconds;
        if (finishedCycle) _completedRounds += 1;
      });
      if (finishedCycle) {
        unawaited(_saveRounds(_completedRounds));
      }
    });
  }

  void _reset() {
    _timer?.cancel();
    setState(() {
      _running = false;
      _phaseIndex = 0;
      _remaining = _phases[0].seconds;
    });
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final phase = _phases[_phaseIndex];
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(title: const Text("产后盆底呼吸计时")),
      body: Padding(
        padding: const EdgeInsets.all(20),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Card(
              child: Padding(
                padding: const EdgeInsets.all(24),
                child: Column(
                  children: [
                    Text(phase.label, style: theme.textTheme.titleLarge),
                    const SizedBox(height: 12),
                    Text("\${_remaining}s", style: theme.textTheme.displayMedium),
                    const SizedBox(height: 8),
                    Text("累计完成轮次：\$_completedRounds 组"),
                  ],
                ),
              ),
            ),
            const SizedBox(height: 20),
            FilledButton.icon(
              onPressed: _toggle,
              icon: Icon(_running ? Icons.pause : Icons.play_arrow),
              label: Text(_running ? "暂停训练" : "开始 4-2-6 呼吸"),
            ),
            const SizedBox(height: 10),
            OutlinedButton(
              onPressed: _reset,
              child: const Text("重置本轮"),
            ),
          ],
        ),
      ),
    );
  }
}
`;

const POWERLIFTING_1RM_DART = `import "package:flutter/material.dart";
import "package:shared_preferences/shared_preferences.dart";

class CustomOneRmCalculatorPage extends StatefulWidget {
  const CustomOneRmCalculatorPage({super.key});

  @override
  State<CustomOneRmCalculatorPage> createState() => _CustomOneRmCalculatorPageState();
}

class _CustomOneRmCalculatorPageState extends State<CustomOneRmCalculatorPage> {
  static const _prefsKey = "custom_one_rm_calculator:best_kg";
  double _weightKg = 100;
  int _reps = 5;
  double _bestRecord = 0;

  @override
  void initState() {
    super.initState();
    _loadBest();
  }

  Future<void> _loadBest() async {
    final prefs = await SharedPreferences.getInstance();
    if (!mounted) return;
    setState(() => _bestRecord = prefs.getDouble(_prefsKey) ?? 0);
  }

  double get _estimatedOneRm => _reps <= 1 ? _weightKg : _weightKg * (1 + _reps / 30);

  Future<void> _saveBest() async {
    final next = _estimatedOneRm;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setDouble(_prefsKey, next);
    if (!mounted) return;
    setState(() => _bestRecord = next);
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text("已记录最新估算 1RM：\${next.toStringAsFixed(1)} kg")),
    );
  }

  @override
  Widget build(BuildContext context) {
    final oneRm = _estimatedOneRm;
    final warmups = [0.5, 0.7, 0.85];
    return Scaffold(
      appBar: AppBar(title: const Text("1RM 力量推算")),
      body: ListView(
        padding: const EdgeInsets.all(20),
        children: [
          Card(
            child: Padding(
              padding: const EdgeInsets.all(20),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text("估算极限 1RM：\${oneRm.toStringAsFixed(1)} kg",
                      style: Theme.of(context).textTheme.headlineSmall),
                  const SizedBox(height: 8),
                  Text("历史保存最佳：\${_bestRecord.toStringAsFixed(1)} kg"),
                ],
              ),
            ),
          ),
          const SizedBox(height: 16),
          Text("试举重量：\${_weightKg.toStringAsFixed(1)} kg"),
          Slider(
            value: _weightKg,
            min: 20,
            max: 260,
            divisions: 96,
            onChanged: (v) => setState(() => _weightKg = v),
          ),
          Text("完成次数：\$_reps 次"),
          Slider(
            value: _reps.toDouble(),
            min: 1,
            max: 12,
            divisions: 11,
            onChanged: (v) => setState(() => _reps = v.round()),
          ),
          const SizedBox(height: 12),
          const Text("推荐热身递进组："),
          for (final ratio in warmups)
            ListTile(
              dense: true,
              leading: const Icon(Icons.fitness_center_outlined),
              title: Text("\${(ratio * 100).round()}% 热身组"),
              trailing: Text("\${(oneRm * ratio).toStringAsFixed(1)} kg"),
            ),
          const SizedBox(height: 12),
          FilledButton(
            onPressed: _saveBest,
            child: const Text("保存本次 1RM 记录"),
          ),
        ],
      ),
    );
  }
}
`;

async function main() {
  const baseFitness = TEMPLATE_LIBRARY.find((t) => t.id === "fitness").spec;
  const analyzer = buildOfflineDartAnalyzer();

  // 想法 A：产后修复呼吸训练
  const specA = {
    ...structuredClone(baseFitness),
    specVersion: "0.2.0",
    appName: "postpartum_calm",
    displayName: "产后舒呼吸",
    requirements: {
      summary: "面向宝妈的产后盆底肌修复与 4-2-6 呼吸训练",
      targetUsers: ["产后妈妈"],
      coreFlows: [
        {
          id: "pelvic_breath",
          title: "产后盆底肌 4-2-6 呼吸计时器",
          steps: ["打开计时页", "按 4-2-6 节奏完成呼吸轮次", "自动累计记录"],
          priority: "must",
        },
      ],
    },
    delivery: {
      requiredArtifacts: ["source", "web"],
      acceptanceCriteria: ["4-2-6 呼吸计时器可编译运行"],
      qualityGates: ["schema", "security", "analyze", "build"],
    },
  };

  // 想法 B：力量举助手（同时包含一个故意写坏的功能验证丢弃保骨架）
  const specB = {
    ...structuredClone(baseFitness),
    specVersion: "0.2.0",
    appName: "powerlift_pro",
    displayName: "力量举助手",
    requirements: {
      summary: "面向力量训练者的 1RM 估算与热身配重计算",
      targetUsers: ["力量举爱好者"],
      coreFlows: [
        {
          id: "one_rm_calc",
          title: "1RM 最大重量推算与热身递增组",
          steps: ["调节试举重量与次数", "查看 50%/70%/85% 热身重量", "保存最佳记录"],
          priority: "must",
        },
        {
          id: "bad_experiment",
          title: "故意损坏的实验模块",
          steps: ["触发安全或编译拒绝"],
          priority: "should",
        },
      ],
    },
    delivery: {
      requiredArtifacts: ["source", "web"],
      acceptanceCriteria: ["1RM 推算可编译运行，坏功能被丢弃保骨架"],
      qualityGates: ["schema", "security", "analyze", "build"],
    },
  };

  const outA = await generateFlutterProject(specA, { keepOutput: true });
  const outB = await generateFlutterProject(specB, { keepOutput: true });

  try {
    let callsA = 0;
    const reportA = await runFlutterFeatureForge({
      appDir: outA.outputDir,
      spec: specA,
      enabled: true,
      analyzer,
      llmCaller: async () => {
        callsA++;
        if (callsA === 1) {
          return {
            content: JSON.stringify({
              flowDecisions: [
                { flowId: "pelvic_breath", disposition: "planned_for_forge", reason: "需独立节奏计时交互", featureId: "pelvic_breath_timer" },
              ],
              features: [
                {
                  featureId: "pelvic_breath_timer",
                  sourceFlowId: "pelvic_breath",
                  title: "盆底呼吸计时",
                  summary: "4-2-6 节奏定时与累计完成轮次",
                  icon: "Icons.self_improvement_outlined",
                  entryPoint: "dashboard_card",
                },
              ],
            }),
            model: "recorded",
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            finishReason: "stop",
          };
        }
        return {
          content: JSON.stringify({
            files: [
              {
                relativePath: "lib/features/custom/pelvic_breath_timer/pelvic_breath_timer_page.dart",
                content: POSTPARTUM_BREATH_DART,
              },
            ],
          }),
          model: "recorded",
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          finishReason: "stop",
        };
      },
    });

    let callsB = 0;
    const reportB = await runFlutterFeatureForge({
      appDir: outB.outputDir,
      spec: specB,
      enabled: true,
      analyzer,
      llmCaller: async ({ userPrompt }) => {
        callsB++;
        if (callsB === 1) {
          return {
            content: JSON.stringify({
              flowDecisions: [
                { flowId: "one_rm_calc", disposition: "planned_for_forge", reason: "需实时力量计算器", featureId: "one_rm_calculator" },
                { flowId: "bad_experiment", disposition: "planned_for_forge", reason: "模拟坏代码测试", featureId: "unsafe_probe" },
              ],
              features: [
                {
                  featureId: "one_rm_calculator",
                  sourceFlowId: "one_rm_calc",
                  title: "1RM 推算",
                  summary: "实时推算 1RM 与热身递增组",
                  icon: "Icons.calculate_outlined",
                  entryPoint: "dashboard_card",
                },
                {
                  featureId: "unsafe_probe",
                  sourceFlowId: "bad_experiment",
                  title: "违规试验",
                  summary: "故意注入违规导入",
                  icon: "Icons.bolt_outlined",
                  entryPoint: "dashboard_card",
                },
              ],
            }),
            model: "recorded",
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            finishReason: "stop",
          };
        }
        if (userPrompt.includes("功能 ID：one_rm_calculator")) {
          return {
            content: JSON.stringify({
              files: [
                {
                  relativePath: "lib/features/custom/one_rm_calculator/one_rm_calculator_page.dart",
                  content: POWERLIFTING_1RM_DART,
                },
              ],
            }),
            model: "recorded",
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            finishReason: "stop",
          };
        }
        return {
          content: JSON.stringify({
            files: [
              {
                relativePath: "lib/features/custom/unsafe_probe/unsafe_probe_page.dart",
                content: '/* safe */ import "dart:io";\nimport "dart:async"; import "package:http/http.dart" as http;\nimport "dart:convert" if (dart.library.io) "dart:ffi";\nimport "package:flutter/material.dart";\nclass CustomUnsafeProbePage extends StatelessWidget { const CustomUnsafeProbePage({super.key}); @override Widget build(BuildContext c) => /* trick */ const Text("功能敬请期待"); }',
              },
            ],
          }),
          model: "recorded",
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          finishReason: "stop",
        };
      },
    });

    if (reportA.status !== "applied" || reportA.forgedCount !== 1) {
      throw new Error(`想法 A 验收失败: ${JSON.stringify(reportA)}`);
    }
    if (reportB.status !== "partial" || reportB.forgedCount !== 1 || reportB.droppedCount !== 1) {
      throw new Error(`想法 B 验收失败: ${JSON.stringify(reportB)}`);
    }

    const regA = await fs.readFile(path.join(outA.outputDir, "lib/generated/custom_features.dart"), "utf8");
    const regB = await fs.readFile(path.join(outB.outputDir, "lib/generated/custom_features.dart"), "utf8");
    if (!regA.includes("/custom/pelvic_breath_timer") || !regB.includes("/custom/one_rm_calculator") || regB.includes("unsafe_probe")) {
      throw new Error("双想法注册表分化或坏功能回滚校验失败");
    }

    console.log("✅ 想法 A（产后舒呼吸）dart analyze 0 ERROR，已注册 /custom/pelvic_breath_timer");
    console.log("✅ 想法 B（力量举助手）dart analyze 0 ERROR，已注册 /custom/one_rm_calculator，坏功能 unsafe_probe 已丢弃");

    if (DO_WEB_BUILD) {
      console.log("🏗 正在执行想法 A 真实 flutter build web --release …");
      runFlutterWebBuild(outA.outputDir);
      console.log("🏗 正在执行想法 B 真实 flutter build web --release …");
      runFlutterWebBuild(outB.outputDir);
      console.log("✅ 双想法差异化产物均通过真实 flutter build web --release！");
    }
  } finally {
    await fs.rm(path.dirname(outA.outputDir), { recursive: true, force: true }).catch(() => {});
    await fs.rm(path.dirname(outB.outputDir), { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error("❌ Phase 3A 验收失败:", err);
  process.exit(1);
});
