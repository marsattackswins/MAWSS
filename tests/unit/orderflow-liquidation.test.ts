import { describe, expect, test } from "@jest/globals";
import { formatLiquidationSummaryTooltip, formatTradeClock } from "@/lib/orderflow/format";
import {
  normalizeLiquidationEvent,
  normalizeLiquidationEvents,
  type Liquidation,
} from "@/lib/orderflow/liquidation";
import {
  emptyLiquidationSnapshot,
  LiquidationModel,
} from "@/lib/orderflow/liquidation-model";
import {
  COLLECTOR_GAP_TOLERANCE_MS,
  LiquidationPersistence,
  nextCollectorMeta,
  type CollectorMeta,
  type LiquidationBackend,
  type StoredLiquidation,
} from "@/lib/orderflow/liquidation-store";

const BASE = 1_700_000_000_000;

function forceOrder(
  order: Record<string, unknown> = {},
  event: Record<string, unknown> = {},
): unknown {
  return {
    e: "forceOrder",
    E: BASE,
    o: {
      s: "BTCUSDT",
      S: "SELL",
      ap: "65000",
      z: "0.1",
      T: BASE,
      ...order,
    },
    ...event,
  };
}

function liquidation(over: Partial<Liquidation> = {}): Liquidation {
  return {
    id: "BTCUSDT:1",
    timeMs: BASE,
    price: 100,
    qty: 1,
    side: "long",
    ...over,
  };
}

describe("force-order normalization", () => {
  test("maps a forced sell to a long liquidation", () => {
    expect(normalizeLiquidationEvent(forceOrder())).toEqual({
      symbol: "BTCUSDT",
      liquidation: {
        id: `BTCUSDT:event:${BASE}:${BASE}:long:65000:0.1`,
        timeMs: BASE,
        price: 65_000,
        qty: 0.1,
        side: "long",
      },
    });
  });

  test("maps a forced buy to a short liquidation and accepts combined frames", () => {
    const raw = forceOrder({ S: "BUY", i: 18 });
    expect(
      normalizeLiquidationEvent({ stream: "btcusdt@forceOrder", data: raw })
        ?.liquidation.side,
    ).toBe("short");
  });

  test("rejects unknown side, empty fill, and non-USDT symbols", () => {
    expect(normalizeLiquidationEvent(forceOrder({ S: "HOLD" }))).toBeNull();
    expect(normalizeLiquidationEvent(forceOrder({ z: "0" }))).toBeNull();
    expect(normalizeLiquidationEvent(forceOrder({ s: "BTCUSD" }))).toBeNull();
  });
});

describe("liquidation history", () => {
  test("summarizes observed notional by rolling window and marks incomplete windows", () => {
    const model = new LiquidationModel(BASE);
    const hour = 60 * 60 * 1_000;
    model.ingest(
      liquidation({ id: "long-1", timeMs: BASE + 10 * 60_000, price: 100, qty: 100 }),
    );
    model.ingest(
      liquidation({
        id: "short-1",
        timeMs: BASE + 3 * hour,
        price: 200,
        qty: 100,
        side: "short",
      }),
    );
    model.ingest(
      liquidation({ id: "long-2", timeMs: BASE + 5 * hour, price: 300, qty: 100 }),
    );
    model.ingest(
      liquidation({
        id: "short-1m",
        timeMs: BASE + 6 * hour - 30_000,
        price: 100,
        qty: 50,
        side: "short",
      }),
    );

    const snapshot = model.snapshot(60, 25_000, BASE + 6 * hour);
    expect(snapshot.summary["1m"]).toEqual({
      totalUsd: 5_000,
      longUsd: 0,
      shortUsd: 5_000,
      longCount: 0,
      shortCount: 1,
      filling: false,
    });
    expect(snapshot.summary["1h"]).toEqual({
      totalUsd: 35_000,
      longUsd: 30_000,
      shortUsd: 5_000,
      longCount: 1,
      shortCount: 1,
      filling: false,
    });
    expect(snapshot.summary["4h"]).toEqual({
      totalUsd: 55_000,
      longUsd: 30_000,
      shortUsd: 25_000,
      longCount: 1,
      shortCount: 2,
      filling: false,
    });
    expect(snapshot.summary["12h"]).toEqual({
      totalUsd: 65_000,
      longUsd: 40_000,
      shortUsd: 25_000,
      longCount: 2,
      shortCount: 2,
      filling: true,
    });
    expect(snapshot.rows.map((row) => row.id)).toEqual(["long-2"]);
  });

  test("drops totals outside the 12-hour window", () => {
    const model = new LiquidationModel(BASE);
    model.ingest(liquidation({ price: 100, qty: 10 }));

    const expired = model.snapshot(60, 0, BASE + 13 * 60 * 60 * 1_000).summary["12h"];
    expect(expired.totalUsd).toBe(0);
    expect(expired.longCount).toBe(0);
    expect(expired.shortCount).toBe(0);
  });

  test("starts empty snapshot windows with zero counts", () => {
    const empty = emptyLiquidationSnapshot();
    expect(empty.summary["1m"]).toEqual({
      totalUsd: 0,
      longUsd: 0,
      shortUsd: 0,
      longCount: 0,
      shortCount: 0,
      filling: true,
    });
  });

  test("dedupes events and filters before limiting the visible rows", () => {
    const model = new LiquidationModel();
    const large = liquidation({ id: "large", price: 100, qty: 20 });
    expect(model.ingest(large)).toBe(true);
    expect(model.ingest(large)).toBe(false);
    for (let i = 2; i <= 61; i += 1) {
      model.ingest(
        liquidation({ id: `small-${i}`, timeMs: BASE + i, price: 100, qty: 0.01 }),
      );
    }

    expect(model.snapshot(60).rows).toHaveLength(60);
    expect(model.snapshot(60, 1_000).rows.map((row) => row.id)).toEqual(["large"]);
  });
});

