/**
 * Volume Heat bitmap cache decision.
 *
 * Recomputing a 100k-cell grid on every pan frame would defeat the point of an
 * approximation overlay, so the layer paints once into an offscreen bitmap and
 * then *translates* that bitmap while the pan is a pure pixel shift. The cache
 * is keyed by everything that changes the pixels (symbol, timeframe, mode, ramp
 * and every setting, the visible bar run, the price window, zoom pitch and plot
 * size); the pan offset is tracked separately so a scroll stays a blit.
 *
 * A zoom (pitch change), a timeframe/symbol switch, a settings edit, a new bar
 * or a resize all change the content key, which is the recompute signal.
 */

export type HeatContentInput = {
  symbol: string;
  timeframe: string;
  mode: string;
  scale: string;
  ramp: string;
  intensity: number;
  opacity: number;
  percentile: number;
  stretch: number;
  cellSize: number;
  rows: number;
  /** First and last global bar index in the visible run. */
  fromBar: number;
  toBar: number;
  /** Bars loaded (a new bar invalidates the bitmap). */
  barCount: number;
  width: number;
  height: number;
  /** Center-to-center bar pitch in CSS px, quantized. */
  pitch: number;
  /** The visible price window, quantized — a rescaled pane changes every row. */
  priceRange: number;
};

/** Quantize a pixel value so sub-pixel jitter does not force a repaint. */
export function quantizePx(value: number, step: number): number {
  if (!Number.isFinite(value)) return 0;
  const s = step > 0 ? step : 1;
  return Math.round(value / s) * s;
}

export function heatContentKey(input: HeatContentInput): string {
  return [
    input.symbol,
    input.timeframe,
    input.mode,
    input.scale,
    input.ramp,
    input.intensity,
    input.opacity,
    input.percentile,
    input.stretch,
    input.cellSize,
    input.rows,
    input.fromBar,
    input.toBar,
    input.barCount,
    Math.round(input.width),
    Math.round(input.height),
    quantizePx(input.pitch, 0.5),
    Math.round(input.priceRange),
  ].join("|");
}

export type HeatPaintFrame = {
  /** Content identity — see heatContentKey. */
  content: string;
  /** Pixel position of the paint's anchor (x of the last visible bar). */
  originX: number;
  /** Pixel position of the paint's vertical anchor (y of the top price edge). */
  originY: number;
};

export function heatPaintFrame(
  input: HeatContentInput,
  originX: number,
  originY: number,
): HeatPaintFrame {
  return {
    content: heatContentKey(input),
    originX: quantizePx(originX, 0.1),
    originY: quantizePx(originY, 0.1),
  };
}

export type HeatPaintPlan =
  | { kind: "reuse"; dx: number; dy: number }
  | { kind: "recompute" };

/**
 * Decide between translating the cached bitmap and repainting it.
 *
 * A horizontal pan is a blit: same content, whole-pixel x shift, and no vertical
 * shift (the price window is part of the content key, so a rescale recomputes).
 * Only the columns the shift exposes are painted; everything else is reused.
 * Anything else — zoom, resize, new bar, settings edit, fractional shift —
 * recomputes the visible run, which is bounded to the columns on screen.
 */
export function planHeatPaint(
  previous: HeatPaintFrame | null,
  next: HeatPaintFrame,
): HeatPaintPlan {
  if (!previous || previous.content !== next.content) return { kind: "recompute" };
  const rawDx = next.originX - previous.originX;
  const rawDy = next.originY - previous.originY;
  const dx = Math.round(rawDx);
  if (Math.abs(rawDx - dx) > 0.15) return { kind: "recompute" };
  if (Math.abs(rawDy) > 0.15) return { kind: "recompute" };
  return { kind: "reuse", dx, dy: 0 };
}
