import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const llm = vi.hoisted(() => ({ prompts: [] as string[], reply: (_prompt: string): string => "" }));

vi.mock("@/lib/llm", () => ({
  callLLM: async ({ userPrompt }: { userPrompt: string }) => {
    llm.prompts.push(userPrompt);
    return { content: llm.reply(userPrompt) };
  }
}));

import { isPlausibleRewrite } from "@/lib/codegen/ai-fix-guard";
import { tryAiFixAnalyzeErrors } from "@/lib/codegen/ai-fix-analyze";
import { applyPatches, readFilesForFix } from "@/lib/codegen/auto-fix-flutter";

/** 一份有头有尾的 Dart 文件，长度大约 size 字 */
function dartFile(size: number): string {
  const lines = ["// 文件开头"];
  for (let i = 0; lines.join("\n").length < size; i++) lines.push(`int value${i} = ${i};`);
  lines.push("// 文件结尾");
  return lines.join("\n");
}

let dir = "";

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "ai-fix-"));
  await fs.mkdir(path.join(dir, "lib"), { recursive: true });
  llm.prompts.length = 0;
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("AI fix guard", () => {
  it("rejects rewrites that lost a large part of the file", () => {
    const original = dartFile(10_000);
    expect(isPlausibleRewrite(original, original.replace("value1 = 1", "value1 = 2"))).toBe(true);
    expect(isPlausibleRewrite("a".repeat(900), "a".repeat(300))).toBe(true);
    expect(isPlausibleRewrite(original, original.slice(0, 4000))).toBe(false);
    expect(isPlausibleRewrite(original, "  ")).toBe(false);
  });

  it("sends the whole file and accepts a full fixed copy", async () => {
    const source = dartFile(6000);
    await fs.writeFile(path.join(dir, "lib/mid.dart"), source);
    llm.reply = () => "```dart\n" + source.replace("int value3 = 3;", "int value3 = 30;") + "\n```";
    const result = await tryAiFixAnalyzeErrors("error - lib/mid.dart:4:1 - bad value", dir);
    expect(llm.prompts[0]).toContain("// 文件结尾");
    expect(result.repaired).toBe(1);
    expect(await fs.readFile(path.join(dir, "lib/mid.dart"), "utf8")).toContain("int value3 = 30;");
  });

  it("does not hand over a file too long to show in full", async () => {
    const source = dartFile(30_000);
    await fs.writeFile(path.join(dir, "lib/big.dart"), source);
    const result = await tryAiFixAnalyzeErrors("error - lib/big.dart:4:1 - bad value", dir);
    expect(llm.prompts).toHaveLength(0);
    expect(result.repaired).toBe(0);
    expect(result.log.join("\n")).toContain("不交给 AI 改");
    expect(await fs.readFile(path.join(dir, "lib/big.dart"), "utf8")).toBe(source);
  });

  it("keeps the original when the AI returns only part of the file", async () => {
    const source = dartFile(10_000);
    await fs.writeFile(path.join(dir, "lib/part.dart"), source);
    llm.reply = () => "```dart\n" + source.slice(0, 2000) + "\n```";
    const result = await tryAiFixAnalyzeErrors("error - lib/part.dart:4:1 - bad value", dir);
    expect(result.repaired).toBe(0);
    expect(await fs.readFile(path.join(dir, "lib/part.dart"), "utf8")).toBe(source);
  });

  it("auto-fix only overwrites files it showed in full, and may add new ones", async () => {
    const shown = dartFile(3000);
    const hidden = dartFile(30_000);
    await fs.writeFile(path.join(dir, "lib/shown.dart"), shown);
    await fs.writeFile(path.join(dir, "lib/hidden.dart"), hidden);
    const log: string[] = [];
    const { context, originals } = await readFilesForFix(dir, ["lib/shown.dart", "lib/hidden.dart"], log);
    expect(context).toContain("// 文件结尾");
    expect([...originals.keys()]).toEqual(["lib/shown.dart"]);
    const applied = await applyPatches(dir, [
      { relativePath: "lib/shown.dart", content: shown.replace("int value2 = 2;", "int value2 = 20;") },
      { relativePath: "lib/hidden.dart", content: "int x = 1;" },
      { relativePath: "lib/new_helper.dart", content: "int helper() => 1;" }
    ], originals, log);
    expect(applied).toBe(2);
    expect(await fs.readFile(path.join(dir, "lib/hidden.dart"), "utf8")).toBe(hidden);
    expect(await fs.readFile(path.join(dir, "lib/new_helper.dart"), "utf8")).toBe("int helper() => 1;");
    expect(log.join("\n")).toContain("不覆盖");
  });
});
