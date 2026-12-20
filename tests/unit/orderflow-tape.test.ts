import { describe, expect, test } from "@jest/globals";
import type { AggTrade } from "@/lib/orderflow/agg-trade";
import { TAPE_CAPACITY, TapeModel } from "@/lib/orderflow/tape-model";

/**
 * The tape model: ring capacity, dedupe, out-of-order handling, the rolling
 * 1m/5m buy-sell volumes and the big-print percentile.
 */

const BASE = 1_700_000_000_000;

function trade(over: Partial<AggTrade> = {}): AggTrade {
  return {
    id: 1,
    timeMs: BASE,
    price: 100,
    qty: 1,
    side: "buy",
    ...over,
  };
}

describe("ring and dedupe", () => {
  test("holds at most 5,000 rows and paints newest first", () => {
    const model = new TapeModel();
    for (let i = 0; i < TAPE_CAPACITY + 200; i += 1) {
      model.ingest(trade({ id: i, timeMs: BASE + i, qty: 1 }));
    }
    const snapshot = model.snapshot(5);
    expect(snapshot.size).toBe(TAPE_CAPACITY);
    expect(snapshot.rows).toHaveLength(5);
    expect(snapshot.rows[0].id).toBe(TAPE_CAPACITY + 199);
    expect(snapshot.rows[4].id).toBe(TAPE_CAPACITY + 195);
    expect(snapshot.lastPrice).toBe(100);
  });

  test("a redelivered aggregate trade id is counted once", () => {
    const model = new TapeModel();
    const first = trade({ id: 7, qty: 2 });
    expect(model.ingest(first)).toBe(true);
    expect(model.ingest(first)).toBe(false);
    expect(model.snapshot().oneMinute.buyQty).toBe(2);
    expect(model.snapshot().size).toBe(1);
  });

  test("a late trade behind the newest row is dropped", () => {
    const model = new TapeModel();
    expect(model.ingest(trade({ id: 10, timeMs: BASE + 1_000 }))).toBe(true);
    expect(model.ingest(trade({ id: 9, timeMs: BASE + 500 }))).toBe(false);
    expect(model.snapshot().size).toBe(1);
  });

  test("filters by notional before limiting the visible rows", () => {
    const model = new TapeModel();
    model.ingest(trade({ id: 1, price: 100, qty: 20 }));
    for (let i = 2; i <= 61; i += 1) {
      model.ingest(trade({ id: i, timeMs: BASE + i, price: 100, qty: 0.01 }));
    }

    expect(model.snapshot(60).rows).toHaveLength(60);
    const filtered = model.snapshot(60, 1_000);
    expect(filtered.rows).toHaveLength(1);
    expect(filtered.rows[0].id).toBe(1);
  });

  test("includes trades exactly at the minimum notional", () => {
    const model = new TapeModel();
    model.ingest(trade({ id: 1, price: 100, qty: 10 }));
    model.ingest(trade({ id: 2, timeMs: BASE + 1, price: 100, qty: 9.99 }));

    expect(model.snapshot(60, 1_000).rows.map((row) => row.id)).toEqual([1]);
  });

  test("invalid trades are rejected", () => {
    const model = new TapeModel();
    expect(model.ingest(trade({ price: 0 }))).toBe(false);
    expect(model.ingest(trade({ qty: -1 }))).toBe(false);
    expect(model.ingest(trade({ qty: Number.NaN }))).toBe(false);
    expect(model.snapshot().size).toBe(0);
  });
});

