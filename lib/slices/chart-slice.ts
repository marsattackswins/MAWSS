import { DEFAULT_SYMBOLS } from "@/lib/maws/universe";
import {
  chartSettingsFromVelaTheme,
  normalizeAppSettings,
  velaThemeNameFromAppSettings,
  THEME_OWNED_CHART_KEYS,
} from "@/lib/app-theme";
import { clampLayoutCount, layoutKey } from "@/lib/layouts";
import {
  createStudy,
  defaultStudies,
  ensurePaneStudies,
  studiesSignature,
  studiesTypeFlags,
  templateToStudies,
  cloneStudySettings,
  normalizeStudySettings,
} from "@/lib/studies";
import { isValidDrawing } from "@/lib/drawings";
import { cloneVisibility } from "@/lib/visibility";
import { uid } from "@/lib/trade-marks";
import { normalizeTimezone } from "@/lib/timezone";
import {
  DEFAULT_CHART_SETTINGS,
  DEFAULT_INDICATOR_SETTINGS,
  DEFAULT_LAYOUT_SYNC,
  normalizeBbSettings,
  normalizeEmaSettings,
  normalizeStochSettings,
  normalizeVwapSettings,
} from "@/types";
import type {
  ChartPaneState,
  ChartSettings,
  ChartTemplate,
  Drawing,
  IndicatorId,
  IndicatorInstance,
  IndicatorSettingsMap,
  IndicatorTemplate,
  LayoutCount,
  LayoutSync,
  AlertHit,
  PriceAlert,
  ReplayState,
  Timeframe,
  WorkspaceState,
} from "@/types";
import type { Store } from "@/lib/store";

/** Fired-alert history is a glance-back list, not a log: cap what the panel holds. */
const ALERT_HIT_LIMIT = 30;

export type ChartRange =
  | "1D"
  | "5D"
  | "1M"
  | "3M"
  | "6M"
  | "YTD"
  | "1Y"
  | "5Y"
  | "All";

export const MAIN_PRICE_PANE_ID = "main";

export type FocusedPane = {
  chartPaneId: string;
  paneId: string;
} | null;

export type ChartSliceState = WorkspaceState & {
  layoutSync: LayoutSync;
  range: ChartRange;
  indicatorSettingsId: string | null;
  indicatorsHidden: boolean;
  indicatorSettings: IndicatorSettingsMap;
  chartSettings: ChartSettings;
  alerts: PriceAlert[];
  /** Price alerts that fired this session — runtime-only, newest first. */
  alertHits: AlertHit[];
  maximizedPaneId: string | null;
  /** Temporary focus target within one chart; intentionally not persisted. */
  focusedPane: FocusedPane;
  /** Per-pane price auto-scale (A button). Persisted across refresh. */
  autoScaleByPane: Record<string, boolean>;
  /**
   * Relative heights of the main price pane + each study pane (LWC stretch factors).
   * Survives symbol/timeframe chart rebuilds.
   */
  paneStretchFactors: Record<
    string,
    { main: number; byStudyId: Record<string, number> }
  >;
  replay: ReplayState;
  replaySeeking: boolean;
  clipboardPrice: number | null;
  vertCursorLocked: boolean;
  lockedCursorTime: number | null;
  chartTemplates: ChartTemplate[];
  indicatorTemplates: IndicatorTemplate[];
  /** Last applied / matching indicator template for the active pane setup. */
  activeIndicatorTemplateId: string | null;
};

