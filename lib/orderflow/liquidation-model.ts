import { RingBuffer } from "./ring-buffer";
import type { Liquidation } from "./liquidation";

export const LIQUIDATION_CAPACITY = 1_000;
export const LIQUIDATION_RENDER_ROWS = 60;
export const LIQUIDATION_SUMMARY_CAPACITY = 100_000;
const SEEN_LIMIT = LIQUIDATION_CAPACITY * 2;
const HOUR_MS = 60 * 60 * 1_000;

export const LIQUIDATION_SUMMARY_WINDOWS = [
  { key: "1h", label: "1H", durationMs: HOUR_MS },
  { key: "4h", label: "4H", durationMs: HOUR_MS * 4 },
  { key: "12h", label: "12H", durationMs: HOUR_MS * 12 },
  { key: "24h", label: "24H", durationMs: HOUR_MS * 24 },
] as const;

export type LiquidationWindowKey = (typeof LIQUIDATION_SUMMARY_WINDOWS)[number]["key"];

export type LiquidationWindowTotal = {
  totalUsd: number;
  longUsd: number;
  shortUsd: number;
  filling: boolean;
};

export type LiquidationSummary = Record<LiquidationWindowKey, LiquidationWindowTotal>;

type SummaryEvent = {
  timeMs: number;
  notionalUsd: number;
  side: Liquidation["side"];
};

export type LiquidationSnapshot = {
  rows: Liquidation[];
  size: number;
  newestTimeMs: number;
  trackingStartedAt: number;
  summary: LiquidationSummary;
};

export class LiquidationModel {
  private readonly ring = new RingBuffer<Liquidation>(LIQUIDATION_CAPACITY);
  private readonly summaryHistory = new RingBuffer<SummaryEvent>(LIQUIDATION_SUMMARY_CAPACITY);
  private readonly seen = new Set<string>();
  private readonly seenOrder: string[] = [];
  private newestTimeMs = 0;

  constructor(readonly trackingStartedAt = Date.now()) {}

  ingest(liquidation: Liquidation): boolean {
    const notionalUsd = liquidation.price * liquidation.qty;
    if (
      !liquidation.id ||
      !Number.isSafeInteger(liquidation.timeMs) ||
      liquidation.timeMs < 0 ||
      !Number.isFinite(liquidation.price) ||
      liquidation.price <= 0 ||
      !Number.isFinite(liquidation.qty) ||
      liquidation.qty <= 0 ||
      !Number.isFinite(notionalUsd) ||
      (liquidation.side !== "long" && liquidation.side !== "short") ||
      this.seen.has(liquidation.id)
    ) {
      return false;
    }
    const newest = this.ring.newest();
    if (newest && liquidation.timeMs < newest.timeMs) return false;

    this.ring.push(liquidation);
    this.summaryHistory.push({
      timeMs: liquidation.timeMs,
      notionalUsd,
      side: liquidation.side,
    });
    this.seen.add(liquidation.id);
    this.seenOrder.push(liquidation.id);
    if (this.seenOrder.length > SEEN_LIMIT) {
      const drop = this.seenOrder.length - SEEN_LIMIT;
      for (let i = 0; i < drop; i += 1) {
        const old = this.seenOrder[i];
        if (old) this.seen.delete(old);
      }
      this.seenOrder.splice(0, drop);
    }
    this.newestTimeMs = Math.max(this.newestTimeMs, liquidation.timeMs);
    return true;
  }

  snapshot(
    rows = LIQUIDATION_RENDER_ROWS,
    minimumNotionalUsd = 0,
    now = Date.now(),
  ): LiquidationSnapshot {
    const rowLimit = Number.isFinite(rows) ? Math.max(0, Math.floor(rows)) : 0;
    const minimumUsd = Number.isFinite(minimumNotionalUsd)
      ? Math.max(0, minimumNotionalUsd)
      : 0;
    const summary: LiquidationSummary = {
      "1h": { totalUsd: 0, longUsd: 0, shortUsd: 0, filling: false },
      "4h": { totalUsd: 0, longUsd: 0, shortUsd: 0, filling: false },
      "12h": { totalUsd: 0, longUsd: 0, shortUsd: 0, filling: false },
      "24h": { totalUsd: 0, longUsd: 0, shortUsd: 0, filling: false },
    };
    const maxWindowMs =
      LIQUIDATION_SUMMARY_WINDOWS[LIQUIDATION_SUMMARY_WINDOWS.length - 1].durationMs;
    for (const window of LIQUIDATION_SUMMARY_WINDOWS) {
      summary[window.key].filling = now - this.trackingStartedAt < window.durationMs;
    }
    this.summaryHistory.forEachNewestFirst((event) => {
      const ageMs = now - event.timeMs;
      if (ageMs > maxWindowMs) return false;
      for (const window of LIQUIDATION_SUMMARY_WINDOWS) {
        if (ageMs > window.durationMs) continue;
        const total = summary[window.key];
        total.totalUsd += event.notionalUsd;
        if (event.side === "long") total.longUsd += event.notionalUsd;
        else total.shortUsd += event.notionalUsd;
      }
    });

    const visibleRows: Liquidation[] = minimumUsd === 0
      ? this.ring.toArrayNewestFirst(rowLimit)
      : [];
    if (minimumUsd > 0 && rowLimit > 0) {
      this.ring.forEachNewestFirst((row) => {
        if (row.price * row.qty < minimumUsd) return;
        visibleRows.push(row);
        if (visibleRows.length >= rowLimit) return false;
      });
    }
    return {
      rows: visibleRows,
      size: this.ring.size,
      newestTimeMs: this.newestTimeMs,
      trackingStartedAt: this.trackingStartedAt,
      summary,
    };
  }
}

export function emptyLiquidationSnapshot(): LiquidationSnapshot {
  const trackingStartedAt = Date.now();
  return {
    rows: [],
    size: 0,
    newestTimeMs: 0,
    trackingStartedAt,
    summary: {
      "1h": { totalUsd: 0, longUsd: 0, shortUsd: 0, filling: true },
      "4h": { totalUsd: 0, longUsd: 0, shortUsd: 0, filling: true },
      "12h": { totalUsd: 0, longUsd: 0, shortUsd: 0, filling: true },
      "24h": { totalUsd: 0, longUsd: 0, shortUsd: 0, filling: true },
    },
  };
}
