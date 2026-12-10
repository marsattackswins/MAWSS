/**
 * Global, versioned shortcut bindings for the command registry.
 *
 * Bindings are a USER preference, not workspace content: they live under their
 * own key (`maws.shortcuts.v1`) so switching workspaces never swaps keys, and
 * they are deliberately absent from `maws.workspace.v6` / `maws.workspaces.v1`.
 *
 * The document stores only OVERRIDES (ids whose chord differs from the registry
 * default), so a default that changes with a new build reaches every user who
 * never customised that command.
 */

import {
  COMMANDS,
  type CommandCategory,
  type CommandId,
  type CommandShortcutMap,
} from "@/lib/commands";
import { MAWS_WORKSPACE_KEY } from "@/lib/maws/brand";
import { chordsEqual, normalizeKey, type ShortcutChord } from "@/lib/shortcuts";
import { useSyncExternalStore } from "react";

export const SHORTCUTS_STORAGE_KEY = "maws.shortcuts.v1";
export const SHORTCUTS_STORAGE_VERSION = 1 as const;
const LEGACY_WORKSPACES_KEY = "maws.workspaces.v1";

export type { CommandShortcutMap };

export type ShortcutStorage = Pick<Storage, "getItem" | "setItem">;

export function defaultCommandShortcuts(): CommandShortcutMap {
  const map = {} as CommandShortcutMap;
  for (const command of COMMANDS) {
    map[command.id] = command.defaultShortcut ? { ...command.defaultShortcut } : null;
  }
  return map;
}

/** Registry defaults — what "Reset" restores. */
export const DEFAULT_COMMAND_SHORTCUTS: CommandShortcutMap = defaultCommandShortcuts();

type StoredDocument = {
  version: number;
  bindings: Record<string, ShortcutChord | null>;
};

function browserStorage(): ShortcutStorage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function sanitizeChord(raw: unknown): ShortcutChord | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Partial<ShortcutChord>;
  if (typeof value.key !== "string") return null;
  const key = normalizeKey(value.key);
  if (!key) return null;
  return {
    key,
    ctrl: value.ctrl === true,
    alt: value.alt === true,
    shift: value.shift === true,
    meta: false,
  };
}

/** Merge stored overrides onto the registry defaults; unknown ids are dropped. */
export function mergeCommandShortcuts(
  overrides: Record<string, unknown> | null | undefined,
): CommandShortcutMap {
  const next = defaultCommandShortcuts();
  if (!overrides) return next;
  for (const command of COMMANDS) {
    if (!(command.id in overrides)) continue;
    const raw = overrides[command.id];
    next[command.id] = raw === null ? null : sanitizeChord(raw);
  }
  return next;
}

/** Only the ids that differ from their default are persisted. */
export function overridesOf(map: CommandShortcutMap): Record<string, ShortcutChord | null> {
  const overrides: Record<string, ShortcutChord | null> = {};
  for (const command of COMMANDS) {
    const chord = map[command.id];
    if (!chordsEqual(chord, DEFAULT_COMMAND_SHORTCUTS[command.id])) {
      overrides[command.id] = chord ? { ...chord } : null;
    }
  }
  return overrides;
}

function parseDocument(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredDocument> | null;
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.version !== SHORTCUTS_STORAGE_VERSION) return null;
    if (!parsed.bindings || typeof parsed.bindings !== "object") return null;
    return parsed.bindings as Record<string, unknown>;
  } catch {
    return null;
  }
}

// ── one-time migration from the old in-workspace location ───────────────────

const LEGACY_KEY_TO_COMMAND: Record<string, CommandId> = {
  openSearch: "nav.symbolSearch",
  toggleJournal: "nav.journal",
  fitChart: "chart.fit",
  openChartSettings: "chart.settings",
  cursorTool: "draw.cursor",
  toggleMagnet: "draw.magnet",
  drawHorizontalRay: "draw.horizontalRay",
  pastePriceRay: "draw.pastePriceRay",
  addAlert: "alerts.add",
  buyLimit: "trade.buyLimit",
  sellStopAtCross: "trade.sellStop",
};

