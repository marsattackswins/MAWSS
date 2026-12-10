/**
 * Perceptual colour maths for the Volume Heat ramp — CIELAB (D65) and ΔE2000.
 *
 * Why this exists: a "sequential" ramp can look fine as hex codes and still be
 * unreadable once it is composited over the plot at 20–30 % alpha. Lightness and
 * chroma are measured here, not eyeballed, so `tests/unit/volume-heat.test.ts`
 * can assert that adjacent steps really are distinguishable in every palette and
 * that the two ends span a visible range.
 *
 * No dependencies and no DOM: plain formulas over 8-bit sRGB.
 */

export type Lab = { L: number; a: number; b: number };

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

function parseRgb(color: string): [number, number, number] | null {
  const match = color.trim().match(HEX);
  if (!match) return null;
  const raw = match[1];
  const full =
    raw.length === 3 ? `${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}` : raw;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  return [r, g, b].every(Number.isFinite) ? [r, g, b] : null;
}

/** sRGB channel (0–255) → linear light (0–1). */
function linearize(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** CIE L*a*b* of an sRGB colour (D65 white), or null for an unparseable value. */
export function srgbToLab(color: string): Lab | null {
  const rgb = parseRgb(color);
  if (!rgb) return null;
  const [r, g, b] = rgb.map(linearize) as [number, number, number];
  const x = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047;
  const y = r * 0.2126729 + g * 0.7151522 + b * 0.072175;
  const z = (r * 0.0193339 + g * 0.119192 + b * 0.9503041) / 1.08883;
  const f = (t: number): number =>
    t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t) / 116 + 16 / 116;
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);
  return { L: 116 * fy - 16, a: 500 * (fx - fy), b: 200 * (fy - fz) };
}

/** Lightness L* (0 = black, 100 = white). */
export function labLightness(color: string): number {
  return srgbToLab(color)?.L ?? 0;
}

/** Chroma C*ab — how colourful a colour is (0 = a grey). */
export function labChroma(color: string): number {
  const lab = srgbToLab(color);
  return lab ? Math.hypot(lab.a, lab.b) : 0;
}

/** Hue angle in degrees, 0–360 (undefined greys report 0). */
export function labHue(color: string): number {
  const lab = srgbToLab(color);
  if (!lab) return 0;
  const deg = (Math.atan2(lab.b, lab.a) * 180) / Math.PI;
  return deg < 0 ? deg + 360 : deg;
}

const RAD = Math.PI / 180;

/**
 * CIEDE2000 difference between two Lab colours.
 *
 * Sharma, Wu & Dalal (2005) formulation, kL = kC = kH = 1. The weights mean the
 * number is roughly "how many just-noticeable steps apart": ~2.3 is a JND, ~6 is
 * clearly different at a glance, ~40 is a different colour entirely.
 */
export function deltaE2000(p: Lab, q: Lab): number {
  const C1 = Math.hypot(p.a, p.b);
  const C2 = Math.hypot(q.a, q.b);
  const cBar = (C1 + C2) / 2;
  const G = 0.5 * (1 - Math.sqrt(cBar ** 7 / (cBar ** 7 + 25 ** 7)));
  const a1 = (1 + G) * p.a;
  const a2 = (1 + G) * q.a;
  const c1 = Math.hypot(a1, p.b);
  const c2 = Math.hypot(a2, q.b);
  const h1 = c1 === 0 ? 0 : Math.atan2(p.b, a1) + (Math.atan2(p.b, a1) < 0 ? 2 * Math.PI : 0);
  const h2 = c2 === 0 ? 0 : Math.atan2(q.b, a2) + (Math.atan2(q.b, a2) < 0 ? 2 * Math.PI : 0);
  const dL = q.L - p.L;
  const dC = c2 - c1;
  let dh = 0;
  if (c1 * c2 !== 0) {
    dh = h2 - h1;
    if (dh > Math.PI) dh -= 2 * Math.PI;
    else if (dh < -Math.PI) dh += 2 * Math.PI;
  }
  const dH = 2 * Math.sqrt(c1 * c2) * Math.sin(dh / 2);
  const lBar = (p.L + q.L) / 2;
  const cBarPrime = (c1 + c2) / 2;
  let hBar = h1 + h2;
  if (c1 * c2 !== 0) {
    if (Math.abs(h1 - h2) > Math.PI) hBar += hBar < 2 * Math.PI ? 2 * Math.PI : -2 * Math.PI;
    hBar /= 2;
  } else {
    hBar = h1 + h2;
  }
  const T =
    1 -
    0.17 * Math.cos(hBar - 30 * RAD) +
    0.24 * Math.cos(2 * hBar) +
    0.32 * Math.cos(3 * hBar + 6 * RAD) -
    0.2 * Math.cos(4 * hBar - 63 * RAD);
  const thetaTerm = (hBar - 275 * RAD) / (25 * RAD);
  const dTheta = 30 * RAD * Math.exp(-(thetaTerm ** 2));
  const Rc = 2 * Math.sqrt(cBarPrime ** 7 / (cBarPrime ** 7 + 25 ** 7));
  const Sl = 1 + (0.015 * (lBar - 50) ** 2) / Math.sqrt(20 + (lBar - 50) ** 2);
  const Sc = 1 + 0.045 * cBarPrime;
  const Sh = 1 + 0.015 * cBarPrime * T;
  const Rt = -Math.sin(2 * dTheta) * Rc;
  return Math.sqrt(
    (dL / Sl) ** 2 + (dC / Sc) ** 2 + (dH / Sh) ** 2 + Rt * (dC / Sc) * (dH / Sh),
  );
}

/** ΔE2000 between two hex colours (0 when either cannot be parsed). */
export function deltaEHex(a: string, b: string): number {
  const pa = srgbToLab(a);
  const pb = srgbToLab(b);
  return pa && pb ? deltaE2000(pa, pb) : 0;
}
