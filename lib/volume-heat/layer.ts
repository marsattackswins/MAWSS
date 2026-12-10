/**
 * Volume Heat renderer layer — the pixels.
 *
 * Registered through Vela's PUBLIC layer seam (`registerRendererLayer`) with
 * `placement: 'below-data'`, so the heat sits behind the candles on its own
 * transparent canvas: candles, the last-price line, the crosshair and the
 * drawings all paint over it, and the layer canvas belongs to the renderer's
 * pointer-events:none pile, so it never intercepts a drag or a click.
 *
 * Legibility model (why the pixels look the way they do):
 *  - a CHROMATIC, perceptually ordered ramp (cool → warm by default) from
 *    ./ramp — not a grey gradient derived from neutral theme tokens;
 *  - five discrete steps, each painted at its own alpha (cold translucent, hot at
 *    the ceiling), so the ramp still tells five bands apart at ≤35 % alpha;
 *  - the ceiling itself comes from ./ramp's contrast report, which checks every
 *    step against both candle colours and the chart chrome.
 *
 * Cost model:
 *  - the grid is built for the VISIBLE columns only, never for all loaded bars;
 *  - the painted result lives in an offscreen bitmap keyed by symbol, timeframe,
 *    mode, ramp, every setting, the visible bar run, the zoom pitch, the plot
 *    size and the price window (see ./cache.ts);
 *  - a horizontal pan blits that bitmap and repaints only the exposed strip;
 *  - a live tick changes one bar, which changes the content key, so the visible
 *    run repaints once per frame — the renderer's own frame, never a timer;
 *  - pointer moves (`repaintOnCursor`) only move the DOM tooltip: when the
 *    content key and the pan offset are unchanged the bitmap is left alone, so
 *    hovering costs no canvas work at all.
 *
 * The legend and the hover tooltip are DOM siblings of the layer canvas (the
 * chart's plot container), because a below-data canvas cannot paint text over
 * the candles. They are `pointer-events: none`, theme-token styled, and carry
 * `data-testid="heat-legend"` / `"heat-tooltip"` for the e2e run.
 */
import { registerRendererLayer } from "@/lib/charting";
import type { RendererLayerArgs, RendererLayerInstance } from "@/lib/charting";
import {
  buildHeatGrid,
  clampHeatIntensity,
  clampHeatOpacity,
  heatPercentile,
  heatRowEdges,
  heatStepIndex,
  normalizeHeat,
  HEAT_RAMP_STEPS,
  type HeatBar,
  type HeatGrid,
  type HeatScale,
} from "./model";
import { heatPaintFrame, planHeatPaint, type HeatPaintFrame } from "./cache";
import {
  contrastSafeOpacity,
  heatPaintSteps,
  type ThemeColors,
} from "./ramp";
import { heatLegendModel } from "./legend";
import { heatHoverFromGrid, heatHoverLines } from "./hover";
import type { HeatLayerData } from "./layer-data";

/** CSS pixels per row when `cellSize` is auto: a readable band, not a smear. */
const AUTO_ROW_PX = 6;
const MIN_ROWS = 8;
const MAX_ROWS = 256;

function themeColors(args: RendererLayerArgs): ThemeColors {
  return {
    background: args.theme.background,
    upColor: args.theme.upColor,
    downColor: args.theme.downColor,
    textColor: args.theme.textColor,
    gridColor: args.theme.gridColor,
  };
}

function rowCount(cellSize: number, height: number): number {
  const usable = Math.max(1, height);
  if (cellSize > 0) {
    return Math.max(MIN_ROWS, Math.min(MAX_ROWS, Math.floor(usable / cellSize)));
  }
  return Math.max(MIN_ROWS, Math.min(MAX_ROWS, Math.round(usable / AUTO_ROW_PX)));
}

/** The visible bar run, padded by one column so half-bars at the edges paint. */
function visibleRun(args: RendererLayerArgs): { from: number; to: number } {
  const { coords, bars } = args;
  const last = bars.length - 1;
  if (last < 0) return { from: 0, to: -1 };
  const from = Math.max(0, Math.floor(coords.xToLogical(0)) - 1);
  const to = Math.min(last, Math.ceil(coords.xToLogical(coords.width)) + 1);
  return { from: Math.min(from, to), to };
}

