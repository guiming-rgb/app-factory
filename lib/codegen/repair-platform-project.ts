import fs from "fs/promises";
import path from "path";

async function walkFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...await walkFiles(fullPath));
    else if (entry.isFile()) files.push(fullPath);
  }
  return files;
}

async function atomicWrite(filePath: string, content: string): Promise<void> {
  const tempPath = `${filePath}.repair.tmp`;
  await fs.writeFile(tempPath, content, "utf8");
  await fs.rename(tempPath, filePath);
}

export async function repairWechatProject(appDir: string): Promise<number> {
  let repaired = 0;
  const files = await walkFiles(appDir);
  for (const filePath of files.filter((file) => file.endsWith(".json"))) {
    const source = await fs.readFile(filePath, "utf8");
    try {
      JSON.parse(source);
      continue;
    } catch {
      const normalized = source
        .replace(/^\uFEFF/, "")
        .replace(/,\s*([}\]])/g, "$1");
      JSON.parse(normalized);
      await atomicWrite(filePath, normalized);
      repaired += 1;
    }
  }
  return repaired;
}

export async function repairHarmonyProject(appDir: string): Promise<number> {
  const templateDir = path.join(process.cwd(), "templates", "harmony-minimal");
  let repaired = 0;
  for (const templateFile of await walkFiles(templateDir)) {
    const relative = path.relative(templateDir, templateFile);
    const target = path.join(appDir, relative);
    try {
      await fs.access(target);
    } catch {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(templateFile, target);
      repaired += 1;
    }
  }
  return repaired;
}
