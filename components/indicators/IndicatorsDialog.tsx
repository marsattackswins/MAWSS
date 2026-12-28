"use client";

/**
 * Indicators, Favorites, My scripts — the TradingView-style indicator dialog that
 * replaces the old TopBar dropdown:
 *
 *  - Indicators: the full Vela native catalog, search-filtered, click to add
 *    (repeatable — clicking again adds a second instance, like TV).
 *  - Favorites: the user's pinned indicators (favorite column + its own tab), the same
 *    localStorage seam the TradingView dialog's Favorites left column models.
 *  - My scripts: the user's saved Pine library (lib/vela-pine-scripts.ts), Run
 *    mounts one on the active chart through the workspace shell, an eye toggles a
 *    live one's visibility, the same pin favorites it.
 *
 * Clicking a live row closes and opens its settings dialog (TV behavior). The panel
 * shares the command center's frame: centred dimmed card, tinted header with an
 * inline find field, a tinted strip of tabs, and hairline-separated rows.
 *
 * The favorite button is the wishlist diamond from the ticker search (same glyph,
 * same teal, and the same far-right spot in the row) so one affordance reads the
 * same everywhere.
 */

import { getChart, getWorkspace } from "@/lib/chart-registry";
import {
  groupedVelaCatalog,
  velaIndicatorCategory,
  VELA_INDICATOR_CATALOG,
  VELA_INDICATOR_CATEGORIES,
  type VelaIndicatorCategory,
} from "@/lib/vela-indicator-catalog";
import {
  chartIdForScript,
  loadPineScripts,
  savePineScripts,
  type PineScript,
} from "@/lib/vela-pine-scripts";
import { DialogBackdrop, useDialogDismiss } from "@/components/ui/dialog-frame";
import { useAppStore } from "@/lib/store";
import { Code2, Diamond, Eye, EyeOff, Search, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";

const TABS = ["Indicators", "Favorites", "My scripts"] as const;
type Tab = (typeof TABS)[number];

/** localStorage key of the pinned favorites (user content, not workspace state). */
const FAVORITES_KEY = "maws.indicator.favorites.v1";

/** The library of native indicators — the dialog's source of truth for the two favorite columns. */
type CatalogEntry = (typeof VELA_INDICATOR_CATALOG)[number];

type FavoriteKey = string; // native: `<type>`; pine: `pine:<id>`

/** One row grid, same tracks as the command center's command rows. */
const ROW_CLASS =
  "group grid min-h-[36px] grid-cols-[96px_minmax(0,1fr)_auto] items-center gap-4 rounded-[6px] px-2 transition-colors hover:bg-(--app-overlay) sm:grid-cols-[116px_minmax(0,1fr)_auto]";
const ROW_LEAD = "truncate text-[length:var(--app-fs-10)] text-(--app-meta) sm:text-[length:var(--app-fs-11)]";
const ICON_BTN =
  "flex h-6 w-6 shrink-0 items-center justify-center rounded-[5px] text-(--app-muted) transition-colors hover:bg-(--app-hover) hover:text-(--app-text)";

function loadFavorites(): FavoriteKey[] {
  try {
    const raw = localStorage.getItem(FAVORITES_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is FavoriteKey => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function saveFavorites(keys: FavoriteKey[]): void {
  try {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(keys));
  } catch {
    /* private mode: favorites wrap to the session */
  }
}

export function IndicatorsDialog() {
  const open = useAppStore((s) => s.indicatorMenuOpen);
  const setOpen = useAppStore((s) => s.setIndicatorMenuOpen);
  const [tab, setTab] = useState<Tab>("Indicators");
  const [category, setCategory] = useState<VelaIndicatorCategory | "All">("All");
  const [q, setQ] = useState("");
  /** The stored favorites; re-sorted rows read through a live set for O(1) membership. */
  const [favorites, setFavorites] = useState<FavoriteKey[]>([]);
  /** Live Pine scripts on the ACTIVE pane's chart (the My-scripts eye/remove operate here). */
  const [liveScripts, setLiveScripts] = useState<Array<{ id: string; title: string; visible: boolean }>>([]);
  /** Native indicator types already on the active chart — their rows show "Remove from chart". */
  const [presentTypes, setPresentTypes] = useState<string[]>([]);
  const [scripts, setScripts] = useState<PineScript[]>([]);
  const listRef = useRef<HTMLDivElement>(null);
  /** Panel drag offset (px) — the header moves the card like the settings panel. */
  const panelRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragStartRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    setQ("");
    setCategory("All");
    dragRef.current = { x: 0, y: 0 };
    if (panelRef.current) panelRef.current.style.transform = "";
    setFavorites(loadFavorites());
    setScripts(loadPineScripts());
    refreshLive();
  }, [open]);

  // Hooks run unconditionally — every hook stays above the `!open` early return
  // (Rules of Hooks: the dialog mount/unmount must not reorder the hook list).
  const catalogRows = useMemo(
    () => groupedVelaCatalog().flatMap((g) => g.entries).map((entry: CatalogEntry) => ({ entry, key: entry.type })),
    [],
  );

  // Escape closes the library itself (its search box used to be the only exit).
  useDialogDismiss(open, () => setOpen(false));

  if (!open) return null;

  const query = q.trim().toLowerCase();

  const refreshLive = () => {
    const pane = useAppStore.getState().activePaneId;
    const chart = getChart(pane)?.vela;
    if (!chart) {
      setLiveScripts([]);
      setPresentTypes([]);
      return;
    }
    try {
      const handles = chart.indicators();
      setLiveScripts(
        handles
          .filter((h) => h.id.startsWith("pine:"))
          .map((h) => ({ id: h.id, title: h.title, visible: h.visible })),
      );
      setPresentTypes([
        ...new Set(
          handles
            .map((h) => h.nativeType)
            .filter((type): type is string => typeof type === "string" && type.length > 0),
        ),
      ]);
    } catch {
      setLiveScripts([]);
      setPresentTypes([]);
    }
  };

  const toggleFavorite = (key: FavoriteKey) => {
    const next = favorites.includes(key) ? favorites.filter((k) => k !== key) : [...favorites, key];
    setFavorites(next);
    saveFavorites(next);
  };

  const deleteScript = (id: string) => {
    const nextScripts = scripts.filter((script) => script.id !== id);
    setScripts(nextScripts);
    savePineScripts(nextScripts);
    const nextFavorites = favorites.filter((key) => key !== `pine:${id}`);
    setFavorites(nextFavorites);
    saveFavorites(nextFavorites);
  };

  const fav = (key: FavoriteKey): boolean => favorites.includes(key);

  const addNative = (type: string) => {
    const pane = useAppStore.getState().activePaneId;
    getChart(pane)?.vela.addNativeIndicator(type);
    refreshLive();
  };

  /** Take every instance of this native type off the active chart. */
  const removeNative = (type: string) => {
    const pane = useAppStore.getState().activePaneId;
    const chart = getChart(pane)?.vela;
    if (!chart) return;
    for (const handle of chart.indicators()) {
      if (handle.nativeType === type) handle.remove();
    }
    refreshLive();
  };

  /** Run a library script on the active cell through the workspace shell
   *  (undo/redo + Pine persistence ride along — same channel the editor's Run uses). */
  const runScript = (s: PineScript) => {
    const shell = getWorkspace();
    if (!shell) return;
    shell.addScript({ id: chartIdForScript(s.id), name: s.name, script: s.script, language: "pine" });
  };

  /** Toggle or remove one live script indicator — Vela owns both through its handle. */
  const withLive = (id: string, fn: (handle: { setVisible: (v: boolean) => void; visible: boolean; remove: () => void }) => void) => {
    const pane = useAppStore.getState().activePaneId;
    const chart = getChart(pane)?.vela;
    const handle = chart?.indicators().find((h) => h.id === id);
    if (handle) fn(handle);
  };

  type NativeRow = { key: string; kind: "native"; entry: CatalogEntry; script?: undefined };
  type PineRow = { key: string; kind: "pine"; entry?: undefined; script: PineScript };
  type Row = NativeRow | PineRow;

  const matches = (name: string): boolean => !query || name.toLowerCase().includes(query);

  const nativeRows: Row[] = catalogRows
    .filter(({ entry }) => (category === "All" || entry.category === category) && matches(entry.title))
    .map(({ entry, key }) => ({ key, kind: "native" as const, entry }));
  const favoriteRows: Row[] = favorites
    .map((key): Row | null => {
      const native = VELA_INDICATOR_CATALOG.find((e) => e.type === key);
      if (native) return { key, kind: "native", entry: native };
      const scriptId = key.replace(/^pine:/, "");
      const script = scripts.find((s) => s.id === scriptId);
      if (script) return { key, kind: "pine", script };
      return null; // a favorite whose script was deleted — drop it from the view
    })
    .filter((row): row is Row => row !== null);
  const scriptRows = scripts.filter((s) => matches(s.name));

  const rowsList =
    tab === "Indicators"
      ? nativeRows
      : tab === "Favorites"
        ? favoriteRows
        : [];

  const close = () => setOpen(false);

  /** Header drag: ignore presses on controls, then follow the pointer with a transform. */
  const onHeaderPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("button, input, select, textarea, a")) return;
    dragStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      ox: dragRef.current.x,
      oy: dragRef.current.y,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onHeaderPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    if (!start || !panelRef.current) return;
    dragRef.current = { x: start.ox + (e.clientX - start.x), y: start.oy + (e.clientY - start.y) };
    panelRef.current.style.transform = `translate(${dragRef.current.x}px, ${dragRef.current.y}px)`;
  };
  const onHeaderPointerUp = () => {
    dragStartRef.current = null;
  };

  const emptyTitle =
    tab === "Favorites"
      ? "Nothing pinned yet"
      : tab === "My scripts"
        ? "No scripts in the library"
        : "No indicators match";

  return (
    <DialogBackdrop clear zIndex={70} onClose={close} className="p-3 sm:p-5">
      <div
        ref={panelRef}
        data-indicators-dialog
        role="dialog"
        aria-modal="true"
        aria-labelledby="indicators-dialog-title"
        className="flex h-[min(680px,calc(100vh-24px))] w-max min-w-[min(600px,calc(100vw-24px))] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-[12px] border border-(--app-border) bg-(--app-elevated) shadow-(--app-shadow-dialog)"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex min-h-0 flex-1 flex-col bg-(--app-panel)">
          {/* Header */}
          <div
            className="flex shrink-0 cursor-move items-center gap-2.5 border-b border-(--app-border)/70 bg-[color-mix(in_srgb,var(--app-text)_4.5%,var(--app-panel))] py-3 pl-5 pr-[13px]"
            onPointerDown={onHeaderPointerDown}
            onPointerMove={onHeaderPointerMove}
            onPointerUp={onHeaderPointerUp}
            onPointerCancel={onHeaderPointerUp}
          >
            <span
              id="indicators-dialog-title"
              className="shrink-0 select-none whitespace-nowrap text-[length:var(--app-fs-16)] font-semibold tracking-[0.2px] text-(--app-text)"
            >
              Indicators
            </span>
            <div className="command-center-search flex h-[34px] min-w-0 flex-1 items-center gap-2 rounded-[8px] border border-(--app-border) pl-3 pr-2 transition-colors">
              <Search size={14} aria-hidden="true" className="shrink-0 text-(--app-meta)" />
              <input
                autoFocus
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") close();
                }}
                aria-label="Search indicators"
                placeholder="Search all indicators"
                className="indicators-search-input command-center-search-input min-w-0 flex-1 bg-transparent text-[length:var(--app-fs-13)] text-(--app-text) outline-none placeholder:text-(--app-meta)"
              />
              {q ? (
                <button
                  type="button"
                  onClick={() => setQ("")}
                  className="shrink-0 text-(--app-meta) hover:text-(--app-text)"
                  aria-label="Clear search"
                >
                  <X size={13} />
                </button>
              ) : null}
            </div>
            {/* Main category tabs: in the header row, right of the search bar and
                left of the close button. */}
            <nav
              aria-label="Indicator sections"
              className="command-center-inline-categories flex shrink-0 items-center gap-1.5 overflow-x-auto"
            >
              {TABS.map((t) => (
                <button
                  key={t}
                  type="button"
                  aria-pressed={tab === t}
                  onClick={() => setTab(t)}
                  className="command-center-category-tab h-[30px] shrink-0 whitespace-nowrap rounded-[6px] px-3.5 text-[length:var(--app-fs-12-5)] font-medium text-(--app-meta) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--app-meta)/50"
                >
                  {t}
                </button>
              ))}
            </nav>
            <button
              type="button"
              aria-label="Close indicators"
              onClick={close}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] text-(--app-meta) transition-colors hover:text-(--app-text)"
            >
              <X size={15} />
            </button>
          </div>

          {/* Category strip — filters the native catalog by type. On the other tabs it
              stays in the layout (invisible, zero height) so the panel width keeps
              fitting the strip and never resizes when tabs or categories change. */}
          <nav
            aria-label="Indicator categories"
            aria-hidden={tab !== "Indicators" ? true : undefined}
            className="indicators-category-strip flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-(--app-border)/70 bg-[color-mix(in_srgb,var(--app-text)_2%,var(--app-panel))] px-3 py-2.5"
            style={
              tab === "Indicators"
                ? undefined
                : {
                    visibility: "hidden",
                    height: 0,
                    minHeight: 0,
                    paddingTop: 0,
                    paddingBottom: 0,
                    borderBottomWidth: 0,
                    overflow: "hidden",
                    pointerEvents: "none",
                  }
            }
          >
            {(["All", ...VELA_INDICATOR_CATEGORIES] as const).map((c) => (
              <button
                key={c}
                type="button"
                aria-pressed={category === c}
                onClick={() => setCategory(c)}
                className="indicators-subcategory-tab h-[26px] shrink-0 whitespace-nowrap rounded-[6px] px-3 text-[length:var(--app-fs-12)] font-medium text-(--app-meta) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--app-meta)/50"
              >
                {c}
              </button>
            ))}
          </nav>

          {/* Rows */}
          <div ref={listRef} className="mb-3 min-h-0 w-0 min-w-full flex-1 space-y-0.5 overflow-y-auto px-3 py-2">
            {tab === "My scripts" ? (
              <>
                {liveScripts.length > 0 ? (
                  <div className="mb-2">
                    <div className="py-1 text-[length:var(--app-fs-10)] font-semibold uppercase tracking-[0.08em] text-(--app-meta)">
                      On chart
                    </div>
                    {liveScripts.map((l) => (
                      <div key={l.id} className={ROW_CLASS}>
                        <span className={ROW_LEAD}>on chart</span>
                        <span className="min-w-0 truncate text-[length:var(--app-fs-12)] text-(--app-text)">{l.title}</span>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            title={l.visible ? "Hide" : "Show"}
                            aria-label={l.visible ? `Hide ${l.title}` : `Show ${l.title}`}
                            onClick={() =>
                              withLive(l.id, (h) => {
                                h.setVisible(!h.visible);
                                refreshLive();
                              })
                            }
                            className={`${ICON_BTN} opacity-0 group-hover:opacity-100 group-focus-within:opacity-100`}
                          >
                            {l.visible ? <Eye size={13} /> : <EyeOff size={13} />}
                          </button>
                          <button
                            type="button"
                            title="Remove from chart"
                            aria-label={`Remove ${l.title} from chart`}
                            onClick={() =>
                              withLive(l.id, (h) => {
                                h.remove();
                                refreshLive();
                              })
                            }
                            className={`${ICON_BTN} opacity-0 group-hover:opacity-100 group-focus-within:opacity-100`}
                          >
                            <X size={13} />
                          </button>
                          <button
                            type="button"
                            title={fav(l.id) ? "Unpin from favorites" : "Pin to favorites"}
                            aria-label={fav(l.id) ? `Unpin ${l.title} from favorites` : `Pin ${l.title} to favorites`}
                            onClick={() => toggleFavorite(l.id)}
                            className={`${ICON_BTN} ${fav(l.id) ? "text-[var(--app-accent)]" : ""}`}
                          >
                            <Diamond size={13} fill={fav(l.id) ? "currentColor" : "none"} />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}
                {scriptRows.length ? (
                  scriptRows.map((s) => (
                    <div key={s.id} className={ROW_CLASS}>
                      <span className={ROW_LEAD}>pine</span>
                      <button
                        type="button"
                        className="min-w-0 truncate text-left text-[length:var(--app-fs-12)] text-(--app-text) hover:underline"
                        onClick={() => {
                          runScript(s);
                          close();
                        }}
                        title="Run on the active chart"
                      >
                        {s.name}
                      </button>
                      <div className="flex shrink-0 items-center gap-1">
                        <Code2 size={13} className="shrink-0 text-(--app-meta)" aria-hidden="true" />
                        <button
                          type="button"
                          title="Delete script"
                          aria-label={`Delete ${s.name}`}
                          onClick={() => deleteScript(s.id)}
                          className={`${ICON_BTN} opacity-0 hover:text-(--app-down) group-hover:opacity-100 group-focus-within:opacity-100`}
                        >
                          <Trash2 size={13} />
                        </button>
                        <button
                          type="button"
                          title={fav(`pine:${s.id}`) ? "Unpin from favorites" : "Pin to favorites"}
                          aria-label={fav(`pine:${s.id}`) ? `Unpin ${s.name} from favorites` : `Pin ${s.name} to favorites`}
                          onClick={() => toggleFavorite(`pine:${s.id}`)}
                          className={`${ICON_BTN} ${fav(`pine:${s.id}`) ? "text-[var(--app-accent)]" : ""}`}
                        >
                          <Diamond size={13} fill={fav(`pine:${s.id}`) ? "currentColor" : "none"} />
                        </button>
                      </div>
                    </div>
                  ))
                ) : (
                  <div className="flex min-h-[220px] flex-col items-center justify-center text-center">
                    <p className="text-[length:var(--app-fs-13)] font-medium text-(--app-text)">No scripts in the library</p>
                    <p className="mt-1 text-[length:var(--app-fs-11)] text-(--app-meta)">
                      Write one in the Pine editor (right dock → Pine scripts).
                    </p>
                  </div>
                )}
              </>
            ) : rowsList.length > 0 ? (
              rowsList.map(({ key, kind, entry, script }) => {
                const favKey = kind === "native" ? key : `pine:${script!.id}`;
                const onChart = kind === "native" && presentTypes.includes(key);
                return (
                  <div
                    key={favKey}
                    className={`${ROW_CLASS} cursor-pointer`}
                    onClick={() => {
                      if (kind === "native") addNative(key);
                      else {
                        runScript(script!);
                        close();
                      }
                    }}
                  >
                    <span className={ROW_LEAD}>{kind === "native" ? velaIndicatorCategory(key) : "maws"}</span>
                    <span className="min-w-0 truncate text-[length:var(--app-fs-12)] text-(--app-text)">
                      {kind === "native" ? entry!.title : script!.name}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      {onChart ? (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            removeNative(key);
                          }}
                          className="flex h-6 select-none items-center whitespace-nowrap rounded-[4px] px-1.5 text-[length:var(--app-fs-10)] font-medium leading-none text-(--app-down) opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 pointer-events-none hover:bg-(--app-down)/10"
                        >
                          Remove from chart
                        </button>
                      ) : (
                        <span
                          aria-hidden="true"
                          className="flex h-6 select-none items-center whitespace-nowrap px-1.5 text-[length:var(--app-fs-10)] font-medium leading-none text-(--app-meta) opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
                        >
                          Add to chart
                        </span>
                      )}
                      <button
                        type="button"
                        title={fav(favKey) ? "Remove from favorites" : "Add to favorites"}
                        aria-label={fav(favKey) ? "Remove from favorites" : "Add to favorites"}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleFavorite(favKey);
                        }}
                        className={`${ICON_BTN} ${
                          fav(favKey) ? "text-[var(--app-accent)]" : "opacity-0 hover:text-(--app-text) group-hover:opacity-100 group-focus-within:opacity-100"
                        }`}
                      >
                        <Diamond size={13} fill={fav(favKey) ? "currentColor" : "none"} />
                      </button>
                    </div>
                  </div>
                );
              })
            ) : (
              <div className="flex min-h-[220px] flex-col items-center justify-center text-center">
                <Search size={20} className="mb-3 text-(--app-muted)" aria-hidden="true" />
                <p className="text-[length:var(--app-fs-13)] font-medium text-(--app-text)">{emptyTitle}</p>
                <p className="mt-1 text-[length:var(--app-fs-11)] text-(--app-meta)">
                  {tab === "Favorites"
                    ? "Click the diamond on an indicator or a script."
                    : "Try another name."}
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    </DialogBackdrop>
  );
}
