/**
 * The Footprint reading views: Columns, Cluster and Ladder.
 *
 *  - COLUMNS (default): one column per bar, one row per price step — the classic
 *    footprint grid.
 *  - CLUSTER: the same grid, but each row's box is as wide as its share of the
 *    bar's busiest row, so a bar reads as a profile, not a wall.
 *  - LADDER: one band per price level ACROSS the visible bars, split buy/sell,
 *    with the level's price on the left. It answers "where is the volume", not
 *    "which bar".
 *
 * All three draw the same payload; only the geometry differs. The ladder layout
 * is pure, so it is unit-testable without a canvas.
 */
import type { FootprintBarData } from "./fold";
import { cellInk, type CellInk } from "./palette";
import type { FootprintGeometry, FootprintInk } from "./layout";
import { rowPriceText } from "./fold";
import type { FootprintGrid } from "./grid";

export type FootprintView = "columns" | "cluster" | "ladder";

export function asView(value: unknown): FootprintView {
  return value === "cluster" || value === "ladder" || value === "columns" ? value : "columns";
}

/** Width of one cluster row: its share of the bar's busiest row, never a sliver. */
export function clusterWidth(
  total: number,
  busiest: number,
  width: number,
): number {
  if (!(width > 0)) return 0;
  const share = busiest > 0 ? Math.max(0, Math.min(1, total / busiest)) : 0;
  return Math.max(1, Math.round(width * share));
}

export type LadderBand = {
  /** Display row index (prices count down as the index falls). */
  row: number;
  /** Top edge, CSS px. */
  y: number;
  h: number;
  sell: number;
  buy: number;
  total: number;
  /** Painted length for this level, CSS px. */
  width: number;
  /** The sell part of `width`, CSS px. */
  sellWidth: number;
  /** Price of the level's lower edge, exact decimal text. */
  label: string;
  ink: CellInk;
};

export type LadderInput = {
  bars: ReadonlyArray<FootprintBarData>;
  geometry: FootprintGeometry;
  grid: FootprintGrid;
  ink: FootprintInk;
  /** Painted length available to the longest level, CSS px. */
  widthPx: number;
  /** Alpha for a level at the busiest total (toned down for the others). */
  maxAlpha?: number;
};

/**
 * Aggregate the visible bars into one band per price level.
 *
 * Levels are ordered top-down as they appear on screen; a level above the top
 * visible row or below the bounds is dropped, so the ladder is always aligned
 * with the candles behind it.
 */
export function layoutLadder(input: LadderInput): LadderBand[] {
  const { bars, geometry, grid, ink, widthPx, maxAlpha = 0.62 } = input;
  const byRow = new Map<number, { sell: number; buy: number }>();
  for (const bar of bars) {
    for (const cell of bar.rows) {
      if (cell.row > geometry.topRow) continue;
      const into = byRow.get(cell.row) ?? { sell: 0, buy: 0 };
      into.sell += cell.sell;
      into.buy += cell.buy;
      byRow.set(cell.row, into);
    }
  }
  if (byRow.size === 0) return [];
  const levels = [...byRow.entries()]
    .map(([row, sums]) => ({ row, ...sums, total: sums.sell + sums.buy }))
    .filter((level) => level.total > 0)
    .sort((a, b) => b.row - a.row);
  const busiest = levels.reduce((max, level) => Math.max(max, level.total), 0);
  const room = Math.max(1, widthPx);
  const bands: LadderBand[] = [];
  for (const level of levels) {
    const y = geometry.topPx + (geometry.topRow - level.row) * geometry.rowPx;
    const h = Math.max(1, geometry.rowPx);
    const width = clusterWidth(level.total, busiest, room);
    const share = busiest > 0 ? level.total / busiest : 0;
    bands.push({
      row: level.row,
      y,
      h,
      sell: level.sell,
      buy: level.buy,
      total: level.total,
      width,
      sellWidth: level.total > 0 ? (width * level.sell) / level.total : 0,
      label: rowPriceText(level.row, grid),
      ink: cellInk(ink.background, ink.up, 0.2 + maxAlpha * share),
    });
  }
  return bands;
}
