"use client";

/**
 * Keeps the active chart symbol's order-flow data warm in the background (REST
 * only). Opening Tape, Liquidations or DOM then paints on the first frame.
 * Refreshes every 15 s so a panel opened minutes after page load still has a
 * fresh page of trades and a fresh book snapshot ready.
 */
import { useEffect } from "react";
import { useAppStore } from "@/lib/store";
import { warmOrderflow } from "./warm-cache";

export const WARM_REFRESH_MS = 15_000;

export function useOrderflowWarmup(active: boolean): void {
  const symbol = useAppStore(
    (s) => s.panes.find((p) => p.id === s.activePaneId)?.symbol ?? "",
  );

  useEffect(() => {
    if (!active || !symbol) return;
    let cancelled = false;
    const run = () => {
      if (!cancelled) void warmOrderflow(symbol);
    };
    run();
    const timer = window.setInterval(run, WARM_REFRESH_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [active, symbol]);
}
