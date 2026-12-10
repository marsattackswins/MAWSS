import type { Store } from "@/lib/store";
import {
  CALENDAR_NEWS_DEFAULT_SPLIT,
  CALENDAR_NEWS_MAX_SPLIT,
  CALENDAR_NEWS_MIN_SPLIT,
} from "@/lib/panel-layout";

export type NewsSliceState = {
  /** Calendar (top) share of the News & Calendar dock (0–1). */
  calendarNewsSplit: number;
  detailsCollapsed: boolean;
  newsCollapsed: boolean;
  performanceCollapsed: boolean;
  technicalsCollapsed: boolean;
};

export type NewsSliceActions = {
  setCalendarNewsSplit: (ratio: number) => void;
  toggleDetailsCollapsed: () => void;
  toggleNewsCollapsed: () => void;
  togglePerformanceCollapsed: () => void;
  toggleTechnicalsCollapsed: () => void;
};

export type NewsSlice = NewsSliceState & NewsSliceActions;

type RootSet = (
  partial: Partial<Store> | ((state: Store) => Partial<Store>),
) => void;
type RootGet = () => Store;

export function createNewsSlice(set: RootSet, get: RootGet): NewsSlice {
  return {
    calendarNewsSplit: CALENDAR_NEWS_DEFAULT_SPLIT,
    detailsCollapsed: false,
    newsCollapsed: false,
    performanceCollapsed: false,
    technicalsCollapsed: false,

    setCalendarNewsSplit: (ratio) =>
      set({
        calendarNewsSplit: Math.min(CALENDAR_NEWS_MAX_SPLIT, Math.max(CALENDAR_NEWS_MIN_SPLIT, ratio)),
      }),
    toggleDetailsCollapsed: () =>
      set({ detailsCollapsed: !get().detailsCollapsed }),
    toggleNewsCollapsed: () => set({ newsCollapsed: !get().newsCollapsed }),
    togglePerformanceCollapsed: () =>
      set({ performanceCollapsed: !get().performanceCollapsed }),
    toggleTechnicalsCollapsed: () =>
      set({ technicalsCollapsed: !get().technicalsCollapsed }),
  };
}

/** Guard persisted calendarNewsSplit against non-finite legacy values. */
export function normalizeNewsRehydrate(state: Store): void {
  if (
    typeof state.calendarNewsSplit !== "number" ||
    !Number.isFinite(state.calendarNewsSplit)
  ) {
    state.calendarNewsSplit = CALENDAR_NEWS_DEFAULT_SPLIT;
  }
  state.calendarNewsSplit = Math.min(
    CALENDAR_NEWS_MAX_SPLIT,
    Math.max(CALENDAR_NEWS_MIN_SPLIT, state.calendarNewsSplit),
  );
}
