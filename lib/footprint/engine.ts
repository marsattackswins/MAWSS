/**
 * The footprint chart type's DATA engine.
 *
 * Vela starts it when the price style becomes `footprint` and suspends it when
 * the style is left (see EngineOrchestrator.syncChartTypeEngine) — so the socket
 * exists only while a footprint chart is on screen, and switching away closes
 * it. Everything here is display-only.
 *
 * Sources:
 * - Aggregate Trade Streams (live prints, `m` = buyer is maker):
 *   https://developers.binance.com/docs/derivatives/usds-margined-futures/websocket-market-streams/Aggregate-Trade-Streams
 * - Compressed/Aggregate Trades List (bounded backfill, weight 20, limit 1000,
 *   under one hour of window):
 *   https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Compressed-Aggregate-Trades-List
 * - Klines (`v` = base-asset volume) for the coverage comparison:
 *   https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Kline-Candlestick-Data
 *
 * Only the forming bar and the few minutes behind it are backfilled; older
 * bars are "since connect" and therefore partial by construction.
 */
import type { SeriesDataEngine, SeriesDataEngineHost } from "@/lib/charting";
import { getSymbol } from "@/lib/maws/universe";
import { toBinanceSymbol } from "@/lib/market/binance-intervals";
import {
  appSymbolForStreams,
  normalizeAggTradeEvent,
  type AggTrade,
} from "@/lib/orderflow/agg-trade";
import { fetchAggTrades } from "@/lib/orderflow/agg-trades-rest";
import { aggTradeStreamName, orderflowStreams } from "@/lib/orderflow/streams";
import { coverageRatio, isPartialCoverage, toDisplayRows } from "./fold";
import { makeGrid } from "./grid";
import {
  historyKey,
  loadFootprintHistory,
  saveFootprintHistory,
  subscribeFootprintHistory,
} from "./history";
import { FootprintModel } from "./model";
import {
  barPayload,
  footprintSettings,
  FOOTPRINT_DEFAULTS,
  type FootprintBarPayload,
  type FootprintLayerData,
  type FootprintSettings,
} from "./settings";

/**
 * Dev-only lifecycle trace (same read-only pattern as `window.__mawsOrderflow`).
 * The e2e run uses it to tell whether the style was selected AND whether the
 * engine actually ran.
 */
export function noteDev(message: string): void {
  if (process.env.NODE_ENV === "production" || typeof window === "undefined") return;
  const host = window as unknown as { __mawsFootprintEngine?: { events: string[] } };
  if (!host.__mawsFootprintEngine) host.__mawsFootprintEngine = { events: [] };
  host.__mawsFootprintEngine.events.push(message);
  if (host.__mawsFootprintEngine.events.length > 60) host.__mawsFootprintEngine.events.shift();
}

/** Bars pushed per frame — the visible window plus a little slack. */
export const MAX_PUSH_BARS = 400;
/** Minutes of REST backfill behind the forming bar (bounded weight). */
export const BACKFILL_MINUTES = 3;
/** Payload size ceiling: one push never carries more rows than this. */
export const MAX_PAYLOAD_ROWS = 40_000;

/** Content signature of one bar, used to skip a repeat history write. */
export function footprintBarSignature(bar: FootprintBarPayload): string {
  return `${bar.buy}:${bar.sell}:${bar.rows.length}`;
}

/**
 * The closed bars worth writing to the store this frame.
 *
 * A closed bar is written again when its content changed: prints for minute T
 * can still arrive just after T closes, and a bar saved on the first push would
 * otherwise stay incomplete forever (`lastSavedClosed` used to freeze it).
 */
export function closedBarsForStore(args: {
  payload: ReadonlyArray<FootprintBarPayload>;
  seconds: number;
  nowSec: number;
  saved: ReadonlyMap<number, string>;
}): FootprintBarPayload[] {
  const out: FootprintBarPayload[] = [];
  for (const bar of args.payload) {
    if (bar.time + args.seconds > args.nowSec) continue;
    // A bar with no prints is not history: writing it could overwrite a fuller
    // copy another tab stored.
    if (bar.rows.length === 0) continue;
    if (args.saved.get(bar.time) === footprintBarSignature(bar)) continue;
    out.push(bar);
  }
  return out;
}

