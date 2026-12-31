"use client";

import { ChartContextMenu } from "@/components/charts/ChartContextMenu";
import { VelaWorkspaceHost } from "@/components/charts/VelaWorkspaceHost";
import { IndicatorsDialog } from "@/components/indicators/IndicatorsDialog";
import { SettingsModal } from "@/components/settings/SettingsModal";
import { IndicatorSettingsModal } from "@/components/settings/IndicatorSettingsModal";
import { DrawingSettingsModal } from "@/components/settings/DrawingSettingsModal";
import { BrokerDialog } from "@/components/trading/BrokerDialog";
import { FreezeBanner } from "@/components/trading/FreezeBanner";
import { BuySellContextMenu } from "@/components/trading/BuySellContextMenu";
import { ReplayBar } from "@/components/replay/ReplayBar";
import { BottomPanel } from "@/components/shell/BottomPanel";
import { RightDock } from "@/components/shell/RightDock";
import { RightSidebar } from "@/components/shell/RightSidebar";
import { TopBar } from "@/components/shell/TopBar";
import { getChart, getLastCrosshair, getWorkspace } from "@/lib/chart-registry";
import { restoreServerProfile } from "@/lib/live/bridge";
import { liveApi } from "@/lib/live/api";
import { useLiveStore } from "@/lib/live/store";
import { mawsFeed } from "@/lib/maws/feed";
import { loadUniverseFromBinance } from "@/lib/maws/universe";
import {
  commandById,
  matchCommand,
  type CommandContext,
  type CommandId,
} from "@/lib/commands";
import { getCommandShortcuts } from "@/lib/shortcut-bindings";

import { getWorkspaceDocument, switchWorkspace } from "@/lib/workspaces";
import { useActivePane, useAppStore } from "@/lib/store";
import { timeframeSeconds } from "@/lib/timeframes";
import { newClientOrderId, submitOrderFromUi } from "@/lib/trading/ui-orders";
import { FastDebugOverlay } from "@/components/trading/FastDebugOverlay";
import { StreamSafetyBanner } from "@/components/trading/StreamSafetyBanner";
import {
  dispatchCancelOrder,
  dispatchClosePosition,
} from "@/lib/trading/dispatch";
import {
  formatMarginLabel,
  resolveOrderQty,
  resolveSymbolTrading,
} from "@/lib/trading/symbol-settings";
import { useSyncHotSymbols } from "@/lib/use-quotes";
import { useAlertWatcher } from "@/lib/use-alert-watcher";
import { applyAppTheme } from "@/lib/app-theme";
import { orderflowAutoStart } from "@/lib/orderflow/feature";
import { useOrderflowWarmup } from "@/lib/orderflow/use-orderflow-warmup";
import { useRouter } from "next/navigation";
import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

type ChartRange = "1D" | "5D" | "1M" | "3M" | "6M" | "YTD" | "1Y" | "5Y" | "All";
/**
 * Dev-only perf readout (`?perf=1`). The require sits in a branch that folds to
 * `null` when NODE_ENV is "production", so a shipped bundle contains neither the
 * component nor its instrumentation.
 */
const DevPerfOverlay =
  process.env.NODE_ENV === "production"
    ? null
    : // eslint-disable-next-line @typescript-eslint/no-require-imports
      (require("@/components/dev/PerfOverlay") as typeof import("@/components/dev/PerfOverlay"))
        .PerfOverlay;




function rangeSeconds(range: ChartRange): number | null {
  const day = 86400;
  if (range === "All") return null;
  if (range === "1D") return day;
  if (range === "5D") return 5 * day;
  if (range === "1M") return 30 * day;
  if (range === "3M") return 90 * day;
  if (range === "6M") return 180 * day;
  if (range === "1Y") return 365 * day;
  if (range === "5Y") return 5 * 365 * day;
  const now = new Date();
  const start = Date.UTC(now.getUTCFullYear(), 0, 1) / 1000;
  return Math.floor(Date.now() / 1000) - start;
}

function ChartRangeSync() {
  const pane = useActivePane();
  const range = useAppStore((s) => s.range) as ChartRange;
  const previousPaneId = useRef(pane.id);

  useEffect(() => {
    if (previousPaneId.current !== pane.id) {
      previousPaneId.current = pane.id;
      return;
    }
    const handle = getChart(pane.id);
    if (!handle) return;
    const candles = mawsFeed.getCandles(pane.symbol, pane.timeframe);
    const seconds = rangeSeconds(range);
    if (seconds == null) {
      handle.vela.setVisibleRangePreset("ALL");
      return;
    }
    const bars = Math.max(20, Math.round(seconds / timeframeSeconds(pane.timeframe)));
    const tip = candles.at(-1);
    if (!tip) return;
    handle.vela.setVisibleRange({
      from: (tip.time - bars * timeframeSeconds(pane.timeframe)) * 1000,
      to: tip.time * 1000 + 60_000,
    });
  }, [range, pane.id, pane.symbol, pane.timeframe]);

  return null;
}

