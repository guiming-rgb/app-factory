import { getSupabaseAdmin } from "@/lib/supabase";

/**
 * P3: 全局用量仪表盘 — 聚合查询
 */

export type DashboardStats = {
  totalProjects: number;
  totalLlmCalls: number;
  totalTokens: number;
  totalDurationMs: number;
  totalEstimatedCostUsd: number;
  averageCostPerLlmCallUsd: number;
  unpricedTokens: number;
  byAgent: Array<{
    agentCode: string;
    count: number;
    totalTokens: number;
    avgDurationMs: number;
  }>;
  byProject: Array<{
    projectId: string;
    title: string;
    totalTokens: number;
    callCount: number;
  }>;
  dailyTrends: Array<{
    date: string;
    totalTokens: number;
    callCount: number;
  }>;
  modelDistribution: Array<{
    modelName: string;
    count: number;
    totalTokens: number;
    estimatedCostUsd: number;
    priced: boolean;
  }>;
  /** P2: codegen 失败原因分析 */
  codegenFailures: Array<{
    category: string;
    count: number;
    percentage: number;
  }>;
};

type ModelPrice = { input: number; output: number };

function getModelPrices(): Record<string, ModelPrice> {
  try {
    const parsed = JSON.parse(
      process.env.MODEL_COSTS_USD_PER_MILLION_JSON || "{}",
    ) as Record<string, ModelPrice>;
    return Object.fromEntries(
      Object.entries(parsed).filter(
        ([, price]) =>
          Number.isFinite(price?.input)
          && Number.isFinite(price?.output)
          && price.input >= 0
          && price.output >= 0,
      ),
    );
  } catch {
    console.warn("[getGlobalUsageStats] MODEL_COSTS_USD_PER_MILLION_JSON 无效");
    return {};
  }
}

