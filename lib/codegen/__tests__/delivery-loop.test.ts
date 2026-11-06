import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/llm", () => ({
  callLLM: vi.fn(async () => ({ content: "```dart\nvoid main() {}\n```" })),
}));

import { tryAiFixAnalyzeErrors } from "@/lib/codegen/ai-fix-analyze";
import {
  repairHarmonyProject,
  repairWechatProject,
} from "@/lib/codegen/repair-platform-project";

const tempDirs: string[] = [];

async function tempDir(name: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `${name}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("跨平台修复与反馈闭环", () => {
  it("微信修复器可原子修复 BOM 与尾逗号 JSON", async () => {
    const root = await tempDir("wechat-repair");
    const file = path.join(root, "app.json");
    await fs.writeFile(file, "\uFEFF{\"pages\":[\"pages/index/index\",],}", "utf8");

    expect(await repairWechatProject(root)).toBe(1);
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({
      pages: ["pages/index/index"],
    });
  });

  it("鸿蒙修复器只补回缺失模板文件", async () => {
    const root = await tempDir("harmony-repair");
    const repaired = await repairHarmonyProject(root);

    expect(repaired).toBeGreaterThan(5);
    await expect(
      fs.access(path.join(root, "entry/src/main/module.json5")),
    ).resolves.toBeUndefined();
  });

  it("AI 修复器拒绝写入生成工程之外的绝对路径", async () => {
    const root = await tempDir("ai-repair");
    const outside = path.join(os.tmpdir(), "outside.dart");
    await fs.writeFile(outside, "const secret = true;", "utf8");

    const result = await tryAiFixAnalyzeErrors(
      `error - ${outside}:1:1 - invalid`,
      root,
    );

    expect(result.repaired).toBe(0);
    expect(result.log.join("\n")).toContain("超出生成工程");
    expect(await fs.readFile(outside, "utf8")).toBe("const secret = true;");
    await fs.rm(outside, { force: true });
  });
});
