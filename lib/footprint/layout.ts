/**
 * Footprint layout — rectangles, text and ink, with no canvas in sight.
 *
 * Pure: the same bars, geometry, mode and theme always produce the same cells,
 * so every mode and level of detail is unit-testable without a browser. The
 * renderer layer only walks the result and paints.
 *
 * Level of detail (per cell, never per chart):
 *  - TEXT   when the cell is at least `textMinWidthPx` wide and `textMinHeightPx`
 *           tall (the numbers fit), up to `maxTextDraws` per frame;
 *  - BLOCKS otherwise (a proportional coloured band);
 *  - CANDLE when the bar is too narrow or the rows too short to hold anything —
 *           the bar then draws as the thin candle alone, never as a smear.
 *
 * The text cap is a hard per-frame budget: after it is spent, every further
 * cell degrades to blocks. It never changes WHICH data is drawn.
 */
import type { FootprintBarData } from "./fold";
import { cellInk } from "./palette";

export type FootprintMode = "split" | "delta" | "total";
export type FootprintLod = "auto" | "text" | "blocks" | "candle";

export type FootprintInk = {
  background: string;
  up: string;
  down: string;
  muted: string;
};

export type FootprintGeometry = {
  /** x of the first visible bar's left edge. */
  leftPx: number;
  /** Centre-to-centre distance between bars. */
  pitchPx: number;
  /** Painted cell width (never more than the pitch). */
  barWidthPx: number;
  /** y of the TOP visible display row's top edge. */
  topPx: number;
  /** Display row height. */
  rowPx: number;
  /** Highest visible display-row index (rows count DOWN from here). */
  topRow: number;
};

export type FootprintCellLayout = {
  row: number;
  x: number;
  y: number;
  w: number;
  h: number;
  buy: number;
  sell: number;
  total: number;
  delta: number;
  /** CSS fill for the whole cell (split mode paints two, see fillLeft/fillRight). */
  fill: string;
  fillLeft: string;
  fillRight: string;
  text: string | null;
  textColor: string;
  /** True when the cell's best black/white text misses 4.5:1 — block only. */
  lowContrast: boolean;
};

export type FootprintBarLayout = {
  time: number;
  x: number;
  width: number;
  partial: boolean;
  /** Nothing fits: paint the thin candle alone. */
  asCandle: boolean;
  cells: FootprintCellLayout[];
};

export type FootprintLayout = {
  bars: FootprintBarLayout[];
  /** Text cells actually emitted (never above the budget). */
  textDraws: number;
  /** Cells that wanted text but lost the budget. */
  textSkipped: number;
};

export type FootprintLayoutInput = {
  bars: readonly FootprintBarData[];
  mode: FootprintMode;
  lod: FootprintLod;
  geometry: FootprintGeometry;
  ink: FootprintInk;
  /** Hard cap on text cells in one frame. */
  maxTextDraws: number;
  textMinWidthPx?: number;
  textMinHeightPx?: number;
  /** Below this row height a bar draws as its candle. */
  minCellPx?: number;
};

export const DEFAULT_MAX_TEXT_DRAWS = 480;
export const MIN_TEXT_WIDTH_PX = 26;
export const MIN_TEXT_HEIGHT_PX = 9;
export const MIN_CELL_PX = 2.5;

/** Compact volume text: 3 significant digits, k/M suffix. */
export function formatVolume(value: number): string {
  const abs = Math.abs(value);
  if (!Number.isFinite(value)) return "–";
  if (abs >= 1e9) return `${trim(value / 1e9)}B`;
  if (abs >= 1e6) return `${trim(value / 1e6)}M`;
  if (abs >= 1e3) return `${trim(value / 1e3)}k`;
  if (abs === 0) return "0";
  return trim(value);
}

function trim(value: number): string {
  const abs = Math.abs(value);
  const digits = abs >= 100 ? 0 : abs >= 10 ? 1 : 2;
  const text = value.toFixed(digits);
  return text.replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1");
}

