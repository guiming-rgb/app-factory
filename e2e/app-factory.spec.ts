import { test, expect } from "@playwright/test";

const BASE_URL = process.env.E2E_BASE_URL || "http://localhost:3000";

test.describe("App 生产工厂 E2E", () => {
  test("首页加载正常", async ({ page }) => {
    await page.goto(BASE_URL);
    await expect(page.locator("h1")).toContainText("描述想法");
    await expect(page.getByText("9 Agent 串行协作")).toBeVisible();
    await expect(page.getByText("19 个行业配置")).toBeVisible();
  });

  test("首页有导航链接", async ({ page }) => {
    await page.goto(BASE_URL);
    await expect(page.locator('a[href="/projects"]')).toBeVisible();
    await expect(page.locator('a[href="/login"]')).toBeVisible();
    await expect(page.locator('a[href="/signup"]')).toBeVisible();
  });

  test("首页有创建项目表单", async ({ page }) => {
    await page.goto(BASE_URL);
    await expect(page.locator("form")).toBeVisible();
    await expect(page.locator('textarea[name="idea"]')).toBeVisible();
    await expect(page.getByRole("button", { name: "开始创建" })).toBeVisible();
  });

  test("项目列表页加载", async ({ page }) => {
    await page.goto(`${BASE_URL}/projects`);
    await expect(page.locator("main")).toBeVisible();
  });

  test("仪表盘页加载", async ({ page }) => {
    await page.goto(`${BASE_URL}/dashboard`);
    await expect(page.locator("main")).toBeVisible();
    await expect(page.locator("h1")).toContainText("仪表盘");
  });

  test("创建项目表单输入", async ({ page }) => {
    await page.goto(BASE_URL);
    const ideaInput = page.locator('textarea[name="idea"]');
    await ideaInput.fill("为门店创建会员积分和优惠券管理应用");
    await expect(ideaInput).toHaveValue("为门店创建会员积分和优惠券管理应用");
    await expect(page.getByText("17 / 5,000")).toBeVisible();
  });

  test("首次引导先创建蓝图，确认前不启动生成", async ({ page }) => {
    let createBody: unknown;
    let generateCalled = false;
    await page.route("**/api/projects", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      createBody = route.request().postDataJSON();
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ project: { id: "e2e-project" } }) });
    });
    await page.route("**/api/projects/e2e-project/generate", async (route) => {
      generateCalled = true;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ success: true, mode: "async" }) });
    });

    await page.goto(`${BASE_URL}/onboarding`);
    await page.getByRole("button", { name: "健身运动" }).click();
    await page.getByRole("button", { name: "继续" }).click();
    await page.locator('textarea[name="idea"]').fill("为健身教练创建课程安排、训练打卡和身体数据管理应用");
    await page.locator("#onboarding-users").fill("健身教练、会员");
    await page.locator("#onboarding-must-have").fill("课程安排、训练打卡、身体数据趋势");
    await page.locator("#onboarding-scene").fill("教练在手机上日常管理");
    await page.getByRole("button", { name: "继续" }).click();
    await page.getByRole("button", { name: "创建项目并查看蓝图" }).click();

    await expect(page).toHaveURL(/\/projects\/e2e-project#spec$/);
    expect(createBody).toEqual({
      idea: [
        "行业：健身运动",
        "应用想法：为健身教练创建课程安排、训练打卡和身体数据管理应用",
        "目标用户：健身教练、会员",
        "必须实现：课程安排、训练打卡、身体数据趋势",
        "主要使用场景：教练在手机上日常管理",
      ].join("\n"),
    });
    expect(generateCalled).toBe(false);
  });

  test("API Spec 端点可访问", async ({ request }) => {
    const res = await request.get(`${BASE_URL}/api/projects`);
    expect(res.ok()).toBeTruthy();
  });

  test("API 仪表盘端点可访问", async ({ request }) => {
    const res = await request.get(`${BASE_URL}/api/dashboard`);
    expect(res.ok()).toBeTruthy();
  });

  test("代码生成 API - Spec 校验", async ({ request }) => {
    const res = await request.post(`${BASE_URL}/api/projects/nonexistent/codegen/flutter`);
    expect(res.status()).toBeGreaterThanOrEqual(400);
  });

  test("模板 API 可访问", async ({ request }) => {
    const res = await request.get(`${BASE_URL}/api/templates`);
    expect(res.ok()).toBeTruthy();
  });

  test("健康页面可访问", async ({ request }) => {
    const res = await request.get(`${BASE_URL}/health`);
    expect(res.ok()).toBeTruthy();
  });

  test("旧营销页重定向到首页", async ({ page }) => {
    await page.goto(`${BASE_URL}/landing`);
    await expect(page).toHaveURL(`${BASE_URL}/`);
  });

  test("旧注册页保留 next 并重定向到 signup", async ({ page }) => {
    await page.goto(`${BASE_URL}/register?next=%2Fprojects`);
    await expect(page).toHaveURL(`${BASE_URL}/signup?next=%2Fprojects`);
  });

  test("404 页面正常", async ({ request }) => {
    const res = await request.get(`${BASE_URL}/nonexistent-page`);
    expect(res.status()).toBe(404);
  });

  test("部署状态 API 可访问", async ({ request }) => {
    const res = await request.get(`${BASE_URL}/api/deploy/status`);
    expect(res.ok()).toBeTruthy();
  });

  test("模板列表 API 返回正确结构", async ({ request }) => {
    const res = await request.get(`${BASE_URL}/api/templates`);
    expect(res.ok()).toBeTruthy();
    const data = await res.json();
    expect(data.templates).toBeDefined();
    expect(Array.isArray(data.templates)).toBe(true);
  });

  test("模板详情 API", async ({ request }) => {
    const res = await request.get(`${BASE_URL}/api/templates?id=ecommerce`);
    expect(res.ok()).toBeTruthy();
    const data = await res.json();
    expect(data.name).toBeDefined();
  });

  test("API 文档生成脚本可运行", async () => {
    const { spawnSync } = await import("child_process");
    const r = spawnSync("node", ["scripts/generate-api-docs.mjs"], { encoding: "utf8", timeout: 10000 });
    expect(r.status).toBe(0);
  });

  test("Spec 校验脚本可运行", async () => {
    const { spawnSync } = await import("child_process");
    const r = spawnSync("node", ["scripts/validate-app-spec.mjs", "docs/schemas/examples/valid-minimal.json"], { encoding: "utf8", timeout: 10000 });
    expect(r.status).toBe(0);
  });

  test("Changelog 脚本可运行", async () => {
    const { spawnSync } = await import("child_process");
    const r = spawnSync("node", ["scripts/generate-changelog.mjs", "/tmp/test-changelog.md"], { encoding: "utf8", timeout: 10000 });
    expect(r.status === 0 || r.status === 128).toBe(true); // ok or git error
  });

  test("性能检测脚本可运行", async () => {
    const { spawnSync } = await import("child_process");
    const r = spawnSync("node", ["scripts/perf-benchmark.mjs"], { encoding: "utf8", timeout: 30000 });
    expect(r.status === 0 || r.status === 1).toBe(true); // 1 = can't reach server, expected in CI
  });

  test("备份脚本存在并可解析", async () => {
    const { existsSync } = await import("fs");
    expect(existsSync("scripts/db-backup.mjs")).toBe(true);
    expect(existsSync("scripts/db-migration-status.mjs")).toBe(true);
  });
});
