import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

function source(path: string) {
  return readFileSync(path, "utf8");
}

describe("UI consistency contracts", () => {
  it("uses signup as the canonical registration route", () => {
    expect(source("app/register/page.tsx")).toContain('redirect(`/signup${query}`)');
    expect(source("app/page.tsx")).toContain('href="/signup"');
    expect(source("app/login/page.tsx")).toContain("href={`/signup");
    expect(source("app/landing/page.tsx")).toContain('redirect("/")');
  });

  it("keeps public workspace pages on the shared shell", () => {
    for (const path of [
      "app/skills/page.tsx",
      "app/deploy/page.tsx",
      "app/health/page.tsx"
    ]) {
      expect(source(path)).toContain("<AppShell");
    }
  });

  it("exposes accessible project tabs and hash navigation", () => {
    const tabs = source("components/ProjectWorkspaceTabs.tsx");
    expect(tabs).toContain('role="tablist"');
    expect(tabs).toContain('role="tab"');
    expect(tabs).toContain('role="tabpanel"');
    expect(tabs).toContain("window.location.hash");
    expect(tabs).toContain("ArrowRight");
  });

  it("does not present fixed test counts as live health", () => {
    const health = source("app/health/page.tsx");
    expect(health).toContain("构建时能力检查");
    expect(health).not.toContain("72 用例");
    expect(health).not.toContain("tsc --noEmit 0 错误");
  });
});
