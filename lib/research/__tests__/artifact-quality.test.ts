import { describe, expect, it } from "vitest";
import { assessGeneratedArtifactQuality } from "../artifact-quality";

describe("assessGeneratedArtifactQuality", () => {
  it("完整 Flutter 产物应通过启动/空状态/隐私/版本", () => {
    const report = assessGeneratedArtifactQuality({
      target: "flutter",
      names: [
        "app/lib/main.dart",
        "app/lib/router/app_router.dart",
        "app/lib/features/privacy/presentation/privacy_page.dart",
        "app/lib/core/widgets/empty_state.dart",
        "app/pubspec.yaml",
        "app/android/app/build.gradle.kts",
      ],
      contents: {
        "app/pubspec.yaml": "name: demo\nversion: 0.1.0+1\nenvironment:\n  sdk: ^3.7.0\n",
        "app/android/app/build.gradle.kts": "minSdk = flutter.minSdkVersion\n",
        "app/lib/core/widgets/empty_state.dart": "class AppEmptyState {}",
        "app/lib/features/privacy/presentation/privacy_page.dart": "隐私政策",
      },
    });
    expect(report.ok).toBe(true);
    expect(report.launchPath.ok).toBe(true);
    expect(report.emptyState.ok).toBe(true);
    expect(report.privacyPage.ok).toBe(true);
    expect(report.versionAndMinOs.ok).toBe(true);
    expect(report.errors).toEqual([]);
  });

  it("缺少启动路径应失败（减少生成完不能跑）", () => {
    const report = assessGeneratedArtifactQuality({
      target: "flutter",
      names: ["app/pubspec.yaml"],
      contents: { "app/pubspec.yaml": "version: 0.1.0+1\n" },
    });
    expect(report.ok).toBe(false);
    expect(report.launchPath.ok).toBe(false);
    expect(report.errors.join("")).toContain("启动路径");
  });

  it("小程序应检查 app.json、空状态、隐私与版本配置", () => {
    const report = assessGeneratedArtifactQuality({
      target: "wechat",
      names: [
        "app.json",
        "pages/index/index.js",
        "pages/privacy/index.js",
        "project.config.json",
      ],
      contents: {
        "app.json": '{"pages":["pages/index/index"]}',
        "pages/index/index.js": "暂无数据",
        "pages/privacy/index.js": "隐私政策",
        "project.config.json": '{"libVersion":"3.5.0"}',
      },
    });
    expect(report.ok).toBe(true);
    expect(report.privacyPage.ok).toBe(true);
    expect(report.versionAndMinOs.ok).toBe(true);
  });

  it("鸿蒙应检查 EntryAbility、隐私与 compatibleSdkVersion", () => {
    const report = assessGeneratedArtifactQuality({
      target: "harmony",
      names: [
        "entry/src/main/ets/entryability/EntryAbility.ets",
        "entry/src/main/ets/pages/Index.ets",
        "entry/src/main/ets/pages/Privacy.ets",
        "build-profile.json5",
      ],
      contents: {
        "entry/src/main/ets/pages/Index.ets": "空状态",
        "entry/src/main/ets/pages/Privacy.ets": "隐私政策",
        "build-profile.json5": 'compatibleSdkVersion: "5.0.5(17)"',
      },
    });
    expect(report.launchPath.ok).toBe(true);
    expect(report.privacyPage.ok).toBe(true);
    expect(report.versionAndMinOs.ok).toBe(true);
  });
});
