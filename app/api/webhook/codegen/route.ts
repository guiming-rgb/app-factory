import { NextRequest, NextResponse } from "next/server";
import { createHash } from "crypto";
import { checkUserProjectWriteAccess } from "@/lib/auth/project-write-access";
import { enforceRateLimit } from "@/lib/auth/rate-limit";
import {
  checkProjectCodegenEntitlement,
  recordProjectCodegenUsage,
} from "@/lib/billing/project-codegen-entitlement";
import { findActiveCodegenRuns } from "@/lib/codegen/runs";
import { getSupabaseAdmin } from "@/lib/supabase";

// 请求里同步跑完整生成或推送，和单平台生成路由一样给足 300 秒；平台中途掐断会留下一直 running 的记录
export const maxDuration = 300;

export const runtime = "nodejs";

/**
 * ✅ 对 API Key 进行 SHA-256 哈希
 * key_hash 列存储哈希值，永不存储明文
 */
function hashApiKey(rawKey: string): string {
  return createHash("sha256").update(rawKey).digest("hex");
}

const VALID_TARGETS = ["flutter", "wechat", "harmony"] as const;
type CodegenTarget = (typeof VALID_TARGETS)[number];

function isValidTarget(t: string): t is CodegenTarget {
  return (VALID_TARGETS as readonly string[]).includes(t);
}

/**
 * B-4: Webhook 触发代码生成
 * POST /api/webhook/codegen
 * Header: X-API-Key: <api_key>
 * Body: { projectId, targets: ["flutter","wechat","harmony"] }
 * 外部系统（CI/GitHub/API）通过此端点触发代码生成
 */
export async function POST(req: NextRequest) {
  try {
    const rawApiKey = req.headers.get("x-api-key")?.trim();
    if (!rawApiKey) {
      return NextResponse.json({ error: "Missing X-API-Key" }, { status: 401 });
    }

    // ✅ 哈希后再比较 — 不再明文比较
    const keyHash = hashApiKey(rawApiKey);
    const supabase = getSupabaseAdmin();

    const { data: keyData, error: keyError } = await supabase
      .from("api_keys")
      .select("user_id, scopes, expires_at")
      .eq("key_hash", keyHash)
      .maybeSingle();

    if (keyError || !keyData) {
      return NextResponse.json({ error: "Invalid API Key" }, { status: 401 });
    }

    const expiresAtRaw = (keyData as { expires_at?: unknown }).expires_at;
    if (expiresAtRaw !== null && expiresAtRaw !== undefined) {
      const expiresAtMs =
        typeof expiresAtRaw === "string" || typeof expiresAtRaw === "number"
          ? Date.parse(String(expiresAtRaw))
          : NaN;
      if (Number.isNaN(expiresAtMs) || expiresAtMs <= Date.now()) {
        return NextResponse.json({ error: "API Key expired" }, { status: 401 });
      }
    }

    const rawScopes = (keyData as { scopes?: unknown }).scopes;
    const scopes = Array.isArray(rawScopes)
      ? rawScopes.filter((s): s is string => typeof s === "string")
      : [];
    const hasWriteScope =
      scopes.includes("*") ||
      scopes.includes("codegen:write") ||
      scopes.includes("codegen");
    if (!hasWriteScope) {
      return NextResponse.json(
        { error: "API Key lacks required codegen:write scope" },
        { status: 403 },
      );
    }

    const keyUserId = String((keyData as Record<string, unknown>).user_id ?? "");
    if (!keyUserId) {
      return NextResponse.json({ error: "Invalid API Key owner" }, { status: 401 });
    }

    const limited = await enforceRateLimit(req, "codegen", keyUserId);
    if (limited) {
      return limited;
    }

    // 更新最后使用时间（fire-and-forget）
    void supabase
      .from("api_keys")
      .update({ last_used_at: new Date().toISOString() })
      .eq("key_hash", keyHash)
      .then(undefined, (err) =>
        console.warn("[webhook/codegen] last_used_at update failed:", err),
      );

    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const projectId = body.projectId as string | undefined;
    const rawTargets = Array.isArray(body.targets) ? body.targets : [];

    if (!projectId) {
      return NextResponse.json({ error: "Missing projectId" }, { status: 400 });
    }

    // ✅ 过滤、去重并校验 target — 防止重复传参翻倍计费或并发绕过
    const targets = [...new Set((rawTargets as string[]).filter(isValidTarget))];
    if (targets.length === 0) {
      return NextResponse.json(
        { error: "No valid targets. Supported: flutter, wechat, harmony" },
        { status: 400 }
      );
    }

    // 统一项目写权限校验（工作区项目遵循 workspace_members 写白名单，个人项目校验 owner_id）
    const access = await checkUserProjectWriteAccess(keyUserId, projectId);
    if (!access.allowed) {
      return NextResponse.json(
        { error: "Project not found or access denied" },
        { status: 403 }
      );
    }

    const activeMap = await findActiveCodegenRuns(projectId, targets);
    const targetsToCreate = targets.filter((t) => !activeMap[t]);
    const entitlement =
      targetsToCreate.length > 0
        ? await checkProjectCodegenEntitlement(projectId, targetsToCreate.length)
        : null;
    if (entitlement && !entitlement.allowed) {
      return NextResponse.json(
        { error: entitlement.reason ?? "代码生成额度不足" },
        { status: 402 },
      );
    }

    // 并行执行各 target 的代码生成（透传 userId，重入活跃任务不重复扣费）
    const results = await Promise.allSettled(
      targets.map(async (target) => {
        if (activeMap[target]) {
          return { ...activeMap[target]!, executionClaimed: false };
        }
        switch (target) {
          case "flutter": {
            const { runFlutterCodegenSync } = await import(
              "@/lib/codegen/run-flutter-sync"
            );
            return await runFlutterCodegenSync({ projectId, userId: keyUserId });
          }
          case "wechat": {
            const { runWechatCodegenSync } = await import(
              "@/lib/codegen/run-wechat-sync"
            );
            return await runWechatCodegenSync({ projectId, userId: keyUserId });
          }
          case "harmony": {
            const { runHarmonyCodegenSync } = await import(
              "@/lib/codegen/run-harmony-sync"
            );
            return await runHarmonyCodegenSync({ projectId, userId: keyUserId });
          }
        }
      })
    );

    // ✅ 返回每个 target 的详细结果，并仅对实际新建且成功完成的 run 按 runId 幂等记账
    const succeeded: string[] = [];
    const failed: { target: string; error: string }[] = [];
    let billableRuns = 0;
    const billableRunIds: string[] = [];

    targets.forEach((target, i) => {
      const result = results[i]!;
      if (result.status === "fulfilled") {
        succeeded.push(target);
        const run = result.value as { id?: unknown; executionClaimed?: boolean; status?: string };
        if (run.executionClaimed !== false && run.status === "completed") {
          billableRuns += 1;
          if (typeof run.id === "string" && run.id.trim().length > 0) {
            billableRunIds.push(run.id.trim());
          }
        }
      } else {
        failed.push({
          target,
          error:
            result.reason instanceof Error
              ? result.reason.message
              : "Unknown error",
        });
      }
    });

    if (entitlement && billableRuns > 0) {
      await recordProjectCodegenUsage(
        entitlement,
        billableRuns,
        billableRunIds.length === billableRuns ? billableRunIds : undefined,
      );
    }

    return NextResponse.json({
      ok: failed.length === 0,
      succeeded,
      failed,
      total: targets.length,
    });
  } catch (err) {
    console.error("[webhook/codegen]", err);
    // 不泄露内部错误详情给客户端
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
