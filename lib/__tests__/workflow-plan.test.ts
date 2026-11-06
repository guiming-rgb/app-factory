import { describe, expect, it, vi, beforeEach } from "vitest";

const mockFrom = vi.fn();

vi.mock("@/lib/supabase", () => ({
  getSupabaseAdmin: () => ({
    from: mockFrom,
  }),
}));

vi.mock("@/lib/agents", () => ({
  filterAgentsForApp: () => [
    { code: "ceo", name: "CEO" },
    { code: "product_manager", name: "PM" },
  ],
  getAgentConfig: (code: string) => ({ code, name: code }),
}));

describe("getProjectWorkflowPlan", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("completed 项目应 skip", async () => {
    mockFrom.mockReturnValue({
      select: () => ({
        eq: () => ({
          single: () =>
            Promise.resolve({
              data: { id: "p1", status: "completed", idea: "test" },
              error: null,
            }),
        }),
      }),
    });

    const { getProjectWorkflowPlan } = await import("@/lib/workflow");
    const plan = await getProjectWorkflowPlan("p1");
    expect(plan).toEqual({
      action: "skip",
      reason: "项目已完成，跳过重复执行（幂等）",
    });
  });

  it("running 项目应返回 agent 列表", async () => {
    mockFrom.mockReturnValue({
      select: () => ({
        eq: () => ({
          single: () =>
            Promise.resolve({
              data: { id: "p1", status: "running", idea: "二手平台" },
              error: null,
            }),
        }),
      }),
    });

    const { getProjectWorkflowPlan } = await import("@/lib/workflow");
    const plan = await getProjectWorkflowPlan("p1");
    expect(plan).toEqual({
      action: "run",
      phase0: "research",
      agentCodes: ["ceo", "product_manager"],
    });
  });
});

describe("finalizeProjectWorkflow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("预期 Agent 输出不齐时不得标记 completed", async () => {
    let projectRead = 0;
    let agentRead = 0;
    const query = (result: { data: unknown; error: unknown }) => {
      const builder: Record<string, unknown> = {};
      builder.select = () => builder;
      builder.eq = () => builder;
      builder.order = () => builder;
      builder.limit = () => builder;
      builder.single = () => Promise.resolve(result);
      builder.maybeSingle = () => Promise.resolve(result);
      return builder;
    };

    mockFrom.mockImplementation((table: string) => {
      if (table === "projects") {
        projectRead += 1;
        return query({
          data: projectRead === 1
            ? { id: "p1", status: "running", idea: "test" }
            : { title: "项目", idea: "test", status: "running" },
          error: null,
        });
      }
      agentRead += 1;
      return query({
        data: agentRead === 1
          ? { agent_name: "CEO", output: "完整输出" }
          : null,
        error: null,
      });
    });

    const { finalizeProjectWorkflow } = await import("@/lib/workflow");
    await expect(finalizeProjectWorkflow("p1")).rejects.toThrow(
      "Agent 输出不完整：预期 2 个，实际 1 个",
    );
  });

  it("Agent 输出查询错误向上传播", async () => {
    let projectRead = 0;
    const query = (result: { data: unknown; error: unknown }) => {
      const builder: Record<string, unknown> = {};
      builder.select = () => builder;
      builder.eq = () => builder;
      builder.order = () => builder;
      builder.limit = () => builder;
      builder.single = () => Promise.resolve(result);
      builder.maybeSingle = () => Promise.resolve(result);
      return builder;
    };

    mockFrom.mockImplementation((table: string) => {
      if (table === "projects") {
        projectRead += 1;
        return query({
          data: projectRead === 1
            ? { id: "p1", status: "running", idea: "test" }
            : { title: "项目", idea: "test", status: "running" },
          error: null,
        });
      }
      return query({
        data: null,
        error: { message: "database unavailable" },
      });
    });

    const { finalizeProjectWorkflow } = await import("@/lib/workflow");
    await expect(finalizeProjectWorkflow("p1")).rejects.toThrow(
      "读取 Agent ceo 输出失败：database unavailable",
    );
  });
});
