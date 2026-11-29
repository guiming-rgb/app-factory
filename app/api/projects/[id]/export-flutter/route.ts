import { NextRequest, NextResponse } from "next/server";

import { resolveSpecForCodegen } from "@/lib/app-spec/resolve-spec";
import { fingerprintAppSpec } from "@/lib/app-spec/spec-fingerprint";
import { validateAppSpec } from "@/lib/app-spec/validate";
import { getApiUser } from "@/lib/auth/api-user";
import { guardProjectWriteAccess } from "@/lib/auth/project-write-access";
import { fetchProjectWithAccess } from "@/lib/auth/require-project-access";
import { CodegenQuotaError } from "@/lib/billing/project-codegen-entitlement";
import { ensureEffectiveCodegenArtifact } from "@/lib/codegen/effective-artifact";

// 请求里同步跑完整生成或推送，和单平台生成路由一样给足 300 秒；平台中途掐断会留下一直 running 的记录
export const maxDuration = 300;

export const runtime = "nodejs";

function safeZipBaseName(name: string) {
  return name
    .replace(/[\\/:*?"<>|]/g, "")
    .replace(/\s+/g, "-")
    .slice(0, 50);
}

export async function GET(
  _req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const projectId = params.id;
    const access = await fetchProjectWithAccess<{
      id: string;
      title: string;
      idea: string;
      final_report: string | null;
      spec_override: unknown;
      status: string;
    }>(projectId, "id, title, idea, final_report, spec_override, status");
    if (!access.ok) {
      return access.response;
    }
    const project = access.project;

    const built = await resolveSpecForCodegen(project);
    const user = await getApiUser();
    const result = await ensureEffectiveCodegenArtifact({
      projectId,
      target: "flutter",
      built,
      userId: user?.id,
    });
    if (result.status === "denied") {
      return result.response;
    }
    if (result.status === "active") {
      return NextResponse.json(
        {
          error: "已有 Flutter 生成任务进行中，请完成后重试下载",
          code: "CODEGEN_ACTIVE",
          runId: result.run.id,
          status: result.run.status,
        },
        { status: 202 },
      );
    }

    const { buffer, fileName, displayName } = result.artifact;
    const encoded = encodeURIComponent(fileName);

    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${safeZipBaseName(fileName)}"; filename*=UTF-8''${encoded}`,
        ...(displayName
          ? { "X-App-Display-Name": encodeURIComponent(displayName) }
          : {}),
        "X-App-Artifact-Cache": result.cache,
        "X-App-Spec-Source": built.source,
        ...(built.warning
          ? { "X-App-Spec-Warning": encodeURIComponent(built.warning.slice(0, 200)) }
          : {})
      }
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Flutter 导出失败";
    return NextResponse.json(
      { error: message },
      { status: err instanceof CodegenQuotaError ? 403 : 500 },
    );
  }
}

/** 可选：请求体传入完整 App Spec（须通过 Validator） */
export async function POST(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const projectId = params.id;
    const access = await fetchProjectWithAccess<{
      id: string;
      title: string;
      idea: string | null;
      final_report: string | null;
      spec_override: unknown;
    }>(projectId, "id, title, idea, final_report, spec_override");
    if (!access.ok) {
      return access.response;
    }
    const writeDenied = await guardProjectWriteAccess(projectId);
    if (writeDenied) {
      return writeDenied;
    }
    const body = (await req.json().catch(() => ({}))) as {
      spec?: unknown;
    };
    if (!body.spec) {
      return NextResponse.json(
        { error: "请在 body.spec 中提供 App Spec JSON" },
        { status: 400 }
      );
    }

    const validation = validateAppSpec(body.spec);
    if (!validation.ok) {
      return NextResponse.json(
        { error: "App Spec 校验失败", details: validation.errors },
        { status: 400 }
      );
    }

    const effective = await resolveSpecForCodegen(access.project);
    if (
      fingerprintAppSpec(validation.spec) !== fingerprintAppSpec(effective.spec)
    ) {
      return NextResponse.json(
        {
          error: "body.spec 不是当前 effective spec；请先保存为 spec_override，再重新生成",
          code: "SPEC_NOT_EFFECTIVE",
        },
        { status: 409 },
      );
    }
    return GET(req, { params });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Flutter 导出失败";
    return NextResponse.json(
      { error: message },
      { status: err instanceof CodegenQuotaError ? 403 : 500 },
    );
  }
}
