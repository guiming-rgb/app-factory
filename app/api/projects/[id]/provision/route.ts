import { randomBytes } from "crypto";
import { NextRequest, NextResponse } from "next/server";

import { fetchProjectWithAccess } from "@/lib/auth/require-project-access";
import { guardProjectWriteAccess } from "@/lib/auth/project-write-access";
import { resolveSpecForCodegen } from "@/lib/app-spec/resolve-spec";
import {
  extractManagedBackendFields,
  isValidSupabaseProjectRef,
  stripManagedBackendFields,
} from "@/lib/app-spec/managed-backend";
import { generateCreateTableDDL } from "@/lib/app-spec/generate-ddl";
import { getSupabaseAdmin } from "@/lib/supabase";
import { createSupabaseProject, finishSupabaseProject, runProjectDDL } from "@/lib/supabase/provision";
import * as provisionLock from "@/lib/supabase/provision-lock";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type BackendState = {
  projectRef?: string;
  url?: string;
  anonKey?: string;
  provisionStatus?: string;
};

/**
 * POST: 一键部署 Supabase 后端（建表 + RLS）
 *
 * 分步做、每步记下进度，重试从上次停下的地方接着做：
 * 建云项目 → 立刻记下 projectRef → 取 key → 执行 DDL → ready。
 * 以前 DDL 失败后重试只看连接信息齐全就返回「已存在」，表永远建不出来；
 * 而且两次点击会各建一个云项目，先建的成了孤儿。现在部署前先占锁。
 */
export async function POST(
  _req: NextRequest,
  { params }: { params: { id: string } }
) {
  const projectId = params.id;

  try {
    const access = await fetchProjectWithAccess<{
      id: string;
      title: string;
      idea: string;
      final_report: string | null;
      spec_override: unknown;
    }>(projectId, "id, title, idea, final_report, spec_override");
    if (!access.ok) return access.response;

    const writeDenied = await guardProjectWriteAccess(projectId);
    if (writeDenied) return writeDenied;

    // 构建 Spec 并生成 DDL（彻底剥离 LLM/提取产物中不可信的托管后端凭据，R11-3）
    const buildResult = await resolveSpecForCodegen(access.project);
    const cleanSpec = stripManagedBackendFields(buildResult.spec);
    const ddl = generateCreateTableDDL(cleanSpec);
    const targets =
      cleanSpec.targets && typeof cleanSpec.targets === "object"
        ? (cleanSpec.targets as Record<string, unknown>)
        : {};
    const cleanBackend: Record<string, unknown> =
      targets.backend && typeof targets.backend === "object"
        ? { ...(targets.backend as Record<string, unknown>) }
        : {};

    // 受保护托管后端状态仅信任数据库 spec_override；仅在旧单测桩未返回 spec_override 字段时兼容 buildResult.spec
    const authoritativeManaged =
      "spec_override" in access.project
        ? extractManagedBackendFields(access.project.spec_override)
        : extractManagedBackendFields(buildResult.spec);

    const backend: Record<string, unknown> = {
      ...cleanBackend,
      ...authoritativeManaged,
    };
    const state = backend as BackendState;

    if (state.projectRef && !isValidSupabaseProjectRef(state.projectRef)) {
      return NextResponse.json(
        { error: "非法托管后端项目标识（projectRef）" },
        { status: 400 },
      );
    }

    if (state.provisionStatus === "ready" && state.projectRef && state.url && state.anonKey) {
      return NextResponse.json({
        ok: true,
        alreadyProvisioned: true,
        projectRef: state.projectRef,
        url: state.url,
        hint: "项目级托管后端已存在，无需重复创建",
      });
    }

    const lockClaim = await provisionLock.claimProvision(projectId);
    if (!lockClaim) {
      return NextResponse.json(
        { error: "后端正在部署中，请稍候再刷新查看" },
        { status: 409 },
      );
    }
    const lockToken = typeof lockClaim === "string" ? lockClaim : undefined;

    /** 每一步之后都校验仍持有 lockToken 再写回进度，防超时被接管后旧进程苏醒覆盖新 projectRef（R11-3） */
    const persist = async (values: BackendState) => {
      if (
        lockToken &&
        Object.keys(provisionLock).includes("verifyProvisionLockHeld") &&
        typeof provisionLock.verifyProvisionLockHeld === "function"
      ) {
        const stillHeld = await provisionLock.verifyProvisionLockHeld(
          projectId,
          lockToken,
        );
        if (!stillHeld) {
          throw new Error("部署锁已失效或已被其他请求接管，中止保存进度");
        }
      }
      Object.assign(backend, values, { provider: "supabase", provisionedAt: new Date().toISOString() });
      const { error } = await getSupabaseAdmin()
        .from("projects")
        .update({ spec_override: { ...cleanSpec, targets: { ...targets, backend } } })
        .eq("id", projectId);
      if (error) throw new Error(`后端进度保存失败：${error.message}`);
    };

    try {
      if (!state.projectRef) {
        const created = await createSupabaseProject({
          name: buildResult.spec.appName,
          dbPassword: randomBytes(32).toString("base64url"),
          region: typeof backend.regionHint === "string" ? backend.regionHint : undefined,
        });
        if (!created.projectId) {
          return NextResponse.json({ ok: false, errors: [created.error || "创建项目级 Supabase 后端失败"] }, { status: 502 });
        }
        await persist({
          projectRef: created.projectId,
          url: created.url,
          anonKey: created.anonKey || undefined,
          provisionStatus: created.ok && created.anonKey ? "ddl_pending" : "keys_pending",
        });
        if (!created.ok || !created.anonKey) {
          return NextResponse.json({
            ok: false,
            projectRef: created.projectId,
            errors: [created.error || "读取 API key 失败"],
            hint: "云项目已创建并已记录，稍后重试会接着完成，不会重复创建",
          }, { status: 502 });
        }
      }

      if (!state.anonKey && state.projectRef) {
        const finished = await finishSupabaseProject(state.projectRef);
        if (!finished.ok || !finished.anonKey) {
          return NextResponse.json({
            ok: false,
            projectRef: state.projectRef,
            errors: [finished.error || "读取 API key 失败"],
            hint: "云项目已创建，稍后重试会接着完成",
          }, { status: 502 });
        }
        await persist({ url: finished.url, anonKey: finished.anonKey, provisionStatus: "ddl_pending" });
      }

      const ddlResult = await runProjectDDL(state.projectRef!, ddl.fullSql);
      await persist({ provisionStatus: ddlResult.ok ? "ready" : "ddl_failed" });

      return NextResponse.json({
        ok: ddlResult.ok,
        tablesCreated: ddlResult.tablesCreated,
        sqlExecuted: ddlResult.ok,
        sqlPreview: ddl.fullSql.slice(0, 3000),
        errors: ddlResult.ok ? [] : [`独立项目 DDL 执行失败: ${ddlResult.error}`],
        projectRef: state.projectRef,
        url: state.url,
        hint: ddlResult.ok
          ? `独立后端已就绪，已创建 ${ddlResult.tablesCreated.length} 张表`
          : "独立后端已创建，但 DDL 未全部执行，请查看 errors 后重试（重试只重跑 DDL，不会新建云项目）。",
      });
    } finally {
      if (lockToken) {
        await provisionLock.releaseProvision(projectId, lockToken);
      } else {
        await (provisionLock.releaseProvision as (id: string, tok?: string) => Promise<void>)(projectId);
      }
    }
  } catch (err) {
    console.error("[POST /api/projects/[id]/provision]", err);
    return NextResponse.json(
      { error: "部署失败，请稍后重试" },
      { status: 500 }
    );
  }
}
