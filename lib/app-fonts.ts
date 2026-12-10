import { MAWS_WORKSPACE_KEY } from "@/lib/maws/brand";

export const APP_FONT_OPTIONS = [
  ["trebuchet-ms", "Trebuchet MS"],
  ["jetbrains-mono", "JetBrains Mono"],
  ["roboto-mono", "Roboto Mono"],
  ["inconsolata", "Inconsolata"],
  ["iosevka", "Iosevka"],
  ["ubuntu", "Ubuntu"],
] as const satisfies ReadonlyArray<readonly [string, string]>;

export type AppFontFamily = (typeof APP_FONT_OPTIONS)[number][0];

export const DEFAULT_APP_FONT_FAMILY: AppFontFamily = "trebuchet-ms";

export const APP_FONT_LEGACY_ALIASES: Record<string, AppFontFamily> = {
  current: DEFAULT_APP_FONT_FAMILY,
  "ibm-plex-mono": "roboto-mono",
  "fira-code": "inconsolata",
};

export const APP_FONT_STACKS: Record<
  AppFontFamily,
  { css: string; fallback: string; variable?: string }
> = {
  "trebuchet-ms": {
    css: '"Trebuchet MS", Roboto, Ubuntu, sans-serif',
    fallback: '"Trebuchet MS", Roboto, Ubuntu, sans-serif',
  },
  "jetbrains-mono": {
    css: 'var(--font-jetbrains-mono), "JetBrains Mono", monospace',
    fallback: '"JetBrains Mono", monospace',
    variable: "--font-jetbrains-mono",
  },
  "roboto-mono": {
    css: 'var(--font-roboto-mono), "Roboto Mono", monospace',
    fallback: '"Roboto Mono", monospace',
    variable: "--font-roboto-mono",
  },
  inconsolata: {
    css: 'var(--font-inconsolata), Inconsolata, monospace',
    fallback: "Inconsolata, monospace",
    variable: "--font-inconsolata",
  },
  iosevka: {
    css: 'var(--font-iosevka), Iosevka, monospace',
    fallback: "Iosevka, monospace",
    variable: "--font-iosevka",
  },
  ubuntu: {
    css: 'var(--font-ubuntu), Ubuntu, sans-serif',
    fallback: "Ubuntu, sans-serif",
    variable: "--font-ubuntu",
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function normalizeAppFontFamily(value: unknown): AppFontFamily {
  if (typeof value === "string" && APP_FONT_LEGACY_ALIASES[value]) {
    return APP_FONT_LEGACY_ALIASES[value];
  }
  return APP_FONT_OPTIONS.find(([font]) => font === value)?.[0] ?? DEFAULT_APP_FONT_FAMILY;
}

function appFontStack(value: unknown): (typeof APP_FONT_STACKS)[AppFontFamily] {
  return APP_FONT_STACKS[normalizeAppFontFamily(value)];
}

export function appFontCssStack(value: unknown): string {
  return appFontStack(value).css;
}

export function appCanvasFontFamily(value: unknown): string {
  const font = appFontStack(value);
  if (!font.variable || typeof document === "undefined" || typeof getComputedStyle !== "function") {
    return font.fallback;
  }
  const loadedFamily = getComputedStyle(document.documentElement)
    .getPropertyValue(font.variable)
    .trim();
  return loadedFamily ? `${loadedFamily}, ${font.fallback}` : font.fallback;
}

export function readPersistedAppFontFamily(): AppFontFamily {
  if (typeof window === "undefined") return DEFAULT_APP_FONT_FAMILY;
  try {
    const raw = window.localStorage.getItem(MAWS_WORKSPACE_KEY);
    if (!raw) return DEFAULT_APP_FONT_FAMILY;
    const persisted: unknown = JSON.parse(raw);
    const settings = isRecord(persisted) && isRecord(persisted.state)
      ? persisted.state.appSettings
      : undefined;
    return isRecord(settings)
      ? normalizeAppFontFamily(settings.fontFamily)
      : DEFAULT_APP_FONT_FAMILY;
  } catch {
    return DEFAULT_APP_FONT_FAMILY;
  }
}
