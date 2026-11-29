import { getSupabaseAdmin } from "@/lib/supabase";

export type ProjectMemory = {
  id: string;
  user_id: string | null;
  project_id: string | null;
  memory_type: string;
  content: string;
  importance: number;
  created_at: string;
  updated_at: string;
};

const MEMORY_TYPES = new Set(["note", "constraint", "feedback"]);
const MAX_CONTENT = 2000;

export function normalizeMemoryType(raw: unknown): string {
  const t = String(raw ?? "note").trim();
  return MEMORY_TYPES.has(t) ? t : "note";
}

export function validateMemoryContent(content: unknown): string | null {
  const text = String(content ?? "").trim();
  if (!text) {
    return "记忆内容不能为空";
  }
  if (text.length > MAX_CONTENT) {
    return `记忆内容不能超过 ${MAX_CONTENT} 字`;
  }
  return null;
}

/**
 * 调用方（/api/projects/[id]/memories*、/feedback）均已执行 guardProjectAccess / guardProjectWriteAccess
 * 工作区权威读写鉴权；底层使用 service_role 按 project_id 严格限定读写，支持合法工作区非创建者成员。
 */
export async function listProjectMemories(
  projectId: string
): Promise<ProjectMemory[] | null> {
  const { data, error } = await getSupabaseAdmin()
    .from("memories")
    .select("*")
    .eq("project_id", projectId)
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) {
    console.error("[listProjectMemories]", error.message);
    return null;
  }
  return (data ?? []) as ProjectMemory[];
}

export async function createProjectMemory(input: {
  projectId: string;
  userId: string | null;
  content: string;
  memoryType: string;
  importance?: number;
}): Promise<{ memory: ProjectMemory } | { error: string }> {
  const importance = Math.min(
    5,
    Math.max(1, Number(input.importance ?? 1) || 1)
  );

  const { data, error } = await getSupabaseAdmin()
    .from("memories")
    .insert({
      project_id: input.projectId,
      user_id: input.userId,
      memory_type: input.memoryType,
      content: input.content,
      importance
    })
    .select("*")
    .single();
  if (error || !data) {
    return { error: error?.message ?? "创建记忆失败" };
  }
  return { memory: data as ProjectMemory };
}

export async function deleteProjectMemory(
  projectId: string,
  memoryId: string
): Promise<{ ok: true } | { error: string }> {
  const { data, error } = await getSupabaseAdmin()
    .from("memories")
    .delete()
    .eq("id", memoryId)
    .eq("project_id", projectId)
    .select("id")
    .maybeSingle();

  if (error) {
    return { error: error.message };
  }
  if (!data) {
    return { error: "记忆不存在或无权删除" };
  }
  return { ok: true };
}

/** Inngest / 工作流：Service Role 读取项目记忆（按重要度优先） */
export async function listProjectMemoriesForWorkflow(
  projectId: string,
  limit = 5
): Promise<ProjectMemory[]> {
  const { getSupabaseAdmin } = await import("@/lib/supabase");
  const { data, error } = await getSupabaseAdmin()
    .from("memories")
    .select("*")
    .eq("project_id", projectId)
    .order("importance", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(limit);

  if (error) {
    if (/memories|schema cache|relation.*does not exist/i.test(error.message)) {
      return [];
    }
    console.warn("[listProjectMemoriesForWorkflow]", error.message);
    return [];
  }
  return (data ?? []) as ProjectMemory[];
}

/** v5-2：工作流 prompt 注入 */
export function formatMemoriesForPrompt(memories: ProjectMemory[], limit = 5): string {
  const sorted = [...memories]
    .sort((a, b) => {
      if (b.importance !== a.importance) {
        return b.importance - a.importance;
      }
      return (
        new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      );
    })
    .slice(0, limit);

  if (!sorted.length) {
    return "";
  }
  return sorted
    .map(
      (m, i) =>
        `${i + 1}. [${m.memory_type}]（重要度 ${m.importance}） ${m.content.slice(0, 400)}`
    )
    .join("\n");
}
