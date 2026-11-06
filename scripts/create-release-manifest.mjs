import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

function arg(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function collectFiles(root) {
  const stat = await fs.stat(root);
  if (stat.isFile()) return [root];
  const files = [];
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...await collectFiles(fullPath));
    else if (entry.isFile()) files.push(fullPath);
  }
  return files;
}

const root = path.resolve(arg("--root") || ".");
const out = path.resolve(arg("--out") || "release-manifest.json");
const specPath = arg("--spec");
const files = await collectFiles(root);
const artifacts = [];

for (const filePath of files.sort()) {
  if (path.resolve(filePath) === out) continue;
  const content = await fs.readFile(filePath);
  artifacts.push({
    path: path.relative(root, filePath) || path.basename(filePath),
    bytes: content.byteLength,
    sha256: crypto.createHash("sha256").update(content).digest("hex"),
  });
}

let specSha256 = null;
if (specPath) {
  const spec = await fs.readFile(path.resolve(specPath));
  specSha256 = crypto.createHash("sha256").update(spec).digest("hex");
}

await fs.writeFile(
  out,
  JSON.stringify(
    {
      schemaVersion: 1,
      appName: process.env.APP_NAME || null,
      platform: process.env.PLATFORM || null,
      version: process.env.VERSION || null,
      buildNumber: process.env.BUILD_NUMBER || null,
      sourceCommit: process.env.GITHUB_SHA || null,
      workflowRunId: process.env.GITHUB_RUN_ID || null,
      specSha256,
      nodeVersion: process.version,
      artifacts,
      generatedAt: new Date().toISOString(),
    },
    null,
    2,
  ),
);

console.log(`release manifest: ${out} (${artifacts.length} files)`);
