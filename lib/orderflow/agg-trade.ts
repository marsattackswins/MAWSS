/**
 * Aggregate-trade normalizers — the only place Binance payload fields are read.
 *
 * Display only: order flow never places or changes an order. Sources are
 * Binance's own USDⓈ-M futures docs, quoted here so the field names can be
 * checked against them:
 *
 * - Aggregate Trade Streams `<symbol>@aggTrade`, 100 ms update speed, routed on
 *   the `/market` path:
 *   https://developers.binance.com/docs/derivatives/usds-margined-futures/websocket-market-streams/Aggregate-Trade-Streams
 *   Payload: e, E, s, a, p, q, nq, f, l, T, m (and `st` after the CM
 *   migration, which this app does not use).
 * - Compressed/Aggregate Trades List `GET /fapi/v1/aggTrades`, IP weight 20,
 *   `limit` max 1000, only the past 48 h:
 *   https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Compressed-Aggregate-Trades-List
 *   Row: a, p, q, nq, f, l, T, m.
 *
 * `m` is "Is the buyer the market maker?" — NOT an aggressor side. When the
 * buyer was the maker, the taker (aggressor) is the seller, and the other way
 * round. A payload that omits `m` is rejected rather than guessed: a trade
 * painted on the wrong side would silently invert delta.
 *
 * Combined stream events arrive wrapped as `{ "stream": "<name>", "data":
 * <payload> }` (Connect:
 * https://developers.binance.com/docs/derivatives/usds-margined-futures/websocket-market-streams/Connect).
 */
import { fromBinanceSymbol } from "@/lib/market/binance-intervals";

export type AggressorSide = "buy" | "sell";

export type AggTrade = {
  /** Binance aggregate trade id (`a`) — the dedupe key. */
  id: number;
  /** Binance trade time (`T`), epoch ms. */
  timeMs: number;
  price: number;
  qty: number;
  /** Taker side, derived from the payload's buyer-is-maker flag. */
  side: AggressorSide;
};

/** One normalized stream event, already mapped to the app's symbol. */
export type AggTradeStreamEvent = { symbol: string; trade: AggTrade };

/**
 * The contract symbol for a pane's app symbol. MAWS panes carry the perpetual
 * display suffix (`BTCUSDT.P`), while Binance stream names are the bare
 * contract (`btcusdt`), so the suffix and any slash are stripped first.
 */
export function appSymbolForStreams(symbol: string): string {
  return String(symbol ?? "")
    .toUpperCase()
    .replace(/\.P$/i, "")
    .replace(/\//g, "");
}

/** App symbol for a Binance futures symbol; non-USDT contracts are skipped. */
export function appSymbolFromBinance(binanceSymbol: unknown): string | null {
  if (typeof binanceSymbol !== "string") return null;
  const raw = binanceSymbol.trim();
  if (!raw) return null;
  const app = fromBinanceSymbol(raw);
  return /^[A-Z0-9]+USDT$/.test(app) ? app : null;
}

/**
 * Taker side from the documented buyer-is-maker flag:
 * `true` → the buyer rested, the seller crossed → "sell";
 * `false` → the buyer crossed → "buy"; anything else is unknown.
 */
export function aggressorSide(buyerIsMaker: unknown): AggressorSide | null {
  if (buyerIsMaker === true) return "sell";
  if (buyerIsMaker === false) return "buy";
  return null;
}

function positiveNumber(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

function nonNegativeInt(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) return null;
  return n;
}

function tradeFromRecord(record: Record<string, unknown>): AggTrade | null {
  const id = nonNegativeInt(record.a);
  const timeMs = nonNegativeInt(record.T);
  const price = positiveNumber(record.p);
  const qty = positiveNumber(record.q);
  const side = aggressorSide(record.m);
  if (id == null || timeMs == null || price == null || qty == null || side == null) return null;
  return { id, timeMs, price, qty, side };
}

/** Normalize one aggregate-trade stream frame (raw or combined envelope). */
export function normalizeAggTradeEvent(payload: unknown): AggTradeStreamEvent | null {
  if (payload == null || typeof payload !== "object") return null;
  const envelope = payload as { stream?: unknown; data?: unknown };
  const combined = "data" in envelope && "stream" in envelope;
  if (combined && typeof envelope.stream !== "string") return null;
  const data = combined ? envelope.data : payload;
  if (data == null || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  if (record.e !== "aggTrade") return null;
  const symbol = appSymbolFromBinance(record.s);
  if (!symbol) return null;
  const trade = tradeFromRecord(record);
  if (!trade) return null;
  return { symbol, trade };
}

/** Normalize one REST `/fapi/v1/aggTrades` row (no event/symbol wrapper). */
export function normalizeAggTradeRow(row: unknown): AggTrade | null {
  if (row == null || typeof row !== "object") return null;
  return tradeFromRecord(row as Record<string, unknown>);
}

/** Normalize a REST page; unreadable rows are dropped, never guessed. */
export function normalizeAggTradeRows(rows: unknown): AggTrade[] {
  if (!Array.isArray(rows)) return [];
  const out: AggTrade[] = [];
  for (const row of rows) {
    const trade = normalizeAggTradeRow(row);
    if (trade) out.push(trade);
  }
  return out;
}
