/**
 * The footprint renderer layer — the pixels.
 *
 * Registered through Vela's public layer seam (`registerRendererLayer`) with
 * `placement: 'above-data'`, so the cells sit over the thin candle outline and
 * under the chrome, the crosshair, the drawings and the last-price line. The
 * layer asks the renderer to slim the base candle bodies under it
 * (`modulateBase`), which is what leaves a readable outline and wick beneath
 * every bar without a second candle painter.
 *
 * Cost model (mirrors the Volume Heat layer, the same seam):
 *  - the layout is a pure function of the visible bars (./layout);
 *  - the painted result lives in an offscreen bitmap keyed by every input that
 *    changes a pixel (./cache);
 *  - a pan that does not change the visible run blits that bitmap;
 *  - the forming bar repaints at most once per animation frame, because the
 *    engine coalesces trades into one push per frame;
 *  - with another chart type active the layer paints nothing at all.
 *
 * The hover tooltip and the fallback notice are DOM siblings of the layer
 * canvas (a canvas cannot host a readable tip over the crosshair). They are
 * `pointer-events: none` and carry `data-testid="footprint-tooltip"` /
 * `"footprint-notice"` for the e2e run.
 */
import { registerRendererLayer } from "@/lib/charting";
import type { RendererLayerArgs, RendererLayerInstance } from "@/lib/charting";
import { footprintContentKey, planFootprintPaint, type FootprintPaintFrame } from "./cache";
import {
  foldBaseRows,
  rowPrice,
  rowPriceText,
  type FootprintBarData,
  type FootprintBarRow,
} from "./fold";
import { makeGrid, multipleForRange, rowIndexForUnits } from "./grid";
import { formatDelta, formatVolume, layoutFootprint, type FootprintLayout } from "./layout";
import { footprintScaleFallsBack } from "./scale-mode";
import { footprintSettings, type FootprintLayerData, type FootprintSettings } from "./settings";
import { priceToUnits } from "./tick";
import { clusterWidth, layoutLadder, type FootprintView, type LadderBand } from "./view";

/** Minimum display-row height in auto mode — readable blocks, not a smear. */
const MIN_ROW_PX = 14;
const TEXT_FONT = "9px ui-monospace, SFMono-Regular, Menlo, monospace";
const TAG_FONT = "8px ui-sans-serif, system-ui, sans-serif";

type Chrome = {
  host: HTMLElement;
  notice: HTMLDivElement;
  tooltip: HTMLDivElement;
};

function createChrome(canvas: HTMLCanvasElement): Chrome | null {
  const host = canvas.parentElement;
  if (!host) return null;
  if (getComputedStyle(host).position === "static") host.style.position = "relative";

  const notice = document.createElement("div");
  notice.dataset.testid = "footprint-notice";
  notice.setAttribute("role", "status");
  notice.textContent = "Footprint needs a linear price scale — showing candles.";
  Object.assign(notice.style, {
    // Bottom-left of the plot: the top-left corner carries the status line and
    // the OHLC readout, and a notice there covers them.
    position: "absolute",
    left: "8px",
    bottom: "10px",
    maxWidth: "320px",
    padding: "2px 7px",
    borderRadius: "4px",
    border: "1px solid var(--app-border)",
    background: "var(--app-panel)",
    color: "var(--app-text)",
    font: "11px ui-sans-serif, system-ui, sans-serif",
    pointerEvents: "none",
    display: "none",
    zIndex: "3",
  } satisfies Partial<CSSStyleDeclaration>);

  const tooltip = document.createElement("div");
  tooltip.dataset.testid = "footprint-tooltip";
  tooltip.setAttribute("role", "tooltip");
  Object.assign(tooltip.style, {
    position: "absolute",
    padding: "4px 7px",
    borderRadius: "5px",
    border: "1px solid var(--app-border)",
    background: "var(--app-bg)",
    color: "var(--app-text)",
    font: "11px ui-monospace, SFMono-Regular, Menlo, monospace",
    lineHeight: "1.35",
    whiteSpace: "pre",
    pointerEvents: "none",
    display: "none",
    zIndex: "4",
  } satisfies Partial<CSSStyleDeclaration>);

  host.appendChild(notice);
  host.appendChild(tooltip);
  return { host, notice, tooltip };
}

