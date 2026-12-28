import { useSyncExternalStore } from "react";
import { workspacePartialize, useAppStore, type Store } from "@/lib/store";
import { DEFAULT_CHART_SETTINGS } from "@/types";

const WORKSPACES_KEY = "maws.workspaces.v1";
const WORKSPACES_VERSION = 1 as const;

type PersistedWorkspace = Omit<ReturnType<typeof workspacePartialize>, "appSettings">;

export type WorkspaceRecord = {
  id: string;
  name: string;
  snapshot: PersistedWorkspace;
};

export type WorkspaceDocument = {
  version: typeof WORKSPACES_VERSION;
  activeId: string;
  items: WorkspaceRecord[];
};

const listeners = new Set<() => void>();
let documentCache: WorkspaceDocument = {
  version: WORKSPACES_VERSION,
  activeId: "workspace-1",
  items: [],
};
let loaded = false;
let saveTimer: number | null = null;
let autosaveStarted = false;
let stopAutosave: (() => void) | null = null;

const WORKSPACE_FIELDS: Array<keyof Store> = [
  "layoutCount", "orientation", "layoutTracks", "layoutSync", "activePaneId", "panes",
  "watchlist", "watchlistGroups", "drawingTool", "stayInDrawingMode", "magnet",
  "drawingsHidden", "indicatorsHidden", "rightOpen", "rightPanelOpen",
  "bottomOpen", "bottomTab", "journalOverlayOpen", "rightDock", "rightDockOrder",
  "rightWidth", "calendarNewsSplit", "bottomHeight", "range", "watchlistCollapsed",
  "watchlistGroupCollapsed", "detailsCollapsed", "newsCollapsed", "performanceCollapsed",
  "technicalsCollapsed", "chartSettings", "indicatorSettings", "alerts", "watchlistHeight",
  "strategyCardsHeight", "rowDensity", "orderflowSizeUnit", "orderflowMinNotionalUsd", "autoScaleByPane",
  "paneStretchFactors", "columnWidths", "chartTemplates", "indicatorTemplates",
  "symbolTrading", "symbolPanelDocked", "symbolPanelNewsOpen", "symbolPanelSessionsOpen",
  "symbolPanelTechnicalsOpen", "symbolPanelHeight",
];

function defaultDocument(): WorkspaceDocument {
  return {
    version: WORKSPACES_VERSION,
    activeId: "workspace-1",
    items: [],
  };
}

function validRecord(value: unknown): value is WorkspaceRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<WorkspaceRecord>;
  return (
    typeof record.id === "string" &&
    typeof record.name === "string" &&
    Boolean(record.snapshot) &&
    typeof record.snapshot === "object"
  );
}

function loadDocument(): WorkspaceDocument {
  if (typeof window === "undefined") return defaultDocument();
  try {
    const raw = window.localStorage.getItem(WORKSPACES_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object") return defaultDocument();
    const value = parsed as Partial<WorkspaceDocument>;
    const items = Array.isArray(value.items)
      ? value.items.filter(validRecord).map((item) => ({
          ...item,
          snapshot: {
            ...item.snapshot,
            chartSettings: { ...DEFAULT_CHART_SETTINGS, ...item.snapshot.chartSettings },
          },
        }))
      : [];
    const activeId = items.some((item) => item.id === value.activeId)
      ? value.activeId!
      : items[0]?.id ?? "workspace-1";
    return { version: WORKSPACES_VERSION, activeId, items };
  } catch {
    return defaultDocument();
  }
}

function ensureLoaded(): void {
  if (loaded) return;
  documentCache = loadDocument();
  loaded = true;
}

function persistDocument(): void {
  saveTimer = null;
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(WORKSPACES_KEY, JSON.stringify(documentCache));
  } catch {
    // The active store remains usable when workspace storage is unavailable or full.
  }
}

function publish(next: WorkspaceDocument): void {
  documentCache = next;
  if (saveTimer == null && typeof window !== "undefined") {
    saveTimer = window.setTimeout(persistDocument, 250);
  }
  for (const listener of listeners) listener();
}

function cloneSnapshot(state: Store): PersistedWorkspace {
  const snapshot = Object.fromEntries(
    Object.entries(workspacePartialize(state)).filter(([key]) => key !== "appSettings"),
  ) as PersistedWorkspace;
  return JSON.parse(JSON.stringify(snapshot)) as PersistedWorkspace;
}

