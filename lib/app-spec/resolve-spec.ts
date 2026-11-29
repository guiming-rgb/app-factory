import { validateAppSpec } from "./validate";
import { buildSpecForProject, type SpecBuildResult } from "./from-report";
import {
  isManagedBackendShell,
  preserveManagedBackendState,
} from "./managed-backend";
import { normalizeAppSpecToCurrent } from "./migrate";
import { absorbResearchFromIdea } from "@/lib/research/inject-spec";

function normalizeBuildResult(result: SpecBuildResult, idea?: string | null, title?: string): SpecBuildResult {
  return {
    ...result,
    spec: absorbResearchFromIdea(normalizeAppSpecToCurrent(result.spec), idea, title),
  };
}

/**
 * 统一 Spec 解析入口：优先使用用户编辑的 spec_override，
 * 回退到 LLM 从报告提取（或标题启发式）。
 *
 * P0: Spec 编辑交互 — 核心库
 */
export async function resolveSpecForCodegen(project: {
  id: string;
  title: string;
  idea?: string | null;
  final_report?: string | null;
  spec_override?: unknown;
}): Promise<SpecBuildResult> {
  // DELETE /spec 留存的纯托管后端绑定壳：正常走无警告自动提取，并合并保留服务端托管绑定（R11-3）
  if (project.spec_override != null && isManagedBackendShell(project.spec_override)) {
    const fresh = normalizeBuildResult(
      await buildSpecForProject(project),
      project.idea,
      project.title,
    );
    return {
      ...fresh,
      spec: preserveManagedBackendState(fresh.spec, project.spec_override),
    };
  }

  // 优先使用用户编辑的 Spec
  if (project.spec_override != null) {
    const validation = validateAppSpec(project.spec_override);
    if (validation.ok) {
      return {
        spec: absorbResearchFromIdea(normalizeAppSpecToCurrent(validation.spec), project.idea, project.title),
        source: "user-edited"
      };
    }
    // 用户 Spec 校验失败，回退到 LLM 提取并附带警告，同时保留服务端托管绑定
    const fallback = normalizeBuildResult(await buildSpecForProject(project), project.idea, project.title);
    return {
      ...fallback,
      spec: preserveManagedBackendState(fallback.spec, project.spec_override),
      warning: [
        fallback.warning,
        `用户编辑的 Spec 校验失败（${validation.errors.join("; ")}），已回退到自动提取`
      ]
        .filter(Boolean)
        .join(" | ")
    };
  }

  // 无用户编辑，走原有 LLM 提取路径
  return normalizeBuildResult(await buildSpecForProject(project), project.idea, project.title);
}

export { type SpecBuildResult };
