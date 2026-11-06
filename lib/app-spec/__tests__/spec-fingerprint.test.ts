import { describe, expect, it } from "vitest";

import { fingerprintAppSpec } from "@/lib/app-spec/spec-fingerprint";

describe("fingerprintAppSpec", () => {
  it("对象键顺序不同仍生成相同指纹", () => {
    const left = {
      appName: "demo",
      screens: [{ id: "home", title: "首页" }],
      navigation: { initial: "home", tabs: ["home"] },
    };
    const right = {
      navigation: { tabs: ["home"], initial: "home" },
      screens: [{ title: "首页", id: "home" }],
      appName: "demo",
    };

    expect(fingerprintAppSpec(left)).toBe(fingerprintAppSpec(right));
  });

  it("数组语义变化会改变指纹", () => {
    expect(fingerprintAppSpec({ screens: ["a", "b"] })).not.toBe(
      fingerprintAppSpec({ screens: ["b", "a"] }),
    );
  });
});
