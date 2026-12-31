import type { VelaTheme, ThemeName } from '../../../core/options';
import type { ChartConfig } from '../core/chartConfig';
import {
    chartType,
    chartTypes,
    normalizeSettingsRow,
    settingsRowValueKeys,
    settingsRowVisible,
    type ChartTypeSettingsInstance,
    type ChartTypeSettingsSection,
    type SettingsInlineControl,
    type SettingsRowDescriptor,
    type SettingsRowWhen,
    type SettingsSelectOption,
    type SettingsValueRow,
} from '../../../chart-types/registry';
import { iconAt } from '../../../core/icons';
import { TIMEZONES, tzMenuLabel, normalizeTimezone } from '../../../core/timezones';
import { closeOpenPopovers } from '../../../ui/components/popover';
import { closeWidthPopover } from '../../../ui/components/glyph-select';
import { Dialog } from '../../../ui/components/dialog';
import { overlayScrollbarCss } from '../../../ui/styles';
import {
    fieldGrid,
    fieldRow,
    fieldSection,
    fieldSeparator,
    buildFieldControl,
} from '../../../ui/components/field';
import { priceStyleIds, hasOwnCandlePaint } from '../core/chartConfig';
import { chromeHint } from '../../shared/chrome-tooltip';
import {
    filterHiddenHostRows,
    filterHiddenRows,
    hostSectionId,
    markGroupSettingsId,
    MARKS_GROUPS_SETTINGS_ID,
    MARKS_SETTINGS_ID,
    settingsIdHidden,
    settingsIdSlug,
} from './settings-visibility';
import type { MarkGroup } from '../../../core/marks/types';
import { markGroupRows } from '../../../core/marks/visibility';

/** A nested partial of `ChartConfig` — what a single control edit emits. */
type ConfigPatch = Record<string, unknown>;

/**
 * The native renderer's chart-settings dialog (item 15): a DOM overlay, opened from
 * an in-chart gear, that edits a curated slice of the serializable `ChartConfig`
 * (background, candle/grid/crosshair colors, fonts, price scale, timezone, …). Each
 * control emits a minimal nested patch via `onChange`; the renderer merges it onto
 * the live config and repaints with NO indicator re-run. A footer exposes the whole
 * config as JSON for export/import — the templating surface.
 *
 * It is renderer chrome (a positioned overlay on the chart container), kept
 * dependency-free and themed to match the chart, mirroring `InputsUI`.
 */

/** A host-contributed settings row: callback-based (the host owns the state).
 *  `heading` opens a titled group inside the tab (an in-pane section title);
 *  `color` is a swatch opening the themed picker (any CSS color, alpha included).
 *  `id` is the row's stable visibility id (defaults to the label's slug) — hiding a
 *  heading's id hides its whole group (see `settings-visibility.ts`). */
export type HostSettingsRow =
    | { kind: 'heading'; label: string; id?: string }
    | { kind: 'toggle'; label: string; get: () => boolean; set: (v: boolean) => void; id?: string }
    | { kind: 'select'; label: string; options: readonly SettingsSelectOption[]; get: () => string; set: (v: string) => void; id?: string }
    | { kind: 'color'; label: string; get: () => string; set: (v: string) => void; id?: string }
    | {
          kind: 'slider';
          label: string;
          min: number;
          max: number;
          step: number;
          get: () => number;
          set: (v: number) => void;
          /** Optional readout text (e.g. `(v) => `${v}%``). */
          format?: (v: number) => string;
          id?: string;
      };

/** A host-contributed settings tab (see `RendererControl.setSettingsSections`). */
export interface HostSettingsSection {
    title: string;
    rows: readonly HostSettingsRow[];
    /** Tab position: own tab after Symbol (default), end of the rail, rows INSIDE
     *  the Symbol tab itself (`'symbol'` — e.g. the widget's watermark toggle),
     *  rows INSIDE the built-in Scales and lines tab (`'scales'` — e.g. the host's
     *  exchange-line groups), rows INSIDE the built-in Canvas tab (`'canvas'` —
     *  e.g. the host's theme group folded in so canvas + theme settings share one
     *  tab), rows INSIDE the built-in Events tab (`'events'` — e.g. the host's
     *  event-source toggles, so marks and event sources share one tab), before the
     *  Events tab (`'before-events'` — own tab ahead of Events and sources), or at
     *  the end (`'end'`). */
    placement?: 'after-symbol' | 'end' | 'before-events' | 'symbol' | 'scales' | 'canvas' | 'events';
    /** Stable visibility id (defaults to the title's slug). Row ids scope under it. */
    id?: string;
}

const BUILTIN_STYLE_LABELS: Record<string, string> = {
    candles: 'Candles',
    bars: 'Bars',
    line: 'Line',
    area: 'Area',
    baseline: 'Baseline',
};

/** Display label for a price style: registry label, built-in name, else the raw id. */
function styleLabel(id: string): string {
    return chartType(id)?.label ?? BUILTIN_STYLE_LABELS[id] ?? id;
}

const SD_STYLE_ID = 'vela-settings-controls';
const SD_STYLE_REV = '40';

/**
 * The dialog's surface palette. It follows the STABLE chrome surface (the tokens written on
 * the chart container), not the live plot background: recoloring the plot must not repaint
 * the dialog, but switching the app between dark and light must.
 */
export const SETTINGS_SURFACE = 'var(--vela-surface)';
export const SETTINGS_BORDER = 'var(--vela-border)';
export const SETTINGS_TEXT = 'var(--vela-fg)';

