/**
 * In-memory warm cache for the order-flow views.
 *
 * The order-flow panel must show data on its first frame. Two things make that
 * possible:
 * - a background warm-up fetches recent trades and the book snapshot for the
 *   active symbol before the panel is opened (REST only, no socket), and
 * - the last seen snapshot per symbol is kept in memory so reopening a view
 *   paints immediately while the live stream catches up.
 *
 * Nothing here opens a socket or writes anything: display only.
 */
import { appSymbolForStreams, type AggTrade } from "./agg-trade";
import { fetchAggTrades } from "./agg-trades-rest";
import type { DepthBook } from "./depth";
import { fetchDepthSnapshot } from "./depth-rest";
import type { LiquidationSnapshot } from "./liquidation-model";
import type { TapeSnapshot } from "./tape-model";

/** How many latest trades are fetched at once for the tape first paint. */
export const TAPE_FIRST_PAINT_TRADES = 100;
/** How long a prefetched trade page is reused by the tape hook. */
export const TAPE_TRADES_MAX_AGE_MS = 30_000;
/** How long a cached snapshot is still painted on reopen. */
export const SNAPSHOT_MAX_AGE_MS = 5 * 60_000;
/** Do not prefetch the same symbol more often than this. */
export const WARM_COOLDOWN_MS = 15_000;

type CacheEntry<T> = { value: T; at: number };

const tapeTrades = new Map<string, CacheEntry<AggTrade[]>>();
const tapeSnapshots = new Map<string, CacheEntry<TapeSnapshot>>();
const liquidationSnapshots = new Map<string, CacheEntry<LiquidationSnapshot>>();
const depthBooks = new Map<string, CacheEntry<DepthBook>>();
const warmRequests = new Map<string, number>();

function contractKey(symbol: string): string {
  return appSymbolForStreams(symbol);
}

function readEntry<T>(
  map: Map<string, CacheEntry<T>>,
  key: string,
  maxAgeMs: number,
  now = Date.now(),
): T | null {
  const entry = map.get(key);
  if (!entry) return null;
  if (now - entry.at > maxAgeMs) return null;
  return entry.value;
}

export function cacheTapeTrades(contract: string, trades: AggTrade[]): void {
  if (trades.length === 0) return;
  tapeTrades.set(contract, { value: trades, at: Date.now() });
}

export function peekTapeTrades(
  contract: string,
  maxAgeMs: number = TAPE_TRADES_MAX_AGE_MS,
): AggTrade[] | null {
  return readEntry(tapeTrades, contract, maxAgeMs);
}

export function cacheTapeSnapshot(contract: string, snapshot: TapeSnapshot): void {
  if (snapshot.rows.length === 0) return;
  tapeSnapshots.set(contract, { value: snapshot, at: Date.now() });
}

export function peekTapeSnapshot(contract: string): TapeSnapshot | null {
  return readEntry(tapeSnapshots, contract, SNAPSHOT_MAX_AGE_MS);
}

export function cacheLiquidationSnapshot(
  contract: string,
  snapshot: LiquidationSnapshot,
): void {
  if (snapshot.rows.length === 0) return;
  liquidationSnapshots.set(contract, { value: snapshot, at: Date.now() });
}

export function peekLiquidationSnapshot(contract: string): LiquidationSnapshot | null {
  return readEntry(liquidationSnapshots, contract, SNAPSHOT_MAX_AGE_MS);
}

export function cacheDepthBook(contract: string, book: DepthBook): void {
  depthBooks.set(contract, { value: book, at: Date.now() });
}

export function peekDepthBook(contract: string): DepthBook | null {
  return readEntry(depthBooks, contract, SNAPSHOT_MAX_AGE_MS);
}

/** Test hook: drop every cached value and warm-up stamp. */
export function clearOrderflowWarmCache(): void {
  tapeTrades.clear();
  tapeSnapshots.clear();
  liquidationSnapshots.clear();
  depthBooks.clear();
  warmRequests.clear();
}

/**
 * Fetch recent trades and one book snapshot for a symbol in the background.
 * REST only: no socket is opened and no panel mounts. Safe to call often; a
 * short cooldown keeps it to one request pair per symbol per window.
 */
export async function warmOrderflow(symbol: string): Promise<void> {
  const contract = contractKey(symbol);
  if (!contract) return;
  const now = Date.now();
  const last = warmRequests.get(contract) ?? 0;
  if (now - last < WARM_COOLDOWN_MS) return;
  warmRequests.set(contract, now);

  const trades = fetchAggTrades(symbol, {
    latest: true,
    limit: TAPE_FIRST_PAINT_TRADES,
    pages: 1,
    budgetKey: `${contract}:warm`,
  })
    .then((result) => {
      if (result.trades.length > 0) cacheTapeTrades(contract, result.trades);
    })
    .catch(() => undefined);
  const book = fetchDepthSnapshot(contract)
    .then((snapshot) => {
      if (snapshot) cacheDepthBook(contract, snapshot);
    })
    .catch(() => undefined);
  await Promise.all([trades, book]);
}
