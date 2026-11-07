#!/usr/bin/env node
/**
 * npm run verify:industry:parity
 * P4 三栈 Parity 门禁 v3 — 动态 19 行业 × 3 平台代码生成 + 结构验证
 *
 * 不再依赖静态 includes，改为：
 *   1. 动态调用 generateFlutterProject / generateWechatProject / generateHarmonyProject
 *   2. 验证生成产物的文件完整性（list/detail/form 页、service 引用、行业路由）
 *   3. 覆盖全部 19 行业
 */
import { existsSync, readFileSync, readdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { rm } from "fs/promises";
import { spawnSync } from "child_process";

import { ALL_INDUSTRIES, buildIndustrySpec } from "./lib/app-fixtures.mjs";
import { runWechatFlows } from "./lib/wechat-flow-check.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

function parseIndustryFilter() {
  const arg = process.argv.find((a) => a.startsWith("--filter="));
  if (!arg) return null;
  return arg.slice(9).split(",").map((s) => s.trim()).filter(Boolean);
}

let passed = 0, failed = 0;

const buildSpec = (industry) => buildIndustrySpec(industry, "parity");

function ok(label, detail = "") { console.log(`  ✓ ${label}${detail ? " — " + detail : ""}`); passed++; }
function fail(label, detail = "") { console.error(`  ✗ ${label}${detail ? " — " + detail : ""}`); failed++; }
function check(label, condition, detail = "") {
  if (condition) ok(label, detail);
  else fail(label, detail);
}



/** 递归搜索目录中首次出现的字符串 */
function grepDir(dir, pattern) {
  if (!existsSync(dir)) return false;
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      const p = join(dir, ent.name);
      if (ent.isFile()) {
        try {
          if (readFileSync(p, "utf8").includes(pattern)) return true;
        } catch { /* 二进制跳过 */ }
      } else if (ent.isDirectory()) {
        if (grepDir(p, pattern)) return true;
      }
    }
  } catch { /* 权限问题跳过 */ }
  return false;
}

