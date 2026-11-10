import { beforeEach, describe, expect, it, vi } from "vitest";

const docker = vi.hoisted(() => ({ commands: [] as string[], runError: "" as string, imageError: "" as string }));

vi.mock("child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("child_process")>()),
  execSync: (command: string) => {
    docker.commands.push(command);
    if (command.startsWith("docker run") && docker.runError) {
      throw Object.assign(new Error(docker.runError), { stdout: "", stderr: docker.runError });
    }
    return "No issues found!";
  }
}));
vi.mock("@/lib/sandbox/flutter", () => ({
  DOCKER_IMAGE: "flutter:test",
  hasDocker: () => true,
  ensureDockerImage: () => {
    if (docker.imageError) throw new Error(docker.imageError);
  }
}));

import { isDockerInfraError, runDockerFlutterAnalyze } from "@/lib/sandbox/docker-analyze";

beforeEach(() => {
  docker.commands.length = 0;
  docker.runError = "";
  docker.imageError = "";
  vi.stubEnv("CODEGEN_DOCKER_ANALYZE_RETRIES", "1");
});

describe("Docker dart analyze", () => {
  it("does not treat a broken Docker as broken code (so AI fixing is not started)", () => {
    docker.runError = "docker: Error response from daemon: Mounts denied";
    expect(runDockerFlutterAnalyze({ outDir: "/tmp/app" })).toMatchObject({ status: "skipped", reason: expect.stringContaining("Docker 环境故障") });
    docker.runError = "";
    docker.imageError = "Unable to find image 'flutter:test' locally";
    expect(runDockerFlutterAnalyze({ outDir: "/tmp/app" }).status).toBe("skipped");
  });

  it("still fails on real analyzer errors", () => {
    docker.runError = "error - lib/main.dart:3:1 - Undefined name 'foo'. - undefined_identifier\n1 issue found.";
    expect(runDockerFlutterAnalyze({ outDir: "/tmp/app" }).status).toBe("failed");
    expect(isDockerInfraError("error - lib/a.dart:1:1 - x\nCommand timed out")).toBe(false);
  });

  it("names the container, forwards signals, removes it after a timeout, and hands files back", () => {
    docker.runError = "spawnSync /bin/sh ETIMEDOUT";
    runDockerFlutterAnalyze({ outDir: "/tmp/app" });
    const run = docker.commands.find((command) => command.startsWith("docker run"))!;
    expect(run).toContain("--init");
    const name = /--name (\S+)/.exec(run)![1];
    expect(docker.commands).toContain(`docker rm -f ${name}`);
    if (typeof process.getuid === "function") expect(run).toContain(`chown -R ${process.getuid()}:`);
  });
});
