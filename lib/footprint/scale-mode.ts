/**
 * The app's price-scale mode, mirrored for the footprint layer.
 *
 * A footprint grid is a LINEAR price ladder: on a log or percent axis the rows
 * are not evenly spaced, so the grid would lie about the price of every row it
 * draws. The layer therefore checks this flag and falls back to the plain
 * candle (plus a visible notice) instead of guessing.
 *
 * The flag is a one-line bridge rather than a store import so the layer stays a
 * pure renderer that a unit test can drive with no application state.
 */
export type FootprintScaleMode = "normal" | "logarithmic" | "percentage" | "indexed100";

let mode: FootprintScaleMode = "normal";

export function setFootprintScaleMode(next: FootprintScaleMode): void {
  mode = next;
}

export function footprintScaleMode(): FootprintScaleMode {
  return mode;
}

/** True when the grid cannot be drawn truthfully on this axis. */
export function footprintScaleFallsBack(next: FootprintScaleMode = mode): boolean {
  return next !== "normal";
}
