import { artifactExists } from "@/lib/codegen/artifacts";
import {
  resolveMacGithubUrl,
  shouldUseMacGithubDownload
} from "@/lib/codegen/mac-download";
import type { CodegenRunRow } from "@/lib/codegen/runs";
import { shouldExposePrivateGhaUrls } from "@/lib/github/desktop-gha-config";

/** 从面向租户的 metadata 副本中剥离内部私有仓库 GitHub Actions URL（H-11） */
export function sanitizeRunMetadataForClient(
  metadata: Record<string, unknown> | null | undefined
): Record<string, unknown> | null {
  if (!metadata || typeof metadata !== "object") return metadata ?? null;
  if (shouldExposePrivateGhaUrls()) return metadata;

  const clone: Record<string, unknown> = { ...metadata };
  delete clone.desktopMacGithubUrl;

  if (clone.desktopGha && typeof clone.desktopGha === "object") {
    const gha = { ...(clone.desktopGha as Record<string, unknown>) };
    delete gha.htmlUrl;
    delete gha.desktopMacGithubUrl;
    clone.desktopGha = gha;
  }

  if (clone.desktopBuild && typeof clone.desktopBuild === "object") {
    const db = { ...(clone.desktopBuild as Record<string, unknown>) };
    if (db.macos && typeof db.macos === "object") {
      const mac = { ...(db.macos as Record<string, unknown>) };
      delete mac.url;
      db.macos = mac;
    }
    clone.desktopBuild = db;
  }

  if (clone.forgeRemoteGha && typeof clone.forgeRemoteGha === "object") {
    const fr = { ...(clone.forgeRemoteGha as Record<string, unknown>) };
    if (fr.rounds && typeof fr.rounds === "object") {
      const cleanRounds: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(fr.rounds as Record<string, unknown>)) {
        if (v && typeof v === "object") {
          const rec = { ...(v as Record<string, unknown>) };
          delete rec.htmlUrl;
          cleanRounds[k] = rec;
        } else {
          cleanRounds[k] = v;
        }
      }
      fr.rounds = cleanRounds;
    }
    clone.forgeRemoteGha = fr;
  }

  return clone;
}

export type CodegenRunView = CodegenRunRow & {
  downloadUrl: string | null;
  /** macOS 可双击 .app.zip（工厂 Storage，体积须 < Vercel 限制） */
  downloadMacUrl: string | null;
  /** Mac 包在 GitHub Actions Artifacts（约 50MB，生产站常用） */
  downloadMacGithubUrl: string | null;
  /** Windows 可双击发行包 zip */
  downloadWinUrl: string | null;
  /** Supabase 建表 SQL 下载 */
  sqlDownloadUrl: string | null;
  /** Flutter Web 预览 ZIP */
  flutterWebUrl: string | null;
  previewUrl: string | null;
};

export async function enrichCodegenRun(
  run: CodegenRunRow,
  projectId: string
): Promise<CodegenRunView> {
  const meta = (run.metadata ?? {}) as {
    previewPath?: string;
    desktopMacArtifactPath?: string;
    desktopWinArtifactPath?: string;
    desktopMacOnGithub?: boolean;
    desktopMacGithubUrl?: string;
    desktopGha?: { workflowRunId?: number; desktopMacGithubUrl?: string };
  };

  // ── P2 优化：并行检查所有 artifact（替代 6 次串行 I/O）──
  const isDone = run.status === "completed";
  const macPath = typeof meta.desktopMacArtifactPath === "string" ? meta.desktopMacArtifactPath : null;
  const winPath = typeof meta.desktopWinArtifactPath === "string" ? meta.desktopWinArtifactPath : null;
  const previewPath = typeof meta.previewPath === "string" ? meta.previewPath : null;
  const sqlPath = `${run.id}/supabase_migration.sql`;
  const webPath = `${run.id}/flutter-web.zip`;

  const pathsToCheck: Array<{ key: string; path: string | null }> = [
    { key: "artifact", path: run.artifact_path },
    { key: "mac", path: macPath },
    { key: "win", path: winPath },
    { key: "preview", path: previewPath },
    { key: "sql", path: sqlPath },
    { key: "web", path: isDone && run.target === "flutter" ? webPath : null },
  ];

  const results = await Promise.all(
    pathsToCheck.map(async ({ key, path }) => ({
      key,
      exists: isDone && !!path && (await artifactExists(path)),
    }))
  );
  const exists = Object.fromEntries(results.map((r) => [r.key, r.exists]));

  const macGithubUrl = resolveMacGithubUrl(meta);
  const macUseGithub = shouldUseMacGithubDownload(meta) || !!macGithubUrl;
  const hasMac = exists.mac && !macUseGithub;

  const base = `/api/projects/${projectId}/codegen/runs/${run.id}/download`;
  const showMacGithub = run.target === "flutter" && isDone && !!macGithubUrl;

  return {
    ...run,
    metadata: sanitizeRunMetadataForClient(run.metadata),
    downloadUrl: exists.artifact ? base : null,
    downloadMacUrl: hasMac ? `${base}?kind=macos` : null,
    downloadMacGithubUrl: showMacGithub ? macGithubUrl : null,
    downloadWinUrl: exists.win ? `${base}?kind=windows` : null,
    sqlDownloadUrl: exists.sql ? `/api/projects/${projectId}/codegen/runs/${run.id}/sql` : null,
    flutterWebUrl: exists.web ? `${base}?kind=flutter-web` : null,
    previewUrl: exists.preview
      ? `/api/projects/${projectId}/codegen/runs/${run.id}/preview`
      : null
  };
}

export async function enrichCodegenRuns(
  runs: CodegenRunRow[],
  projectId: string
): Promise<CodegenRunView[]> {
  return Promise.all(runs.map((run) => enrichCodegenRun(run, projectId)));
}
