import { describe, expect, it } from "vitest";

import { buildMinimalSpecFromProject } from "@/lib/app-spec/from-project";
import { fingerprintAppSpec } from "@/lib/app-spec/spec-fingerprint";
import {
  migrateAppSpecV01ToV02,
  normalizeAppSpecToCurrent,
} from "@/lib/app-spec/migrate";
import type { AppSpec } from "@/lib/app-spec/types";
import { validateAppSpec } from "@/lib/app-spec/validate";

const legacySpec: AppSpec = {
  specVersion: "0.1.0",
  appName: "legacy_app",
  displayName: "旧版应用",
  targets: {
    flutter: {
      enabled: true,
      platforms: ["ios", "android"],
      formFactors: ["phone"],
    },
    harmony: { enabled: true, formFactors: ["phone"] },
    backend: { provider: "supabase" },
    wechatMiniProgram: { enabled: true },
  },
  entities: [],
  screens: [
    { id: "home", title: "首页", type: "list" },
    { id: "profile", title: "我的", type: "placeholder" },
  ],
  navigation: { tabs: ["home", "profile"] },
  limitations: ["旧版限制"],
};

describe("App Spec v0.2", () => {
  it("新建项目默认生成可校验的 v0.2 Spec", () => {
    const spec = buildMinimalSpecFromProject({
      id: "11111111-1111-4111-8111-111111111111",
      title: "宠物预约",
      idea: "让宠物主人在线预约美容服务",
    });

    expect(spec.specVersion).toBe("0.2.0");
    expect(spec.requirements?.coreFlows.length).toBeGreaterThan(0);
    expect(spec.delivery?.qualityGates).toContain("build");
    expect(validateAppSpec(spec)).toEqual({ ok: true, spec });
  });

  it("v0.1 迁移到 v0.2 时不修改历史对象", () => {
    const before = JSON.stringify(legacySpec);
    const migrated = migrateAppSpecV01ToV02(legacySpec);

    expect(JSON.stringify(legacySpec)).toBe(before);
    expect(migrated.specVersion).toBe("0.2.0");
    expect(migrated.metadata?.migratedFrom).toBe("0.1.0");
    expect(migrated.delivery?.requiredArtifacts).toContain("harmony_hap");
    expect(validateAppSpec(migrated).ok).toBe(true);
    expect(fingerprintAppSpec(legacySpec)).toBe(fingerprintAppSpec(migrated));
  });

  it("未知 Spec 版本必须 fail-closed", () => {
    expect(validateAppSpec({ ...legacySpec, specVersion: "0.3.0" })).toEqual({
      ok: false,
      errors: ["/specVersion 不支持的版本：0.3.0"],
    });
    expect(() =>
      normalizeAppSpecToCurrent({ ...legacySpec, specVersion: "1.0.0" }),
    ).toThrow("不支持的 App Spec 版本");
  });
});