/**
 * True when a push would carry nothing new to a host that already HAS data.
 *
 * The host flag matters: the first push after a history-only restore carries
 * stored bars and no new trade, and it must still go out — otherwise a second
 * tab (or any fresh chart) keeps an empty layer until a new print arrives.
 */
export function footprintPushIsRedundant(args: {
  changed: boolean;
  payloadLength: number;
  pushedToHost: boolean;
}): boolean {
  return !args.changed && args.payloadLength > 0 && args.pushedToHost;
}

function tickForSymbol(symbol: string): string {
  const info = getSymbol(symbol);
  const tick = (info as { tick?: unknown }).tick;
  if (typeof tick === "string" && /^\d+(\.\d+)?$/.test(tick) && Number(tick) > 0) return tick;
  const precision = Number.isFinite(info.precision) ? Math.min(8, Math.max(0, info.precision)) : 4;
  return (10 ** -precision).toFixed(precision);
}

/** The chart's bar interval in seconds, read from its own bars. */
export function barIntervalSeconds(bars: ReadonlyArray<{ time: number }>): number {
  if (bars.length < 2) return 60;
  const last = bars[bars.length - 1]!.time;
  const prev = bars[bars.length - 2]!.time;
  const span = Math.abs(last - prev) / 1000;
  return span >= 60 && Number.isFinite(span) ? span : 60;
}

export class FootprintEngine implements SeriesDataEngine {
  private host: SeriesDataEngineHost | null = null;
  private model: FootprintModel | null = null;
  private modelSymbol = "";
  private unsubscribe: (() => void) | null = null;
  private raf: number | null = null;
  private rev = 0;
  private settings: FootprintSettings = FOOTPRINT_DEFAULTS;
  private readonly pushed = new Map<number, FootprintBarPayload>();
  private readonly dirtyMinutes = new Set<number>();
  private backfilledFor = "";
  /** History series this engine reads and writes (`symbol|barSeconds`). */
  private historyKeyFor = "";
  /** Signature of every closed bar already handed to the store. */
  private readonly savedClosed = new Map<number, string>();
  /** Whether this engine's data already reached the host once. */
  private pushedToHost = false;
  /** Stored bars arrived after the last push and still owe the host a frame. */
  private restorePending = false;
  private unsubHistory: (() => void) | null = null;

  start(host: SeriesDataEngineHost): void {
    this.host = host;
    noteDev(`start symbol=${host.symbol} timeframe=${host.timeframe} live=${host.live}`);
    this.activate();
  }

  onSettings(values: Record<string, unknown>): void {
    this.settings = footprintSettings(values);
    this.requestPush();
  }

  suspend(): void {
    noteDev("suspend");
    this.teardownSocket();
    // The host drops the channel on suspend: the next push must not be skipped.
    this.pushedToHost = false;
  }

  resume(): void {
    this.activate();
  }

  stop(): void {
    this.teardownSocket();
    this.unsubHistory?.();
    this.unsubHistory = null;
    this.pushedToHost = false;
    this.pushed.clear();
    this.dirtyMinutes.clear();
    this.model = null;
    this.modelSymbol = "";
    this.host = null;
  }

  onBars(): void {
    this.requestPush();
  }

  onViewport(): void {
    this.requestPush();
  }

  /** The live model — read by tests and by the tooltip's data source. */
  get store(): FootprintModel | null {
    return this.model;
  }

  private activate(): void {
    const host = this.host;
    if (!host) return;
    const symbol = appSymbolForStreams(host.symbol);
    noteDev(`activate raw=${host.symbol} symbol=${symbol || "<empty>"}`);
    if (!symbol) return;
    if (!this.model || this.modelSymbol !== symbol) {
      const bars = host.bars();
      const reference = bars.length > 0 ? bars[bars.length - 1]!.close : 1;
      this.model = new FootprintModel({ tick: tickForSymbol(symbol), referencePrice: reference });
      this.modelSymbol = symbol;
      this.pushed.clear();
      this.dirtyMinutes.clear();
    }
    this.subscribe(symbol);
    void this.backfill(symbol);
    this.watchHistory(symbol, host.bars());
    this.requestPush();
  }

