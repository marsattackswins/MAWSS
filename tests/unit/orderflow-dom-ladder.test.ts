import type { AggTrade } from "@/lib/orderflow/agg-trade";
import type { DepthBook } from "@/lib/orderflow/depth";
import {
  buildStepOptions,
  computeAutoStep,
  DomLadderModel,
  stepDecimals,
} from "@/lib/orderflow/dom-ladder-model";
import {
  formatDomPrice,
  formatDomSignedSize,
  formatDomSize,
  formatSpreadPct,
} from "@/lib/orderflow/format";

function makeBook(over: Partial<DepthBook> = {}): DepthBook {
  return {
    symbol: "BTCUSDT",
    lastUpdateId: 1,
    eventTimeMs: 1_700_000_000_000,
    bids: [
      { price: 100.0, qty: 4 },
      { price: 99.5, qty: 3 },
      { price: 99.0, qty: 2 },
    ],
    asks: [
      { price: 100.5, qty: 1 },
      { price: 101.0, qty: 2 },
      { price: 101.5, qty: 3 },
    ],
    ...over,
  };
}

function makeTrade(over: Partial<AggTrade> = {}): AggTrade {
  return {
    id: 1,
    timeMs: 1_700_000_000_000,
    price: 100.5,
    qty: 2,
    side: "buy",
    ...over,
  };
}

describe("DOM ladder auto step and formatting", () => {
  it("infers natural step and candidate options", () => {
    const auto = computeAutoStep(makeBook());
    expect(auto).toBe(0.5);
    expect(stepDecimals(auto)).toBe(1);
    const options = buildStepOptions(auto);
    expect(options).toContain(0.5);
    expect(options).toContain(1);
    expect(options).toContain(2.5);
  });

  it("formats compact DOM numbers and grouped prices", () => {
    expect(formatDomPrice(48620, 1)).toBe("48,620.0");
    expect(formatDomSize(1_330_000, "usd")).toBe("1.33M");
    expect(formatDomSize(302_400, "usd")).toBe("302K");
    expect(formatDomSize(7_120, "usd")).toBe("7.1K");
    expect(formatDomSize(486, "usd")).toBe("486");
    expect(formatDomSignedSize(403_000, "usd")).toBe("+403K");
    expect(formatDomSignedSize(-136_000, "usd")).toBe("-136K");
  });

  it("formats the spread percent of mid in fixed decimals, not exponent form", () => {
    // 0.1 / 45,696.65 * 100 = 0.0002188%
    expect(formatSpreadPct(0.1, 45_696.65)).toBe("0.0002%");
    // 1.00 / 94,240.5 * 100 = 0.00106%
    expect(formatSpreadPct(1, 94_240.5)).toBe("0.0011%");
    expect(formatSpreadPct(0.5, 100.25)).toBe("0.499%");
    expect(formatSpreadPct(2, 100)).toBe("2.00%");
    expect(formatSpreadPct(null, 100)).toBe("—");
    expect(formatSpreadPct(0.1, null)).toBe("—");
  });
});

