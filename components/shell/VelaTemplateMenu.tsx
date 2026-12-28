"use client";

/**
 * VelaTemplateMenu.tsx — the top-bar chart-template switcher, built on Vela's
 * OWN template core (lib/vela-templates.ts): each template includes renderer
 * config and the pane's indicator set.
 *
 * The menu also shows the pane's ACTIVE template and whether the chart has
 * drifted from it (a "modified" dot), and offers Update / Restore previous
 * version / auto-update. The active template id lives in the pane state, so it
 * survives reload.
 *
 * Visual language matches the TopBar's other dropdowns (`menu` rows, token
 * colors) so it reads as native chart chrome.
 */

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ChevronDown, FolderOpen, Star, Trash2 } from "lucide-react";
import {
  applyTemplate,
  getTemplates,
  hasPreviousVersion,
  isTemplateModified,
  removeTemplate,
  restorePreviousVersion,
  saveTemplate,
  setTemplateAutoUpdate,
  startTemplateAutoUpdate,
  subscribeTemplates,
  templateIndicatorSummary,
  templateNeedsAttention,
  toggleTemplateFavorite,
  updateTemplate,
  type VelaChartTemplate,
} from "@/lib/vela-templates";
import { forEachChart } from "@/lib/chart-registry";
import { useAppStore } from "@/lib/store";
import type { ChartPaneState } from "@/types";

const EMPTY: readonly VelaChartTemplate[] = [];
const EMPTY_PANES: readonly ChartPaneState[] = [];
function getServerTemplates(): readonly VelaChartTemplate[] {
  return EMPTY;
}
function getServerPanes(): readonly ChartPaneState[] {
  return EMPTY_PANES;
}
function getServerPaneId(): string {
  return "";
}

