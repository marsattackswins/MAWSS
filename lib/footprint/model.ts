/**
 * The footprint trade store: one minute column per (symbol, UTC minute), one row
 * per base price row.
 *
 * Display only. Numbers come from Binance's Aggregate Trade Streams and the
 * Compressed/Aggregate Trades List:
 * - https://developers.binance.com/docs/derivatives/usds-margined-futures/websocket-market-streams/Aggregate-Trade-Streams
 * - https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Compressed-Aggregate-Trades-List
 * A record's `m` is "is the buyer the market maker?" — `true` means the SELLER
 * crossed, so the print is a sell (see `aggressorSide` in lib/orderflow/agg-trade).
 *
 * Bounds: the oldest minute columns are evicted first, and a column keeps at
 * most `MAX_ROWS_PER_COLUMN` rows (the rows nearest its own volume peak win).
 * Per-column totals are kept incrementally so a bar sum is a cheap fold.
 */
import type { AggTrade } from "@/lib/orderflow/agg-trade";
import { priceToUnits } from "./tick";
import { makeGrid, rowIndexForUnits, chooseBaseRowTicks, type FootprintGrid } from "./grid";

/** Minute columns kept per symbol (two days). */
export const MAX_COLUMNS = 2_880;
/** Rows kept per minute column. */
export const MAX_ROWS_PER_COLUMN = 512;
/** Trade ids remembered for dedupe (a bounded ring of recent ids). */
export const MAX_SEEN_IDS = 100_000;

export type FootprintCell = { buy: number; sell: number };

export type FootprintColumn = {
  /** UTC minute open, seconds. */
  minute: number;
  /** Base-row index → buy/sell volume (base asset units). */
  rows: Map<number, FootprintCell>;
  buy: number;
  sell: number;
  volume: number;
  /** Base-row index of the busiest row in this minute (ties: lower price). */
  busiestRow: number | null;
  busiestVolume: number;
};

export type FootprintGridRecord = {
  digits: number;
  tick: string;
  rowTicks: number;
};

export type FootprintModelOptions = {
  /** Exchange tick as a string ("0.10"). */
  tick: string;
  /** Reference price used once, when the base row size is first chosen. */
  referencePrice: number;
  /** Injected clock for tests. */
  nowMs?: () => number;
};

export type FootprintBarRows = {
  /** Rows at the BASE grid: base-row index → buy/sell. */
  rows: Map<number, FootprintCell>;
  buy: number;
  sell: number;
  volume: number;
  busiestRow: number | null;
  busiestVolume: number;
};

function emptyColumn(minute: number): FootprintColumn {
  return {
    minute,
    rows: new Map(),
    buy: 0,
    sell: 0,
    volume: 0,
    busiestRow: null,
    busiestVolume: 0,
  };
}

export class FootprintModel {
  readonly grid: FootprintGrid;
  readonly gridRecord: FootprintGridRecord;
  private readonly columns = new Map<number, FootprintColumn>();
  private readonly seen: Set<number> = new Set();
  private readonly seenOrder: number[] = [];
  private readonly nowMs: () => number;