describe("liquidation summary tooltip", () => {
  test("formats pluralized long and short counts for the window", () => {
    expect(
      formatLiquidationSummaryTooltip("1h", {
        totalUsd: 26_200_000,
        longUsd: 11_500_000,
        shortUsd: 14_600_000,
        longCount: 929,
        shortCount: 787,
        filling: false,
      }),
    ).toBe("929 longs and 787 shorts closed out in the last 1h");
  });

  test("uses singular nouns and groups thousands", () => {
    expect(
      formatLiquidationSummaryTooltip("4h", {
        totalUsd: 10_000,
        longUsd: 6_000,
        shortUsd: 4_000,
        longCount: 1,
        shortCount: 1,
        filling: false,
      }),
    ).toBe("1 long and 1 short closed out in the last 4h");

    expect(
      formatLiquidationSummaryTooltip("12h", {
        totalUsd: 50_000_000,
        longUsd: 30_000_000,
        shortUsd: 20_000_000,
        longCount: 1234,
        shortCount: 0,
        filling: true,
      }),
    ).toBe("1,234 longs and 0 shorts closed out in the last 12h");
  });
});

describe("order-flow clock", () => {
  test("formats Tape and Liquidations timestamps without a leading hour zero", () => {
    const instant = new Date("2024-01-02T13:05:09.000Z").getTime();

    expect(formatTradeClock(instant, "UTC")).toBe("1:05:09");
    expect(formatTradeClock(instant, "America/New_York")).toBe("8:05:09");
  });
});

function memoryBackend(): {
  backend: LiquidationBackend;
  events: Map<string, StoredLiquidation>;
  getMetaValue: () => CollectorMeta | null;
} {
  const events = new Map<string, StoredLiquidation>();
  let meta: CollectorMeta | null = null;
  return {
    events,
    getMetaValue: () => meta,
    backend: {
      async loadSymbol(symbol, sinceMs) {
        return [...events.values()]
          .filter((row) => row.symbol === symbol && row.timeMs >= sinceMs)
          .sort((a, b) => a.timeMs - b.timeMs)
          .map((row) => ({
            id: row.id,
            timeMs: row.timeMs,
            price: row.price,
            qty: row.qty,
            side: row.side,
          }));
      },
      async putEvents(batch) {
        for (const row of batch) events.set(row.id, row);
      },
      async pruneOlderThan(cutoffMs) {
        for (const [id, row] of events) {
          if (row.timeMs < cutoffMs) events.delete(id);
        }
      },
      async getMeta() {
        return meta;
      },
      async putMeta(next) {
        meta = next;
      },
    },
  };
}

