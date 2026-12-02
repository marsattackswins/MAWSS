"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Moon, Sun } from "lucide-react";
import {
  THEME_KEY,
  journalSkinFromAppTheme,
  themePreference,
  type Theme,
} from "@journal/lib/theme";
import { MAWS_APP_THEME_KEY } from "@/lib/maws/brand";
import { Button } from "./ui/button";

const ThemeContext = createContext({ theme: "dark" as Theme, ready: false, toggle: () => {} });

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setTheme] = useState<Theme>("dark");
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const apply = (next: Theme) => {
    const root = document.documentElement;
    root.classList.toggle("dark", next === "dark");
    // A chart-palette skin outranks the journal's light palette, so clear it
    // when the user picks light; reapply it when they return to dark.
    if (next === "light") {
      delete root.dataset.journalTheme;
    } else {
      let appTheme: string | null = null;
      try {
        appTheme = localStorage.getItem(MAWS_APP_THEME_KEY);
      } catch {
        // Storage unavailable — no skin to restore.
      }
      const skin = journalSkinFromAppTheme(appTheme);
      if (skin) root.dataset.journalTheme = skin;
      else delete root.dataset.journalTheme;
    }
    setTheme(next);
  };
  useEffect(() => {
    // Read the pre-paint result, including its storage-unavailable fallback.
    setTheme(document.documentElement.classList.contains("dark") ? "dark" : "light");
    setReady(true);
    const sync = (event: StorageEvent) => {
      if (event.key === THEME_KEY || event.key === null) {
        apply(themePreference(event.newValue));
        setError("");
      }
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  const toggle = () => {
    const next = theme === "dark" ? "light" : "dark";
    apply(next);
    try {
      localStorage.setItem(THEME_KEY, next);
      setError("");
    } catch {
      setError("Appearance changed, but your browser could not save it for next time.");
    }
  };
  return (
    <ThemeContext.Provider value={{ theme, ready, toggle }}>
      {children}
      {error && (
        <p
          role="status"
          className="fixed bottom-4 right-4 z-50 max-w-[calc(100vw-32px)] rounded-lg border bg-popover px-4 py-3 text-sm text-popover-foreground shadow-lg"
        >
          {error}
        </p>
      )}
    </ThemeContext.Provider>
  );
}

export function ThemeToggle({ iconOnly = false }: { iconOnly?: boolean }) {
  const { theme, ready, toggle } = useContext(ThemeContext);
  const label = theme === "dark" ? "Switch to light mode" : "Switch to dark mode";
  return (
    <Button
      type="button"
      variant="ghost"
      size={iconOnly ? "icon" : "sm"}
      className={
        iconOnly
          ? "h-9 w-9 shrink-0 rounded-lg"
          : "w-full justify-start gap-2 text-muted-foreground hover:text-foreground"
      }
      disabled={!ready}
      onClick={toggle}
      aria-label={label}
      title={iconOnly ? label : undefined}
    >
      {theme === "dark" ? <Sun aria-hidden="true" /> : <Moon aria-hidden="true" />}
      {!iconOnly && (theme === "dark" ? "Light mode" : "Dark mode")}
    </Button>
  );
}
