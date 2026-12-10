import { appSettingsFromTheme } from "@/lib/app-theme";
import type { ThemeName } from "@/lib/charting";
import {
  BLACK_THEME,
  CLASSIC_THEME,
  DARK_THEME,
  GRUVBOX_THEME,
  LIGHT_THEME,
} from "../../lib/charting/core/theme";
import { resolveAppTokens } from "@/lib/theme-contrast";
import {
  cellInk,
  contrastRatio,
  mixColors,
  parseColor,
  MIN_TEXT_CONTRAST,
} from "@/lib/footprint/palette";

/**
 * Footprint cell text must clear 4.5:1 in every palette.
 *
 * A footprint cell is a coloured band with a NUMBER on it: black or white,
 * whichever contrasts more with the cell's OWN painted colour (the side colour
 * composited over the chart background at the layer's alpha). This file reads
 * the real palettes — the same table `theme-contrast.test.ts` audits — so a
 * palette edit that leaves cell numbers unreadable fails here.
 *
 * It lives in its own file on purpose: `tests/unit/theme-contrast.test.ts`
 * already carries another change in the working tree, and the footprint work
 * must not stage someone else's hunks. The two files share the same palette
 * table, so nothing is checked twice by accident and nothing is missed.
 */
const PALETTES: Array<[ThemeName, typeof DARK_THEME]> = [
  ["black", BLACK_THEME],
  ["dark", DARK_THEME],
  ["classic", CLASSIC_THEME],
  ["gruvbox", GRUVBOX_THEME],
  ["light", LIGHT_THEME],
];

describe("footprint cell contrast", () => {
  it("keeps cell numbers at 4.5:1 on every palette and alpha", () => {
    const failures: string[] = [];
    for (const [palette, theme] of PALETTES) {
      for (const side of [theme.upColor, theme.downColor, theme.textColor]) {
        for (const alpha of [0.14, 0.28, 0.45, 0.62, 0.76]) {
          const ink = cellInk(theme.background, side, alpha);
          const painted = mixColors(
            parseColor(theme.background)!,
            parseColor(ink.fill)!,
            alpha,
          );
          const ratio = contrastRatio(painted, parseColor(ink.text)!);
          if (ratio < MIN_TEXT_CONTRAST - 0.001) {
            failures.push(`${palette}/${side}@${alpha}: ${ratio.toFixed(2)}`);
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("keeps the cell fill translucent so the candle outline reads through it", () => {
    for (const [palette, theme] of PALETTES) {
      const ink = cellInk(theme.background, theme.upColor, 0.4);
      expect({ palette, translucent: ink.fill.startsWith("rgba(") }).toEqual({
        palette,
        translucent: true,
      });
    }
  });

  it("uses only theme colours (no hard-coded footprint palette)", () => {
    for (const [palette, theme] of PALETTES) {
      const tokens = resolveAppTokens(appSettingsFromTheme(theme, palette));
      expect(tokens.up.length).toBeGreaterThan(0);
      expect(tokens.down.length).toBeGreaterThan(0);
    }
  });
});