export async function getGlobalUsageStats(
  days = 30
): Promise<DashboardStats | null> {
  const supabase = getSupabaseAdmin();
  const safeDays = Math.min(365, Math.max(1, Math.floor(Number(days) || 30)));
  const sinceIso = new Date(Date.now() - safeDays * 86_400_000).toISOString();

  try {
    // 总项目数
    const { count: totalProjects } = await supabase
      .from("projects")
      .select("*", { count: "exact", head: true });

    // LLM 调用汇总（严格按 days 时间窗过滤）
    const { data: usageRows, error: usageError } = await supabase
      .from("usage_logs")
      .select(
        "id, agent_code, duration_ms, prompt_tokens, completion_tokens, total_tokens, model_name, created_at, project_id"
      )
      .eq("event_type", "llm_call")
      .gte("created_at", sinceIso)
      .order("created_at", { ascending: false })
      .limit(5000);

    if (usageError) {
      console.warn("[getGlobalUsageStats] usage_logs:", usageError.message);
      // 返回空统计
      return {
        totalProjects: totalProjects ?? 0,
        totalLlmCalls: 0,
        totalTokens: 0,
        totalDurationMs: 0,
        totalEstimatedCostUsd: 0,
        averageCostPerLlmCallUsd: 0,
        unpricedTokens: 0,
        byAgent: [],
        byProject: [],
        dailyTrends: [],
        modelDistribution: [],
        codegenFailures: [],
      };
    }

    const rows = (usageRows ?? []).map(
      (r: Record<string, unknown>) => ({
        agentCode: String(r.agent_code ?? ""),
        durationMs: Number(r.duration_ms ?? 0),
        totalTokens: Number(r.total_tokens ?? 0),
        promptTokens: Number(r.prompt_tokens ?? 0),
        completionTokens: Number(r.completion_tokens ?? 0),
        modelName: String(r.model_name ?? "unknown"),
        createdAt: String(r.created_at ?? ""),
        projectId: String(r.project_id ?? "")
      })
    );

    const totalLlmCalls = rows.length;
    const totalTokens = rows.reduce((s, r) => s + r.totalTokens, 0);
    const totalDurationMs = rows.reduce((s, r) => s + r.durationMs, 0);
    const modelPrices = getModelPrices();
    let totalEstimatedCostUsd = 0;
    let unpricedTokens = 0;

    // 按 Agent 汇总
    const agentMap = new Map<string, { count: number; totalTokens: number; totalDurationMs: number }>();
    const modelMap = new Map<string, {
      count: number;
      totalTokens: number;
      estimatedCostUsd: number;
      priced: boolean;
    }>();
    const projectMap = new Map<string, { totalTokens: number; callCount: number }>();
    const dailyMap = new Map<string, { totalTokens: number; callCount: number }>();

    for (const row of rows) {
      // Agent
      const ag = agentMap.get(row.agentCode) ?? { count: 0, totalTokens: 0, totalDurationMs: 0 };
      ag.count++;
      ag.totalTokens += row.totalTokens;
      ag.totalDurationMs += row.durationMs;
      agentMap.set(row.agentCode, ag);

      // Model
      const price = modelPrices[row.modelName] ?? modelPrices.default;
      const rowCost = price
        ? (
            row.promptTokens * price.input
            + row.completionTokens * price.output
          ) / 1_000_000
        : 0;
      if (price) totalEstimatedCostUsd += rowCost;
      else unpricedTokens += row.totalTokens;
      const md = modelMap.get(row.modelName) ?? {
        count: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        priced: Boolean(price),
      };
      md.count++;
      md.totalTokens += row.totalTokens;
      md.estimatedCostUsd += rowCost;
      md.priced = md.priced && Boolean(price);
      modelMap.set(row.modelName, md);

      // Project
      const pj = projectMap.get(row.projectId) ?? { totalTokens: 0, callCount: 0 };
      pj.totalTokens += row.totalTokens;
      pj.callCount++;
      projectMap.set(row.projectId, pj);

      // Daily trend
      const dateStr = row.createdAt.slice(0, 10);
      const dy = dailyMap.get(dateStr) ?? { totalTokens: 0, callCount: 0 };
      dy.totalTokens += row.totalTokens;
      dy.callCount++;
      dailyMap.set(dateStr, dy);
    }

    const byAgent = [...agentMap.entries()]
      .map(([agentCode, s]) => ({
        agentCode,
        count: s.count,
        totalTokens: s.totalTokens,
        avgDurationMs: Math.round(s.totalDurationMs / s.count)
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens);

    // 先按 Token 排好 Top 10，再精确反查这 10 个项目标题（避免 .limit(50) 截断真实 Top 项目）
    const topProjectEntries = [...projectMap.entries()]
      .filter(([projectId]) => projectId.length > 0)
      .sort((a, b) => b[1].totalTokens - a[1].totalTokens)
      .slice(0, 10);
    const topProjectIds = topProjectEntries.map(([projectId]) => projectId);

    const { data: projects } =
      topProjectIds.length > 0
        ? await supabase
            .from("projects")
            .select("id, title")
            .in("id", topProjectIds)
        : { data: [] };

    const titleById = new Map(
      (projects ?? []).map((p: { id: string; title: string }) => [p.id, p.title])
    );

    const byProject = topProjectEntries.map(([projectId, s]) => ({
      projectId,
      title: titleById.get(projectId) ?? "未知项目",
      totalTokens: s.totalTokens,
      callCount: s.callCount,
    }));

    const dailyTrends = [...dailyMap.entries()]
      .map(([date, s]) => ({ date, ...s }))
      .sort((a, b) => a.date.localeCompare(b.date));

    totalEstimatedCostUsd = Number(totalEstimatedCostUsd.toFixed(6));
    const modelDistribution = [...modelMap.entries()]
      .map(([modelName, s]) => ({
        modelName,
        ...s,
        estimatedCostUsd: Number(s.estimatedCostUsd.toFixed(6)),
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens);

    // P2: codegen 失败原因分析（同时间窗）
    const { data: failedRuns } = await supabase
      .from("codegen_runs")
      .select("metadata, log")
      .eq("status", "failed")
      .gte("created_at", sinceIso)
      .order("created_at", { ascending: false })
      .limit(200);
    const failureCategories = new Map<string, number>();
    for (const run of (failedRuns ?? [])) {
      const meta = run.metadata as Record<string, unknown> | null;
      const log = run.log as string | null;
      // 简单分类
      let cat = "unknown";
      const text = [log, meta?.analyzeReason, meta?.buildReason, meta?.specQualityWarnings].filter((x): x is string => typeof x === "string" && !!x).join(" ").toLowerCase();
      if (text.includes("spec") || text.includes("校验")) cat = "Spec 质量";
      else if (text.includes("analyze") || text.includes("dart")) cat = "Dart Analyze";
      else if (text.includes("compile") || text.includes("wcc") || text.includes("wcsc")) cat = "编译失败";
      else if (text.includes("timeout") || text.includes("超时")) cat = "超时";
      else if (text.includes("inngest") || text.includes("队列")) cat = "Inngest 队列";
      failureCategories.set(cat, (failureCategories.get(cat) ?? 0) + 1);
    }
    const total = (failedRuns ?? []).length;
    const codegenFailures = [...failureCategories.entries()]
      .map(([category, count]) => ({ category, count, percentage: total > 0 ? Math.round((count / total) * 100) : 0 }))
      .sort((a, b) => b.count - a.count);

    return {
      totalProjects: totalProjects ?? 0,
      totalLlmCalls,
      totalTokens,
      totalDurationMs,
      totalEstimatedCostUsd,
      averageCostPerLlmCallUsd:
        totalLlmCalls > 0
          ? Number((totalEstimatedCostUsd / totalLlmCalls).toFixed(6))
          : 0,
      unpricedTokens,
      byAgent,
      byProject,
      dailyTrends,
      modelDistribution,
      codegenFailures,
    };
  } catch (err) {
    console.error("[getGlobalUsageStats]", err);
    return null;
  }
}

export type AdminDashboardLoadResult =
  | { status: "unauthenticated" }
  | { status: "forbidden" }
  | { status: "ok"; stats: DashboardStats | null };

/**
 * `/dashboard` SSR 入口统一鉴权封装：必须通过平台管理员校验才查询全局用量统计，
 * 杜绝未登录或普通登录用户直访 SSR 路由读取全站租户数据（闭环 A-10）。
 */
export async function loadAdminDashboardStats(
  days = 30,
): Promise<AdminDashboardLoadResult> {
  const { requireAdmin } = await import("@/lib/auth/require-admin");
  const auth = await requireAdmin();
  if (!auth.ok) {
    return auth.response.status === 401
      ? { status: "unauthenticated" }
      : { status: "forbidden" };
  }
  const stats = await getGlobalUsageStats(days);
  return { status: "ok", stats };
}
