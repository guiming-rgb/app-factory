const STATUS_MAP: Record<string, { label: string; className: string }> = {
  pending: { label: "等待生产", className: "bg-amber-50 text-amber-800 ring-amber-200/80" },
  running: { label: "生产中", className: "bg-sky-50 text-sky-700 ring-sky-200/80" },
  completed: { label: "已完成", className: "bg-emerald-50 text-emerald-700 ring-emerald-200/80" },
  failed: { label: "失败", className: "bg-red-50 text-red-700 ring-red-200/80" },
  queued: { label: "排队中", className: "bg-surface-subtle text-ink-secondary ring-line" }
};

export function ProjectStatusBadge({ status }: { status: string }) {
  const item = STATUS_MAP[status] ?? {
    label: status,
    className: "bg-surface-subtle text-ink-secondary ring-line"
  };
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium ring-1 ring-inset ${item.className}`}
    >
      {(status === "running" || status === "queued") && (
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
      )}
      {item.label}
    </span>
  );
}
