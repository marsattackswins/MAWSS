/**
 * Volume Heat colour ramp.
 *
 * One hue per palette, derived from the chart theme and stepped only in
 * lightness: a sequential ramp on a single hue is what makes intensity readable
 * for every colour-vision deficiency (deuteran, protan and tritan alike), where
 * a red→green "heat" scale is not. The seed comes from the theme itself
 * (`textColor`/`gridColor` for the neutral accent, `upColor`, `downColor`), so a
 * palette swap re-tints the heat instead of fighting it.
 */
import type { HeatRampId } from "./model";
import { contrastRatio } from "@/lib/theme-contrast";

export type Rgb = { r: number; g: number; b: number };

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
const RGBA = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i;

/** Parse `#rgb`, `#rrggbb`, `rgb()` or `rgba()` into 0–255 channels. */
export function parseColor(color: string): Rgb | null {
  const value = color.trim();
  const hex = value.match(HEX);
  if (hex) {
    const raw = hex[1];
    const full =
      raw.length === 3 ? `#${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}` : `#${raw}`;
    const r = parseInt(full.slice(1, 3), 16);
    const g = parseInt(full.slice(3, 5), 16);
    const b = parseInt(full.slice(5, 7), 16);
    return Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) ? { r, g, b } : null;
  }
  const rgb = value.match(RGBA);
  if (rgb) {
    const r = Number(rgb[1]);
    const g = Number(rgb[2]);
    const b = Number(rgb[3]);
    return [r, g, b].every((n) => Number.isFinite(n)) ? { r, g, b } : null;
  }
  return null;
}

export function toHex({ r, g, b }: Rgb): string {
  const clamp = (n: number) => Math.min(255, Math.max(0, Math.round(n)));
  return `#${[clamp(r), clamp(g), clamp(b)]
    .map((n) => n.toString(16).padStart(2, "0"))
    .join("")}`;
}

/** Mix two colours: `t = 0` is `from`, `t = 1` is `to`. */
export function mixColor(from: string, to: string, t: number): string {
  const a = parseColor(from);
  const b = parseColor(to);
  if (!a || !b) return from;
  const k = Math.min(1, Math.max(0, Number.isFinite(t) ? t : 0));
  return toHex({
    r: a.r + (b.r - a.r) * k,
    g: a.g + (b.g - a.g) * k,
    b: a.b + (b.b - a.b) * k,
  });
}

/** Composite `color` over `background` at `alpha` (0–1) — the colour a user sees. */
export function blendOver(color: string, background: string, alpha: number): string {
  const a = Math.min(1, Math.max(0, Number.isFinite(alpha) ? alpha : 0));
  return mixColor(background, color, a);
}

export type ThemeColors = {
  background: string;
  upColor: string;
  downColor: string;
  textColor: string;
  gridColor: string;
};

/** The single hue a ramp is built from, per theme and ramp choice. */
export function rampSeed(theme: ThemeColors, ramp: HeatRampId): string {
  if (ramp === "bull") return theme.upColor;
  if (ramp === "bear") return theme.downColor;
  // Neutral accent: the theme's own cool hairline pushed toward its text ink, so
  // the default heat never reads as a bullish or bearish signal.
  return mixColor(theme.gridColor, theme.textColor, 0.55);
}

/**
 * Sequential stops from the plot background up to the seed hue. Step 0 is the
 * background (nothing to see), the last stop is the full seed colour; the layer
 * paints each stop at its own alpha, so scaling the ramp never lifts the
 * opacity cap.
 */
export function heatRampStops(
  theme: ThemeColors,
  ramp: HeatRampId,
  steps = 6,
): string[] {
  const seed = rampSeed(theme, ramp);
  const n = Math.max(1, Math.trunc(steps));
  return Array.from({ length: n }, (_, i) => mixColor(theme.background, seed, (i + 1) / n));
}

/** Pick a stop for a normalised value (0–1). */
export function heatRampColor(stops: readonly string[], normalized: number): string {
  if (stops.length === 0) return "transparent";
  const t = Math.min(1, Math.max(0, Number.isFinite(normalized) ? normalized : 0));
  const index = Math.min(stops.length - 1, Math.floor(t * stops.length));
  return stops[index];
}

/** The colour the busiest cell takes at the given (capped) opacity. */
export function heatAtOpacity(
  theme: ThemeColors,
  ramp: HeatRampId,
  opacityPct: number,
): string {
  const stops = heatRampStops(theme, ramp);
  return blendOver(stops[stops.length - 1], theme.background, opacityPct / 100);
}

/** Minimum contrast a candle keeps against the busiest cell. */
export const HEAT_CANDLE_MIN_CONTRAST = 3;

/**
 * The opacity a ramp may actually use in this palette.
 *
 * A ramp seeded from the candle hues ("Bull"/"Bear") can otherwise paint the
 * plot into the candles' own colour and dissolve them. Starting from the wanted
 * (already capped) opacity, step down until both candle colours keep
 * {@link HEAT_CANDLE_MIN_CONTRAST}:1 against the busiest cell. This is the
 * "candles stay readable" rule expressed as arithmetic instead of a promise.
 */
export function contrastSafeOpacity(
  theme: ThemeColors,
  ramp: HeatRampId,
  wantedPct: number,
): number {
  const seed = rampSeed(theme, ramp);
  const start = Math.min(100, Math.max(0, Number.isFinite(wantedPct) ? wantedPct : 0));
  // A palette can ship a candle that is already under 3:1 against its own plot
  // (gruvbox's tan down-colour is 2.6:1). Heat must not make that worse, so each
  // candle's floor is the lower of 3:1 and the palette's own bare-chart ratio.
  const floorOf = (candle: string): number =>
    Math.min(HEAT_CANDLE_MIN_CONTRAST, contrastRatio(candle, theme.background));
  const upFloor = floorOf(theme.upColor);
  const downFloor = floorOf(theme.downColor);
  const EPSILON = 1e-6;
  for (let pct = start; pct > 1; pct -= 1) {
    const paint = blendOver(seed, theme.background, pct / 100);
    const up = contrastRatio(theme.upColor, paint);
    const down = contrastRatio(theme.downColor, paint);
    if (up >= upFloor - EPSILON && down >= downFloor - EPSILON) return pct;
  }
  return 0;
}