function visibleRun(args: RendererLayerArgs): { from: number; to: number } {
  const last = args.bars.length - 1;
  if (last < 0) return { from: 0, to: -1 };
  const from = Math.max(0, Math.floor(args.coords.xToLogical(0)) - 1);
  const to = Math.min(last, Math.ceil(args.coords.xToLogical(args.coords.width)) + 1);
  return { from: Math.min(from, to), to };
}

/**
 * One bar's payload as the layer needs it: payload rows are BASE-grid rows, so
 * they are folded onto the display grid the layer chose for this frame. Layout
 * and the tooltip therefore speak the same row numbers.
 */
function barDataFor(
  payload: FootprintLayerData,
  timeSeconds: number,
  grid: ReturnType<typeof makeGrid>,
): FootprintBarData | null {
  const bar = payload.bars.find((entry) => entry.time === timeSeconds);
  if (!bar) return null;
  const rows: FootprintBarRow[] = foldBaseRows(bar.rows, grid.multiple).map((row) => ({
    ...row,
    price: rowPrice(row.row, grid),
  }));
  return {
    time: bar.time,
    rows,
    buy: bar.buy,
    sell: bar.sell,
    volume: bar.volume,
    delta: bar.buy - bar.sell,
    busiestRow: null,
    coverage: bar.coverage,
    partial: bar.partial,
  };
}

type PaintGeometry = {
  topRow: number;
  topPx: number;
  rowPx: number;
  multiple: number;
  grid: ReturnType<typeof makeGrid>;
};

function geometryFor(
  args: RendererLayerArgs,
  payload: FootprintLayerData,
  settings: FootprintSettings,
): PaintGeometry {
  const base = makeGrid(payload.tick, payload.rowTicks, 1);
  const digits = base.digits;
  const minUnits = priceToUnits(args.scale.min, digits) ?? 0;
  const maxUnits = priceToUnits(args.scale.max, digits) ?? minUnits;
  const rangeUnits = Math.max(base.rowTicks, maxUnits - minUnits);
  const multiple =
    settings.rowSize === "auto"
      ? multipleForRange(rangeUnits, args.bounds.height, base, settings.minRowPx || MIN_ROW_PX)
      : Math.max(1, Math.floor(settings.rowSize));
  const grid = makeGrid(payload.tick, payload.rowTicks, multiple);
  const stepUnits = grid.rowTicks * grid.multiple;
  const topRow = rowIndexForUnits(maxUnits, grid);
  const topPx = args.coords.priceToY(
    (topRow * stepUnits) / 10 ** digits,
    args.scale,
    args.bounds,
  );
  const rowPx = (args.bounds.height / rangeUnits) * stepUnits;
  return { topRow, topPx, rowPx, multiple, grid };
}

