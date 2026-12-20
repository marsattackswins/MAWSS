/**
 * The time & sales model: a 5,000-row ring of aggregate trades plus the
 * rolling 1-minute / 5-minute buy and sell volume the tape header shows.
 *
 * Display only. Every number comes from the public aggTrade stream; nothing
 * here talks to an order endpoint.
 *
 * Two consequences of a live feed are handled explicitly:
 * - **Duplicates / replays.** A reconnect (or a REST backfill) can redeliver
 *   trades. Rows are deduped by the Binance aggregate trade id (`a`) so a
 *   redelivery never shows twice and never inflates the rolling volume.
 * - **Out-of-order trades.** A late trade that belongs BEHIND the newest row
 *   is dropped: the tape is newest-first and a row inserted behind the tip
 *   would read as a newer print than it is. (Bars are cumulative, so the
 *   delta model accepts late trades — see `delta-model.ts`.)
 *
 * The rolling windows are keyed by Binance's own trade time (`T`), not by the
 * local wall clock, so a laptop whose clock drifted does not silently empty
 * them.
 */
import type { AggTrade, AggressorSide } from "./agg-trade";
import { RingBuffer } from "./ring-buffer";

export const TAPE_CAPACITY = 5_000;
/** How many rows a panel paints — the full ring stays available for deltas. */
export const TAPE_RENDER_ROWS = 60;
const WINDOW_1M_MS = 60_000;
const WINDOW_5M_MS = 300_000;
/** Big-print percentile over the rolling sample (higher qty = highlighted). */
const BIG_PERCENTILE = 0.95;
const BIG_SAMPLE = 200;
/** Below this many samples a percentile is meaningless: no big prints yet. */
const BIG_MIN_SAMPLE = 20;
/** Re-sorting the sample is O(n log n); batch it instead of per trade. */
const BIG_RECALC_EVERY = 100;
/** Dedupe memory is bounded to twice the ring (a redelivery spans a burst). */
const SEEN_LIMIT = TAPE_CAPACITY * 2;

export type TapeRow = AggTrade & { big: boolean };

export type TapeTotals = { buyQty: number; sellQty: number; delta: number };

export type TapeSnapshot = {
  /** Newest-first rows, capped at `rows`. */
  rows: TapeRow[];
  /** Rows held in the ring (at most `TAPE_CAPACITY`). */
  size: number;
  lastPrice: number;
  oneMinute: TapeTotals;
  fiveMinute: TapeTotals;
  /** Big-print threshold (rolling 95th percentile qty); 0 = not established. */
  bigQty: number;
  newestTimeMs: number;
};

type WindowEntry = { timeMs: number; qty: number; side: AggressorSide };

type RollingWindow = {
  readonly spanMs: number;
  entries: WindowEntry[];
  /** Index of the first live entry (older ones are evicted lazily). */
  head: number;
  buyQty: number;
  sellQty: number;
};

function createWindow(spanMs: number): RollingWindow {
  return { spanMs, entries: [], head: 0, buyQty: 0, sellQty: 0 };
}

function pruneWindow(window: RollingWindow, newestMs: number): void {
  const cutoff = newestMs - window.spanMs;
  while (window.head < window.entries.length) {
    const entry = window.entries[window.head];
    if (!entry || entry.timeMs >= cutoff) break;
    if (entry.side === "buy") window.buyQty -= entry.qty;
    else window.sellQty -= entry.qty;
    window.head += 1;
  }
  // Reclaim the evicted prefix once it dominates the array.
  if (window.head >= 512 && window.head * 2 >= window.entries.length) {
    window.entries = window.entries.slice(window.head);
    window.head = 0;
  }
}

function pushWindow(window: RollingWindow, entry: WindowEntry): void {
  window.entries.push(entry);
  if (entry.side === "buy") window.buyQty += entry.qty;
  else window.sellQty += entry.qty;
  pruneWindow(window, entry.timeMs);
}

function totals(window: RollingWindow): TapeTotals {
  return {
    buyQty: Math.max(0, window.buyQty),
    sellQty: Math.max(0, window.sellQty),
    delta: Math.max(0, window.buyQty) - Math.max(0, window.sellQty),
  };
}

export class TapeModel {
  private readonly ring = new RingBuffer<TapeRow>(TAPE_CAPACITY);
  private readonly oneMinute = createWindow(WINDOW_1M_MS);
  private readonly fiveMinute = createWindow(WINDOW_5M_MS);
  private readonly seen = new Set<number>();
  /** Insertion order of ids so the dedupe set stays bounded. */
  private readonly seenOrder: number[] = [];
  private readonly bigSample: number[] = [];
  private bigQty = 0;
  private pushesSinceBigCalc = 0;
  private lastPrice = 0;
  private newestTimeMs = 0;

  /** Accepted trade? False for a duplicate, a late row or an invalid trade. */
  ingest(trade: AggTrade): boolean {
    if (!Number.isFinite(trade.price) || trade.price <= 0) return false;
    if (!Number.isFinite(trade.qty) || trade.qty <= 0) return false;
    if (this.seen.has(trade.id)) return false;
    const newest = this.ring.newest();
    if (newest && trade.timeMs < newest.timeMs) return false;

    const big = this.bigQty > 0 && trade.qty >= this.bigQty;
    this.ring.push({ ...trade, big });
    this.rememberId(trade.id);
    this.lastPrice = trade.price;
    this.newestTimeMs = Math.max(this.newestTimeMs, trade.timeMs);

    pushWindow(this.oneMinute, { timeMs: trade.timeMs, qty: trade.qty, side: trade.side });
    pushWindow(this.fiveMinute, { timeMs: trade.timeMs, qty: trade.qty, side: trade.side });
    pruneWindow(this.oneMinute, this.newestTimeMs);
    pruneWindow(this.fiveMinute, this.newestTimeMs);

    this.bigSample.push(trade.qty);
    if (this.bigSample.length > BIG_SAMPLE) this.bigSample.shift();
    this.pushesSinceBigCalc += 1;
    if (
      this.bigSample.length >= BIG_MIN_SAMPLE &&
      (this.pushesSinceBigCalc >= BIG_RECALC_EVERY || this.bigQty === 0)
    ) {
      this.recalculateBigThreshold();
    }
    return true;
  }