describe("DomLadderModel", () => {
  it("builds descending rows with cumulative bids/asks, bought/sold, POC, and session totals", () => {
    const model = new DomLadderModel();
    expect(model.ingestDepth(makeBook())).toBe("accepted");
    expect(model.ingestTrade(makeTrade({ id: 1, price: 100.5, qty: 2, side: "buy" }))).toBe(true);
    expect(model.ingestTrade(makeTrade({ id: 1, price: 100.5, qty: 2, side: "buy" }))).toBe(false);
    expect(model.ingestTrade(makeTrade({ id: 2, price: 100.0, qty: 3, side: "sell" }))).toBe(true);

    const snap = model.snapshot(null, "usd");
    expect(snap).not.toBeNull();
    expect(snap!.step).toBe(0.5);
    const activePrices = snap!.rows
      .filter((r) => r.askQty > 0 || r.bidQty > 0)
      .map((r) => r.price);
    expect(activePrices).toEqual([101.5, 101, 100.5, 100, 99.5, 99]);
    expect(snap!.rows.length).toBeGreaterThanOrEqual(81);
    expect(snap!.rows[snap!.spreadRowIndex]?.price).toBe(100);

    const bestAsk = snap!.rows.find((r) => r.price === 100.5)!;
    expect(bestAsk.isBestAsk).toBe(true);
    expect(bestAsk.askQty).toBe(1);
    expect(bestAsk.askCumulative).toBe(1);
    expect(bestAsk.boughtQty).toBe(2);

    const bestBid = snap!.rows.find((r) => r.price === 100.0)!;
    expect(bestBid.isBestBid).toBe(true);
    expect(bestBid.bidQty).toBe(4);
    expect(bestBid.bidCumulative).toBe(4);
    expect(bestBid.soldQty).toBe(3);
    expect(bestBid.isPoc).toBe(true);

    // 2*100.5 + 3*100 = 501 USD volume; 201 - 300 = -99 USD delta.
    expect(snap!.sessionVolume).toBeCloseTo(501);
    expect(snap!.sessionDelta).toBeCloseTo(-99);
    expect(snap!.rangeLow).toBe(100.0);
    expect(snap!.rangeHigh).toBe(100.5);
  });

  it("re-buckets existing trades cleanly when aggregation step changes", () => {
    const model = new DomLadderModel();
    model.ingestDepth(makeBook({ lastUpdateId: 1 }));
    model.ingestTrade(makeTrade({ id: 1, price: 100.5, qty: 2, side: "buy" }));
    model.ingestTrade(makeTrade({ id: 2, price: 101.0, qty: 1, side: "buy" }));

    const coarse = model.snapshot(1, "base")!;
    expect(coarse.step).toBe(1);
    const ask101 = coarse.rows.find((r) => r.price === 101)!;
    expect(ask101.boughtQty).toBe(3);
    expect(coarse.sessionVolume).toBe(3);
    expect(coarse.sessionDelta).toBe(3);
  });

  it("tracks resting pull/stack per level and resets cleanly", () => {
    const model = new DomLadderModel();
    model.ingestDepth(makeBook({ lastUpdateId: 1 }));
    // Best bid 100.0 increases 4 -> 7 (+3), best ask 100.5 drops 1 -> 0.25 (-0.75)
    model.ingestDepth(
      makeBook({
        lastUpdateId: 2,
        bids: [
          { price: 100.0, qty: 7 },
          { price: 99.5, qty: 3 },
          { price: 99.0, qty: 2 },
        ],
        asks: [
          { price: 100.5, qty: 0.25 },
          { price: 101.0, qty: 2 },
          { price: 101.5, qty: 3 },
        ],
      }),
    );

    const snap = model.snapshot(null, "base")!;
    expect(snap.rows.find((r) => r.price === 100.0)!.pullStackQty).toBeCloseTo(3);
    expect(snap.rows.find((r) => r.price === 100.5)!.pullStackQty).toBeCloseTo(-0.75);

    model.resetSession();
    const afterReset = model.snapshot(null, "base")!;
    expect(afterReset.rows.find((r) => r.price === 100.0)!.pullStackQty).toBe(0);
    expect(afterReset.sessionVolume).toBe(0);
    expect(afterReset.rangeLow).toBeNull();
  });

  it("locks autoStep and windowCenter across minor book fluctuations until recenter", () => {
    const model = new DomLadderModel();
    model.ingestDepth(makeBook({ lastUpdateId: 1 }));
    const s1 = model.snapshot(null, "usd")!;
    const initialPrices = s1.rows.map((r) => r.price);

    // 1-tick shift inside the window keeps the exact same price grid (no jitter).
    model.ingestDepth(
      makeBook({
        lastUpdateId: 2,
        bids: [
          { price: 100.5, qty: 4 },
          { price: 100.0, qty: 3 },
        ],
        asks: [
          { price: 101.0, qty: 1 },
          { price: 101.5, qty: 2 },
        ],
      }),
    );
    const s2 = model.snapshot(null, "usd")!;
    expect(s2.step).toBe(s1.step);
    expect(s2.rows.map((r) => r.price)).toEqual(initialPrices);
  });

  it("rejects out-of-order and crossed depth frames via DepthBookModel", () => {
    const model = new DomLadderModel();
    expect(model.ingestDepth(makeBook({ lastUpdateId: 10 }))).toBe("accepted");
    expect(model.ingestDepth(makeBook({ lastUpdateId: 9 }))).toBe("out-of-order");
    expect(
      model.ingestDepth(
        makeBook({
          lastUpdateId: 11,
          bids: [{ price: 102, qty: 1 }],
          asks: [{ price: 101, qty: 1 }],
        }),
      ),
    ).toBe("crossed");
    expect(model.state).toBe("resyncing");
    expect(model.snapshot(null, "usd")!.depth.lastUpdateId).toBe(10);
  });
});