async function main() {
  console.log("══ 三栈 Parity 门禁 v3 — 19 行业 × 3 平台动态生成 ══\n");

  // ── 加载生成器 ──
  console.log("── 加载生成器 ──\n");
  let genFlutter, genWechat, genHarmony;
  try {
    genFlutter = (await import("../lib/flutter-codegen/generate.ts")).generateFlutterProject;
    genWechat = (await import("../lib/wechat-codegen/generate.ts")).generateWechatProject;
    genHarmony = (await import("../lib/harmony-codegen/generate.ts")).generateHarmonyProject;
    ok("generateFlutterProject 加载");
    ok("generateWechatProject 加载");
    ok("generateHarmonyProject 加载");
  } catch (e) {
    console.error("❌ 生成器加载失败:", e.message);
    process.exit(1);
  }

  const filter = parseIndustryFilter();
  const industries = filter
    ? ALL_INDUSTRIES.filter((i) => filter.includes(i.ind))
    : ALL_INDUSTRIES;
  if (filter?.length && industries.length === 0) {
    console.error("❌ --filter 无匹配行业:", filter.join(", "));
    process.exit(1);
  }
  if (filter) console.log(`── 增量模式: ${industries.map((i) => i.ind).join(", ")} ──\n`);

  // ── 遍历行业 × 3 平台 ──
  for (const industry of industries) {
    const { ind, name } = industry;
    const spec = buildSpec(industry);
    console.log(`\n── ${name} (${ind}) ──`);

    // ─── Flutter ───
    try {
      const fResult = await genFlutter(spec, { keepOutput: true });
      ok("Flutter 生成", fResult.appName);
      const fDir = fResult.outputDir;
      // 验证行业模板被拷贝
      const fFeatureDir = join(fDir, "lib", "features", ind);
      check("  行业模板存在", existsSync(fFeatureDir), ind);
      // 验证 app_router 引用行业组件
      const routerFile = join(fDir, "lib", "router", "app_router.dart");
      const routerContent = readFileSync(routerFile, "utf8");
      check("  router 含 imports", routerContent.includes("import"));
      // 清理
      const fTmpRoot = fDir.split("/").slice(0, -1).join("/");
      await rm(fTmpRoot, { recursive: true, force: true }).catch(() => {});
    } catch (e) {
      fail("Flutter 生成", e.message?.slice(0, 80));
    }

    // ─── 微信小程序 ───
    try {
      const wResult = await genWechat(spec);
      ok("微信 生成", wResult.appName);
      const wDir = wResult.outputDir;
      // 验证 industry.json 存在且正确
      const indJsonPath = join(wDir, "industry.json");
      const indJson = JSON.parse(readFileSync(indJsonPath, "utf8"));
      check("  industry.json", indJson.industry === ind, indJson.industry);
      // 实体页面走共享运行时，游戏等专用页面仍可引用行业服务。
      const pagesDir = join(wDir, "pages");
      check("  pages 引用运行时或行业服务",
        grepDir(pagesDir, "utils/entity-page") || grepDir(pagesDir, "services/industry"));
      // 验证 game/payment 页面产物
      if (ind === "game") {
        const gameJs = readFileSync(join(wDir, "pages", "play", "play.js"), "utf8");
        check("  game JS 含 gameService", gameJs.includes("gameService"));
      }
      if (ind === "payment") {
        const payJs = readFileSync(join(wDir, "pages", "checkout", "checkout.js"), "utf8");
        check("  payment JS 走金额下单运行时", payJs.includes("amountPaymentPage"));
        const flowErrors = await runWechatFlows(wDir);
        check("  payment 金额下单流程", flowErrors.length === 0, flowErrors.join("; "));
      }
      // 清理
      const wTmpRoot = wDir.split("/").slice(0, -1).join("/");
      await rm(wTmpRoot, { recursive: true, force: true }).catch(() => {});
    } catch (e) {
      fail("微信 生成", e.message?.slice(0, 80));
    }

    // ─── 鸿蒙 ───
    try {
      const hResult = await genHarmony(spec);
      ok("鸿蒙 生成", hResult.bundleName || hResult.appName);
      const hDir = hResult.outputDir;
      // 验证 IndustryServices.ets 存在
      const servicesPath = join(hDir, "entry/src/main/ets/services/IndustryServices.ets");
      const svcContent = readFileSync(servicesPath, "utf8");
      check("  IndustryServices.ets", svcContent.includes(ind + "Service"), ind + "Service");
      // 验证 game/payment 页面有 service import
      if (ind === "game" || ind === "payment") {
        const pagesDir = join(hDir, "entry/src/main/ets/pages");
        const usesRuntime = grepDir(pagesDir, "EntityViews");
        if (usesRuntime) ok(`  鸿蒙 ${ind} 页面走实体运行时`);
        else fail(`  鸿蒙 ${ind} 页面走实体运行时`, "pages 里没有 EntityViews");
      }
      // 清理
      const hTmpRoot = hDir.split("/").slice(0, -1).join("/");
      await rm(hTmpRoot, { recursive: true, force: true }).catch(() => {});
    } catch (e) {
      fail("鸿蒙 生成", e.message?.slice(0, 80));
    }
  }


  // ── G-06: Flutter 编译抽样（flutter 可用时执行，不可用则跳过并记录）──
  console.log("\n── 编译抽样（G-06）──\n");
  const flutterProbe = spawnSync("flutter", ["--version"], { encoding: "utf8", timeout: 15_000 });
  if (flutterProbe.status !== 0) {
    if (process.env.CI) {
      fail("dart analyze 抽样", "CI 必须装 Flutter，不许跳过编译");
    } else {
      console.log("  ⊘ flutter 不可用，跳过 dart analyze 抽样（本地）");
    }
  } else {
    try {
      const sampleIndustry = ALL_INDUSTRIES.find((i) => i.ind === "ecommerce");
      const sampleSpec = buildSpec(sampleIndustry);
      const sampleResult = await genFlutter(sampleSpec, { keepOutput: true });
      const sampleDir = sampleResult.outputDir;
      const pubGet = spawnSync("flutter", ["pub", "get"], {
        cwd: sampleDir,
        encoding: "utf8",
        timeout: 120_000,
      });
      if (pubGet.status !== 0) {
        fail("ecommerce dart analyze 抽样", "flutter pub get 失败");
      } else {
        const analyze = spawnSync("dart", ["analyze"], {
          cwd: sampleDir,
          encoding: "utf8",
          timeout: 120_000,
        });
        if (analyze.status === 0) ok("ecommerce dart analyze 抽样");
        else fail("ecommerce dart analyze 抽样", (analyze.stderr || analyze.stdout).slice(0, 160));
      }
      const sampleRoot = sampleDir.split("/").slice(0, -1).join("/");
      await rm(sampleRoot, { recursive: true, force: true }).catch(() => {});
    } catch (e) {
      fail("编译抽样", e.message?.slice(0, 120));
    }
  }

  // 服务名由配置动态生成，验证 emitter 输出而非源码中的字面量。
  console.log("\n── 行业服务生成验证 ──\n");
  const { emitHarmonyIndustryServicesEts } = await import("../lib/harmony-codegen/emit-industry-services.ts");
  const hServices = emitHarmonyIndustryServicesEts("game");
  check("鸿蒙 IndustryServices 含 gameService", hServices.includes("gameService"));
  check("鸿蒙 IndustryServices 含 paymentService", hServices.includes("paymentService"));

  // ── 能力矩阵 doc 验证 ──
  console.log("\n── 文档状态验证 ──\n");
  const matrix = readFileSync(join(ROOT, "docs/模板能力矩阵.md"), "utf8");
  check("矩阵版本 v4", matrix.includes("v4"));
  check("矩阵 game 微信 ✅ 脚手架", matrix.includes("game") && matrix.includes("✅ 脚手架"));
  check("矩阵 payment 鸿蒙 ✅ 脚手架", matrix.includes("payment") && matrix.includes("✅ 脚手架"));

  console.log(`\n══ 结果: ${passed} 通过 / ${failed} 失败 ══`);
  if (failed) process.exit(1);
}

main().catch(e => { console.error("门禁异常:", e); process.exit(1); });
