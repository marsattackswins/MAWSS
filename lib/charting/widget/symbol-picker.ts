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
/* The dialog body is flush (a flex column): search + market tabs are a fixed head
   and the result list is the ONLY scroller, in both layouts. A sticky head over a
   scrolling padded body is not an option — browsers pin sticky boxes to the
   scroller's content box, so the head lands one padding below the top and covers
   the first row. */
.vela-sp-dialog { width: min(760px, 94vw); max-width: min(760px, 94vw); }
/* Top block: the title bar and the search block share one tint, closed by the rail —
   the same palette the settings panel uses for its header (4.5% wash + soft rule). */
.vela-sp-dialog .vela-dialog-header {
    gap: 10px;
    padding: 12px 12px 12px 16px;
    background: color-mix(in srgb, var(--vela-fg) 4.5%, var(--vela-surface));
    border-bottom: 1px solid color-mix(in srgb, var(--vela-border) 70%, transparent);
}
.vela-dialog-title.vela-sp-title { display: flex; align-items: center; gap: 8px; font-size: 15px; }
.vela-sp-head {
    flex: none;
    padding: var(--vela-space-4) var(--vela-space-4) 0;
    background: color-mix(in srgb, var(--vela-fg) 4.5%, var(--vela-surface));
}
.vela-sp-searchrow {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 40px;
    padding: 0 12px;
    background: color-mix(in srgb, var(--vela-fg) 4%, var(--vela-surface));
    border: 1px solid var(--vela-border);
    border-radius: 8px;
    transition: border-color var(--vela-dur-fast) ease, background var(--vela-dur-fast) ease;
}
.vela-sp-searchrow:focus-within { border-color: var(--vela-border-strong); background: var(--vela-surface); }
.vela-sp-searchrow .vela-icon { color: var(--vela-fg-muted); }
.vela-sp-input {
    flex: 1;
    background: transparent;
    color: var(--vela-fg);
    border: none;
    font-size: 13px;
    outline: none;
    text-transform: uppercase;
}
.vela-sp-input::placeholder { text-transform: none; color: var(--vela-fg-muted); }
/* Asset-class strip: a full-bleed rail like the settings panel's — a hairline band
   with the tabs spread edge to edge and colour-only states. */
.vela-sp-tabs {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    margin: 12px calc(var(--vela-space-4) * -1) 0;
    padding: 8px 2px;
    background: color-mix(in srgb, var(--vela-fg) 2%, var(--vela-surface));
    border-bottom: 1px solid var(--vela-border);
}
.vela-sp-tab {
    all: unset;
    display: inline-flex;
    align-items: center;
    flex: none;
    height: 30px;
    padding: 0 14px;
    border-radius: 6px;
    cursor: pointer;
    color: var(--vela-fg-muted);
    font-size: 12.5px;
    font-weight: 500;
    white-space: nowrap;
    transition: color 160ms ease;
}
.vela-sp-tab:hover, .vela-sp-tab[data-active] { color: var(--vela-fg-bright); }
.vela-sp-cols, .vela-sp-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 130px 104px 34px;
    align-items: center;
    column-gap: 12px;
}
.vela-sp-cols {
    margin: 0 calc(var(--vela-space-4) * -1);
    padding: 8px var(--vela-space-4);
    border-bottom: 1px solid var(--vela-border);
    background: color-mix(in srgb, var(--vela-surface-elev) 35%, transparent);
    color: var(--vela-fg-muted);
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
}
.vela-sp-col-price { text-align: right; }
.vela-sp-col-exchange { text-align: right; }
.vela-sp-col-fav { text-align: right; }
/* Mobile (fullscreen dialog): the asset-class strip scrolls sideways instead of
   overflowing the body, and the result list stops capping itself — it fills the
   rest of the screen. The bottom inset (+ safe area) is the kit's: every mobile
   dialog body carries it, flush or not, so the list adds none of its own. */
