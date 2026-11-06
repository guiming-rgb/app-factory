"use client";

import { useMemo } from "react";
import type { AppSpec as CoreAppSpec } from "@/lib/app-spec/types";
import { generateSpecPreviewHtml } from "@/lib/codegen/preview-html";
import { SpecVersionPanel } from "./SpecVersionPanel";
import { useSpecEditor } from "./SpecEditorPanel/useSpecEditor";
import { SpecInfoBar } from "./SpecEditorPanel/SpecInfoBar";
import { SpecBasicInfo } from "./SpecEditorPanel/SpecBasicInfo";
import { SpecSectionList } from "./SpecEditorPanel/SpecSectionList";
import { SpecActionBar } from "./SpecEditorPanel/SpecActionBar";

export type { AppSpec } from "./SpecEditorPanel/useSpecEditor";

export function SpecEditorPanel({ projectId, embedded = false }: {
  projectId: string;
  embedded?: boolean;
}) {
  const {
    spec, source, hasOverride, editing, saving, resetting, error, successMsg,
    expandedSection, setExpandedSection,
    startEditing, cancelEditing, handleSave, handleReset,
    updateScreen, addScreen, removeScreen,
    addEntity, removeEntity, updateEntityName,
    addEntityField, updateEntityField, removeEntityField,
    updateTab, fetchSpec
  } = useSpecEditor(projectId);
  const previewHtml = useMemo(
    () => spec ? generateSpecPreviewHtml(spec as unknown as CoreAppSpec) : "",
    [spec],
  );

  const shellClass = embedded ? "" : "rounded-xl border border-violet-200 bg-violet-50/60 p-4";

  return (
    <div className={shellClass}>
      <SpecInfoBar source={source} hasOverride={hasOverride} />
      <SpecVersionPanel projectId={projectId} currentSpec={spec as Record<string, unknown> | null} onRestore={fetchSpec} />
      {error && <p className="mt-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{error}</p>}
      {successMsg && <p className="mt-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-700">{successMsg}</p>}
      {!spec ? (
        <p className="mt-3 text-xs text-violet-500">正在准备应用蓝图…</p>
      ) : (
        <>
          <SpecBasicInfo spec={spec} />
          <div className="mt-5 grid gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
            <section>
              <h3 className="text-sm font-semibold text-ink">即时页面预览</h3>
              <p className="mt-1 text-xs text-ink-muted">编辑页面或导航时，预览会立即更新。</p>
              <iframe
                title="应用蓝图即时预览"
                srcDoc={previewHtml}
                sandbox="allow-scripts"
                className="mt-3 h-[560px] w-full rounded-xl border border-line bg-white"
              />
            </section>
            <section className="rounded-xl border border-line bg-surface-canvas p-4">
              <h3 className="text-sm font-semibold text-ink">计划交付清单</h3>
              <p className="mt-1 text-xs leading-5 text-ink-muted">这里是生产目标，不代表已经完成；生成后以真实构建状态为准。</p>
              <h4 className="mt-4 text-xs font-semibold text-ink-secondary">计划产物</h4>
              <ul className="mt-2 space-y-1.5 text-xs text-ink-secondary">
                {(spec.delivery?.requiredArtifacts ?? ["source", "preview"]).map((item) => (
                  <li key={item}>计划 · {item}</li>
                ))}
              </ul>
              <h4 className="mt-4 text-xs font-semibold text-ink-secondary">验收条件</h4>
              <ul className="mt-2 space-y-1.5 text-xs leading-5 text-ink-secondary">
                {(spec.delivery?.acceptanceCriteria ?? ["主要页面可访问"]).map((item) => (
                  <li key={item}>• {item}</li>
                ))}
              </ul>
              <h4 className="mt-4 text-xs font-semibold text-ink-secondary">质量门禁</h4>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {(spec.delivery?.qualityGates ?? ["schema", "security"]).map((item) => (
                  <span key={item} className="rounded-full bg-violet-100 px-2 py-1 text-[11px] font-medium text-violet-700">{item}</span>
                ))}
              </div>
            </section>
          </div>
          <SpecSectionList spec={spec} editing={editing} expandedSection={expandedSection} setExpandedSection={setExpandedSection}
            addScreen={addScreen} removeScreen={removeScreen} updateScreen={updateScreen}
            addEntity={addEntity} removeEntity={removeEntity} updateEntityName={updateEntityName}
            addEntityField={addEntityField} updateEntityField={updateEntityField} removeEntityField={removeEntityField}
            updateTab={updateTab} />
          <SpecActionBar editing={editing} saving={saving} resetting={resetting} hasOverride={hasOverride}
            startEditing={startEditing} handleSave={handleSave} cancelEditing={cancelEditing} handleReset={handleReset} />
        </>
      )}
    </div>
  );
}
