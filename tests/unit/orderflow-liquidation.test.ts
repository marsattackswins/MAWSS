import { describe, expect, test } from "@jest/globals";
import {
  normalizeLiquidationEvent,
  type Liquidation,
} from "@/lib/orderflow/liquidation";
import { LiquidationModel } from "@/lib/orderflow/liquidation-model";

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

    const snapshot = model.snapshot(60, 25_000, BASE + 6 * hour);
    expect(snapshot.summary["1h"]).toEqual({
      totalUsd: 30_000,
      longUsd: 30_000,
      shortUsd: 0,
      filling: false,
    });
    expect(snapshot.summary["4h"]).toEqual({
      totalUsd: 50_000,
      longUsd: 30_000,
      shortUsd: 20_000,
      filling: false,
    });
    expect(snapshot.summary["12h"]).toEqual({
      totalUsd: 60_000,
      longUsd: 40_000,
      shortUsd: 20_000,
      filling: true,
    });
    expect(snapshot.summary["24h"].filling).toBe(true);
    expect(snapshot.rows.map((row) => row.id)).toEqual(["long-2"]);
  });

  test("drops totals outside the 24-hour window", () => {
    const model = new LiquidationModel(BASE);
    model.ingest(liquidation({ price: 100, qty: 10 }));

    expect(model.snapshot(60, 0, BASE + 25 * 60 * 60 * 1_000).summary["24h"].totalUsd)
      .toBe(0);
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