export type ChartSliceActions = {
  setLayout: (count: LayoutCount) => void;
  /**
   * Layout count + orientation in ONE store update (Vela's layout picker target) so
   * the workspace bridge applies exactly one `setLayout` — never a stale mid-state.
   */
  applyLayout: (count: LayoutCount, orientation: "h" | "v") => void;
  toggleOrientation: () => void;
  setLayoutTracks: (key: string, tracks: { cols: number[]; rows: number[] }) => void;
  setActivePane: (id: string) => void;
  setSymbol: (symbol: string, paneId?: string) => void;
  setTimeframe: (timeframe: Timeframe, paneId?: string) => void;
  /** Always adds a new study instance of this type. */
  addIndicator: (type: IndicatorId, paneId?: string) => void;
  /** Removes one study by instance id. */
  removeIndicator: (instanceId: string, paneId?: string) => void;
  /** Replaces the pane's persisted Vela-native indicator instances. */
  setPaneNatives: (
    paneId: string,
    natives:
      | Array<{
          type: string;
          inputs: Record<string, number | string | boolean>;
          props?: Record<string, number | string | boolean>;
          hidden?: boolean;
        }>
      | undefined,
  ) => void;
  /** Bridges the Vela cell's dehydrated state doc into the persisted store. */
  setPaneVelaState: (paneId: string, velaState: Record<string, unknown> | undefined) => void;
  /** Remember which chart template this pane last applied or saved. */
  setPaneActiveTemplate: (paneId: string, templateId: string | null) => void;
  /** Replaces a pane's drawings WHOLESALE — the drawings bridge's settle step
   *  (`lib/vela-drawings.ts`), which must mirror Vela's live set without the undo
   *  history entries the per-drawing actions record. */
  setPaneDrawings: (paneId: string, drawings: Drawing[]) => void;
  /** Clears every study on the pane. */
  clearIndicators: (paneId?: string) => void;
  setIndicatorsHidden: (value: boolean) => void;
  setIndicatorHidden: (instanceId: string, hidden: boolean, paneId?: string) => void;
  updateStudySettings: (
    instanceId: string,
    settings: IndicatorSettingsMap[IndicatorId],
    paneId?: string,
  ) => void;
  setRange: (range: ChartRange) => void;
  setIndicatorSettingsOpen: (instanceId: string | null) => void;
  setIndicatorSettings: (value: IndicatorSettingsMap) => void;
  patchIndicatorSettings: <K extends IndicatorId>(
    id: K,
    patch: Partial<IndicatorSettingsMap[K]>,
  ) => void;
  patchChartSettings: (patch: Partial<ChartSettings>) => void;
  addAlert: (alert: Omit<PriceAlert, "id">) => void;
  updateAlert: (id: string, patch: Partial<PriceAlert>) => void;
  toggleAlert: (id: string) => void;
  removeAlert: (id: string) => void;
  recordAlertHit: (hit: AlertHit) => void;
  setMaximizedPane: (id: string | null) => void;
  toggleFocusedPane: (chartPaneId: string, paneId: string) => void;
  clearFocusedPane: () => void;
  setPaneAutoScale: (paneId: string, on: boolean) => void;
  setPaneStretchFactors: (
    paneId: string,
    value: { main: number; byStudyId: Record<string, number> },
  ) => void;
  startReplay: (paneId: string, index: number, total: number, cursorTime?: number | null) => void;
  stopReplay: () => void;
  patchReplay: (patch: Partial<NonNullable<ReplayState>>) => void;
  setReplaySeeking: (value: boolean) => void;
  setClipboardPrice: (price: number | null) => void;
  setVertCursorLocked: (value: boolean) => void;
  setLockedCursorTime: (time: number | null) => void;
  saveChartTemplate: (name: string) => void;
  applyChartTemplate: (id: string) => void;
  saveIndicatorTemplate: (name: string) => void;
  applyIndicatorTemplate: (id: string) => void;
  toggleIndicatorTemplateFavorite: (id: string) => void;
  removeIndicatorTemplate: (id: string) => void;
  patchLayoutSync: (patch: Partial<LayoutSync>) => void;
};

export type ChartSlice = ChartSliceState & ChartSliceActions;

type RootSet = (
  partial: Partial<Store> | ((state: Store) => Partial<Store>),
) => void;
type RootGet = () => Store;

/**
 * Keep the last applied/saved/matched template sticky when studies diverge,
 * so the toolbar can keep showing its name + a Save action.
 * Only fall back to signature matching when there is no preferred id.
 */
function resolveActiveTemplateId(
  templates: IndicatorTemplate[],
  studies: IndicatorInstance[],
  preferredId: string | null,
): string | null {
  if (preferredId && templates.some((t) => t.id === preferredId)) {
    return preferredId;
  }
  const sig = studiesSignature(studies);
  return (
    templates.find((t) => studiesSignature(templateToStudies(t)) === sig)?.id ?? null
  );
}

/**
 * Pin the template that matches studies *before* an edit, then keep it sticky
 * after the edit (even though it no longer matches).
 */
function pinTemplateThroughEdit(
  templates: IndicatorTemplate[],
  studiesBefore: IndicatorInstance[],
  preferredId: string | null,
): string | null {
  return resolveActiveTemplateId(templates, studiesBefore, preferredId);
}

