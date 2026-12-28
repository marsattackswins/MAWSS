"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { MawsLogo } from "@/components/brand/MawsLogo";
import { getChart } from "@/lib/chart-registry";
import { MAWS_FULL_NAME } from "@/lib/maws/brand";
import { MAWS_JOURNAL_URL } from "@/lib/maws/journal";
import { velaThemeNameFromAppSettings } from "@/lib/app-theme";
import { useAppStore } from "@/lib/store";
import { useCommandShortcuts } from "@/lib/shortcut-bindings";
import { formatShortcut, type ShortcutChord } from "@/lib/shortcuts";
import { BookOpen, Keyboard, Settings, ShieldCheck } from "lucide-react";

/** Compact keycap chips for a menu entry. Keeps the menu narrow. */
function MenuShortcut({ chord }: { chord: ShortcutChord | null | undefined }) {
  if (!chord) return null;
  return (
    <span className="ml-auto flex shrink-0 items-center gap-[2px] pl-2">
      {formatShortcut(chord)
        .split(" + ")
        .map((key) => (
          <kbd
            key={key}
            className="rounded-[3px] border border-(--app-border) bg-(--app-elevated) px-1 py-px font-sans text-[length:var(--app-fs-9)] font-medium leading-none text-(--app-meta)"
          >
            {key}
          </kbd>
        ))}
    </span>
  );
}

/** MAWS product menu: the brand mark at the top bar's left edge opens the
 *  feature menu — journal, keyboard shortcuts, chart settings. */
export function MawsProductMenu() {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const activePaneId = useAppStore((s) => s.activePaneId);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const shortcuts = useCommandShortcuts();
  const isWhiteTheme = useAppStore((s) => ["light", "classic"].includes(velaThemeNameFromAppSettings(s.appSettings)));

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (!menuRef.current?.contains(target)) setMenuOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [menuOpen]);

  return (
    <div className="relative z-[2] shrink-0" ref={menuRef}>
      <button
        type="button"
        title={MAWS_FULL_NAME}
        aria-label={MAWS_FULL_NAME}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === "Escape") setMenuOpen(false);
        }}
        className={`flex h-[28px] w-[28px] items-center justify-center rounded-[4px] transition-colors ${
          isWhiteTheme
            ? "text-(--app-muted) hover:bg-(--app-hover) hover:text-(--app-text)"
            : "text-(--app-muted) hover:text-white"
        }`}
      >
        {/* The button owns the tooltip; suppress the nested SVG title so the browser
            cannot show a second native tooltip over the Vela-styled one. */}
        <MawsLogo size={18} mono title="" />
      </button>

      {menuOpen && (
        <div className="menu min-w-[210px]" data-dropdown-open>
          <div className="menu-row py-2">
            <Link
              href={MAWS_JOURNAL_URL}
              className="flex w-full items-center gap-2 whitespace-nowrap text-left"
              onClick={() => setMenuOpen(false)}
            >
              <BookOpen size={14} className="w-[14px] shrink-0 text-(--app-muted)" />
              <span>Trading Journal</span>
              <MenuShortcut chord={shortcuts["nav.journal"]} />
            </Link>
          </div>

          <div className="menu-row border-t border-(--app-border) py-2">
            <Link
              href="/admin"
              className="flex w-full items-center gap-2 whitespace-nowrap text-left"
              onClick={() => setMenuOpen(false)}
            >
              <ShieldCheck size={14} className="w-[14px] shrink-0 text-(--app-muted)" />
              <span>Admin Console</span>
            </Link>
          </div>

          <div className="menu-row border-t border-(--app-border) py-2">
            <button
              type="button"
              className="flex w-full items-center gap-2 whitespace-nowrap text-left"
              onClick={() => {
                setMenuOpen(false);
                setSettingsOpen(true);
              }}
            >
              <Keyboard size={14} className="w-[14px] shrink-0 text-(--app-muted)" />
              <span className="flex-1">Commands &amp; shortcuts</span>
              <MenuShortcut chord={shortcuts["settings.shortcuts"]} />
            </button>
          </div>

          <div className="menu-row border-t border-(--app-border) py-2">
            <button
              type="button"
              className="flex w-full items-center gap-2 whitespace-nowrap text-left"
              onClick={() => {
                setMenuOpen(false);
                (getChart(activePaneId)?.renderer as unknown as {
                  openSettings?: (s?: string) => void;
                }).openSettings?.();
              }}
            >
              <Settings size={14} className="w-[14px] shrink-0 text-(--app-muted)" />
              <span>Settings</span>
              <MenuShortcut chord={shortcuts["chart.settings"]} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