type HeatSourceBar = { high: number; low: number; volume?: number };

function toHeatBars(bars: readonly HeatSourceBar[]): HeatBar[] {
  return bars.map((bar) => ({
    time: 0,
    open: 0,
    high: bar.high,
    low: bar.low,
    close: 0,
    volume: bar.volume ?? 0,
  }));
}

type PaintArgs = {
  g: CanvasRenderingContext2D;
  args: RendererLayerArgs;
  data: HeatLayerData;
  rows: number;
  rowEdges: number[];
  scale: HeatScale;
  /** The five painted cell colours (step 0 coldest) — exactly what the legend shows. */
  paint: string[];
  /** Opacity ceiling actually usable in this palette (candle-contrast safe). */
  opacity: number;
};

function rowBand(paint: PaintArgs, row: number): { top: number; bottom: number } | null {
  const { coords, scale, bounds } = paint.args;
  const yA = coords.priceToY(paint.rowEdges[row]!, scale, bounds);
  const yB = coords.priceToY(paint.rowEdges[row + 1]!, scale, bounds);
  const top = Math.max(bounds.top, Math.min(yA, yB));
  const bottom = Math.min(bounds.top + bounds.height, Math.max(yA, yB));
  return bottom > top ? { top, bottom } : null;
}

function paintCell(
  paint: PaintArgs,
  band: { top: number; bottom: number },
  x0: number,
  x1: number,
  normalized: number,
): void {
  const step = heatStepIndex(normalized, HEAT_RAMP_STEPS);
  if (step < 0) return;
  // One opaque fill of the exact colour the ramp/legend measured: no second
  // alpha pass, so the pixel a user sees is the pixel the contrast test checked.
  paint.g.globalAlpha = 1;
  paint.g.fillStyle = paint.paint[step] ?? paint.paint[paint.paint.length - 1]!;
  paint.g.fillRect(x0, band.top, x1 - x0 + 0.5, band.bottom - band.top + 0.5);
}

export type PaintedHeat = {
  grid: HeatGrid;
  firstBar: number;
};

/** Grid mode: one column per bar, its volume spread over its own range. */
function paintGridColumns(
  paint: PaintArgs,
  firstBar: number,
  lastBar: number,
): PaintedHeat | null {
  const { args, rows, rowEdges, scale } = paint;
  const { coords, bars } = args;
  const visible = bars.slice(firstBar, lastBar + 1);
  const grid = buildHeatGrid(toHeatBars(visible), {
    mode: "grid",
    rows,
    low: rowEdges[0]!,
    high: rowEdges[rows]!,
    scale,
  });
  const normalized = normalizeHeat(grid.values, paint.data.percentile, paint.data.logScale, paint.data.stretch);
  const pitch = Math.max(1, coords.pxPerBar());
  for (let col = 0; col < grid.cols; col += 1) {
    const center = coords.logicalToX(firstBar + col);
    const x0 = Math.max(0, center - pitch / 2);
    const x1 = Math.min(coords.width, center + pitch / 2);
    if (x1 <= x0) continue;
    for (let row = 0; row < rows; row += 1) {
      const value = normalized[col * rows + row] ?? 0;
      if (value <= 0) continue;
      const band = rowBand(paint, row);
      if (!band) continue;
      paintCell(paint, band, x0, x1, value);
    }
  }
  paint.g.globalAlpha = 1;
  return { grid, firstBar };
}

/** Price mode: volume-at-price bands across the full plot width. */
function paintPriceBands(paint: PaintArgs, firstBar: number, lastBar: number): PaintedHeat {
  const { args, rows, rowEdges, scale } = paint;
  const bars = args.bars.slice(firstBar, lastBar + 1);
  const grid = buildHeatGrid(toHeatBars(bars), {
    mode: "price",
    rows,
    low: rowEdges[0]!,
    high: rowEdges[rows]!,
    scale,
  });
  const normalized = normalizeHeat(grid.values, paint.data.percentile, paint.data.logScale, paint.data.stretch);
  for (let row = 0; row < rows; row += 1) {
    const value = normalized[row] ?? 0;
    if (value <= 0) continue;
    const band = rowBand(paint, row);
    if (!band) continue;
    paintCell(paint, band, 0, args.coords.width, value);
  }
  paint.g.globalAlpha = 1;
  return { grid, firstBar };
}