function paintLayout(
  g: CanvasRenderingContext2D,
  layout: FootprintLayout,
  args: RendererLayerArgs,
  mode: string,
  view: FootprintView,
): void {
  const { bounds, theme } = args;
  for (const bar of layout.bars) {
    if (bar.asCandle) continue;
    // Cluster: a row's box is only as wide as its share of this bar's busiest
    // row, so a bar reads as a profile instead of a filled wall.
    const busiest = bar.cells.reduce((max, cell) => Math.max(max, cell.total), 0);
    const columnTop = bar.cells.length
      ? Math.min(...bar.cells.map((cell) => cell.y))
      : bounds.top;
    const columnBottom = bar.cells.length
      ? Math.max(...bar.cells.map((cell) => cell.y + cell.h))
      : columnTop;
    for (const cell of bar.cells) {
      if (cell.y + cell.h < bounds.top || cell.y > bounds.top + bounds.height) continue;
      const clippedTop = Math.max(bounds.top, cell.y);
      const clippedBottom = Math.min(bounds.top + bounds.height, cell.y + cell.h);
      const height = Math.max(0.6, clippedBottom - clippedTop);
      const w =
        view === "cluster" ? clusterWidth(cell.total, busiest, cell.w) : cell.w;
      if (view === "columns" && cell.text && !cell.lowContrast) {
        // Text mode: the whole cell carries one ink, the numbers sit on it.
        g.globalAlpha = 1;
        g.fillStyle = cell.fill;
        g.fillRect(cell.x, clippedTop, cell.w, height);
        g.fillStyle = cell.textColor;
        g.font = TEXT_FONT;
        g.textAlign = "center";
        g.textBaseline = "middle";
        g.fillText(cell.text, cell.x + cell.w / 2, clippedTop + height / 2);
        continue;
      }
      g.globalAlpha = 1;
      if (mode === "split") {
        // SELL left, BUY right — each side's width is its share of the row.
        const total = cell.buy + cell.sell;
        const sellShare = total > 0 ? cell.sell / total : 0;
        g.fillStyle = cell.fillLeft;
        g.fillRect(cell.x, clippedTop, w * sellShare, height);
        g.fillStyle = cell.fillRight;
        g.fillRect(cell.x + w * sellShare, clippedTop, w * (1 - sellShare), height);
      } else {
        g.fillStyle = cell.fill;
        g.fillRect(cell.x, clippedTop, w, height);
      }
    }

    if (bar.partial && view !== "cluster") {
      // Coverage below 99 %: a dashed outline and a small tag, never a solid bar.
      g.save();
      g.globalAlpha = 0.9;
      g.strokeStyle = theme.textColor;
      g.setLineDash([3, 2]);
      g.lineWidth = 1;
      g.strokeRect(
        bar.x + 0.5,
        Math.max(bounds.top, columnTop) + 0.5,
        Math.max(1, bar.width - 1),
        Math.max(1, columnBottom - Math.max(bounds.top, columnTop) - 1),
      );
      g.setLineDash([]);
      g.globalAlpha = 1;
      g.fillStyle = theme.textColor;
      g.font = TAG_FONT;
      g.textAlign = "left";
      g.textBaseline = "top";
      g.fillText("partial", bar.x + 1, Math.max(bounds.top, columnTop) - 9);
      g.restore();
    }
  }
}

/** The ladder view: one band per price level across the visible bars. */
function paintLadder(
  g: CanvasRenderingContext2D,
  bands: ReadonlyArray<LadderBand>,
  args: RendererLayerArgs,
): void {
  const { bounds, theme } = args;
  g.font = TEXT_FONT;
  g.textAlign = "left";
  g.textBaseline = "middle";
  for (const band of bands) {
    if (band.y + band.h < bounds.top || band.y > bounds.top + bounds.height) continue;
    const clippedTop = Math.max(bounds.top, band.y);
    const height = Math.max(0.6, Math.min(bounds.top + bounds.height, band.y + band.h) - clippedTop);
    // The price sits in its own gutter on the left, over the plot background:
    // drawn over the band it would vanish whenever the band is pale.
    g.fillStyle = theme.textColor;
    g.fillText(band.label, 4, clippedTop + height / 2);
    const barLeft = 78;
    g.fillStyle = band.ink.fill;
    g.fillRect(barLeft, clippedTop, band.width, height);
    if (band.sellWidth > 0) {
      // SELL portion on the left of the level's bar, BUY on the right.
      g.fillStyle = theme.downColor;
      g.globalAlpha = 0.55;
      g.fillRect(barLeft, clippedTop, band.sellWidth, height);
      g.globalAlpha = 1;
    }
  }
}

function tooltipLines(
  args: RendererLayerArgs,
  payload: FootprintLayerData,
  layout: FootprintLayout,
  settings: FootprintSettings,
  geometry: PaintGeometry,
): { lines: string[]; x: number; y: number } | null {
  const cursor = args.cursor;
  if (!cursor) return null;
  const index = Math.round(args.coords.xToLogical(cursor.x));
  if (index < 0 || index >= args.bars.length) return null;
  const bar = args.bars[index];
  if (!bar) return null;
  const data = barDataFor(payload, Math.floor(bar.time / 1000), geometry.grid);
  if (!data) return null;
  const price = args.coords.yToPrice(cursor.y, args.scale, args.bounds);
  const units = priceToUnits(price, payload.digits);
  if (units == null) return null;
  const row = rowIndexForUnits(units, geometry.grid);
  const hit = data.rows.find((entry) => entry.row === row);
  if (!hit) return null;
  const share = data.volume > 0 ? (hit.total / data.volume) * 100 : 0;
  const coverage =
    data.coverage == null ? "n/a" : `${(data.coverage * 100).toFixed(1)} %`;
  const lines = [
    `${rowPriceText(row, geometry.grid)}`,
    `buy ${formatVolume(hit.buy)}   sell ${formatVolume(hit.sell)}`,
    `delta ${formatDelta(hit.delta)}   ${share.toFixed(1)} % of bar`,
    `coverage ${coverage}${data.partial ? " (partial)" : ""}`,
  ];
  void settings;
  return { lines, x: cursor.x, y: cursor.y };
}

