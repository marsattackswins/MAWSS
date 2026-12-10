/**
 * Footprint cell ink.
 *
 * A footprint cell can be a thin 3 px band or a 20 px block, in any of the
 * app's themes, so the text on it is chosen from the cell's ACTUAL painted
 * colour — black or white, whichever contrasts more. The requirement is at
 * least 4.5:1; when a theme can give neither (a mid-grey cell), the better of
 * the two still wins and the cell carries its number in blocks instead, so
 * colour is never the only signal.
 *
 * Colours arrive resolved from the renderer's theme (Vela theme tokens, which
 * the app maps from its own theme), never from a hard-coded palette.
 */
export type Rgb = { r: number; g: number; b: number };

export const MIN_TEXT_CONTRAST = 4.5;

export function parseColor(input: string): Rgb | null {
  const text = String(input ?? "").trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text);
  if (hex) {
    const body = hex[1];
    const full =
      body.length === 3
        ? body
            .split("")
            .map((c) => c + c)
            .join("")
        : body;
    return {
      r: parseInt(full.slice(0, 2), 16),
      g: parseInt(full.slice(2, 4), 16),
      b: parseInt(full.slice(4, 6), 16),
    };
  }
  const rgb = /^rgba?\(([^)]+)\)$/i.exec(text);
  if (rgb) {
    const parts = rgb[1].split(",").map((part) => Number(part.trim()));
    if (parts.length >= 3 && parts.slice(0, 3).every((n) => Number.isFinite(n))) {
      return { r: parts[0], g: parts[1], b: parts[2] };
    }
  }
  return null;
}

export function toCss({ r, g, b }: Rgb, alpha = 1): string {
  const clamp = (n: number): number => Math.max(0, Math.min(255, Math.round(n)));
  return alpha >= 1
    ? `rgb(${clamp(r)}, ${clamp(g)}, ${clamp(b)})`
    : `rgba(${clamp(r)}, ${clamp(g)}, ${clamp(b)}, ${Math.max(0, Math.min(1, alpha)).toFixed(3)})`;
}

/** WCAG relative luminance. */
export function relativeLuminance({ r, g, b }: Rgb): number {
  const channel = (value: number): number => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

/** Linear mix of two colours (`t` = share of `b`). */
export function mixColors(a: Rgb, b: Rgb, t: number): Rgb {
  const k = Math.max(0, Math.min(1, t));
  return {
    r: a.r + (b.r - a.r) * k,
    g: a.g + (b.g - a.g) * k,
    b: a.b + (b.b - a.b) * k,
  };
}

const BLACK: Rgb = { r: 0, g: 0, b: 0 };
const WHITE: Rgb = { r: 255, g: 255, b: 255 };

export type CellInk = {
  /** CSS colour of the painted cell (already blended over the background). */
  fill: string;
  /** CSS colour for text on that cell. */
  text: string;
  /** True when the better of black/white still misses 4.5:1. */
  lowContrast: boolean;
};

/**
 * Blend a side colour over the chart background at `alpha` and choose the
 * text colour with the higher contrast against the result.
 */
export function cellInk(background: string, side: string, alpha: number): CellInk {
  const bg = parseColor(background) ?? BLACK;
  const ink = parseColor(side) ?? WHITE;
  const k = Math.max(0, Math.min(1, alpha));
  const painted = mixColors(bg, ink, k);
  const black = contrastRatio(painted, BLACK);
  const white = contrastRatio(painted, WHITE);
  const useBlack = black >= white;
  const best = useBlack ? black : white;
  return {
    // Alpha stays on the fill so the candle outline and the grid read through it.
    fill: toCss(ink, k),
    text: useBlack ? "#000000" : "#ffffff",
    lowContrast: best < MIN_TEXT_CONTRAST,
  };
}