/** Bar mode: tint each visible bar's own range by its volume percentile. */
function paintBarTints(paint: PaintArgs, firstBar: number, lastBar: number): PaintedHeat {
  const { args } = paint;
  const { coords, bounds } = args;
  const visible = args.bars.slice(firstBar, lastBar + 1);
  const heatBars = toHeatBars(visible);
  const grid = buildHeatGrid(heatBars, { mode: "bar", rows: 1, low: 0, high: 1, scale: "linear" });
  const normalized = normalizeHeat(grid.columnTotals, paint.data.percentile, paint.data.logScale, paint.data.stretch);
  const pitch = Math.max(1, coords.pxPerBar());

  heatBars.forEach((bar, index) => {
    const value = normalized[index] ?? 0;
    const step = heatStepIndex(value, HEAT_RAMP_STEPS);
    if (step < 0) return;
    const center = coords.logicalToX(firstBar + index);
    const x0 = Math.max(0, center - pitch / 2);
    const x1 = Math.min(coords.width, center + pitch / 2);
    const yTop = coords.priceToY(bar.high, args.scale, bounds);
    const yBottom = coords.priceToY(bar.low, args.scale, bounds);
    const top = Math.max(bounds.top, Math.min(yTop, yBottom));
    const bottom = Math.min(bounds.top + bounds.height, Math.max(yTop, yBottom));
    if (x1 <= x0 || bottom <= top) return;
    paint.g.globalAlpha = 1;
    paint.g.fillStyle = paint.paint[step] ?? paint.paint[paint.paint.length - 1]!;
    paint.g.fillRect(x0, top, x1 - x0 + 0.5, bottom - top + 0.5);
  });
  paint.g.globalAlpha = 1;
  return { grid, firstBar };
}

function paintVisible(paint: PaintArgs, run: { from: number; to: number }): PaintedHeat {
  if (paint.data.mode === "price") return paintPriceBands(paint, run.from, run.to);
  if (paint.data.mode === "bar") return paintBarTints(paint, run.from, run.to);
  return paintGridColumns(paint, run.from, run.to) ?? { grid: emptyGrid(), firstBar: run.from };
}

function emptyGrid(): HeatGrid {
  return {
    mode: "bar",
    rows: 0,
    cols: 0,
    rowEdges: [],
    values: new Float64Array(0),
    columnTotals: new Float64Array(0),
  };
}

/** Volume range of the painted cells — the legend's two numbers. */
export function heatRangeOf(grid: HeatGrid, percentile: number): { min: number; cap: number } {
  const values = grid.mode === "bar" ? grid.columnTotals : grid.values;
  let min = Number.POSITIVE_INFINITY;
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i]!;
    if (value > 0 && value < min) min = value;
  }
  return {
    min: Number.isFinite(min) ? min : 0,
    cap: heatPercentile(values, percentile),
  };
}

type HeatChrome = {
  legend: HTMLDivElement;
  legendSwatches: HTMLDivElement[];
  legendLow: HTMLSpanElement;
  legendHigh: HTMLSpanElement;
  legendClip: HTMLDivElement;
  tooltip: HTMLDivElement;
  tooltipBody: HTMLDivElement;
  destroy(): void;
};

const MONO = "ui-monospace, SFMono-Regular, Menlo, monospace";