/** The reference control styles (checkbox, selects/inputs, swatches, scrollbars). */
function ensureControlStyles(): void {
    if (typeof document === 'undefined') return;
    const existing = document.getElementById(SD_STYLE_ID) as HTMLStyleElement | null;
    if (existing?.dataset.rev === SD_STYLE_REV) return;
    const st = existing ?? document.createElement('style');
    st.id = SD_STYLE_ID;
    st.dataset.rev = SD_STYLE_REV;
    st.textContent = `
/* Local: the content pane scrolls but never shows a scrollbar (it took room on the
   right edge in categories such as Scales and lines). */
.vela-sd-pane{scrollbar-width:none;}
.vela-sd-pane::-webkit-scrollbar{display:none;}
/* Local: one uniform vertical rhythm when the card is compact — the gap between rows,
   between a group title and its first row, and between blocks all read the same, so no
   entry looks spaced differently from its neighbours. Added by fitToTallest so the
   tallest tab fits the chart host with no scroll. The pane padding is inline, hence
   !important; the section title loses its own top margin / bottom padding so the grid's
   row-gap alone spaces it (a section used to sit 26 px below the previous row while rows
   sat 14 px apart — that was the uneven spacing). The FIELD SEPARATOR is inert here: it
   was an invisible spacer row, so the two rows straddling it sat ~30 px apart while every
   other pair sat 10 px apart — the exact "one entry spaced differently" the compact
   rhythm exists to remove. Each group already carries its own bordered block, so the
   whitespace it added was redundant; dropping it from the grid leaves the single row-gap. */
.vela-sd-compact .vela-sd-pane{padding:10px 20px 12px !important;}
.vela-sd-compact .vela-sd-page{gap:10px;}
.vela-sd-compact .vela-settings-block{padding:8px 14px;}
.vela-sd-compact .vela-field-grid[data-variant='settings']{row-gap:10px;}
.vela-sd-compact .vela-field-grid[data-variant='settings'] .vela-field-section{margin-top:0;padding-bottom:0;}
.vela-sd-compact .vela-field-grid[data-variant='settings'] .vela-field-bool{min-height:22px;}
.vela-sd-compact .vela-field-sep{display:none;}
.vela-sd-dense .vela-sd-pane{padding:6px 20px 8px !important;}
.vela-sd-dense .vela-sd-page{gap:6px;}
.vela-sd-dense .vela-settings-block{padding:6px 12px;}
.vela-sd-dense .vela-field-grid[data-variant='settings']{row-gap:6px;}
.vela-sd-dense .vela-field-grid[data-variant='settings'] .vela-field-section{margin-top:0;padding-bottom:0;}
.vela-sd-dense .vela-field-grid[data-variant='settings'] .vela-field-bool{min-height:20px;}
.vela-sd-dense .vela-select-trigger,.vela-sd-dense .vela-num input{height:28px;font-size:13px;}
.vela-sd-dense .vela-color-field{width:22px;height:22px;}
.vela-sd-dense .vela-field-label{font-size:12px;}
.vela-sd-dense .vela-field-sep{display:none;}
.vela-sd-dense .vela-settings-block{padding:4px 12px;}
/* Local: pane rows keep their natural spacing (never stretched to fill the card);
   the card is sized to the tallest tab instead — see fitToTallest. */
.vela-sd-paneslot{flex:1 1 auto;min-height:0;}
${overlayScrollbarCss('.vela-sd-rail', 6)}
/* Tab rail / footer button / header close: base styles live HERE, not inline on the
   elements — inline declarations always beat stylesheet :hover rules, which is exactly
   what killed these hovers before. Active tab state is the .on class,
   hover fills follow the app convention (--vela-hover + --vela-fg-bright, fast transition). */
/* Header block: one find field under the title, then a row of pill tabs, then a
   hairline. The pills name the sections; the active one is filled with the accent, so
   the eye lands on it before reading the label. */
.vela-sd-head{display:flex;align-items:center;padding:0 20px 12px;}
.vela-sd-search{flex:1 1 auto;min-width:0;display:flex;align-items:center;gap:9px;height:38px;padding:0 8px 0 12px;box-sizing:border-box;background:color-mix(in srgb,var(--vela-fg) 4%,var(--vela-surface));border:1px solid var(--vela-border);border-radius:8px;transition:border-color var(--vela-dur-fast) ease,background var(--vela-dur-fast) ease;}
.vela-dialog--settings .vela-dialog-header{flex:0 0 auto;}
.vela-sd-search:focus-within{border-color:var(--vela-border-strong);background:var(--vela-surface);}
.vela-sd-search-icon{display:inline-flex;flex:none;line-height:0;color:var(--vela-fg-muted);}
.vela-sd-search input{flex:1 1 auto;min-width:0;height:100%;background:transparent;border:none;outline:none;color:var(--vela-fg);font-family:inherit;font-size:13px;}
.vela-sd-search input::placeholder{color:var(--vela-fg-muted);}
.vela-sd-search input::-webkit-search-cancel-button{display:none;}
.vela-sd-kbd{flex:none;display:inline-flex;align-items:center;height:22px;padding:0 7px;border:1px solid var(--vela-border);border-radius:5px;background:var(--vela-surface);font-family:inherit;font-size:11px;font-weight:600;letter-spacing:0.02em;color:var(--vela-fg-muted);}
/* One row, never two: the pills scroll sideways when the card is too narrow. */
.vela-sd-rail{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none;padding:8px 20px;background:color-mix(in srgb,var(--vela-fg) 2%,var(--vela-surface));border-bottom:1px solid var(--vela-border);}
.vela-sd-rail::-webkit-scrollbar{display:none;}
/* Same treatment as the symbol picker's category tabs: hover only brightens the label
   (no fill), and only the active tab wears the tint pill. Nothing scales or lifts. */
.vela-sd-tab{flex:none;display:inline-flex;align-items:center;height:30px;padding:0 14px;background:transparent;border:none;border-radius:6px;color:var(--vela-fg-muted);font-weight:500;font-size:12.5px;font-family:inherit;cursor:pointer;white-space:nowrap;transition:color 160ms ease,background 160ms ease;}
.vela-sd-tab:hover{color:var(--vela-fg-bright);}
.vela-sd-tab.on{color:var(--vela-fg-bright);font-weight:600;background:var(--app-overlay,var(--vela-hover));}
.vela-sd-empty{padding:26px 2px;color:var(--vela-fg-muted);font-size:12.5px;}
.vela-sd-btn{height:32px;padding:0 15px;font-size:12.5px;font-weight:500;color:var(--vela-fg);background:var(--vela-surface);border:1px solid var(--vela-border-strong);border-radius:8px;cursor:pointer;font-family:inherit;transition:background var(--vela-dur-fast) ease,border-color var(--vela-dur-fast) ease,color var(--vela-dur-fast) ease;}
.vela-sd-btn:hover{background:var(--vela-hover);border-color:var(--vela-border-strong);color:var(--vela-fg-bright);}
.vela-sd-btn--primary{background:var(--vela-accent);border-color:var(--vela-accent);color:var(--vela-fg-on-fill);font-weight:600;}
.vela-sd-btn--primary:hover{background:var(--vela-accent);border-color:var(--vela-accent);color:var(--vela-fg-on-fill);filter:brightness(1.12);}
.vela-sd-close{cursor:pointer;display:inline-flex;align-items:center;justify-content:center;background:transparent;border:none;color:var(--vela-fg-muted);line-height:0;width:28px;height:28px;border-radius:7px;transition:background var(--vela-dur-fast) ease,color var(--vela-dur-fast) ease;}
/* Settings-dialog toggles: a light (selected) fill with a dark tick when on, to match
   the indicator settings' white checkboxes; the accent stays off the checkboxes. */
.vela-dialog--settings .vela-switch{border-color:var(--vela-border-strong);border-radius:6px;}
.vela-dialog--settings .vela-switch:not([data-checked]){border-color:var(--vela-fg-muted);background:color-mix(in srgb,var(--vela-fg) 6%,transparent);}
.vela-dialog--settings .vela-switch:hover{border-color:var(--vela-fg-bright);}
.vela-dialog--settings .vela-switch[data-checked]{background:var(--vela-selected-bg);border-color:var(--vela-selected-bg);color:var(--vela-selected-fg);}
.vela-dialog--settings .vela-switch[data-checked]:hover{background:var(--vela-selected-bg);border-color:var(--vela-selected-bg);filter:brightness(1.08);}
/* Swatches: a hairline keeps a black or transparent colour readable on the card. */
.vela-dialog--settings .vela-color-field{border-color:color-mix(in srgb,var(--vela-fg) 20%,var(--vela-border));border-radius:6px;}
.vela-dialog--settings .vela-color-field:hover{border-color:var(--vela-fg-muted);}
/* Host slider rows: full-width row so the label never truncates and the range flexes
   inside the settings block; range input + right-aligned % readout. */
.vela-sd-slider-row{display:flex !important;align-items:center;justify-content:space-between;gap:12px;grid-column:1 / -1;}
.vela-sd-slider{flex:1 1 auto;min-width:0;max-width:200px;display:flex;align-items:center;justify-content:flex-end;gap:8px;}
.vela-sd-slider-input{flex:1 1 auto;min-width:60px;width:auto;max-width:150px;height:16px;margin:0;accent-color:var(--app-accent,var(--vela-accent));cursor:pointer;}
.vela-sd-slider-val{min-width:34px;text-align:right;font-size:12px;font-weight:600;font-variant-numeric:tabular-nums;color:var(--vela-fg);}
.vela-sd-close:hover{background:transparent;color:var(--vela-fg-bright);}
.vela-dialog--settings .vela-dialog-close:hover{background:transparent;color:var(--vela-fg-bright);}
.vela-sd-header-actions{display:inline-flex;align-items:center;gap:4px;flex:none;}
.vela-sd-icon-btn{cursor:pointer;display:inline-flex;align-items:center;justify-content:center;background:transparent;border:none;color:var(--vela-fg-muted);line-height:0;width:28px;height:28px;border-radius:7px;transition:color var(--vela-dur-fast) ease;}
.vela-sd-icon-btn:hover{background:transparent;color:var(--vela-fg-bright);}
.vela-sd-apply{display:none;cursor:pointer;align-items:center;flex:none;height:28px;padding:0 12px;border:1px solid var(--vela-border);border-radius:7px;background:#fff;color:#111;font-family:inherit;font-size:12px;font-weight:600;line-height:1;white-space:nowrap;transition:opacity var(--vela-dur-fast) ease;}
.vela-sd-apply[data-visible="true"]{display:inline-flex;}
.vela-sd-apply:hover{opacity:0.88;}
/* Rows/blocks gated away by chart-type conditions, TOC filters, or the instance strip.
   !important: the pane grid rewrites inline display ('contents') AFTER the initial
   visibility pass, so a class must win. */
.vela-sd-hide{display:none !important;}
/* Two-pane settings: each section group lives intact on one page; groups split
   across the left and right pages like an open book. */
.vela-sd-pages{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);column-gap:20px;align-items:start;}
.vela-sd-page{display:flex;flex-direction:column;gap:16px;min-width:0;}
/* Each settings group is a bordered block so its bounds are clear. */
.vela-settings-block{border:1px solid var(--vela-border);border-radius:10px;padding:14px 16px;background:color-mix(in srgb,var(--vela-fg) 2.5%,transparent);}
.vela-settings-block>.vela-field-grid{width:100%;}
.vela-settings-block .vela-field-grid>.vela-field-section:first-child{margin-top:0;}
/* Units (%, bars) live inside the number pill, so every control aligns to the right edge. */
.vela-num-unit{position:absolute;right:8px;top:50%;transform:translateY(-50%);font-size:11px;font-weight:500;line-height:1;color:var(--vela-fg-muted);pointer-events:none;}
.vela-dialog--settings .vela-num[data-unit] input{padding-right:32px;}
.vela-dialog--settings .vela-num[data-unit]:hover .vela-num-unit{display:none;}
/* Sub-entry pill (a chart-type section's subsection tab). */
.vela-sd-tab-sub{font-weight:600;font-size:12px;}
/* Find state: a row that misses the query hides; rows a group gate had hidden come
   back so a hit inside an inactive group is reachable; the group TOC steps aside and
   every group's rows show at once while filtering. */
.vela-sd-pane .vela-sd-miss,.vela-sd-rail .vela-sd-miss{display:none !important;}
.vela-sd-searching .vela-sd-toc{display:none !important;}
.vela-sd-searching .vela-sd-struct>[data-sd-rows-host]{border-left:none;padding-left:0;}
.vela-sd-searching .vela-field-row.vela-sd-hide{display:contents !important;}
.vela-sd-searching .vela-field-bool.vela-sd-hide{display:flex !important;}
.vela-sd-searching .vela-field-section.vela-sd-hide{display:block !important;}
.vela-sd-searching .vela-sd-hide.vela-sd-miss{display:none !important;}
/* Instance strip: a tab per present instance (label, ✕ on the active removable one)
   and a dashed + that turns on the next absent instance. The rule under it separates
   the strip from the instance's TOC + rows area. */
.vela-sd-itabs{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:14px 0 0;padding-bottom:12px;border-bottom:1px solid var(--vela-border);}
.vela-sd-itab{display:inline-flex;align-items:center;gap:7px;height:30px;padding:0 11px;background:transparent;border:1px solid var(--vela-border);border-radius:var(--vela-radius-md);color:var(--vela-fg-muted);font-family:inherit;font-size:var(--vela-font-size-md);font-weight:600;cursor:pointer;transition:background var(--vela-dur-fast) ease,color var(--vela-dur-fast) ease,border-color var(--vela-dur-fast) ease;}
.vela-sd-itab:hover{background:var(--vela-hover);color:var(--vela-fg-bright);}
.vela-sd-itab.on{background:var(--vela-active);color:var(--vela-fg-bright);border-color:var(--vela-border-strong);}
.vela-sd-ix{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;margin-right:-4px;border-radius:var(--vela-radius-sm);color:var(--vela-fg-muted);font-size:10px;line-height:1;}
.vela-sd-ix:hover{background:var(--vela-hover);color:var(--vela-fg-bright);}
.vela-sd-itab-add{border-style:dashed;min-width:30px;justify-content:center;padding:0;}
/* Structured pane: group TOC column + rows column, TOP-ALIGNED (the shared padding-top
   lives on the wrap, never on one column). The TOC sticks while the pane scrolls; the
   vertical rule sits on the rows column so it spans the full content height. When every
   group gates out the TOC hides and .no-toc drops the rule with it. */
.vela-sd-struct{display:flex;align-items:flex-start;padding-top:14px;}
.vela-sd-toc{position:sticky;top:0;flex:0 0 auto;min-width:104px;display:flex;flex-direction:column;gap:2px;padding:2px 14px 0 0;}
.vela-sd-struct>[data-sd-rows-host]{border-left:1px solid var(--vela-border);padding-left:18px;}
.vela-sd-struct.no-toc>[data-sd-rows-host]{border-left:none;padding-left:0;}
.vela-sd-toc-btn{text-align:left;padding:6px 10px;background:transparent;border:none;border-radius:var(--vela-radius-sm);color:var(--vela-fg-muted);font-family:inherit;font-size:12px;font-weight:600;cursor:pointer;transition:background var(--vela-dur-fast) ease,color var(--vela-dur-fast) ease;}
.vela-sd-toc-btn:hover{background:var(--vela-hover);color:var(--vela-fg-bright);}
.vela-sd-toc-btn.on{background:var(--vela-active);color:var(--vela-fg-bright);}
/* Soft-disable: a subsection's enableKey is off — rows stay visible (browseable) but
   muted and non-interactive. Applied to each row's children so it survives display:contents;
   !important beats the inline opacity on labels. */
.vela-sd-soft>*{opacity:0.4 !important;pointer-events:none !important;}
/* A mark group nested under a parent group on the Events tab: indented one step per level
   (--vela-sd-depth). The indent rides the first child (the switch) as a MARGIN — padding
   would push the switch's own tick out of its box. */
.vela-sd-nested>*:first-child{margin-left:calc(var(--vela-sd-depth,1)*24px);}
/* ── mobile presentation (.vela-sd-mobile on the scrim; structural sizes are inline in open()) ──
   The tab rail becomes a burger-opened overlay sidebar; the group TOC becomes a sticky
   row of horizontally scrollable tabs; the instance strip scrolls instead of wrapping;
   controls grow to touch size and labels may wrap (the grid gives them a flexible track). */
.vela-sd-mobile .vela-sd-head{padding:0 16px 12px;}
.vela-sd-mobile .vela-sd-rail{padding:8px 1px;flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none;}
.vela-sd-mobile .vela-sd-rail::-webkit-scrollbar{display:none;}
.vela-sd-mobile .vela-sd-tab{height:34px;padding:0 15px;font-size:13px;}
.vela-sd-mobile .vela-sd-struct{flex-direction:column;padding-top:8px;}
.vela-sd-mobile .vela-sd-toc{position:sticky;top:0;z-index:1;background:var(--vela-surface);flex-direction:row;overflow-x:auto;scrollbar-width:none;min-width:0;width:100%;box-sizing:border-box;gap:4px;padding:2px 0 8px;}
.vela-sd-mobile .vela-sd-toc::-webkit-scrollbar{display:none;}
.vela-sd-mobile .vela-sd-toc-btn{flex:none;padding:8px 12px;font-size:13px;}
.vela-sd-mobile .vela-sd-struct>[data-sd-rows-host]{border-left:none;padding-left:0;width:100%;}
.vela-sd-mobile .vela-sd-itabs{flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none;}
.vela-sd-mobile .vela-sd-itabs::-webkit-scrollbar{display:none;}
.vela-sd-mobile .vela-sd-itab{height:36px;flex:none;}
.vela-sd-mobile .vela-switch{width:22px;height:22px;}
.vela-sd-mobile .vela-select-trigger,.vela-sd-mobile .vela-num input,.vela-sd-mobile .vela-width-field{height:34px;}
.vela-sd-mobile .vela-sd-close{width:40px;height:40px;}
.vela-sd-mobile .vela-sd-icon-btn{width:40px;height:40px;}
.vela-sd-mobile .vela-sd-btn{height:38px;}
.vela-sd-mobile .vela-sd-row span,.vela-sd-mobile .vela-sd-bool span,.vela-sd-mobile .vela-field-label{white-space:normal !important;}
/* The wrap rule above is for ROW LABELS only: a select's closed value must keep its
   single-line ellipsis, or a long option wraps to several lines inside the 34px
   trigger and spills over the rows around it. Three classes so it outranks the
   two-classes-plus-element selector above. The kit's fixed 100px column is a desktop
   alignment device; on mobile the trigger hugs its value instead (the grid's control
   column is max-content), capped so a long option still ellipsizes before the label. */
.vela-sd-mobile .vela-select-trigger .vela-select-label{white-space:nowrap !important;}
.vela-sd-mobile .vela-select:not([data-fill]){width:auto;min-width:100px;max-width:min(220px,55vw);}`;
    if (!existing) document.head.appendChild(st);
}

function cloneJson<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

function mergePatch(target: Record<string, unknown>, patch: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(patch)) {
        if (
            value !== null &&
            typeof value === 'object' &&
            !Array.isArray(value) &&
            target[key] !== null &&
            typeof target[key] === 'object' &&
            !Array.isArray(target[key])
        ) {
            mergePatch(target[key] as Record<string, unknown>, value as Record<string, unknown>);
        } else {
            target[key] = value;
        }
    }
}

export class SettingsDialog {
    private root: HTMLElement | null = null;
    private ui: Dialog | null = null;
    private onChange: ((patch: ConfigPatch) => void) | null = null;
    private onImport: ((json: unknown) => void) | null = null;
    private onReset: (() => void) | null = null;
    /** True when the live settings differ from the open/last-applied snapshot; shows Apply. */
    private dirty = false;
    private baselineSnapshot: string | null = null;
    private applyBtn: HTMLButtonElement | null = null;
    private config: ChartConfig | null = null;
    private syncTypeTabs: ((style: string) => void) | null = null;
    private hostSections: HostSettingsSection[] = [];
    /** The timeline-mark groups (defined + named by marks) — one checkbox each on the Events tab. */
    private markGroups: MarkGroup[] = [];
    /** A group's OWN switch (what its checkbox shows) — a child under an off parent keeps its own state. */
    private markGroupOwnVisible: (id: string) => boolean = () => true;
    private markGroupVisible: (id: string) => boolean = () => true;
    /** The Canvas → Theme row: current app theme + where a pick is raised. The row is a
     *  host callback, NOT a config patch — the app theme stays out of the persisted
     *  `ChartConfig`, so exported templates never carry it. */
    private themeControl: { current: ThemeName; onSelect: (name: ThemeName) => void } | null = null;
    /** The built tabs, by title — how `showSection` reaches a pane while the dialog is open. */
    private tabs: Array<{ title: string; show: () => void }> = [];
    private hintTips: Array<() => void> = []; // ⓘ tooltip disposers of the open build (see hint)
    /** Active instance-strip tab per chart type — remembered across dialog rebuilds. */
    private readonly typeActiveInstance = new Map<string, number>();
    /** Active TOC group per structured pane (`<typeId>/<pane>` → group label). */
    private readonly typeActiveGroup = new Map<string, string>();
    /** The tab currently shown, so a theme change (which rebuilds) lands back on it. */
    private activeSection: string | null = null;
    /** Mobile chrome: fullscreen card, scrolling pill row, TOC as top tabs. */
    private mobileLayout = false;
    /** ⌘K / Ctrl+K focus shortcut of the OPEN dialog's find field (null while closed). */
    private searchKeyHandler: ((e: KeyboardEvent) => void) | null = null;
    /** Re-fits the card when the host (chart workspace) resizes while the dialog is open. */
    private sizeObserver: ResizeObserver | null = null;