function createPane(index: number): ChartPaneState {
  return {
    id: `pane-${index}`,
    symbol: DEFAULT_SYMBOLS[index % DEFAULT_SYMBOLS.length],
    timeframe: "1D",
    studies: defaultStudies(),
    drawings: [],
  };
}

const defaultPanes = Array.from({ length: 12 }, (_, i) => createPane(i));

export function createChartSlice(set: RootSet, get: RootGet): ChartSlice {
  return {
    layoutCount: 1,
    orientation: "h",
    layoutTracks: {},
    layoutSync: { ...DEFAULT_LAYOUT_SYNC },
    activePaneId: "pane-0",
    panes: defaultPanes,
    range: "All",
    indicatorSettingsId: null,
    indicatorsHidden: false,
    indicatorSettings: { ...DEFAULT_INDICATOR_SETTINGS },
    chartSettings: DEFAULT_CHART_SETTINGS,
    alerts: [],
    alertHits: [],
    maximizedPaneId: null,
    focusedPane: null,
    autoScaleByPane: {},
    paneStretchFactors: {},
    replay: null,
    replaySeeking: false,
    clipboardPrice: null,
    vertCursorLocked: false,
    lockedCursorTime: null,
    chartTemplates: [
      {
        id: "hollow",
        name: "Hollow candles",
        settings: { ...DEFAULT_CHART_SETTINGS, candleStyle: "hollow" },
      },
      {
        id: "solid",
        name: "Solid candles",
        settings: { ...DEFAULT_CHART_SETTINGS, candleStyle: "solid" },
      },
      {
        id: "line",
        name: "Line",
        settings: { ...DEFAULT_CHART_SETTINGS, candleStyle: "line", grid: false },
      },
    ],
    indicatorTemplates: [],
    activeIndicatorTemplateId: null,

    setLayout: (rawCount) => {
      const count = clampLayoutCount(rawCount);
      const state = get();
      if (state.layoutCount === count) {
        // Re-selecting the active layout resets resized pane tracks to defaults.
        const key = layoutKey(count, state.orientation);
        if (!(key in state.layoutTracks)) return;
        const next = { ...state.layoutTracks };
        delete next[key];
        set({ layoutTracks: next });
        return;
      }
      set({ layoutCount: count });
    },
    applyLayout: (rawCount, orientation) => {
      const count = clampLayoutCount(rawCount);
      const state = get();
      // Re-picking the current target is a no-op (Vela's picker shows it checked).
      if (state.layoutCount === count && state.orientation === orientation) return;
      set({ layoutCount: count, orientation });
    },
    toggleOrientation: () =>
      set({ orientation: get().orientation === "h" ? "v" : "h" }),
    setLayoutTracks: (key, tracks) =>
      set({
        layoutTracks: { ...get().layoutTracks, [key]: tracks },
      }),
    setActivePane: (id) => {
      const pane = get().panes.find((p) => p.id === id);
      set({
        activePaneId: id,
        // Rematch from this pane's studies only — don't carry a sticky template
        // from another chart (e.g. MAWS on an empty multi-layout pane).
        activeIndicatorTemplateId: pane
          ? resolveActiveTemplateId(get().indicatorTemplates, pane.studies, null)
          : null,
      });
    },
    setSymbol: (symbol, paneId) => {
      const state = get();
      const id = paneId ?? state.activePaneId;
      const syncAll = state.layoutSync.symbol;
      const visible = new Set(
        state.panes.slice(0, state.layoutCount).map((p) => p.id),
      );
      const touched = state.panes
        .filter((p) => (syncAll && visible.has(p.id)) || p.id === id)
        .map((p) => p.id);
      const autoScaleByPane = { ...state.autoScaleByPane };
      for (const pid of touched) autoScaleByPane[pid] = true;
      set({
        panes: state.panes.map((p) =>
          (syncAll && visible.has(p.id)) || p.id === id ? { ...p, symbol } : p,
        ),
        autoScaleByPane,
        searchOpen: false,
      });
    },
    setTimeframe: (timeframe, paneId) => {
      const state = get();
      const id = paneId ?? state.activePaneId;
      const syncAll = state.layoutSync.interval;
      const visible = new Set(
        state.panes.slice(0, state.layoutCount).map((p) => p.id),
      );
      const touched = state.panes
        .filter((p) => (syncAll && visible.has(p.id)) || p.id === id)
        .map((p) => p.id);
      const autoScaleByPane = { ...state.autoScaleByPane };
      for (const pid of touched) autoScaleByPane[pid] = true;
      set({
        panes: state.panes.map((p) =>
          (syncAll && visible.has(p.id)) || p.id === id ? { ...p, timeframe } : p,
        ),
        autoScaleByPane,
      });
    },
    addIndicator: (type, paneId) => {
      const id = paneId ?? get().activePaneId;
      const defaults = get().indicatorSettings;
      const study = createStudy(type, defaults[type]);
      const before = get().panes.find((p) => p.id === id);
      const pinned = before
        ? pinTemplateThroughEdit(
            get().indicatorTemplates,
            before.studies,
            get().activeIndicatorTemplateId,
          )
        : get().activeIndicatorTemplateId;
      const panes = get().panes.map((p) =>
        p.id === id ? { ...p, studies: [...p.studies, study] } : p,
      );
      set({
        panes,
        activeIndicatorTemplateId: pinned,
      });
    },
    removeIndicator: (instanceId, paneId) => {
      const id = paneId ?? get().activePaneId;
      const before = get().panes.find((p) => p.id === id);
      const pinned = before
        ? pinTemplateThroughEdit(
            get().indicatorTemplates,
            before.studies,
            get().activeIndicatorTemplateId,
          )
        : get().activeIndicatorTemplateId;
      const panes = get().panes.map((p) =>
        p.id === id
          ? { ...p, studies: p.studies.filter((s) => s.id !== instanceId) }
          : p,
      );
      const openId = get().indicatorSettingsId;
      set({
        panes,
        indicatorSettingsId: openId === instanceId ? null : openId,
        activeIndicatorTemplateId: pinned,
      });
    },
    setPaneNatives: (paneId, natives) =>
      set({
        panes: get().panes.map((p) =>
          p.id === paneId ? { ...p, natives } : p,
        ),
      }),
    setPaneVelaState: (paneId, velaState) =>
      set({
        panes: get().panes.map((p) =>
          p.id === paneId && p.velaState !== velaState ? { ...p, velaState } : p,
        ),
      }),
    setPaneActiveTemplate: (paneId, templateId) =>
      set({
        panes: get().panes.map((p) =>
          p.id === paneId && (p.activeTemplateId ?? null) !== templateId
            ? { ...p, activeTemplateId: templateId ?? undefined }
            : p,
        ),
      }),
    setPaneDrawings: (paneId, drawings) =>
      set({
        panes: get().panes.map((p) =>
          p.id === paneId && p.drawings !== drawings ? { ...p, drawings } : p,
        ),
      }),
    clearIndicators: (paneId) => {
      const id = paneId ?? get().activePaneId;
      const before = get().panes.find((p) => p.id === id);
      const pinned = before
        ? pinTemplateThroughEdit(
            get().indicatorTemplates,
            before.studies,
            get().activeIndicatorTemplateId,
          )
        : get().activeIndicatorTemplateId;
      const panes = get().panes.map((p) => (p.id === id ? { ...p, studies: [] } : p));
      set({
        panes,
        indicatorSettingsId: null,
        activeIndicatorTemplateId: pinned,
      });
    },
    setIndicatorsHidden: (value) => set({ indicatorsHidden: value }),
    setIndicatorHidden: (instanceId, hidden, paneId) => {
      const id = paneId ?? get().activePaneId;
      const before = get().panes.find((p) => p.id === id);
      const pinned = before
        ? pinTemplateThroughEdit(
            get().indicatorTemplates,
            before.studies,
            get().activeIndicatorTemplateId,
          )
        : get().activeIndicatorTemplateId;
      set({
        activeIndicatorTemplateId: pinned,
        panes: get().panes.map((p) =>
          p.id === id
            ? {
                ...p,
                studies: p.studies.map((s) =>
                  s.id === instanceId ? { ...s, hidden } : s,
                ),
              }
            : p,
        ),
      });
    },
    updateStudySettings: (instanceId, settings, paneId) => {
      const panes = get().panes;
      let id = paneId ?? get().activePaneId;
      const onPane = panes.find((p) => p.id === id);
      if (!onPane?.studies.some((s) => s.id === instanceId)) {
        id =
          panes.find((p) => p.studies.some((s) => s.id === instanceId))?.id ?? id;
      }
      const before = panes.find((p) => p.id === id);
      const pinned = before
        ? pinTemplateThroughEdit(
            get().indicatorTemplates,
            before.studies,
            get().activeIndicatorTemplateId,
          )
        : get().activeIndicatorTemplateId;
      set({
        activeIndicatorTemplateId: pinned,
        panes: panes.map((p) => {
          if (p.id !== id) return p;
          return {
            ...p,
            studies: p.studies.map((s) => {
              if (s.id !== instanceId) return s;
              return {
                ...s,
                settings: normalizeStudySettings(s.type, settings as never),
              };
            }),
          };
        }),
      });
    },
    setRange: (range) => set({ range }),
    setIndicatorSettingsOpen: (id) =>
      set({ indicatorSettingsId: id, settingsOpen: false, drawingSettingsTarget: null, contextMenu: null }),
    setIndicatorSettings: (value) =>
      set({
        indicatorSettings: {
          vwap: normalizeVwapSettings(value.vwap),
          ema: normalizeEmaSettings({
            ...DEFAULT_INDICATOR_SETTINGS.ema,
            ...value.ema,
            visibility: cloneVisibility(
              value.ema?.visibility ?? DEFAULT_INDICATOR_SETTINGS.ema.visibility,
            ),
          }),
          bb: normalizeBbSettings(value.bb),
          rsi: {
            ...DEFAULT_INDICATOR_SETTINGS.rsi,
            ...value.rsi,
            visibility: cloneVisibility(value.rsi?.visibility),
          },
          stoch: normalizeStochSettings({
            ...DEFAULT_INDICATOR_SETTINGS.stoch,
            ...value.stoch,
            visibility: cloneVisibility(
              value.stoch?.visibility ?? DEFAULT_INDICATOR_SETTINGS.stoch.visibility,
            ),
          }),
          atr: {
            ...DEFAULT_INDICATOR_SETTINGS.atr,
            ...value.atr,
            visibility: cloneVisibility(value.atr?.visibility),
          },
          adx: {
            ...DEFAULT_INDICATOR_SETTINGS.adx,
            ...value.adx,
            visibility: cloneVisibility(value.adx?.visibility),
          },
        },
      }),
    patchIndicatorSettings: (id, patch) => {
      const prev = get().indicatorSettings[id];
      const base = DEFAULT_INDICATOR_SETTINGS[id];
      const next = { ...base, ...prev, ...patch } as IndicatorSettingsMap[typeof id];
      if (id === "vwap") {
        set({
          indicatorSettings: {
            ...get().indicatorSettings,
            vwap: normalizeVwapSettings(next as IndicatorSettingsMap["vwap"]),
          },
        });
        return;
      }
      if (id === "ema") {
        const ema = normalizeEmaSettings(next as IndicatorSettingsMap["ema"]);
        set({
          indicatorSettings: {
            ...get().indicatorSettings,
            ema,
          },
        });
        return;
      }
      if (id === "bb") {
        set({
          indicatorSettings: {
            ...get().indicatorSettings,
            bb: normalizeBbSettings(next as IndicatorSettingsMap["bb"]),
          },
        });
        return;
      }
      if (id === "stoch") {
        const stoch = normalizeStochSettings(next as IndicatorSettingsMap["stoch"]);
        set({
          indicatorSettings: {
            ...get().indicatorSettings,
            stoch,
          },
        });
        return;
      }
      set({
        indicatorSettings: {
          ...get().indicatorSettings,
          [id]: next,
        },
      });
    },
    patchChartSettings: (patch) =>
      set({ chartSettings: { ...DEFAULT_CHART_SETTINGS, ...get().chartSettings, ...patch } }),
    addAlert: (alert) =>
      set({
        alerts: [...get().alerts, { ...alert, id: uid() }],
      }),
    updateAlert: (id, patch) =>
      set({
        alerts: get().alerts.map((a) => (a.id === id ? { ...a, ...patch } : a)),
      }),
    toggleAlert: (id) =>
      set({
        alerts: get().alerts.map((a) =>
          a.id === id ? { ...a, enabled: !a.enabled } : a,
        ),
      }),
    removeAlert: (id) =>
      set({
        alerts: get().alerts.filter((a) => a.id !== id),
        // A removed alert's history would be orphaned rows in the panel.
        alertHits: get().alertHits.filter((h) => h.alertId !== id),
      }),
    recordAlertHit: (hit) =>
      set({ alertHits: [hit, ...get().alertHits].slice(0, ALERT_HIT_LIMIT) }),
    setMaximizedPane: (id) => set({ maximizedPaneId: id }),
    toggleFocusedPane: (chartPaneId, paneId) => {
      const current = get().focusedPane;
      set({
        focusedPane:
          current?.chartPaneId === chartPaneId && current.paneId === paneId
            ? null
            : { chartPaneId, paneId },
      });
    },
    clearFocusedPane: () => set({ focusedPane: null }),
    setPaneAutoScale: (paneId, on) =>
      set({
        autoScaleByPane: { ...get().autoScaleByPane, [paneId]: on },
      }),
    setPaneStretchFactors: (paneId, value) =>
      set({
        paneStretchFactors: { ...get().paneStretchFactors, [paneId]: value },
      }),
    startReplay: (paneId, index, total, cursorTime) =>
      set({
        replay: {
          paneId,
          index: Math.max(1, Math.min(index, total - 1)),
          total,
          playing: false,
          speed: 1,
          cursorTime: cursorTime ?? null,
          remaining: null,
        },
        replaySeeking: false,
      }),
    stopReplay: () => set({ replay: null, replaySeeking: false }),
    patchReplay: (patch) => {
      const cur = get().replay;
      if (!cur) return;
      set({ replay: { ...cur, ...patch } });
    },
    setReplaySeeking: (value) => set({ replaySeeking: value }),
    setClipboardPrice: (price) => set({ clipboardPrice: price }),
    setVertCursorLocked: (value) =>
      set({ vertCursorLocked: value, lockedCursorTime: value ? get().lockedCursorTime : null }),
    setLockedCursorTime: (time) => set({ lockedCursorTime: time }),
    saveChartTemplate: (name) =>
      set({
        chartTemplates: [
          ...get().chartTemplates,
          {
            id: Math.random().toString(36).slice(2, 8),
            name,
            settings: { ...get().chartSettings },
          },
        ],
      }),
    applyChartTemplate: (id) => {
      const tpl = get().chartTemplates.find((t) => t.id === id);
      if (!tpl) return;
      const current = get().chartSettings ?? DEFAULT_CHART_SETTINGS;
      // A template must not turn the host-owned highlight toggle on or off.
      set({
        chartSettings: {
          ...DEFAULT_CHART_SETTINGS,
          ...tpl.settings,
          indicatorCrosshairHighlight: current.indicatorCrosshairHighlight,
          indicatorCrosshairHighlightConfigured: current.indicatorCrosshairHighlightConfigured,
          indicatorCrosshairHighlightColor: current.indicatorCrosshairHighlightColor,
        },
      });
    },
    saveIndicatorTemplate: (name) => {
      const pane =
        get().panes.find((p) => p.id === get().activePaneId) ?? get().panes[0];
      if (!pane) return;
      const trimmed = name.trim();
      if (!trimmed) return;
      const now = Date.now();
      const snapshot = pane.studies.map((s) => ({
        type: s.type,
        settings: cloneStudySettings(s.type, s.settings as never),
        hidden: Boolean(s.hidden),
      }));
      const existing = get().indicatorTemplates.find(
        (t) => t.name.toLowerCase() === trimmed.toLowerCase(),
      );
      if (existing) {
        set({
          activeIndicatorTemplateId: existing.id,
          indicatorTemplates: get().indicatorTemplates.map((t) =>
            t.id === existing.id
              ? {
                  ...t,
                  name: trimmed,
                  studies: snapshot,
                  indicators: studiesTypeFlags(pane.studies),
                  lastUsedAt: now,
                }
              : t,
          ),
        });
        return;
      }
      const id = Math.random().toString(36).slice(2, 8);
      set({
        activeIndicatorTemplateId: id,
        indicatorTemplates: [
          {
            id,
            name: trimmed,
            studies: snapshot,
            indicators: studiesTypeFlags(pane.studies),
            lastUsedAt: now,
          },
          ...get().indicatorTemplates,
        ],
      });
    },
    applyIndicatorTemplate: (id) => {
      const tpl = get().indicatorTemplates.find((t) => t.id === id);
      if (!tpl) return;
      const paneId = get().activePaneId;
      const defaults = get().indicatorSettings;
      set({
        activeIndicatorTemplateId: id,
        panes: get().panes.map((p) =>
          p.id === paneId
            ? {
                ...p,
                studies: templateToStudies(tpl, defaults),
              }
            : p,
        ),
        indicatorTemplates: get().indicatorTemplates.map((t) =>
          t.id === id ? { ...t, lastUsedAt: Date.now() } : t,
        ),
      });
    },
    toggleIndicatorTemplateFavorite: (id) =>
      set({
        indicatorTemplates: get().indicatorTemplates.map((t) =>
          t.id === id ? { ...t, favorite: !t.favorite } : t,
        ),
      }),
    removeIndicatorTemplate: (id) =>
      set({
        activeIndicatorTemplateId:
          get().activeIndicatorTemplateId === id ? null : get().activeIndicatorTemplateId,
        indicatorTemplates: get().indicatorTemplates.filter((t) => t.id !== id),
      }),
    patchLayoutSync: (patch) => {
      const state = get();
      const layoutSync = { ...state.layoutSync, ...patch };
      let panes = state.panes;
      if (patch.symbol === true || patch.interval === true) {
        const active = panes.find((p) => p.id === state.activePaneId) ?? panes[0];
        const visible = new Set(panes.slice(0, state.layoutCount).map((p) => p.id));
        if (active) {
          panes = panes.map((p) => {
            if (!visible.has(p.id)) return p;
            return {
              ...p,
              symbol: patch.symbol === true ? active.symbol : p.symbol,
              timeframe: patch.interval === true ? active.timeframe : p.timeframe,
            };
          });
        }
      }
      set({ layoutSync, panes });
    },
  };
}

