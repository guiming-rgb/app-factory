import AdmZip from "adm-zip";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { zipDirectory } from "@/lib/codegen/zip";
import { macAppZipProblem, zipMacAppBundle } from "@/lib/flutter-codegen/desktop-build";

let dir = "";
let app = "";

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "mac-zip-test-"));
  app = path.join(dir, "Demo.app");
  await fs.mkdir(path.join(app, "Contents/MacOS"), { recursive: true });
  await fs.writeFile(path.join(app, "Contents/Info.plist"), "<plist/>");
  await fs.writeFile(path.join(app, "Contents/MacOS/Demo"), "#!/bin/sh\necho hi\n");
  await fs.chmod(path.join(app, "Contents/MacOS/Demo"), 0o755);
  const framework = path.join(app, "Contents/Frameworks/F.framework/Versions");
  await fs.mkdir(path.join(framework, "A"), { recursive: true });
  await fs.writeFile(path.join(framework, "A/F"), "binary");
  await fs.symlink("A", path.join(framework, "Current"));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("Mac .app zip", () => {
  it("rejects the old packaging: no Demo.app folder, no executable bit", async () => {
    expect(macAppZipProblem(await zipDirectory(app), "Demo.app")).toContain("顶层不是 Demo.app");
  });

  it.runIf(process.platform === "darwin")("keeps the bundle folder, the executable bit and framework symlinks", async () => {
    const zipped = await zipMacAppBundle(app);
    expect(zipped.ok).toBe(true);
    if (!zipped.ok) return;
    const entries = new AdmZip(zipped.buffer).getEntries();
    expect(entries.every((entry) => entry.entryName.startsWith("Demo.app/"))).toBe(true);
    const binary = entries.find((entry) => entry.entryName === "Demo.app/Contents/MacOS/Demo")!;
    expect((binary.attr >>> 16) & 0o111).not.toBe(0);
    const link = entries.find((entry) => entry.entryName === "Demo.app/Contents/Frameworks/F.framework/Versions/Current")!;
    expect((link.attr >>> 16) & 0o170000).toBe(0o120000);
    expect(macAppZipProblem(zipped.buffer, "Demo.app")).toBeNull();
  });
});