/** The DOM legend + tooltip that live on top of the layer canvas. */
function createChrome(canvas: HTMLCanvasElement, args: RendererLayerArgs): HeatChrome | null {
  const host = canvas.parentElement;
  if (!host) return null;
  const chip = args.theme.bgChip ?? args.theme.background;
  const border = args.theme.border ?? args.theme.borderColor;
  const ink = args.theme.textPrimary ?? args.theme.textColor;
  const muted = args.theme.textSecondary ?? args.theme.textColor;

  const legend = document.createElement("div");
  legend.dataset.testid = "heat-legend";
  Object.assign(legend.style, {
    position: "absolute",
    // The chart's own indicator rows own the top-left corner, so the legend
    // sits in the empty top-right of the plot instead of under their stack.
    top: "8px",
    right: "8px",
    zIndex: "3",
    pointerEvents: "none",
    display: "none",
    padding: "5px 7px",
    borderRadius: "4px",
    border: `1px solid ${border}`,
    background: chip,
    fontFamily: args.theme.fontFamily ?? "sans-serif",
    fontSize: "10px",
    lineHeight: "13px",
    color: ink,
    maxWidth: "260px",
  } satisfies Partial<CSSStyleDeclaration>);

  const title = document.createElement("div");
  title.textContent = "Vol heat";
  title.style.fontWeight = "600";
  const note = document.createElement("div");
  note.textContent = "approximation from candle volume";
  note.style.color = muted;

  const row = document.createElement("div");
  Object.assign(row.style, { display: "flex", alignItems: "center", gap: "5px", marginTop: "3px" });
  const legendLow = document.createElement("span");
  legendLow.style.fontFamily = MONO;
  const bar = document.createElement("div");
  Object.assign(bar.style, {
    display: "flex",
    width: "92px",
    height: "8px",
    borderRadius: "2px",
    overflow: "hidden",
  });
  const legendSwatches = Array.from({ length: HEAT_RAMP_STEPS }, () => {
    const swatch = document.createElement("div");
    Object.assign(swatch.style, { flex: "1", height: "100%" });
    bar.appendChild(swatch);
    return swatch;
  });
  const legendHigh = document.createElement("span");
  legendHigh.style.fontFamily = MONO;
  row.append(legendLow, bar, legendHigh);
  const legendClip = document.createElement("div");
  legendClip.style.color = muted;
  legendClip.style.display = "none";
  legend.append(title, note, row, legendClip);

  const tooltip = document.createElement("div");
  tooltip.dataset.testid = "heat-tooltip";
  Object.assign(tooltip.style, {
    position: "absolute",
    zIndex: "4",
    pointerEvents: "none",
    display: "none",
    padding: "5px 7px",
    borderRadius: "4px",
    border: `1px solid ${border}`,
    background: chip,
    color: ink,
    fontFamily: args.theme.fontFamily ?? "sans-serif",
    fontSize: "10px",
    lineHeight: "13px",
    whiteSpace: "nowrap",
    boxShadow: "0 2px 8px rgba(0,0,0,0.35)",
  } satisfies Partial<CSSStyleDeclaration>);
  const tooltipBody = document.createElement("div");
  tooltipBody.style.fontFamily = MONO;
  const tooltipNote = document.createElement("div");
  tooltipNote.textContent = "approximation from candle volume";
  tooltipNote.style.color = muted;
  tooltip.append(tooltipBody, tooltipNote);

  host.append(legend, tooltip);
  return {
    legend,
    legendSwatches,
    legendLow,
    legendHigh,
    legendClip,
    tooltip,
    tooltipBody,
    destroy() {
      legend.remove();
      tooltip.remove();
    },
  };
}