const LEGACY_DEFAULTS: Record<string, ShortcutChord> = {
  openSearch: { key: "k", ctrl: true },
  toggleJournal: { key: "z", alt: true },
  fitChart: { key: "r", alt: true },
  openChartSettings: { key: ",", ctrl: true },
  cursorTool: { key: "escape" },
  toggleMagnet: { key: "m", alt: true },
  drawHorizontalRay: { key: "h", alt: true },
  pastePriceRay: { key: "v", ctrl: true },
  addAlert: { key: "a", alt: true },
  buyLimit: { key: "t", shift: true },
  buyLimitAtCross: { key: "b", alt: true, shift: true },
  sellStopAtCross: { key: "s", alt: true, shift: true },
};

function readJson(storage: ShortcutStorage, key: string): unknown {
  try {
    const raw = storage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/**
 * The bindings map from the old persisted location: the workspace document's
 * `shortcuts`, else the active workspace snapshot in the workspace list.
 */
function readLegacyBindings(storage: ShortcutStorage): Record<string, unknown> | null {
  const workspace = readJson(storage, MAWS_WORKSPACE_KEY) as
    | { state?: { shortcuts?: unknown } }
    | null;
  const fromWorkspace = workspace?.state?.shortcuts;
  if (fromWorkspace && typeof fromWorkspace === "object") {
    return fromWorkspace as Record<string, unknown>;
  }
  const list = readJson(storage, LEGACY_WORKSPACES_KEY) as
    | {
        activeId?: string;
        items?: Array<{ id?: string; snapshot?: { shortcuts?: unknown } }>;
      }
    | null;
  const items = Array.isArray(list?.items) ? list.items : [];
  const active =
    items.find((item) => item?.id === list?.activeId) ??
    items.find((item) => item?.snapshot?.shortcuts) ??
    items[0];
  const shortcuts = active?.snapshot?.shortcuts;
  return shortcuts && typeof shortcuts === "object"
    ? (shortcuts as Record<string, unknown>)
    : null;
}

/**
 * Map old ids to command ids, keeping only CUSTOMISED chords. The two duplicate
 * buy-limit rows collapse into one command: the `buyLimit` binding wins, and the
 * alt-shifted row is used only when it was the customised one.
 */
export function migrateLegacyShortcuts(
  legacy: Record<string, unknown>,
): Record<string, ShortcutChord | null> {
  const overrides: Record<string, ShortcutChord | null> = {};
  const order = [
    ...Object.keys(LEGACY_KEY_TO_COMMAND),
    "buyLimitAtCross",
  ];
  for (const legacyId of order) {
    const target = LEGACY_KEY_TO_COMMAND[legacyId];
    if (!target || !(legacyId in legacy)) continue;
    if (target in overrides) continue;
    const raw = legacy[legacyId];
    const chord = raw === null ? null : sanitizeChord(raw);
    if (!chordsEqual(chord, LEGACY_DEFAULTS[legacyId] ?? null)) {
      overrides[target] = chord;
    }
  }
  return overrides;
}

// ── in-memory current bindings + subscriptions ──────────────────────────────

let current: CommandShortcutMap | null = null;
let snapshot: CommandShortcutMap = DEFAULT_COMMAND_SHORTCUTS;
const listeners = new Set<() => void>();

function publish(next: CommandShortcutMap): void {
  current = next;
  snapshot = next;
  for (const listener of listeners) listener();
}

function persist(next: CommandShortcutMap, storage = browserStorage()): void {
  if (!storage) return;
  const doc: StoredDocument = {
    version: SHORTCUTS_STORAGE_VERSION,
    bindings: overridesOf(next),
  };
  try {
    storage.setItem(SHORTCUTS_STORAGE_KEY, JSON.stringify(doc));
  } catch {
    /* Storage full/unavailable: the session keeps the edited bindings. */
  }
}

function load(): CommandShortcutMap {
  const storage = browserStorage();
  const stored = storage ? parseDocument(storage.getItem(SHORTCUTS_STORAGE_KEY)) : null;
  if (stored) return mergeCommandShortcuts(stored);
  // First run on this key: carry custom bindings over from the old location once.
  const legacy = storage ? readLegacyBindings(storage) : null;
  const migrated = legacy ? migrateLegacyShortcuts(legacy) : {};
  const next = mergeCommandShortcuts(migrated);
  if (storage && legacy) persist(next, storage);
  return next;
}

/** Current bindings (loads the persisted document on first use). */
export function getCommandShortcuts(): CommandShortcutMap {
  if (!current) current = load();
  return current;
}

export function subscribeCommandShortcuts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** React binding for the settings panel. */
export function useCommandShortcuts(): CommandShortcutMap {
  return useSyncExternalStore(
    subscribeCommandShortcuts,
    getCommandShortcuts,
    () => DEFAULT_COMMAND_SHORTCUTS,
  );
}

export function setCommandShortcut(id: CommandId, chord: ShortcutChord | null): void {
  const next = { ...getCommandShortcuts(), [id]: chord };
  persist(next);
  publish(next);
}

export function resetCommandShortcut(id: CommandId): void {
  setCommandShortcut(id, DEFAULT_COMMAND_SHORTCUTS[id]);
}

export function resetCategoryShortcuts(category: CommandCategory): void {
  const next = { ...getCommandShortcuts() };
  for (const command of COMMANDS) {
    if (command.category === category) next[command.id] = DEFAULT_COMMAND_SHORTCUTS[command.id];
  }
  persist(next);
  publish(next);
}

export function resetAllShortcuts(): void {
  const next = defaultCommandShortcuts();
  persist(next);
  publish(next);
}

/** Drop the in-memory cache and re-read storage (used by migrations/tests). */
export function reloadCommandShortcuts(): CommandShortcutMap {
  current = null;
  const next = getCommandShortcuts();
  publish(next);
  return next;
}

// ── conflicts ──────────────────────────────────────────────────────────────

/**
 * Chords the chart engine owns and the registry does NOT. Rebinding onto one of
 * these would leave the same keystroke doing two things depending on focus —
 * exactly the bug this registry removes.
 */
export const VELA_RESERVED_SHORTCUTS: ReadonlyArray<{ label: string; chord: ShortcutChord }> = [
  { label: "toggle logarithmic scale", chord: { key: "l", alt: true } },
  { label: "toggle percent scale", chord: { key: "p", alt: true } },
  { label: "arm the trend line tool", chord: { key: "t", alt: true } },
  { label: "vertical line at the cursor", chord: { key: "v", alt: true } },
  { label: "chart screenshot", chord: { key: "s", ctrl: true, alt: true } },
  { label: "undo", chord: { key: "z", ctrl: true } },
  { label: "redo", chord: { key: "y", ctrl: true } },
  { label: "redo", chord: { key: "z", ctrl: true, shift: true } },
  { label: "zoom in", chord: { key: "arrowup", ctrl: true } },
  { label: "zoom out", chord: { key: "arrowdown", ctrl: true } },
  { label: "pan toward history", chord: { key: "arrowleft", ctrl: true } },
  { label: "pan toward now", chord: { key: "arrowright", ctrl: true } },
  { label: "shortcut help", chord: { key: "?", shift: true } },
];

export type ShortcutConflict =
  | { kind: "command"; id: CommandId; label: string }
  | { kind: "vela"; label: string };

/** Which action already owns this chord (registry first, then the chart engine). */
export function findShortcutConflict(
  map: CommandShortcutMap,
  chord: ShortcutChord,
  except?: CommandId,
): ShortcutConflict | null {
  for (const command of COMMANDS) {
    if (command.id === except) continue;
    if (chordsEqual(map[command.id], chord)) {
      return { kind: "command", id: command.id, label: command.label };
    }
  }
  for (const reserved of VELA_RESERVED_SHORTCUTS) {
    if (chordsEqual(reserved.chord, chord)) {
      return { kind: "vela", label: reserved.label };
    }
  }
  return null;
}
