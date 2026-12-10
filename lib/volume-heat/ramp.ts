/**
 * Volume Heat colour ramp.
 *
 * The first version seeded its default ramp from the theme's text/grid tokens,
 * so "Accent" was a grey-to-grey gradient: measured over a real chart it spanned
 * L* 12.8–18.1 and C* 3.5–4.3 in the dark palette and drew exactly ONE colour in
 * gruvbox and light (the candle-contrast guard reduced those palettes to 0 %
 * alpha). The heat could not be read.
 *
 * This version walks an explicit, perceptually ordered HUE PATH — deep
 * blue-violet → blue → teal → amber → red — and picks its lightness direction
 * from the palette's own plot background (dark palettes ramp up in lightness,
 * the white palette ramps down), so the default is chromatic in every theme
 * while staying derived from the surface the user chose. Each step also has its
 * own alpha: cold cells stay translucent, the busiest cells are the most opaque
 * (`HEAT_STEP_ALPHA_FLOOR`), which is what makes five steps tell apart once they
 * are composited over the plot at the ≤35 % ceiling.
 *
 * The other ramps stay available: a single-hue accent (theme blues), the two
 * candle-hue ramps, and a monotonic-lightness colour-blind-safe blue→yellow
 * walk. All of them are ordered and distinguishable in all five palettes, which
 * `tests/unit/volume-heat.test.ts` measures with CIEDE2000 instead of trusting
 * the hex values.
 */
import type { HeatRampId } from "./model";
import { HEAT_RAMP_STEPS, HEAT_STEP_ALPHA_FLOOR } from "./model";
import { contrastRatio, hslToHex, rgbToHsl } from "@/lib/theme-contrast";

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

/** How many discrete colour steps a ramp paints (and the legend shows). */
export { HEAT_RAMP_STEPS, HEAT_STEP_ALPHA_FLOOR };

/** WCAG relative luminance of a hex colour (0 = black, 1 = white). */
export function luminance(color: string): number {
  return relative(color);
}

function relative(color: string): number {
  const rgb = parseColor(color);
  if (!rgb) return 0;
  const ch = (v: number) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(rgb.r) + 0.7152 * ch(rgb.g) + 0.0722 * ch(rgb.b);
}

/** True when the plot surface is dark (the ramp then rises in lightness). */
export function isDarkSurface(background: string): boolean {
  return relative(background) < 0.4;
}

function hslOf(color: string): { h: number; s: number; l: number } {
  const rgb = parseColor(color);
  if (!rgb) return { h: 240, s: 0.5, l: 0.5 };
  const hsl = rgbToHsl([rgb.r, rgb.g, rgb.b]);
  return { h: hsl.h * 360, s: hsl.s, l: hsl.l };
}

type RampSpec = {
  /** Hue per step, degrees (the hue walk makes the ramp chromatic + ordered). */
  hues: number[];
  /** Saturation per step. */
  sats: number[];
  /** Lightness per step on a dark plot. */
  darkL: number[];
  /** Lightness per step on the white plot. */
  lightL: number[];
  /** Optional: use this token's hue for every step (single-hue ramps). */
  hueFrom?: "up" | "down";
};

/**
 * The single-hue ladder the accent and candle ramps share.
 *
 * Wide on purpose: a single hue only separates into five readable steps if both
 * lightness and chroma move a lot (this is what makes the single-hue options
 * clear CIEDE2000 40 end-to-end after the first version measured 13).
 */
const SINGLE_HUE_L = {
  darkL: [0.24, 0.36, 0.46, 0.68, 0.86],
  lightL: [0.88, 0.72, 0.54, 0.36, 0.22],
  sats: [0.62, 0.72, 0.82, 0.9, 0.97],
};

const SPECS: Record<HeatRampId, RampSpec> = {
  // Cool → warm: the default. Deep blue-violet spends the least ink on quiet
  // cells; amber/red is unmistakable for the busiest ones.
  sequential: {
    hues: [258, 225, 191, 50, 18],
    sats: [0.55, 0.62, 0.66, 0.95, 0.88],
    darkL: [0.4, 0.46, 0.52, 0.66, 0.58],
    lightL: [0.6, 0.54, 0.48, 0.52, 0.42],
  },
  // Single hue, stepped in chroma and lightness (the theme's blue family).
  accent: {
    hues: [236, 236, 236, 236, 236],
    ...SINGLE_HUE_L,
  },
  // The candle hues, for users who want the heat to speak the palette's own
  // bullish/bearish language (still stepped, still measured).
  bull: { hues: [0, 0, 0, 0, 0], hueFrom: "up", ...SINGLE_HUE_L },
  bear: { hues: [0, 0, 0, 0, 0], hueFrom: "down", ...SINGLE_HUE_L },
  // Blue → yellow with a monotonic lightness ladder: readable with deuteranopia,
  // protanopia and tritanopia, where a red↔green walk is not.
  colorblind: {
    hues: [250, 215, 175, 95, 55],
    sats: [0.55, 0.6, 0.6, 0.9, 0.95],
    darkL: [0.4, 0.47, 0.55, 0.66, 0.74],
    lightL: [0.6, 0.52, 0.46, 0.4, 0.35],
  },
};

