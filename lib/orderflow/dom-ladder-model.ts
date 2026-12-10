/**
 * DOM ladder state model — combines partial book depth with live aggTrade prints.
 *
 * Display only: maintains no local exchange order book for execution and never
 * sends orders. Depth updates pass through `DepthBookModel` (strict `u` ordering
 * and crossed-book rejection); aggTrade prints are deduped by trade id `a` and
 * bucketed dynamically at the active aggregation step so changing the step never
 * discards session volume, delta, or traded range.
 *
 * Window stability: `autoStep` is locked on the first accepted frame for a
 * symbol, and the price grid stays anchored around `windowCenter` (±40 rows)
 * instead of expanding/shrinking with the 20th depth level every 100 ms. That
 * prevents vertical row jitter and keeps a full scrollable ladder at any step.
 */
import type { AggTrade } from "./agg-trade";
import {
  DepthBookModel,
  type DepthBook,
  type DepthBookState,
  type DepthIngestResult,
  type DepthSnapshot,
} from "./depth";

const MAX_TRACKED_TRADES = 20_000;
const MAX_PRICE_BUCKETS = 5_000;
const HALF_WINDOW_ROWS = 40;
const MAX_LADDER_ROWS = 200;
const STEP_MANTISSAS = [1, 2, 2.5, 5] as const;

export type DomSizeUnit = "usd" | "base";

export type DomLadderRow = {
  price: number;
  side: "ask" | "bid" | "spread";
  askQty: number;
  bidQty: number;
  askUsd: number;
  bidUsd: number;
  askCumulative: number;
  bidCumulative: number;
  boughtQty: number;
  soldQty: number;
  boughtUsd: number;
  soldUsd: number;
  volumeQty: number;
  volumeUsd: number;
  pullStackQty: number;
  pullStackUsd: number;
  isBestAsk: boolean;
  isBestBid: boolean;
  isPoc: boolean;
};

export type DomLadderSnapshot = {
  depth: DepthSnapshot;
  step: number;
  autoStep: number;
  rows: DomLadderRow[];
  spreadRowIndex: number;
  maxBookValue: number;
  maxTradeValue: number;
  maxRowVolume: number;
  sessionVolume: number;
  sessionDelta: number;
  rangeLow: number | null;
  rangeHigh: number | null;
  lastPrice: number | null;
};

type TradeAccumulator = {
  boughtQty: number;
  soldQty: number;
  boughtUsd: number;
  soldUsd: number;
};

type RestingTracker = {
  side: "bid" | "ask";
  lastQty: number | null;
  pullStackQty: number;
  pullStackUsd: number;
};

function roundPriceKey(price: number): number {
  return Math.round(price * 1e8) / 1e8;
}

export function stepDecimals(step: number): number {
  if (!Number.isFinite(step) || step <= 0) return 2;
  const text = step.toString();
  if (text.includes("e-")) {
    const exp = Number(text.split("e-")[1]);
    return Number.isFinite(exp) ? Math.min(8, exp) : 2;
  }
  const dot = text.indexOf(".");
  return dot === -1 ? 0 : Math.min(8, text.length - dot - 1);
}

function niceStepAtOrAbove(target: number): number {
  if (!Number.isFinite(target) || target <= 0) return 0.1;
  const exp = Math.floor(Math.log10(target));
  const base = Math.pow(10, exp);
  for (const m of STEP_MANTISSAS) {
    const candidate = roundPriceKey(m * base);
    if (candidate >= target - 1e-12) return candidate;
  }
  return roundPriceKey(10 * base);
}

function inferMinDiff(levels: ReadonlyArray<{ price: number }>): number {
  let min = Infinity;
  for (let i = 1; i < levels.length; i += 1) {
    const diff = Math.abs(levels[i].price - levels[i - 1].price);
    if (diff > 1e-9 && diff < min) min = diff;
  }
  return min;
}

