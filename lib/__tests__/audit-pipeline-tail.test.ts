import crypto from "crypto";
import fs from "fs/promises";
import { readFileSync } from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectFilesForVercel, deployFlutterWebToVercel } from "@/lib/codegen/upload-web-preview";
import { findDispatchedRun } from "@/lib/github/desktop-gha";

const source = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Flutter Web preview upload", () => {
  it("uploads every folder and keeps binary files intact", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "web-build-"));
    const wasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0xff, 0xfe, 0x80]);
    await fs.mkdir(path.join(dir, "canvaskit"), { recursive: true });
    await fs.writeFile(path.join(dir, "canvaskit/canvaskit.wasm"), wasm);
    await fs.writeFile(path.join(dir, "index.html"), "<html>首页</html>");
    const files = await collectFilesForVercel(dir);
    const uploaded = files.find((file) => file.file === "canvaskit/canvaskit.wasm")!;
    expect(Buffer.from(uploaded.data, "base64")).toEqual(wasm);
    expect(Buffer.from(files.find((file) => file.file === "index.html")!.data, "base64").toString("utf8")).toBe("<html>首页</html>");
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("only deploys previews to the dedicated project, never production", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "web-build-"));
    await fs.writeFile(path.join(dir, "index.html"), "x");
    const fetch = vi.fn(async () => new Response(JSON.stringify({ url: "demo.vercel.app" }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("VERCEL_TOKEN", "t");
    vi.stubEnv("VERCEL_PROJECT_ID", "factory-site");
    vi.stubEnv("FLUTTER_WEB_VERCEL_PROJECT_ID", "");
    expect(await deployFlutterWebToVercel(dir, "demo")).toMatchObject({ error: expect.stringContaining("FLUTTER_WEB_VERCEL_PROJECT_ID") });
    expect(fetch).not.toHaveBeenCalled();
    vi.stubEnv("FLUTTER_WEB_VERCEL_PROJECT_ID", "previews");
    await deployFlutterWebToVercel(dir, "app_l__Demo");
    const body = JSON.parse(String((fetch.mock.calls[0] as unknown as [string, { body: string }])[1].body));
    expect(body).toMatchObject({
      project: "previews",
      name: "app-factory-app-l-demo",
      projectSettings: { framework: null },
    });
    expect(body.target).toBeUndefined();

    // 对抗校验：Vercel 嵌套 { error: { message } } 必须完整透出
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ error: { code: "bad_request", message: "Invalid target" } }), {
          status: 400,
        })
      )
    );
    expect(await deployFlutterWebToVercel(dir, "demo")).toEqual({ error: "Invalid target" });
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("uploads large Flutter Web builds via /v2/files SHA-1 deduplication and references sha/size in /v13/deployments", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "web-build-large-"));
    try {
      const wasmPayload = Buffer.alloc(4 * 1024 * 1024 + 512, 0x41);
      const dupHtml = Buffer.from("<html>large-preview</html>");
      await fs.mkdir(path.join(dir, "canvaskit"), { recursive: true });
      await fs.writeFile(path.join(dir, "canvaskit/canvaskit.wasm"), wasmPayload);
      await fs.writeFile(path.join(dir, "index.html"), dupHtml);
      await fs.writeFile(path.join(dir, "backup.html"), dupHtml);

      const expectedWasmSha = crypto.createHash("sha1").update(wasmPayload).digest("hex");
      const expectedHtmlSha = crypto.createHash("sha1").update(dupHtml).digest("hex");

      const calls: Array<{ url: string; headers?: Record<string, string>; body: unknown }> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init: RequestInit) => {
          calls.push({
            url,
            headers: init.headers as Record<string, string>,
            body: typeof init.body === "string" ? JSON.parse(init.body) : init.body,
          });
          if (url.includes("/v2/files")) {
            return new Response(JSON.stringify({ urls: [] }), { status: 200 });
          }
          return new Response(JSON.stringify({ url: "large-preview.vercel.app" }), { status: 200 });
        })
      );
      vi.stubEnv("VERCEL_TOKEN", "tok");
      vi.stubEnv("FLUTTER_WEB_VERCEL_PROJECT_ID", "previews");

      const res = await deployFlutterWebToVercel(dir, "记账_App");
      expect(res).toEqual({ url: "https://large-preview.vercel.app" });

      const v2Calls = calls.filter((c) => c.url === "https://api.vercel.com/v2/files");
      const v13Calls = calls.filter((c) => c.url === "https://api.vercel.com/v13/deployments");
      expect(v2Calls).toHaveLength(2);
      expect(v2Calls.map((c) => c.headers?.["x-vercel-digest"]).sort()).toEqual(
        [expectedHtmlSha, expectedWasmSha].sort()
      );
      expect(v13Calls).toHaveLength(1);
      const deployBody = v13Calls[0]!.body as {
        name: string;
        project: string;
        projectSettings: { framework: null };
        files: Array<{ file: string; sha: string; size: number; data?: unknown }>;
      };
      expect(deployBody.project).toBe("previews");
      expect(deployBody.projectSettings).toEqual({ framework: null });
      expect(deployBody.files).toHaveLength(3);
      expect(deployBody.files.every((f) => typeof f.sha === "string" && f.data === undefined)).toBe(true);

      // /v2/files 失败时立刻中止，不得继续创建空部署
      const failCalls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          failCalls.push(url);
          return new Response(JSON.stringify({ error: { message: "Digest mismatch" } }), { status: 400 });
        })
      );
      expect(await deployFlutterWebToVercel(dir, "demo")).toEqual({ error: "Digest mismatch" });
      expect(failCalls.every((u) => u.includes("/v2/files"))).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("desktop GitHub Actions", () => {
  const runs = [
    { id: 1, display_title: "桌面构建 run-other", created_at: new Date(Date.now()).toISOString() },
    { id: 2, display_title: "桌面构建 run-mine", created_at: new Date(Date.now() - 1000).toISOString() }
  ];

  it("finds this dispatch's run by id, not just the newest one", () => {
    expect(findDispatchedRun(runs, "run-mine", Date.now() - 3000)?.id).toBe(2);
    expect(findDispatchedRun(runs, "run-missing", Date.now() - 3000)).toBeUndefined();
    const untitled = [{ id: 3, display_title: "Flutter 桌面双平台构建", created_at: new Date().toISOString() }];
    expect(findDispatchedRun(untitled, "run-mine", Date.now() - 3000)?.id).toBe(3);
  });

  it("checks the spec size before dispatching, and stops waiting after an hour", () => {
    const gha = source("lib/github/desktop-gha.ts");
    const sizeCheck = gha.indexOf("spec_b64.length > MAX_DISPATCH_SPEC_CHARS");
    expect(sizeCheck).toBeGreaterThan(0);
    expect(sizeCheck).toBeLessThan(gha.indexOf("createWorkflowDispatch"));
    expect(source("lib/codegen/sync-desktop-gha.ts")).toContain("DESKTOP_GHA_TIMEOUT_MS");
    expect(source(".github/workflows/flutter-desktop-dual-build.yml")).toContain("run-name:");
  });
});

describe("after a run completes", () => {
  it("notifies and starts the desktop build only after the run is marked completed", () => {
    const executor = source("lib/codegen/base-executor.ts");
    expect(executor.indexOf("await this.afterComplete(state)")).toBeGreaterThan(executor.indexOf("await this.completeRun(runId, state, extraMeta)"));
    const flutter = source("lib/codegen/execute-flutter.ts");
    expect(flutter).not.toContain("void this.notifyComplete");
    expect(flutter).not.toContain("void this.scheduleGha");
  });

  it("never force-pushes over someone else's commit, and merges push results into the metadata", () => {
    expect(source("lib/github/push-artifact.ts")).not.toContain("force: true");
    expect(source("lib/github/push-codegen-run.ts")).toContain("mergeCodegenRunMetadata(run.id, pushMetadata)");
  });
});