function LiveNotices() {
  const notices = useLiveStore((s) => s.notices);
  const dismissNotice = useLiveStore((s) => s.dismissNotice);

  useEffect(() => {
    if (notices.length === 0) return;
    const timers = notices.map((n) => window.setTimeout(() => dismissNotice(n.id), 8000));
    return () => timers.forEach((t) => window.clearTimeout(t));
  }, [notices, dismissNotice]);

  if (notices.length === 0) return null;

  return (
    <div className="fixed right-3 bottom-8 z-[90] flex w-[340px] flex-col gap-2">
      {notices.map((n) => (
        <div
          key={n.id}
          role="status"
          className={`flex items-start gap-2 rounded-[4px] border px-3 py-2 text-[length:var(--app-fs-12)] shadow-(--app-shadow-menu) ${
            n.tone === "error"
              ? "border-[var(--app-down)] bg-[color-mix(in_srgb,var(--app-down)_14%,var(--app-elevated))] text-[var(--app-down)]"
              : n.tone === "success"
                ? "border-[var(--app-up)] bg-[color-mix(in_srgb,var(--app-up)_14%,var(--app-elevated))] text-[var(--app-up)]"
                : "border-(--app-border) bg-(--app-elevated) text-(--app-text)"
          }`}
        >
          <span className="min-w-0 flex-1 break-words">{n.text}</span>
          <button
            type="button"
            aria-label="Dismiss"
            className="shrink-0 text-(--app-muted) hover:text-(--app-text)"
            onClick={() => dismissNotice(n.id)}
          >
            <X size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}

export function AppShell() {
  const [ready, setReady] = useState(false);
  const appSettings = useAppStore((s) => s.appSettings);
  const closeMenus = useAppStore((s) => s.closeMenus);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const setIndicatorSettingsOpen = useAppStore((s) => s.setIndicatorSettingsOpen);
  const setDrawingSettingsTarget = useAppStore((s) => s.setDrawingSettingsTarget);
  const setBrokerDialogOpen = useAppStore((s) => s.setBrokerDialogOpen);
  const setMaximizedPane = useAppStore((s) => s.setMaximizedPane);
  const router = useRouter();
  const commandRunnerRef = useRef<((id: CommandId) => void) | null>(null);

  const runCommand = (id: CommandId) => {
    const runner = commandRunnerRef.current;
    if (!runner) throw new Error("The command runtime is not ready.");
    runner(id);
  };

  useSyncHotSymbols(ready);
  useAlertWatcher(ready);
  useOrderflowWarmup(ready);

  useEffect(() => {
    applyAppTheme(appSettings);
  }, [appSettings]);

  useEffect(() => {
    if (!ready) return;
    void restoreServerProfile();
  }, [ready]);

  // The order-flow views are closed by default (no sockets, no timers). The
  // measurement builds set NEXT_PUBLIC_MAWS_ORDERFLOW to open the tape for a
  // perf/e2e run; every shipped build leaves it unset.
  useEffect(() => {
    if (!ready || !orderflowAutoStart()) return;
    const s = useAppStore.getState();
    if (s.rightOpen && s.rightPanelOpen && s.rightDock === "tape") return;
    s.setRightDock("tape");
  }, [ready]);

  useEffect(() => {
    mawsFeed.start();
    void loadUniverseFromBinance().then(() => mawsFeed.refreshQuotes());
    const hydrate = () => {
      applyAppTheme(useAppStore.getState().appSettings);
      setReady(true);
    };
    if (useAppStore.persist.hasHydrated()) hydrate();
    const unsub = useAppStore.persist.onFinishHydration(hydrate);
    return () => {
      unsub();
      mawsFeed.stop();
    };
  }, []);

  useEffect(() => {
    // Read the global bindings as soon as the shell mounts — before the store's
    // debounced first write can drop the legacy `shortcuts` field — so the
    // one-time migration from the old workspace document never races it.
    getCommandShortcuts();

    /** Runtime handles the registry actions receive — wired once, in one place. */
    const commandContext = (): CommandContext => ({
      get: () => useAppStore.getState(),
      chart: (paneId) => getChart(paneId),
      workspace: () => getWorkspace(),
      crosshair: () => getLastCrosshair(),
      workspaces: () => {
        const doc = getWorkspaceDocument();
        return { activeId: doc.activeId, ids: doc.items.map((item) => item.id) };
      },
      switchWorkspace,
      navigate: (path) => router.push(path),
      notify: (tone, text) => useLiveStore.getState().notify(tone, text),
      confirm: (message) => window.confirm(message),
      submitOrder: (input) => submitOrderFromUi(input),
      newClientOrderId,
      orderQty: (symbol, price) => resolveOrderQty(symbol, price),
      marginLabel: (symbol) => formatMarginLabel(symbol),
      tradingFor: (symbol) => resolveSymbolTrading(symbol),
      lastPrice: (symbol) => mawsFeed.getQuote(symbol).last || null,
      orders: () =>
        useLiveStore.getState().orders.map((order) => ({
          id: order.id,
          symbol: order.symbol,
        })),
      positions: () =>
        useLiveStore.getState().positions.map((position) => ({
          id: position.id,
          symbol: position.symbol,
          side: position.side,
          qty: position.qty,
        })),
      cancelOrder: (id) => {
        void dispatchCancelOrder(id);
      },
      closePosition: (idOrSymbol) => {
        void dispatchClosePosition(idOrSymbol);
      },
      flattenAll: async () => {
        try {
          const res = await liveApi.flattenAll();
          const closed = res.closedPositions?.length ?? 0;
          const failures = res.failures?.length ?? 0;
          useLiveStore.getState().notify(
            failures > 0 ? "error" : "success",
            `Flatten all: closed ${closed} position(s), canceled ${res.canceledOrderIds?.length ?? 0} order(s)${failures > 0 ? `, ${failures} failure(s)` : ""}.`,
          );
        } catch (error) {
          useLiveStore.getState().notify("error", error instanceof Error ? error.message : "Flatten all failed.");
        }
      },
    });
    commandRunnerRef.current = (id) => {
      if (id !== "settings.shortcuts") {
        useAppStore.getState().setSettingsOpen(false);
      }
      commandById(id).run(commandContext());
    };

    const onKey = (e: KeyboardEvent) => {
      const s = useAppStore.getState();

      if (e.key === "Escape") {
        if (e.defaultPrevented) return;
        if (s.settingsOpen) {
          setSettingsOpen(false);
          return;
        }
        if (s.indicatorSettingsId) {
          setIndicatorSettingsOpen(null);
          return;
        }
        if (s.drawingSettingsTarget) {
          setDrawingSettingsTarget(null);
          return;
        }
        if (s.brokerDialogOpen) {
          setBrokerDialogOpen(false);
          return;
        }
        if (s.contextMenu || s.indicatorMenuOpen || s.layoutMenuOpen) {
          closeMenus();
          return;
        }
        if (s.maximizedPaneId) {
          setMaximizedPane(null);
          return;
        }
        if (s.replay) {
          // Stop Vela replay so live data resumes, then clear the store.
          const workspaceReplay = getWorkspace()?.replay;
          if (workspaceReplay?.state.active) workspaceReplay.stop();
          else {
            const chart = getChart(s.replay.paneId)?.vela;
            if (chart?.replay.state.active) chart.replay.stop();
          }
          s.stopReplay();
          return;
        }
        if (s.replaySeeking) {
          s.setReplaySeeking(false);
          return;
        }
      }

      // Typing guard: a keystroke inside a form control, a contenteditable or a
      // role=textbox editor is TEXT. Esc in a field must never re-arm the cursor
      // tool either; the dismissal stack above still owns dialog Escape.
      if (s.settingsOpen) return;

      const command = matchCommand(e, getCommandShortcuts());
      if (!command) return;
      e.preventDefault();
      command.run(commandContext());
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      commandRunnerRef.current = null;
    };
  }, [
    closeMenus,
    setSettingsOpen,
    setIndicatorSettingsOpen,
    setBrokerDialogOpen,
    setMaximizedPane,
    setDrawingSettingsTarget,
    router,
  ]);

  if (!ready) {
    return <div className="h-screen w-screen bg-[var(--app-bg)]" />;
  }

  return (
    <div
      data-app-shell
      className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--app-bg)] text-[var(--app-text)]"
    >
      <TopBar />
      <FreezeBanner />
      <IndicatorsDialog />
      <div className="flex min-h-0 flex-1">
        <div className="relative z-0 flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="min-h-0 flex-1">
            <VelaWorkspaceHost />
          </div>
          <ChartRangeSync />
          <BottomPanel />
          <ReplayBar />
        </div>
        <RightSidebar />
        {/* The shortcut rail hides with the whole right side: the top-bar arrow
            stows panel + rail together (RightDock returns null on !rightOpen),
            while a rail icon itself folds only its own panel body. */}
        <RightDock />
      </div>

      <SettingsModal onRunCommand={runCommand} />
      <IndicatorSettingsModal />
      <DrawingSettingsModal />
      <BrokerDialog />
      <ChartContextMenu />
      <BuySellContextMenu />
      <LiveNotices />
      <StreamSafetyBanner />
      <FastDebugOverlay />
      {DevPerfOverlay ? <DevPerfOverlay /> : null}
    </div>
  );
}