/** Study types that moved to Vela-native indicators — dropped on hydrate. */
const LEGACY_STUDY_TYPES = new Set<string>(["volume", "pmo", "ob"]);

const VELA_THEME_NAMES = ["black", "dark", "classic", "light", "gruvbox"] as const;

function sameColor(a: unknown, b: unknown): boolean {
  return String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
}

/** Re-derive only the theme-owned chart colors that still carry a known palette.
 *  A hand-picked color matches no candidate and survives; a stale muted/classic/
 *  light/gruvbox/legacy value is replaced even when sibling colors were customized. */
function themeManagedChartPatch(
  settings: ChartSettings,
  themed: Partial<ChartSettings>,
): Partial<ChartSettings> {
  const candidates: Array<Partial<ChartSettings>> = [
    ...VELA_THEME_NAMES.map((name) => chartSettingsFromVelaTheme(name)),
    DEFAULT_CHART_SETTINGS,
  ];
  const patch: Partial<ChartSettings> = {};
  for (const key of THEME_OWNED_CHART_KEYS) {
    const next = themed[key];
    if (typeof next !== "string" || next === "") continue;
    const current = settings[key];
    const managed = candidates.some((candidate) => sameColor(candidate[key], current));
    if (managed && !sameColor(next, current)) {
      (patch as Record<string, unknown>)[key] = next;
    }
  }
  return patch;
}

