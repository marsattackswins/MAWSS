import { Inconsolata, JetBrains_Mono, Roboto_Mono, Ubuntu } from "next/font/google";
import localFont from "next/font/local";
import {
  APP_FONT_LEGACY_ALIASES,
  APP_FONT_STACKS,
  DEFAULT_APP_FONT_FAMILY,
} from "@/lib/app-fonts";
import { MAWS_WORKSPACE_KEY } from "@/lib/maws/brand";

const jetBrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-jetbrains-mono",
  display: "swap",
});
const robotoMono = Roboto_Mono({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-roboto-mono",
  display: "swap",
});
const inconsolata = Inconsolata({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-inconsolata",
  display: "swap",
});
const iosevka = localFont({
  src: [
    {
      path: "../node_modules/@fontsource/iosevka/files/iosevka-latin-400-normal.woff2",
      weight: "400",
      style: "normal",
    },
    {
      path: "../node_modules/@fontsource/iosevka/files/iosevka-latin-500-normal.woff2",
      weight: "500",
      style: "normal",
    },
    {
      path: "../node_modules/@fontsource/iosevka/files/iosevka-latin-600-normal.woff2",
      weight: "600",
      style: "normal",
    },
    {
      path: "../node_modules/@fontsource/iosevka/files/iosevka-latin-700-normal.woff2",
      weight: "700",
      style: "normal",
    },
  ],
  variable: "--font-iosevka",
  display: "swap",
});
const ubuntu = Ubuntu({
  subsets: ["latin"],
  weight: ["400", "500", "700"],
  variable: "--font-ubuntu",
  display: "swap",
});

export const appFontVariableClassName = [
  jetBrainsMono.variable,
  robotoMono.variable,
  inconsolata.variable,
  iosevka.variable,
  ubuntu.variable,
].join(" ");

const fontStacks = Object.fromEntries(
  Object.entries(APP_FONT_STACKS).map(([name, font]) => [name, font.css]),
);

export const APP_FONT_INIT_SCRIPT = `(() => {
  const key = ${JSON.stringify(MAWS_WORKSPACE_KEY)};
  const fallback = ${JSON.stringify(DEFAULT_APP_FONT_FAMILY)};
  const aliases = ${JSON.stringify(APP_FONT_LEGACY_ALIASES)};
  const stacks = ${JSON.stringify(fontStacks)};
  const applyFont = () => {
    let selected = fallback;
    try {
      const saved = localStorage.getItem(key);
      const font = saved ? JSON.parse(saved)?.state?.appSettings?.fontFamily : undefined;
      selected = aliases[font] || font || fallback;
    } catch {
      selected = fallback;
    }
    document.documentElement.style.setProperty("--app-font-family", stacks[selected] || stacks[fallback]);
  };
  applyFont();
  window.addEventListener("storage", (event) => {
    if (event.key === key) {
      applyFont();
      window.dispatchEvent(new Event("maws:app-font-change"));
    }
  });
})();`;