function createFootprintLayer(): RendererLayerInstance {
  let canvas: HTMLCanvasElement | null = null;
  let surface: HTMLCanvasElement | null = null;
  let chrome: Chrome | null = null;
  let frame: FootprintPaintFrame | null = null;
  /** Bumped whenever the offscreen bitmap loses its pixels (see cache.ts). */
  let generation = 0;

  /**
   * The offscreen bitmap. It is cleared ONLY when it is (re)allocated: on a
   * resize the browser gives a blank canvas, and a blit of that blank canvas is
   * exactly what used to blank the grid on any cached-reuse frame (a pixel pan,
   * a cursor repaint, the dialog opening).
   */
  const ensureSurface = (width: number, height: number, dpr: number): CanvasRenderingContext2D | null => {
    const bw = Math.max(1, Math.round(width * dpr));
    const bh = Math.max(1, Math.round(height * dpr));
    let fresh = false;
    if (!surface) {
      surface = document.createElement("canvas");
      fresh = true;
    }
    if (surface.width !== bw || surface.height !== bh) {
      surface.width = bw;
      surface.height = bh;
      fresh = true;
    }
    const ctx = surface.getContext("2d");
    if (!ctx) return null;
    if (fresh) {
      generation += 1;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, surface.width, surface.height);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return ctx;
  };

  return {
    mount(el: HTMLCanvasElement) {
      canvas = el;
      // A different canvas may be blank: nothing painted before is usable.
      generation += 1;
      frame = null;
    },

    render(args: RendererLayerArgs) {
      const el = canvas;
      if (!el) return;
      const g = el.getContext("2d");
      if (!g) return;
      if (!chrome) chrome = createChrome(el);
      const dpr = args.coords.dpr || 1;
      const clear = (): void => {
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.clearRect(0, 0, el.width, el.height);
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
      };

      const data = args.data as FootprintLayerData | undefined;
      const active = args.priceStyle === "footprint" && data?.kind === "footprint";
      if (!active || !data) {
        clear();
        if (chrome) {
          chrome.notice.style.display = "none";
          chrome.tooltip.style.display = "none";
        }
        frame = null;
        return;
      }

      if (footprintScaleFallsBack() || args.scale.log) {
        clear();
        if (chrome) {
          chrome.notice.style.display = "block";
          chrome.tooltip.style.display = "none";
        }
        return;
      }
      if (chrome) chrome.notice.style.display = "none";

      const settings = footprintSettings(args.settings);
      const run = visibleRun(args);
      if (run.to < run.from) {
        clear();
        return;
      }
      const geometry = geometryFor(args, data, settings);
      const pitch = Math.max(1, args.coords.pxPerBar());
      const barWidth = Math.max(1, Math.min(pitch, args.coords.bodySpacing() * 0.94));
      const bars: FootprintBarData[] = [];
      for (let i = run.from; i <= run.to; i += 1) {
        const bar = args.bars[i];
        if (!bar) continue;
        const entry = barDataFor(data, Math.floor(bar.time / 1000), geometry.grid);
        if (entry) bars.push(entry);
      }

      const barGeometry = {
        leftPx: args.coords.logicalToX(run.from) - barWidth / 2,
        pitchPx: pitch,
        barWidthPx: barWidth,
        topPx: geometry.topPx,
        rowPx: geometry.rowPx,
        topRow: geometry.topRow,
      };
      const layerInk = {
        background: args.theme.background,
        up: args.theme.upColor,
        down: args.theme.downColor,
        muted: args.theme.textColor,
      };
      const layout = layoutFootprint({
        bars,
        mode: settings.mode,
        lod: settings.lod,
        geometry: barGeometry,
        ink: layerInk,
        maxTextDraws: settings.maxTextDraws,
      });
      const ladderBands =
        settings.view === "ladder"
          ? layoutLadder({
              bars,
              geometry: barGeometry,
              grid: geometry.grid,
              ink: layerInk,
              widthPx: Math.max(40, args.coords.width - 110),
            })
          : [];

      const originX = args.coords.logicalToX(run.from);
      const content = footprintContentKey({
        rev: data.rev,
        symbol: data.symbol,
        tick: data.tick,
        rowTicks: data.rowTicks,
        multiple: geometry.multiple,
        barSeconds: data.barSeconds,
        mode: settings.mode,
        lod: settings.lod,
        view: settings.view,
        maxTextDraws: settings.maxTextDraws,
        minPrint: settings.minPrint,
        fromBar: run.from,
        toBar: run.to,
        width: args.coords.width,
        height: args.coords.height,
        pitch,
        priceRange: args.scale.max - args.scale.min,
        theme: args.theme.name ?? "theme",
      });
      const target = ensureSurface(args.coords.width, args.coords.height, dpr);
      const next: FootprintPaintFrame = {
        content,
        generation,
        originX,
        originY: geometry.topPx,
      };
      const plan = planFootprintPaint(frame, next);
      if (target && plan.kind === "recompute") {
        target.clearRect(0, 0, args.coords.width, args.coords.height);
        if (settings.view === "ladder") paintLadder(target, ladderBands, args);
        else paintLayout(target, layout, args, settings.mode, settings.view);
        frame = next;
      }
      clear();
      if (surface) {
        g.save();
        g.setTransform(1, 0, 0, 1, 0, 0);
        const dx = plan.kind === "reuse" ? plan.dx : 0;
        const dy = plan.kind === "reuse" ? plan.dy : 0;
        g.drawImage(surface, dx * dpr, dy * dpr);
        g.restore();
      }

      if (chrome) {
        const tip = tooltipLines(args, data, layout, settings, geometry);
        if (!tip || !args.cursor) {
          chrome.tooltip.style.display = "none";
        } else {
          const left = Math.min(Math.max(6, tip.x + 14), Math.max(6, args.coords.width - 230));
          const top = Math.min(Math.max(6, tip.y + 14), Math.max(6, args.coords.height - 74));
          chrome.tooltip.textContent = tip.lines.join("\n");
          chrome.tooltip.style.left = `${Math.round(left)}px`;
          chrome.tooltip.style.top = `${Math.round(top)}px`;
          chrome.tooltip.style.display = "block";
        }
      }
    },

    modulateBase(args: RendererLayerArgs): { candleBodyScale?: number; candleBodyAlpha?: number } | null {
      // On a scale the grid cannot draw, the layer paints no cells: leave the
      // candles alone so the fallback reads as a plain candle chart.
      if (footprintScaleFallsBack() || args.scale.log) return null;
      // The candle stays under the grid as a thin outline and its own wick.
      return { candleBodyScale: 0.34, candleBodyAlpha: 0.5 };
    },

    destroy() {
      chrome?.notice.remove();
      chrome?.tooltip.remove();
      chrome = null;
      frame = null;
      surface = null;
    },
  };
}

/**
 * True when this frame owes the layer pixels.
 *
 * The scale fallback is INCLUDED on purpose: `render()` is what shows the
 * "needs a linear price scale" notice, so gating the layer off here made the
 * notice unreachable — the renderer blanked the layer instead of calling it.
 */
export function footprintLayerHasContent(args: {
  priceStyle?: string;
  data?: unknown;
}): boolean {
  const data = args.data as FootprintLayerData | undefined;
  return args.priceStyle === "footprint" && data?.kind === "footprint";
}

export function registerFootprintLayer(): void {
  registerRendererLayer({
    id: "footprint",
    placement: "above-data",
    repaintOnCursor: true,
    hasContent: (args) => footprintLayerHasContent(args),
    create: () => createFootprintLayer(),
  });
}
