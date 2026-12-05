/**
 * Volume Heat renderer layer — the pixels.
 *
 * Registered through Vela's PUBLIC layer seam (`registerRendererLayer`) with
 * `placement: 'below-data'`, so the heat sits behind the candles on its own
 * transparent canvas: candles, the last-price line, the crosshair and the
 * drawings all paint over it, and the layer canvas belongs to the renderer's
 * pointer-events:none pile, so it never intercepts a drag or a click.
 *
 * Cost model (this is why the file is shaped like this):
 *  - the grid is built for the VISIBLE columns only, never for all loaded bars;
 *  - the painted result lives in an offscreen bitmap keyed by symbol, timeframe,
 *    mode, ramp, every setting, the visible bar run, the zoom pitch, the plot
 *    size and the price window (see ./cache.ts);
 *  - a horizontal pan blits that bitmap and repaints only the exposed strip;
 *  - a live tick changes one bar, which changes the content key, so the visible
 *    run repaints once per frame — the renderer's own frame, never a timer.
 */
import { registerRendererLayer } from "@/lib/charting";
import type { RendererLayerArgs, RendererLayerInstance } from "@/lib/charting";
import {
  buildHeatGrid,
  clampHeatIntensity,
  clampHeatOpacity,
  heatCellAlpha,
  heatRowEdges,
  normalizeHeat,
  type HeatBar,
  type HeatScale,
} from "./model";
import { heatPaintFrame, planHeatPaint, type HeatPaintFrame } from "./cache";
import { heatRampColor, heatRampStops, contrastSafeOpacity, type ThemeColors } from "./ramp";
import type { HeatLayerData } from "./layer-data";

/** CSS pixels per row when `cellSize` is auto: a readable band, not a smear. */
const AUTO_ROW_PX = 6;
const MIN_ROWS = 8;
const MAX_ROWS = 256;
const MIN_ALPHA = 0.004;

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
  stops: string[];
  /** Opacity actually usable in this palette (candle-contrast safe). */
  opacity: number;
};

function rowBand(
  paint: PaintArgs,
  row: number,
): { top: number; bottom: number } | null {
  const { coords, scale, bounds } = paint.args;
  const yA = coords.priceToY(paint.rowEdges[row], scale, bounds);
  const yB = coords.priceToY(paint.rowEdges[row + 1], scale, bounds);
  const top = Math.max(bounds.top, Math.min(yA, yB));
  const bottom = Math.min(bounds.top + bounds.height, Math.max(yA, yB));
  return bottom > top ? { top, bottom } : null;
}

/** Grid mode: one column per bar, its volume spread over its own range. */
function paintGridColumns(paint: PaintArgs, firstBar: number, lastBar: number): void {
  const { g, args, data, rows, rowEdges, scale, stops } = paint;
  const { coords, bars } = args;
  const pitch = Math.max(1, coords.pxPerBar());
  const intensity = clampHeatIntensity(data.intensity);
  const opacity = paint.opacity;
  const low = rowEdges[0];
  const high = rowEdges[rows];

  for (let col = firstBar; col <= lastBar; col += 1) {
    const bar = bars[col];
    if (!bar) continue;
    const center = coords.logicalToX(col);
    const x0 = Math.max(0, center - pitch / 2);
    const x1 = Math.min(coords.width, center + pitch / 2);
    if (x1 <= x0) continue;

    const grid = buildHeatGrid(toHeatBars([bar]), { mode: "grid", rows, low, high, scale });
    const normalized = normalizeHeat(grid.values, data.percentile, data.logScale);
    for (let row = 0; row < rows; row += 1) {
      const value = normalized[row] ?? 0;
      const alpha = heatCellAlpha(value, intensity, opacity);
      if (alpha <= MIN_ALPHA) continue;
      const band = rowBand(paint, row);
      if (!band) continue;
      g.globalAlpha = alpha;
      g.fillStyle = heatRampColor(stops, value);
      g.fillRect(x0, band.top, x1 - x0 + 0.5, band.bottom - band.top + 0.5);
    }
  }
  g.globalAlpha = 1;
}

/** Price mode: volume-at-price bands across the full plot width. */
function paintPriceBands(paint: PaintArgs, firstBar: number, lastBar: number): void {
  const { g, args, data, rows, rowEdges, scale, stops } = paint;
  const bars = args.bars.slice(firstBar, lastBar + 1);
  const grid = buildHeatGrid(toHeatBars(bars), {
    mode: "price",
    rows,
    low: rowEdges[0],
    high: rowEdges[rows],
    scale,
  });
  const normalized = normalizeHeat(grid.values, data.percentile, data.logScale);
  const intensity = clampHeatIntensity(data.intensity);
  const opacity = paint.opacity;
  for (let row = 0; row < rows; row += 1) {
    const value = normalized[row] ?? 0;
    const alpha = heatCellAlpha(value, intensity, opacity);
    if (alpha <= MIN_ALPHA) continue;
    const band = rowBand(paint, row);
    if (!band) continue;
    g.globalAlpha = alpha;
    g.fillStyle = heatRampColor(stops, value);
    g.fillRect(0, band.top, args.coords.width, band.bottom - band.top + 0.5);
  }
  g.globalAlpha = 1;
}