function createVolumeHeatLayer(): RendererLayerInstance {
  let canvas: HTMLCanvasElement | null = null;
  let surface: HTMLCanvasElement | null = null;
  let frame: HeatPaintFrame | null = null;
  let chrome: HeatChrome | null = null;
  let legendKey = "";
  /** The grid the current bitmap was painted from — the hover readout's source. */
  let painted: PaintedHeat | null = null;
  let paintedRun: { from: number; to: number } = { from: 0, to: -1 };
  let paintedRange = { min: 0, cap: 0 };

  const ensureSurface = (
    width: number,
    height: number,
    dpr: number,
  ): CanvasRenderingContext2D | null => {
    if (!surface) surface = document.createElement("canvas");
    const bw = Math.max(1, Math.round(width * dpr));
    const bh = Math.max(1, Math.round(height * dpr));
    if (surface.width !== bw || surface.height !== bh) {
      surface.width = bw;
      surface.height = bh;
    }
    const ctx = surface.getContext("2d");
    if (!ctx) return null;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    return ctx;
  };

  const updateLegend = (
    dom: HeatChrome,
    args: RendererLayerArgs,
    data: HeatLayerData,
    opacity: number,
  ): void => {
    if (!painted) return;
    const range = paintedRange;
    const key = `${data.ramp}|${opacity}|${data.percentile}|${data.logScale}|${range.min}|${range.cap}|${args.theme.name}`;
    if (key === legendKey) return;
    legendKey = key;
    const model = heatLegendModel({
      theme: themeColors(args),
      ramp: data.ramp,
      opacity,
      minCell: range.min,
      capCell: range.cap,
      percentile: data.percentile,
      logScale: data.logScale,
      steps: HEAT_RAMP_STEPS,
    });
    dom.legend.style.display = "block";
    dom.legendLow.textContent = model.low;
    dom.legendHigh.textContent = model.high;
    model.steps.forEach((step, i) => {
      const swatch = dom.legendSwatches[i];
      if (swatch) swatch.style.background = step.color;
    });
    dom.legendClip.textContent = model.clip ?? "";
    dom.legendClip.style.display = model.clip ? "block" : "none";
  };

  const updateTooltip = (dom: HeatChrome, args: RendererLayerArgs): void => {
    const cursor = args.cursor;
    if (!cursor || !painted || paintedRun.to < paintedRun.from) {
      dom.tooltip.style.display = "none";
      return;
    }
    const barIndex = Math.round(args.coords.xToLogical(cursor.x));
    const price = args.coords.yToPrice(cursor.y, args.scale, args.bounds);
    if (
      barIndex < paintedRun.from ||
      barIndex > paintedRun.to ||
      barIndex < 0 ||
      barIndex >= args.bars.length
    ) {
      dom.tooltip.style.display = "none";
      return;
    }
    const hover = heatHoverFromGrid({
      grid: painted.grid,
      barIndex,
      firstBar: painted.firstBar,
      price,
    });
    if (!hover || !(hover.value > 0)) {
      dom.tooltip.style.display = "none";
      return;
    }
    const lines = heatHoverLines(hover);
    dom.tooltipBody.textContent = `${lines[0] ?? ""}\n${lines[1] ?? ""}`;
    dom.tooltipBody.style.whiteSpace = "pre";
    dom.tooltip.style.display = "block";
    const width = args.coords.width;
    const height = args.coords.height;
    const left = Math.min(Math.max(6, cursor.x + 14), Math.max(6, width - 232));
    const top = Math.min(Math.max(6, cursor.y + 14), Math.max(6, height - 62));
    dom.tooltip.style.left = `${Math.round(left)}px`;
    dom.tooltip.style.top = `${Math.round(top)}px`;
  };

  return {
    mount(el: HTMLCanvasElement) {
      canvas = el;
    },

    render(args: RendererLayerArgs) {
      const el = canvas;
      if (!el) return;
      const g = el.getContext("2d");
      if (!g) return;

      if (!chrome) chrome = createChrome(el, args);

      const dpr = args.coords.dpr || 1;
      const width = Math.max(1, Math.round(args.coords.width));
      const height = Math.max(1, Math.round(args.coords.height));
      const bitmapW = Math.max(1, Math.round(width * dpr));
      const bitmapH = Math.max(1, Math.round(height * dpr));

      const data = args.data as HeatLayerData | undefined;
      const run = visibleRun(args);
      if (!data || args.bars.length < 2 || run.to < run.from || args.bounds.height <= 0) {
        frame = null;
        painted = null;
        if (el.width !== bitmapW || el.height !== bitmapH) {
          el.width = bitmapW;
          el.height = bitmapH;
        }
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.clearRect(0, 0, el.width, el.height);
        if (chrome) {
          chrome.legend.style.display = "none";
          chrome.tooltip.style.display = "none";
        }
        return;
      }

      const rows = data.mode === "bar" ? 1 : rowCount(data.cellSize, args.bounds.height);
      const scaleMode: HeatScale = data.logScale ? "log" : "linear";
      const low = args.scale.min;
      const high = args.scale.max;
      const rowEdges = data.mode === "bar" ? [0, 1] : heatRowEdges(low, high, rows, scaleMode);
      const opacity = contrastSafeOpacity(
        themeColors(args),
        data.ramp,
        clampHeatOpacity(data.opacity),
      );
      // The intensity control scales the cell colours toward the plot surface
      // by lowering the ceiling the composite is built against.
      const paint = heatPaintSteps(
        themeColors(args),
        data.ramp,
        opacity * (clampHeatIntensity(data.intensity) / 100),
        HEAT_RAMP_STEPS,
      );

      const next = heatPaintFrame(
        {
          symbol: args.theme.name ?? "",
          timeframe: "",
          mode: data.mode,
          scale: scaleMode,
          ramp: data.ramp,
          intensity: data.intensity,
          opacity: data.opacity,
          percentile: data.percentile,
          stretch: data.stretch,
          cellSize: data.cellSize,
          rows,
          fromBar: run.from,
          toBar: run.to,
          barCount: args.bars.length,
          width,
          height,
          pitch: args.coords.pxPerBar(),
          priceRange: high - low,
        },
        args.coords.logicalToX(run.to),
        args.coords.priceToY(high, args.scale, args.bounds),
      );

      const plan = planHeatPaint(frame, next);
      const canBlit = plan.kind === "reuse" && data.mode === "grid";
      const needsPaint = !canBlit || plan.dx !== 0;

      if (needsPaint) {
        if (el.width !== bitmapW || el.height !== bitmapH) {
          el.width = bitmapW;
          el.height = bitmapH;
        }
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.clearRect(0, 0, el.width, el.height);

        if (!canBlit) {
          const ctx = ensureSurface(width, height, dpr);
          if (!ctx) return;
          ctx.clearRect(0, 0, surface!.width, surface!.height);
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          painted = paintVisible(
            { g: ctx, args, data, rows, rowEdges, scale: scaleMode, paint, opacity },
            run,
          );
          paintedRun = run;
          paintedRange = heatRangeOf(painted.grid, data.percentile);
        } else {
          const ctx = surface?.getContext("2d") ?? null;
          if (!ctx || !surface) {
            frame = null;
            return;
          }
          const dx = plan.dx;
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.globalCompositeOperation = "copy";
          ctx.drawImage(surface, Math.round(dx * dpr), 0);
          ctx.globalCompositeOperation = "source-over";
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          const strip = Math.min(width, Math.abs(dx));
          const exposedA =
            dx > 0
              ? Math.floor(args.coords.xToLogical(0))
              : Math.ceil(args.coords.xToLogical(args.coords.width));
          const exposedB =
            dx > 0
              ? Math.floor(args.coords.xToLogical(strip))
              : Math.ceil(args.coords.xToLogical(args.coords.width - strip));
          const firstBar = Math.max(run.from, Math.min(exposedA, exposedB) - 1);
          const lastBar = Math.min(run.to, Math.max(exposedA, exposedB) + 1);
          if (lastBar >= firstBar) {
            // Only the exposed strip is drawn; the rest is the translated bitmap.
            ctx.save();
            ctx.beginPath();
            if (dx > 0) ctx.rect(0, 0, strip + 1, height);
            else ctx.rect(width - strip - 1, 0, strip + 1, height);
            ctx.clip();
            // The strip's grid is discarded: the hover readout must describe the
            // whole painted run, not the sliver that was just redrawn.
            paintGridColumns(
              { g: ctx, args, data, rows, rowEdges, scale: scaleMode, paint, opacity },
              firstBar,
              lastBar,
            );
            ctx.restore();
          }
        }
        g.setTransform(1, 0, 0, 1, 0, 0);
        if (surface) g.drawImage(surface, 0, 0);
      }

      frame = next;
      if (chrome) {
        updateLegend(
          chrome,
          args,
          data,
          opacity * (clampHeatIntensity(data.intensity) / 100),
        );
        updateTooltip(chrome, args);
      }
    },

    destroy() {
      chrome?.destroy();
      chrome = null;
      canvas = null;
      surface = null;
      frame = null;
      painted = null;
      legendKey = "";
    },
  };
}

let registered = false;

/** Register the layer once (idempotent) — called from lib/volume-heat/index.ts. */
export function registerVolumeHeatLayer(): void {
  if (registered) return;
  registered = true;
  registerRendererLayer({
    id: "volume-heat",
    placement: "below-data",
    // The tooltip follows the pointer; only cheap DOM work happens on those frames.
    repaintOnCursor: true,
    // Empty chart or no settings yet: the renderer takes the canvas out of the
    // compositor instead of compositing an empty full-surface layer each frame.
    hasContent: ({ data, bars }) => {
      const payload = data as HeatLayerData | undefined;
      return !!payload && bars.length > 1;
    },
    create: () => createVolumeHeatLayer(),
  });
}