    /** The visibility policy: setting ids hidden by the host (subtree semantics). */
    private hiddenSettings: ReadonlySet<string> = new Set();

    /** Host-app sections (e.g. the widget's Status line tab) — rebuilds an open dialog in place. */
    setHostSections(sections: HostSettingsSection[]): void {
        this.hostSections = sections;
        this.rebuildIfLive();
    }

    /** Rebuild an OPEN dialog's content in place — the shell (scrim, positioner,
     *  header, drag state) stays mounted, so there is no close/open flash: only the
     *  tab rail and panes rebuild, landing back on the current tab. Host-section
     *  refreshes (e.g. the MAWS "Advanced" toggle adding/removing color rows) run on
     *  every such change while the dialog is open; a full reopen made the panel blink.
     *  No-op while closed (open() renders the stored sections anyway). */
    private rebuildIfLive(): void {
        if (!this.ui || !this.config) return;
        this.refresh(this.config);
    }

    /** The timeline-mark groups and their current visibility — the Events tab's rows on next open. */
    setMarkGroups(groups: MarkGroup[], visible: (id: string) => boolean, ownVisible: (id: string) => boolean = visible): void {
        this.markGroupOwnVisible = ownVisible;
        this.markGroups = groups;
        this.markGroupVisible = visible;
    }

    /** Replace the visibility policy — an open dialog rebuilds in place to honor it. */
    setHiddenSettings(ids: readonly string[]): void {
        const next = new Set(ids);
        const same = next.size === this.hiddenSettings.size && [...next].every((id) => this.hiddenSettings.has(id));
        this.hiddenSettings = next;
        if (!same) this.reopenIfLive();
    }

    /** Configure the Canvas → Theme row (see {@link themeControl}); null hides the row. */
    setThemeControl(current: ThemeName, onSelect: (name: ThemeName) => void): void {
        this.themeControl = {
            current,
            onSelect: (name) => {
                onSelect(name);
                this.updateDirty();
            },
        };
    }

    /** Refresh the stored config snapshot — a theme swap re-bases layout values while the
     *  dialog is open, and the rebuilt controls must show the live ones, not the open-time
     *  snapshot. */
    refreshConfig(config: ChartConfig): void {
        if (this.config) this.config = cloneJson(config);
    }

    constructor(
        private readonly container: HTMLElement,
        private theme: VelaTheme,
    ) {
        if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
    }

    setTheme(theme: VelaTheme): void {
        this.theme = theme;
        this.reopenIfLive();
    }

    /** The host shell's chrome size class — mobile presents the dialog fullscreen with
     *  the tab rail behind a burger sidebar and the TOC as top tabs. An open dialog
     *  re-presents in place, on the same tab. */
    setLayoutMode(mode: 'mobile' | 'desktop'): void {
        const mobile = mode === 'mobile';
        if (mobile === this.mobileLayout) return;
        this.mobileLayout = mobile;
        this.reopenIfLive();
    }

    /** Rebuild an open dialog in place (theme swap, layout-mode flip) on the same tab. */
    private reopenIfLive(): void {
        if (!this.root) return;
        const cfg = this.config;
        const oc = this.onChange;
        const oi = this.onImport;
        const orst = this.onReset;
        const section = this.activeSection;
        this.close();
        if (cfg && oc) this.open(cfg, oc, oi ?? undefined, orst ?? undefined, section ?? undefined);
    }

    isOpen(): boolean {
        return this.root !== null;
    }

    /** Toggle the dialog; `config` is the current resolved config to seed controls.
     *  `section` selects the tab to land on (a tab title; unknown ones fall back to the first). */
    toggle(config: ChartConfig, onChange: (patch: ConfigPatch) => void, onImport?: (json: unknown) => void, onReset?: () => void, section?: string): void {
        if (this.root) this.close();
        else this.open(config, onChange, onImport, onReset, section);
    }

    /** Switch an already-open dialog to a tab by title — no-op when closed or unknown. */
    showSection(section: string): void {
        this.tabs.find((t) => t.title.toLowerCase() === section.toLowerCase())?.show();
    }

    open(config: ChartConfig, onChange: (patch: ConfigPatch) => void, onImport?: (json: unknown) => void, onReset?: () => void, section?: string): void {
        this.close();
        this.config = cloneJson(config);
        this.onChange = onChange;
        this.onImport = onImport ?? null;
        this.onReset = onReset ?? null;

        // Scrim + centered box — the reference settings-dialog shell (centred in its
        // host, same default centre as the command center and indicators panels,
        // left tab rail, scrollable pane, footer). Section markers emitted by `section()`
        // are post-processed into tabs below. The scrim stays TRANSPARENT: the chart must
        // remain fully readable while its settings are edited live; the scrim only exists
        // to catch the click-outside-to-close.
        ensureControlStyles();
        const mobile = this.mobileLayout;
        const ui = new Dialog({
            host: this.container,
            title: 'Settings',
            // Non-modal: a live-edit dialog must leave the page interactive — a modal
            // machine locks pointer events on the whole body, killing the chart, the
            // legend, and the body-portaled popovers (color picker, select lists).
            modal: false,
            contained: true,
            align: 'center',
            draggable: !mobile,
            flush: true,
            className: 'vela-dialog--settings',
            closeOnBackdrop: true,
            // A close signal may only close ITS OWN dialog: the machine reports the exit
            // asynchronously, so a close-then-reopen in one tick would otherwise see the
            // old instance's signal tear down the freshly opened one.
            onOpenChange: (open) => { if (!open && this.ui === ui) this.close(); },
        });
        if (mobile) ui.positioner.classList.add('vela-sd-mobile');

        this.root = ui.positioner;
        this.ui = ui;
        // Header actions: Apply (only after a change) and an icon-only Reset, both
        // before the close button. The old footer with Reset + Done is gone.
        const dialogHeader = ui.panel.querySelector('.vela-dialog-header');
        const closeBtn = dialogHeader?.querySelector('.vela-dialog-close') ?? null;
        const actions = document.createElement('div');
        actions.className = 'vela-sd-header-actions';
        const applyBtn = document.createElement('button');
        applyBtn.type = 'button';
        applyBtn.className = 'vela-sd-apply';
        applyBtn.textContent = 'Apply';
        applyBtn.title = 'Apply changes';
        applyBtn.dataset.visible = 'false';
        applyBtn.addEventListener('click', () => {
            this.baselineSnapshot = this.captureSnapshot();
            this.dirty = false;
            this.syncApplyButton();
            // The edits are already live, so applying commits the new baseline and
            // dismisses the panel — no separate Done step afterwards.
            this.close();
        });
        const resetBtn = document.createElement('button');
        resetBtn.type = 'button';
        resetBtn.className = 'vela-sd-icon-btn vela-sd-reset';
        resetBtn.title = 'Reset defaults';
        resetBtn.setAttribute('aria-label', 'Reset settings to defaults');
        resetBtn.innerHTML = iconAt('reset', 15);
        resetBtn.addEventListener('click', () => {
            this.onReset?.();
            this.updateDirty();
        });
        actions.append(applyBtn, resetBtn);
        if (dialogHeader && closeBtn) dialogHeader.insertBefore(actions, closeBtn);
        else if (dialogHeader) dialogHeader.append(actions);
        this.applyBtn = applyBtn;
        this.baselineSnapshot = this.captureSnapshot();
        this.dirty = false;
        this.syncApplyButton();
        const panes = this.buildContent(ui, config, section, mobile);
        ui.show();
        // Size the card to the full pill strip, fixed in px so hiding pills while
        // searching cannot resize the dialog. The host (chart workspace) bounds it so
        // the header actions and close button never clip at the host edges.
        const fitToRail = (): void => {
            if (this.ui !== ui) return;
            const rail = ui.panel.querySelector<HTMLElement>('.vela-sd-rail');
            if (!rail) return;
            const tabs = [...rail.children].filter(
                (el) => getComputedStyle(el).display !== 'none',
            ) as HTMLElement[];
            if (tabs.length === 0) return;
            // Measure the tabs' natural summed width + gaps + rail padding + panel border
            // (not first.left..last.right, because justify-content:space-between stretches
            // the tabs across whatever width the panel currently has). Keep at least 680px
            // so the two-column pages have comfortable breathing room.
            const railStyle = getComputedStyle(rail);
            const panelStyle = getComputedStyle(ui.panel);
            const padLeft = parseFloat(railStyle.paddingLeft) || 0;
            const padRight = parseFloat(railStyle.paddingRight) || 0;
            const gap = parseFloat(railStyle.columnGap || railStyle.gap) || 0;
            const borderX =
                (parseFloat(panelStyle.borderLeftWidth) || 0) +
                (parseFloat(panelStyle.borderRightWidth) || 0);
            const tabsWidth = tabs.reduce((sum, el) => sum + el.getBoundingClientRect().width, 0)
                + gap * Math.max(0, tabs.length - 1);
            let needed = Math.max(680, Math.ceil(tabsWidth + padLeft + padRight + borderX));
            const hostW = Math.floor(this.container.clientWidth || 0);
            const maxW = hostW > 0 ? Math.max(280, hostW - 16) : 0;
            if (maxW > 0) {
                ui.panel.style.minWidth = '0px';
                ui.panel.style.maxWidth = `${maxW}px`;
                needed = Math.min(needed, maxW);
            }
            ui.panel.style.width = `${needed}px`;
            // If the browser was still holding a narrower clamp, grow by the exact overflow.
            const last = tabs[tabs.length - 1]!.getBoundingClientRect();
            const over = last.right - (rail.getBoundingClientRect().right - padRight);
            if (over > 0.5) {
                needed += Math.ceil(over) + 1;
                if (maxW > 0) needed = Math.min(needed, maxW);
                ui.panel.style.width = `${needed}px`;
            }
        };
        // Size the card to the TALLEST tab's natural content height — every pane is
        // measured by showing it alone with the card at `height:auto` — then lock it so
        // no tab's rows are stretched to fill and switching tabs or searching never
        // resizes the card. Only the pane scrolls, capped at the host height (not the
        // window: the contained dialog is centered in the chart workspace). Measured via
        // offsetHeight (not getBoundingClientRect) so the open animation's transform
        // scale cannot skew the number.
        const fitToTallest = (): void => {
            if (this.ui !== ui) return;
            ui.panel.classList.add('vela-sd-compact');
            ui.panel.classList.remove('vela-sd-dense');
            const hostH = Math.floor(this.container.clientHeight || 0);
            const viewportMax = hostH > 0
                ? Math.max(120, hostH - 16)
                : Math.max(240, Math.floor(window.innerHeight - 24));
            let target = mobile ? viewportMax : Math.min(620, viewportMax);
            if (!mobile) {
                const slots = [...ui.body.querySelectorAll<HTMLElement>('.vela-sd-paneslot')];
                const prevDisplays = slots.map((s) => s.style.display);
                ui.panel.style.height = 'auto';
                let tallest = 0;
                for (const slot of slots) {
                    for (const s of slots) s.style.display = s === slot ? 'block' : 'none';
                    tallest = Math.max(tallest, ui.panel.offsetHeight);
                }
                slots.forEach((s, i) => { s.style.display = prevDisplays[i]!; });
                if (tallest > 0) target = Math.min(Math.max(320, tallest), viewportMax);
            }
            ui.panel.style.height = `${target}px`;
            ui.panel.style.maxHeight = `${viewportMax}px`;
        };
        requestAnimationFrame(() => requestAnimationFrame(() => {
            if (!mobile) fitToRail();
            fitToTallest();
        }));
        // The card is pinned to the chart workspace; re-fit it when that host changes
        // size (side panel toggle, splitter drag, window resize) while it is open.
        if (typeof ResizeObserver !== 'undefined') {
            const ro = new ResizeObserver(() => {
                if (this.ui !== ui) return;
                if (!mobile) fitToRail();
                fitToTallest();
            });
            ro.observe(this.container);
            this.sizeObserver = ro;
        }
        // Web fonts can load after the first frames and widen the pills; re-fit once
        // they are ready so the category strip never clips or overhangs.
        if (!mobile && typeof document !== 'undefined' && document.fonts?.ready) {
            void document.fonts.ready.then(() => {
                if (this.ui !== ui) return;
                fitToRail();
                fitToTallest();
            });
        }
        this.layoutPanes(panes);
    }

