import { NextRequest, NextResponse } from "next/server";

import { getApiUser, unauthorizedResponse } from "@/lib/auth/api-user";
import { isAuthEnabled } from "@/lib/auth-config";
import { guardProjectWriteAccess } from "@/lib/auth/project-write-access";
import { enforceRateLimit } from "@/lib/auth/rate-limit";
import { guardProjectAccess } from "@/lib/auth/require-project-access";
import { sanitizeRunMetadataForClient } from "@/lib/codegen/run-response";
import { isGitHubPushConfigured } from "@/lib/github/push-token";
import { pushCodegenRunToGitHub } from "@/lib/github/push-codegen-run";

// 请求里同步跑完整生成或推送，和单平台生成路由一样给足 300 秒；平台中途掐断会留下一直 running 的记录
export const maxDuration = 300;

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  req: NextRequest,
  { params }: { params: { id: string; runId: string } }
) {
  try {
    if (!isAuthEnabled()) {
      return NextResponse.json({ error: "Auth 未启用" }, { status: 503 });
    }
    if (!isGitHubPushConfigured()) {
      return NextResponse.json(
        { error: "GitHub 推送未配置（OAuth 或 GITHUB_PAT）" },
        { status: 503 }
      );
    }

    const user = await getApiUser();
    if (!user) {
      return unauthorizedResponse();
    }

    const denied = await guardProjectAccess(params.id);
    if (denied) {
      return denied;
    }
    const writeDenied = await guardProjectWriteAccess(params.id);
    if (writeDenied) {
      return writeDenied;
    }

    const limited = await enforceRateLimit(req, "codegen", user.id);
    if (limited) {
      return limited;
    }

    const body = (await req.json().catch(() => ({}))) as {
      repoName?: unknown;
    };

    const result = await pushCodegenRunToGitHub({
      userId: user.id,
      projectId: params.id,
      runId: params.runId,
      repoName:
        typeof body.repoName === "string" ? body.repoName : undefined
    });

    return NextResponse.json({
      ok: true,
      push: result.push,
      metadata: sanitizeRunMetadataForClient(result.metadata) ?? {}
    });
  } catch (err: unknown) {
    const code = (err as Error & { code?: string })?.code;
    if (code === "github_not_connected") {
      return NextResponse.json(
        { error: "请先连接 GitHub", code: "github_not_connected" },
        { status: 401 }
      );
    }
    const message = err instanceof Error ? err.message : "GitHub push 失败";
    const status = message.includes("不存在") ? 404 : message.includes("completed") ? 400 : 500;
    return NextResponse.json({ error: message }, { status });
  }
}