/** Infer a clean aggregation step from the received partial book. */
export function computeAutoStep(book: DepthBook): number {
  const minDiff = Math.min(inferMinDiff(book.bids), inferMinDiff(book.asks));
  const mid =
    book.bids[0] && book.asks[0]
      ? (book.bids[0].price + book.asks[0].price) / 2
      : (book.bids[0]?.price ?? book.asks[0]?.price ?? 100);
  const fallback = mid >= 10_000 ? 0.1 : mid >= 100 ? 0.05 : mid >= 1 ? 0.001 : 0.0001;
  let step = Number.isFinite(minDiff) ? niceStepAtOrAbove(minDiff) : fallback;

  const high = book.asks[book.asks.length - 1]?.price ?? mid;
  const low = book.bids[book.bids.length - 1]?.price ?? mid;
  const span = Math.max(0, high - low);
  if (span > 0 && span / step > 80) {
    step = niceStepAtOrAbove(span / 80);
  }
  return step;
}

/** Candidate manual aggregation steps scaled around the current auto step. */
export function buildStepOptions(autoStep: number): number[] {
  const safeBase = Number.isFinite(autoStep) && autoStep > 0 ? autoStep : 0.1;
  const exp = Math.floor(Math.log10(safeBase));
  const out = new Set<number>();
  for (let e = exp; e <= exp + 3; e += 1) {
    const pow = Math.pow(10, e);
    for (const m of STEP_MANTISSAS) {
      const candidate = roundPriceKey(m * pow);
      if (candidate >= safeBase - 1e-12) out.add(candidate);
      if (out.size >= 10) return [...out].sort((a, b) => a - b);
    }
  }
  return [...out].sort((a, b) => a - b);
}

function bucketBidPrice(price: number, step: number): number {
  const eps = step * 1e-9;
  return roundPriceKey(Math.floor((price + eps) / step) * step);
}

function bucketAskPrice(price: number, step: number): number {
  const eps = step * 1e-9;
  return roundPriceKey(Math.ceil((price - eps) / step) * step);
}

function bucketNearestPrice(price: number, step: number): number {
  return roundPriceKey(Math.round(price / step) * step);
}

export class DomLadderModel {
  private readonly depthModel = new DepthBookModel();
  private lastBook: DepthBook | null = null;
  private lockedAutoStep: number | null = null;
  private windowCenter: number | null = null;
  private lastSnapshotStep: number | null = null;
  private readonly seenTradeIds = new Set<number>();
  private readonly tradeOrder: number[] = [];
  private readonly tradesByPrice = new Map<number, TradeAccumulator>();
  private readonly restingByPrice = new Map<number, RestingTracker>();

  private sessionVolQty = 0;
  private sessionVolUsd = 0;
  private sessionDeltaQty = 0;
  private sessionDeltaUsd = 0;
  private rangeLow: number | null = null;
  private rangeHigh: number | null = null;
  private lastPrice: number | null = null;

  get state(): DepthBookState {
    return this.depthModel.state;
  }

  ingestDepth(book: DepthBook, levels = 20): DepthIngestResult {
    const result = this.depthModel.ingest(book, levels);
    if (result !== "accepted") return result;
    this.lastBook = book;
    if (this.lockedAutoStep === null) {
      this.lockedAutoStep = computeAutoStep(book);
    }
    if (this.windowCenter === null) {
      const snap = this.depthModel.snapshot();
      this.windowCenter = snap?.mid ?? book.bids[0]?.price ?? book.asks[0]?.price ?? null;
    }
    this.updatePullStack(book);
    return result;
  }

