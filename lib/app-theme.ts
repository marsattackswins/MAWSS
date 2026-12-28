/** Chrome colors for shell UI (everything except the chart canvas). */

import {
  LIGHT_THEME,
  resolveTheme,
  resolveThemeIndicatorColors,
  type ThemeName,
  type VelaTheme,
} from "@/lib/charting";
import { overlayWash, resolveAppTokens } from "@/lib/theme-contrast";
import { MAWS_APP_THEME_KEY } from "@/lib/maws/brand";
import type { ChartSettings, IndicatorInstance, IndicatorSettingsMap } from "@/types";
import {
  appCanvasFontFamily,
  appFontCssStack,
  APP_FONT_OPTIONS,
  DEFAULT_APP_FONT_FAMILY,
  normalizeAppFontFamily,
  type AppFontFamily,
} from "@/lib/app-fonts";

export {
  appCanvasFontFamily,
  appFontCssStack,
  APP_FONT_OPTIONS,
  normalizeAppFontFamily,
} from "@/lib/app-fonts";
export type { AppFontFamily } from "@/lib/app-fonts";

export type AppSettings = {
  /** App-wide typography choice, including canvas-rendered chart text. */
  fontFamily?: AppFontFamily;
  /** Shell (non-chart) text scale in percent. 100 = default. Charts keep their own
   *  font size setting (`chartSettings.scaleFontSize`). */
  uiFontScale?: number;
  /** Page / shell background */
  backgroundColor: string;
  /** Watchlist, docks, side panels */
  panelColor: string;
  /** Chips, menus, elevated surfaces */
  elevatedColor: string;
  /** Dividers and outlines */
  borderColor: string;
  /** Bars and rails (top bar, dock strips) — Vela's `bgBar` surface */
  barColor: string;
  /** Row / control hover */
  hoverColor: string;
  /** Primary text */
  textColor: string;
  /** Secondary / muted text */
  mutedColor: string;
  /** Tertiary / faint text */
  faintColor?: string;
  /** Bullish / positive values */
  upColor?: string;
  /** Bearish / negative values */
  downColor?: string;
  /** Accent / interactive highlights */
  accentColor?: string;
  /** When true, individual color pickers are visible in the Theme settings tab. */
  advancedColors?: boolean;
};

export const UI_FONT_SCALE_MIN = 80;
export const UI_FONT_SCALE_MAX = 140;
export const UI_FONT_SCALE_STEP = 5;
export const DEFAULT_UI_FONT_SCALE = 100;

/** Clamp to the slider range, snap to its 5% step, and fall back to 100. */
export function normalizeUiFontScale(raw: unknown): number {
  const n = typeof raw === "number" && Number.isFinite(raw) ? raw : DEFAULT_UI_FONT_SCALE;
  const clamped = Math.min(UI_FONT_SCALE_MAX, Math.max(UI_FONT_SCALE_MIN, n));
  return Math.round(clamped / UI_FONT_SCALE_STEP) * UI_FONT_SCALE_STEP;
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
  fontFamily: DEFAULT_APP_FONT_FAMILY,
  uiFontScale: DEFAULT_UI_FONT_SCALE,
  backgroundColor: "#000000",
  panelColor: "#111111",
  elevatedColor: "#1a1a1a",
  borderColor: "#222222",
  barColor: "#171b26",
  hoverColor: "#1a1a1a",
  textColor: "#d1d4dc",
  mutedColor: "#787b86",
  faintColor: "#4c525e",
  upColor: "#089981",
  downColor: "#f23645",
  accentColor: "#2962ff",
};

const HEX = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function colorOr(fallback: string, value?: string | null) {
  if (typeof value === "string" && HEX.test(value.trim())) return value.trim();
  return fallback;
}

export function normalizeAppSettings(
  raw: Partial<AppSettings> | null | undefined,
): AppSettings {
  const base = DEFAULT_APP_SETTINGS;
  return {
    fontFamily: normalizeAppFontFamily(raw?.fontFamily),
    uiFontScale: normalizeUiFontScale(raw?.uiFontScale),
    backgroundColor: colorOr(base.backgroundColor, raw?.backgroundColor),
    panelColor: colorOr(base.panelColor, raw?.panelColor),
    elevatedColor: colorOr(base.elevatedColor, raw?.elevatedColor),
    borderColor: colorOr(base.borderColor, raw?.borderColor),
    barColor: colorOr(base.barColor, raw?.barColor),
    hoverColor: colorOr(base.hoverColor, raw?.hoverColor),
    textColor: colorOr(base.textColor, raw?.textColor),
    mutedColor: colorOr(base.mutedColor, raw?.mutedColor),
    faintColor: colorOr(base.faintColor || "#4c525e", raw?.faintColor),
    upColor: colorOr(base.upColor || "#089981", raw?.upColor),
    downColor: colorOr(base.downColor || "#f23645", raw?.downColor),
    accentColor: colorOr(base.accentColor || "#2962ff", raw?.accentColor),
    advancedColors: raw?.advancedColors ?? false,
  };
}