export function VelaTemplateMenu() {
  const templates = useSyncExternalStore(subscribeTemplates, getTemplates, getServerTemplates);
  const panes = useSyncExternalStore(
    useAppStore.subscribe,
    () => useAppStore.getState().panes,
    getServerPanes,
  );
  const paneId = useSyncExternalStore(
    useAppStore.subscribe,
    () => useAppStore.getState().activePaneId,
    getServerPaneId,
  );
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  // One store watcher for the whole shell: writes an active template after a
  // burst of edits when that template has auto-update ON.
  useEffect(() => startTemplateAutoUpdate(), []);

  const pane = panes.find((entry) => entry.id === paneId);
  const activeTemplate = pane?.activeTemplateId
    ? templates.find((tpl) => tpl.id === pane.activeTemplateId)
    : undefined;
  const modified = activeTemplate ? isTemplateModified(paneId, activeTemplate.id) : false;

  const sortedTemplates = [...templates].sort(
    (a, b) => Number(Boolean(b.favorite)) - Number(Boolean(a.favorite)),
  );
  const defaultTemplate = templates.find(
    (template) => template.name.trim().toLowerCase() === "maws",
  );

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as HTMLElement)) setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);

  const save = () => {
    const name = window.prompt("Name this chart template", activeTemplate?.name ?? "My template");
    if (!name?.trim()) return;
    if (!saveTemplate(name.trim())) {
      window.alert("Could not save the chart template. Make sure a chart is open and browser storage is available.");
      return;
    }
    setOpen(false);
  };

  /** Apply chart styling and the saved indicator set to every open chart. */
  const applyToAll = (id: string) => {
    let applied = true;
    forEachChart((pid) => {
      if (!applyTemplate(id, pid)) applied = false;
    });
    if (!applied) {
      window.alert("Could not apply the chart template to every open chart.");
      return;
    }
    setOpen(false);
  };

  const updateActive = () => {
    if (!activeTemplate) return;
    if (templateNeedsAttention(activeTemplate)) {
      const overwrite = window.confirm(
        `"${activeTemplate.name}" had problems when it was loaded. Overwrite it with the current chart settings?`,
      );
      if (!overwrite) return;
    }
    if (!updateTemplate(activeTemplate.id, paneId)) {
      window.alert("Could not update the chart template. Make sure a chart is open and browser storage is available.");
    }
  };

  const restoreActive = () => {
    if (!activeTemplate) return;
    const restore = window.confirm(
      `Replace "${activeTemplate.name}" with its previous version?`,
    );
    if (!restore) return;
    if (!restorePreviousVersion(activeTemplate.id)) {
      window.alert("Could not restore the previous template version.");
    }
  };

  const toggleAutoUpdate = (enabled: boolean) => {
    if (!activeTemplate) return;
    if (!setTemplateAutoUpdate(activeTemplate.id, enabled)) {
      window.alert("Could not change the auto-update setting. Make sure browser storage is available.");
    }
  };

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        title={modified ? "Chart template (modified)" : "Chart templates"}
        aria-label="Chart templates"
        aria-expanded={open}
        role="button"
        data-template-trigger
        onClick={() => setOpen(!open)}
        className={`toolbar-btn gap-1 px-2 text-[length:var(--app-fs-12)] ${open ? "is-active" : ""}`}
      >
        <TemplateGlyph />
        <span className="max-w-[140px] truncate">
          {activeTemplate?.name ?? defaultTemplate?.name ?? "Template"}
        </span>
        {modified ? (
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--app-warn)]"
            aria-label="Template modified"
          />
        ) : null}
        <ChevronDown size={11} className="text-inherit" />
      </button>
      {open && (
        <div className="menu right-0 left-auto w-[320px]" data-dropdown-open>
          <button type="button" className="menu-row w-full" onClick={save}>
            <SaveGlyph />
            Save current…
          </button>
          {activeTemplate ? (
            <div className="border-t border-(--app-border) px-3 py-2">
              <div className="text-[length:var(--app-fs-11)] leading-[var(--app-lh-15)] text-(--app-muted)">
                Template:{" "}
                <span className="font-semibold text-(--app-text)">{activeTemplate.name}</span>
                {modified ? " · modified" : ""}
              </div>
              {modified ? (
                <button type="button" className="menu-row mt-1 w-full" onClick={updateActive}>
                  Update template
                </button>
              ) : null}
              {hasPreviousVersion(activeTemplate.id) ? (
                <button type="button" className="menu-row mt-1 w-full" onClick={restoreActive}>
                  Restore previous version
                </button>
              ) : null}
              <label className="mt-1 flex items-center gap-2 px-2 py-1 text-[length:var(--app-fs-12)] text-(--app-text)">
                <input
                  type="checkbox"
                  checked={Boolean(activeTemplate.autoUpdate)}
                  onChange={(event) => toggleAutoUpdate(event.target.checked)}
                />
                Auto-update after changes
              </label>
            </div>
          ) : null}
          {templates.length > 0 ? (
            <>
              <div className="my-1 border-t border-(--app-border)" />
              <div className="menu-section-title">CHART TEMPLATES</div>
              <MaxScroll>
                {sortedTemplates.map((tpl) => (
                  <div key={tpl.id} className="flex items-center gap-1 px-2 hover:bg-(--app-hover)">
                    <button
                      type="button"
                      className="min-w-0 flex-1 py-2 text-left"
                      onClick={() => {
                        if (!applyTemplate(tpl.id)) {
                          window.alert("Could not apply the chart template. Make sure a chart is open.");
                          return;
                        }
                        setOpen(false);
                      }}
                    >
                      <div
                        className={`truncate text-[length:var(--app-fs-13)] font-semibold ${
                          activeTemplate?.id === tpl.id ? "text-(--app-text)" : "text-(--app-text)"
                        }`}
                      >
                        {tpl.name}
                      </div>
                      <div className="mt-1 line-clamp-2 text-[length:var(--app-fs-11)] leading-[var(--app-lh-15)] text-(--app-muted)">
                        {templateIndicatorSummary(tpl)}
                      </div>
                      {(tpl.readOnly || tpl.issues?.length || tpl.unsupportedIndicators?.length) ? (
                        <div
                          className="mt-0.5 text-[length:var(--app-fs-10)] font-semibold uppercase tracking-wide text-[var(--app-warn)]"
                          title={[
                            ...(tpl.readOnly
                              ? ["Saved by a newer version of MAWS. This build will not overwrite it."]
                              : []),
                            ...(tpl.issues ?? []),
                            ...(tpl.unsupportedIndicators?.length
                              ? [`Cannot apply: ${tpl.unsupportedIndicators.join(", ")}`]
                              : []),
                          ].join("\n")}
                        >
                          {tpl.readOnly ? "Read only" : "Needs attention"}
                        </div>
                      ) : null}
                    </button>
                    <button
                      type="button"
                      title={tpl.favorite ? "Remove from favorites" : "Add to favorites"}
                      aria-label={tpl.favorite ? `Remove ${tpl.name} from favorites` : `Add ${tpl.name} to favorites`}
                      aria-pressed={Boolean(tpl.favorite)}
                      className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-[4px] hover:bg-(--app-hover) ${
                        tpl.favorite ? "text-[var(--app-warn)]" : "text-(--app-muted) hover:text-(--app-text)"
                      }`}
                      onClick={() => {
                        if (!toggleTemplateFavorite(tpl.id)) {
                          window.alert("Could not update the chart template favorite. Make sure browser storage is available.");
                        }
                      }}
                    >
                      <Star size={14} strokeWidth={1.6} fill={tpl.favorite ? "currentColor" : "none"} />
                    </button>
                    <button
                      type="button"
                      title="Apply to all charts"
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[4px] text-(--app-muted) hover:bg-(--app-hover) hover:text-(--app-text)"
                      onClick={() => applyToAll(tpl.id)}
                    >
                      <FolderOpen size={14} strokeWidth={1.6} />
                    </button>
                    <button
                      type="button"
                      title="Delete template"
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[4px] text-(--app-muted) hover:bg-(--app-hover) hover:text-[var(--app-down)]"
                      onClick={() => removeTemplate(tpl.id)}
                    >
                      <Trash2 size={14} strokeWidth={1.6} />
                    </button>
                  </div>
                ))}
              </MaxScroll>
            </>
          ) : (
            <div className="border-t border-(--app-border) px-3 py-3 text-[length:var(--app-fs-12)] leading-[var(--app-lh-16)] text-(--app-muted)">
              No chart templates yet. Configure chart styling and indicators, then save
              a snapshot to apply them to any pane or symbol.
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Cap tall lists so the menu never runs off the viewport. */
function MaxScroll({ children }: { children: React.ReactNode }) {
  return <div className="max-h-[50vh] overflow-y-auto">{children}</div>;
}

function TemplateGlyph() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
      <rect x="2" y="2" width="12" height="12" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
      <path d="M2 6.5h12M6.5 6.5v7.5" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  );
}

function SaveGlyph() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
      <path
        d="M3 2.5h8L13.5 5v8.5h-10.5V2.5Z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <path d="M5.5 2.5v3.5h4V2.5M5.5 13v-3.5h5V13" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  );
}
