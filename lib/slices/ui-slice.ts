import {
  applyAppTheme,
  DEFAULT_APP_SETTINGS,
  migrateLegacyAppSettings,
  migrateLiftedBorder,
  migrateMutedPanelColor,
  migrateOledBlackSurfaces,
  normalizeAppSettings,
  type AppSettings,
} from "@/lib/app-theme";
import type { BuySellMenuState, ContextMenuState, DockId } from "@/types";
import type { Store } from "@/lib/store";
import { clampRightPanelWidth, RIGHT_PANEL_DEFAULT_WIDTH } from "@/lib/panel-layout";

export type BottomTab =
  | "positions"
  | "orders"
  | "orderHistory"
  | "balanceHistory"
  | "performance";

/** List row height preference for the watchlist, positions and orders. */
export type RowDensity = "comfortable" | "compact";

/** Shared display unit for the Tape, Liquidations, and DOM order-flow views. */
export type OrderflowSizeUnit = "usd" | "base";

/** The three fold-out blocks of the symbol card, addressed by the dock. */
export type SymbolPanelBlock = "news" | "sessions" | "technicals";

/** The right-rail entries, in their default order (drag to rearrange). */
export const RIGHT_DOCK_IDS: DockId[] = [
  "strategy",
  "calendar",
  "objects",
  "scripts",
  "alerts",
  "journal",
  "tape",
  "depth",
  "admin",
];

/**
 * Sanitize a persisted/contributed dock order: unknown ids are dropped, duplicates
 * collapse, and any entry missing from the list is appended in its canonical place.
 * A rail must never lose a button because a document was written by another build.
 */
export function normalizeDockOrder(raw: unknown): DockId[] {
  const candidates = Array.isArray(raw) ? raw : [];
  const seen = new Set<DockId>();
  const order: DockId[] = [];
  for (const value of candidates) {
    const id = RIGHT_DOCK_IDS.find((known) => known === value);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    order.push(id);
  }
  for (const id of RIGHT_DOCK_IDS) {
    if (!seen.has(id)) order.push(id);
  }
  return order;
}

/**
 * Live drag-reorder step for the rail — the array twin of the drawing toolbar's
 * `insertBefore(dragged, target)` / `insertBefore(dragged, target.nextSibling)`:
 * drop `dragId` immediately before or after `targetId`. Unknown ids return the
 * input untouched, so a stale/idless target can never scramble the rail.
 */
export function moveDockId(
  ids: readonly DockId[],
  dragId: DockId,
  targetId: DockId,
  after: boolean,
): DockId[] {
  if (dragId === targetId) return [...ids];
  const next = ids.filter((id) => id !== dragId);
  const at = next.indexOf(targetId);
  if (at < 0) return [...ids];
  next.splice(after ? at + 1 : at, 0, dragId);
  return next;
}

/** One-slot move for the keyboard path (Alt+Up/Down); out-of-range is a no-op. */
export function shiftDockId(ids: readonly DockId[], id: DockId, delta: number): DockId[] {
  const next = [...ids];
  const from = next.indexOf(id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= next.length) return next;
  const [moved] = next.splice(from, 1);
  if (moved === undefined) return next;
  next.splice(to, 0, moved);
  return next;
}