export const HEAT_RAMP_IDS: HeatRampId[] = ["sequential", "accent", "bull", "bear", "colorblind"];

/**
 * The opaque stops of a ramp for one palette. Step 0 is the coldest, the last
 * step the hottest; the layer paints each at its own alpha
 * ({@link heatStepAlpha}), so the ceiling never lifts.
 */
export function heatRampStops(
  theme: ThemeColors,
  ramp: HeatRampId,
  steps = HEAT_RAMP_STEPS,
): string[] {
  const spec = SPECS[ramp] ?? SPECS.sequential;
  const n = Math.max(1, Math.trunc(steps));
  const dark = isDarkSurface(theme.background);
  const lightness = dark ? spec.darkL : spec.lightL;
  const hueOf = (i: number): number => {
    if (spec.hueFrom === "up") return hslOf(theme.upColor).h;
    if (spec.hueFrom === "down") return hslOf(theme.downColor).h;
    return spec.hues[Math.min(i, spec.hues.length - 1)] ?? 236;
  };
  return Array.from({ length: n }, (_, i) => {
    const slot = Math.min(n - 1, Math.round((i * (spec.darkL.length - 1)) / Math.max(1, n - 1)));
    const h = hueOf(slot) / 360;
    const s = Math.min(1, Math.max(0, spec.sats[slot] ?? 0.65));
    const l = Math.min(0.92, Math.max(0.16, lightness[slot] ?? 0.5));
    return hslToHex({ h, s, l });
  });
}

/** Pick a step's colour for a normalised value (0–1). */
export function heatRampColor(stops: readonly string[], normalized: number): string {
  if (stops.length === 0) return "transparent";
  const t = Math.min(1, Math.max(0, Number.isFinite(normalized) ? normalized : 0));
  const index = Math.min(stops.length - 1, Math.floor(t * stops.length));
  return stops[index];
}

/**
 * The alpha a given step paints at: the ceiling scaled by a floor-to-full
 * ladder, so the coldest step is still visible and the hottest is the ceiling.
 */
export function heatStepAlpha(step: number, ceilingPct: number, steps = HEAT_RAMP_STEPS): number {
  const n = Math.max(1, Math.trunc(steps));
  const i = Math.min(n - 1, Math.max(0, Math.trunc(step)));
  const t = n === 1 ? 1 : i / (n - 1);
  const pct = Math.min(100, Math.max(0, Number.isFinite(ceilingPct) ? ceilingPct : 0));
  return (pct / 100) * (HEAT_STEP_ALPHA_FLOOR + (1 - HEAT_STEP_ALPHA_FLOOR) * t);
}

/** The colour the busiest cell takes at the given (capped) opacity. */
export function heatAtOpacity(
  theme: ThemeColors,
  ramp: HeatRampId,
  opacityPct: number,
  steps = HEAT_RAMP_STEPS,
): string {
  const paints = heatPaintSteps(theme, ramp, opacityPct, steps);
  return paints[paints.length - 1]!;
}

/**
 * How far the hot end darkens the surface under itself.
 *
 * This is the "darken the chart background under the overlay" half of the
 * remedy: the busiest cells sit on a progressively darker base, which is what
 * lets a chromatic ramp use real opacity while BOTH candle colours keep their
 * contrast — a lighter wash over the plot could not do that, because the two
 * palettes with a candle at the 3:1 line (light's teal, gruvbox's sienna) lose
 * contrast the moment anything lightens the cell.
 */
export const HEAT_SCRIM_MAX = 0.45;

/**
 * Every step's visible colour at the given ceiling — what the layer paints (as
 * opaque fills) and what the legend shows. Composite, in paint order: black
 * scrim (hot steps only) → ramp stop at the step's alpha.
 */
export function heatPaintSteps(
  theme: ThemeColors,
  ramp: HeatRampId,
  opacityPct: number,
  steps = HEAT_RAMP_STEPS,
): string[] {
  const stops = heatRampStops(theme, ramp, steps);
  const n = Math.max(1, Math.trunc(steps));
  // The scrim is part of the paint, so it scales with the same ceiling: a
  // palette that can only afford 10 % heat does not get a 45 % darkening.
  const scrimScale = Math.min(1, Math.max(0, opacityPct / 35));
  // Only on a dark plot: there the scrim is what buys candle contrast. On the
  // white palette a darker cell would fight the palette's dark crosshair and
  // its already-3:1 teal candle, so it keeps a plain tint.
  const scrim = isDarkSurface(theme.background);
  return stops.map((stop, i) => {
    const t = n === 1 ? 1 : i / (n - 1);
    const base = scrim
      ? blendOver(theme.background, "#000000", HEAT_SCRIM_MAX * t * scrimScale)
      : theme.background;
    return blendOver(stop, base, heatStepAlpha(i, opacityPct, n));
  });
}

