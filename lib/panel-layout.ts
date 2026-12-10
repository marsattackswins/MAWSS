/** Shared constraints for the resizable right-panel layout. */
export const RIGHT_PANEL_MIN_WIDTH = 280;
export const RIGHT_PANEL_DEFAULT_WIDTH = 360;
export const RIGHT_PANEL_MAX_WIDTH = 520;
export const RIGHT_PANEL_RESERVED_WIDTH = 164;

export function clampRightPanelWidth(value: number): number {
  return Math.round(Math.min(RIGHT_PANEL_MAX_WIDTH, Math.max(RIGHT_PANEL_MIN_WIDTH, value)));
}

export const CALENDAR_NEWS_DEFAULT_SPLIT = 0.52;
export const CALENDAR_NEWS_MIN_SPLIT = 0.22;
export const CALENDAR_NEWS_MAX_SPLIT = 0.78;