/** Chart-owned rehydration normalizations for persisted workspace state. */
export function normalizeChartRehydrate(state: Store): void {
  state.chartSettings = {
    ...DEFAULT_CHART_SETTINGS,
    ...state.chartSettings,
    timezone: normalizeTimezone(state.chartSettings?.timezone),
  };
  // Prefer the current default scale label size over the prior 14px default.
  if (state.chartSettings.scaleFontSize === 14) {
    state.chartSettings.scaleFontSize = 12;
  }
  const appTheme = velaThemeNameFromAppSettings(normalizeAppSettings(state.appSettings));
  const themed = chartSettingsFromVelaTheme(appTheme);
  // Guard against a resolver that didn't produce concrete colors (test stubs
  // for `resolveTheme`): writing undefined over the defaults would be worse
  // than keeping the persisted palette.
  const usableTheme = Object.values(themed).every(
    (v) => typeof v === "string" && v !== "",
  );
  if (usableTheme) {
    const patch = themeManagedChartPatch(state.chartSettings, themed);
    if (Object.keys(patch).length > 0) {
      state.chartSettings = { ...state.chartSettings, ...patch };
    }
  }
  state.layoutSync = { ...DEFAULT_LAYOUT_SYNC, ...state.layoutSync };
  // A workspace saved before the pane cap (or by a plugin) must open inside it.
  state.layoutCount = clampLayoutCount(state.layoutCount ?? 1);
  state.layoutTracks = state.layoutTracks ?? {};
  state.autoScaleByPane = state.autoScaleByPane ?? {};
  state.paneStretchFactors = state.paneStretchFactors ?? {};
  const rename = (sym: string) => (sym === "MATICUSDT" ? "POLUSDT" : sym);
  state.panes = (state.panes ?? [])
    .map((p) => ({ ...p, symbol: rename(p.symbol) }))
    .map((p) => (/^EURUSD$/i.test(p.symbol) ? { ...p, symbol: "BTCUSDT" } : p));
  // A workspace saved by an older layout (or a plugin) can point `activePaneId` at a
  // pane that no longer exists — every active-pane edit then targets nothing, so the
  // chart never changes. Re-seat it on the first pane.
  if (!state.panes.some((p) => p.id === state.activePaneId)) {
    state.activePaneId = state.panes[0]?.id ?? "pane-0";
  }
  state.indicatorsHidden = state.indicatorsHidden === true;
  state.indicatorSettings = {
    vwap: normalizeVwapSettings(state.indicatorSettings?.vwap),
    ema: normalizeEmaSettings(state.indicatorSettings?.ema),
    bb: normalizeBbSettings(state.indicatorSettings?.bb),
    rsi: {
      ...DEFAULT_INDICATOR_SETTINGS.rsi,
      ...state.indicatorSettings?.rsi,
      visibility: cloneVisibility(state.indicatorSettings?.rsi?.visibility),
    },
    stoch: normalizeStochSettings(state.indicatorSettings?.stoch),
    atr: {
      ...DEFAULT_INDICATOR_SETTINGS.atr,
      ...state.indicatorSettings?.atr,
      visibility: cloneVisibility(state.indicatorSettings?.atr?.visibility),
    },
    adx: {
      ...DEFAULT_INDICATOR_SETTINGS.adx,
      ...state.indicatorSettings?.adx,
      visibility: cloneVisibility(state.indicatorSettings?.adx?.visibility),
    },
  };
  state.indicatorSettingsId = null;
  const seededIds = new Set(["vol-based", "momentum", "swing"]);
  state.indicatorTemplates = (state.indicatorTemplates ?? []).filter(
    (t) => !seededIds.has(t.id),
  );
  state.panes = state.panes.map((p) => {
    const studies = ensurePaneStudies(p, state.indicatorSettings).filter(
      // Volume / PMO / Order Blocks moved to Vela-native indicators added from
      // the Indicators menu — drop the legacy MAWS studies on hydrate.
      (s) => !LEGACY_STUDY_TYPES.has(s.type as string),
    );
    return {
      ...p,
      studies,
      indicators: undefined,
      hiddenIndicators: undefined,
      drawings: p.drawings.filter(isValidDrawing).map((d) => ({
        ...d,
        visibility: cloneVisibility(d.visibility),
        lineWidth: d.lineWidth ?? 2,
        lineStyle: d.lineStyle ?? "solid",
        extend: d.extend ?? "none",
      })),
    };
  });
  // Vela cell-state bridge: the pre-mount seed map (panesVelaState) merges INTO
  // the panes so a fresh mount can rehydrate its cell; a pane's own velaState
  // keeps whatever the bridge wrote last session.
  const seedVela = (state as { panesVelaState?: Record<string, Record<string, unknown>> }).panesVelaState;
  if (seedVela && typeof seedVela === "object") {
    for (const p of state.panes) {
      const cs = seedVela[p.id];
      if (cs && typeof cs === "object" && p.velaState == null) p.velaState = cs;
    }
  }
  delete (state as { panesVelaState?: unknown }).panesVelaState;
  state.indicatorTemplates = (state.indicatorTemplates ?? []).map((t) => ({
    ...t,
    studies: templateToStudies(t, state.indicatorSettings).filter(
      (s) => !LEGACY_STUDY_TYPES.has(s.type as string),
    )
      .map((s) => ({
        type: s.type,
        settings: s.settings,
        hidden: s.hidden,
      })),
  }));
  const pane =
    state.panes.find((p) => p.id === state.activePaneId) ?? state.panes[0];
  if (pane) {
    state.activeIndicatorTemplateId = resolveActiveTemplateId(
      state.indicatorTemplates,
      pane.studies,
      null,
    );
  }
}
