"use client";

import { useEffect, useRef } from "react";
import { AlertsPanel } from "@/components/alerts/AlertsPanel";
import { NewsCalendarPanel } from "@/components/calendar/NewsCalendarPanel";
import { JournalPreviewPanel } from "@/components/journal/JournalPreviewPanel";
import { TapePanel } from "@/components/orderflow/TapePanel";
import { DomLadderPanel } from "@/components/orderflow/DomLadderPanel";
import { ObjectTree } from "@/components/objects/ObjectTree";
import { PineScriptsPanel } from "@/components/pine/PineScriptsPanel";
import { StrategyScreener } from "@/components/maws/StrategyScreener";
import { StrategySymbolPanel } from "@/components/maws/StrategySymbolPanel";
import { useAppStore } from "@/lib/store";
import { clampRightPanelWidth, RIGHT_PANEL_DEFAULT_WIDTH, RIGHT_PANEL_RESERVED_WIDTH } from "@/lib/panel-layout";
import { PanelResizeHandle } from "@/components/ui/PanelResizeHandle";
import type { DockId } from "@/types";

const SYMBOL_PANEL_MIN_HEIGHT = 120;
const SYMBOL_PANEL_DEFAULT_HEIGHT = 280;

function clampSymbolPanelHeight(value: number, available: number): number {
  return Math.round(Math.min(Math.max(value, SYMBOL_PANEL_MIN_HEIGHT), Math.max(available, SYMBOL_PANEL_MIN_HEIGHT)));
}

function resolveDock(dock: DockId | string): DockId {
  // Migrate removed docks to their replacements.
  if (dock === "watchlist" || dock === "screener") return "strategy";
  if (dock === "news") return "calendar";
  // The console is a full page now; never leave the body blank behind a rail click.
  if (dock === "admin") return "journal";
  return dock as DockId;
}

/** The active chart pane's symbol, whatever dock is showing above the panel. */
function SymbolPanelFooter() {
  const symbol = useAppStore((s) => s.panes.find((p) => p.id === s.activePaneId)?.symbol);
  if (!symbol) return null;
  return <StrategySymbolPanel symbol={symbol} />;
}

export function RightSidebar() {
  // Panel body + rail share the rightOpen master flag for a full fold (the
  // top-bar arrow's job); rightPanelOpen alone folds only this panel body and
  // leaves the rail on screen.
  const open = useAppStore((s) => s.rightOpen && s.rightPanelOpen);
  const width = useAppStore((s) => s.rightWidth);
  const setRightWidth = useAppStore((s) => s.setRightWidth);
  const dock = useAppStore((s) => s.rightDock);
  const effectiveDock = resolveDock(dock);
  const symbolPanelDocked = useAppStore((s) => s.symbolPanelDocked);
  const symbolPanelHeight = useAppStore((s) => s.symbolPanelHeight);
  const setSymbolPanelHeight = useAppStore((s) => s.setSymbolPanelHeight);
  const panelWidth = clampRightPanelWidth(width);

  const asideRef = useRef<HTMLElement>(null);
  const symbolPanelHeightRef = useRef(symbolPanelHeight);
  const symbolPanelDragStartRef = useRef<number | null>(null);
  // Keep the stored height usable across window resizes: the card may claim
  // most of the sidebar, so re-clamp it whenever the sidebar height changes.
  useEffect(() => {
    symbolPanelHeightRef.current = symbolPanelHeight;
  }, [symbolPanelHeight]);

  useEffect(() => {
    const aside = asideRef.current;
    if (!aside || symbolPanelDocked) return;
    const fit = () => {
      const next = clampSymbolPanelHeight(symbolPanelHeightRef.current, aside.clientHeight - SYMBOL_PANEL_MIN_HEIGHT);
      symbolPanelHeightRef.current = next;
      setSymbolPanelHeight(next);
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(aside);
    return () => observer.disconnect();
  }, [open, setSymbolPanelHeight, symbolPanelDocked]);

  if (!open) return null;

  return (
    <aside
      ref={asideRef}
      className="relative flex shrink-0 flex-col border-l"
      style={{
        width: panelWidth,
        // Keep 120px for the chart and 44px for the shortcut rail on narrow screens.
        maxWidth: `max(0px, calc(100vw - ${RIGHT_PANEL_RESERVED_WIDTH}px))`,
        background: "var(--app-panel)",
        borderColor: "var(--app-border)",
      }}
    >
      <div className="flex min-h-0 flex-1 flex-col">
        <PanelResizeHandle
          axis="horizontal"
          title="Drag to resize the right panel"
          onResize={(delta) => setRightWidth(panelWidth - delta)}
          onReset={() => setRightWidth(RIGHT_PANEL_DEFAULT_WIDTH)}
        />
        {effectiveDock === "strategy" && (
          <div className="min-h-0 flex-1">
            <StrategyScreener />
          </div>
        )}
        {effectiveDock === "alerts" && (
          <div className="min-h-0 flex-1">
            <AlertsPanel />
          </div>
        )}
        {effectiveDock === "calendar" && (
          <div className="min-h-0 flex-1">
            <NewsCalendarPanel />
          </div>
        )}
        {effectiveDock === "objects" && (
          <div className="min-h-0 flex-1">
            <ObjectTree />
          </div>
        )}
        {effectiveDock === "scripts" && (
          <div className="min-h-0 flex-1">
            <PineScriptsPanel />
          </div>
        )}
        {effectiveDock === "journal" && (
          <div className="min-h-0 flex-1">
            <JournalPreviewPanel />
          </div>
        )}
        {effectiveDock === "tape" && (
          <div className="min-h-0 flex-1">
            <TapePanel />
          </div>
        )}
        {effectiveDock === "depth" && (
          <div className="min-h-0 flex-1">
            <DomLadderPanel />
          </div>
        )}
      </div>
      {/* ── active-symbol detail panel, pinned under every dock tab; reads the
          dock flag itself and collapses to the compact strip when docked.
          The expanded card gets a user-dragged height; the strip rides the
          bottom with no splitter. */}
      {!symbolPanelDocked && (
        <PanelResizeHandle
          axis="vertical"
          title="Drag to resize the symbol panel"
          onResize={(delta) => {
            const aside = asideRef.current;
            const available = (aside?.clientHeight ?? 600) - SYMBOL_PANEL_MIN_HEIGHT;
            const startHeight =
              symbolPanelDragStartRef.current ?? symbolPanelHeightRef.current;
            symbolPanelDragStartRef.current = startHeight;
            const next = clampSymbolPanelHeight(startHeight - delta, available);
            symbolPanelHeightRef.current = next;
            setSymbolPanelHeight(next);
          }}
          onResizeEnd={() => {
            symbolPanelDragStartRef.current = null;
            try {
              setSymbolPanelHeight(symbolPanelHeightRef.current);
            } catch { /* store update is already complete */ }
          }}
          onReset={() => {
            symbolPanelDragStartRef.current = null;
            symbolPanelHeightRef.current = SYMBOL_PANEL_DEFAULT_HEIGHT;
            setSymbolPanelHeight(SYMBOL_PANEL_DEFAULT_HEIGHT);
          }}
        >
          <div className="absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-(--app-border)" />
        </PanelResizeHandle>
      )}
      <div
        className={symbolPanelDocked ? "flex shrink-0 flex-col" : "flex min-h-0 shrink-0 flex-col overflow-hidden"}
        style={symbolPanelDocked ? undefined : { height: symbolPanelHeight }}
      >
        <SymbolPanelFooter />
      </div>
    </aside>
  );
}
