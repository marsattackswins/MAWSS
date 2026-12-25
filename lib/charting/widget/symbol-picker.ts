// Symbol picker — a search dialog over the providers' eager symbol indexes
// (`chart.data.symbols()`). Kit Dialog + a lightweight ranked filter; selection reports
// the ticker upward (the widget rebuilds the chart on it).
import type { SymbolDescriptor } from '../core/ports/DataProvider';
import { Dialog } from '../ui/components/dialog';
import { injectStyles } from '../ui/styles';
import { iconEl } from '../ui/icons';
import { tickerIconEl, baseOf } from './symbol-icon';
import { symbolRanking, symbolFavorite, symbolQuote } from './contributions';
import { fmtPrice } from './format';
import { isGroupRow, groupKeyOf, groupMembers, defaultMemberOf } from '../data/symbol-groups';

/** Column header cells: label + align class, in the same order as the row cells. */
const HEADERS: readonly { label: string; cls?: string }[] = [
    { label: 'Asset' },
    { label: 'Price', cls: 'vela-sp-col-price' },
    { label: '24H Change', cls: 'vela-sp-col-change' },
    { label: 'Exchange', cls: 'vela-sp-col-exchange' },
    { label: 'Fav', cls: 'vela-sp-col-fav' },
];

/** First occurrence wins, keyed by venue+ticker — a ranking hook may inject an entry
 *  that also exists later in the pool; the injected one keeps position AND data. */
