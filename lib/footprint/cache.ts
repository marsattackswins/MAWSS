/**
 * The footprint bitmap cache decision.
 *
 * Repainting every cell of every visible bar on each animation frame would
 * throw away the whole point of a coarse grid, so the layer paints once into an
 * offscreen bitmap and only translates that bitmap when the pan is a pixel
 * shift. The key holds everything that changes the pixels; the paint origin
 * (the x of the first painted bar) is tracked separately, so a pan that does
 * not change the visible run stays a blit.
 *
 * A new trade batch (rev), a zoom, a resize, a mode/LOD/theme change, a grid
 * change or a bar-count change all change the content key: the run is then
 * recomputed, but only for the bars on screen.
 */
import { quantizePx } from "@/lib/volume-heat/cache";

export type FootprintContentInput = {
  rev: number;
  symbol: string;
  tick: string;
  rowTicks: number;
  multiple: number;
  barSeconds: number;
  mode: string;
  lod: string;
  view: string;
  maxTextDraws: number;
  minPrint: number;
  /** First and last visible bar index. */
  fromBar: number;
  toBar: number;
  width: number;
  height: number;
  /** Centre-to-centre bar pitch in CSS px, quantized. */
  pitch: number;
  /** The visible price window, quantized — a rescale moves every row. */
  priceRange: number;
  theme: string;
};

export function footprintContentKey(input: FootprintContentInput): string {
  return [
    input.rev,
    input.symbol,
    input.tick,
    input.rowTicks,
    input.multiple,
    input.barSeconds,
    input.mode,
    input.lod,
    input.view,
    input.maxTextDraws,
    input.minPrint,
    input.fromBar,
    input.toBar,
    Math.round(input.width),
    Math.round(input.height),
    quantizePx(input.pitch, 0.5),
    Math.round(input.priceRange),
    input.theme,
  ].join("|");
}

export type FootprintPaintFrame = {
  content: string;
  /**
   * Bitmap generation: the layer bumps it whenever the offscreen bitmap loses
   * its pixels (first allocation, a resize, a remount). A bitmap that was
   * cleared cannot be blitted, so a newer generation always forces a repaint.
   */
  generation: number;
  /** x of the first painted bar (sub-pixel stable to 0.1 px). */
  originX: number;
  /** y of the top painted row. */
  originY: number;
};

export type FootprintPaintPlan =
  | { kind: "reuse"; dx: number; dy: number }
  | { kind: "recompute" };

export function planFootprintPaint(
  previous: FootprintPaintFrame | null,
  next: FootprintPaintFrame,
): FootprintPaintPlan {
  if (!previous || previous.content !== next.content) return { kind: "recompute" };
  if (previous.generation !== next.generation) return { kind: "recompute" };
  const rawDx = next.originX - previous.originX;
  const rawDy = next.originY - previous.originY;
  const dx = Math.round(rawDx);
  const dy = Math.round(rawDy);
  if (Math.abs(rawDx - dx) > 0.15 || Math.abs(rawDy - dy) > 0.15) return { kind: "recompute" };
  return { kind: "reuse", dx, dy };
}