/** Signed delta text ("+12.4" / "−8.0"). */
export function formatDelta(value: number): string {
  if (!Number.isFinite(value)) return "–";
  if (value === 0) return "0";
  return `${value > 0 ? "+" : "−"}${formatVolume(Math.abs(value))}`;
}

function maxOf(values: number[]): number {
  let max = 0;
  for (const value of values) if (value > max) max = value;
  return max;
}

export function layoutFootprint(input: FootprintLayoutInput): FootprintLayout {
  const {
    bars,
    mode,
    lod,
    geometry,
    ink,
    maxTextDraws,
    textMinWidthPx = MIN_TEXT_WIDTH_PX,
    textMinHeightPx = MIN_TEXT_HEIGHT_PX,
    minCellPx = MIN_CELL_PX,
  } = input;

  const asCandleAll =
    lod === "candle" || geometry.rowPx < minCellPx || geometry.barWidthPx < 3;
  const textWanted = lod === "text" || lod === "auto";
  const blockOnly = lod === "blocks";

  let textDraws = 0;
  let textSkipped = 0;

  const out: FootprintBarLayout[] = bars.map((bar, index) => {
    const x = geometry.leftPx + index * geometry.pitchPx;
    const width = Math.max(1, Math.min(geometry.pitchPx, geometry.barWidthPx));
    if (asCandleAll) {
      return { time: bar.time, x, width, partial: bar.partial, asCandle: true, cells: [] };
    }

    const maxSide = maxOf(bar.rows.map((row) => Math.max(row.buy, row.sell)));
    const maxMagnitude = maxOf(
      bar.rows.map((row) => (mode === "delta" ? Math.abs(row.delta) : row.total)),
    );

    const cells: FootprintCellLayout[] = [];
    for (const row of bar.rows) {
      if (row.row > geometry.topRow) continue;
      const y = geometry.topPx + (geometry.topRow - row.row) * geometry.rowPx;
      const h = Math.max(1, geometry.rowPx);
      const buyShare = maxSide > 0 ? row.buy / maxSide : 0;
      const sellShare = maxSide > 0 ? row.sell / maxSide : 0;
      const magnitudeShare =
        maxMagnitude > 0
          ? (mode === "delta" ? Math.abs(row.delta) : row.total) / maxMagnitude
          : 0;
      const side = mode === "split" ? (row.delta >= 0 ? ink.up : ink.down) : row.delta >= 0 ? ink.up : ink.down;
      const alpha = 0.14 + 0.62 * magnitudeShare;
      const paint = cellInk(ink.background, side, alpha);
      const buyPaint = cellInk(ink.background, ink.up, 0.2 + 0.6 * buyShare);
      const sellPaint = cellInk(ink.background, ink.down, 0.2 + 0.6 * sellShare);

      const wantsText = textWanted && !blockOnly && !paint.lowContrast;
      const fitsText = width >= textMinWidthPx && h >= textMinHeightPx;
      let text: string | null = null;
      if (wantsText && fitsText) {
        if (textDraws < maxTextDraws) {
          text =
            mode === "delta"
              ? formatDelta(row.delta)
              : mode === "total"
                ? formatVolume(row.total)
                : `${formatVolume(row.sell)} · ${formatVolume(row.buy)}`;
          textDraws += 1;
        } else {
          textSkipped += 1;
        }
      }

      cells.push({
        row: row.row,
        x,
        y,
        w: width,
        h,
        buy: row.buy,
        sell: row.sell,
        total: row.total,
        delta: row.delta,
        fill: paint.fill,
        fillLeft: sellPaint.fill,
        fillRight: buyPaint.fill,
        text,
        textColor: paint.text,
        lowContrast: paint.lowContrast,
      });
    }

    return { time: bar.time, x, width, partial: bar.partial, asCandle: false, cells };
  });

  return { bars: out, textDraws, textSkipped };
}
