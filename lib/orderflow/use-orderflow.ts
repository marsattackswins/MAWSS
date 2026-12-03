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
import { appSymbolForStreams, normalizeAggTradeEvent } from "./agg-trade";
import { fetchAggTrades } from "./agg-trades-rest";
import { DeltaTracker, emptyDeltaSnapshot, type DeltaSnapshot } from "./delta-model";
import { createFrameBatcher } from "./frame-batch";
import { aggTradeStreamName, orderflowStreams, type OrderflowStatus } from "./streams";
import { emptyTapeSnapshot, TapeModel, type TapeSnapshot } from "./tape-model";
import type { Timeframe } from "@/types";

export type TapeFeed = { snapshot: TapeSnapshot; status: OrderflowStatus };

/** Live time & sales for one symbol; `paused` freezes the painted rows only. */
export function useTapeFeed(symbol: string, paused = false): TapeFeed {
  const [snapshot, setSnapshot] = useState<TapeSnapshot>(emptyTapeSnapshot);
  const [status, setStatus] = useState<OrderflowStatus>("idle");
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const modelRef = useRef<TapeModel | null>(null);

  useEffect(() => {
    modelRef.current = null;
    setSnapshot(emptyTapeSnapshot());
    if (!symbol) {
      setStatus("idle");
      return;
    }
    const model = new TapeModel();
    modelRef.current = model;
    setSnapshot(model.snapshot());
    const contract = appSymbolForStreams(symbol);
    const stream = aggTradeStreamName(toBinanceSymbol(contract));
    const batcher = createFrameBatcher(() => {
      if (modelRef.current !== model) return;
      setSnapshot(model.snapshot());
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
    const statusTimer = window.setInterval(
      () => setStatus(orderflowStreams.getStatus(stream)),
      1_000,
    );
    return () => {
      off();
      batcher.cancel();
      window.clearInterval(statusTimer);
      if (modelRef.current === model) modelRef.current = null;
    };
  }, [symbol]);

  // Resuming paints whatever arrived while paused.
  useEffect(() => {
    if (paused) return;
    const model = modelRef.current;
    if (model) setSnapshot(model.snapshot());
  }, [paused]);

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