/** Do two rail orders describe the same arrangement? */
export function sameDockOrder(a: readonly DockId[], b: readonly DockId[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

export type UiSliceState = {
  /** Whole-side switch kept for persisted documents and API compat — the shell
   *  never folds the rail itself, so this only ever governs the initial body state. */
  rightOpen: boolean;
  /** The panel body beside the rail is showing. Saved independently per workspace. */
  rightPanelOpen: boolean;
  bottomOpen: boolean;
  bottomTab: BottomTab;
  orderPanelSide: "left" | "right";
  rightDock: DockId;
  /** Drag-rearranged order of the right rail (persisted). */
  rightDockOrder: DockId[];
  rightWidth: number;
  bottomHeight: number;
  searchOpen: boolean;
  indicatorMenuOpen: boolean;
  layoutMenuOpen: boolean;
  settingsOpen: boolean;
  brokerDialogOpen: boolean;
  accountSettingsOpen: boolean;
  /** Full-screen overlay hosting the vendored LuxAlgo Trade Journal (/journal). */
  journalOverlayOpen: boolean;
  /** Watchlist symbol-detail panel docked to the bottom strip instead of the right rail. */
  symbolPanelDocked: boolean;
  /** Which symbol-card blocks are expanded. Store-owned so a dock click can open one
   *  block and fold the others, and so the states survive a dock/undock round-trip. */
  symbolPanelNewsOpen: boolean;
  symbolPanelSessionsOpen: boolean;
  symbolPanelTechnicalsOpen: boolean;
  /** Expanded active-symbol panel height, persisted per workspace. */
  symbolPanelHeight: number;
  buySellMenu: BuySellMenuState;
  contextMenu: ContextMenuState;
  appSettings: AppSettings;
  columnWidths: Record<string, number[]>;
  strategyCardsHeight: number;
  /** Comfortable (default) or Compact rows in the watchlist, positions and orders. */
  rowDensity: RowDensity;
  /** "Less movement": turns off every transition/animation in the shell. */
  reduceMotion: boolean;
  orderflowSizeUnit: OrderflowSizeUnit;
  /** Shared minimum-size filter (USD notional) for tape, liquidations and DOM. */
  orderflowMinNotionalUsd: number;
};

export type UiSliceActions = {
  setRightOpen: (value: boolean) => void;
  setRightPanelOpen: (value: boolean) => void;
  setBottomOpen: (value: boolean) => void;
  setBottomTab: (tab: BottomTab) => void;
  setBottomTabCollapsed: (tab: BottomTab) => void;
  toggleBottomTab: (tab: BottomTab) => void;
  setOrderPanelSide: (side: "left" | "right") => void;
  toggleOrderPanelSide: () => void;
  setRightDock: (dock: DockId) => void;
  setRightDockOrder: (order: DockId[]) => void;
  setRightWidth: (width: number) => void;
  setBottomHeight: (height: number) => void;
  setSearchOpen: (value: boolean) => void;
  setIndicatorMenuOpen: (value: boolean) => void;
  setLayoutMenuOpen: (value: boolean) => void;
  setSettingsOpen: (value: boolean) => void;
  setBrokerDialogOpen: (value: boolean) => void;
  setAccountSettingsOpen: (value: boolean) => void;
  setJournalOverlayOpen: (value: boolean) => void;
  setSymbolPanelDocked: (value: boolean) => void;
  setSymbolPanelHeight: (height: number) => void;
  setSymbolPanelBlock: (block: SymbolPanelBlock, open: boolean) => void;
  toggleSymbolPanelBlock: (block: SymbolPanelBlock) => void;
  /** Undock and expand just this block, folding the other two (a dock readout click). */
  focusSymbolPanelBlock: (block: SymbolPanelBlock) => void;
  /** Undock and leave every block in its current state (the price/logo click). */
  undockSymbolPanel: () => void;
  setBuySellMenu: (menu: BuySellMenuState) => void;
  setContextMenu: (menu: ContextMenuState) => void;
  closeMenus: () => void;
  setColumnWidths: (tableId: string, widths: number[]) => void;
  patchAppSettings: (patch: Partial<AppSettings>) => void;
  setAppSettings: (value: AppSettings) => void;
  setStrategyCardsHeight: (height: number) => void;
  setRowDensity: (density: RowDensity) => void;
  setReduceMotion: (enabled: boolean) => void;
  setOrderflowSizeUnit: (unit: OrderflowSizeUnit) => void;
  setOrderflowMinNotionalUsd: (value: number) => void;
};

export type UiSlice = UiSliceState & UiSliceActions;

type RootSet = (
  partial: Partial<Store> | ((state: Store) => Partial<Store>),
) => void;
type RootGet = () => Store;

/** Mirror the "less movement" switch onto <html> so plain CSS can honour it. */
export function applyReduceMotion(enabled: boolean): void {
  if (typeof document === "undefined") return;
  document.documentElement.setAttribute("data-reduce-motion", enabled ? "true" : "false");
}

export function createUiSlice(set: RootSet, get: RootGet): UiSlice {
  return {
    rightOpen: true,
    rightPanelOpen: true,
    bottomOpen: false,
    bottomTab: "positions",
    orderPanelSide: "left",
    rightDock: "strategy",
    rightDockOrder: [...RIGHT_DOCK_IDS],
    rightWidth: RIGHT_PANEL_DEFAULT_WIDTH,
    bottomHeight: 220,
    searchOpen: false,
    indicatorMenuOpen: false,
    layoutMenuOpen: false,
    settingsOpen: false,
    brokerDialogOpen: false,
    accountSettingsOpen: false,
    journalOverlayOpen: false,
    symbolPanelDocked: false,
    symbolPanelNewsOpen: false,
    symbolPanelSessionsOpen: true,
    symbolPanelTechnicalsOpen: true,
    symbolPanelHeight: 280,
    buySellMenu: null,
    contextMenu: null,
    appSettings: { ...DEFAULT_APP_SETTINGS },
    columnWidths: {},
    strategyCardsHeight: 320,
    rowDensity: "comfortable",
    reduceMotion: false,
    orderflowSizeUnit: "usd",
    orderflowMinNotionalUsd: 0,

    // Compat path: on “show”, restore the panel body as well, so old collapsed documents
    // open with a full right side; on “hide” only the side flag moves — the rail stays.
    setRightOpen: (value) =>
      set(value ? { rightOpen: true, rightPanelOpen: true } : { rightOpen: false }),
    setRightPanelOpen: (value) => set({ rightPanelOpen: value }),
    setBottomOpen: (value) => set({ bottomOpen: value }),
    setBottomTab: (tab) => set({ bottomTab: tab, bottomOpen: true }),
    setBottomTabCollapsed: (tab) => set({ bottomTab: tab, bottomOpen: false }),
    toggleBottomTab: (tab) => {
      const s = get();
      if (s.bottomOpen && s.bottomTab === tab) set({ bottomOpen: false });
      else set({ bottomTab: tab, bottomOpen: true });
    },
    setOrderPanelSide: (side) => set({ orderPanelSide: side }),
    toggleOrderPanelSide: () =>
      set((s) => ({ orderPanelSide: s.orderPanelSide === "left" ? "right" : "left" })),
    setRightDock: (dock) =>
      set({
        rightDock: dock,
        rightOpen: true,
        rightPanelOpen: true,
      }),
    setRightDockOrder: (order) => set({ rightDockOrder: normalizeDockOrder(order) }),
    setRightWidth: (width) => set({ rightWidth: clampRightPanelWidth(width) }),
    setBottomHeight: (height) => set({ bottomHeight: height }),
    setSearchOpen: (value) =>
      set({
        searchOpen: value,
        indicatorMenuOpen: false,
        layoutMenuOpen: false,
        ...(value ? { settingsOpen: false } : {}),
      }),
    setIndicatorMenuOpen: (value) =>
      set({
        indicatorMenuOpen: value,
        searchOpen: false,
        layoutMenuOpen: false,
        ...(value ? { settingsOpen: false } : {}),
      }),
    setLayoutMenuOpen: (value) =>
      set({
        layoutMenuOpen: value,
        searchOpen: false,
        indicatorMenuOpen: false,
        ...(value ? { settingsOpen: false } : {}),
      }),
    setSettingsOpen: (value) =>
      set({
        settingsOpen: value,
        contextMenu: null,
        ...(value
          ? {
              searchOpen: false,
              indicatorMenuOpen: false,
              layoutMenuOpen: false,
            }
          : {}),
      }),
    setBrokerDialogOpen: (value) =>
      set({ brokerDialogOpen: value, contextMenu: null }),
    setAccountSettingsOpen: (value) =>
      set({ accountSettingsOpen: value, contextMenu: null }),
    setJournalOverlayOpen: (value) =>
      set(value
        ? {
            journalOverlayOpen: true,
            settingsOpen: false,
            indicatorMenuOpen: false,
            searchOpen: false,
            layoutMenuOpen: false,
            contextMenu: null,
            buySellMenu: null,
          }
        : { journalOverlayOpen: false }),
    setSymbolPanelDocked: (value) => set({ symbolPanelDocked: value }),
    setSymbolPanelHeight: (height) => set({ symbolPanelHeight: Math.max(120, Math.round(height)) }),
    setSymbolPanelBlock: (block, open) =>
      set(
        block === "news"
          ? { symbolPanelNewsOpen: open }
          : block === "sessions"
            ? { symbolPanelSessionsOpen: open }
            : { symbolPanelTechnicalsOpen: open },
      ),
    toggleSymbolPanelBlock: (block) => {
      const s = get();
      const open =
        block === "news"
          ? !s.symbolPanelNewsOpen
          : block === "sessions"
            ? !s.symbolPanelSessionsOpen
            : !s.symbolPanelTechnicalsOpen;
      get().setSymbolPanelBlock(block, open);
    },
    focusSymbolPanelBlock: (block) =>
      set({
        symbolPanelDocked: false,
        symbolPanelNewsOpen: block === "news",
        symbolPanelSessionsOpen: block === "sessions",
        symbolPanelTechnicalsOpen: block === "technicals",
      }),
    undockSymbolPanel: () => set({ symbolPanelDocked: false }),
    setBuySellMenu: (menu) =>
      set({ buySellMenu: menu, contextMenu: menu ? null : get().contextMenu }),
    setContextMenu: (menu) =>
      set({ contextMenu: menu, buySellMenu: menu ? null : get().buySellMenu }),
    closeMenus: () =>
      set({
        searchOpen: false,
        indicatorMenuOpen: false,
        layoutMenuOpen: false,
        contextMenu: null,
        buySellMenu: null,
        accountSettingsOpen: false,
      }),
    setColumnWidths: (tableId, widths) =>
      set({
        columnWidths: { ...get().columnWidths, [tableId]: widths },
      }),
    patchAppSettings: (patch) => {
      const next = normalizeAppSettings({ ...get().appSettings, ...patch });
      applyAppTheme(next);
      set({ appSettings: next });
    },
    setAppSettings: (value) => {
      const next = normalizeAppSettings(value);
      applyAppTheme(next);
      set({ appSettings: next });
    },
    setStrategyCardsHeight: (height) => set({ strategyCardsHeight: height }),
    setRowDensity: (density) =>
      set({ rowDensity: density === "compact" ? "compact" : "comfortable" }),
    setReduceMotion: (enabled) => {
      applyReduceMotion(enabled);
      set({ reduceMotion: enabled });
    },
    setOrderflowSizeUnit: (unit) => set({ orderflowSizeUnit: unit }),
    setOrderflowMinNotionalUsd: (value) =>
      set({ orderflowMinNotionalUsd: Number.isFinite(value) && value > 0 ? value : 0 }),
  };
}

/**
 * Normalize persisted ui fields right after hydration (mutates in place).
 * bottomTab validation lives here and ONLY here.
 */
export function normalizeUiRehydrate(state: Store): void {
  state.appSettings = migrateLiftedBorder(
    migrateOledBlackSurfaces(
      migrateMutedPanelColor(migrateLegacyAppSettings(normalizeAppSettings(state.appSettings))),
    ),
  );
  applyAppTheme(state.appSettings);
  // Density and motion are user preferences, but a stale or hand-edited document
  // may carry anything: heal to known values before the shell paints.
  state.rowDensity = state.rowDensity === "compact" ? "compact" : "comfortable";
  state.reduceMotion = state.reduceMotion === true;
  applyReduceMotion(state.reduceMotion);
  state.orderflowMinNotionalUsd =
    Number.isFinite(state.orderflowMinNotionalUsd) && state.orderflowMinNotionalUsd > 0
      ? state.orderflowMinNotionalUsd
      : 0;
  if (
    (state.rightDock as string) === "watchlist" ||
    (state.rightDock as string) === "screener"
  ) {
    state.rightDock = "strategy";
  }
  if ((state.rightDock as string) === "news") {
    state.rightDock = "calendar";
  }
  // The console shortcut opens its own page; a workspace saved while it had a
  // docked body must not restore an empty panel.
  if ((state.rightDock as string) === "admin") {
    state.rightDock = "journal";
  }
  // The rail never folds anymore: any persisted "whole side hidden" from an older
  // build is healed so the body/arrow state can't be born inconsistent.
  state.rightOpen = true;
  state.rightWidth = clampRightPanelWidth(state.rightWidth);
  state.symbolPanelHeight = Number.isFinite(state.symbolPanelHeight)
    ? Math.max(120, Math.round(state.symbolPanelHeight))
    : 280;
  state.rightDockOrder = normalizeDockOrder(state.rightDockOrder);
  state.buySellMenu = null;
  state.accountSettingsOpen = false;
  state.brokerDialogOpen = false;
  // The journal is a full-screen overlay: a reload must land on the chart, never
  // inside the journal. The key stays part of the persisted workspace document
  // (the 44-key contract) so a toggle inside a session still round-trips, but
  // hydration always starts closed.
  state.journalOverlayOpen = false;
  if (
    state.bottomTab !== "positions" &&
    state.bottomTab !== "orders" &&
    state.bottomTab !== "orderHistory" &&
    state.bottomTab !== "balanceHistory" &&
    state.bottomTab !== "performance"
  ) {
    state.bottomTab = "positions";
  }
  if (state.orderPanelSide !== "left" && state.orderPanelSide !== "right") {
    state.orderPanelSide = "left";
  }
}
