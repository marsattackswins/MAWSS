"use client";

/**
 * React glue for the order-flow views.
 *
 * Each hook owns one model and one stream subscription for the active pane.
 * The subscription exists only while the hook is mounted (the panel/footer that
 * needs it), so closing the panel closes the socket and stops every timer.
 * Trades are applied to the model on arrival and painted once per animation
 * frame (see `frame-batch.ts`).
 */
import { useEffect, useRef, useState } from "react";
import { toBinanceSymbol } from "@/lib/market/binance-intervals";
import { timeframeSeconds } from "@/lib/timeframes";
import { appSymbolForStreams, normalizeAggTradeEvent, type AggTrade } from "./agg-trade";
import { fetchAggTrades } from "./agg-trades-rest";
import { useIsomorphicLayoutEffect } from "./use-isomorphic-layout";
import {
  SNAPSHOT_MAX_AGE_MS,
  TAPE_FIRST_PAINT_TRADES,
  cacheLiquidationSnapshot,
  cacheTapeSnapshot,
  cacheTapeTrades,
  peekLiquidationSnapshot,
  peekTapeSnapshot,
  peekTapeTrades,
} from "./warm-cache";
import { DeltaTracker, emptyDeltaSnapshot, type DeltaSnapshot } from "./delta-model";
import { createFrameBatcher } from "./frame-batch";
import {
  aggTradeStreamName,
  ALL_FORCE_ORDERS_STREAM,
  orderflowStreams,
  type OrderflowStatus,
} from "./streams";
import { normalizeLiquidationEvents, type Liquidation } from "./liquidation";
import {
  emptyLiquidationSnapshot,
  LIQUIDATION_CAPACITY,
  LIQUIDATION_RENDER_ROWS,
  LiquidationModel,
  type LiquidationSnapshot,
} from "./liquidation-model";
import { liquidationStore } from "./liquidation-store";
import {
  emptyTapeSnapshot,
  TAPE_CAPACITY,
  TAPE_RENDER_ROWS,
  TapeModel,
  type TapeSnapshot,
} from "./tape-model";
import type { Timeframe } from "@/types";

export type TapeFeed = { snapshot: TapeSnapshot; status: OrderflowStatus };

function filterFrozenSnapshot(
  snapshot: TapeSnapshot,
  minimumNotionalUsd: number,
): TapeSnapshot {
  const rows = minimumNotionalUsd > 0
    ? snapshot.rows.filter((row) => row.price * row.qty >= minimumNotionalUsd)
    : snapshot.rows;
  return { ...snapshot, rows: rows.slice(0, TAPE_RENDER_ROWS) };
}