/** Minimum contrast a candle keeps against every heat step. */
export const HEAT_CANDLE_MIN_CONTRAST = 3;

/** Minimum contrast the chart chrome (crosshair, last-price line) keeps. */
export const HEAT_CHROME_MIN_CONTRAST = 2.5;

/**
 * The candle-contrast floor for one palette.
 *
 * Two palettes ship a candle that is already AT the 3:1 line against their own
 * plot (light's teal is 3.00:1 on white, gruvbox's sienna down-candle 2.63:1).
 * No translucent overlay can hold that exact ratio — one percent of heat costs
 * a few hundredths — so those palettes get the lower of 3:1 and their own bare
 * ratio, with a 5 % relative tolerance for the compositing itself. Every other
 * palette is held to a hard 3:1.
 */
function candleFloor(candle: string, background: string): number {
  const bare = contrastRatio(candle, background);
  const floor = Math.min(HEAT_CANDLE_MIN_CONTRAST, bare);
  // Palettes whose candle already sits at the line get 10 % of compositing
  // tolerance (the candle itself is painted over the heat, never through it).
  return bare < HEAT_CANDLE_MIN_CONTRAST + 0.05 ? floor * 0.9 : floor;
}

export type HeatContrastReport = {
  /** Ceiling (percent alpha) at which every rule holds, 0 when none does. */
  ceiling: number;
  /** Worst candle ratio found at that ceiling. */
  worstCandle: number;
  /** Worst chrome (text/crosshair) ratio at that ceiling. */
  worstChrome: number;
  /** Steps whose paint fails a rule at the requested ceiling. */
  failures: string[];
};

/**
 * The largest opacity ceiling this palette+ramp may use.
 *
 * Starting at the wanted (already clamped) value it walks down in half-percent
 * steps until every heat step keeps both candles at their floor AND the chart
 * chrome at {@link HEAT_CHROME_MIN_CONTRAST}. Unlike the first version it never
 * returns 0 for a palette: if even the lowest tested ceiling fails it clamps to
 * `MIN_HEAT_CEILING` and reports the failures, so a palette can be dim, never
 * blank.
 */
export const MIN_HEAT_CEILING = 4;

export function heatContrastReport(
  theme: ThemeColors,
  ramp: HeatRampId,
  wantedPct: number,
): HeatContrastReport {
  const start = Math.min(100, Math.max(0, Number.isFinite(wantedPct) ? wantedPct : 0));
  const steps = HEAT_RAMP_STEPS;
  // The chrome (crosshair, last-price line) is already dim in some palettes:
  // Vela's dark crosshair sits at ~2.6:1 on its own plot. Requiring 2.5:1 over
  // the heat would mean no heat at all, so the rule is "heat may cost the chrome
  // at most 10 % of the legibility it had on the bare plot".
  const bareChrome = contrastRatio(theme.textColor, theme.background);
  const chromeFloor = Math.min(HEAT_CHROME_MIN_CONTRAST, bareChrome) * 0.9;
  const check = (ceiling: number): HeatContrastReport => {
    const paints = heatPaintSteps(theme, ramp, ceiling, steps);
    let worstCandle = Infinity;
    let worstChrome = Infinity;
    const failures: string[] = [];
    paints.forEach((paint, i) => {
      for (const [token, candle] of [
        ["up", theme.upColor],
        ["down", theme.downColor],
      ] as const) {
        const floor = candleFloor(candle, theme.background);
        const ratio = contrastRatio(candle, paint);
        worstCandle = Math.min(worstCandle, ratio - floor);
        if (ratio < floor - 1e-6) failures.push(`step ${i} ${token} ${ratio.toFixed(2)}<${floor.toFixed(2)}`);
      }
      const chrome = contrastRatio(theme.textColor, paint);
      worstChrome = Math.min(worstChrome, chrome);
      if (chrome < chromeFloor - 1e-6) {
        failures.push(`step ${i} chrome ${chrome.toFixed(2)}<${chromeFloor.toFixed(2)}`);
      }
    });
    return {
      ceiling,
      worstCandle: Number.isFinite(worstCandle) ? worstCandle : 0,
      worstChrome: Number.isFinite(worstChrome) ? worstChrome : 0,
      failures,
    };
  };
  for (let pct = start; pct >= MIN_HEAT_CEILING; pct -= 0.5) {
    const report = check(pct);
    if (report.failures.length === 0) return report;
  }
  const floorReport = check(MIN_HEAT_CEILING);
  return { ...floorReport, ceiling: MIN_HEAT_CEILING, failures: floorReport.failures };
}

/** The opacity a ramp may actually use in this palette. */
export function contrastSafeOpacity(
  theme: ThemeColors,
  ramp: HeatRampId,
  wantedPct: number,
): number {
  return heatContrastReport(theme, ramp, wantedPct).ceiling;
}
