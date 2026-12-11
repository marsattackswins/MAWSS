/**
 * Footprint settings, and the payload the renderer layer paints.
 *
 * Every threshold is a setting: the mode, the level of detail, the text budget,
 * the smallest print that counts, and the manual row size. Nothing here is a
 * hidden constant a user cannot reach in the chart-settings dialog.
 */
import type { FootprintBarData } from "./fold";
import type { FootprintLod, FootprintMode } from "./layout";
import { asView, type FootprintView } from "./view";

export type FootprintRowSize = "auto" | number;

export type FootprintSettings = {
  mode: FootprintMode;
  lod: FootprintLod;
  /** Columns (default), Cluster or Ladder — the same data, three readings. */
  view: FootprintView;
  /** Display row size as a multiple of the base row, or auto. */
  rowSize: FootprintRowSize;
  /** Hard cap on text cells per frame. */
  maxTextDraws: number;
  /** Prints below this size (base asset) are ignored. */
  minPrint: number;
  /** Rows a display row may not go below (px) in auto mode. */
  minRowPx: number;
};

export const FOOTPRINT_DEFAULTS: FootprintSettings = {
  mode: "split",
  lod: "auto",
  view: "columns",
  rowSize: "auto",
  maxTextDraws: 480,
  minPrint: 0,
  minRowPx: 14,
};

function asMode(value: unknown): FootprintMode {
  return value === "delta" || value === "total" || value === "split" ? value : "split";
}

function asLod(value: unknown): FootprintLod {
  return value === "text" || value === "blocks" || value === "candle" || value === "auto"
    ? value
    : "auto";
}

/** Read a settings bag from the renderer (never throws on junk). */
export function footprintSettings(bag: Record<string, unknown> | undefined): FootprintSettings {
  const source = bag ?? {};
  const rowSize = source.rowSize;
  const numericRowSize =
    typeof rowSize === "number" && Number.isFinite(rowSize) && rowSize >= 1
      ? Math.floor(rowSize)
      : "auto";
  const maxText = source.maxTextDraws;
  const minPrint = source.minPrint;
  const minRowPx = source.minRowPx;
  return {
    mode: asMode(source.mode),
    lod: asLod(source.lod),
    view: asView(source.view),
    rowSize: numericRowSize,
    maxTextDraws:
      typeof maxText === "number" && Number.isFinite(maxText) && maxText >= 0
        ? Math.min(4_000, Math.floor(maxText))
        : FOOTPRINT_DEFAULTS.maxTextDraws,
    minPrint:
      typeof minPrint === "number" && Number.isFinite(minPrint) && minPrint > 0
        ? minPrint
        : FOOTPRINT_DEFAULTS.minPrint,
    minRowPx:
      typeof minRowPx === "number" && Number.isFinite(minRowPx) && minRowPx > 0
        ? Math.min(64, minRowPx)
        : FOOTPRINT_DEFAULTS.minRowPx,
  };
}

/** One bar, compact enough to push through the native channel each frame. */
export type FootprintBarPayload = {
  /** Chart bar open, seconds. */
  time: number;
  /** Base-grid rows: [rowIndex, buy, sell]. */
  rows: Array<[number, number, number]>;
  buy: number;
  sell: number;
  volume: number;
  coverage: number | null;
  partial: boolean;
};

export type FootprintLayerData = {
  kind: "footprint";
  /** Bumped on every trade batch — the layer's bitmap cache key. */
  rev: number;
  symbol: string;
  /** Exchange tick as a decimal string. */
  tick: string;
  digits: number;
  /** Base row height in ticks, fixed for the symbol's session. */
  rowTicks: number;
  /** The chart's bar interval, seconds (bars are folded at this size). */
  barSeconds: number;
  bars: FootprintBarPayload[];
};

export function barPayload(bar: FootprintBarData): FootprintBarPayload {
  return {
    time: bar.time,
    rows: bar.rows.map((row) => [row.row, row.buy, row.sell] as [number, number, number]),
    buy: bar.buy,
    sell: bar.sell,
    volume: bar.volume,
    coverage: bar.coverage,
    partial: bar.partial,
  };
}