/** Push app chrome colors onto :root as CSS variables. */
export function applyAppTheme(settings: AppSettings) {
  if (typeof document === "undefined") return;
  const s = normalizeAppSettings(settings);
  const root = document.documentElement;
  // Contrast-resolved tokens: text/meta/faint floors, borders, market colours
  // and the ink for accent-filled controls (see lib/theme-contrast.ts).
  const t = resolveAppTokens(s);
  root.style.setProperty("--app-font-family", appFontCssStack(s.fontFamily));
  // Shell text scale: globals.css derives --app-fs-* / --app-lh-* from this.
  root.style.setProperty("--app-font-scale", String(normalizeUiFontScale(s.uiFontScale) / 100));
  root.style.setProperty("--app-bg", s.backgroundColor);
  root.style.setProperty("--app-panel", s.panelColor);
  root.style.setProperty("--app-elevated", s.elevatedColor);
  root.style.setProperty("--app-border", t.border);
  root.style.setProperty("--app-bar", s.barColor);
  root.style.setProperty("--app-hover", s.hoverColor);
  // Selected tab / hovered row overlay, computed per theme so it stays visible.
  root.style.setProperty("--app-overlay", overlayWash(t.text, s.panelColor));
  root.style.setProperty("--app-text", t.text);
  root.style.setProperty("--app-muted", t.muted);
  root.style.setProperty("--app-meta", t.meta);
  root.style.setProperty("--app-disabled", t.disabled);
  root.style.setProperty("--app-faint", t.faint);
  root.style.setProperty("--app-up", t.up);
  root.style.setProperty("--app-down", t.down);
  root.style.setProperty("--app-accent", t.accent);
  root.style.setProperty("--app-accent-ink", t.accentInk);
  // Dropdown menus sit on the settings-dialog surface. Gruvbox is the one
  // palette whose card tone reads as a different color than its dialog
  // surface, so its menus drop to the background tone; other themes keep the
  // elevated card color they already share with their dialogs.
  const themeName = velaThemeNameFromAppSettings(s);
  root.dataset.theme = themeName;
  // The journal is also served as a standalone page (/journal). Persist the
  // palette name so its layout can apply the same skin before first paint
  // instead of falling back to the journal's own default theme.
  try {
    localStorage.setItem(MAWS_APP_THEME_KEY, themeName);
  } catch {
    // Storage can be unavailable (private mode); the theme still applies live.
  }
  const menuColor = themeName === "gruvbox" ? s.backgroundColor : s.elevatedColor;
  root.style.setProperty("--app-menu", menuColor);
  // Attention tone: amber on the dark palettes, a darker one on white so event
  // impact and live-mode warnings stay legible on light surfaces.
  const warnColor =
    themeName === "gruvbox" ? "#fabd2f" : themeName === "light" ? "#b26b00" : "#f0b90b";
  root.style.setProperty("--app-warn", warnColor);
  root.style.setProperty("--app-warn-ink", themeName === "light" ? "#ffffff" : "#1a1a1a");

  // Alias used by some shell widgets
  root.style.setProperty("--maws-bg", s.backgroundColor);
  root.style.setProperty("--maws-panel", s.panelColor);
  root.style.setProperty("--maws-elevated", s.elevatedColor);
  root.style.setProperty("--maws-border", s.borderColor);
  root.style.setProperty("--maws-bar", s.barColor);
  root.style.setProperty("--maws-hover", s.hoverColor);
  root.style.setProperty("--maws-overlay", root.style.getPropertyValue("--app-overlay"));
  root.style.setProperty("--maws-text", t.text);
  root.style.setProperty("--maws-muted", t.muted);
  root.style.setProperty("--maws-meta", t.meta);
  root.style.setProperty("--maws-disabled", t.disabled);
  root.style.setProperty("--maws-faint", t.faint);
  root.style.setProperty("--maws-up", t.up);
  root.style.setProperty("--maws-down", t.down);
  root.style.setProperty("--maws-accent", t.accent);
  root.style.setProperty("--maws-menu", menuColor);

  // Keep legacy TV tokens in sync for anything still referencing them.
  root.style.setProperty("--color-tv-bg", s.backgroundColor);
  root.style.setProperty("--color-tv-panel", s.panelColor);
  root.style.setProperty("--color-tv-settings", s.elevatedColor);
  root.style.setProperty("--color-tv-settings-input", s.elevatedColor);
  root.style.setProperty("--color-tv-border", t.border);
  root.style.setProperty("--color-tv-text", t.text);
  root.style.setProperty("--color-tv-muted", t.muted);
  root.style.setProperty("--color-tv-faint", t.faint);
  root.style.setProperty("--color-tv-green", t.up);
  root.style.setProperty("--color-tv-red", t.down);
  root.style.setProperty("--color-tv-blue", t.accent);
}

