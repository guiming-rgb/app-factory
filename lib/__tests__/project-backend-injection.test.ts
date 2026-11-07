import fs from "fs/promises";
import path from "path";
import { describe, expect, it } from "vitest";

import { resolveBackendTarget } from "@/lib/app-spec/backend-target";
import type { AppSpec } from "@/lib/app-spec/types";
import { generateFlutterProject } from "@/lib/flutter-codegen/generate";
import { generateHarmonyProject } from "@/lib/harmony-codegen/generate";
import { generateWechatProject } from "@/lib/wechat-codegen/generate";

const spec = {
  specVersion: "0.2.0",
  appName: "backend_injection",
  displayName: "后端注入",
  targets: {
    flutter: {
      enabled: true,
      platforms: ["android", "web"],
      formFactors: ["phone"],
    },
    backend: {
      provider: "supabase",
      projectRef: "project-ref",
      url: "https://project-ref.supabase.co",
      anonKey: "public-anon-key",
    },
    harmony: { enabled: true, formFactors: ["phone"] },
    wechatMiniProgram: { enabled: true },
  },
  entities: [],
  screens: [{ id: "home", title: "首页", type: "list" }],
  navigation: { tabs: ["home"] },
  limitations: [],
  requirements: {
    summary: "验证项目级后端注入",
    targetUsers: ["测试用户"],
    coreFlows: [
      {
        id: "open_home",
        title: "打开首页",
        steps: ["打开首页"],
        priority: "must",
      },
    ],
  },
  delivery: {
    requiredArtifacts: ["source", "preview"],
    acceptanceCriteria: ["三端连接同一项目后端"],
    qualityGates: ["schema", "security"],
  },
} satisfies AppSpec;

describe("项目级托管后端注入", () => {
  it("BackendTarget 返回项目连接而不是工厂环境", () => {
    expect(resolveBackendTarget(spec).connection).toEqual({
      projectRef: "project-ref",
      url: "https://project-ref.supabase.co",
      anonKey: "public-anon-key",
    });
  });

  it("Flutter、微信和鸿蒙生成物使用同一个项目连接", async () => {
    const [flutter, wechat, harmony] = await Promise.all([
      generateFlutterProject(spec),
      generateWechatProject(spec),
      generateHarmonyProject(spec),
    ]);

    const [flutterEnv, wechatApp, harmonyConfig] = await Promise.all([
      fs.readFile(
        path.join(flutter.outputDir, "lib/core/config/env.dart"),
        "utf8",
      ),
      fs.readFile(path.join(wechat.outputDir, "app.js"), "utf8"),
      fs.readFile(
        path.join(
          harmony.outputDir,
          "entry/src/main/ets/utils/SupabaseConfig.ets",
        ),
        "utf8",
      ),
    ]);

    for (const output of [flutterEnv, wechatApp, harmonyConfig]) {
      expect(output).toContain("https://project-ref.supabase.co");
      expect(output).toContain("public-anon-key");
    }
  }, 30_000);
});
