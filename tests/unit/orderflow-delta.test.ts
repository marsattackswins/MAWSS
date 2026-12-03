import { describe, expect, test } from "@jest/globals";
import type { AggTrade } from "@/lib/orderflow/agg-trade";
import { DeltaTracker } from "@/lib/orderflow/delta-model";

/**
 * Bar delta / CVD: bar bucketing per timeframe, duplicates, out-of-order
 * trades and the backfill merge with its "since connect" fallback.
 */

// A whole minute (aligned to a 60 s boundary) so bar bucketing is visible.
const BASE = 1_700_000_040_000;

function trade(over: Partial<AggTrade> = {}): AggTrade {
  return { id: 1, timeMs: BASE, price: 100, qty: 1, side: "buy", ...over };
}

describe("bar bucketing", () => {
  test("trades inside one minute share a bar; a new minute starts a new bar", () => {
    const tracker = new DeltaTracker(60);
    tracker.ingest(trade({ id: 1, timeMs: BASE + 1_000, qty: 2, side: "buy" }));
    tracker.ingest(trade({ id: 2, timeMs: BASE + 59_000, qty: 1, side: "sell" }));
    tracker.ingest(trade({ id: 3, timeMs: BASE + 61_000, qty: 4, side: "buy" }));
    const snapshot = tracker.snapshot();
    expect(snapshot.bars).toHaveLength(2);
    expect(snapshot.bars[0]).toMatchObject({ buyQty: 2, sellQty: 1, delta: 1 });
    expect(snapshot.bar).toMatchObject({ buyQty: 4, sellQty: 0, delta: 4 });
    expect(snapshot.cvd).toBe(5);
  });

  test("the bar uses the exchange's own boundary, not receive time", () => {
    const tracker = new DeltaTracker(300);
    const time = BASE + 240_000; // 10:04 within the 10:00–10:05 bar
    expect(tracker.barTimeSec(time)).toBe(Math.floor(time / 1000 / 300) * 300);
    tracker.ingest(trade({ id: 1, timeMs: time, qty: 3 }));
    const snapshot = tracker.snapshot();
    expect(snapshot.bars).toHaveLength(1);
    expect(snapshot.bars[0].timeSec).toBe(tracker.barTimeSec(time));
  });

  test("rejects a non-positive timeframe", () => {
    expect(() => new DeltaTracker(0)).toThrow(/positive/);
    expect(() => new DeltaTracker(Number.NaN)).toThrow(/positive/);
  });
});

describe("duplicates and out-of-order trades", () => {
  test("a redelivered id is counted once", () => {
    const tracker = new DeltaTracker(60);
    expect(tracker.ingest(trade({ id: 5, qty: 2 }))).toBe(true);
    expect(tracker.ingest(trade({ id: 5, qty: 2 }))).toBe(false);
    expect(tracker.snapshot().cvd).toBe(2);
  });

  test("a late trade is added to its own bar", () => {
    const tracker = new DeltaTracker(60);
    tracker.ingest(trade({ id: 2, timeMs: BASE + 61_000, qty: 1, side: "buy" }));
    // Arrives after the newer trade, but belongs to the previous bar.
    expect(tracker.ingest(trade({ id: 1, timeMs: BASE + 1_000, qty: 5, side: "sell" }))).toBe(true);
    const snapshot = tracker.snapshot();
    expect(snapshot.bars[0]).toMatchObject({ sellQty: 5, delta: -5 });
    expect(snapshot.bars[1]).toMatchObject({ buyQty: 1, delta: 1 });
    expect(snapshot.cvd).toBe(-4);
  });

  test("a very late trade still lands in its retained bar", () => {
    const tracker = new DeltaTracker(60);
    tracker.ingest(trade({ id: 100, timeMs: BASE + 10 * 60_000, qty: 1 }));
    tracker.ingest(trade({ id: 99, timeMs: BASE, qty: 2, side: "sell" }));
    const snapshot = tracker.snapshot();
    expect(snapshot.bars[0]).toMatchObject({ timeSec: BASE / 1000, sellQty: 2, delta: -2 });
    expect(snapshot.cvd).toBe(-1);
  });

  test("a negative or NaN quantity is rejected", () => {
    const tracker = new DeltaTracker(60);
    expect(tracker.ingest(trade({ qty: 0 }))).toBe(false);
    expect(tracker.ingest(trade({ qty: Number.NaN }))).toBe(false);
  });
});