function dedupeSymbols(list: readonly SymbolDescriptor[]): SymbolDescriptor[] {
    const seen = new Set<string>();
    const out: SymbolDescriptor[] = [];
    for (const s of list) {
        const key = `${(s.prefix ?? s.provider ?? '').toLowerCase()}:${s.ticker.toUpperCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(s);
    }
    return out;
}

/**
 * Fold GROUPED listings (futures roots): walking top-down, drop a MEMBER row whose
 * group's own row already appeared ABOVE it — the group stands for its members, which
 * stay reachable through its expander. A member that matched WITHOUT its group (the
 * query hit `ES2` but not `ES`) keeps its own row: it matched more specifically than
 * the fold. Order-respecting on purpose — decisions for a row never depend on rows
 * BELOW it, so growing the list (infinite scroll) appends without reshuffling.
 * Pure — unit-tested.
 */
export function foldGroups(list: readonly SymbolDescriptor[]): SymbolDescriptor[] {
    const groupsAbove = new Set<string>();
    const out: SymbolDescriptor[] = [];
    for (const s of list) {
        if (isGroupRow(s)) {
            groupsAbove.add(groupKeyOf(s));
            out.push(s);
        } else if (s.group == null || !groupsAbove.has(groupKeyOf(s))) out.push(s);
    }
    return out;
}

/** The pinned head of the empty-query list (majors first, like the reference picker). */
const TOP_TICKERS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT', 'ADAUSDT', 'LINKUSDT'];

/** Deterministic avatar hue from a ticker (self-contained — no external icon service). */
export function avatarColor(ticker: string): string {
    let h = 0;
    for (let i = 0; i < ticker.length; i++) h = (h * 31 + ticker.charCodeAt(i)) % 360;
    return `hsl(${h}, 42%, 38%)`;
}

/**
 * Split a query into an optional venue SCOPE and a search TERM. A leading token — before a `:`
 * or a space — naming a venue present in the list (exactly, or as a unique prefix) scopes the
 * search to it: `binance:BTC`, `binance BTC` and `bina BTC` all read as Binance's BTC…; a token
 * that is no venue (`BTC USD`) leaves the whole query as the term.
 */
function parseQuery(raw: string, venues: readonly string[]): { scope: string | null; term: string } {
    const m = raw.match(/^\s*([^\s:]+)\s*[:\s]\s*(.*)$/);
    if (m) {
        const t = m[1]!.toLowerCase();
        const scope = venues.includes(t) ? t : onlyOne(venues.filter((v) => v.startsWith(t)));
        if (scope) return { scope, term: m[2]!.trim() };
    }
    return { scope: null, term: raw.trim() };
}

function onlyOne<T>(matches: readonly T[]): T | null {
    return matches.length === 1 ? matches[0]! : null;
}

/**
 * Rank: ticker prefix > ticker substring > description substring > venue-name substring (typing
 * `binance` surfaces that venue's symbols after any literal matches). An optional venue prefix
 * (see {@link parseQuery}) scopes the pool first — venue alone browses it whole, alphabetically.
 * Pure — unit-tested.
 */
/** The row's venue label — the LISTING prefix the data declares, else the provider name. */
const venueOf = (s: SymbolDescriptor): string | undefined => s.prefix ?? s.provider;

export function filterSymbols(list: readonly SymbolDescriptor[], query: string, limit = 100, top: readonly string[] | false = TOP_TICKERS): SymbolDescriptor[] {
    // The venues are the list's own — the picker's pool is already tab-filtered, and a scope
    // token must never resolve to a venue that has nothing to show. Both spellings scope:
    // the displayed listing venue (`nasdaq AAP`) and the provider id (`edgx AAP`).
    const venues = [...new Set(list.flatMap((s) => [venueOf(s)?.toLowerCase(), s.provider?.toLowerCase()]).filter((p): p is string => !!p))];
    const { scope, term } = parseQuery(query, venues);
    const pool = scope ? list.filter((s) => venueOf(s)?.toLowerCase() === scope || s.provider?.toLowerCase() === scope) : list;
    const q = term.toUpperCase();
    if (!q) {
        // Venue alone: browse the whole venue, alphabetically. Empty query: pin the `top`
        // tickers that exist in the index, then fill with the head — `top: false` trusts
        // the pool's own order instead (a registered symbol ranking already shaped it).
        if (scope) return [...pool].sort((a, b) => a.ticker.localeCompare(b.ticker)).slice(0, limit);
        if (top === false) return pool.slice(0, limit);
        const byTicker = new Map(pool.map((s) => [s.ticker.toUpperCase(), s]));
        const pinned = top.map((t) => byTicker.get(t)).filter((s): s is SymbolDescriptor => s !== undefined);
        const rest = pool.filter((s) => !top.includes(s.ticker.toUpperCase()));
        return [...pinned, ...rest].slice(0, limit);
    }
    const qLower = term.toLowerCase();
    const prefix: SymbolDescriptor[] = [];
    const substr: SymbolDescriptor[] = [];
    const desc: SymbolDescriptor[] = [];
    const venue: SymbolDescriptor[] = [];
    for (const s of pool) {
        const t = s.ticker.toUpperCase();
        if (t.startsWith(q)) prefix.push(s);
        else if (t.includes(q)) substr.push(s);
        else if ((s.description ?? '').toUpperCase().includes(q)) desc.push(s);
        // Inside a scope the venue is fixed — the tier would swallow the whole pool.
        else if (!scope && (venueOf(s)?.toLowerCase().includes(qLower) || s.provider?.toLowerCase().includes(qLower))) venue.push(s);
        if (prefix.length >= limit) break;
    }
    return [...prefix, ...substr, ...desc, ...venue].slice(0, limit);
}

const STYLE_ID = 'vela-widget-symbolpicker';
const CSS = `
/* ── Symbol Search — matches the Command Center dialog chrome ──────────────
   Same card size, header row (title + search bar + close), category tabs and
   result list rhythm as the command center panel. The dialog body is flush (a
   flex column): the head never scrolls; only the result list does. */

/* Card: same dimensions, radius, border, surfaces and shadow as the command center. */
/* Two-class selector: the base .vela-dialog sheet loads after this one and
   caps dialogs at 560 px wide and 70 vh tall, so a single class loses to it. */
.vela-dialog.vela-sp-dialog {
    /* Percentages resolve against the positioner, which is pinned to the host
       (the workspace) because the dialog opens contained. The card never
       outgrows the chart area, so the right edge cannot be clipped. */
    width: min(840px, calc(100% - 24px));
    max-width: min(840px, calc(100% - 24px));
    height: min(760px, calc(100% - 24px));
    max-height: min(760px, calc(100% - 24px));
    border-radius: 12px;
    border: 1px solid var(--app-border, var(--vela-border));
    background: var(--app-elevated, var(--vela-surface));
    box-shadow: var(--app-shadow-dialog, var(--vela-shadow-dialog));
}
.vela-sp-dialog .vela-dialog-body {
    background: var(--app-panel, var(--vela-surface));
}

/* Header: title + search bar + close in one row — same tint (4.5% text wash),
   same padding, same soft bottom rule as the command center header. */
.vela-sp-dialog .vela-dialog-header {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px 13px 12px 20px;
    background: color-mix(in srgb, var(--app-text, var(--vela-fg)) 4.5%, var(--app-panel, var(--vela-surface)));
    border-bottom: 1px solid color-mix(in srgb, var(--app-border, var(--vela-border)) 70%, transparent);
}

/* Title: 16 px semibold, shrink-wrapped beside the search bar — command center's h1. */
.vela-dialog-title.vela-sp-title {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 16px;
    font-weight: 600;
    letter-spacing: 0.2px;
    color: var(--app-text, var(--vela-fg-bright));
    white-space: nowrap;
}

/* Close button: 28×28, same size and muted colour as the command center's. */
.vela-sp-dialog .vela-dialog-close {
    width: 28px;
    height: 28px;
    border-radius: 6px;
    color: var(--app-muted, var(--vela-fg-muted));
    transition: color 120ms ease, background 120ms ease;
}
.vela-sp-dialog .vela-dialog-close:hover {
    background: var(--app-hover, var(--vela-hover));
    color: var(--app-text, var(--vela-fg));
}

/* Head block: category tabs + column headers below the header row. */
.vela-sp-head {
    flex: none;
}

/* Search bar: in the header row, flexes between the title and close button —
   h-[34px], rounded-[8px], border, same tint-at-rest / plain-on-focus treatment
   as the command center search (.command-center-search). */
.vela-sp-searchrow {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: 1;
    min-width: 0;
    height: 34px;
    padding: 0 8px 0 12px;
    background: color-mix(in srgb, var(--app-text, var(--vela-fg)) 4%, var(--app-panel, var(--vela-surface)));
    border: 1px solid var(--app-border, var(--vela-border));
    border-radius: 8px;
    transition: border-color 120ms ease, background 120ms ease;
}
.vela-sp-searchrow:focus-within {
    background: var(--app-panel, var(--vela-surface));
}
.vela-sp-searchrow .vela-icon { color: var(--app-meta, var(--vela-fg-muted)); }

/* Input: 13 px, app text, no outline — the search row's border is the cue. */
.vela-sp-input {
    flex: 1;
    background: transparent;
    color: var(--app-text, var(--vela-fg));
    border: none;
    font-size: 13px;
    outline: none;
    text-transform: uppercase;
}
.vela-sp-input::placeholder { text-transform: none; color: var(--app-meta, var(--vela-fg-muted)); }
.vela-sp-input:focus-visible { outline: none; }

/* Tab strip: 2% text wash, hairline bottom, tabs identical to the command
   center's category tabs (command-center-category-tab). */
.vela-sp-tabs {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0;
    /* Left 6 px lines the first tab up with the row overlays below. Right 14 px
       is the row's 6 px margin plus the 8 px scrollbar gutter the list reserves,
       so the last tab's right edge also lines up with the rows. */
    padding: 8px 14px 8px 6px;
    background: color-mix(in srgb, var(--app-text, var(--vela-fg)) 2%, var(--app-panel, var(--vela-surface)));
    border-bottom: 1px solid var(--app-border, var(--vela-border));
    /* The seven tabs share the strip width: each one grows and shrinks
       equally, so the strip always fits the panel and never scrolls. */
    min-width: 0;
    overflow: hidden;
}

.vela-sp-tab {
    all: unset;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: 1 1 0;
    min-width: 0;
    height: 30px;
    padding: 0 10px;
    border-radius: 6px;
    cursor: pointer;
    color: var(--app-meta, var(--vela-fg-muted));
    font-size: 12.5px;
    font-weight: 500;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    transition: color 160ms ease, background 160ms ease;
}
.vela-sp-tab:hover { color: var(--app-text, var(--vela-fg-bright)); }
.vela-sp-tab[data-active] {
    color: var(--app-text, var(--vela-fg-bright));
    font-weight: 600;
    /* Same overlay as a hovered row. */
    background: var(--app-overlay, color-mix(in srgb, var(--vela-fg, #fff) 18%, transparent));
}

/* Column header bar: lives INSIDE the scroll container (sticky top), so it
   shares the rows' width — including the scrollbar gutter. Both the header
   and every row use ONE grid template (--sp-cols on the scroll container),
   with the same 6 px side margin + 12 px padding, so every track aligns. */
.vela-sp-cols {
    position: sticky;
    top: 0;
    z-index: 1;
    display: grid;
    grid-template-columns: var(--sp-cols);
    align-items: center;
    column-gap: 16px;
    margin: 0 6px;
    padding: 7px 12px;
    border-bottom: 1px solid var(--app-border, var(--vela-border));
    background: color-mix(in srgb, var(--app-text, var(--vela-fg)) 2%, var(--app-panel, var(--vela-surface)));
    color: var(--app-meta, var(--vela-fg-muted));
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
}
/* Column labels and their cells share the SAME left edge in every column:
   the label sits directly above the start of its data. */
.vela-sp-col-price { text-align: left; }
.vela-sp-col-change { text-align: left; }
.vela-sp-col-exchange { text-align: left; }
/* The star glyph is 13 px, centred in a 24 px button at the track's left edge,
   so its visible start sits 5 px inside the track. Inset the label by 5 px too. */
.vela-sp-col-fav { text-align: left; padding-left: 5px; }

/* Result list: fills the remaining card height, thin scrollbar. */
.vela-sp-list {
    --sp-cols: minmax(0, 1fr) 100px 96px 140px 36px;
    min-height: 0;
    flex: 1 1 auto;
    margin: 0;
    overflow: auto;
    /* Always reserve the vertical scrollbar's width. Without this, a category
       with only a few rows has no scrollbar, so its grid tracks are wider and
       every column shifts right by the scrollbar width compared with a full
       category. The stable value keeps the track positions the same either way. */
    scrollbar-gutter: stable;
    padding: 0;
}
.vela-sp-rows { padding: 8px 0 12px; }
.vela-sp-list::-webkit-scrollbar { width: 6px; }
.vela-sp-list::-webkit-scrollbar-thumb {
    background: var(--app-faint, var(--vela-scroll));
    border-radius: 4px;
    border: 2px solid transparent;
    background-clip: padding-box;
}
.vela-sp-list::-webkit-scrollbar-thumb:hover { background: var(--app-muted, var(--vela-fg-muted)); }

/* Rows: grid matching the column header, rounded, hover-tinted — command center
   row rhythm (min-h-[36px], rounded-[6px], px-2, hover uses --app-overlay).
   No per-row divider: spacing comes from the 2px gap between rows. */
.vela-sp-row {
    display: grid;
    grid-template-columns: var(--sp-cols);
    align-items: center;
    column-gap: 16px;
    min-height: 36px;
    padding: 6px 12px;
    margin: 1px 6px;
    border-radius: 6px;
    cursor: pointer;
    transition: background 120ms ease;
}
.vela-sp-row:hover, .vela-sp-row[data-highlighted] {
    background: var(--app-overlay, color-mix(in srgb, var(--vela-fg, #fff) 18%, transparent));
}

.vela-sp-asset { display: flex; align-items: center; gap: 10px; min-width: 0; }

/* Avatar: slightly smaller (28 px) to match the compact indicator-row density. */
.vela-sp-avatar {
    width: 28px;
    height: 28px;
    border-radius: 50%;
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: #fff;
    font-size: 10px;
    font-weight: 700;
}

.vela-sp-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }

/* Ticker: app text colour, 13 px bold — matches the command center row labels. */
.vela-sp-ticker {
    font-weight: 700;
    color: var(--app-text, var(--vela-fg-bright));
    font-size: 13px;
    letter-spacing: 0.01em;
    text-transform: uppercase;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* Description: 11 px meta — same as the indicators row's ROW_LEAD. */
.vela-sp-desc {
    color: var(--app-meta, var(--vela-fg-muted));
    font-size: 11px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* Price column: left-aligned (label and values share the left edge), tabular nums. */
.vela-sp-price {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 1px;
    text-align: left;
    font-variant-numeric: tabular-nums;
}
.vela-sp-price-val {
    color: var(--app-text, var(--vela-fg-bright));
    font-size: 12px;
    font-weight: 600;
    white-space: nowrap;
}
.vela-sp-price-empty { color: var(--app-meta, var(--vela-fg-muted)); font-size: 12px; }
/* 24H change column: its own grid track, left-aligned like the rest. */
.vela-sp-chg {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 1px;
    text-align: left;
    font-variant-numeric: tabular-nums;
}
.vela-sp-change { font-size: 11px; font-weight: 600; white-space: nowrap; }
.vela-sp-change[data-dir='up'] { color: var(--app-up, var(--vela-up)); }
.vela-sp-change[data-dir='down'] { color: var(--app-down, var(--vela-down)); }
.vela-sp-change[data-dir='flat'] { color: var(--app-meta, var(--vela-fg-muted)); }

/* Exchange badge: left-aligned (starts under the label), no border fill — coloured
   text only. The brand colour is the venue's own (Binance amber, Hyperliquid teal);
   unknown venues get the app's warn amber as a readable neutral accent. */
.vela-sp-venue { display: flex; justify-content: flex-start; min-width: 0; }
.vela-sp-badge {
    max-width: 100%;
    padding: 2px 0;
    background: transparent;
    border: none;
    color: var(--app-meta, var(--vela-fg-muted));
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    text-align: left;
}
/* Provider brand marks — palette-exempt: these are venue identity colours. */
.vela-sp-badge[data-p='binance'] { color: #f0b90b; }
.vela-sp-badge[data-p='hyperliquid'] { color: #50d2c1; }
.vela-sp-badge[data-p='coinbase'] { color: #0052ff; }

/* Exchange lockup: the venue's own mark + wordmark, like the Binance logo in
   the search rows (mark on the left, bold uppercase brand name beside it). */
.vela-sp-brand {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    line-height: 1;
}
.vela-sp-brand-mark {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 15px;
    height: 15px;
}
.vela-sp-brand-mark svg { width: 100%; height: 100%; display: block; }
.vela-sp-brand-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
    font-weight: 800;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: currentColor;
}
.vela-sp-brand[data-p='binance'] { color: #f0b90b; }
.vela-sp-brand[data-p='binance'] .vela-sp-brand-name {
    font-family: 'Segoe UI', 'Trebuchet MS', Arial, sans-serif !important;
    font-weight: 800;
    letter-spacing: 0.05em;
}
.vela-sp-brand[data-p='hyperliquid'] { color: #50d2c1; }
.vela-sp-brand[data-p='hyperliquid'] .vela-sp-brand-name {
    font-family: 'Segoe UI', 'Trebuchet MS', Arial, sans-serif !important;
    font-weight: 700;
    letter-spacing: 0.03em;
}
.vela-sp-brand[data-p='coinbase'] { color: #0052ff; }
.vela-sp-brand[data-p='coinbase'] .vela-sp-brand-name {
    font-family: 'Segoe UI', 'Trebuchet MS', Arial, sans-serif !important;
    font-weight: 700;
    letter-spacing: 0.01em;
}

/* Empty state. */
.vela-sp-empty {
    padding: 40px 16px;
    color: var(--app-meta, var(--vela-fg-muted));
    font-size: 13px;
    text-align: center;
}

/* Group expander chevron. */
.vela-sp-expander {
    all: unset;
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    border-radius: 5px;
    cursor: pointer;
    color: var(--app-muted, var(--vela-fg-muted));
    transition: background 120ms ease, color 120ms ease;
}
.vela-sp-expander:hover {
    background: var(--app-hover, var(--vela-surface-elev));
    color: var(--app-text, var(--vela-fg));
}

/* Favourite (watchlist) diamond: same teal accent as the indicators dialog. */
.vela-sp-fav { display: flex; justify-content: flex-start; }
.vela-sp-star {
    all: unset;
    flex: none;
    width: 24px;
    height: 24px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 4px;
    color: var(--app-muted, var(--vela-fg-muted));
    cursor: pointer;
    opacity: 0.35;
    transition: opacity 120ms ease, color 120ms ease;
}
.vela-sp-row:hover .vela-sp-star, .vela-sp-star[data-on="1"] { opacity: 1; }
.vela-sp-star[data-on="1"] { color: #50d2c1; }
.vela-sp-star:hover { background: var(--app-hover, var(--vela-hover)); color: #80e8db; opacity: 1; }

/* Member rows (expanded futures group) are indented. */
.vela-sp-row[data-member] .vela-sp-asset { padding-left: 26px; }

/* ── Mobile (fullscreen): strip scrolls, list fills. ────────────────────── */
[data-layout='mobile'] .vela-dialog.vela-sp-dialog {
    width: 100%;
    max-width: none;
    height: auto;
    max-height: none;
}
[data-layout='mobile'] .vela-sp-tabs { overflow-x: auto; scrollbar-width: none; }
[data-layout='mobile'] .vela-sp-tabs::-webkit-scrollbar { display: none; }
[data-layout='mobile'] .vela-sp-tab { flex: none; padding: 0 14px; }
[data-layout='mobile'] .vela-sp-list { flex: 1 1 auto; max-height: none; margin-bottom: 0; }
[data-layout='mobile'] .vela-sp-list { --sp-cols: minmax(0, 1fr) 108px 34px; }
[data-layout='mobile'] .vela-sp-price,
[data-layout='mobile'] .vela-sp-chg,
[data-layout='mobile'] .vela-sp-col-price,
[data-layout='mobile'] .vela-sp-col-change { display: none; }
`;

/** Known venue lockups: official mark (inline SVG, currentColor) + brand wordmark. */
const VENUE_MARKS: Record<string, { label?: string; mark: string }> = {
    binance: {
        label: 'Binance',
        mark:
            '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
            '<path d="M7.0679 12L5.03779 14.0301L3.00256 12L5.03268 9.96989L7.0679 12ZM12.0026 7.06534L15.485 10.5477L17.5151 8.51761L12.0026 3L6.48495 8.51761L8.51506 10.5477L12.0026 7.06534ZM18.9673 9.96989L16.9372 12L18.9673 14.0301L20.9975 12L18.9673 9.96989ZM12.0026 16.9347L8.52018 13.4523L6.49006 15.4824L12.0026 21L17.5151 15.4824L15.485 13.4523L12.0026 16.9347ZM12.0026 14.0301L14.0327 12L12.0026 9.96989L9.96734 12L12.0026 14.0301Z"/>' +
            '</svg>',
    },
    hyperliquid: {
        label: 'Hyperliquid',
        mark:
            '<svg viewBox="0 0 24 24" aria-hidden="true">' +
            '<circle cx="12" cy="12" r="10" fill="currentColor"/>' +
            '<path fill="#0b0b0b" d="M8.2 7.5v9h2.1v-3.4h1.6v3.4h2.1v-9h-2.1v3.6h-1.6V7.5Z"/>' +
            '</svg>',
    },
    coinbase: {
        label: 'Coinbase',
        mark:
            '<svg viewBox="0 0 24 24" aria-hidden="true">' +
            '<circle cx="12" cy="12" r="10" fill="currentColor"/>' +
            '<path fill="#fff" d="M12 6.8a5.2 5.2 0 1 0 0 10.4 5.1 5.1 0 0 0 3.6-1.45l-1.6-1.6A2.8 2.8 0 1 1 12 9.2c.78 0 1.5.3 2 .8l1.6-1.6A5.1 5.1 0 0 0 12 6.8Z"/>' +
            '</svg>',
    },
};

export interface SymbolPickerOptions {
    /** `provider` is the venue of the chosen row — absent only for a source that has none. */
    /** Called with the CHOSEN symbol — `EXCHANGE:`-prefixed when the row named a venue,
     *  so the selection pins the venue the user actually pointed at. */
    onSelect: (symbol: string) => void;
    onOpenChange?: (open: boolean) => void;
    host?: HTMLElement;
    /** The row's icon URL — routed to the descriptor's OWNING provider
     *  (`resolveSymbolIcon`). Absent or `undefined` per row ⇒ the initials badge. */
    iconFor?: (d: SymbolDescriptor) => string | undefined;
}

/** Rows rendered per page — the list GROWS by this much every time the scroll nears the
 *  bottom, so a 13k-symbol venue browses whole without ever rendering 13k rows up front. */
const PAGE = 100;

export class SymbolPicker {
    private readonly dialog: Dialog;
    private readonly input: HTMLInputElement;
    private readonly list: HTMLElement;
    /** Row container inside the scroll element (the sticky column header sits above it). */
    private readonly rowsEl: HTMLElement;
    /** Column header bar (sticky top row). */
    private readonly colsEl: HTMLElement;
    private source: () => readonly SymbolDescriptor[] = () => [];
    private rows: SymbolDescriptor[] = [];
    private highlighted = 0;
    private seed = '';
    private activeTab = 'All';
    private tabs!: HTMLElement;
    private visible = PAGE;
    /** The last filter pass returned fewer raw rows than asked — the pool is drained
     *  (checked BEFORE folding: folding shortens pages without meaning exhaustion). */
    private exhausted = false;
    /** Group rows currently expanded (venue-scoped keys) — members shown inline. */
    private readonly expanded = new Set<string>();
    /** The ranked pool cache — `key` fingerprints the raw pool the ranking ran on. */
    private ranked: { key: string; result: SymbolDescriptor[] } | null = null;
    private ranking = false;

    constructor(private readonly opts: SymbolPickerOptions) {
        const doc = (opts.host ?? document.body).ownerDocument;
        injectStyles(STYLE_ID, CSS, doc);

        this.input = doc.createElement('input');
        this.input.className = 'vela-sp-input';
        this.input.placeholder = 'Search symbol or contract…';
        this.input.setAttribute('spellcheck', 'false');
        const searchRow = doc.createElement('div');
        searchRow.className = 'vela-sp-searchrow';
        searchRow.append(iconEl('search', doc), this.input);
        this.tabs = doc.createElement('div');
        this.tabs.className = 'vela-sp-tabs';
        const head = doc.createElement('div');
        head.className = 'vela-sp-head';
        for (const t of ['All', 'Stocks', 'ETFs', 'Crypto', 'Futures', 'Forex', 'Commodities']) {
            const b = doc.createElement('button');
            b.className = 'vela-sp-tab';
            b.textContent = t;
            if (t === this.activeTab) b.dataset.active = '1';
            b.addEventListener('click', () => {
                this.activeTab = t;
                for (const c of this.tabs.children) delete (c as HTMLElement).dataset.active;
                b.dataset.active = '1';
                this.refresh();
            });
            this.tabs.appendChild(b);
        }
        // Column header bar: one span per column, same order and classes as the rows.
        this.colsEl = doc.createElement('div');
        this.colsEl.className = 'vela-sp-cols';
        this.colsEl.setAttribute('aria-hidden', 'true');
        for (const h of HEADERS) {
            const cell = doc.createElement('span');
            if (h.cls) cell.className = h.cls;
            cell.textContent = h.label;
            this.colsEl.appendChild(cell);
        }
        head.append(this.tabs);
        this.list = doc.createElement('div');
        this.list.className = 'vela-sp-list';
        this.rowsEl = doc.createElement('div');
        this.rowsEl.className = 'vela-sp-rows';
        // The column header and rows scroll together in one container, so the
        // header shares the rows' exact width and the columns stay aligned.
        this.list.append(this.colsEl, this.rowsEl);
        // Infinite scroll: nearing the bottom grows the page and APPENDS the new rows —
        // `filterSymbols` is a pure re-run with a larger limit whose result is a stable
        // superset (same ranking, same order), so appended rows never reshuffle the ones
        // already on screen. A short page (rows < visible) means the pool is exhausted.
        this.list.addEventListener('scroll', () => {
            if (this.exhausted) return;
            if (this.list.scrollTop + this.list.clientHeight < this.list.scrollHeight - 200) return;
            this.visible += PAGE;
            this.grow();
        });

        this.dialog = new Dialog({
            title: 'Symbol Search',
            host: opts.host,
            // Same as the indicators and settings panels: the card can be dragged by
            // bare header space (the search field and close button keep their own
            // gestures). On mobile the shell fullscreens the card and the kit CSS
            // nulls the drag transform, so this is desktop-only in effect.
            draggable: true,
            // Contained: the overlay is pinned to the workspace instead of the
            // viewport. Fixed positioning centred the card on the window, so the
            // chart area's right edge (the side panel) clipped the Fav column.
            contained: true,
            className: 'vela-sp-dialog',
            align: 'center',
            closeOnInteractOutside: true,
            flush: true,
            content: (body) => body.append(head, this.list),
            onOpenChange: (open) => {
                if (open) {
                    this.input.value = this.seed.toUpperCase();
                    this.seed = '';
                    this.refresh();
                    // Focus after the machine settles its own focus management.
                    setTimeout(() => {
                        this.input.focus();
                        this.input.setSelectionRange(this.input.value.length, this.input.value.length);
                    }, 0);
                } else {
                    // Every close path (pick, Escape, X, outside tap) — a field still
                    // focused when it leaves the screen keeps iOS's focus-zoom alive.
                    this.input.blur();
                }
                opts.onOpenChange?.(open);
            },
        });

        this.dialog.titleEl.classList.add('vela-sp-title');
        // Put the search bar in the header row, between the title and the close button —
        // same layout as the command center panel.
        const header = this.dialog.panel.querySelector('.vela-dialog-header');
        const close = header?.querySelector('.vela-dialog-close');
        if (header && close) header.insertBefore(searchRow, close);

        this.input.addEventListener('input', () => {
            const next = this.input.value.toUpperCase();
            if (this.input.value !== next) {
                const start = this.input.selectionStart;
                const end = this.input.selectionEnd;
                this.input.value = next;
                if (start != null && end != null) this.input.setSelectionRange(start, end);
            }
            this.refresh();
        });
        this.input.addEventListener('keydown', (e) => {
            if (e.key === 'ArrowDown') this.moveHighlight(1);
            else if (e.key === 'ArrowUp') this.moveHighlight(-1);
            else if (e.key === 'Enter') {
                const pick = this.rows[this.highlighted];
                if (pick) this.pick(pick);
                return;
            } else return;
            // ArrowLeft/Right stay with the input (caret movement) — groups expand by mouse.
            e.preventDefault();
        });
        this.list.addEventListener('click', (e) => {
            const target = e.target as HTMLElement;
            const row = target.closest<HTMLElement>('.vela-sp-row');
            if (!row) return;
            const s = this.rows[Number(row.dataset.i)];
            if (!s) return;
            if (target.closest('.vela-sp-star')) {
                const fav = symbolFavorite();
                if (fav) {
                    fav.toggleFavorite(s.ticker, s);
                    const btn = target.closest<HTMLElement>('.vela-sp-star')!;
                    const nowFav = fav.isFavorite(s.ticker);
                    btn.replaceChildren(iconEl(nowFav ? 'diamond-filled' : 'diamond', this.list.ownerDocument));
                    if (nowFav) btn.dataset.on = '1';
                    else delete btn.dataset.on;
                }
            } else if (target.closest('.vela-sp-expander')) {
                this.toggleExpand(s);
            } else {
                this.pick(s);
            }
        });
    }

    /** Wire where symbols come from (re-called on every widget rebuild). */
    setSource(source: () => readonly SymbolDescriptor[]): void {
        this.source = source;
    }

    open(initialQuery = ''): void {
        this.seed = initialQuery;
        this.dialog.show();
    }

    get isOpen(): boolean {
        return this.dialog.open;
    }

    /** Text typed at the picker that never reached its field: closed, it opens seeded
     *  with the text; open (the field takes focus a tick after the dialog does, and a
     *  fast typist's next key lands in that tick), it extends the query. */
    type(text: string): void {
        if (!this.isOpen) {
            this.open(text);
            return;
        }
        this.input.value = (this.input.value + text).toUpperCase();
        this.refresh();
    }

    close(): void {
        this.dialog.hide(); // onOpenChange(false) blurs the field (iOS focus-zoom)
    }

    destroy(): void {
        this.dialog.destroy();
    }

    /** Route a row activation: a GROUP row loads its default member (the root itself is
     *  listed, never loadable), any other row loads itself. */
    private pick(s: SymbolDescriptor): void {
        const target = isGroupRow(s) ? (defaultMemberOf(this.pool(), s) ?? s) : s;
        this.select(target.ticker, target.prefix ?? target.provider, this.opts.onSelect);
    }

    /** Expand/collapse a group row IN PLACE — same query, same page, same scroll; only
     *  the member rows under the group appear or go. */
    private toggleExpand(s: SymbolDescriptor): void {
        const key = groupKeyOf(s);
        if (!this.expanded.delete(key)) this.expanded.add(key);
        const scrollTop = this.list.scrollTop;
        const focus = this.rows[this.highlighted];
        this.rows = this.computeRows();
        this.rowsEl.replaceChildren();
        this.rows.forEach((row, i) => this.rowsEl.appendChild(this.rowEl(row, i)));
        const at = focus ? this.rows.indexOf(focus) : -1;
        this.highlighted = at >= 0 ? at : Math.min(this.highlighted, Math.max(0, this.rows.length - 1));
        this.renderHighlight();
        this.list.scrollTop = scrollTop;
    }

    private select(ticker: string, venue: string | undefined, onSelect: (symbol: string) => void): void {
        this.close();
        // The prefix IS the disambiguation: several venues may list this ticker, and the
        // user picked a specific row — a bare ticker would re-resolve by declaration order.
        // The committed form is the CANONICAL one: the listing prefix when the data
        // declares it (`NASDAQ:AAPL`), the provider name otherwise (`binance:BTCUSDT`).
        onSelect(venue ? `${venue}:${ticker}` : ticker);
    }

    private moveHighlight(delta: number): void {
        if (!this.rows.length) return;
        this.highlighted = Math.min(this.rows.length - 1, Math.max(0, this.highlighted + delta));
        this.renderHighlight();
    }

    private renderHighlight(): void {
        [...this.rowsEl.children].forEach((el, i) => {
            if (i === this.highlighted) {
                (el as HTMLElement).dataset.highlighted = '1';
                (el as HTMLElement).scrollIntoView({ block: 'nearest' });
            } else delete (el as HTMLElement).dataset.highlighted;
        });
    }

    /** The picker's pool: the source, shaped by the registered symbol ranking. Cached —
     *  the hook runs when the pool CHANGES (an index lands or refreshes), never per
     *  keystroke; an async hook resolves onto the next repaint (stale-while-revalidate
     *  in between, the raw pool before the first resolve). */
    private pool(): readonly SymbolDescriptor[] {
        const raw = this.source();
        const hook = symbolRanking();
        if (!hook) return raw;
        const key = `${raw.length}:${raw[0]?.ticker ?? ''}:${raw[raw.length - 1]?.ticker ?? ''}`;
        if (this.ranked?.key !== key && !this.ranking) {
            this.ranking = true;
            Promise.resolve([...raw])
                .then((copy) => hook(copy))
                .then((out) => {
                    this.ranked = { key, result: dedupeSymbols(out) };
                })
                .catch((err) => {
                    console.warn('[vela] symbol ranking failed — pool order kept:', err);
                    this.ranked = { key, result: [...raw] };
                })
                .finally(() => {
                    this.ranking = false;
                    this.refresh(); // repaint the (possibly open) list with the ranked pool
                });
        }
        return this.ranked?.result ?? raw;
    }

    private computeRows(): SymbolDescriptor[] {
        const TAB_TYPES: Record<string, string[]> = { Crypto: ['crypto'], Stocks: ['stock'], ETFs: ['etf'], Futures: ['futures', 'root'], Forex: ['forex'], Commodities: ['commodity'] };
        const all = this.pool();
        const pool =
            this.activeTab === 'All'
                ? all
                : all.filter((s) => TAB_TYPES[this.activeTab]?.includes((s.type ?? '').toLowerCase()) || (this.activeTab === 'Crypto' && (s.type ?? '').toLowerCase() === 'futures'));
        // A registered ranking OWNS the empty-query head — the built-in majors pin
        // stands down and the pool's own order shows.
        const filtered = filterSymbols(pool, this.input.value, this.visible, symbolRanking() ? false : TOP_TICKERS);
        this.exhausted = filtered.length < this.visible;
        const folded = foldGroups(filtered);
        if (!this.expanded.size) return folded;
        // Splice each EXPANDED group's members right under its row — every member of the
        // group (the full pool knows them all, whatever the query matched), minus any
        // already standing on its own row elsewhere in the list.
        const keyOf = (s: SymbolDescriptor): string => `${(s.prefix ?? s.provider ?? '').toLowerCase()}:${s.ticker.toUpperCase()}`;
        const present = new Set(folded.map(keyOf));
        const out: SymbolDescriptor[] = [];
        for (const s of folded) {
            out.push(s);
            if (!isGroupRow(s) || !this.expanded.has(groupKeyOf(s))) continue;
            for (const m of groupMembers(all, s)) {
                if (present.has(keyOf(m))) continue;
                present.add(keyOf(m));
                out.push(m);
            }
        }
        return out;
    }

    private refresh(): void {
        const doc = this.list.ownerDocument;
        this.visible = PAGE; // a new query/tab starts back at one page
        this.rows = this.computeRows();
        this.highlighted = 0;
        this.rowsEl.replaceChildren();
        if (!this.rows.length) {
            const empty = doc.createElement('div');
            empty.className = 'vela-sp-empty';
            empty.textContent = this.input.value ? 'No symbols match.' : 'No symbols indexed (provider still loading?).';
            this.rowsEl.appendChild(empty);
            return;
        }
        this.rows.forEach((s, i) => this.rowsEl.appendChild(this.rowEl(s, i)));
        this.renderHighlight();
    }

    /** Append the page the grown `visible` just uncovered — rows already on screen stay put. */
    private grow(): void {
        const already = this.rows.length;
        this.rows = this.computeRows();
        for (let i = already; i < this.rows.length; i++) this.rowsEl.appendChild(this.rowEl(this.rows[i]!, i));
    }

    /** One row element: wrapper attributes + the four cells, in column order. */
    private rowEl(s: SymbolDescriptor, index: number): HTMLElement {
        const doc = this.list.ownerDocument;
        const el = doc.createElement('div');
        el.className = 'vela-sp-row';
        el.dataset.i = String(index);
        el.dataset.ticker = s.ticker;
        // The venue the user is pointing at travels with the pick — the same ticker can be
        // listed by several providers, and dropping it would silently route to another one.
        // The LISTING prefix wins over the provider id: it is the canonical spelling.
        const venue = s.prefix ?? s.provider;
        if (venue) el.dataset.venue = venue;
        if (isGroupRow(s)) el.dataset.group = '1';
        else if (s.group != null && this.expanded.has(groupKeyOf(s))) el.dataset.member = '1';
        el.append(this.assetCell(s), this.priceCell(s), this.changeCell(s), this.venueCell(s), this.favCell(s));
        return el;
    }

    /** Asset cell: avatar, ticker + description, group expander. */
    private assetCell(s: SymbolDescriptor): HTMLElement {
        const doc = this.list.ownerDocument;
        const av = tickerIconEl(doc, baseOf(s), s.ticker, 'vela-sp-avatar', this.opts.iconFor?.(s));
        const main = doc.createElement('span');
        main.className = 'vela-sp-main';
        const t = doc.createElement('span');
        t.className = 'vela-sp-ticker';
        t.textContent = s.ticker;
        const d = doc.createElement('span');
        d.className = 'vela-sp-desc';
        d.textContent = s.description ?? (s.type ?? '');
        main.append(t, d);
        const asset = doc.createElement('span');
        asset.className = 'vela-sp-asset';
        asset.append(av, main);
        if (isGroupRow(s)) {
            // The chevron unfolds the members inline; the row itself LOADS (the default
            // member) — a root must never be a dead click.
            const expander = doc.createElement('button');
            expander.className = 'vela-sp-expander';
            expander.setAttribute('aria-label', 'Show contracts');
            expander.appendChild(iconEl(this.expanded.has(groupKeyOf(s)) ? 'chevron-down' : 'chevron-right', doc));
            asset.appendChild(expander);
        }
        return asset;
    }

    /** Price cell: live quote price when the provider has one, else an em dash. */
    private priceCell(s: SymbolDescriptor): HTMLElement {
        const doc = this.list.ownerDocument;
        const price = doc.createElement('span');
        price.className = 'vela-sp-price';
        const quote = symbolQuote()?.(s.ticker);
        if (quote) {
            const val = doc.createElement('span');
            val.className = 'vela-sp-price-val';
            val.textContent = `$${fmtPrice(quote.price)}`;
            price.appendChild(val);
        } else {
            const empty = doc.createElement('span');
            empty.className = 'vela-sp-price-empty';
            empty.textContent = '—';
            price.appendChild(empty);
        }
        return price;
    }

    /** 24H change cell: percent change when there is a quote, else an em dash. */
    private changeCell(s: SymbolDescriptor): HTMLElement {
        const doc = this.list.ownerDocument;
        const cell = doc.createElement('span');
        cell.className = 'vela-sp-chg';
        const quote = symbolQuote()?.(s.ticker);
        if (quote) {
            const chg = doc.createElement('span');
            chg.className = 'vela-sp-change';
            chg.dataset.dir = quote.changePct > 0 ? 'up' : quote.changePct < 0 ? 'down' : 'flat';
            chg.textContent = `${quote.changePct >= 0 ? '+' : ''}${quote.changePct.toFixed(2)}%`;
            cell.appendChild(chg);
        } else {
            const empty = doc.createElement('span');
            empty.className = 'vela-sp-price-empty';
            empty.textContent = '—';
            cell.appendChild(empty);
        }
        return cell;
    }

    /** Exchange cell: known venue lockup (mark + wordmark), else a plain venue badge. */
    private venueCell(s: SymbolDescriptor): HTMLElement {
        const doc = this.list.ownerDocument;
        const venue = s.prefix ?? s.provider;
        const venueCell = doc.createElement('span');
        venueCell.className = 'vela-sp-venue';
        if (!venue) return venueCell;
        const key = (s.provider ?? venue).toLowerCase();
        const brand = VENUE_MARKS[key];
        if (brand) {
            // Known venue: its own logo mark + brand wordmark.
            const lockup = doc.createElement('span');
            lockup.className = 'vela-sp-brand';
            lockup.dataset.p = key;
            lockup.title = venue;
            const mark = doc.createElement('span');
            mark.className = 'vela-sp-brand-mark';
            mark.setAttribute('aria-hidden', 'true');
            mark.innerHTML = brand.mark;
            const name = doc.createElement('span');
            name.className = 'vela-sp-brand-name';
            name.textContent = brand.label ?? venue;
            lockup.append(mark, name);
            venueCell.appendChild(lockup);
        } else {
            const badge = doc.createElement('span');
            badge.className = 'vela-sp-badge';
            // Brand colors key on the PROVIDER id; the visible text is the venue label.
            badge.dataset.p = s.provider ?? venue;
            badge.textContent = venue;
            venueCell.appendChild(badge);
        }
        return venueCell;
    }

    /** Favourite cell: the watchlist diamond toggle. */
    private favCell(s: SymbolDescriptor): HTMLElement {
        const doc = this.list.ownerDocument;
        const favCell = doc.createElement('span');
        favCell.className = 'vela-sp-fav';
        const fav = symbolFavorite();
        if (fav) {
            const star = doc.createElement('button');
            star.className = 'vela-sp-star';
            const isFav = fav.isFavorite(s.ticker);
            star.appendChild(iconEl(isFav ? 'diamond-filled' : 'diamond', doc));
            if (isFav) star.dataset.on = '1';
            star.title = isFav ? 'Remove from Wishlist' : 'Add to Wishlist';
            favCell.appendChild(star);
        }
        return favCell;
    }
}
