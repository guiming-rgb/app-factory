#!/usr/bin/env node
/**
 * npm run verify:generated
 * 生成物真实门禁：不看字符串，只看编译器的结论。
 *
 * 19 套内置模板 + 19 个行业 spec + 全屏幕类型 spec + schema 示例 spec：
 *   1. validateAppSpec 必须通过
 *   2. 三栈全部生成
 *   3. Flutter：pub get + dart analyze，ERROR 必须为 0；再真实运行 test/app_flow_test.dart
 *   4. 微信：wcc / wcsc 编译必须通过
 *   5. 鸿蒙：页面注册、相对 import、路由跳转必须闭合（没有 hvigor，这不等于编译通过）
 *
 * 用法：
 *   npx tsx scripts/verify-generated-apps.mjs [--strict] [--filter=a,b]
 *        [--stack=flutter,wechat,harmony] [--report=out.json] [--keep=dir]
 *
 * --strict：工具链缺失算失败。CI 必须带，否则这个门禁又会退化成跳过。
 * --no-flows：只做静态分析，不跑流程测试。
 * VERIFY_DART_OFFLINE=1：用 dart pub get --offline。只给拿不到 flutter 工具的环境用。
 * VERIFY_WIDGET_TEST_CMD：替代 flutter test 的命令，收 <app目录> <测试文件> 两个参数。
 */
import { spawnSync } from "child_process";
import { cp, mkdir, rm, writeFile } from "fs/promises";
import { existsSync, readFileSync, readdirSync } from "fs";
import { dirname, join, normalize, relative } from "path";
import { fileURLToPath } from "url";

import { ALL_INDUSTRIES, buildAllScreenTypesSpec, buildIndustrySpec } from "./lib/app-fixtures.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const STACKS = ["flutter", "wechat", "harmony"];

function parseArgs(argv) {
  const value = (name) =>
    argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  return {
    strict: argv.includes("--strict"),
    filter: value("filter")?.split(",").map((s) => s.trim()).filter(Boolean) ?? null,
    stacks: value("stack")?.split(",").map((s) => s.trim()).filter(Boolean) ?? STACKS,
    report: value("report") ?? null,
    keep: value("keep") ?? null,
  };
}

async function loadFixtures(filter) {
  const { TEMPLATE_LIBRARY } = await import("../lib/app-spec/template-library.ts");
  const fixtures = [
    ...TEMPLATE_LIBRARY.map((t) => ({ id: `template:${t.id}`, spec: t.spec })),
    ...ALL_INDUSTRIES.map((i) => ({
      id: `industry:${i.ind}`,
      spec: buildIndustrySpec(i, "gate"),
    })),
    { id: "screens:all-types", spec: buildAllScreenTypesSpec() },
    ...["valid-minimal", "valid-todo-minimal", "valid-shooter-minimal", "valid-wechat-full"].map((name) => ({
      id: `example:${name}`,
      spec: JSON.parse(readFileSync(join(ROOT, "docs/schemas/examples", `${name}.json`), "utf8")),
    })),
  ];
  if (!filter) return fixtures;
  return fixtures.filter((f) => filter.some((word) => f.id.includes(word)));
}

function probeFlutterToolchain() {
  const offline = process.env.VERIFY_DART_OFFLINE === "1";
  const probe = offline
    ? spawnSync("dart", ["--version"], { encoding: "utf8", timeout: 30_000 })
    : spawnSync("flutter", ["--version"], { encoding: "utf8", timeout: 60_000 });
  return { available: probe.status === 0, offline, flows: !process.argv.includes("--no-flows") };
}

/** 用户看得见的占位文案。注释和输入框提示不算 */
const PLACEHOLDER_TEXT = /占位|脚手架|待实现|敬请期待|Coming soon|Lorem ipsum|Spec placeholder|via\.placeholder\.com/i;

