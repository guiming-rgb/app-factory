import { NonRetriableError } from "inngest";

import { isAuthEnabled } from "@/lib/auth-config";
import { getSupabaseAdmin } from "@/lib/supabase";

/** 允许编辑/触发/取消/推送项目的工作区角色白名单（显式排除 viewer） */
export const CODEGEN_WRITE_ROLES = new Set(["owner", "admin", "editor"]);

/** 跨 Inngest HTTP 请求序列化/反序列化后依然稳定的鉴权拒绝前缀与错误码 */
export const INNGEST_AUTH_ERROR_PREFIX = "forbidden:";
export const INNGEST_AUTH_ERROR_CODE = "INNGEST_AUTH_FORBIDDEN";

/**
 * Inngest 鉴权/归属拒绝专用错误（继承 NonRetriableError）：
 * - 在原型链与实例上均保持 name === "NonRetriableError"：
 *   serialize-error-cjs 读取 Object.getPrototypeOf(err).name，仅当原型 name === "NonRetriableError" 时
 *   serializeError -> deserializeError 才会将其完整还原为 NonRetriableError 实例，并被 engine.js:943 识别为不可重试；
 * - 同时携带 enumerable code ("INNGEST_AUTH_FORBIDDEN") 与 "forbidden:" 消息前缀，
 *   确保 onFailure 跨进程反序列化后 100% 稳定识别鉴权拒绝且不误判普通业务失败。
 */
export class InngestAuthorizationError extends NonRetriableError {
  readonly code = INNGEST_AUTH_ERROR_CODE;

  constructor(message: string) {
    const normalized = message.startsWith(INNGEST_AUTH_ERROR_PREFIX)
      ? message
      : `${INNGEST_AUTH_ERROR_PREFIX} ${message}`;
    super(normalized);
  }
}
InngestAuthorizationError.prototype.name = "NonRetriableError";

export function isInngestAuthorizationError(err: unknown): boolean {
  if (err instanceof InngestAuthorizationError) return true;
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    if (code === INNGEST_AUTH_ERROR_CODE) return true;
    if (err.message.startsWith(INNGEST_AUTH_ERROR_PREFIX)) return true;
  }
  return false;
}

/**
 * Inngest 通用写入口鉴权：
 * - 数据库/网络瞬时故障抛普通可重试 Error（允许 Inngest 自动重试并由 onFailure 兜底，不永久卡死）；
 * - 工作区项目（workspace_id 非空）以 workspace_members 角色白名单（owner/admin/editor）为唯一权威，
 *   优先于 projects.owner_id，防止已被移出或降级为 viewer 的原创建者绕过 RBAC；
 * - 个人项目（workspace_id 为空）严格校验 projects.owner_id === userId；
 * - 只读 viewer、非成员及越权请求一律抛 InngestAuthorizationError 永久阻断。
 */
export async function assertInngestProjectAccess(
  projectId: string,
  userId: string | null | undefined
): Promise<void> {
  if (!projectId || typeof projectId !== "string") {
    throw new InngestAuthorizationError("forbidden: missing projectId");
  }

  if (!isAuthEnabled()) {
    return;
  }

  if (!userId || typeof userId !== "string") {
    throw new InngestAuthorizationError("forbidden: missing userId in event payload");
  }

  const supabase = getSupabaseAdmin();
  const { data: project, error } = await supabase
    .from("projects")
    .select("id, owner_id, workspace_id")
    .eq("id", projectId)
    .maybeSingle();

  if (error) {
    throw new Error(`查询项目权限失败：${error.message}`);
  }
  if (!project) {
    throw new InngestAuthorizationError("forbidden: project not found");
  }

  const workspaceId =
    typeof project.workspace_id === "string" ? project.workspace_id : null;
  if (workspaceId) {
    const { data: member, error: memberError } = await supabase
      .from("workspace_members")
      .select("role")
      .eq("workspace_id", workspaceId)
      .eq("user_id", userId)
      .maybeSingle();

    if (memberError) {
      throw new Error(`查询工作区成员权限失败：${memberError.message}`);
    }

    if (member && CODEGEN_WRITE_ROLES.has(String(member.role ?? ""))) {
      return;
    }

    throw new InngestAuthorizationError(
      "forbidden: workspace role lacks write permission"
    );
  }

  if (project.owner_id === userId) {
    return;
  }

  throw new InngestAuthorizationError("forbidden: project owner mismatch");
}

/**
 * Inngest Codegen 函数入口鉴权：在校验项目写权限之外，严格核验 runId 真实归属于 projectId，
 * 防止跨项目伪造 { projectId: A, runId: B } 篡改或终止他人任务。
 */
export async function assertInngestCodegenRunAccess(
  projectId: string,
  runId: string | null | undefined,
  userId: string | null | undefined
): Promise<void> {
  await assertInngestProjectAccess(projectId, userId);

  if (!runId || typeof runId !== "string") {
    throw new InngestAuthorizationError("forbidden: missing runId");
  }

  const { data: run, error } = await getSupabaseAdmin()
    .from("codegen_runs")
    .select("id, project_id")
    .eq("id", runId)
    .maybeSingle();

  if (error) {
    throw new Error(`查询 codegen_runs 归属失败：${error.message}`);
  }
  if (!run || run.project_id !== projectId) {
    throw new InngestAuthorizationError(
      "forbidden: codegen run does not belong to project"
    );
  }
}

/** API 投递 Inngest 时附带 userId（Auth 启用时必填） */
export function inngestUserIdFromSession(
  userId: string | null | undefined
): { userId: string } | Record<string, never> {
  if (!isAuthEnabled() || !userId) {
    return {};
  }
  return { userId };
}
