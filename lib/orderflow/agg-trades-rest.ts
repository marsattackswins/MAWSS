/**
 * Bounded REST backfill for the forming bar.
 *
 * The socket only sees trades from its subscribe moment on, so the forming
 * bar's delta starts at zero. This fetches the bar's aggregate trades from
 * MAWS's own `/api/binance/aggTrades` proxy (never Binance directly, so the
 * browser origin, CORS and the app's network policy all stay in charge) and
 * hands them to `DeltaTracker.ingestBackfill`.
 *
 * Budgets, from Binance's Compressed/Aggregate Trades List:
 * https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Compressed-Aggregate-Trades-List
 * - `limit` max 1000 per page,
 * - the endpoint costs IP weight 20 per request,
 * - a time window must be under one hour.
 * So a backfill walks at most `AGG_TRADES_MAX_PAGES` pages (one request per
 * page) and each symbol is backfilled at most once per cooldown; a failed or
 * incomplete backfill is reported as incomplete and the view labels the bar
 * "since connect" rather than pretending it is complete.
 */
import { toBinanceSymbol } from "@/lib/market/binance-intervals";
import { appSymbolForStreams, normalizeAggTradeRows, type AggTrade } from "./agg-trade";

export const AGG_TRADES_PAGE_LIMIT = 1_000;
/** Two pages by default: IP weight 40 and enough for most forming bars. */
export const AGG_TRADES_DEFAULT_PAGES = 2;
/** Hard cap on pages per backfill, keeping the IP weight bounded. */
export const AGG_TRADES_MAX_PAGES = 4;
/** One backfill per symbol inside this window (no stampede on remount). */
export const BACKFILL_COOLDOWN_MS = 5_000;

export type AggTradesBackfill = {
  trades: AggTrade[];
  /** True when the last page was not full (nothing older is missing). */
  complete: boolean;
  /** True when the request was skipped or failed. */
  aborted: boolean;
};

export type BackfillOptions = {
  /** Bar open time (ms); the first trade at or after it is returned. Not used with `latest`. */
  fromMs?: number;
  pages?: number;
  limit?: number;
  /** Injection seam for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  /**
   * Independent cooldown bucket. The tape and the delta footer each need their
   * own backfill for the same symbol, so they must not consume each other's
   * budget.
   */
  budgetKey?: string;
  /**
   * Take the newest trades (`limit` of them) instead of walking forward from
   * `fromMs`. The tape uses this for its first paint: no start cursor, so the
   * rows are the latest prints and the window never looks out of date.
   */
  latest?: boolean;
};

const nextAllowedAt = new Map<string, number>();

/** Test hook: forget the per-symbol cooldowns. */
export function resetAggTradesBackfillBudget(): void {
  nextAllowedAt.clear();
}

function nowMs(): number {
  return Date.now();
}

type AggTradesRow = { a?: unknown; p?: unknown; q?: unknown; T?: unknown; m?: unknown };

/**
 * Fetch the forming bar's aggregate trades. `complete` is false when a page
 * failed, a page budget was hit or a redelivery could not be ruled out.
 */
export async function fetchAggTrades(
  symbol: string,
  options: BackfillOptions,
): Promise<AggTradesBackfill> {
  const fetchImpl = options.fetchImpl ?? (typeof fetch === "undefined" ? null : fetch);
  if (!fetchImpl) return { trades: [], complete: false, aborted: true };
  // Panes carry the perpetual display suffix; the REST contract does not.
  const key = appSymbolForStreams(symbol);
  const cooldownKey = options.budgetKey ?? key;
  const now = nowMs();
  const allowedAt = nextAllowedAt.get(cooldownKey) ?? 0;
  if (now < allowedAt) return { trades: [], complete: false, aborted: true };
  nextAllowedAt.set(cooldownKey, now + BACKFILL_COOLDOWN_MS);

  const limit = Math.min(
    AGG_TRADES_PAGE_LIMIT,
    Math.max(1, Math.floor(options.limit ?? AGG_TRADES_PAGE_LIMIT)),
  );
  const pages = Math.min(
    AGG_TRADES_MAX_PAGES,
    Math.max(1, Math.floor(options.pages ?? AGG_TRADES_DEFAULT_PAGES)),
  );
  const binanceSymbol = toBinanceSymbol(key);
  const collected: AggTrade[] = [];
  let cursor = Math.max(0, Math.floor(options.fromMs ?? 0));
  let complete = false;

  for (let page = 0; page < pages; page += 1) {
    const query = new URLSearchParams({
      symbol: binanceSymbol,
      limit: String(limit),
    });
    if (!options.latest) query.set("startTime", String(cursor));
    let rows: unknown;
    try {
      const response = await fetchImpl(`/api/binance/aggTrades?${query.toString()}`, {
        cache: "no-store",
      });
      if (!response.ok) return { trades: collected, complete: false, aborted: true };
      rows = await response.json();
    } catch {
      return { trades: collected, complete: false, aborted: true };
    }
    const normalized = normalizeAggTradeRows(rows as AggTradesRow[]);
    if (normalized.length === 0) {
      // Nothing (left) in the window: the bar is fully covered.
      complete = true;
      break;
    }
    for (const trade of normalized) {
      // Pages are inclusive (`startTime`), so the boundary row repeats.
      if (collected.some((seen) => seen.id === trade.id)) continue;
      collected.push(trade);
    }
    const newest = normalized[normalized.length - 1];
    if (normalized.length < limit || !newest) {
      complete = true;
      break;
    }
    cursor = newest.timeMs + 1;
  }

  collected.sort((a, b) => a.id - b.id);
  return { trades: collected, complete, aborted: false };
}
