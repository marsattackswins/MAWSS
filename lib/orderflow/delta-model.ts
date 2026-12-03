/**
 * Bar delta and cumulative delta for the chart's timeframe.
 *
 * Display only: this never writes to a chart bar, an order or a position. The
 * delta of a bar is (buy taker volume − sell taker volume) inside that bar's
 * own window, and cumulative delta (CVD) is their running sum.
 *
 * Two Binance behaviours shape the code:
 *
 * - **Backfill.** A socket subscribed mid-bar only sees trades from that
 *   moment on, so the forming bar starts under-counted. `ingestBackfill`
 *   merges the `GET /fapi/v1/aggTrades` rows for the bar in
 *   (https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Compressed-Aggregate-Trades-List)
 *   and marks the bar as backfilled. Rows already counted from the socket are
 *   skipped by aggregate trade id, so the merge never double-counts. When the
 *   bar cannot be backfilled, it stays labelled "since connect" — the UI must
 *   never present a partial bar as a complete one.
 * - **Duplicates / out-of-order trades.** Bars are ADDITIVE, so a late trade
 *   that belongs to an earlier bar in the retained window is accepted into
 *   that bar instead of being dropped, and a redelivered id is ignored.
 *
 * Bars are keyed by the exchange's own bar boundaries (`floor(T / tf)`), never
 * by local receive time, so a lagging frame cannot land in the wrong bar.
 */
import type { AggTrade } from "./agg-trade";

const MAX_BARS = 300;
/**
 * Ids tracked for the forming bar's backfill merge. A 1-minute bar with more
 * distinct aggregate trades than this is beyond what the REST page can return
 * (max 1000), so the bar simply is not merged.
 */
const MAX_FORMING_IDS = 20_000;

export type DeltaBar = {
  /** Bar open time (epoch seconds), Binance-style. */
  timeSec: number;
  buyQty: number;
  sellQty: number;
  delta: number;
  /** True once the forming bar was merged with REST aggregate trades. */
  backfilled: boolean;
};

export type DeltaProvenance = "backfill" | "connect";

export type DeltaSnapshot = {
  timeframeSeconds: number;
  /** Oldest → newest, capped at the painted window. */
  bars: DeltaBar[];
  /** The forming bar for the tracker's timeframe, or null before a trade. */
  bar: DeltaBar | null;
  /** Cumulative delta over every accepted trade since the tracker started. */
  cvd: number;
  /** Were this tracker's first trades backfilled, or only live? */
  cvdSince: DeltaProvenance;
  /** Accepted trades total (diagnostics for the footer). */
  trades: number;
};

type BarState = {
  bar: DeltaBar;
  /** Accepted socket ids in this bar, for the backfill merge (forming bar only). */
  ids: Map<number, true> | null;
};

function signed(side: AggTrade["side"], qty: number): number {
  return side === "buy" ? qty : -qty;
}

export class DeltaTracker {
  private readonly bars = new Map<number, BarState>();
  private cvd = 0;
  private trades = 0;
  private backfilled = false;

  constructor(readonly timeframeSeconds: number) {
    if (!Number.isFinite(timeframeSeconds) || timeframeSeconds <= 0) {
      throw new RangeError("DeltaTracker timeframe must be a positive number of seconds");
    }
  }

  /** Bar open time (seconds) for a trade time (ms). */
  barTimeSec(timeMs: number): number {
    return Math.floor(timeMs / 1000 / this.timeframeSeconds) * this.timeframeSeconds;
  }

  /** Accepted trade? False for a duplicate id, or an invalid trade. */
  ingest(trade: AggTrade): boolean {
    if (!Number.isFinite(trade.qty) || trade.qty <= 0) return false;
    const timeSec = this.barTimeSec(trade.timeMs);
    const state = this.stateFor(timeSec);
    if (state.bar.backfilled && state.ids && state.ids.has(trade.id)) {
      // Already merged from REST; the socket redelivered it.
      return false;
    }
    if (state.ids) {
      if (state.ids.has(trade.id)) return false;
      if (state.ids.size < MAX_FORMING_IDS) state.ids.set(trade.id, true);
    }
    this.addToBar(state.bar, trade.side, trade.qty);
    this.cvd += signed(trade.side, trade.qty);
    this.trades += 1;
    this.trimBars();
    return true;
  }

