import { MAWS_APP_THEME_KEY } from "@/lib/maws/brand";

export type Theme = "dark" | "light";
export const THEME_KEY = "journal-theme-v1";

export const JOURNAL_SKINS = ["black", "classic", "gruvbox", "muted"] as const;
export type JournalSkin = (typeof JOURNAL_SKINS)[number];

export const themePreference = (value: string | null): Theme =>
  value === "light" ? "light" : "dark";

/** The chart's persisted Vela palette → the journal skin that mirrors it.
 *  Vela's `dark` palette is keyed `muted` in the journal; light has no dark
 *  skin, so it falls back to the journal's own light palette. */
export function journalSkinFromAppTheme(value: string | null): JournalSkin | undefined {
  if (value === "dark") return "muted";
  if (value === "black" || value === "classic" || value === "gruvbox") return value;
  return undefined;
}

// Runs in <head>, before the page paints. A saved light theme must not flash dark
// while React hydrates. No OS preference override: dark is the product default.
// The chart's palette (written by applyAppTheme) wins over the journal's own
// binary preference so /journal opened from the admin matches the in-chart
// journal overlay.
export const THEME_INIT_SCRIPT = `(()=>{let theme="dark";let skin="";try{theme=localStorage.getItem(${JSON.stringify(
  THEME_KEY,
)})==="light"?"light":"dark";const app=localStorage.getItem(${JSON.stringify(
  MAWS_APP_THEME_KEY,
)});if(app==="light"){theme="light"}else if(app){theme="dark";skin=app==="dark"?"muted":(${JSON.stringify(
  JOURNAL_SKINS.slice(0, 3),
)}.indexOf(app)>=0?app:"")}}catch{}const root=document.documentElement;root.classList.toggle("dark",theme==="dark");if(skin)root.dataset.journalTheme=skin;else delete root.dataset.journalTheme})();`;
