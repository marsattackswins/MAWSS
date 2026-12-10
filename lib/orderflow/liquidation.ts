/**
 * Binance USDⓈ-M force-order events. The public stream is display-only and
 * may omit liquidation orders; it is not a complete record of forced closes.
 */
import { appSymbolFromBinance } from "./agg-trade";

export type LiquidationSide = "long" | "short";

export type Liquidation = {
  id: string;
  timeMs: number;
  price: number;
  qty: number;
  side: LiquidationSide;
};

export type LiquidationStreamEvent = {
  symbol: string;
  liquidation: Liquidation;
};

function positiveNumber(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function nonNegativeInt(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function orderId(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return String(value);
  }
  return null;
}

/** Normalize a raw or combined Binance force-order event without guessing fields. */
export function normalizeLiquidationEvent(payload: unknown): LiquidationStreamEvent | null {
  if (payload == null || typeof payload !== "object") return null;
  const envelope = payload as { stream?: unknown; data?: unknown };
  const isCombined = "stream" in envelope || "data" in envelope;
  if (isCombined && (typeof envelope.stream !== "string" || !("data" in envelope))) {
    return null;
  }
  const data = isCombined ? envelope.data : payload;
  if (data == null || typeof data !== "object") return null;
  const event = data as Record<string, unknown>;
  if (event.e !== "forceOrder" || event.o == null || typeof event.o !== "object") {
    return null;
  }

  const order = event.o as Record<string, unknown>;
  const symbol = appSymbolFromBinance(order.s);
  const exchangeOrderId = orderId(order.i);
  const eventTimeMs = nonNegativeInt(event.E);
  const timeMs = nonNegativeInt(order.T) ?? eventTimeMs;
  const price = positiveNumber(order.ap) ?? positiveNumber(order.p);
  const qty = positiveNumber(order.z);
  const side: LiquidationSide | null =
    order.S === "SELL" ? "long" : order.S === "BUY" ? "short" : null;
  if (!symbol || timeMs == null || !price || !qty || !side) return null;

  const id = exchangeOrderId
    ? `${symbol}:order:${exchangeOrderId}`
    : `${symbol}:event:${eventTimeMs ?? timeMs}:${timeMs}:${side}:${price}:${qty}`;

  return {
    symbol,
    liquidation: {
      id,
      timeMs,
      price,
      qty,
      side,
    },
  };
}

/** Normalize a single force-order frame or an array batch from `!forceOrder@arr`. */
export function normalizeLiquidationEvents(payload: unknown): LiquidationStreamEvent[] {
  if (payload == null || typeof payload !== "object") return [];
  const envelope = payload as { stream?: unknown; data?: unknown };
  const isCombined = "stream" in envelope || "data" in envelope;
  if (isCombined && (typeof envelope.stream !== "string" || !("data" in envelope))) {
    return [];
  }
  const data = isCombined ? envelope.data : payload;
  if (Array.isArray(data)) {
    const out: LiquidationStreamEvent[] = [];
    for (const item of data) {
      const normalized = normalizeLiquidationEvent(item);
      if (normalized) out.push(normalized);
    }
    return out;
  }
  const single = normalizeLiquidationEvent(data);
  return single ? [single] : [];
}
