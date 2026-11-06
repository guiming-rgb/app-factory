import fs from "fs/promises";
import path from "path";
import { describe, expect, it } from "vitest";

import {
  calculateMrrCents,
  getPlanById,
} from "@/lib/billing/pricing";

describe("商业运营统一契约", () => {
  it("MRR 使用唯一套餐目录并以分为单位", () => {
    expect(getPlanById("pro")?.priceMonthly).toBe(9900);
    expect(
      calculateMrrCents(["free", "pro", "pro", "enterprise", "unknown"]),
    ).toBe(69700);
  });

  it("管理指标只读取 canonical workspace_subscriptions", async () => {
    const dashboardRoute = await fs.readFile(
      path.join(
        process.cwd(),
        "app/api/admin/dashboard/route.ts",
      ),
      "utf8",
    );
    const adminRoute = await fs.readFile(
      path.join(process.cwd(), "app/api/admin/route.ts"),
      "utf8",
    );

    expect(dashboardRoute).toContain(".from('workspace_subscriptions')");
    expect(adminRoute).toContain('.from("workspace_subscriptions")');
    expect(dashboardRoute).not.toContain(".from('subscriptions')");
    expect(adminRoute).not.toContain('.from("subscriptions")');
  });

  it("全局用量接口必须经过管理员鉴权", async () => {
    const route = await fs.readFile(
      path.join(process.cwd(), "app/api/dashboard/route.ts"),
      "utf8",
    );
    expect(route).toContain("requireAdmin()");
    expect(route).not.toContain("requireAuth()");
  });
});