/** Live time & sales for one symbol; `paused` freezes the painted rows only. */
export function useTapeFeed(
  symbol: string,
  paused = false,
  minimumNotionalUsd = 0,
): TapeFeed {
  const [snapshot, setSnapshot] = useState<TapeSnapshot>(emptyTapeSnapshot);
  const [status, setStatus] = useState<OrderflowStatus>("idle");
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const minimumNotionalUsdRef = useRef(minimumNotionalUsd);
  minimumNotionalUsdRef.current = minimumNotionalUsd;
  const modelRef = useRef<TapeModel | null>(null);
  const pausedSnapshotRef = useRef<TapeSnapshot | null>(null);

  useIsomorphicLayoutEffect(() => {
    modelRef.current = null;
    pausedSnapshotRef.current = null;
    if (!symbol) {
      setSnapshot(emptyTapeSnapshot());
      setStatus("idle");
      return;
    }
    const contract = appSymbolForStreams(symbol);
    const model = new TapeModel();
    modelRef.current = model;
    // Seed from the last known snapshot so the first paint already has rows.
    const cached = peekTapeSnapshot(contract);
    if (cached && cached.rows.length > 0) {
      model.ingestBackfill(
        cached.rows.map(({ id, timeMs, price, qty, side }) => ({ id, timeMs, price, qty, side })),
      );
    }
    if (pausedRef.current) {
      pausedSnapshotRef.current = model.snapshot(TAPE_CAPACITY);
      setSnapshot(filterFrozenSnapshot(pausedSnapshotRef.current, minimumNotionalUsdRef.current));
    } else {
      setSnapshot(model.snapshot(TAPE_RENDER_ROWS, minimumNotionalUsdRef.current));
    }
    const stream = aggTradeStreamName(toBinanceSymbol(contract));
    let disposed = false;
    const batcher = createFrameBatcher(() => {
      if (modelRef.current !== model) return;
      const nextSnapshot = model.snapshot(TAPE_RENDER_ROWS, minimumNotionalUsdRef.current);
      cacheTapeSnapshot(contract, nextSnapshot);
      setSnapshot(nextSnapshot);
      // Paint and status land together, so the header never trails the rows.
      const next = orderflowStreams.getStatus(stream);
      setStatus((prev) => (prev === next ? prev : next));
    });
    const off = orderflowStreams.subscribe(stream, (frame) => {
      const event = normalizeAggTradeEvent(frame.data);
      if (!event || event.symbol !== contract) return;
      if (!model.ingest(event.trade)) return;
      // Paused: keep ingesting (dedupe stays exact) but do not repaint.
      if (pausedRef.current) return;
      batcher();
    });
    setStatus(orderflowStreams.getStatus(stream));
    // Paint recent prints at once instead of waiting for the first live trade.
    const applyBackfill = (trades: AggTrade[]) => {
      if (disposed || modelRef.current !== model || trades.length === 0) return;
      if (!model.ingestBackfill(trades)) return;
      if (!pausedRef.current) {
        const nextSnapshot = model.snapshot(TAPE_RENDER_ROWS, minimumNotionalUsdRef.current);
        cacheTapeSnapshot(contract, nextSnapshot);
        setSnapshot(nextSnapshot);
      }
    };
    // Seed from any cached trades at once (even older ones), then refresh if
    // the cache is older than the reuse window.
    const seedTrades = peekTapeTrades(contract, SNAPSHOT_MAX_AGE_MS);
    if (seedTrades) applyBackfill(seedTrades);
    const freshTrades = peekTapeTrades(contract);
    if (!freshTrades) {
      void fetchAggTrades(symbol, {
        latest: true,
        limit: TAPE_FIRST_PAINT_TRADES,
        pages: 1,
        budgetKey: `${contract}:tape`,
      }).then((result) => {
        if (disposed || modelRef.current !== model) return;
        if (result.trades.length > 0) cacheTapeTrades(contract, result.trades);
        applyBackfill(result.trades);
      });
    }
    const statusTimer = window.setInterval(
      () => setStatus(orderflowStreams.getStatus(stream)),
      1_000,
    );
    return () => {
      disposed = true;
      off();
      batcher.cancel();
      window.clearInterval(statusTimer);
      if (modelRef.current === model) modelRef.current = null;
    };
  }, [symbol]);

  // Keep the frozen rows selectable, and paint anything received after resume.
  useEffect(() => {
    const model = modelRef.current;
    if (!model) return;
    if (paused) {
      pausedSnapshotRef.current ??= model.snapshot(TAPE_CAPACITY);
      setSnapshot(filterFrozenSnapshot(pausedSnapshotRef.current, minimumNotionalUsd));
      return;
    }
    pausedSnapshotRef.current = null;
    setSnapshot(model.snapshot(TAPE_RENDER_ROWS, minimumNotionalUsd));
  }, [paused, minimumNotionalUsd]);

  return { snapshot, status };
}

export type LiquidationFeed = {
  snapshot: LiquidationSnapshot;
  status: OrderflowStatus;
};

function filterFrozenLiquidationSnapshot(
  snapshot: LiquidationSnapshot,
  minimumNotionalUsd: number,
): LiquidationSnapshot {
  const rows = minimumNotionalUsd > 0
    ? snapshot.rows.filter((row) => row.price * row.qty >= minimumNotionalUsd)
    : snapshot.rows;
  return { ...snapshot, rows: rows.slice(0, LIQUIDATION_RENDER_ROWS) };
}

type SymbolLiquidationListener = (liquidation: Liquidation) => void;
const liquidationListeners = new Map<string, Set<SymbolLiquidationListener>>();
let collectorRefs = 0;
let stopCollectorStream: (() => void) | null = null;
let stopUnloadListener: (() => void) | null = null;

