export function harmonyPageComponentName(screenId: string, index: number): string {
  if (index === 0) return "Index";
  const parts = screenId.split(/[^a-z0-9]+/i).filter(Boolean);
  const pascal = parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase()).join("");
  return pascal || `Page${index}`;
}
