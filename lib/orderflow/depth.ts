/**
 * Binance USDⓈ-M PARTIAL book depth — display only.
 *
 * Source: Partial Book Depth Streams
 * https://developers.binance.com/docs/derivatives/usds-margined-futures/websocket-market-streams/Partial-Book-Depth-Streams
 * Valid `<levels>` are 5, 10 and 20; update speed is 250ms, 500ms or 100ms; the
 * payload carries the whole top-N book (`b` bids, `a` asks) plus the update ids
 * `U` (first), `u` (last) and `pu` (last `u` of the previous message).
 *
 * Because every message REPLACES the displayed book, there is no local book to
 * maintain and no snapshot/diff synchronisation. What the stream does not give
 * is ordering: a late frame can arrive after a newer one, and a frame the
 * exchange assembled while its own book was momentarily crossed can name a best
 * bid above the best ask. Both are rejected here rather than drawn.
 */
import { appSymbolFromBinance } from "./agg-trade";

export type DepthLevel = { price: number; qty: number };

export type DepthBook = {
  symbol: string;
  /** Final update id (`u`) — the ordering key. */
  lastUpdateId: number;
  eventTimeMs: number;
  /** Best bid first. */
  bids: DepthLevel[];
  /** Best ask first. */
  asks: DepthLevel[];
};

function numeric(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function levelList(value: unknown): DepthLevel[] | null {
  if (!Array.isArray(value)) return null;
  const out: DepthLevel[] = [];
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const price = numeric(entry[0]);
    const qty = numeric(entry[1]);
    if (price === null || price <= 0 || qty === null) continue;
    // A zero quantity removes a level; in a partial book it simply is not there.
    if (qty <= 0) continue;
    out.push({ price, qty });
  }
  return out;
}

/** Normalize a raw or combined partial-depth frame; never guesses a field. */
export function normalizeDepthEvent(payload: unknown): DepthBook | null {
  if (payload == null || typeof payload !== "object") return null;
  const envelope = payload as { stream?: unknown; data?: unknown };
  const isCombined = "stream" in envelope || "data" in envelope;
  if (isCombined && (typeof envelope.stream !== "string" || !("data" in envelope))) return null;
  const data = isCombined ? envelope.data : payload;
  if (data == null || typeof data !== "object") return null;
  const event = data as Record<string, unknown>;
  if (event.e !== "depthUpdate") return null;

  const symbol = appSymbolFromBinance(event.s);
  const lastUpdateId = numeric(event.u);
  const eventTimeMs = numeric(event.E);
  const bids = levelList(event.b);
  const asks = levelList(event.a);
  if (!symbol || lastUpdateId === null || lastUpdateId < 0) return null;
  if (!bids || !asks || bids.length === 0 || asks.length === 0) return null;

  // Partial books arrive sorted; sort defensively so a display never depends on it.
  bids.sort((a, b) => b.price - a.price);
  asks.sort((a, b) => a.price - b.price);

  return {
    symbol,
    lastUpdateId,
    eventTimeMs: eventTimeMs !== null ? eventTimeMs : 0,
    bids,
    asks,
  };
}

/**
 * Normalize a REST `/fapi/v1/depth` snapshot into the same book shape the
 * partial depth stream produces. Ordering is by `lastUpdateId`, matching the
 * stream's final update id `u`.
 */