describe("backfill", () => {
  test("merges only rows the socket has not already counted", () => {
    const tracker = new DeltaTracker(60);
    tracker.ingest(trade({ id: 10, timeMs: BASE + 5_000, qty: 1, side: "buy" }));
    tracker.ingest(trade({ id: 11, timeMs: BASE + 6_000, qty: 2, side: "sell" }));
    const merged = tracker.ingestBackfill([
      trade({ id: 9, timeMs: BASE + 1_000, qty: 4, side: "buy" }),
      trade({ id: 10, timeMs: BASE + 5_000, qty: 1, side: "buy" }),
      trade({ id: 11, timeMs: BASE + 6_000, qty: 2, side: "sell" }),
      trade({ id: 12, timeMs: BASE + 7_000, qty: 3, side: "buy" }),
    ]);
    expect(merged).toBe(2);
    const snapshot = tracker.snapshot();
    expect(snapshot.bar).toMatchObject({ buyQty: 8, sellQty: 2, delta: 6, backfilled: true });
    expect(snapshot.cvd).toBe(6);
    expect(snapshot.cvdSince).toBe("backfill");
  });

  test("stays 'since connect' when nothing was merged", () => {
    const tracker = new DeltaTracker(60);
    tracker.ingest(trade({ id: 1, qty: 2 }));
    expect(tracker.ingestBackfill([])).toBe(0);
    tracker.markBackfillAttempt();
    const snapshot = tracker.snapshot();
    expect(snapshot.bar?.backfilled).toBe(false);
    expect(snapshot.cvdSince).toBe("connect");
    expect(snapshot.cvd).toBe(2);
  });

  test("merging twice never double-counts", () => {
    const tracker = new DeltaTracker(60);
    const rows = [
      trade({ id: 1, qty: 2, side: "buy" }),
      trade({ id: 2, timeMs: BASE + 1, qty: 1, side: "sell" }),
    ];
    expect(tracker.ingestBackfill(rows)).toBe(2);
    expect(tracker.ingestBackfill(rows)).toBe(0);
    expect(tracker.snapshot().cvd).toBe(1);
  });

  test("a socket redelivery after the backfill is ignored", () => {
    const tracker = new DeltaTracker(60);
    expect(tracker.ingestBackfill([trade({ id: 4, qty: 3 })])).toBe(1);
    expect(tracker.ingest(trade({ id: 4, qty: 3 }))).toBe(false);
    expect(tracker.snapshot().cvd).toBe(3);
  });

  test("a pre-existing bar can be backfilled after a reconnect", () => {
    const tracker = new DeltaTracker(60);
    tracker.ingest(trade({ id: 1, timeMs: BASE + 1_000, qty: 2, side: "buy" }));
    const merged = tracker.ingestBackfill([trade({ id: 1, timeMs: BASE + 1_000, qty: 2, side: "buy" })]);
    expect(merged).toBe(0);
    expect(tracker.snapshot().bars[0].backfilled).toBe(false);
  });
});

describe("bounds", () => {
  test("keeps the newest bars but CVD stays cumulative", () => {
    const tracker = new DeltaTracker(60);
    for (let i = 0; i < 400; i += 1) {
      tracker.ingest(trade({ id: i, timeMs: BASE + i * 60_000, qty: 1, side: "buy" }));
    }
    const snapshot = tracker.snapshot(500);
    expect(snapshot.bars.length).toBeLessThanOrEqual(300);
    expect(snapshot.bars[snapshot.bars.length - 1].timeSec).toBe(
      Math.floor((BASE + 399 * 60_000) / 1000 / 60) * 60,
    );
    expect(snapshot.cvd).toBe(400);
    expect(snapshot.trades).toBe(400);
  });

  test("snapshot limit paints the newest bars only", () => {
    const tracker = new DeltaTracker(60);
    for (let i = 0; i < 10; i += 1) {
      tracker.ingest(trade({ id: i, timeMs: BASE + i * 60_000, qty: 1 }));
    }
    const snapshot = tracker.snapshot(3);
    expect(snapshot.bars).toHaveLength(3);
    expect(snapshot.bar).toEqual(snapshot.bars[2]);
  });

  test("clear resets bars and CVD", () => {
    const tracker = new DeltaTracker(60);
    tracker.ingest(trade({ id: 1, qty: 3 }));
    tracker.clear();
    const snapshot = tracker.snapshot();
    expect(snapshot.bars).toEqual([]);
    expect(snapshot.cvd).toBe(0);
    expect(snapshot.trades).toBe(0);
    expect(snapshot.cvdSince).toBe("connect");
  });
});