describe("rolling volume", () => {
  test("1m drops trades older than a minute, 5m keeps them", () => {
    const model = new TapeModel();
    model.ingest(trade({ id: 1, timeMs: BASE, qty: 5, side: "buy" }));
    model.ingest(trade({ id: 2, timeMs: BASE + 70_000, qty: 3, side: "sell" }));
    const snapshot = model.snapshot();
    // The 70s-old print is outside the 1m window but inside the 5m window.
    expect(snapshot.oneMinute).toEqual({ buyQty: 0, sellQty: 3, delta: -3 });
    expect(snapshot.fiveMinute).toEqual({ buyQty: 5, sellQty: 3, delta: 2 });
  });

  test("delta is buy minus sell taker volume", () => {
    const model = new TapeModel();
    model.ingest(trade({ id: 1, qty: 10, side: "buy" }));
    model.ingest(trade({ id: 2, timeMs: BASE + 1, qty: 4, side: "sell" }));
    expect(model.snapshot().oneMinute.delta).toBe(6);
  });

  test("a full five minutes of trades empties both windows", () => {
    const model = new TapeModel();
    model.ingest(trade({ id: 1, timeMs: BASE, qty: 10 }));
    model.ingest(trade({ id: 2, timeMs: BASE + 301_000, qty: 1, side: "sell" }));
    const snapshot = model.snapshot();
    expect(snapshot.oneMinute.buyQty).toBe(0);
    expect(snapshot.fiveMinute.buyQty).toBe(0);
    expect(snapshot.fiveMinute.sellQty).toBe(1);
  });
});

describe("big prints", () => {
  test("waits for a sample before marking anything", () => {
    const model = new TapeModel();
    for (let i = 1; i <= 5; i += 1) {
      model.ingest(trade({ id: i, timeMs: BASE + i, qty: i * 10 }));
    }
    const snapshot = model.snapshot();
    expect(snapshot.bigQty).toBe(0);
    expect(snapshot.rows.every((row) => !row.big)).toBe(true);
  });

  test("the largest prints stand out once the threshold exists", () => {
    const model = new TapeModel();
    for (let i = 1; i <= 40; i += 1) {
      model.ingest(trade({ id: i, timeMs: BASE + i, qty: i }));
    }
    const snapshot = model.snapshot(40);
    expect(snapshot.bigQty).toBeGreaterThanOrEqual(20);
    // Newest-first rows: the biggest qty is id 40 at the top.
    expect(snapshot.rows[0].qty).toBe(40);
    expect(snapshot.rows[0].big).toBe(true);
    // A small print at the bottom of the tape is not a big print.
    expect(snapshot.rows[snapshot.rows.length - 1].big).toBe(false);
  });

  test("the threshold is a rolling percentile, not a fixed size", () => {
    const model = new TapeModel();
    for (let i = 1; i <= 200; i += 1) {
      model.ingest(trade({ id: i, timeMs: BASE + i, qty: i }));
    }
    const small = model.snapshot(1).bigQty;
    const big = new TapeModel();
    for (let i = 1; i <= 200; i += 1) {
      big.ingest(trade({ id: i, timeMs: BASE + i, qty: i * 10 }));
    }
    expect(big.snapshot(1).bigQty).toBeGreaterThan(small);
  });
});

test("backfill merges older trades and keeps live prints newest-first", () => {
  const model = new TapeModel();
  // Live trade arrives first, then the REST backfill covers older prints.
  model.ingest(trade({ id: 3, timeMs: BASE + 3_000, qty: 2, side: "buy" }));
  const changed = model.ingestBackfill([
    trade({ id: 1, timeMs: BASE + 1_000, qty: 1, side: "sell" }),
    trade({ id: 2, timeMs: BASE + 2_000, qty: 4, side: "buy" }),
    trade({ id: 3, timeMs: BASE + 3_000, qty: 2, side: "buy" }),
  ]);
  expect(changed).toBe(true);
  const snapshot = model.snapshot(10);
  expect(snapshot.rows.map((row) => row.id)).toEqual([3, 2, 1]);
  expect(snapshot.size).toBe(3);
  expect(snapshot.oneMinute.buyQty).toBe(6);
  expect(snapshot.oneMinute.sellQty).toBe(1);
  // Repeating the same backfill changes nothing.
  expect(model.ingestBackfill([trade({ id: 1, timeMs: BASE + 1_000, qty: 1, side: "sell" })])).toBe(false);
});

test("clear resets rows, windows and the threshold", () => {
  const model = new TapeModel();
  model.ingest(trade({ id: 1, qty: 5 }));
  model.clear();
  const snapshot = model.snapshot();
  expect(snapshot).toMatchObject({
    rows: [],
    size: 0,
    lastPrice: 0,
    bigQty: 0,
    oneMinute: { buyQty: 0, sellQty: 0, delta: 0 },
  });
});