function findPlaceholders(appDir, ext, isComment) {
  const errors = [];
  for (const file of walk(appDir, ext)) {
    if (/\/test\/|\/\.dart_tool\/|\/build\//.test(file)) continue;
    readFileSync(file, "utf8").split("\n").forEach((line, index) => {
      if (isComment(line.trim())) return;
      const hit = line.match(PLACEHOLDER_TEXT);
      if (hit) errors.push(`${relative(appDir, file)}:${index + 1} 占位文案：${hit[0]}`);
    });
  }
  return errors;
}

const isCodeComment = (line) => /^(\/\/|\/\*|\*)/.test(line);

/** 声明页面都要有入口：Tab、菜单、列表跳详情、列表跳表单、业务动作 */
function findUnreachableScreens(appDir) {
  const spec = JSON.parse(readFileSync(join(appDir, "app_spec.json"), "utf8"));
  const tabs = new Set(spec.navigation?.tabs ?? []);
  const screens = spec.screens ?? [];
  const actionTargets = new Set(
    screens.flatMap((s) => s.actions ?? []).map((a) => (a.to ?? "").split("?")[0]),
  );
  const listed = (entity) =>
    screens.some((s) => ["list", "card_grid"].includes(s.type) && s.entity === entity);
  const errors = [];
  for (const screen of screens) {
    if (tabs.has(screen.id) || actionTargets.has(screen.id)) continue;
    if (screen.type === "detail" && !listed(screen.entity)) {
      errors.push(`详情页 ${screen.id} 没有入口：实体 ${screen.entity} 没有列表页`);
    }
  }
  return errors;
}

function checkFlutter(appDir, toolchain) {
  if (!toolchain.available) {
    return { status: "skipped", reason: "未找到 Flutter 工具链" };
  }
  const contentErrors = [
    ...findPlaceholders(join(appDir, "lib"), ".dart", isCodeComment),
    ...findEmptyHandlers(join(appDir, "lib"), ".dart", /\bon[A-Z]\w*:\s*\(\s*\w*\s*\)\s*(async\s*)?\{\s*\}/),
    ...findUnreachableScreens(appDir),
  ];
  if (contentErrors.length > 0) {
    return { status: "failed", reason: "内容检查未通过", errors: contentErrors };
  }
  const opts = { cwd: appDir, encoding: "utf8", timeout: 600_000, maxBuffer: 64 * 1024 * 1024 };
  const pubGet = toolchain.offline
    ? spawnSync("dart", ["pub", "get", "--offline"], opts)
    : spawnSync("flutter", ["pub", "get"], opts);
  if (pubGet.status !== 0) {
    return {
      status: "failed",
      reason: "pub get 失败",
      errors: [`${pubGet.stdout ?? ""}${pubGet.stderr ?? ""}`.trim().slice(-400)],
    };
  }
  const analyze = spawnSync("dart", ["analyze", "--format=machine", "."], opts);
  const lines = `${analyze.stdout ?? ""}\n${analyze.stderr ?? ""}`.split("\n");
  const errors = lines
    .filter((l) => l.startsWith("ERROR|"))
    .map((l) => {
      const p = l.split("|");
      return `${relative(appDir, p[3] ?? "")}:${p[4]} ${p[2]} ${p[7] ?? ""}`;
    });
  const warnings = lines.filter((l) => l.startsWith("WARNING|")).length;
  if (errors.length > 0) return { status: "failed", errors, warnings };
  if (!toolchain.flows) return { status: "passed", errors, warnings };
  return { ...runFlowTest(appDir, opts), warnings };
}

/** 真实运行生成物：页面能打开、表单能保存、动作能执行、购物车能结算 */
function runFlowTest(appDir, opts) {
  const custom = process.env.VERIFY_WIDGET_TEST_CMD;
  const run = custom
    ? spawnSync(custom, [appDir, "test/app_flow_test.dart"], { ...opts, cwd: ROOT })
    : spawnSync("flutter", ["test", "--no-pub", "test/app_flow_test.dart"], opts);
  const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
  // 退出码 0 不够：零用例也算没验证
  const flowTests = Number(output.match(/\+(\d+): All tests passed!/)?.[1] ?? 0);
  if (run.status === 0 && flowTests > 0) return { status: "passed", errors: [], flowTests };
  if (run.status === 0) {
    return { status: "failed", reason: "流程测试没有执行", errors: ["flow 没有执行任何用例"] };
  }
  const failed = output
    .split("\n")
    .filter((line) => /\[E\]\s*$/.test(line) || line.includes("COMPILE_FAILED") || /^.*\.dart:\d+:\d+: Error/.test(line))
    .map((line) => `flow ${line.replace(/^\d+:\d+ \+\d+( -\d+)?: /, "").trim().slice(0, 140)}`);
  return {
    status: "failed",
    reason: "流程测试失败",
    errors: failed.length > 0 ? failed : [`flow ${output.trim().slice(-300)}`],
  };
}

function findEmptyHandlers(root, ext, pattern) {
  const errors = [];
  for (const file of walk(root, ext)) {
    readFileSync(file, "utf8").split("\n").forEach((line, index) => {
      if (pattern.test(line)) errors.push(`${relative(root, file)}:${index + 1} 空事件`);
    });
  }
  return errors;
}

/** WXML 绑定的事件处理函数必须存在，否则点了没反应 */
function findMissingWxmlHandlers(appDir) {
  const errors = [];
  for (const file of walk(appDir, ".wxml")) {
    const jsFile = file.replace(/\.wxml$/, ".js");
    if (!existsSync(jsFile)) continue;
    const source = readFileSync(jsFile, "utf8");
    // 页面逻辑可能来自共享模块：require 的文件一起算
    const required = [...source.matchAll(/require\(["'](\.[^"']+)["']\)/g)]
      .map(([, target]) => join(dirname(jsFile), target.endsWith(".js") ? target : `${target}.js`))
      .filter(existsSync)
      .map((target) => readFileSync(target, "utf8"))
      .join("\n");
    const code = `${source}\n${required}`;
    const wxml = readFileSync(file, "utf8");
    for (const [, handler] of wxml.matchAll(/\b(?:bind|catch)(?::)?\w+="([A-Za-z_]\w*)"/g)) {
      if (!new RegExp(`\\b${handler}\\s*[:(]`).test(code)) {
        errors.push(`${relative(appDir, file)} 绑定了不存在的事件：${handler}`);
      }
    }
  }
  return [...new Set(errors)];
}

/** wcc 放行但运行时不生效的绑定：WXML 表达式不执行方法调用，只有 wxs 模块函数例外 */
function findWxmlMethodCalls(appDir) {
  const errors = [];
  for (const file of walk(appDir, ".wxml")) {
    const text = readFileSync(file, "utf8");
    const modules = [...text.matchAll(/<wxs[^>]*module="(\w+)"/g)].map((m) => m[1]);
    for (const [expr] of text.matchAll(/\{\{[^{}]*\}\}/g)) {
      for (const call of expr.matchAll(/\.\w+\(/g)) {
        const before = expr.slice(0, call.index);
        const owner = before.match(/[\w$]+$/)?.[0] ?? "";
        const prev = before.slice(0, before.length - owner.length).at(-1) ?? "";
        const isModuleCall = modules.includes(owner) && !/[\w$.]/.test(prev);
        if (!isModuleCall) {
          errors.push(`${relative(appDir, file)} 绑定含方法调用：${expr.slice(0, 80)}`);
        }
      }
    }
  }
  return errors;
}

async function checkWechat(appDir) {
  const { runWechatCompilerValidate } = await import("../lib/sandbox/wechat-compile.ts");
  const result = runWechatCompilerValidate({ appDir });
  const { runWechatFlows } = await import("./lib/wechat-flow-check.mjs");
  const bindingErrors = [
    ...(await runWechatFlows(appDir)),
    ...findWxmlMethodCalls(appDir),
    ...findMissingWxmlHandlers(appDir),
    ...findPlaceholders(appDir, ".wxml", (line) => line.startsWith("<!--")),
    ...findPlaceholders(appDir, ".js", isCodeComment),
    ...findUnreachableScreens(appDir),
  ];
  if (result.status === "passed" && bindingErrors.length === 0) {
    return { status: "passed", errors: [] };
  }
  if (result.status === "passed") {
    return { status: "failed", reason: "WXML 绑定不可运行", errors: bindingErrors };
  }
  return {
    status: result.status,
    reason: result.reason,
    errors: [(result.output ?? result.reason ?? "").slice(0, 400), ...bindingErrors],
  };
}

function walk(dir, ext, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, ext, out);
    else if (entry.name.endsWith(ext)) out.push(full);
  }
  return out;
}