function subscribeSymbolLiquidations(
  symbol: string,
  listener: SymbolLiquidationListener,
): () => void {
  let listeners = liquidationListeners.get(symbol);
  if (!listeners) {
    listeners = new Set();
    liquidationListeners.set(symbol, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = liquidationListeners.get(symbol);
    current?.delete(listener);
    if (current && current.size === 0) liquidationListeners.delete(symbol);
  };
}

function acquireLiquidationCollector(): () => void {
  collectorRefs += 1;
  if (collectorRefs === 1) {
    void liquidationStore.startSession();
    stopCollectorStream = orderflowStreams.subscribe(ALL_FORCE_ORDERS_STREAM, (frame) => {
      for (const event of normalizeLiquidationEvents(frame.data)) {
        liquidationStore.enqueue(event.symbol, event.liquidation);
        const listeners = liquidationListeners.get(event.symbol);
        if (!listeners) continue;
        for (const listener of [...listeners]) {
          try {
            listener(event.liquidation);
          } catch {
            /* isolate failing listener */
          }
        }
      }
    });
    if (typeof window !== "undefined") {
      const onPageHide = () => {
        void liquidationStore.flush();
      };
      window.addEventListener("pagehide", onPageHide);
      stopUnloadListener = () => window.removeEventListener("pagehide", onPageHide);
    }
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    collectorRefs = Math.max(0, collectorRefs - 1);
    if (collectorRefs === 0) {
      stopCollectorStream?.();
      stopCollectorStream = null;
      stopUnloadListener?.();
      stopUnloadListener = null;
      void liquidationStore.stopSession();
    }
  };
}

/** Public liquidation events for the active symbol; persists 12h in IndexedDB. */
export function useLiquidationFeed(
  symbol: string,
  paused = false,
  minimumNotionalUsd = 0,
): LiquidationFeed {
  const [snapshot, setSnapshot] = useState<LiquidationSnapshot>(emptyLiquidationSnapshot);
  const [status, setStatus] = useState<OrderflowStatus>("idle");
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const minimumNotionalUsdRef = useRef(minimumNotionalUsd);
  minimumNotionalUsdRef.current = minimumNotionalUsd;
  const modelRef = useRef<LiquidationModel | null>(null);
  const pausedSnapshotRef = useRef<LiquidationSnapshot | null>(null);
  const hasSymbol = Boolean(symbol);

  // Keep !forceOrder@arr open across symbol switches while a chart symbol is active.
  useEffect(() => (hasSymbol ? acquireLiquidationCollector() : undefined), [hasSymbol]);

  useIsomorphicLayoutEffect(() => {
    modelRef.current = null;
    pausedSnapshotRef.current = null;
    if (!symbol) {
      setSnapshot(emptyLiquidationSnapshot());
      setStatus("idle");
      return;
    }

    let disposed = false;
    const contract = appSymbolForStreams(symbol);
    const model = new LiquidationModel();
    modelRef.current = model;
    // Paint the last known rows at once; the store load refreshes them next.
    const cached = peekLiquidationSnapshot(contract);
    if (cached && cached.rows.length > 0) {
      model.hydrate(cached.rows, cached.trackingStartedAt);
    }
    const paintSnapshot = () => {
      if (pausedRef.current) {
        pausedSnapshotRef.current = model.snapshot(LIQUIDATION_CAPACITY);
        setSnapshot(
          filterFrozenLiquidationSnapshot(
            pausedSnapshotRef.current,
            minimumNotionalUsdRef.current,
          ),
        );
      } else {
        setSnapshot(model.snapshot(LIQUIDATION_RENDER_ROWS, minimumNotionalUsdRef.current));
      }
    };
    paintSnapshot();

    const batcher = createFrameBatcher(() => {
      if (modelRef.current !== model) return;
      const nextSnapshot = model.snapshot(LIQUIDATION_RENDER_ROWS, minimumNotionalUsdRef.current);
      cacheLiquidationSnapshot(contract, model.snapshot(LIQUIDATION_CAPACITY));
      setSnapshot(nextSnapshot);
      const next = orderflowStreams.getStatus(ALL_FORCE_ORDERS_STREAM);
      setStatus((prev) => (prev === next ? prev : next));
    });
    const off = subscribeSymbolLiquidations(contract, (liquidation) => {
      if (!model.ingest(liquidation)) return;
      if (pausedRef.current) return;
      batcher();
    });
    void liquidationStore.loadSymbol(contract).then((backfill) => {
      if (disposed || modelRef.current !== model) return;
      model.hydrate(backfill.events, backfill.trackingStartedAt);
      cacheLiquidationSnapshot(contract, model.snapshot(LIQUIDATION_CAPACITY));
      paintSnapshot();
    });
    setStatus(orderflowStreams.getStatus(ALL_FORCE_ORDERS_STREAM));
    const statusTimer = window.setInterval(() => {
      if (modelRef.current === model && !pausedRef.current) {
        const snap = model.snapshot(LIQUIDATION_RENDER_ROWS, minimumNotionalUsdRef.current);
        cacheLiquidationSnapshot(contract, snap);
        setSnapshot(snap);
      }
      setStatus(orderflowStreams.getStatus(ALL_FORCE_ORDERS_STREAM));
    }, 1_000);

    return () => {
      disposed = true;
      off();
      batcher.cancel();
      window.clearInterval(statusTimer);
      if (modelRef.current === model) modelRef.current = null;
    };
  }, [symbol]);

  useEffect(() => {
    const model = modelRef.current;
    if (!model) return;
    if (paused) {
      pausedSnapshotRef.current ??= model.snapshot(LIQUIDATION_CAPACITY);
      setSnapshot(
        filterFrozenLiquidationSnapshot(pausedSnapshotRef.current, minimumNotionalUsd),
      );
      return;
    }
    pausedSnapshotRef.current = null;
    setSnapshot(model.snapshot(LIQUIDATION_RENDER_ROWS, minimumNotionalUsd));
  }, [paused, minimumNotionalUsd]);

  return { snapshot, status };
}

export type DeltaFeed = { snapshot: DeltaSnapshot; status: OrderflowStatus };

/** Per-bar delta and CVD for the pane's timeframe, backfilled once on mount. */
export function useDeltaFeed(symbol: string, timeframe: Timeframe): DeltaFeed {
  const seconds = timeframeSeconds(timeframe);
  const [snapshot, setSnapshot] = useState<DeltaSnapshot>(() => emptyDeltaSnapshot(seconds));
  const [status, setStatus] = useState<OrderflowStatus>("idle");
  const modelRef = useRef<DeltaTracker | null>(null);

  useEffect(() => {
    modelRef.current = null;
    setSnapshot(emptyDeltaSnapshot(seconds));
    if (!symbol) {
      setStatus("idle");
      return;
    }
    let disposed = false;
    const model = new DeltaTracker(seconds);
    modelRef.current = model;
    const batcher = createFrameBatcher(() => {
      if (modelRef.current !== model) return;
      setSnapshot(model.snapshot());
      const next = orderflowStreams.getStatus(stream);
      setStatus((prev) => (prev === next ? prev : next));
    });
    const contract = appSymbolForStreams(symbol);
    const stream = aggTradeStreamName(toBinanceSymbol(contract));
    const off = orderflowStreams.subscribe(stream, (frame) => {
      const event = normalizeAggTradeEvent(frame.data);
      if (!event || event.symbol !== contract) return;
      if (!model.ingest(event.trade)) return;
      batcher();
    });
    setStatus(orderflowStreams.getStatus(stream));
    const statusTimer = window.setInterval(
      () => setStatus(orderflowStreams.getStatus(stream)),
      1_000,
    );

    // One bounded backfill for the bar that was forming when the panel opened.
    const barMs = Math.max(1, seconds) * 1_000;
    const fromMs = Math.floor(Date.now() / barMs) * barMs;
    void fetchAggTrades(symbol, { fromMs }).then((result) => {
      if (disposed || modelRef.current !== model) return;
      if (result.trades.length > 0) model.ingestBackfill(result.trades);
      // Nothing merged: the forming bar stays labelled "since connect".
      if (result.trades.length === 0 || !result.complete) model.markBackfillAttempt();
      batcher();
    });

    return () => {
      disposed = true;
      off();
      batcher.cancel();
      window.clearInterval(statusTimer);
      if (modelRef.current === model) modelRef.current = null;
    };
  }, [symbol, seconds]);

  return { snapshot, status };
}