[data-layout='mobile'] .vela-sp-tabs { overflow-x: auto; scrollbar-width: none; }
[data-layout='mobile'] .vela-sp-tabs::-webkit-scrollbar { display: none; }
[data-layout='mobile'] .vela-sp-list { flex: 1 1 auto; max-height: none; margin-bottom: 0; }
[data-layout='mobile'] .vela-sp-cols,
[data-layout='mobile'] .vela-sp-row { grid-template-columns: minmax(0, 1fr) 92px 34px; }
[data-layout='mobile'] .vela-sp-price,
[data-layout='mobile'] .vela-sp-col-price { display: none; }
.vela-sp-list {
    min-height: 0;
    margin: 0;
    max-height: 46vh;
    overflow: auto;
}
.vela-sp-list::-webkit-scrollbar { width: 8px; }
.vela-sp-list::-webkit-scrollbar-thumb {
    background: var(--vela-scroll);
    border-radius: 4px;
    border: 2px solid transparent;
    background-clip: padding-box;
}
.vela-sp-row {
    padding: 9px var(--vela-space-4);
    border-bottom: 1px solid color-mix(in srgb, var(--vela-border) 60%, transparent);
    cursor: pointer;
}
.vela-sp-row:hover, .vela-sp-row[data-highlighted] { background: var(--vela-hover); }
.vela-sp-asset { display: flex; align-items: center; gap: 11px; min-width: 0; }
.vela-sp-avatar {
    width: 30px;
    height: 30px;
    border-radius: 50%;
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--vela-fg-on-fill);
    font-size: var(--vela-font-size-sm);
    font-weight: 700;
}
.vela-sp-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.vela-sp-ticker {
    font-weight: 700;
    color: var(--vela-fg-bright);
    font-size: 13px;
    letter-spacing: 0.01em;
    text-transform: uppercase;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.vela-sp-desc { color: var(--vela-fg-muted); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.vela-sp-price { display: flex; flex-direction: column; align-items: flex-end; gap: 2px; text-align: right; font-variant-numeric: tabular-nums; }
.vela-sp-price-val { color: var(--vela-fg-bright); font-size: 12px; font-weight: 600; white-space: nowrap; }
.vela-sp-price-empty { color: var(--vela-fg-muted); font-size: 12px; }
.vela-sp-change { font-size: 11px; font-weight: 600; white-space: nowrap; }
.vela-sp-change[data-dir='up'] { color: var(--vela-up); }
.vela-sp-change[data-dir='down'] { color: var(--vela-down); }
.vela-sp-change[data-dir='flat'] { color: var(--vela-fg-muted); }
.vela-sp-venue { display: flex; justify-content: flex-end; min-width: 0; }
.vela-sp-badge {
    max-width: 100%;
    padding: 3px 7px;
    border-radius: 4px;
    border: 1px solid var(--vela-border);
    background: transparent;
    color: var(--vela-fg-muted);
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
/* Provider brand marks — fixed by the venue, deliberately outside the theme palette. */
.vela-sp-badge[data-p='binance'] { color: #f0b90b; } /* palette-exempt: venue brand mark */
.vela-sp-badge[data-p='hyperliquid'] { color: #50d2c1; } /* palette-exempt: venue brand mark */
.vela-sp-empty { padding: var(--vela-space-4); color: var(--vela-fg-muted); text-align: center; }
/* Grouped listings (futures roots): the chevron unfolds members inline, indented. */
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
    color: var(--vela-fg-muted);
}
.vela-sp-expander:hover { background: var(--vela-surface-elev); color: var(--vela-fg); }
.vela-sp-fav { display: flex; justify-content: flex-end; }
.vela-sp-star {
    all: unset;
    flex: none;
    width: 24px;
    height: 24px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 4px;
    color: var(--vela-fg-muted);
    cursor: pointer;
    opacity: 0.35;
    transition: opacity 0.15s ease, color 0.15s ease;
}
.vela-sp-row:hover .vela-sp-star, .vela-sp-star[data-on="1"] { opacity: 1; }
.vela-sp-star[data-on="1"] { color: #50d2c1; }
.vela-sp-star:hover { color: #80e8db; }

.vela-sp-row[data-member] .vela-sp-asset { padding-left: 26px; }
`;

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
        const cols = doc.createElement('div');
        cols.className = 'vela-sp-cols';
        for (const [label, cls] of [
            ['Asset', ''],
            ['Price / 24H', 'vela-sp-col-price'],
            ['Exchange', 'vela-sp-col-exchange'],
            ['Fav', 'vela-sp-col-fav'],
        ] as const) {
            const cell = doc.createElement('span');
            if (cls) cell.className = cls;
            cell.textContent = label;
            cols.appendChild(cell);
        }
        head.append(searchRow, this.tabs, cols);
        this.list = doc.createElement('div');
        this.list.className = 'vela-sp-list';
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
            className: 'vela-sp-dialog',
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
        this.list.replaceChildren();
        this.rows.forEach((r, i) => this.list.appendChild(this.rowEl(r, i)));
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
        [...this.list.children].forEach((el, i) => {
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
        this.list.replaceChildren();
        if (!this.rows.length) {
            const empty = doc.createElement('div');
            empty.className = 'vela-sp-empty';
            empty.textContent = this.input.value ? 'No symbols match.' : 'No symbols indexed (provider still loading?).';
            this.list.appendChild(empty);
            return;
        }
        this.rows.forEach((s, i) => this.list.appendChild(this.rowEl(s, i)));
        this.renderHighlight();
    }

    /** Append the page the grown `visible` just uncovered — rows already on screen stay put. */
    private grow(): void {
        const already = this.rows.length;
        this.rows = this.computeRows();
        this.rows.slice(already).forEach((s, j) => this.list.appendChild(this.rowEl(s, already + j)));
    }

    private rowEl(s: SymbolDescriptor, i: number): HTMLElement {
        const doc = this.list.ownerDocument;
        const row = doc.createElement('div');
        row.className = 'vela-sp-row';
        row.dataset.i = String(i);
        row.dataset.ticker = s.ticker;
        // The venue the user is pointing at travels with the pick — the same ticker can be
        // listed by several providers, and dropping it would silently route to another one.
        // The LISTING prefix wins over the provider id: it is the canonical spelling.
        const venue = s.prefix ?? s.provider;
        if (venue) row.dataset.venue = venue;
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
            row.dataset.group = '1';
            const expander = doc.createElement('button');
            expander.className = 'vela-sp-expander';
            expander.setAttribute('aria-label', 'Show contracts');
            expander.appendChild(iconEl(this.expanded.has(groupKeyOf(s)) ? 'chevron-down' : 'chevron-right', doc));
            asset.appendChild(expander);
        } else if (s.group != null && this.expanded.has(groupKeyOf(s))) row.dataset.member = '1';
        row.appendChild(asset);
        const price = doc.createElement('span');
        price.className = 'vela-sp-price';
        const quote = symbolQuote()?.(s.ticker);
        if (quote) {
            const val = doc.createElement('span');
            val.className = 'vela-sp-price-val';
            val.textContent = `$${fmtPrice(quote.price)}`;
            const chg = doc.createElement('span');
            chg.className = 'vela-sp-change';
            chg.dataset.dir = quote.changePct > 0 ? 'up' : quote.changePct < 0 ? 'down' : 'flat';
            chg.textContent = `${quote.changePct >= 0 ? '+' : ''}${quote.changePct.toFixed(2)}%`;
            price.append(val, chg);
        } else {
            const empty = doc.createElement('span');
            empty.className = 'vela-sp-price-empty';
            empty.textContent = '—';
            price.appendChild(empty);
        }
        row.appendChild(price);
        const venueCell = doc.createElement('span');
        venueCell.className = 'vela-sp-venue';
        if (venue) {
            const badge = doc.createElement('span');
            badge.className = 'vela-sp-badge';
            // Brand colors key on the PROVIDER id; the visible text is the venue label.
            badge.dataset.p = s.provider ?? venue;
            badge.textContent = venue;
            venueCell.appendChild(badge);
        }
        row.appendChild(venueCell);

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
        row.appendChild(favCell);

        return row;
    }
}