// ── Vela theme ↔ app theme ─────────────────────────────────────────────────

/** AppSettings built from a resolved Vela theme — one palette drives charts
 *  AND every shell panel (TopBar, watchlist, docks, modals). The theme object
 *  is passed in (not resolved here) so tests can feed the real palettes without
 *  the charting stub.
 */
export function appSettingsFromTheme(t: VelaTheme, themeName: ThemeName): AppSettings {
  const accent = themeName === "gruvbox" ? "#fabd2f" : "#2962ff";
  const faint = t.textMuted ?? (themeName === "light" ? "#94a3b8" : "#4c525e");
  const draft: AppSettings = {
    fontFamily: DEFAULT_APP_SETTINGS.fontFamily,
    backgroundColor: t.background,
    // Every palette shares one surface tone across page and panels; true black
    // is OLED #000 everywhere, with hairline borders doing the separation.
    panelColor: t.background,
    elevatedColor: t.bgCard ?? t.background,
    borderColor: t.border ?? t.borderColor,
    barColor: t.bgBar ?? t.bgPanel ?? t.background,
    hoverColor: t.bgHover ?? t.bgChip ?? t.border ?? t.borderColor,
    textColor: t.textPrimary ?? t.textColor,
    mutedColor: t.textSecondary ?? t.textColor,
    faintColor: faint,
    upColor: t.upColor,
    downColor: t.downColor,
    accentColor: accent,
  };
  // Persist what the shell will actually paint, so the Theme settings pickers
  // and a reload agree with the contrast-resolved tokens.
  const tokens = resolveAppTokens(draft);
  return {
    ...draft,
    textColor: tokens.text,
    mutedColor: tokens.muted,
    faintColor: tokens.faint,
    upColor: tokens.up,
    downColor: tokens.down,
    borderColor: tokens.border,
  };
}

export function appSettingsFromVelaTheme(themeName: ThemeName): AppSettings {
  return appSettingsFromTheme(resolveTheme(themeName), themeName);
}

/** The Vela theme matching a persisted AppSettings. Vela themes don't survive a
 *  reload on their own, so ChartCanvas re-derives the theme from the store's
 *  chrome colors on mount — every theme maps to a distinct backgroundColor. */
export function velaThemeNameFromAppSettings(settings: AppSettings): ThemeName {
  const bg = settings.backgroundColor.trim().toLowerCase();
  // Defensive reads: a stubbed/custom theme may omit `background` — never
  // throw while deriving a name from persisted chrome colors.
  const themeBg = (t: { background?: string }): string =>
    typeof t?.background === "string" ? t.background.trim().toLowerCase() : "";
  const light = themeBg(LIGHT_THEME);
  const classic = themeBg(resolveTheme("classic"));
  const gruvbox = themeBg(resolveTheme("gruvbox"));
  if (bg === "#000000") return "black";
  if (light && bg === light) return "light";
  if (classic && bg === classic) return "classic";
  if (gruvbox && bg === gruvbox) return "gruvbox";
  return "dark";
}

/** Migrate a persisted LEGACY-default palette to Vela's dark theme so the
 *  shell matches Vela's chart chrome out of the box. Explicit custom colors
 *  are left untouched. */
export function migrateLegacyAppSettings(settings: AppSettings): AppSettings {
  const legacy = DEFAULT_APP_SETTINGS;
  const isLegacy = (Object.keys(legacy) as Array<keyof AppSettings>).every((k) => {
    const sv = settings[k];
    const lv = legacy[k];
    if (typeof sv !== "string" || typeof lv !== "string") return true; // skip non-color keys
    return sv.toLowerCase() === lv.toLowerCase();
  });
  return isLegacy
    ? { ...appSettingsFromVelaTheme("black"), uiFontScale: settings.uiFontScale }
    : settings;
}