function snapshotFor(id: string): WorkspaceRecord | undefined {
  return documentCache.items.find((item) => item.id === id);
}

function withSnapshot(id: string, snapshot: PersistedWorkspace): WorkspaceDocument {
  return {
    ...documentCache,
    items: documentCache.items.map((item) => (item.id === id ? { ...item, snapshot } : item)),
  };
}

export function getWorkspaceDocument(): WorkspaceDocument {
  ensureLoaded();
  return documentCache;
}

export function subscribeWorkspaces(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useWorkspaceDocument(): WorkspaceDocument {
  return useSyncExternalStore(subscribeWorkspaces, getWorkspaceDocument, getWorkspaceDocument);
}

export function initializeWorkspaceSystem(): void {
  ensureLoaded();
  if (documentCache.items.length === 0) {
    const snapshot = cloneSnapshot(useAppStore.getState());
    publish({
      ...documentCache,
      items: [{ id: documentCache.activeId, name: "Main", snapshot }],
    });
  } else if (!snapshotFor(documentCache.activeId)) {
    publish({
      ...documentCache,
      activeId: documentCache.items[0]!.id,
    });
  } else {
    publish(withSnapshot(documentCache.activeId, cloneSnapshot(useAppStore.getState())));
  }
  startAutosave();
}

function startAutosave(): void {
  if (autosaveStarted) return;
  autosaveStarted = true;
  stopAutosave = useAppStore.subscribe((state, previous) => {
    if (!documentCache.items.length) return;
    if (!WORKSPACE_FIELDS.some((field) => state[field] !== previous[field])) return;
    const active = snapshotFor(documentCache.activeId);
    if (!active) return;
    publish(withSnapshot(documentCache.activeId, cloneSnapshot(state)));
  });
}

export function shutdownWorkspaceSystem(): void {
  stopAutosave?.();
  stopAutosave = null;
  autosaveStarted = false;
}

export function switchWorkspace(id: string): void {
  ensureLoaded();
  const target = snapshotFor(id);
  if (!target || id === documentCache.activeId) return;
  const currentId = documentCache.activeId;
  const currentSnapshot = cloneSnapshot(useAppStore.getState());
  publish({ ...withSnapshot(currentId, currentSnapshot), activeId: id });

  const { panesVelaState, ...rest } = target.snapshot as PersistedWorkspace & {
    panesVelaState?: Record<string, Record<string, unknown>>;
  };
  const panes = rest.panes.map((pane) => {
    const seed = panesVelaState?.[pane.id];
    return seed && pane.velaState == null ? { ...pane, velaState: seed } : pane;
  });
  useAppStore.setState({ ...rest, panes } as Partial<Store>);
  publish({ ...documentCache, activeId: id });
}

export function addWorkspace(name?: string): string {
  ensureLoaded();
  const snapshot = cloneSnapshot(useAppStore.getState());
  const id = `workspace-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const number = documentCache.items.length + 1;
  const item = { id, name: name?.trim() || `Workspace ${number}`, snapshot };
  publish({ ...withSnapshot(documentCache.activeId, snapshot), activeId: id, items: [...documentCache.items, item] });
  return id;
}

export function duplicateWorkspace(id: string): string | null {
  const source = snapshotFor(id);
  if (!source) return null;
  const newId = addWorkspace(`${source.name} copy`);
  const copy = { ...snapshotFor(newId)!, snapshot: JSON.parse(JSON.stringify(source.snapshot)) as PersistedWorkspace };
  publish({ ...documentCache, items: documentCache.items.map((item) => (item.id === newId ? copy : item)) });
  switchWorkspace(newId);
  return newId;
}

export function renameWorkspace(id: string, name: string): void {
  const trimmed = name.trim();
  if (!trimmed) return;
  publish({ ...documentCache, items: documentCache.items.map((item) => (item.id === id ? { ...item, name: trimmed } : item)) });
}

export function removeWorkspace(id: string): void {
  ensureLoaded();
  if (documentCache.items.length <= 1 || !snapshotFor(id)) return;
  if (id === documentCache.activeId) {
    const fallback = documentCache.items.find((item) => item.id !== id)!;
    switchWorkspace(fallback.id);
  }
  publish({ ...documentCache, items: documentCache.items.filter((item) => item.id !== id) });
}
