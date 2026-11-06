"use client";

import { useEffect, useMemo, useRef, useState } from "react";

type TabId = "overview" | "spec" | "code" | "agents" | "report";

const TAB_LABELS: Array<{ id: TabId; label: string }> = [
  { id: "overview", label: "概览" },
  { id: "spec", label: "应用蓝图" },
  { id: "code", label: "源码与构建" },
  { id: "agents", label: "AI 生产过程" },
  { id: "report", label: "方案报告" }
];

export function ProjectWorkspaceTabs({
  overview,
  spec,
  code,
  agents,
  report
}: {
  overview: React.ReactNode;
  spec?: React.ReactNode;
  code?: React.ReactNode;
  agents: React.ReactNode;
  report?: React.ReactNode;
}) {
  const panels = useMemo<Record<TabId, React.ReactNode | undefined>>(
    () => ({ overview, spec, code, agents, report }),
    [overview, spec, code, agents, report]
  );
  const available = useMemo(
    () => TAB_LABELS.filter(({ id }) => panels[id] !== undefined),
    [panels]
  );
  const [active, setActive] = useState<TabId>("overview");
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    const syncFromHash = () => {
      const next = window.location.hash.slice(1) as TabId;
      if (available.some(({ id }) => id === next)) setActive(next);
    };
    syncFromHash();
    window.addEventListener("hashchange", syncFromHash);
    return () => window.removeEventListener("hashchange", syncFromHash);
  }, [available]);

  function selectTab(id: TabId, focus = false) {
    setActive(id);
    window.history.replaceState(null, "", `#${id}`);
    if (focus) {
      const index = available.findIndex((tab) => tab.id === id);
      tabRefs.current[index]?.focus();
    }
  }

  function handleKeyDown(event: React.KeyboardEvent, index: number) {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const nextIndex =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? available.length - 1
          : (index + (event.key === "ArrowRight" ? 1 : -1) + available.length) %
            available.length;
    selectTab(available[nextIndex].id, true);
  }

  return (
    <div>
      <div
        role="tablist"
        aria-label="项目工作台分区"
        className="sticky top-16 z-10 -mx-1 mb-6 flex gap-1 overflow-x-auto border-b border-line bg-surface-canvas/95 px-1 py-1 backdrop-blur"
      >
        {available.map(({ id, label }, index) => (
          <button
            key={id}
            ref={(node) => {
              tabRefs.current[index] = node;
            }}
            id={`tab-${id}`}
            type="button"
            role="tab"
            aria-selected={active === id}
            aria-controls={`panel-${id}`}
            tabIndex={active === id ? 0 : -1}
            onClick={() => selectTab(id)}
            onKeyDown={(event) => handleKeyDown(event, index)}
            className={`relative shrink-0 rounded-lg px-4 py-2.5 text-sm font-medium transition-colors ${
              active === id
                ? "text-brand"
                : "text-ink-secondary hover:bg-surface-subtle hover:text-ink"
            }`}
          >
            {label}
            {active === id ? (
              <span className="absolute inset-x-2 -bottom-[5px] h-0.5 rounded-full bg-brand" />
            ) : null}
          </button>
        ))}
      </div>
      {available.map(({ id }) => (
        <section
          key={id}
          id={`panel-${id}`}
          role="tabpanel"
          aria-labelledby={`tab-${id}`}
          hidden={active !== id}
          tabIndex={0}
        >
          {panels[id]}
        </section>
      ))}
    </div>
  );
}