/** One-time repair for sessions that picked a theme while the border-contrast
 *  floor was on: that build persisted the lifted divider tone as
 *  `borderColor`, so separators and panel edges stayed pronounced after the
 *  floor was removed. Only the exact lifted values are repaired, and only for
 *  themes without explicit custom colours. */

/** The exact divider tones the border floor wrote, and the palette tone each
 *  one replaced. Literal on purpose: a migration must recognise values that no
 *  longer exist anywhere in the palettes, so it cannot derive them. */
export const LIFTED_BORDERS: Readonly<Record<string, string>> = {
  "#414146": "#262629", // Vela muted
  "#444a5c": "#2a2e39", // classic
  "#5a5451": "#3c3836", // gruvbox
  "#cbd2dd": "#d4dae3", // light
};

export function migrateLiftedBorder(settings: AppSettings): AppSettings {
  if (settings.advancedColors) return settings;
  const lifted = LIFTED_BORDERS;
  const current =
    typeof settings.borderColor === "string" ? settings.borderColor.trim().toLowerCase() : "";
  const replacement = lifted[current];
  return replacement ? { ...settings, borderColor: replacement } : settings;
}

/** One-time refresh for sessions that picked a theme before the panel-surface
 *  fix: they carry the old `bgPanel` token persisted as `panelColor` (dark
 *  #121215, classic #1e222d, light #f8f9fa), which made the docks read as a
 *  different color from the chart after the theme pick. Only the token values
 *  are migrated — explicit custom colors are left untouched. */
export function migrateMutedPanelColor(settings: AppSettings): AppSettings {
  const fromPanel: Record<string, string> = {
    "#121215": appSettingsFromVelaTheme("dark").panelColor,
    "#1e222d": appSettingsFromVelaTheme("classic").panelColor,
    "#f8f9fa": appSettingsFromVelaTheme("light").panelColor,
  };
  const panel = typeof settings.panelColor === "string" ? settings.panelColor.trim().toLowerCase() : "";
  const replacement = fromPanel[panel];
  return replacement ? { ...settings, panelColor: replacement } : settings;
}

/** The raised surface tones the black theme used before it went OLED true
 *  black. Literal on purpose: a migration must recognise values that no longer
 *  exist anywhere in the palettes, so it cannot derive them. */
export const RAISED_BLACK_SURFACES: Readonly<Record<string, string>> = {
  "#111111": "#000000", // old bgPanel
  "#1a1a1a": "#000000", // old bgCard
  "#171b26": "#000000", // old bgBar
};

/** One-time repair for sessions that persisted the black theme while its
 *  panels/cards/bars were raised greys: the theme is now OLED true black, so
 *  those exact tones drop to #000. Only fires on the black page background and
 *  only for themes without explicit custom colours. */
export function migrateOledBlackSurfaces(settings: AppSettings): AppSettings {
  if (settings.advancedColors) return settings;
  // Defensive reads: a stubbed/custom theme may omit surface tokens.
  const bg =
    typeof settings.backgroundColor === "string" ? settings.backgroundColor.trim().toLowerCase() : "";
  if (bg !== "#000000") return settings;
  const drop = (value: string): string =>
    typeof value === "string" ? (RAISED_BLACK_SURFACES[value.trim().toLowerCase()] ?? value) : value;
  const panelColor = drop(settings.panelColor);
  const elevatedColor = drop(settings.elevatedColor);
  const barColor = drop(settings.barColor);
  if (
    panelColor === settings.panelColor &&
    elevatedColor === settings.elevatedColor &&
    barColor === settings.barColor
  ) {
    return settings;
  }
  return { ...settings, panelColor, elevatedColor, barColor };
}

/** A Vela theme pick from the chart-settings dialog: reskin the WHOLE app
 *  (chrome tokens + every live chart). Returns the resolved theme for callers
 *  that also want to persist the name. */
export function applyVelaThemeEverywhere(
  themeName: ThemeName,
  fontFamily: AppFontFamily = DEFAULT_APP_FONT_FAMILY,
  uiFontScale: number = DEFAULT_UI_FONT_SCALE,
): AppSettings {
  const next = { ...appSettingsFromVelaTheme(themeName), fontFamily, uiFontScale };
  applyAppTheme(next); // shell chrome (all panels, modals, top bar)
  return next;
}

// ── Vela theme ↔ chart cosmetics ──────────────────────────────────────────────