  /**
   * Local history: seed the pushed window from the store, and follow other
   * tabs' writes for the same series. Display only — the store keeps bars this
   * engine already drew.
   */
  private watchHistory(symbol: string, bars: ReadonlyArray<{ time: number }>): void {
    const key = historyKey({ symbol, barSeconds: barIntervalSeconds(bars) });
    if (key === this.historyKeyFor) return;
    this.historyKeyFor = key;
    this.savedClosed.clear();
    this.unsubHistory?.();
    this.unsubHistory = subscribeFootprintHistory((written) => {
      if (written === this.historyKeyFor) void this.restoreHistory();
    });
    void this.restoreHistory();
  }

  /** Load one series from the store and merge it into the pushed window. */
  private async restoreHistory(): Promise<void> {
    const key = this.historyKeyFor;
    if (!key || !this.model) return;
    const stored = await loadFootprintHistory(key);
    if (stored.length === 0 || key !== this.historyKeyFor) return;
    let added = false;
    for (const bar of stored) {
      const timeMs = bar.time * 1000;
      const held = this.pushed.get(timeMs);
      // The store's copy wins unless this window already holds a fuller one:
      // a fresh engine marks every bar dirty once and would otherwise keep its
      // own empty column over the stored bar.
      if (held && held.buy + held.sell >= bar.buy + bar.sell) continue;
      this.pushed.set(timeMs, bar);
      added = true;
    }
    if (added) {
      // The first push (the forming bar) usually beats this async read, so the
      // restored bars must count as a change of their own.
      this.restorePending = true;
      this.requestPush();
    }
  }

  private subscribe(symbol: string): void {
    if (this.unsubscribe) return;
    noteDev(`subscribe ${symbol}`);
    const stream = aggTradeStreamName(toBinanceSymbol(symbol));
    this.unsubscribe = orderflowStreams.subscribe(stream, (frame) => {
      const event = normalizeAggTradeEvent(frame.data);
      if (!event || event.symbol !== symbol) return;
      this.ingest(event.trade);
    });
  }