export function normalizeDepthSnapshot(payload: unknown): DepthBook | null {
  if (payload == null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  const symbol = appSymbolFromBinance(record.symbol ?? record.s);
  const lastUpdateId = numeric(record.lastUpdateId ?? record.u);
  const bids = levelList(record.bids ?? record.b);
  const asks = levelList(record.asks ?? record.a);
  if (!symbol || lastUpdateId === null || lastUpdateId < 0) return null;
  if (!bids || !asks || bids.length === 0 || asks.length === 0) return null;
  bids.sort((a, b) => b.price - a.price);
  asks.sort((a, b) => a.price - b.price);
  const eventTimeMs = numeric(record.E ?? record.T);
  return {
    symbol,
    lastUpdateId,
    eventTimeMs: eventTimeMs !== null ? eventTimeMs : 0,
    bids,
    asks,
  };
}

/** A crossed book (best bid at or above best ask) is never shown. */
export function isCrossedBook(book: Pick<DepthBook, "bids" | "asks">): boolean {
  const bestBid = book.bids[0]?.price;
  const bestAsk = book.asks[0]?.price;
  if (bestBid == null || bestAsk == null) return false;
  return bestBid >= bestAsk;
}

export type DepthLevelRow = DepthLevel & {
  /** Size added up to and including this level. */
  cumulative: number;
};

export type DepthSnapshot = {
  symbol: string;
  lastUpdateId: number;
  eventTimeMs: number;
  bids: DepthLevelRow[];
  asks: DepthLevelRow[];
  bestBid: number | null;
  bestAsk: number | null;
  mid: number | null;
  spread: number | null;
  /** (bid size − ask size) / (bid size + ask size) over the top `levels`. */
  imbalance: number | null;
  cumulativeBids: number;
  cumulativeAsks: number;
  crossed: boolean;
};

function withCumulative(levels: readonly DepthLevel[]): { rows: DepthLevelRow[]; total: number } {
  let running = 0;
  const rows = levels.map((level) => {
    running += level.qty;
    return { ...level, cumulative: running };
  });
  return { rows, total: running };
}

/**
 * Read-only view of one book: per-level cumulative size, spread, mid and the
 * top-N imbalance. `levels` bounds what the panel shows, never what it claims:
 * sizes are "over the received levels".
 */
export function depthSnapshot(book: DepthBook, levels = 20): DepthSnapshot {
  const bidPart = withCumulative(book.bids.slice(0, levels));
  const askPart = withCumulative(book.asks.slice(0, levels));
  const bestBid = bidPart.rows[0]?.price ?? null;
  const bestAsk = askPart.rows[0]?.price ?? null;
  const mid = bestBid != null && bestAsk != null ? (bestBid + bestAsk) / 2 : null;
  const spread = bestBid != null && bestAsk != null ? bestAsk - bestBid : null;
  const total = bidPart.total + askPart.total;
  return {
    symbol: book.symbol,
    lastUpdateId: book.lastUpdateId,
    eventTimeMs: book.eventTimeMs,
    bids: bidPart.rows,
    asks: askPart.rows,
    bestBid,
    bestAsk,
    mid,
    spread,
    imbalance: total > 0 ? (bidPart.total - askPart.total) / total : null,
    cumulativeBids: bidPart.total,
    cumulativeAsks: askPart.total,
    crossed: isCrossedBook(book),
  };
}

export type DepthIngestResult = "accepted" | "out-of-order" | "crossed";

export type DepthBookState = "syncing" | "live" | "resyncing";

/**
 * Ordering + crossed-book gate in front of the panel.
 *
 * - A frame whose `u` is not newer than the accepted one is dropped
 *   (`out-of-order`): the displayed book is never rolled back.
 * - A crossed frame is dropped too, and the panel reads `resyncing` until the
 *   next valid frame — it never paints a crossed book, not even for one frame.
 */
export class DepthBookModel {
  private lastAcceptedId = -1;
  private current: DepthSnapshot | null = null;
  private crossedPending = false;

  get state(): DepthBookState {
    if (this.crossedPending) return "resyncing";
    return this.current ? "live" : "syncing";
  }

  ingest(book: DepthBook, levels = 20): DepthIngestResult {
    if (book.lastUpdateId <= this.lastAcceptedId) return "out-of-order";
    if (isCrossedBook(book)) {
      this.crossedPending = true;
      return "crossed";
    }
    this.lastAcceptedId = book.lastUpdateId;
    this.crossedPending = false;
    this.current = depthSnapshot(book, levels);
    return "accepted";
  }

  snapshot(): DepthSnapshot | null {
    return this.current;
  }

  reset(): void {
    this.lastAcceptedId = -1;
    this.current = null;
    this.crossedPending = false;
  }
}
