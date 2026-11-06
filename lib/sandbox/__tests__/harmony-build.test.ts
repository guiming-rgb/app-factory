import fs from "fs";
import os from "os";
import path from "path";

import { afterEach, describe, expect, it } from "vitest";

import { runHarmonyHapBuild } from "@/lib/sandbox/harmony-build";

const tempDirs: string[] = [];

function createTempProject(): string {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), "harmony-build-test-"));
  tempDirs.push(appDir);
  return appDir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Harmony HAP 真实构建门禁", () => {
  it("构建机缺少 hvigorw 时应明确标记 skipped", () => {
    const appDir = createTempProject();
    const previousPath = process.env.PATH;
    process.env.PATH = "";
    try {
      expect(runHarmonyHapBuild({ appDir })).toMatchObject({
        status: "skipped",
        reason: expect.stringContaining("未安装 hvigorw"),
      });
    } finally {
      process.env.PATH = previousPath;
    }
  });

  it("hvigorw 成功且产生 HAP 时才标记 passed", () => {
    if (process.platform === "win32") return;

    const appDir = createTempProject();
    const wrapper = path.join(appDir, "hvigorw");
    fs.writeFileSync(
      wrapper,
      `#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const out = path.join(process.cwd(), "entry/build/default/outputs/default");
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "entry-default.hap"), "hap");
`,
      "utf8",
    );
    fs.chmodSync(wrapper, 0o755);

    const result = runHarmonyHapBuild({ appDir });
    expect(result.status).toBe("passed");
    expect(result.artifactPath).toMatch(/entry-default\.hap$/);
  });
});