    /**
     * Re-seed every control of an OPEN dialog from `config`, in place: the shell stays
     * (no close/open transition), only the tab rail and panes rebuild, landing back on
     * the current tab. The reset path — the restored values must show without the
     * dialog re-entering. No-op while closed.
     */
    refresh(config: ChartConfig): void {
        const ui = this.ui;
        if (!ui) return;
        closeOpenPopovers();
        closeWidthPopover();
        if (this.searchKeyHandler) document.removeEventListener('keydown', this.searchKeyHandler);
        this.searchKeyHandler = null;
        for (const dispose of this.hintTips) dispose();
        this.hintTips = [];
        this.config = cloneJson(config);
        // Keep the pane's scroll offset across the rebuild — a host-sections refresh
        // (Advanced toggle) would otherwise yank the view back to the top mid-read.
        const prevScroll = ui.body.querySelector('.vela-sd-pane')?.scrollTop ?? 0;
        // buildContent inserts the find field into the header; drop the previous one
        // so an in-place refresh never stacks a second search bar beside it.
        for (const old of [...ui.panel.querySelectorAll('.vela-sd-search')]) old.remove();
        ui.body.replaceChildren();
        this.layoutPanes(this.buildContent(ui, config, this.activeSection ?? undefined, this.mobileLayout));
        const pane = ui.body.querySelector('.vela-sd-pane');
        if (pane) pane.scrollTop = prevScroll;
        this.updateDirty();
    }

    /** Structured chart-type panes (instance strip / group TOC) own their layout and
     *  tag their rows hosts instead; each host gets its own field grid. Runs on a SHOWN
     *  dialog — the grids measure their labels. */
    private layoutPanes(panes: readonly HTMLElement[]): void {
        for (const el of panes) {
            const hosts = [...el.querySelectorAll('[data-sd-rows-host]')] as HTMLElement[];
            if (hosts.length === 0) {
                this.layoutSettingsGrids(el);
                continue;
            }
            for (const h of hosts) this.layoutSettingsGrids(h);
        }
    }