describe("all-market liquidation batch & hydration", () => {
  test("normalizes array batches from !forceOrder@arr", () => {
    const events = normalizeLiquidationEvents({
      stream: "!forceOrder@arr",
      data: [
        forceOrder({ s: "BTCUSDT", S: "SELL", i: 1 }),
        forceOrder({ s: "ETHUSDT", S: "BUY", i: 2, ap: "3000", z: "2" }),
        forceOrder({ s: "BTCUSD", S: "SELL" }),
      ],
    });
    expect(events).toHaveLength(2);
    expect(events[0].symbol).toBe("BTCUSDT");
    expect(events[1].symbol).toBe("ETHUSDT");
    expect(events[1].liquidation.side).toBe("short");
  });

  test("hydrates persisted history behind live events without losing or duplicating rows", () => {
    const hour = 60 * 60 * 1_000;
    const now = BASE + 6 * hour;
    const model = new LiquidationModel(now);
    const live = liquidation({ id: "live-1", timeMs: now - 5_000, price: 200, qty: 10, side: "short" });
    expect(model.ingest(live)).toBe(true);

    model.hydrate(
      [
        liquidation({ id: "old-expired", timeMs: BASE - 19 * hour, price: 100, qty: 10 }),
        liquidation({ id: "hist-2h", timeMs: now - 2 * hour, price: 100, qty: 50, side: "long" }),
        live,
      ],
      BASE,
      now,
    );

    const snapshot = model.snapshot(60, 0, now);
    expect(snapshot.trackingStartedAt).toBe(BASE);
    expect(snapshot.rows.map((row) => row.id)).toEqual(["live-1", "hist-2h"]);
    expect(snapshot.summary["1h"]).toEqual({
      totalUsd: 2_000,
      longUsd: 0,
      shortUsd: 2_000,
      longCount: 0,
      shortCount: 1,
      filling: false,
    });
    expect(snapshot.summary["4h"]).toEqual({
      totalUsd: 7_000,
      longUsd: 5_000,
      shortUsd: 2_000,
      longCount: 1,
      shortCount: 1,
      filling: false,
    });
  });
});

describe("liquidation persistence", () => {
  test("preserves continuity across short reloads and resets after long gaps", () => {
    const hour = 60 * 60 * 1_000;
    const initial = nextCollectorMeta(null, BASE);
    expect(initial).toEqual({
      key: "collector",
      firstObservedAt: BASE,
      continuousSince: BASE,
      lastActiveAt: BASE,
    });

    const reloaded = nextCollectorMeta(initial, BASE + 30_000);
    expect(reloaded.continuousSince).toBe(BASE);

    const afterGap = nextCollectorMeta(
      { ...initial, lastActiveAt: BASE + hour },
      BASE + hour + COLLECTOR_GAP_TOLERANCE_MS + 1,
    );
    expect(afterGap.firstObservedAt).toBe(BASE);
    expect(afterGap.continuousSince).toBe(BASE + hour + COLLECTOR_GAP_TOLERANCE_MS + 1);
  });

  test("persists multi-symbol events across sessions and prunes events older than 12h", async () => {
    let clock = BASE + 5 * 60 * 60 * 1_000;
    const { backend, events } = memoryBackend();
    const first = new LiquidationPersistence(backend, () => clock);

    await first.startSession();
    first.enqueue("BTCUSDT", liquidation({ id: "btc-old", timeMs: clock - 13 * 60 * 60 * 1_000 }));
    first.enqueue("BTCUSDT", liquidation({ id: "btc-1", timeMs: clock - 2 * 60 * 60 * 1_000, price: 500, qty: 10 }));
    first.enqueue("ETHUSDT", liquidation({ id: "eth-1", timeMs: clock - 60_000, price: 200, qty: 5, side: "short" }));
    await first.stopSession();

    clock += 10_000;
    const second = new LiquidationPersistence(backend, () => clock);
    await second.startSession();
    const btc = await second.loadSymbol("BTCUSDT");
    const eth = await second.loadSymbol("ETHUSDT");

    expect(btc.events.map((row) => row.id)).toEqual(["btc-1"]);
    expect(eth.events.map((row) => row.id)).toEqual(["eth-1"]);
    expect(btc.trackingStartedAt).toBe(BASE + 5 * 60 * 60 * 1_000);
    expect(events.has("btc-old")).toBe(false);
    await second.stopSession();
  });

  test("rapid stop/start remount does not wipe active session metadata", async () => {
    let clock = BASE;
    const { backend, getMetaValue } = memoryBackend();
    const store = new LiquidationPersistence(backend, () => clock);

    const s1 = store.startSession();
    const stop1 = store.stopSession();
    const s2 = store.startSession();
    await Promise.all([s1, stop1, s2]);

    clock += 10_000;
    await store.stopSession();
    expect(getMetaValue()?.lastActiveAt).toBe(BASE + 10_000);
  });
});