  private teardownSocket(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.raf != null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.raf);
    }
    this.raf = null;
  }

  /** Add one print (deduped, floor-filtered) and mark its minute dirty. */
  private ingest(trade: AggTrade): void {
    const model = this.model;
    if (!model) return;
    if (this.settings.minPrint > 0 && trade.qty < this.settings.minPrint) return;
    if (!model.add(trade)) return;
    this.dirtyMinutes.add(Math.floor(trade.timeMs / 60_000) * 60);
    this.requestPush();
  }

  /**
   * The forming bar plus a bounded number of minutes behind it. Never more than
   * the backfill's own page budget, and at most once per activation/symbol.
   */
  private async backfill(symbol: string): Promise<void> {
    const host = this.host;
    const model = this.model;
    if (!host || !model) return;
    const key = `${symbol}:${Math.floor(Date.now() / 60_000)}`;
    if (this.backfilledFor === key) return;
    const bars = host.bars();
    const last = bars[bars.length - 1];
    if (!last) return;
    const seconds = barIntervalSeconds(bars);
    const barOpenMs = Math.floor(last.time / 1000) * 1000;
    const fromMs = Math.max(barOpenMs - (BACKFILL_MINUTES - 1) * 60_000, 0);
    this.backfilledFor = key;
    const result = await fetchAggTrades(symbol, { fromMs, pages: 2 });
    if (result.aborted) {
      this.backfilledFor = "";
      return;
    }
    for (const trade of result.trades) this.ingest(trade);
    if (seconds > 0) this.requestPush();
  }

  private requestPush(): void {
    if (typeof requestAnimationFrame !== "function") {
      this.push();
      return;
    }
    if (this.raf != null) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = null;
      this.push();
    });
  }

  /** Build and push the visible window's aggregates (one frame at most). */
  private push(): void {
    const host = this.host;
    const model = this.model;
    if (!host || !model) return;
    if (!this.unsubscribe) return; // suspended: no data is produced while away
    const bars = host.bars();
    if (bars.length === 0) return;
    const seconds = barIntervalSeconds(bars);
    const grid = makeGrid(model.gridRecord.tick, model.gridRecord.rowTicks, 1);
    const from = Math.max(0, bars.length - MAX_PUSH_BARS);
    let rows = 0;
    let changed = false;
    const payload: FootprintBarPayload[] = [];
    for (let i = from; i < bars.length; i += 1) {
      const bar = bars[i]!;
      const openSec = Math.floor(bar.time / 1000);
      const cached = this.pushed.get(bar.time);
      const dirty = cached == null || this.barTouched(openSec, seconds);
      if (dirty && rows < MAX_PAYLOAD_ROWS) {
        const folded = model.barRows(openSec, seconds);
        const display = toDisplayRows(folded.rows, grid);
        const coverage = coverageRatio(folded.volume, bar.volume);
        const entry = barPayload({
          time: openSec,
          rows: display.map((row) => ({ ...row, price: row.row })),
          buy: folded.buy,
          sell: folded.sell,
          volume: folded.volume,
          delta: folded.buy - folded.sell,
          busiestRow: folded.busiestRow,
          coverage,
          partial: isPartialCoverage(coverage),
        });
        // The chart's own bar time (ms) keys the cache; the payload's is seconds.
        this.pushed.set(bar.time, entry);
        changed = true;
        rows += display.length;
      }
      const entry = this.pushed.get(bar.time);
      if (entry) payload.push(entry);
    }
    this.persistClosed(payload, seconds);
    const dirty = changed || this.restorePending;
    if (
      footprintPushIsRedundant({ changed: dirty, payloadLength: payload.length, pushedToHost: this.pushedToHost })
    ) {
      return;
    }
    this.dirtyMinutes.clear();
    this.restorePending = false;
    this.rev += 1;
    const data: FootprintLayerData = {
      kind: "footprint",
      rev: this.rev,
      symbol: this.modelSymbol,
      tick: model.gridRecord.tick,
      digits: model.gridRecord.digits,
      rowTicks: model.gridRecord.rowTicks,
      barSeconds: seconds,
      bars: payload,
    };
    host.pushData(data);
    this.pushedToHost = true;
    // Dev-only, read-only probe: the payload the layer just received, so an e2e
    // run can compare two tabs' totals instead of guessing from pixels.
    if (process.env.NODE_ENV !== "production" && typeof window !== "undefined") {
      const w = window as unknown as {
        __mawsFootprintPayload?: { symbol: string; barSeconds: number; bars: Array<{ time: number; buy: number; sell: number }> };
      };
      w.__mawsFootprintPayload = {
        symbol: data.symbol,
        barSeconds: data.barSeconds,
        bars: data.bars.map((bar) => ({ time: bar.time, buy: bar.buy, sell: bar.sell })),
      };
    }
  }

  /**
   * Hand finished bars to the local store, once each. A bar is finished when
   * its window has closed; the forming bar is never written, or a reload would
   * replay a half-filled column as a whole one.
   */
  private persistClosed(payload: ReadonlyArray<FootprintBarPayload>, seconds: number): void {
    const key = this.historyKeyFor;
    if (!key) return;
    const closed = closedBarsForStore({
      payload,
      seconds,
      nowSec: Math.floor(Date.now() / 1000),
      saved: this.savedClosed,
    });
    if (closed.length === 0) return;
    for (const bar of closed) this.savedClosed.set(bar.time, footprintBarSignature(bar));
    // Bounded: a long session keeps signatures for its whole window only.
    if (this.savedClosed.size > 5_000) {
      const cutoff = Math.min(...this.savedClosed.keys()) + 1_000;
      for (const time of [...this.savedClosed.keys()]) if (time < cutoff) this.savedClosed.delete(time);
    }
    void saveFootprintHistory(key, closed);
  }

  private barTouched(openSec: number, seconds: number): boolean {
    if (this.dirtyMinutes.size === 0) return false;
    const end = openSec + seconds;
    for (const minute of this.dirtyMinutes) {
      if (minute >= openSec && minute < end) return true;
    }
    return false;
  }
}