    /**
     * Build the tab rail + one pane per section into `ui.body` (the linear `body` of
     * section markers and rows is split afterwards), select `section` (the active
     * style's own tab when none is asked for), and return the pane elements for
     * {@link layoutPanes}.
     */
    private buildContent(ui: Dialog, config: ChartConfig, section: string | undefined, mobile: boolean): HTMLElement[] {
        const body = document.createElement('div');
        body.style.cssText = 'display:flex;flex-direction:column;gap:0;';

        // Stamp an element with its visibility id (`settings-visibility.ts`) — the
        // hidden-policy pass below removes stamped elements before the pane split.
        // Keep the literals in sync with BUILTIN_SETTINGS_IDS.
        const sid = (el: HTMLElement, id: string): HTMLElement => {
            el.dataset.sdId = id;
            return el;
        };

        // ══ SYMBOL — chart type + per-style cosmetics + time zone (the reference tab) ══
        body.append(sid(this.section('Symbol'), 'symbol'));
        body.append(sid(this.sectionTitle('Chart type'), 'symbol.type'));
        const groups: Partial<Record<string, HTMLElement>> = {};
        const showActive = (style: string): void => {
            const active = style === 'heikinashi' ? 'candles' : style; // heikin-ashi is candle-drawn
            // Gate via the !important class, not inline display: the field-grid pass
            // rewrites every group's display to 'contents' AFTER this visibility pass.
            for (const key of priceStyleIds()) {
                groups[key]?.classList.toggle('vela-sd-hide', key !== active);
            }
        };
        body.append(
            sid(this.selectRowLabeled('Type', config.series.style, priceStyleIds().map((id) => [id, styleLabel(id)] as const), (v) => {
                this.emit({ series: { style: v } });
                showActive(v);
                this.syncTypeTabs?.(v);
            }), 'symbol.type'),
        );
        // Candles — the reference compact rows: one toggle + an up/down swatch pair each.
        const candles = sid(this.group(), 'symbol.style.candles');
        candles.append(this.sectionTitle('Candles'));
        candles.append(sid(this.toggleRow('Body', config.candles.bodyVisible, (v) => this.emit({ candles: { bodyVisible: v } }), [
            this.swatch(config.candles.upColor, (v) => this.emit({ candles: { upColor: v } })),
            this.swatch(config.candles.downColor, (v) => this.emit({ candles: { downColor: v } })),
        ]), 'symbol.style.candles.body'));
        candles.append(sid(this.toggleRow('Borders', config.candles.borderVisible, (v) => this.emit({ candles: { borderVisible: v } }), [
            this.swatch(config.candles.borderUpColor, (v) => this.emit({ candles: { borderUpColor: v } })),
            this.swatch(config.candles.borderDownColor, (v) => this.emit({ candles: { borderDownColor: v } })),
        ]), 'symbol.style.candles.borders'));
        candles.append(sid(this.toggleRow('Wick', config.candles.wickVisible, (v) => this.emit({ candles: { wickVisible: v } }), [
            this.swatch(config.candles.wickUpColor, (v) => this.emit({ candles: { wickUpColor: v } })),
            this.swatch(config.candles.wickDownColor, (v) => this.emit({ candles: { wickDownColor: v } })),
        ]), 'symbol.style.candles.wick'));
        candles.append(sid(this.numberRow('Spacing', config.series.spacing, 0.1, 10, 0.1, (v) => this.emit({ series: { spacing: v } })), 'symbol.style.candles.spacing'));
        groups.candles = candles;
        body.append(candles);

        const bars = sid(this.group(), 'symbol.style.bars');
        bars.append(this.sectionTitle('Bars'));
        bars.append(sid(this.colorRow('Color Up', config.bars.upColor, (v) => this.emit({ bars: { upColor: v } })), 'symbol.style.bars.up-color'));
        bars.append(sid(this.colorRow('Color Down', config.bars.downColor, (v) => this.emit({ bars: { downColor: v } })), 'symbol.style.bars.down-color'));
        bars.append(sid(this.numberRow('Spacing', config.series.spacing, 0.1, 10, 0.1, (v) => this.emit({ series: { spacing: v } })), 'symbol.style.bars.spacing'));
        groups.bars = bars;
        body.append(bars);

        const line = sid(this.group(), 'symbol.style.line');
        line.append(this.sectionTitle('Line'));
        line.append(sid(this.colorRow('Color', config.line.color, (v) => this.emit({ line: { color: v } })), 'symbol.style.line.color'));
        line.append(sid(this.numberRow('Width', config.line.width, 1, 10, 1, (v) => this.emit({ line: { width: v } })), 'symbol.style.line.width'));
        groups.line = line;
        body.append(line);

        const area = sid(this.group(), 'symbol.style.area');
        area.append(this.sectionTitle('Area'));
        area.append(sid(this.colorRow('Line color', config.area.lineColor, (v) => this.emit({ area: { lineColor: v } })), 'symbol.style.area.line-color'));
        area.append(sid(this.numberRow('Width', config.area.width, 1, 10, 1, (v) => this.emit({ area: { width: v } })), 'symbol.style.area.width'));
        area.append(sid(this.colorRow('Top fill', config.area.topColor, (v) => this.emit({ area: { topColor: v } })), 'symbol.style.area.top-fill'));
        area.append(sid(this.colorRow('Bottom fill', config.area.bottomColor, (v) => this.emit({ area: { bottomColor: v } })), 'symbol.style.area.bottom-fill'));
        groups.area = area;
        body.append(area);

        const baseline = sid(this.group(), 'symbol.style.baseline');
        baseline.append(this.sectionTitle('Baseline'));
        baseline.append(sid(this.rowWith('Top line', [this.swatch(config.baseline.topLineColor, (v) => this.emit({ baseline: { topLineColor: v } }))]), 'symbol.style.baseline.top-line'));
        baseline.append(sid(this.rowWith('Bottom line', [this.swatch(config.baseline.bottomLineColor, (v) => this.emit({ baseline: { bottomLineColor: v } }))]), 'symbol.style.baseline.bottom-line'));
        baseline.append(sid(this.rowWith('Fill top area', [
            this.swatch(config.baseline.topFillColor, (v) => this.emit({ baseline: { topFillColor: v } })),
            this.swatch(config.baseline.topFillColor2, (v) => this.emit({ baseline: { topFillColor2: v } })),
        ]), 'symbol.style.baseline.fill-top'));
        baseline.append(sid(this.rowWith('Fill bottom area', [
            this.swatch(config.baseline.bottomFillColor2, (v) => this.emit({ baseline: { bottomFillColor2: v } })),
            this.swatch(config.baseline.bottomFillColor, (v) => this.emit({ baseline: { bottomFillColor: v } })),
        ]), 'symbol.style.baseline.fill-bottom'));
        baseline.append(sid(this.numberRow('Base level %', config.baseline.baselineLevel, 0, 100, 1, (v) => this.emit({ baseline: { baselineLevel: v } })), 'symbol.style.baseline.base-level'));
        baseline.append(sid(this.numberRow('Width', config.baseline.width, 1, 10, 1, (v) => this.emit({ baseline: { width: v } })), 'symbol.style.baseline.width'));
        groups.baseline = baseline;
        body.append(baseline);

        // Candle-based PLUGIN styles (an order-flow type keeps candles under its layer):
        // the same candle rows, but stored in the type's OWN bag (chartTypes.<id>.candle*)
        // so edits style THAT type's candles without touching the shared candles block the
        // candles/heikin-ashi styles paint with. Unset keys inherit the shared values.
        for (const def of chartTypes()) {
            if (!hasOwnCandlePaint(def.id)) continue;
            const bag = config.chartTypes[def.id] ?? {};
            const colorOf = (key: string, shared: string): string => (typeof bag[key] === 'string' && bag[key] !== '' ? bag[key] as string : shared);
            const boolOf = (key: string, shared: boolean): boolean => (typeof bag[key] === 'boolean' ? bag[key] as boolean : shared);
            const g = sid(this.group(), `symbol.style.${def.id}`);
            g.append(this.sectionTitle('Candles'));
            g.append(sid(this.toggleRow('Body', boolOf('candleBodyVisible', config.candles.bodyVisible), (v) => this.emitType(def.id, 'candleBodyVisible', v), [
                this.swatch(colorOf('candleUpColor', config.candles.upColor), (v) => this.emitType(def.id, 'candleUpColor', v)),
                this.swatch(colorOf('candleDownColor', config.candles.downColor), (v) => this.emitType(def.id, 'candleDownColor', v)),
            ]), `symbol.style.${def.id}.body`));
            g.append(sid(this.toggleRow('Borders', boolOf('candleBorderVisible', config.candles.borderVisible), (v) => this.emitType(def.id, 'candleBorderVisible', v), [
                this.swatch(colorOf('candleBorderUpColor', config.candles.borderUpColor), (v) => this.emitType(def.id, 'candleBorderUpColor', v)),
                this.swatch(colorOf('candleBorderDownColor', config.candles.borderDownColor), (v) => this.emitType(def.id, 'candleBorderDownColor', v)),
            ]), `symbol.style.${def.id}.borders`));
            g.append(sid(this.toggleRow('Wick', boolOf('candleWickVisible', config.candles.wickVisible), (v) => this.emitType(def.id, 'candleWickVisible', v), [
                this.swatch(colorOf('candleWickUpColor', config.candles.wickUpColor), (v) => this.emitType(def.id, 'candleWickUpColor', v)),
                this.swatch(colorOf('candleWickDownColor', config.candles.wickDownColor), (v) => this.emitType(def.id, 'candleWickDownColor', v)),
            ]), `symbol.style.${def.id}.wick`));
            g.append(sid(this.numberRow('Spacing', config.series.spacing, 0.1, 10, 0.1, (v) => this.emit({ series: { spacing: v } })), `symbol.style.${def.id}.spacing`));
            groups[def.id] = g;
            body.append(g);
        }
        showActive(config.series.style);

        // Style-independent (every motion applies to every price style), so it gets its own
        // group. On/off switches only — the durations stay the host's.
        body.append(sid(this.sectionTitle('Animation'), 'symbol.animation'));
        body.append(sid(this.boolRow(
            'Animate zoom',
            config.animations.zoom,
            (v) => this.emit({ animations: { zoom: v } }),
            this.hint('Glide the chart to each zoom step instead of jumping.'),
        ), 'symbol.animation.zoom'));
        body.append(sid(this.boolRow(
            'Pan momentum',
            config.animations.pan,
            (v) => this.emit({ animations: { pan: v } }),
            this.hint('Keep gliding briefly after a drag release, and ease scroll-to-latest and keyboard pans.'),
        ), 'symbol.animation.pan'));
        body.append(sid(this.boolRow(
            'Animate price scale',
            config.animations.autoscale,
            (v) => this.emit({ animations: { autoscale: v } }),
            this.hint('Glide the price scale to its new range while zooming or panning.'),
        ), 'symbol.animation.autoscale'));
        body.append(sid(this.boolRow(
            'Animate price changes',
            config.priceScale.animateLastPrice,
            (v) => this.emit({ priceScale: { animateLastPrice: v } }),
            this.hint('Glide the live bar to each new price instead of snapping.'),
        ), 'symbol.animation.price-changes'));
        body.append(sid(this.boolRow(
            'Reveal on load',
            config.animations.intro,
            (v) => this.emit({ animations: { intro: v } }),
            this.hint('Draw the candles in when a chart first loads. Takes effect on the next load.'),
        ), 'symbol.animation.intro'));

        body.append(sid(this.sectionTitle('Time zone'), 'symbol.timezone'));
        body.append(sid(this.selectRowLabeled('Time zone', normalizeTimezone(config.timeScale.timezone), timezoneOptions(config.timeScale.timezone), (v) => this.emit({ timeScale: { timezone: v } })), 'symbol.timezone'));

        // ══ HOST SECTIONS — tabs contributed by the embedding app (widget Status line…) ══
        const renderHostSections = (placement: 'after-symbol' | 'end' | 'before-events' | 'symbol' | 'scales' | 'canvas' | 'events'): void => {
            for (const hs of this.hostSections) {
                if ((hs.placement ?? 'after-symbol') !== placement) continue;
                // The visibility policy filters at the DESCRIPTOR level: a hidden
                // section (or one whose rows are all hidden) never renders, hidden
                // rows drop out, a hidden heading takes its group with it.
                const scope = hostSectionId(hs);
                if (settingsIdHidden(scope, this.hiddenSettings)) continue;
                const rows = filterHiddenHostRows(hs.rows, scope, this.hiddenSettings);
                if (rows.length === 0) continue;
                // 'symbol' / 'scales' / 'canvas' / 'events' inline rows into the CURRENT pane (a section title, no tab).
                body.append(placement === 'symbol' || placement === 'scales' || placement === 'canvas' || placement === 'events' ? this.sectionTitle(hs.title) : this.section(hs.title));
                for (const hr of rows) {
                    if (hr.kind === 'heading') body.append(this.sectionTitle(hr.label));
                    else if (hr.kind === 'toggle') body.append(this.boolRow(hr.label, hr.get(), (v) => { hr.set(v); this.updateDirty(); }));
                    else if (hr.kind === 'color') body.append(this.colorRow(hr.label, hr.get(), (v) => { hr.set(v); this.updateDirty(); }));
                    else if (hr.kind === 'slider') body.append(this.sliderRow(hr.label, hr.get(), hr.min, hr.max, hr.step, (v) => { hr.set(v); this.updateDirty(); }, hr.format));
                    else body.append(this.selectRowLabeled(hr.label, hr.get(), normalizeSelectOptions(hr.options), (v) => { hr.set(v); this.updateDirty(); }));
                }
            }
        };
        // ══ CHART-TYPE SDK SECTIONS — each registered type's declarative settings tab.
        //    visibility 'active' (default) shows the tab only while the style is active;
        //    'always' keeps it visible. Values persist under config.chartTypes[<id>] and
        //    are pushed to the `<id>-settings` channel by the renderer's applyConfig.
        //    placement 'after-symbol' puts the tab (and its subsections) right under
        //    Symbol; 'end' (default) keeps the historical position after the built-ins.
        const renderChartTypeSections = (placement: 'after-symbol' | 'end'): void => {
            for (const def of chartTypes()) {
                const typeSettings = def.settings;
                if (!typeSettings) continue;
                if ((typeSettings.placement ?? 'end') !== placement) continue;
                if (settingsIdHidden(`type:${def.id}`, this.hiddenSettings)) continue;
                this.chartTypeSection(def.id, typeSettings, config, body);
            }
        };

        // 'symbol' rows FIRST — they must land before any host TAB marker, or the
        // split walker files them into that tab's pane instead of Symbol's.
        // Chart-type 'after-symbol' tabs precede host ones: an active style's own tab
        // sits DIRECTLY under Symbol.
        renderHostSections('symbol');
        renderChartTypeSections('after-symbol');
        renderHostSections('after-symbol');

        // ══ SCALES AND LINES — price scale + crosshair (the reference tab) ══
        body.append(sid(this.section('Scales and lines'), 'scales'));
        body.append(sid(this.sectionTitle('Price scale'), 'scales.price-scale'));
        body.append(
            sid(this.selectRowLabeled(
                'Mode',
                config.priceScale.log ? 'log' : config.priceScale.mode,
                [['price', 'Regular'], ['percent', 'Percent'], ['indexed', 'Indexed to 100'], ['log', 'Logarithmic']] as const,
                (v) => this.emit({ priceScale: v === 'log' ? { mode: 'price', log: true } : { mode: v, log: false } }),
            ), 'scales.price-scale.mode'),
        );
        body.append(sid(this.boolRow('Invert scale', config.priceScale.invert, (v) => this.emit({ priceScale: { invert: v } })), 'scales.price-scale.invert'));
        body.append(sid(this.separator(), 'scales.price-scale'));
        body.append(sid(this.boolRow('Last Price Line', config.priceScale.currentPriceLine, (v) => this.emit({ priceScale: { currentPriceLine: v } })), 'scales.price-scale.last-price-line'));
        body.append(sid(this.boolRow('Last price label', config.priceScale.priceLabel, (v) => this.emit({ priceScale: { priceLabel: v } })), 'scales.price-scale.last-price-label'));
        body.append(sid(this.boolRow('Countdown to bar close', config.priceScale.countdown, (v) => this.emit({ priceScale: { countdown: v } })), 'scales.price-scale.countdown'));        body.append(sid(this.boolRow('Axis labels', config.priceScale.labelsVisible, (v) => this.emit({ priceScale: { labelsVisible: v } })), 'scales.price-scale.axis-labels'));
        body.append(sid(this.colorRow('Scale border color', config.priceScale.borderColor, (v) => this.emit({ priceScale: { borderColor: v } })), 'scales.price-scale.border-color'));
        body.append(sid(this.sectionTitle('Crosshair'), 'scales.crosshair'));
        body.append(sid(this.colorRow('Color', config.crosshair.color, (v) => this.emit({ crosshair: { color: v } })), 'scales.crosshair.color'));
        body.append(sid(this.numberRow('Width', config.crosshair.width, 0.5, 8, 0.5, (v) => this.emit({ crosshair: { width: v } })), 'scales.crosshair.width'));
        body.append(sid(this.selectRowLabeled('Style', config.crosshair.style, [['solid', 'Solid'], ['dashed', 'Dashed'], ['dotted', 'Dotted']] as const, (v) => this.emit({ crosshair: { style: v } })), 'scales.crosshair.style'));

        // Host groups placed INSIDE Scales and lines ('scales') — appended while this
        // pane is still the current linear run, so the split walker files them under
        // Scales and lines (must come before the next `this.section(...)` tab marker).
        renderHostSections('scales');

        // ══ CANVAS — background/text + grid (the reference tab) ══
        body.append(sid(this.section('Canvas'), 'canvas'));
        body.append(sid(this.sectionTitle('Background & text'), 'canvas.background'));
        body.append(sid(this.colorRow('Background', config.layout.background, (v) => this.emit({ layout: { background: v } })), 'canvas.background.color'));
        body.append(sid(this.colorRow('Text color', config.layout.textColor, (v) => this.emit({ layout: { textColor: v } })), 'canvas.background.text-color'));
        body.append(sid(this.numberRow('Text size', config.layout.fontSize, 6, 32, 1, (v) => this.emit({ layout: { fontSize: v } })), 'canvas.background.text-size'));
        body.append(sid(this.colorRow('Pane separator color', config.panes.separatorColor, (v) => this.emit({ panes: { separatorColor: v } })), 'canvas.background.pane-separator'));
        body.append(sid(this.sectionTitle('Grid'), 'canvas.grid'));
        body.append(sid(this.toggleRow('Vertical', config.grid.vertLines.visible, (v) => this.emit({ grid: { vertLines: { visible: v } } }), [
            this.swatch(config.grid.vertLines.color, (v) => this.emit({ grid: { vertLines: { color: v } } })),
        ]), 'canvas.grid.vertical'));
        body.append(sid(this.toggleRow('Horizontal', config.grid.horzLines.visible, (v) => this.emit({ grid: { horzLines: { visible: v } } }), [
            this.swatch(config.grid.horzLines.color, (v) => this.emit({ grid: { horzLines: { color: v } } })),
        ]), 'canvas.grid.horizontal'));
        body.append(sid(this.sectionTitle('Margins'), 'canvas.margins'));
        body.append(sid(this.numberRow('Top', config.margins.top, 0, 40, 1, (v) => this.emit({ margins: { top: v } }), '%'), 'canvas.margins.top'));
        body.append(sid(this.numberRow('Bottom', config.margins.bottom, 0, 40, 1, (v) => this.emit({ margins: { bottom: v } }), '%'), 'canvas.margins.bottom'));
        body.append(sid(this.numberRow('Right', config.margins.right, 0, 200, 1, (v) => this.emit({ margins: { right: v } }), 'bars'), 'canvas.margins.right'));
        if (this.themeControl) {
            const tc = this.themeControl;
            body.append(sid(this.sectionTitle('Theme'), 'canvas.theme'));
            const currentLabel = tc.current === 'classic' ? 'Classic' : (tc.current === 'dark' ? 'Muted' : 'Light');
            body.append(sid(this.selectRow(
                'Color theme',
                currentLabel,
                ['Muted', 'Classic', 'Light'],
                (v) => {
                    const mapped: ThemeName = v === 'Classic' ? 'classic' : (v === 'Light' ? 'light' : 'dark');
                    tc.onSelect(mapped);
                }
            ), 'canvas.theme'));
        }

        // Host groups placed INSIDE Canvas ('canvas') — appended while this pane is
        // still the current linear run, so the split walker files them under Canvas
        // (must come before the next `this.section(...)` tab marker).
        renderHostSections('canvas');

        // Host tabs placed just before Events and sources (e.g. Trading).
        renderHostSections('before-events');

        // ══ EVENTS AND SOURCES — timeline-mark group visibility plus the host's event-
        //    source toggles, in one tab (present while marks name groups OR the host
        //    contributes event sources). ══
        const hasEventsTab = this.markGroups.length > 0 || this.hostSections.some((hs) => (hs.placement ?? 'after-symbol') === 'events' && !settingsIdHidden(hostSectionId(hs), this.hiddenSettings));
        if (hasEventsTab) {
            body.append(sid(this.section('Events and sources'), MARKS_SETTINGS_ID));
            if (this.markGroups.length > 0) {
                body.append(sid(this.sectionTitle('Visible events'), MARKS_GROUPS_SETTINGS_ID));
                // Children list indented under their parent and dim while the parent is off — the
                // parent is the master switch, the child keeps its own choice for when it returns.
                const rowsById = new Map<string, HTMLElement>();
                const rows = markGroupRows(this.markGroups);
                const refreshDimming = (): void => {
                    for (const { group } of rows) {
                        const el = rowsById.get(group.id);
                        if (!el || group.parent === undefined) continue;
                        el.classList.toggle('vela-sd-soft', !this.markGroupVisible(group.parent));
                    }
                };
                for (const { group: g, depth } of rows) {
                    const row = this.boolRow(g.label, this.markGroupOwnVisible(g.id), (v) => {
                        this.emit({ marks: { groups: { [g.id]: v } } });
                        refreshDimming();
                    });
                    if (depth > 0) {
                        row.classList.add('vela-sd-nested');
                        row.style.setProperty('--vela-sd-depth', String(depth));
                    }
                    rowsById.set(g.id, row);
                    body.append(sid(row, markGroupSettingsId(g.id)));
                }
                refreshDimming();
            }
            renderHostSections('events');
        }

        renderChartTypeSections('end');

        renderHostSections('end');

        // ── Visibility policy: drop hidden BUILT-IN elements before the pane split ──
        // Host and chart-type sections were already filtered at the descriptor level;
        // the built-ins carry `data-sd-id` stamps instead. A hidden tab marker takes
        // its whole linear run (up to the next marker); a hidden group id takes the
        // group title and, by dot-prefix, every row stamped under it.
        if (this.hiddenSettings.size > 0) {
            let skipTab = false;
            for (const child of [...body.children] as HTMLElement[]) {
                if (child.dataset.sdTab !== undefined) {
                    skipTab = child.dataset.sdId !== undefined && settingsIdHidden(child.dataset.sdId, this.hiddenSettings);
                }
                if (skipTab || (child.dataset.sdId !== undefined && settingsIdHidden(child.dataset.sdId, this.hiddenSettings))) {
                    child.remove();
                    continue;
                }
                for (const el of [...child.querySelectorAll('[data-sd-id]')] as HTMLElement[]) {
                    if (settingsIdHidden(el.dataset.sdId!, this.hiddenSettings)) el.remove();
                }
            }
        }

        // ── Split the linear sections into a find field + a pill row + one pane per section ──
        const shell = document.createElement('div');
        // The shell fills the card's fixed height, so the head, the pills and the footer
        // stay put and only the pane scrolls.
        shell.style.cssText = 'display:flex;flex-direction:column;min-height:0;flex:1 1 auto;overflow:hidden;';
        const rail = document.createElement('div');
        rail.className = 'vela-sd-rail';
        const paneHost = document.createElement('div');
        paneHost.className = 'vela-sd-pane';
        // overflow-anchor off: Chrome's scroll anchoring can jump this scroller when a
        // body-portaled popover (select list, color picker) is swapped in one gesture.
        paneHost.style.cssText = mobile ? 'flex:1;min-width:0;display:flex;flex-direction:column;overflow-y:auto;overflow-anchor:none;padding:8px 16px calc(16px + env(safe-area-inset-bottom, 0px));' : 'flex:1;min-width:0;display:flex;flex-direction:column;overflow-y:auto;overflow-anchor:none;padding:18px 20px 20px;';

        const panes: Array<{ title: string; el: HTMLElement; tab: HTMLButtonElement; style?: string; visibility?: string }> = [];
        let current: HTMLElement | null = null;
        for (const child of [...body.children] as HTMLElement[]) {
            const title = child.dataset.sdTab;
            if (title !== undefined) {
                const el = document.createElement('div');
                el.className = 'vela-sd-paneslot';
                el.style.display = 'none';
                const tab = document.createElement('button');
                tab.type = 'button';
                const tabLabel = document.createElement('span');
                tabLabel.className = 'vela-sd-tab-label';
                tabLabel.textContent = title;
                tab.appendChild(tabLabel);
                tab.className = 'vela-sd-tab' + (child.dataset.sdSub !== undefined ? ' vela-sd-tab-sub' : '');
                panes.push({ title, el, tab, style: child.dataset.sdStyle, visibility: child.dataset.sdVisibility });
                current = el;
                child.remove();
                continue;
            }
            if (current) current.appendChild(child);
        }
        // A pane emptied by the visibility policy loses its rail tab too (in place —
        // the closures below share this array).
        for (let i = panes.length - 1; i >= 0; i--) {
            if (panes[i]!.el.childElementCount === 0) panes.splice(i, 1);
        }
        // Chart-type tabs with visibility 'active' follow the Type select live.
        this.syncTypeTabs = (active: string): void => {
            let hidActive = false;
            panes.forEach((pn, idx) => {
                if (!pn.style) return;
                const show = pn.visibility === 'always' || pn.style === active || (active === 'heikinashi' && pn.style === 'heikinashi');
                pn.tab.style.display = show ? '' : 'none';
                if (!show && pn.el.style.display === 'block') hidActive = true;
                void idx;
            });
            if (hidActive) activate(0);
        };

        const activate = (idx: number): void => {
            panes.forEach((p, i) => {
                p.el.style.display = i === idx ? 'block' : 'none';
                p.tab.classList.toggle('on', i === idx);
            });
            this.activeSection = panes[idx]?.title ?? null;
        };
        panes.forEach((p, i) => {
            p.tab.addEventListener('click', () => activate(i));
            rail.appendChild(p.tab);
            paneHost.appendChild(p.el);
        });
        this.tabs = panes.map((p, i) => ({ title: p.title, show: () => activate(i) }));
        // No section asked for: land on the ACTIVE chart type's own tab when it has one
        // (the tab a user opening settings under that style is usually after; its
        // subsections stay rail entries) — Symbol otherwise.
        const wanted =
            section !== undefined
                ? panes.findIndex((p) => p.title.toLowerCase() === section.toLowerCase())
                : panes.findIndex((p) => p.style === config.series.style && !p.tab.classList.contains('vela-sd-tab-sub'));
        activate(wanted >= 0 ? wanted : 0);
        this.syncTypeTabs?.(config.series.style);

        // ── Find field: filters every pane's rows live, and the pill row keeps only the
        //    sections that still have a hit. ⌘K / Ctrl+K jumps to it while open. ──
        const searchWrap = document.createElement('div');
        searchWrap.className = 'vela-sd-search';
        const searchIcon = document.createElement('span');
        searchIcon.className = 'vela-sd-search-icon';
        searchIcon.innerHTML = iconAt('search', 14);
        const search = document.createElement('input');
        search.type = 'search';
        search.className = 'vela-sd-search-input';
        search.placeholder = 'Search all settings';
        search.setAttribute('aria-label', 'Search all settings');
        search.autocomplete = 'off';
        search.spellcheck = false;
        searchWrap.append(searchIcon, search);
        // The find field lives in the dialog header, between the title and the close
        // button, so it stays visible while the body scrolls.
        const dialogHeader = ui.panel.querySelector('.vela-dialog-header');
        const closeBtn = dialogHeader?.querySelector('.vela-dialog-close') ?? null;
        const actionsEl = dialogHeader?.querySelector('.vela-sd-header-actions') ?? closeBtn;
        if (dialogHeader && actionsEl) dialogHeader.insertBefore(searchWrap, actionsEl);
        else if (dialogHeader && closeBtn) dialogHeader.insertBefore(searchWrap, closeBtn);
        else if (dialogHeader) dialogHeader.append(searchWrap);

        const empty = document.createElement('div');
        empty.className = 'vela-sd-empty';
        empty.textContent = 'No setting matches that search.';
        empty.style.display = 'none';
        paneHost.append(empty);

        const rowText = (row: HTMLElement): string => {
            let text = row.textContent ?? '';
            for (const field of [...row.querySelectorAll<HTMLInputElement>('input')]) {
                if (field.value) text += ` ${field.value}`;
            }
            return text.toLowerCase();
        };

        const applyFilter = (raw: string): void => {
            const q = raw.trim().toLowerCase();
            let any = false;
            panes.forEach((p) => {
                if (q === '') {
                    p.el.classList.remove('vela-sd-searching');
                    p.tab.classList.remove('vela-sd-miss');
                    for (const el of [...p.el.querySelectorAll<HTMLElement>('.vela-sd-miss')]) el.classList.remove('vela-sd-miss');
                    return;
                }
                p.el.classList.add('vela-sd-searching');
                let hits = 0;
                // A row matches on its own text, the group title above it, or the tab it
                // lives in — so "grid", "grid vertical" and "canvas" all find the grid rows.
                const walk = [...p.el.querySelectorAll<HTMLElement>('.vela-field-section, .vela-sd-row, .vela-sd-bool')];
                const paneText = p.title.toLowerCase();
                let title = '';
                for (const el of walk) {
                    if (el.classList.contains('vela-field-section')) {
                        title = (el.textContent ?? '').toLowerCase();
                        continue;
                    }
                    const match = `${title} ${paneText} ${rowText(el)}`.includes(q);
                    el.classList.toggle('vela-sd-miss', !match);
                    if (match) hits++;
                }
                // A group title survives only while a matching row follows it.
                let keep = false;
                for (let i = walk.length - 1; i >= 0; i--) {
                    const el = walk[i]!;
                    if (el.classList.contains('vela-field-section')) {
                        el.classList.toggle('vela-sd-miss', !keep);
                        keep = false;
                    } else if (!el.classList.contains('vela-sd-miss')) {
                        keep = true;
                    }
                }
                // Separators are pure spacing, so they collapse while filtering.
                for (const sep of [...p.el.querySelectorAll<HTMLElement>('.vela-field-sep')]) sep.classList.add('vela-sd-miss');
                p.tab.classList.toggle('vela-sd-miss', hits === 0);
                if (hits > 0) any = true;
            });
            empty.style.display = q !== '' && !any ? '' : 'none';
            // Hide whole group blocks whose rows all missed the query.
            for (const block of [...(this.ui?.panel.querySelectorAll<HTMLElement>('.vela-settings-block') ?? [])]) {
                if (q === '') {
                    block.style.display = '';
                    continue;
                }
                const contents = [...block.querySelectorAll<HTMLElement>('.vela-field-row,.vela-field-bool,.vela-field-span,.vela-field-section')];
                block.style.display = contents.length > 0 && contents.every((el) => el.classList.contains('vela-sd-miss')) ? 'none' : '';
            }
            if (q === '' || !any) return;
            // Land on the first section that still has a hit, unless the current one does.
            const shown = panes.find((p) => p.el.style.display !== 'none');
            if (shown && !shown.tab.classList.contains('vela-sd-miss')) return;
            const next = panes.findIndex((p) => p.tab.style.display !== 'none' && !p.tab.classList.contains('vela-sd-miss'));
            if (next >= 0) activate(next);
        };
        search.addEventListener('input', () => applyFilter(search.value));
        search.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape') return;
            e.stopPropagation();
            search.value = '';
            applyFilter('');
        });
        this.searchKeyHandler = (e: KeyboardEvent): void => {
            if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'k') return;
            e.preventDefault();
            search.focus();
            search.select();
        };
        document.addEventListener('keydown', this.searchKeyHandler);

        shell.append(rail, paneHost);
        ui.body.appendChild(shell);
        return panes.map((p) => p.el);
    }

    close(): void {
        closeOpenPopovers();
        closeWidthPopover();
        const ui = this.ui;
        this.ui = null;
        this.root = null;
        this.applyBtn = null;
        this.baselineSnapshot = null;
        this.dirty = false;
        if (this.searchKeyHandler) document.removeEventListener('keydown', this.searchKeyHandler);
        this.searchKeyHandler = null;
        this.tabs = [];
        if (this.sizeObserver) {
            this.sizeObserver.disconnect();
            this.sizeObserver = null;
        }
        for (const dispose of this.hintTips) dispose(); // a tip open at close time must not outlive its row
        this.hintTips = [];
        ui?.destroy();
    }

    destroy(): void {
        this.close();
        this.onChange = null;
        this.onImport = null;
        this.config = null;
    }

    /** Emit one chart-type SDK settings value (persisted under chartTypes[<id>]). */
    private emitType(typeId: string, key: string, value: unknown): void {
        this.emit({ chartTypes: { [typeId]: { [key]: value } } } as ConfigPatch);
    }

    private emit(patch: ConfigPatch): void {
        if (this.config) mergePatch(this.config as unknown as Record<string, unknown>, patch as unknown as Record<string, unknown>);
        this.onChange?.(patch);
        this.updateDirty();
    }

    private captureSnapshot(): string {
        return JSON.stringify({
            config: this.config,
            theme: this.themeControl?.current ?? null,
            host: this.hostSections.map((s) => [
                s.id ?? s.title,
                s.rows
                    .filter((r): r is Exclude<typeof r, { kind: 'heading' }> => r.kind !== 'heading')
                    .map((r) => [r.label, r.get()]),
            ]),
            marks: this.markGroups.map((g) => [g.id, this.markGroupOwnVisible(g.id)]),
        });
    }

    /** Show Apply only while current settings differ from the open/last-applied snapshot. */
    private updateDirty(): void {
        const next = this.baselineSnapshot !== null && this.captureSnapshot() !== this.baselineSnapshot;
        if (this.dirty === next) return;
        this.dirty = next;
        this.syncApplyButton();
    }

    private syncApplyButton(): void {
        if (this.applyBtn) this.applyBtn.dataset.visible = this.dirty ? 'true' : 'false';
    }

    /** In-pane section title. The generous top margin is what separates groups. */
    private sectionTitle(text: string): HTMLElement {
        return fieldSection(text);
    }

    /**
     * One chart type's settings tab (and its subsection tabs), appended to the linear
     * `body` for the pane splitter to file. One live values BAG serves the whole section
     * — instances and subsections share the per-type store, so a `when` gate anywhere
     * can reference a key edited anywhere else; every edit runs every registered
     * refresher.
     */
    private chartTypeSection(typeId: string, section: ChartTypeSettingsSection, config: ChartConfig, body: HTMLElement): void {
        const marker = this.section(section.title);
        marker.dataset.sdStyle = typeId;
        marker.dataset.sdVisibility = section.visibility ?? 'active';
        body.append(marker);

        const values = config.chartTypes[typeId] ?? {};
        const bag: Record<string, unknown> = {};
        // One generic walk over EVERY key a row stores (registry-enumerated) — no
        // kind-specific seeding to keep in sync with the descriptor union.
        const seed = (rows: readonly SettingsRowDescriptor[]): void => {
            for (const r of rows) {
                for (const k of settingsRowValueKeys(r)) {
                    const v = values[k.key];
                    bag[k.key] = typeof v === k.type ? v : k.defval;
                }
            }
        };
        if (section.rows) seed(section.rows);
        for (const inst of section.instances ?? []) seed(inst.rows);
        for (const sub of section.subsections ?? []) seed(sub.rows);
        // Instance / subsection presence keys may have no row of their own — absent means OFF.
        for (const inst of section.instances ?? []) {
            if (!inst.enableKey || inst.enableKey in bag) continue;
            bag[inst.enableKey] = values[inst.enableKey] === true;
        }
        for (const sub of section.subsections ?? []) {
            if (!sub.enableKey || sub.enableKey in bag) continue;
            bag[sub.enableKey] = values[sub.enableKey] === true;
        }

        const refreshers: Array<() => void> = [];
        const put = (key: string, v: unknown): void => {
            bag[key] = v;
            this.emitType(typeId, key, v);
            for (const r of refreshers) r();
        };

        // The visibility policy filters DESCRIPTORS (never the bag): the seeding above
        // ran on the full row set, so `when` gates keep reading hidden keys' defaults
        // and hidden values keep persisting and delivering.
        const scope = `type:${typeId}`;
        if (section.instances && section.instances.length > 0) {
            const instances = section.instances.map((inst) => ({ ...inst, rows: filterHiddenRows(inst.rows, scope, this.hiddenSettings) }));
            body.append(this.instancesBlock(typeId, instances, bag, put, refreshers));
        } else if (section.rows) {
            const rows = filterHiddenRows(section.rows, scope, this.hiddenSettings);
            // 'grouped' promotes the flat rows to the structured pane's group-TOC
            // presentation (the TOC column right of the tab rail) — same rows, no strip.
            if (section.layout === 'grouped') body.append(this.groupedRows(`${typeId}/rows`, rows, bag, put, refreshers));
            else this.flatTypeRows(rows, bag, put, refreshers, body);
        }

        for (const sub of section.subsections ?? []) {
            if (settingsIdHidden(`${scope}.${settingsIdSlug(sub.title)}`, this.hiddenSettings)) continue;
            const rows = filterHiddenRows(sub.rows, scope, this.hiddenSettings);
            if (rows.length === 0) continue;
            const subMarker = this.section(sub.title);
            subMarker.dataset.sdStyle = typeId;
            subMarker.dataset.sdVisibility = section.visibility ?? 'active';
            subMarker.dataset.sdSub = '1';
            body.append(subMarker);
            body.append(this.groupedRows(`${typeId}/${sub.title}`, rows, bag, put, refreshers, sub.enableKey));
        }
        for (const r of refreshers) r();
    }

    /** The FLAT chart-type form: rows appended straight to the body (the pane grid wraps
     *  them), headings/headers as inline group titles, `when` gates refreshed live. */
    private flatTypeRows(
        rows: readonly SettingsRowDescriptor[],
        bag: Record<string, unknown>,
        put: (key: string, v: unknown) => void,
        refreshers: Array<() => void>,
        body: HTMLElement,
    ): void {
        const entries: Array<{ el: HTMLElement; when?: SettingsRowWhen }> = [];
        for (const r of rows) {
            const el = r.kind === 'heading' || r.kind === 'header' ? this.sectionTitle(r.label) : this.typeRow(r, bag, put, refreshers);
            entries.push({ el, when: r.when });
            body.append(el);
        }
        refreshers.push(() => {
            // A class, not inline display: the pane grid dissolves rows into
            // display:contents AFTER the first pass, which would wipe inline 'none'.
            for (const e of entries) e.el.classList.toggle('vela-sd-hide', !settingsRowVisible(e.when, bag));
        });
    }

    /**
     * One value row for a chart-type descriptor, writing through `put`. EVERY kind is
     * first reduced to the canonical composite shape ({@link normalizeSettingsRow}) and
     * rendered by the ONE path: optional leading toggle, then the ordered inline
     * controls in the control column. A control carrying its own `when` registers a
     * visibility refresher — it appears and disappears live as the bag changes,
     * independent of the row's gate — and is exempt from the toggle-off dim (it may
     * exist FOR the off state).
     */
    private typeRow(
        r: SettingsValueRow,
        bag: Record<string, unknown>,
        put: (key: string, v: unknown) => void,
        refreshers: Array<() => void>,
    ): HTMLElement {
        const n = normalizeSettingsRow(r);
        const controls: HTMLElement[] = [];
        for (const c of n.controls) {
            const el = this.inlineControl(c, bag, put, n.toggle !== undefined);
            // Keyed controls re-read the bag on every refresh ('vela-sync') — several
            // `when`-gated rows may share one key (a per-mode row set over one stored
            // state), and the hidden twins must not go stale when the visible one edits.
            if (c.kind !== 'hint') refreshers.push(() => el.dispatchEvent(new Event('vela-sync')));
            if (c.kind !== 'hint' && c.when) {
                el.dataset.sdSelfGated = '1';
                const when = c.when;
                refreshers.push(() => {
                    el.style.display = settingsRowVisible(when, bag) ? '' : 'none';
                });
            }
            controls.push(el);
        }
        if (n.toggle) {
            const t = n.toggle;
            const el = this.toggleRow(n.label, bag[t.key] as boolean, (v) => put(t.key, v), controls, () => bag[t.key] === true);
            refreshers.push(() => el.dispatchEvent(new Event('vela-sync')));
            return el;
        }
        return this.rowWith(n.label, controls);
    }

    /**
     * Build ONE inline control from its descriptor — the factory behind the composite
     * row path. `compact` narrows number inputs on toggle rows (80px) while standalone
     * rows keep the 100px kit column.
     */
    private inlineControl(
        c: SettingsInlineControl,
        bag: Record<string, unknown>,
        put: (key: string, v: unknown) => void,
        compact: boolean,
    ): HTMLElement {
        if (c.kind === 'hint') {
            const s = document.createElement('span');
            s.textContent = c.text;
            s.style.cssText = 'color:var(--vela-fg-muted);';
            return s;
        }
        if (c.kind === 'color') {
            return buildFieldControl({
                kind: 'color',
                theme: this.theme,
                get: () => bag[c.key] as string,
                onChange: (v) => put(c.key, v),
                title: c.label,
            }).el;
        }
        if (c.kind === 'width') {
            const def = typeof bag[c.key] === 'number' ? (bag[c.key] as number) : c.defval;
            return buildFieldControl({
                kind: 'width',
                theme: this.theme,
                get: () => (typeof bag[c.key] === 'number' ? (bag[c.key] as number) : def),
                onChange: (v) => put(c.key, v),
                title: c.label,
            }).el;
        }
        if (c.kind === 'select') {
            const def = typeof bag[c.key] === 'string' ? (bag[c.key] as string) : c.defval;
            return buildFieldControl({
                kind: 'select',
                options: normalizeSelectOptions(c.options).map(([value, label]) => ({ value, label })),
                value: def,
                fill: false,
                theme: this.theme,
                list: this.listPopover(),
                title: c.label,
                onChange: (v) => put(c.key, v),
                sync: () => (typeof bag[c.key] === 'string' ? (bag[c.key] as string) : c.defval),
            }).el;
        }
        const def = typeof bag[c.key] === 'number' ? (bag[c.key] as number) : c.defval;
        return buildFieldControl({
            kind: 'number',
            value: def,
            min: c.min,
            max: c.max,
            step: c.step ?? 1,
            fill: false,
            commit: 'live',
            clamp: c.placeholder !== undefined,
            steppers: true,
            compact,
            title: c.label,
            placeholder: c.placeholder,
            emptyValue: c.placeholder !== undefined ? c.defval : undefined,
            onChange: (v) => put(c.key, v),
            sync: () => (typeof bag[c.key] === 'number' ? (bag[c.key] as number) : c.defval),
        }).el;
    }

    /**
     * The INSTANCE STRIP block: a tab per present instance (label, `×` on the active
     * removable one), a dashed `+` while an instance is still absent, and one
     * grouped-rows content per instance below — only the active tab's content shows.
     * Presence is the boolean at each instance's `enableKey`; the strip rebuilds on
     * every section edit, so gates elsewhere stay coherent.
     */
    private instancesBlock(
        typeId: string,
        instances: readonly ChartTypeSettingsInstance[],
        bag: Record<string, unknown>,
        put: (key: string, v: unknown) => void,
        refreshers: Array<() => void>,
    ): HTMLElement {
        const wrap = document.createElement('div');
        const strip = document.createElement('div');
        strip.className = 'vela-sd-itabs';
        // A lone always-present instance has nothing to switch or add — sections that
        // go structured purely for the group TOC get no one-tab strip.
        if (instances.length > 1 || instances[0]?.enableKey !== undefined) wrap.append(strip);
        const contents = instances.map((inst, i) => {
            const content = this.groupedRows(`${typeId}/#${i}`, inst.rows, bag, put, refreshers);
            wrap.append(content);
            return content;
        });

        const present = (inst: ChartTypeSettingsInstance): boolean => !inst.enableKey || bag[inst.enableKey] === true;
        const refresh = (): void => {
            let active = this.typeActiveInstance.get(typeId) ?? 0;
            if (!present(instances[active] ?? instances[0]!)) active = 0;
            this.typeActiveInstance.set(typeId, active);

            strip.replaceChildren();
            instances.forEach((inst, i) => {
                if (!present(inst)) return;
                const tab = document.createElement('button');
                tab.type = 'button';
                tab.className = 'vela-sd-itab' + (i === active ? ' on' : '');
                const lbl = document.createElement('span');
                lbl.textContent = inst.label;
                tab.append(lbl);
                if (i === active && inst.enableKey) {
                    const x = document.createElement('span');
                    x.className = 'vela-sd-ix';
                    x.textContent = '✕';
                    x.title = `Remove ${inst.label}`;
                    x.addEventListener('click', (e) => {
                        e.stopPropagation();
                        this.typeActiveInstance.set(typeId, 0);
                        put(inst.enableKey!, false); // put() re-runs every refresher, this one included
                    });
                    tab.append(x);
                }
                tab.addEventListener('click', () => {
                    this.typeActiveInstance.set(typeId, i);
                    refresh();
                });
                strip.append(tab);
            });
            const absent = instances.findIndex((inst) => !present(inst));
            if (absent >= 0) {
                const add = document.createElement('button');
                add.type = 'button';
                add.className = 'vela-sd-itab vela-sd-itab-add';
                add.textContent = '+';
                add.title = `Add ${instances[absent]!.label}`;
                add.addEventListener('click', () => {
                    this.typeActiveInstance.set(typeId, absent);
                    put(instances[absent]!.enableKey!, true);
                });
                strip.append(add);
            }
            contents.forEach((c, i) => c.classList.toggle('vela-sd-hide', i !== active));
        };
        refreshers.push(refresh);
        return wrap;
    }

    /**
     * A GROUPED rows pane: a TOC column of the group labels (from `heading` rows) and
     * ONE rows host holding every row — the active group's rows show, the rest hide.
     * Rows BEFORE the first heading are the always block, visible above every group.
     * `header` rows stay in the rows column as in-group subgroup titles (not TOC
     * entries). A group whose value rows are all gated out (or whose heading's own
     * `when` fails) leaves the TOC; the whole TOC hides when no group is live. The
     * rows host is tagged for `layoutSettingsGrids`, keeping one shared label column
     * across all groups.
     *
     * `enableKey` (optional): while that bag boolean is false, every row except the one
     * whose key matches is soft-disabled (visible but grayed / non-interactive) so the
     * pane stays browseable with the feature off.
     */
    private groupedRows(
        paneKey: string,
        rows: readonly SettingsRowDescriptor[],
        bag: Record<string, unknown>,
        put: (key: string, v: unknown) => void,
        refreshers: Array<() => void>,
        enableKey?: string,
    ): HTMLElement {
        const wrap = document.createElement('div');
        wrap.className = 'vela-sd-struct';
        const toc = document.createElement('div');
        toc.className = 'vela-sd-toc';
        const rowsHost = document.createElement('div');
        rowsHost.dataset.sdRowsHost = '1';
        rowsHost.style.cssText = 'flex:1 1 auto;min-width:0;';
        wrap.append(toc, rowsHost);

        const entries: Array<{ el: HTMLElement; when?: SettingsRowWhen; group: number; key?: string; header?: boolean }> = [];
        const groups: string[] = [];
        const groupWhens: Array<SettingsRowWhen | undefined> = [];
        let g = -1; // -1 = the always block before the first heading
        for (const r of rows) {
            if (r.kind === 'heading') {
                g = groups.length;
                groups.push(r.label);
                groupWhens.push(r.when);
                continue; // headings live in the TOC, not the rows column
            }
            if (r.kind === 'header') {
                entries.push({ el: this.sectionTitle(r.label), when: r.when, group: g, header: true });
                rowsHost.append(entries[entries.length - 1]!.el);
                continue;
            }
            const el = this.typeRow(r, bag, put, refreshers);
            // The key an `enableKey` soft-disable matches: the row's boolean toggle
            // (composite rows carry it under `toggle`), else the row's own value key.
            const key = r.kind === 'row' ? r.toggle?.key : r.kind === 'range' ? undefined : r.key;
            entries.push({ el, when: r.when, group: g, key });
            rowsHost.append(el);
        }

        const refresh = (): void => {
            // Headers don't keep a TOC group alive — only value rows do.
            const live = groups.map((_, gi) =>
                settingsRowVisible(groupWhens[gi], bag)
                && entries.some((e) => e.group === gi && !e.header && settingsRowVisible(e.when, bag)));
            let activeIdx = groups.indexOf(this.typeActiveGroup.get(paneKey) ?? '');
            if (activeIdx < 0 || !live[activeIdx]) activeIdx = live.findIndex(Boolean);
            if (activeIdx >= 0) this.typeActiveGroup.set(paneKey, groups[activeIdx]!);

            toc.replaceChildren();
            groups.forEach((label, gi) => {
                if (!live[gi]) return;
                const b = document.createElement('button');
                b.type = 'button';
                b.className = 'vela-sd-toc-btn' + (gi === activeIdx ? ' on' : '');
                b.textContent = label;
                b.addEventListener('click', () => {
                    this.typeActiveGroup.set(paneKey, label);
                    refresh();
                });
                toc.append(b);
            });
            const anyGroup = live.some(Boolean);
            toc.classList.toggle('vela-sd-hide', !anyGroup);
            wrap.classList.toggle('no-toc', !anyGroup);

            const enabled = !enableKey || bag[enableKey] === true;
            for (let i = 0; i < entries.length; i++) {
                const e = entries[i]!;
                let visible = (e.group === -1 || e.group === activeIdx) && settingsRowVisible(e.when, bag);
                // A header with no visible content under it (until the next header /
                // group end) collapses so empty subgroups don't leave orphan titles.
                if (visible && e.header) {
                    let hasContent = false;
                    for (let j = i + 1; j < entries.length; j++) {
                        const n = entries[j]!;
                        if (n.group !== e.group || n.header) break;
                        if (settingsRowVisible(n.when, bag)) { hasContent = true; break; }
                    }
                    visible = hasContent;
                }
                e.el.classList.toggle('vela-sd-hide', !visible);
                // Soft-disable everything except the master toggle while the feature is off.
                e.el.classList.toggle('vela-sd-soft', visible && !enabled && e.key !== enableKey);
            }
        };
        refreshers.push(refresh);
        return wrap;
    }

    /** Vertical breathing space between row clusters — grouping reads from whitespace. */
    private separator(): HTMLElement {
        return fieldSeparator();
    }

    /** Wrap a pane (or a structured rows host) in the shared field grid. */
    private layoutSettingsGrids(pane: HTMLElement): void {
        if (pane.childElementCount === 0) return;
        const grid = fieldGrid({ variant: 'settings', mobile: this.mobileLayout });
        while (pane.firstChild) grid.appendChild(pane.firstChild);
        pane.appendChild(grid);
        for (const kid of [...grid.children] as HTMLElement[]) {
            if (kid.dataset.sdGroup !== undefined) this.flattenGroup(kid, grid);
        }
        this.paginateTwoPages(grid);
    }

    /**
     * Two-page book layout for flat panes: each section group (its title plus all its
     * rows) stays intact inside one page. Groups are split in reading order across a
     * left and a right page, balanced by row count. Structured panes keep their TOC
     * tree or instance strip. Skipped on mobile.
     */
    private paginateTwoPages(grid: HTMLElement): void {
        if (this.mobileLayout) return;
        const rows = [...grid.children] as HTMLElement[];
        const flatClasses = new Set([
            'vela-field-row',
            'vela-field-bool',
            'vela-field-section',
            'vela-field-sep',
            'vela-field-span',
        ]);
        if (rows.length === 0) return;
        const isStyleGroup = (el: HTMLElement): boolean => el.dataset.sdGroup !== undefined;
        if (!rows.every((el) => [...el.classList].some((c) => flatClasses.has(c)) || isStyleGroup(el))) return;
        if (!rows.some((el) => el.classList.contains('vela-field-row') || el.classList.contains('vela-field-bool') || isStyleGroup(el))) return;
        // Split into groups: a section title starts a group; rows before the first
        // title form their own lead group. Style groups (`display:contents` wrappers)
        // stay atomic inside their section group so hiding a style still works.
        const groups: HTMLElement[][] = [];
        let current: HTMLElement[] | null = null;
        for (const el of rows) {
            if (el.classList.contains('vela-field-section')) {
                current = [el];
                groups.push(current);
            } else {
                if (!current) {
                    current = [];
                    groups.push(current);
                }
                current.push(el);
            }
        }
        const countRows = (el: HTMLElement): number => {
            if (isStyleGroup(el)) {
                return Math.max(1, el.querySelectorAll('.vela-field-row, .vela-field-bool').length);
            }
            return el.classList.contains('vela-field-section') || el.classList.contains('vela-field-sep') ? 0 : 1;
        };
        const weightOf = (g: HTMLElement[]): number => Math.max(1, g.reduce((sum, e) => sum + countRows(e), 0));
        const weights = groups.map(weightOf);
        const total = weights.reduce((a, b) => a + b, 0);
        let leftGroups: HTMLElement[][] = [];
        let rightGroups: HTMLElement[][] = [];
        if (groups.length >= 2) {
            // Sequential split in reading order: first groups on the left page, the rest on
            // the right page, stopping where the cumulative weight first passes half.
            let split = 1;
            let acc = weights[0]!;
            while (split < groups.length - 1 && acc + weights[split]! <= total / 2 + 0.5) {
                acc += weights[split]!;
                split++;
            }
            leftGroups = groups.slice(0, split);
            rightGroups = groups.slice(split);
        } else {
            // One-section page: still give it two panes by splitting its rows in half.
            const g = groups[0]!;
            const head = g.filter((el) => el.classList.contains('vela-field-section') || el.classList.contains('vela-field-sep'));
            const body = g.filter((el) => !el.classList.contains('vela-field-section') && !el.classList.contains('vela-field-sep'));
            if (body.length < 2) return;
            const mid = Math.ceil(body.length / 2);
            leftGroups = [[...head, ...body.slice(0, mid)]];
            rightGroups = [body.slice(mid)];
        }
        const wrap = document.createElement('div');
        wrap.className = 'vela-sd-pages';
        const buildPage = (pageGroups: HTMLElement[][]): HTMLElement => {
            const page = document.createElement('div');
            page.className = 'vela-sd-page';
            for (const g of pageGroups) {
                const block = document.createElement('div');
                block.className = 'vela-settings-block';
                const blockGrid = fieldGrid({ variant: 'settings', mobile: false });
                for (const el of g) blockGrid.appendChild(el);
                block.appendChild(blockGrid);
                page.appendChild(block);
            }
            return page;
        };
        wrap.append(buildPage(leftGroups), buildPage(rightGroups));
        grid.replaceWith(wrap);
    }

    /** `display:contents` groups dissolve so their children land on the pane grid. */
    private flattenGroup(group: HTMLElement, grid: HTMLElement): void {
        group.style.display = 'contents';
        for (const kid of [...group.children] as HTMLElement[]) {
            if (kid.dataset.sdGroup !== undefined) this.flattenGroup(kid, grid);
        }
    }

    /** A bare color swatch (toggle-row right groups / swatch pairs). */
    private swatch(value: string, onChange: (v: string) => void, get?: () => string): HTMLElement {
        let current = value;
        return buildFieldControl({
            kind: 'color',
            theme: this.theme,
            get: () => (get ? get() : current),
            onChange: (v) => { current = v; onChange(v); },
        }).el;
    }

    /** A label row with arbitrary controls in the shared control column (no toggle). */
    private rowWith(label: string, controls: HTMLElement[]): HTMLElement {
        return fieldRow({ label, labelSize: 'sm', control: controls, className: 'vela-sd-row' });
    }

    private section(title: string): HTMLElement {
        // Tab MARKER — the shell splits the linear build into panes at these.
        const el = document.createElement('div');
        el.dataset.sdTab = title;
        el.style.display = 'none';
        return el;
    }

    /** A display:contents wrapper grouping one price style's rows, so toggling it
     *  (contents ⇄ none) shows/hides the set without disturbing the body flex layout. */
    private group(): HTMLElement {
        const el = document.createElement('div');
        el.dataset.sdGroup = '';
        el.style.cssText = 'display:contents;';
        return el;
    }

    private colorRow(label: string, value: string, onChange: (v: string) => void): HTMLElement {
        let current = value;
        return fieldRow({
            label,
            labelSize: 'sm',
            fit: true,
            className: 'vela-sd-row',
            control: buildFieldControl({
                kind: 'color',
                theme: this.theme,
                get: () => current,
                onChange: (v) => { current = v; onChange(v); },
            }).el,
        });
    }

    /** A toggle row: the checkbox sits to the LEFT of its label (never in the control area).
     *  `info` (see {@link hint}) rides after the label. */
    private boolRow(label: string, value: boolean, onChange: (v: boolean) => void, info?: HTMLElement): HTMLElement {
        return this.toggleRow(label, value, onChange, [], undefined, info);
    }

    /** An enable row: checkbox + label in the label column, dependent controls in the
     *  shared control column; the control group dims and ignores input while the toggle
     *  is off. With `get`, the row re-reads its state on a 'vela-sync' event. */
    private toggleRow(label: string, value: boolean, onToggle: (v: boolean) => void, controls: HTMLElement[], get?: () => boolean, info?: HTMLElement): HTMLElement {
        return fieldRow({
            label,
            labelSize: 'sm',
            bool: controls.length === 0,
            toggle: { checked: value, onChange: onToggle, get },
            control: controls,
            info,
            className: controls.length === 0 ? 'vela-sd-bool' : 'vela-sd-row',
        });
    }

    /** The shared ⓘ hint after a row label (see {@link chromeHint}). Disposed with the dialog. */
    private hint(text: string): HTMLElement {
        const { el, dispose } = chromeHint(text, { host: this.container, theme: () => this.theme });
        this.hintTips.push(dispose);
        return el;
    }

    /** `unit` (optional) rides inside the number pill — "%", "bars" — so controls align. */
    private numberRow(label: string, value: number, min: number, max: number, step: number, onChange: (v: number) => void, unit?: string): HTMLElement {
        const control = buildFieldControl({ kind: 'number', value, min, max, step, fill: false, commit: 'live', steppers: true, onChange }).el;
        if (unit) {
            control.dataset.unit = unit;
            const u = document.createElement('span');
            u.className = 'vela-num-unit';
            u.textContent = unit;
            control.appendChild(u);
        }
        return this.rowWith(label, [control]);
    }

    /** A host slider row: range input plus a live readout (e.g. `100%`). */
    private sliderRow(
        label: string,
        value: number,
        min: number,
        max: number,
        step: number,
        onChange: (v: number) => void,
        format?: (v: number) => string,
    ): HTMLElement {
        const fmt = format ?? ((v: number) => String(v));
        const wrap = document.createElement('div');
        wrap.className = 'vela-sd-slider';
        const input = document.createElement('input');
        input.type = 'range';
        input.className = 'vela-sd-slider-input';
        input.min = String(min);
        input.max = String(max);
        input.step = String(step);
        // Snap to the step grid based at `min` (e.g. 80, 85, … 140) so every value
        // the readout and host callback see is a real 5% increment.
        const snap = (raw: number): number => {
            const safe = Number.isFinite(raw) ? raw : min;
            const clamped = Math.min(max, Math.max(min, safe));
            const snapped = min + Math.round((clamped - min) / step) * step;
            return Math.round(snapped * 1e6) / 1e6;
        };
        const initial = snap(value);
        input.value = String(initial);
        input.setAttribute('aria-label', label);
        const readout = document.createElement('span');
        readout.className = 'vela-sd-slider-val';
        readout.textContent = fmt(initial);
        input.addEventListener('input', () => {
            const v = snap(Number(input.value));
            if (Number(input.value) !== v) input.value = String(v);
            readout.textContent = fmt(v);
            onChange(v);
        });
        wrap.append(input, readout);
        return fieldRow({
            label,
            labelSize: 'sm',
            className: 'vela-sd-row vela-sd-slider-row',
            control: wrap,
        });
    }

    /** A dropdown whose option values differ from their display labels. */
    private selectRowLabeled(label: string, value: string, options: readonly (readonly [string, string])[], onChange: (v: string) => void): HTMLElement {
        return fieldRow({
            label,
            labelSize: 'sm',
            className: 'vela-sd-row',
            control: buildFieldControl({
                kind: 'select',
                options: options.map(([v, l]) => ({ value: v, label: l })),
                value,
                fill: false,
                theme: this.theme,
                list: this.listPopover(),
                onChange,
            }).el,
        });
    }

    /** Placement shared by the dialog's dropdowns: clamp the open list inside the
     *  dialog (the indicator dialog's pattern) — a viewport boundary lets wide
     *  option lists (time zone…) cross the dialog edge and float over the chart.
     *  A function boundary re-reads the panel at open time, surviving rebuilds. */
    private listPopover(): { theme: VelaTheme; matchWidth: boolean; boundary: () => DOMRect | null; boundaryInset: number; gap: number } {
        return {
            theme: this.theme,
            matchWidth: true,
            boundary: () => this.ui?.panel.getBoundingClientRect() ?? null,
            boundaryInset: 8,
            gap: 4,
        };
    }

    private selectRow(label: string, value: string, options: string[], onChange: (v: string) => void): HTMLElement {
        return this.selectRowLabeled(label, value, options.map((o) => [o, o] as const), onChange);
    }
}

/** Normalize a select descriptor's options to `[value, label]` pairs. */
function normalizeSelectOptions(options: readonly SettingsSelectOption[]): readonly (readonly [string, string])[] {
    return options.map((o) => (typeof o === 'string' ? [o, o] as const : o));
}

/** The shared zone catalog as labeled options, with the current value guaranteed
 *  present (so an externally-set custom zone still shows selected). */
function timezoneOptions(current: string): readonly (readonly [string, string])[] {
    const options = TIMEZONES.map((t) => [t.value, tzMenuLabel(t.value, t.label)] as const);
    const normalized = normalizeTimezone(current);
    if (TIMEZONES.some((t) => t.value === normalized)) return options;
    return [[normalized, tzMenuLabel(normalized, normalized)] as const, ...options];
}