  /**
   * Merge REST aggregate trades for a bar. Counts only rows this tracker has
   * not already accepted, marks the bar backfilled, and returns how many rows
   * were newly counted (0 = nothing new, or the bar's ids were complete).
   */
  ingestBackfill(trades: readonly AggTrade[], all = true): number {
    let merged = 0;
    const touched = new Set<number>();
    for (const trade of trades) {
      if (!Number.isFinite(trade.qty) || trade.qty <= 0) continue;
      const timeSec = this.barTimeSec(trade.timeMs);
      const state = this.stateFor(timeSec);
      if (state.ids?.has(trade.id)) continue;
      // More ids already accepted than this tracker can remember: merging now
      // would double-count, so leave the bar labelled "since connect".
      if (state.ids && state.ids.size >= MAX_FORMING_IDS) continue;
      state.ids?.set(trade.id, true);
      this.addToBar(state.bar, trade.side, trade.qty);
      this.cvd += signed(trade.side, trade.qty);
      this.trades += 1;
      merged += 1;
      touched.add(timeSec);
    }
    for (const timeSec of touched) {
      const state = this.bars.get(timeSec);
      if (state) state.bar.backfilled = true;
    }
    if (all && merged > 0) this.backfilled = true;
    this.trimBars();
    return merged;
  }

  /**
   * Record a backfill attempt that returned nothing for the CURRENT forming
   * bar: the bar stays `backfilled: false`, which the footer reads as
   * "since connect".
   */
  markBackfillAttempt(): void {
    // Intentionally empty: absence of backfill is the default state.
  }

  /** Oldest → newest, capped at `limit` painted bars. */
  snapshot(limit = 120): DeltaSnapshot {
    const all = [...this.bars.values()].map((state) => ({ ...state.bar }));
    all.sort((a, b) => a.timeSec - b.timeSec);
    const bars = all.slice(Math.max(0, all.length - limit));
    const forming = bars.length > 0 ? bars[bars.length - 1] : null;
    return {
      timeframeSeconds: this.timeframeSeconds,
      bars,
      bar: forming,
      cvd: this.cvd,
      cvdSince: this.backfilled ? "backfill" : "connect",
      trades: this.trades,
    };
  }

  clear(): void {
    this.bars.clear();
    this.cvd = 0;
    this.trades = 0;
    this.backfilled = false;
  }

  private stateFor(timeSec: number): BarState {
    let state = this.bars.get(timeSec);
    if (state) return state;
    state = {
      bar: { timeSec, buyQty: 0, sellQty: 0, delta: 0, backfilled: false },
      ids: new Map(),
    };
    this.bars.set(timeSec, state);
    return state;
  }

  private addToBar(bar: DeltaBar, side: AggTrade["side"], qty: number): void {
    if (side === "buy") bar.buyQty += qty;
    else bar.sellQty += qty;
    bar.delta = bar.buyQty - bar.sellQty;
  }

  /** Keep only the newest MAX_BARS bars; CVD is a running total, unaffected. */
  private trimBars(): void {
    if (this.bars.size <= MAX_BARS) return;
    const oldest = [...this.bars.keys()].sort((a, b) => a - b);
    const drop = this.bars.size - MAX_BARS;
    for (const timeSec of oldest.slice(0, drop)) this.bars.delete(timeSec);
  }
}

export function emptyDeltaSnapshot(timeframeSeconds: number): DeltaSnapshot {
  return {
    timeframeSeconds,
    bars: [],
    bar: null,
    cvd: 0,
    cvdSince: "connect",
    trades: 0,
  };
}