  /**
   * Merge REST-backfilled trades into the ring and replay the state.
   *
   * The socket only shows trades from its subscribe moment on; a backfill can
   * arrive before, during or after the first live prints. Replaying the merged
   * set in time order keeps dedupe, rolling volume and big-print thresholds
   * exact, and keeps the tape newest-first. Returns false when nothing changed.
   */
  ingestBackfill(trades: readonly AggTrade[]): boolean {
    if (trades.length === 0) return false;
    const merged = new Map<number, AggTrade>();
    const collect = (trade: AggTrade) => {
      if (!Number.isFinite(trade.price) || trade.price <= 0) return;
      if (!Number.isFinite(trade.qty) || trade.qty <= 0) return;
      if (!Number.isFinite(trade.timeMs) || trade.timeMs < 0) return;
      if (!merged.has(trade.id)) merged.set(trade.id, trade);
    };
    this.ring.forEachNewestFirst((row) => {
      collect({ id: row.id, timeMs: row.timeMs, price: row.price, qty: row.qty, side: row.side });
    });
    // Nothing new to add: skip the replay and keep the live model untouched.
    const hasNewTrade = trades.some((trade) => !this.seen.has(trade.id));
    if (!hasNewTrade) return false;
    for (const trade of trades) collect(trade);
    const ordered = [...merged.values()].sort(
      (a, b) => a.timeMs - b.timeMs || a.id - b.id,
    );
    this.clear();
    for (const trade of ordered) this.ingest(trade);
    return true;
  }

  /** Current snapshot; `rows` caps how many matching rows the caller paints. */
  snapshot(rows = TAPE_RENDER_ROWS, minimumNotionalUsd = 0): TapeSnapshot {
    pruneWindow(this.oneMinute, this.newestTimeMs);
    pruneWindow(this.fiveMinute, this.newestTimeMs);
    const rowLimit = Number.isFinite(rows) ? Math.max(0, Math.floor(rows)) : 0;
    const minimumUsd = Number.isFinite(minimumNotionalUsd)
      ? Math.max(0, minimumNotionalUsd)
      : 0;
    const visibleRows: TapeRow[] = minimumUsd === 0
      ? this.ring.toArrayNewestFirst(rowLimit)
      : [];
    if (minimumUsd > 0 && rowLimit > 0) {
      this.ring.forEachNewestFirst((row) => {
        if (row.price * row.qty < minimumUsd) return;
        visibleRows.push(row);
        if (visibleRows.length >= rowLimit) return false;
      });
    }
    return {
      rows: visibleRows,
      size: this.ring.size,
      lastPrice: this.lastPrice,
      oneMinute: totals(this.oneMinute),
      fiveMinute: totals(this.fiveMinute),
      bigQty: this.bigQty,
      newestTimeMs: this.newestTimeMs,
    };
  }

  /** Age of the newest accepted trade in ms (stale detection for the UI). */
  newestAgeMs(nowMs: number): number | null {
    if (this.newestTimeMs <= 0) return null;
    return Math.max(0, nowMs - this.newestTimeMs);
  }

  clear(): void {
    this.ring.clear();
    this.seen.clear();
    this.seenOrder.length = 0;
    this.bigSample.length = 0;
    this.bigQty = 0;
    this.pushesSinceBigCalc = 0;
    this.lastPrice = 0;
    this.newestTimeMs = 0;
    for (const window of [this.oneMinute, this.fiveMinute]) {
      window.entries = [];
      window.head = 0;
      window.buyQty = 0;
      window.sellQty = 0;
    }
  }

  private rememberId(id: number): void {
    this.seen.add(id);
    this.seenOrder.push(id);
    if (this.seenOrder.length <= SEEN_LIMIT) return;
    const drop = this.seenOrder.length - SEEN_LIMIT;
    for (let i = 0; i < drop; i += 1) {
      const old = this.seenOrder[i];
      if (old !== undefined) this.seen.delete(old);
    }
    this.seenOrder.splice(0, drop);
  }

  private recalculateBigThreshold(): void {
    this.pushesSinceBigCalc = 0;
    if (this.bigSample.length < BIG_MIN_SAMPLE) {
      this.bigQty = 0;
      return;
    }
    const sorted = [...this.bigSample].sort((a, b) => a - b);
    const index = Math.min(sorted.length - 1, Math.floor(BIG_PERCENTILE * sorted.length));
    this.bigQty = sorted[index] ?? 0;
  }
}

export function emptyTapeSnapshot(): TapeSnapshot {
  return {
    rows: [],
    size: 0,
    lastPrice: 0,
    oneMinute: { buyQty: 0, sellQty: 0, delta: 0 },
    fiveMinute: { buyQty: 0, sellQty: 0, delta: 0 },
    bigQty: 0,
    newestTimeMs: 0,
  };
}