  constructor(private readonly options: FootprintModelOptions) {
    const rowTicks = chooseBaseRowTicks(options.tick, options.referencePrice);
    this.grid = makeGrid(options.tick, rowTicks, 1);
    this.gridRecord = {
      digits: this.grid.digits,
      tick: String(options.tick),
      rowTicks,
    };
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  /** Every minute column, oldest first (tests and persistence read this). */
  columnList(): FootprintColumn[] {
    return [...this.columns.values()].sort((a, b) => a.minute - b.minute);
  }

  column(minute: number): FootprintColumn | undefined {
    return this.columns.get(minute);
  }

  get columnCount(): number {
    return this.columns.size;
  }

  get lastMinute(): number | null {
    let last: number | null = null;
    for (const minute of this.columns.keys()) last = last == null ? minute : Math.max(last, minute);
    return last;
  }

  /**
   * Add one aggregate trade. Duplicate ids are dropped; an out-of-order id is
   * accepted (it lands in its own minute), so a reconnect's replay never
   * double-counts but also never loses a print.
   */
  add(trade: AggTrade): boolean {
    if (!Number.isFinite(trade.id) || this.seen.has(trade.id)) return false;
    const units = priceToUnits(trade.price, this.grid.digits);
    if (units == null || !Number.isFinite(trade.qty) || trade.qty <= 0) return false;
    this.remember(trade.id);
    const minute = Math.floor(trade.timeMs / 60_000) * 60;
    let column = this.columns.get(minute);
    if (!column) {
      column = emptyColumn(minute);
      this.columns.set(minute, column);
      this.evictColumns();
    }
    const row = rowIndexForUnits(units, this.grid);
    const cell = column.rows.get(row);
    if (cell) {
      if (trade.side === "buy") cell.buy += trade.qty;
      else cell.sell += trade.qty;
    } else {
      column.rows.set(row, {
        buy: trade.side === "buy" ? trade.qty : 0,
        sell: trade.side === "sell" ? trade.qty : 0,
      });
      if (column.rows.size > MAX_ROWS_PER_COLUMN) this.trimColumn(column);
    }
    if (trade.side === "buy") column.buy += trade.qty;
    else column.sell += trade.qty;
    column.volume += trade.qty;
    const total = column.rows.get(row)!;
    const rowVolume = total.buy + total.sell;
    if (
      column.busiestRow == null ||
      rowVolume > column.busiestVolume ||
      (rowVolume === column.busiestVolume && row < column.busiestRow)
    ) {
      column.busiestRow = row;
      column.busiestVolume = rowVolume;
    }
    return true;
  }

  /** Fold the minute columns overlapping one bar into base-grid rows. */
  barRows(barOpenSec: number, barSeconds: number): FootprintBarRows {
    const rows = new Map<number, FootprintCell>();
    let buy = 0;
    let sell = 0;
    const end = barOpenSec + barSeconds;
    for (const column of this.columns.values()) {
      if (column.minute < barOpenSec || column.minute >= end) continue;
      buy += column.buy;
      sell += column.sell;
      for (const [row, cell] of column.rows) {
        const into = rows.get(row);
        if (into) {
          into.buy += cell.buy;
          into.sell += cell.sell;
        } else {
          rows.set(row, { buy: cell.buy, sell: cell.sell });
        }
      }
    }
    let busiestRow: number | null = null;
    let busiestVolume = 0;
    for (const [row, cell] of rows) {
      const volume = cell.buy + cell.sell;
      if (volume > busiestVolume || (volume === busiestVolume && busiestRow != null && row < busiestRow)) {
        busiestRow = row;
        busiestVolume = volume;
      }
    }
    return { rows, buy, sell, volume: buy + sell, busiestRow, busiestVolume };
  }

  /** Forget everything (a symbol switch or a test reset). */
  clear(): void {
    this.columns.clear();
    this.seen.clear();
    this.seenOrder.length = 0;
  }

  private remember(id: number): void {
    this.seen.add(id);
    this.seenOrder.push(id);
    if (this.seenOrder.length > MAX_SEEN_IDS) {
      const drop = this.seenOrder.splice(0, this.seenOrder.length - MAX_SEEN_IDS);
      for (const old of drop) this.seen.delete(old);
    }
  }

  /** Evict the oldest columns beyond the cap. */
  private evictColumns(): void {
    if (this.columns.size <= MAX_COLUMNS) return;
    const minutes = [...this.columns.keys()].sort((a, b) => a - b);
    const drop = minutes.slice(0, this.columns.size - MAX_COLUMNS);
    for (const minute of drop) this.columns.delete(minute);
  }

  /** Keep the rows nearest this column's busiest row when the cap is hit. */
  private trimColumn(column: FootprintColumn): void {
    if (column.rows.size <= MAX_ROWS_PER_COLUMN) return;
    const centre = column.busiestRow ?? Math.floor(
      [...column.rows.keys()].reduce((sum, row) => sum + row, 0) / column.rows.size,
    );
    const rows = [...column.rows.entries()].sort(
      (a, b) => Math.abs(a[0] - centre) - Math.abs(b[0] - centre),
    );
    column.rows.clear();
    for (const [row, cell] of rows.slice(0, MAX_ROWS_PER_COLUMN)) column.rows.set(row, cell);
  }
}
