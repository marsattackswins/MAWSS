"use client";

import { EconomicCalendar } from "@/components/calendar/EconomicCalendar";
import { NewsPanel } from "@/components/news/NewsPanel";
import { useAppStore } from "@/lib/store";
import { PanelResizeHandle } from "@/components/ui/PanelResizeHandle";
import {
  CALENDAR_NEWS_DEFAULT_SPLIT,
  CALENDAR_NEWS_MAX_SPLIT,
  CALENDAR_NEWS_MIN_SPLIT,
} from "@/lib/panel-layout";
import { useRef } from "react";

/** Combined Calendar + News dock with a vertical resize split (Calendar on top). */
export function NewsCalendarPanel() {
  const calendarRatio = useAppStore((s) => s.calendarNewsSplit);
  const setCalendarNewsSplit = useAppStore((s) => s.setCalendarNewsSplit);
  const rootRef = useRef<HTMLDivElement>(null);

  return (
    <div ref={rootRef} className="flex h-full min-h-0 flex-col">
      <div
        className="min-h-0 overflow-hidden"
        style={{ flex: `${calendarRatio} 1 0%` }}
      >
        <EconomicCalendar />
      </div>

      <PanelResizeHandle
        axis="vertical"
        className="border-y border-[var(--maws-border)] bg-[var(--maws-panel)] hover:bg-[var(--maws-elevated)]"
        title="Drag to resize Calendar / News"
        onResize={(delta) => {
          const el = rootRef.current;
          if (!el) return;
          const next = calendarRatio + delta / Math.max(1, el.clientHeight);
          setCalendarNewsSplit(Math.min(CALENDAR_NEWS_MAX_SPLIT, Math.max(CALENDAR_NEWS_MIN_SPLIT, next)));
        }}
        onReset={() => setCalendarNewsSplit(CALENDAR_NEWS_DEFAULT_SPLIT)}
      />

      <div
        className="min-h-0 overflow-hidden"
        style={{ flex: `${1 - calendarRatio} 1 0%` }}
      >
        <NewsPanel />
      </div>
    </div>
  );
}