/** Chart-cosmetic keys a Vela theme owns — exactly the slots the renderer
 *  resolves from its live theme in `getConfig()`. */
export const THEME_OWNED_CHART_KEYS = [
  "backgroundColor",
  "bodyUpColor",
  "bodyDownColor",
  "borderUpColor",
  "borderDownColor",
  "wickUpColor",
  "wickDownColor",
  "horzGridColor",
  "vertGridColor",
  "paneSeparatorColor",
  "crosshairColor",
  "scaleTextColor",
  "scaleLineColor",
] as const satisfies ReadonlyArray<keyof ChartSettings>;

/** The chart cosmetics a Vela theme owns — the values `getConfig()` resolves
 *  after `setTheme`. Chart mounts replay `mawsToVelaConfig(chartSettings)`
 *  OVER the theme, so the persisted `chartSettings` must track the active
 *  theme or every remount (refresh, timeframe/symbol change) reverts the
 *  chart to the store's stale palette. */
export function chartSettingsFromVelaTheme(
  themeName: ThemeName,
): Partial<ChartSettings> {
  const t = resolveTheme(themeName);
  return {
    backgroundColor: t.background,
    bodyUpColor: t.upColor,
    bodyDownColor: t.downColor,
    borderUpColor: t.upBorderColor ?? t.upColor,
    borderDownColor: t.downBorderColor ?? t.downColor,
    wickUpColor: t.upWickColor ?? t.upColor,
    wickDownColor: t.downWickColor ?? t.downColor,
    horzGridColor: t.gridColor,
    vertGridColor: t.gridColor,
    paneSeparatorColor: t.borderColor,
    crosshairColor: t.textColor,
    scaleTextColor: t.textColor,
    scaleLineColor: t.borderColor,
  };
}

/** Updates default indicator settings to match a newly selected theme. */
export function themeIndicatorSettings(
  themeName: ThemeName,
  current: IndicatorSettingsMap,
): IndicatorSettingsMap {
  const p = resolveThemeIndicatorColors(themeName);
  return {
    ...current,
    vwap: { ...current.vwap, color: p.vwap },
    ema: { ...current.ema, color: p.ema },
    bb: {
      ...current.bb,
      basis: { ...current.bb.basis, color: p.bbBasis },
      upper: { ...current.bb.upper, color: p.bbUpper },
      lower: { ...current.bb.lower, color: p.bbLower },
      backgroundColor: p.bbBasis,
    },
    rsi: { ...current.rsi, color: p.rsi },
    stoch: {
      ...current.stoch,
      k: { ...current.stoch.k, color: p.stochK },
      d: { ...current.stoch.d, color: p.stochD },
    },
    atr: { ...current.atr, color: p.atr },
    adx: { ...current.adx, color: p.adx },
  };
}

/** Recolor an active study to match the theme if it was using default theme colors. */
export function themeStudySettings(themeName: ThemeName, study: IndicatorInstance): IndicatorInstance {
  const p = resolveThemeIndicatorColors(themeName);
  // Cast to any so spread-merging a single color field doesn't conflict with
  // the strict discriminated-union on IndicatorInstance["settings"].
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const s = study.settings as any;
  if (!s) return study;
  switch (study.type) {
    case "vwap":
      return { ...study, settings: { ...s, color: p.vwap } as IndicatorInstance["settings"] };
    case "ema":
      return { ...study, settings: { ...s, color: p.ema } as IndicatorInstance["settings"] };
    case "bb":
      return {
        ...study,
        settings: {
          ...s,
          basis: s.basis ? { ...s.basis, color: p.bbBasis } : s.basis,
          upper: s.upper ? { ...s.upper, color: p.bbUpper } : s.upper,
          lower: s.lower ? { ...s.lower, color: p.bbLower } : s.lower,
          backgroundColor: p.bbBasis,
        } as IndicatorInstance["settings"],
      };
    case "rsi":
      return { ...study, settings: { ...s, color: p.rsi } as IndicatorInstance["settings"] };
    case "stoch":
      return {
        ...study,
        settings: {
          ...s,
          k: s.k ? { ...s.k, color: p.stochK } : s.k,
          d: s.d ? { ...s.d, color: p.stochD } : s.d,
        } as IndicatorInstance["settings"],
      };
    case "atr":
      return { ...study, settings: { ...s, color: p.atr } as IndicatorInstance["settings"] };
    case "adx":
      return { ...study, settings: { ...s, color: p.adx } as IndicatorInstance["settings"] };
    default:
      return study;
  }
}