/** Bar mode: tint each visible bar's own range by its volume percentile. */
function paintBarTints(paint: PaintArgs, firstBar: number, lastBar: number): void {
  const { g, args, data, stops } = paint;
  const { coords, bounds } = args;
  const visible = args.bars.slice(firstBar, lastBar + 1);
  const heatBars = toHeatBars(visible);
  const grid = buildHeatGrid(heatBars, { mode: "bar", rows: 1, low: 0, high: 1, scale: "linear" });
  const normalized = normalizeHeat(grid.columnTotals, data.percentile, data.logScale);
  const pitch = Math.max(1, coords.pxPerBar());
  const intensity = clampHeatIntensity(data.intensity);
  const opacity = paint.opacity;

  heatBars.forEach((bar, index) => {
    const value = normalized[index] ?? 0;
    const alpha = heatCellAlpha(value, intensity, opacity);
    if (alpha <= MIN_ALPHA) return;
    const center = coords.logicalToX(firstBar + index);
    const x0 = Math.max(0, center - pitch / 2);
    const x1 = Math.min(coords.width, center + pitch / 2);
    const yTop = coords.priceToY(bar.high, args.scale, bounds);
    const yBottom = coords.priceToY(bar.low, args.scale, bounds);
    const top = Math.max(bounds.top, Math.min(yTop, yBottom));
    const bottom = Math.min(bounds.top + bounds.height, Math.max(yTop, yBottom));
    if (x1 <= x0 || bottom <= top) return;
    g.globalAlpha = alpha;
    g.fillStyle = heatRampColor(stops, value);
    g.fillRect(x0, top, x1 - x0 + 0.5, bottom - top + 0.5);
  });
  g.globalAlpha = 1;
}

function paintVisible(paint: PaintArgs, run: { from: number; to: number }): void {
  if (paint.data.mode === "price") paintPriceBands(paint, run.from, run.to);
  else if (paint.data.mode === "bar") paintBarTints(paint, run.from, run.to);
  else paintGridColumns(paint, run.from, run.to);
}

function createVolumeHeatLayer(): RendererLayerInstance {
  let canvas: HTMLCanvasElement | null = null;
  let surface: HTMLCanvasElement | null = null;
  let frame: HeatPaintFrame | null = null;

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

  return {
    mount(el: HTMLCanvasElement) {
      canvas = el;
    },

    render(args: RendererLayerArgs) {
      const el = canvas;
      if (!el) return;
      const g = el.getContext("2d");
      if (!g) return;

      const dpr = args.coords.dpr || 1;
      const width = Math.max(1, Math.round(args.coords.width));
      const height = Math.max(1, Math.round(args.coords.height));
      const bitmapW = Math.max(1, Math.round(width * dpr));
      const bitmapH = Math.max(1, Math.round(height * dpr));
      if (el.width !== bitmapW || el.height !== bitmapH) {
        el.width = bitmapW;
        el.height = bitmapH;
      }
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, el.width, el.height);

      const data = args.data as HeatLayerData | undefined;
      const run = visibleRun(args);
      if (!data || args.bars.length < 2 || run.to < run.from || args.bounds.height <= 0) {
        frame = null;
        return;
      }

      const rows = data.mode === "bar" ? 1 : rowCount(data.cellSize, args.bounds.height);
      const scaleMode: HeatScale = data.logScale ? "log" : "linear";
      const low = args.scale.min;
      const high = args.scale.max;
      const rowEdges = data.mode === "bar" ? [0, 1] : heatRowEdges(low, high, rows, scaleMode);
      const stops = heatRampStops(themeColors(args), data.ramp);
      const opacity = contrastSafeOpacity(
        themeColors(args),
        data.ramp,
        clampHeatOpacity(data.opacity),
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
      // Grid mode rides a horizontal pan as a blit; price/bar modes span the full
      // width, so they repaint. Either way the paint is bounded to on-screen work.
      const canBlit = plan.kind === "reuse" && data.mode === "grid";

      if (!canBlit) {
        const ctx = ensureSurface(width, height, dpr);
        if (!ctx) return;
        ctx.clearRect(0, 0, surface!.width, surface!.height);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        paintVisible(
          { g: ctx, args, data, rows, rowEdges, scale: scaleMode, stops, opacity },
          run,
        );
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
        if (dx !== 0) {
          const strip = Math.min(width, Math.abs(dx));
          const exposedA = dx > 0
            ? Math.floor(args.coords.xToLogical(0))
            : Math.ceil(args.coords.xToLogical(args.coords.width));
          const exposedB = dx > 0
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
            paintGridColumns(
              { g: ctx, args, data, rows, rowEdges, scale: scaleMode, stops, opacity },
              firstBar,
              lastBar,
            );
            ctx.restore();
          }
        }
      }

      frame = next;
      if (surface) {
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.drawImage(surface, 0, 0);
      }
    },

    destroy() {
      canvas = null;
      surface = null;
      frame = null;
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
    // Empty chart or no settings yet: the renderer takes the canvas out of the
    // compositor instead of compositing an empty full-surface layer each frame.
    hasContent: ({ data, bars }) => {
      const payload = data as HeatLayerData | undefined;
      return !!payload && bars.length > 1;
    },
    create: () => createVolumeHeatLayer(),
  });
}
