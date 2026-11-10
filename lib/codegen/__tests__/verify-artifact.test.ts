import AdmZip from "adm-zip";
import { existsSync } from "fs";
import path from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  zip: Buffer.alloc(0) as Buffer,
  analyzeStatus: 0,
  calls: [] as Array<{ command: string; args: string[]; cwd?: string }>
}));

vi.mock("@/lib/codegen/artifacts", () => ({
  artifactExists: async () => true,
  readArtifactFile: async () => state.zip
}));

// 假的 Flutter：只有在含 pubspec.yaml 的目录里 pub get / analyze 才成功
vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return {
    ...actual,
    spawnSync: (command: string, args: string[], options?: { cwd?: string }) => {
      state.calls.push({ command, args, cwd: options?.cwd });
      if (args[0] === "--version") return { status: 0, stdout: "Flutter 3.x", stderr: "" };
      const inProject = options?.cwd !== undefined && existsSync(path.join(options.cwd, "pubspec.yaml"));
      if (!inProject) return { status: 1, stdout: "", stderr: "Could not find a file named pubspec.yaml" };
      if (command === "dart") return { status: state.analyzeStatus, stdout: "error - lib/main.dart:1:1 - boom", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    }
  };
});

import { flutterAppDir, verifyCodegenArtifact } from "@/lib/codegen/verify-artifact";

/** 和 zipDirectory 打的包一样：没有顶层目录，README.md 排在最前 */
function flutterZip(prefix = ""): Buffer {
  const zip = new AdmZip();
  for (const file of [
    "README.md", "analysis_options.yaml", "pubspec.yaml", "lib/main.dart",
    "lib/router/app_router.dart", "lib/auth/login_page.dart", "supabase/migrations/001_create_tables.sql"
  ]) {
    zip.addFile(`${prefix}${file}`, Buffer.from("x"));
  }
  return zip.toBuffer();
}

describe("artifact dart analyze", () => {
  beforeEach(() => {
    state.calls.length = 0;
    state.analyzeStatus = 0;
  });

  it("finds the folder that holds pubspec.yaml", () => {
    expect(flutterAppDir([])).toBeNull();
    expect(flutterAppDir(["README.md", "pubspec.yaml", "lib/main.dart"])).toBe("");
    expect(flutterAppDir(["my_app/README.md", "my_app/pubspec.yaml"])).toBe("my_app");
    expect(flutterAppDir(["app/example/pubspec.yaml", "app/pubspec.yaml"])).toBe("app");
  });

  it("really runs dart analyze on a zip without a top-level folder", async () => {
    state.zip = flutterZip();
    const result = await verifyCodegenArtifact("runs/x/app.zip", "flutter");
    expect(result.dartAnalyze).toBe("passed");
    expect(result.ok).toBe(true);
    const analyze = state.calls.find((call) => call.command === "dart")!;
    expect(analyze.args).toEqual(["analyze", "--no-fatal-warnings"]);
  });

  it("also works when the zip has a top-level folder", async () => {
    state.zip = flutterZip("my_app/");
    expect((await verifyCodegenArtifact("runs/x/app.zip", "flutter")).dartAnalyze).toBe("passed");
  });

  it("fails the artifact when analyze reports errors, with the output kept", async () => {
    state.zip = flutterZip();
    state.analyzeStatus = 3;
    const result = await verifyCodegenArtifact("runs/x/app.zip", "flutter");
    expect(result.dartAnalyze).toBe("failed");
    expect(result.ok).toBe(false);
    expect(result.dartAnalyzeOutput).toContain("boom");
  });
});