function checkHarmony(appDir) {
  const ets = join(appDir, "entry/src/main/ets");
  const pagesFile = join(appDir, "entry/src/main/resources/base/profile/main_pages.json");
  if (!existsSync(pagesFile)) {
    return { status: "failed", reason: "缺 main_pages.json", errors: ["缺 main_pages.json"] };
  }
  const pages = JSON.parse(readFileSync(pagesFile, "utf8")).src ?? [];
  const errors = [];
  for (const page of pages) {
    const pageFile = join(ets, `${page}.ets`);
    if (!existsSync(pageFile)) {
      errors.push(`注册了不存在的页面 ${page}`);
      continue;
    }
    const entries = readFileSync(pageFile, "utf8").match(/^\s*@Entry\b/gm)?.length ?? 0;
    if (entries !== 1) errors.push(`${page} 有 ${entries} 个 @Entry，路由页必须恰好 1 个`);
  }
  const services = readHarmonyServices(join(ets, "services/IndustryServices.ets"));
  const importRe = /import\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"]/g;
  const jumpRe = /(?:pushUrl|replaceUrl)\(\s*\{\s*url:\s*['"`]([^'"`]+)/g;
  for (const file of walk(ets, ".ets")) {
    const text = readFileSync(file, "utf8");
    const rel = relative(ets, file);
    for (const [, target] of text.matchAll(importRe)) {
      if (!target.startsWith(".")) continue;
      const base = normalize(join(dirname(file), target));
      if (![base, `${base}.ets`, `${base}.ts`].some(existsSync)) {
        errors.push(`${rel} import 不存在：${target}`);
      }
    }
    for (const [, url] of text.matchAll(jumpRe)) {
      if (url.includes("$")) continue;
      if (!pages.includes(url)) errors.push(`${rel} 跳转到未注册页面：${url}`);
    }
    if (file.endsWith("IndustryServices.ets")) continue;
    for (const [, service, method] of text.matchAll(/\b(\w+Service)\.(\w+)\(/g)) {
      if (!services.has(service)) continue;
      if (!new RegExp(`import\\s*\\{[^}]*\\b${service}\\b`).test(text)) {
        errors.push(`${rel} 用了 ${service} 但没有 import`);
      }
      if (!services.get(service).has(method)) {
        errors.push(`${rel} 调用不存在的方法：${service}.${method}`);
      }
    }
  }
  for (const file of walk(ets, ".ets")) {
    const rel = relative(ets, file);
    const code = readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => !isCodeComment(line.trim()))
      .join("\n");
    for (const [route] of code.matchAll(/pages\/[A-Z]\w*/g)) {
      if (!pages.includes(route)) errors.push(`${rel} 路由未注册：${route}`);
    }
  }
  errors.push(
    ...findArkTsViolations(ets, pages),
    ...findPlaceholders(ets, ".ets", isCodeComment),
    ...findEmptyHandlers(ets, ".ets", /\.onClick\(\(\)\s*=>\s*\{\s*\}\)/),
    ...findUnreachableScreens(appDir),
  );
  return { status: errors.length === 0 ? "passed" : "failed", errors: [...new Set(errors)] };
}

/** 没有 hvigor 时能查到的 ArkTS 严格模式硬错误。这不等于编译通过 */
const ARKTS_RULES = [
  [/\{\s*\.\.\.\w/, "对象展开"],
  [/\bas any\b|:\s*any\b/, "any 类型"],
  [/Array<\{|:\s*\{\s*\w+\??\s*:\s*(string|number|boolean)\b/, "对象字面量类型"],
  [/\bfetch\(/, "全局 fetch 不存在，要用 @ohos.net.http"],
  [/^\s*var\s/, "var"],
  [/\b(const|let)\s*[[{]/, "解构"],
  [/\{\s*\[[^\]]+\]\s*:/, "计算属性名"],
];

/** 只查编译会走到的文件：页面和入口 Ability 的 import 闭包 */
function arkTsReachable(ets, pages) {
  const queue = [...pages.map((page) => join(ets, `${page}.ets`)), join(ets, "entryability/EntryAbility.ets")];
  const seen = new Set();
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    for (const [, target] of readFileSync(file, "utf8").matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
      queue.push(`${normalize(join(dirname(file), target))}.ets`);
    }
  }
  return [...seen];
}

function findArkTsViolations(ets, pages) {
  const errors = [];
  for (const file of arkTsReachable(ets, pages)) {
    readFileSync(file, "utf8").split("\n").forEach((line, index) => {
      if (isCodeComment(line.trim())) return;
      for (const [pattern, label] of ARKTS_RULES) {
        if (pattern.test(line)) errors.push(`${relative(ets, file)}:${index + 1} ArkTS 不允许：${label}`);
      }
    });
  }
  return errors;
}

/** 解析 IndustryServices.ets：service 名 → 方法名集合 */
function readHarmonyServices(file) {
  const services = new Map();
  if (!existsSync(file)) return services;
  const text = readFileSync(file, "utf8");
  for (const [, name, body] of text.matchAll(/export const (\w+Service) = \{([\s\S]*?)\n\};/g)) {
    services.set(name, new Set([...body.matchAll(/\n {2}(\w+):/g)].map((m) => m[1])));
  }
  return services;
}

function badge(result) {
  if (!result) return "-";
  if (result.status === "passed") return "ok";
  if (result.status === "skipped") return "skip";
  return `FAIL(${result.errors?.length ?? 1})`;
}

async function verifyOne(fixture, generators, toolchain, opts) {
  const row = { id: fixture.id, valid: true, stacks: {} };
  const { validateAppSpec } = generators;
  const validation = validateAppSpec(fixture.spec);
  if (!validation.ok) {
    row.valid = false;
    row.validationErrors = validation.errors;
    return row;
  }

  for (const stack of opts.stacks) {
    let outputDir;
    try {
      const generated = await generators[stack](fixture.spec, { keepOutput: true });
      outputDir = generated.outputDir;
      if (stack === "flutter") row.stacks.flutter = checkFlutter(outputDir, toolchain);
      if (stack === "wechat") row.stacks.wechat = await checkWechat(outputDir);
      if (stack === "harmony") row.stacks.harmony = checkHarmony(outputDir);
      if (opts.keep) {
        const dst = join(opts.keep, stack, fixture.id.replace(":", "-"));
        await rm(dst, { recursive: true, force: true });
        await mkdir(dirname(dst), { recursive: true });
        await cp(outputDir, dst, { recursive: true });
      }
    } catch (err) {
      row.stacks[stack] = {
        status: "failed",
        reason: "生成失败",
        errors: [err instanceof Error ? err.message : String(err)],
      };
    } finally {
      if (outputDir) {
        await rm(dirname(outputDir), { recursive: true, force: true }).catch(() => {});
      }
    }
  }
  return row;
}

function isRowFailed(row, strict) {
  if (!row.valid) return true;
  return Object.values(row.stacks).some(
    (r) => r.status === "failed" || (strict && r.status === "skipped"),
  );
}

function summarizeErrors(rows) {
  const counts = new Map();
  for (const row of rows) {
    for (const [stack, result] of Object.entries(row.stacks)) {
      for (const err of result.errors ?? []) {
        const key = `${stack} ${err.replace(/^\S+:\d+\s/, "").slice(0, 110)}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const silence = { log: console.log, warn: console.warn, error: console.error };

  const generators = {
    validateAppSpec: (await import("../lib/app-spec/validate.ts")).validateAppSpec,
    flutter: (await import("../lib/flutter-codegen/generate.ts")).generateFlutterProject,
    wechat: (await import("../lib/wechat-codegen/generate.ts")).generateWechatProject,
    harmony: (await import("../lib/harmony-codegen/generate.ts")).generateHarmonyProject,
  };
  const toolchain = opts.stacks.includes("flutter")
    ? probeFlutterToolchain()
    : { available: false, offline: false };
  const fixtures = await loadFixtures(opts.filter);

  silence.log(`══ 生成物门禁：${fixtures.length} 个 spec × ${opts.stacks.join("/")} ══\n`);
  if (opts.stacks.includes("flutter") && !toolchain.available) {
    silence.log(`  ⚠ 未找到 Flutter 工具链${opts.strict ? "（--strict：算失败）" : "，Flutter 跳过"}\n`);
  }

  const rows = [];
  for (const fixture of fixtures) {
    console.log = console.warn = console.error = () => {};
    const row = await verifyOne(fixture, generators, toolchain, opts);
    Object.assign(console, silence);
    rows.push(row);
    const cells = opts.stacks.map((s) => `${s[0].toUpperCase()}:${badge(row.stacks[s])}`);
    const mark = isRowFailed(row, opts.strict) ? "✗" : "✓";
    silence.log(`  ${mark} ${fixture.id.padEnd(30)} ${row.valid ? cells.join("  ") : `校验失败 ${row.validationErrors.slice(0, 2).join("; ")}`}`);
  }

  const failed = rows.filter((r) => isRowFailed(r, opts.strict));
  const top = summarizeErrors(rows);
  if (top.length > 0) {
    silence.log(`\n── 错误归类（前 25）──`);
    for (const [message, count] of top.slice(0, 25)) {
      silence.log(`  ${String(count).padStart(4)}  ${message}`);
    }
  }

  if (opts.report) {
    await writeFile(opts.report, JSON.stringify({ rows, top }, null, 1), "utf8");
  }
  silence.log(`\n══ 结果: ${rows.length - failed.length} 通过 / ${failed.length} 失败 ══`);
  process.exit(failed.length > 0 ? 1 : 0);
}

export { checkHarmony, findArkTsViolations, findMissingWxmlHandlers, findPlaceholders, findWxmlMethodCalls };

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
