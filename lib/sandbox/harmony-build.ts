import { spawnSync } from "child_process";
import fs from "fs";
import path from "path";

export type HarmonyBuildResult = {
  status: "passed" | "failed" | "skipped";
  reason?: string;
  output?: string;
  artifactPath?: string;
};

function findHapArtifact(appDir: string): string | undefined {
  const buildDir = path.join(appDir, "entry", "build");
  if (!fs.existsSync(buildDir)) return undefined;

  const pending = [buildDir];
  while (pending.length > 0) {
    const current = pending.pop()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(fullPath);
      else if (entry.isFile() && entry.name.endsWith(".hap")) return fullPath;
    }
  }
  return undefined;
}

function resolveHvigorCommand(appDir: string): string {
  const localWrapper = process.platform === "win32" ? "hvigorw.bat" : "hvigorw";
  const localPath = path.join(appDir, localWrapper);
  return fs.existsSync(localPath) ? localPath : localWrapper;
}

export function runHarmonyHapBuild(options: {
  appDir: string;
  timeoutMs?: number;
}): HarmonyBuildResult {
  if (process.env.CODEGEN_HARMONY_BUILD_DISABLED === "1") {
    return {
      status: "skipped",
      reason: "CODEGEN_HARMONY_BUILD_DISABLED=1",
    };
  }

  const command = resolveHvigorCommand(options.appDir);
  const result = spawnSync(
    command,
    [
      "assembleHap",
      "--mode",
      "module",
      "-p",
      "product=default",
      "-p",
      "debuggable=false",
      "--no-daemon",
    ],
    {
      cwd: options.appDir,
      encoding: "utf8",
      timeout: options.timeoutMs ?? 10 * 60 * 1000,
      shell: process.platform === "win32",
    },
  );

  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
  if (result.error) {
    const missingTool = "code" in result.error && result.error.code === "ENOENT";
    return {
      status: missingTool ? "skipped" : "failed",
      reason: missingTool
        ? "未安装 hvigorw；需在 DevEco/HarmonyOS SDK 构建机执行"
        : result.error.message,
      output: output.slice(-4000),
    };
  }
  if (result.status !== 0) {
    return {
      status: "failed",
      reason: `hvigorw 退出码 ${result.status ?? "unknown"}`,
      output: output.slice(-4000),
    };
  }

  const artifactPath = findHapArtifact(options.appDir);
  if (!artifactPath) {
    return {
      status: "failed",
      reason: "hvigorw 返回成功但未找到 .hap 产物",
      output: output.slice(-4000),
    };
  }

  return {
    status: "passed",
    artifactPath,
    output: output.slice(-4000),
  };
}