  ingestTrade(trade: AggTrade): boolean {
    if (this.seenTradeIds.has(trade.id)) return false;
    this.seenTradeIds.add(trade.id);
    this.tradeOrder.push(trade.id);
    if (this.tradeOrder.length > MAX_TRACKED_TRADES) {
      const oldest = this.tradeOrder.shift();
      if (oldest !== undefined) this.seenTradeIds.delete(oldest);
    }

    const key = roundPriceKey(trade.price);
    const usd = trade.price * trade.qty;
    let bucket = this.tradesByPrice.get(key);
    if (!bucket) {
      if (this.tradesByPrice.size >= MAX_PRICE_BUCKETS) {
        const firstKey = this.tradesByPrice.keys().next().value;
        if (firstKey !== undefined) this.tradesByPrice.delete(firstKey);
      }
      bucket = { boughtQty: 0, soldQty: 0, boughtUsd: 0, soldUsd: 0 };
      this.tradesByPrice.set(key, bucket);
    }
    if (trade.side === "buy") {
      bucket.boughtQty += trade.qty;
      bucket.boughtUsd += usd;
      this.sessionDeltaQty += trade.qty;
      this.sessionDeltaUsd += usd;
    } else {
      bucket.soldQty += trade.qty;
      bucket.soldUsd += usd;
      this.sessionDeltaQty -= trade.qty;
      this.sessionDeltaUsd -= usd;
    }
    this.sessionVolQty += trade.qty;
    this.sessionVolUsd += usd;
    this.lastPrice = trade.price;
    this.rangeLow = this.rangeLow == null ? trade.price : Math.min(this.rangeLow, trade.price);
    this.rangeHigh = this.rangeHigh == null ? trade.price : Math.max(this.rangeHigh, trade.price);
    return true;
  }

  private updatePullStack(book: DepthBook): void {
    const minVisibleBid = book.bids[book.bids.length - 1]?.price ?? -Infinity;
    const maxVisibleAsk = book.asks[book.asks.length - 1]?.price ?? Infinity;
    const seenNow = new Set<number>();

    const record = (price: number, qty: number, side: "bid" | "ask") => {
      const key = roundPriceKey(price);
      seenNow.add(key);
      const existing = this.restingByPrice.get(key);
      if (!existing) {
        if (this.restingByPrice.size >= MAX_PRICE_BUCKETS) {
          const firstKey = this.restingByPrice.keys().next().value;
          if (firstKey !== undefined) this.restingByPrice.delete(firstKey);
        }
        this.restingByPrice.set(key, {
          side,
          lastQty: qty,
          pullStackQty: 0,
          pullStackUsd: 0,
        });
        return;
      }
      if (existing.side !== side || existing.lastQty === null) {
        existing.side = side;
        existing.lastQty = qty;
        return;
      }
      const delta = qty - existing.lastQty;
      if (delta !== 0) {
        existing.pullStackQty += delta;
        existing.pullStackUsd += delta * key;
        existing.lastQty = qty;
      }
    };

    for (const level of book.bids) record(level.price, level.qty, "bid");
    for (const level of book.asks) record(level.price, level.qty, "ask");

    for (const [key, tracker] of this.restingByPrice) {
      if (seenNow.has(key)) continue;
      if (key >= minVisibleBid && key <= maxVisibleAsk) {
        if (tracker.lastQty !== null && tracker.lastQty !== 0) {
          const delta = -tracker.lastQty;
          tracker.pullStackQty += delta;
          tracker.pullStackUsd += delta * key;
          tracker.lastQty = 0;
        }
      } else {
        tracker.lastQty = null;
      }
    }
  }

  /** Re-anchor the price grid around the current mid price. */
  recenter(): void {
    const snap = this.depthModel.snapshot();
    if (!snap) return;
    this.windowCenter = snap.mid ?? snap.bestBid ?? snap.bestAsk ?? this.windowCenter;
  }

  resetSession(): void {
    this.seenTradeIds.clear();
    this.tradeOrder.length = 0;
    this.tradesByPrice.clear();
    this.restingByPrice.clear();
    this.sessionVolQty = 0;
    this.sessionVolUsd = 0;
    this.sessionDeltaQty = 0;
    this.sessionDeltaUsd = 0;
    this.rangeLow = null;
    this.rangeHigh = null;
    this.lastPrice = null;
    if (this.lastBook) {
      this.lockedAutoStep = computeAutoStep(this.lastBook);
      this.recenter();
      this.updatePullStack(this.lastBook);
    }
  }

  snapshot(requestedStep: number | null, unit: DomSizeUnit): DomLadderSnapshot | null {
    const depth = this.depthModel.snapshot();
    const book = this.lastBook;
    if (!depth || !book) return null;

    const autoStep = this.lockedAutoStep ?? computeAutoStep(book);
    this.lockedAutoStep = autoStep;
    let step = requestedStep && requestedStep > 0 ? requestedStep : autoStep;

    const minRawBid = depth.bids[depth.bids.length - 1]?.price ?? depth.bestBid ?? 0;
    const maxRawAsk = depth.asks[depth.asks.length - 1]?.price ?? depth.bestAsk ?? 0;
    const mid = depth.mid ?? depth.bestBid ?? depth.bestAsk ?? 0;

    if (this.lastSnapshotStep !== step) {
      this.lastSnapshotStep = step;
      this.windowCenter = mid;
    } else if (this.windowCenter !== null) {
      // Shift window only if the touch drifts outside the inner ±25-row band.
      const driftRows = Math.abs(mid - this.windowCenter) / step;
      if (driftRows > HALF_WINDOW_ROWS - 15) {
        this.windowCenter = mid;
      }
    } else {
      this.windowCenter = mid;
    }

    const centerBucket = bucketNearestPrice(this.windowCenter, step);
    const bookMinBucket = bucketBidPrice(minRawBid, step);
    const bookMaxBucket = bucketAskPrice(maxRawAsk, step);

    let minBucket = Math.max(0, roundPriceKey(Math.min(bookMinBucket, centerBucket - HALF_WINDOW_ROWS * step)));
    let maxBucket = roundPriceKey(Math.max(bookMaxBucket, centerBucket + HALF_WINDOW_ROWS * step));

    if ((maxBucket - minBucket) / step > MAX_LADDER_ROWS) {
      if ((bookMaxBucket - bookMinBucket) / step > MAX_LADDER_ROWS) {
        step = niceStepAtOrAbove((bookMaxBucket - bookMinBucket) / MAX_LADDER_ROWS);
        minBucket = bucketBidPrice(minRawBid, step);
        maxBucket = bucketAskPrice(maxRawAsk, step);
      } else {
        const halfSpan = Math.floor(MAX_LADDER_ROWS / 2) * step;
        minBucket = Math.max(0, roundPriceKey(Math.min(bookMinBucket, centerBucket - halfSpan)));
        maxBucket = roundPriceKey(Math.max(bookMaxBucket, centerBucket + halfSpan));
      }
    }

    const rowMap = new Map<number, DomLadderRow>();
    const stepCount = Math.min(
      MAX_LADDER_ROWS,
      Math.max(0, Math.round((maxBucket - minBucket) / step)),
    );
    for (let i = stepCount; i >= 0; i -= 1) {
      const price = roundPriceKey(minBucket + i * step);
      rowMap.set(price, {
        price,
        side: "spread",
        askQty: 0,
        bidQty: 0,
        askUsd: 0,
        bidUsd: 0,
        askCumulative: 0,
        bidCumulative: 0,
        boughtQty: 0,
        soldQty: 0,
        boughtUsd: 0,
        soldUsd: 0,
        volumeQty: 0,
        volumeUsd: 0,
        pullStackQty: 0,
        pullStackUsd: 0,
        isBestAsk: false,
        isBestBid: false,
        isPoc: false,
      });
    }

    let bestBidBucket: number | null = null;
    let bestAskBucket: number | null = null;

    for (const level of depth.bids) {
      const bucket = bucketBidPrice(level.price, step);
      if (bestBidBucket === null || bucket > bestBidBucket) bestBidBucket = bucket;
      const row = rowMap.get(bucket);
      if (row) {
        row.bidQty += level.qty;
        row.bidUsd += level.price * level.qty;
      }
    }
    for (const level of depth.asks) {
      const bucket = bucketAskPrice(level.price, step);
      if (bestAskBucket === null || bucket < bestAskBucket) bestAskBucket = bucket;
      const row = rowMap.get(bucket);
      if (row) {
        row.askQty += level.qty;
        row.askUsd += level.price * level.qty;
      }
    }

    for (const [price, acc] of this.tradesByPrice) {
      if (acc.boughtQty > 0) {
        const buyBucket = bucketAskPrice(price, step);
        const row = rowMap.get(buyBucket);
        if (row) {
          row.boughtQty += acc.boughtQty;
          row.boughtUsd += acc.boughtUsd;
          row.volumeQty += acc.boughtQty;
          row.volumeUsd += acc.boughtUsd;
        }
      }
      if (acc.soldQty > 0) {
        const sellBucket = bucketBidPrice(price, step);
        const row = rowMap.get(sellBucket);
        if (row) {
          row.soldQty += acc.soldQty;
          row.soldUsd += acc.soldUsd;
          row.volumeQty += acc.soldQty;
          row.volumeUsd += acc.soldUsd;
        }
      }
    }

    for (const [price, tracker] of this.restingByPrice) {
      if (tracker.pullStackQty === 0) continue;
      const bucket =
        tracker.side === "ask"
          ? bucketAskPrice(price, step)
          : tracker.side === "bid"
            ? bucketBidPrice(price, step)
            : bucketNearestPrice(price, step);
      const row = rowMap.get(bucket);
      if (row) {
        row.pullStackQty += tracker.pullStackQty;
        row.pullStackUsd += tracker.pullStackUsd;
      }
    }

    const rows = [...rowMap.values()];
    let askRun = 0;
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = rows[i];
      if (bestAskBucket !== null && row.price >= bestAskBucket && row.askQty > 0) {
        askRun += row.askQty;
        row.askCumulative = askRun;
      }
    }
    let bidRun = 0;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (bestBidBucket !== null && row.price <= bestBidBucket && row.bidQty > 0) {
        bidRun += row.bidQty;
        row.bidCumulative = bidRun;
      }
    }

    let maxBookValue = 0;
    let maxTradeValue = 0;
    let maxRowVolume = 0;
    let pocRow: DomLadderRow | null = null;
    let spreadRowIndex = Math.floor(rows.length / 2);

    rows.forEach((row, index) => {
      if (bestAskBucket !== null && row.price >= bestAskBucket) {
        row.side = "ask";
        row.isBestAsk = row.price === bestAskBucket;
      } else if (bestBidBucket !== null && row.price <= bestBidBucket) {
        row.side = "bid";
        row.isBestBid = row.price === bestBidBucket;
        if (row.isBestBid) spreadRowIndex = index;
      }
      const askVal = unit === "usd" ? row.askUsd : row.askQty;
      const bidVal = unit === "usd" ? row.bidUsd : row.bidQty;
      const boughtVal = unit === "usd" ? row.boughtUsd : row.boughtQty;
      const soldVal = unit === "usd" ? row.soldUsd : row.soldQty;
      const volVal = unit === "usd" ? row.volumeUsd : row.volumeQty;
      maxBookValue = Math.max(maxBookValue, askVal, bidVal);
      maxTradeValue = Math.max(maxTradeValue, boughtVal, soldVal);
      if (volVal > maxRowVolume) {
        maxRowVolume = volVal;
        pocRow = row;
      }
    });
    if (pocRow && maxRowVolume > 0) (pocRow as DomLadderRow).isPoc = true;

    return {
      depth,
      step,
      autoStep,
      rows,
      spreadRowIndex,
      maxBookValue,
      maxTradeValue,
      maxRowVolume,
      sessionVolume: unit === "usd" ? this.sessionVolUsd : this.sessionVolQty,
      sessionDelta: unit === "usd" ? this.sessionDeltaUsd : this.sessionDeltaQty,
      rangeLow: this.rangeLow,
      rangeHigh: this.rangeHigh,
      lastPrice: this.lastPrice,
    };
  }
}
