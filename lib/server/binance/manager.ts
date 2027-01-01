import "server-only";

import crypto from "node:crypto";

import { audit } from "../audit/log";
import { redactJson } from "../audit/redact";
import { alert } from "../alerts/dispatch";
import { serverConfig, type EnvConfig } from "../env/config";
import {
  assertPersistenceProfile,
  persistenceProfileFromConfig,
  type PersistenceProfile,
} from "../profile/context";
import { healthSignals, setHealthSignal } from "../health/state";
import { log } from "../log/logger";
import { syncClock, type ClockState } from "./clock";
import { FAST_CLOCK_REFRESH_MS, syncFastClock } from "./fast/clock";
import { FastOrderChannel } from "./fast/order-channel";
import { fastTradeGate } from "./fast/can-trade";
import { FastOrderService, type FastOrderInput, type FastOrderOutcome, type FastOrderTransport } from "./fast/order-service";
import { FastProtectionService, type FastAlgoTransport, type FastProtectResult, type FastRemoveResult } from "./fast/protection-service";
import { getRuntime, setRuntime } from "../runtime/flags";
import { publishFastState } from "./fast/state-push";
import { STATE_SYNC_WARN_MS } from "../../trading/fast-safety";
import { bumpMutationEpoch } from "./mutation-queue";
import { getMutationEpoch } from "./mutation-queue";

function applyRuntimeRiskOverrides(cfg: EnvConfig, profile: PersistenceProfile): void {
  const read = (key: string): number | null => {
    try {
      const raw = getRuntime(key, "", profile);
      const n = Number(raw);
      return raw !== "" && Number.isFinite(n) && n > 0 ? n : null;
    } catch {
      return null;
    }
  };
  const order = read("risk_max_order_notional");
  if (order != null) cfg.risk.maxOrderNotionalUsd = order;
  const gross = read("risk_max_gross_exposure");
  if (gross != null) cfg.risk.maxGrossExposureUsd = gross;
  const positions = read("risk_max_open_positions");
  if (positions != null) cfg.risk.maxOpenPositions = Math.floor(positions);
  const loss = read("risk_daily_loss_pct");
  if (loss != null) cfg.risk.dailyLossPct = loss;
  try {
    const fast = getRuntime("fast_execution", "", profile);
    if (fast === "1") cfg.fastExecution = true;
    else if (fast === "0") cfg.fastExecution = false;
  } catch {
    // Keep the config default when runtime storage is unavailable.
  }
}
import { readWithRetry } from "./fast/retry";
import { markFastConnect } from "./fast/timing";
import { MetadataCache } from "./metadata";
import { StreamOwnerLease } from "./lease";
import { findActiveIntents, findByClientOrderId, intentsInUncertainStates, updateIntent } from "./intents";
import { OrderService, newServerClientOrderId, type ReferencePrice } from "./orders";
import { RateLimiter } from "./ratelimit";
import { BinanceRestClient, BinanceApiError } from "./rest";
import { TransportTimeoutError } from "./transport";
import { CircuitBreakerOpenError } from "../resilience/circuit-breaker";
import {
  commissionAssetsSinceUtcMidnight,
  dailyPnlSinceUtcMidnight,
  recordCommissionPrice,
  type RiskSnapshot,
} from "./risk";
import { Reconciler, checkPositionProtection, type ReconResult } from "./recon";
import { incomeLedgerIncludes, syncIncomeHistory, type IncomeSyncResult } from "./income";
import { markIncomeSyncFailed, markIncomeSyncSucceeded } from "./metrics-freshness";
import { withRiskMutation, withRiskMutationSync } from "./mutation-queue";
import { cancelAllAndFlatten, type EmergencyFlattenSummary } from "./emergency";
import { cancelOrphanedClosePositionAlgos, openClosePositionAlgoIds } from "./algo-orphans";
import { publishLive } from "./sse";
import {
  applyAccountEvent,
  applyAccountSnapshot,
  applyAlgoOrderEvent,
  applyAuthoritativeAlgoOrders,
  applyAuthoritativeOpenOrders,
  applyMarkPrice,
  applyOpenOrdersSnapshot,
  applySymbolOpenOrdersSnapshot,
  applyOrderEvent,
  beginAuthoritativeRead,
  clearStateMismatch,
  noteStateMismatch,
  stateMismatchEntries,
  fillExecutionKey,
  fillExists,
  persistFill,
  rememberFill,
  hydrateFillsFromLog,
  rememberHistoricalOrder,
  applyPositionSnapshot,
  applySymbolLeverage,
  balanceUsd,
  grossExposureUsd,
  liveState,
  type LivePosition,
  markAlgoStateFresh,
  markAlgoStateStale,
  openPositionCount,
  refreshPositionMarkAfterAccountUpdate, isAlgoStateStale } from "./state";
import { backfillHistoricalOrders, historySymbols, hydrateHistoricalOrders } from "./order-history";
import { getProtectionIntent, isProtectionIntentLocked, listProtectionIntents, setProtectionStatus } from "./protection";
import { StreamLeaseUnavailableError, UserDataStream } from "./stream";
import { MARK_STALE_AFTER_MS, MarkPriceStream } from "./mark-price-stream";
import type { AccountUpdateEvent, AlgoUpdateEvent, BinanceAlgoOrder, BinanceOrder, OrderTradeUpdateEvent, UserStreamEvent } from "./types";
import { getDb } from "../db/connection";
import { runRetentionPass } from "../db/retention";
import { createHeartbeatMonitor, type HeartbeatMonitor } from "../heartbeat";
import {
  activeFreezes,
  describeActiveFreezes,
  evaluateFreezes,
  lastCleanReconAt,
  registerFreeze,
  type FreezeClearContext,
  type FreezeCode,
} from "./freeze";
import { trackFillReceived, trackFreezeTriggered, trackOrderFilled, trackSystemStart, trackSystemStop, trackUnfreezeCleared, updateTradingGauges } from "../metrics/instrument";

/**
 * Stable dedupe key for a persisted stream event. A re-sent event carries the
 * same exchange identifiers even if the wrapper timestamp differs, so the key
 * uses the semantic event fields only (never the local receive time).
 */
function streamEventDedupeKey(ev: UserStreamEvent): string {
  const kind = String(ev.e);
  let key: string;
  if (kind === "ORDER_TRADE_UPDATE") {
    const o = (ev as OrderTradeUpdateEvent).o;
    key = ["ot", o.s, o.i, o.c, o.t ?? "", o.X, o.l, o.z, o.L, o.rp, o.T ?? ""].join("|");
  } else if (kind === "ALGO_UPDATE") {
    const algo = ev as AlgoUpdateEvent;
    const o = algo.o;
    key = ["algo", o.s ?? "", o.caid ?? "", o.aid ?? "", o.X ?? "", o.ai ?? "", o.T ?? algo.T ?? ""].join("|");
  } else {
    key = ["raw", kind, JSON.stringify(ev)].join("|");
  }
  return crypto.createHash("sha256").update(key).digest("hex");
}

export type ManagerStatus = "idle" | "starting" | "ready" | "error";

const PRICE_CACHE_MS = 10_000;

/** Mark-price poll cadence for open positions; bounded REST budget. */
const MARK_PRICE_REFRESH_MS_FALLBACK = 15_000;

/**
 * Clock resync cadence, well under the 5-minute staleness threshold used by
 * clockIsHealthy / buildHealthStatus. Kept short so a drifting host clock is
 * tracked proactively instead of being discovered reactively through a `-1021`
 * rejection and its retry; each sync is three weight-1 `/fapi/v1/time` probes.
 */
const CLOCK_REFRESH_MS = 60 * 1000;
const ACCOUNT_UPDATE_SNAPSHOT_DEBOUNCE_MS = 50;
/** Small coalescing delay before the authoritative read after a fast ack. */
const FAST_REFRESH_DELAY_MS = 25;
const ACCOUNT_UPDATE_SNAPSHOT_RETRY_MS = 2_000;

/** First retention pass after attach (let startup settle), then daily. */
const RETENTION_INITIAL_DELAY_MS = 5 * 60 * 1000;
const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Positions the fallback REST mark poll must refresh.
 *
 * The public mark-price stream is primary, so a poll only heals a position
 * whose mark is missing or older than the stream's own staleness bound. A
 * healthy stream therefore makes every poll a no-op: zero REST requests for
 * any number of open positions. Exported for the request-budget test.
 */
export function positionsNeedingMarkRefresh(
  positions: Iterable<LivePosition>,
  now = Date.now(),
  staleAfterMs = MARK_STALE_AFTER_MS,
): LivePosition[] {
  return [...positions].filter((position) => {
    if (Number(position.qty) === 0) return false;
    if (position.markPriceSource !== "exchange") return true;
    if (!(Number(position.markPrice) > 0)) return true;
    return now - position.updatedAt > staleAfterMs;
  });
}

/** Single retry for a failed post-ALGO_UPDATE conditional-order refresh. */
const ALGO_ORDER_REFRESH_RETRY_MS = 2_000;

export class BinanceLiveManager {
  status: ManagerStatus = "idle";
  error: string | null = null;

  readonly cfg: EnvConfig;
  readonly persistenceProfile: PersistenceProfile;
  readonly limiter: RateLimiter;
  readonly rest: BinanceRestClient;
  readonly metadata: MetadataCache;
  readonly orders: OrderService;
  private lease: StreamOwnerLease;
  private stream: UserDataStream | null = null;
  private recon: Reconciler;
  private reconTimer: ReturnType<typeof setInterval> | null = null;
  private accountUpdateSnapshotTimer: ReturnType<typeof setTimeout> | null = null;
  private accountUpdateSnapshotRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private accountUpdateSnapshotPromise: Promise<void> | null = null;
  private accountUpdateSnapshotPending = false;
  private accountUpdateSnapshotRevision = 0;
  private algoOrderRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Delay before the single refresh retry; tests shorten it. */
  algoOrderRefreshRetryMs = ALGO_ORDER_REFRESH_RETRY_MS;
  private lifecycleGeneration = 0;
  /**
   * Periodic proactive clock resync. Without it the clock signal goes stale
   * after CLOCK_STALE_MS (5 min) whenever a session never trips a -1021 skew
   * error — a one-shot startup sync left any session longer than five minutes
   * showing "clock degraded" on /status.
   */
  private clockTimer: ReturnType<typeof setInterval> | null = null;
  /**
   * Periodic mark-price refresh for open positions. Primary freshness now
   * comes from the public mark-price stream; this poll is the fallback for
   * stream outages, symbol-set changes, and missed events.
   */
  private markPriceTimer: ReturnType<typeof setTimeout> | null = null;
  /** Daily, batched log retention. Runs outside the risk mutation queue. */
  private retentionTimer: ReturnType<typeof setTimeout> | null = null;
  /** Optional dead-man's-switch pings while attached. */
  private heartbeatMonitor: HeartbeatMonitor | null = null;
  private _markPriceStream: MarkPriceStream | null = null;
  /** Public mark-price stream (no credentials); drives per-second PnL updates. */
  get markPriceStream(): MarkPriceStream {
    if (!this._markPriceStream) {
      this._markPriceStream = new MarkPriceStream(this.cfg.env, () => this.publishMarkPriceIfChanged());
    }
    return this._markPriceStream;
  }
  private startPromise: Promise<void> | null = null;
  /** Generation the in-flight startPromise belongs to. */
  private startPromiseGeneration = 0;
  private priceCache = new Map<string, { price: string; ts: number }>();
  /** Fast path only: kept-alive REST order channel, opened during connect. */
  fastOrderChannel: FastOrderChannel | null = null;
  /** Fast path only: thin order entry over the kept-alive channel. */
  fastOrders: FastOrderService | null = null;
  fastProtection: FastProtectionService | null = null;
  private fastOrphanTimer: ReturnType<typeof setInterval> | null = null;
  private fastOrphanTick = 0;
  /** Publishes the single canTrade signal while the fast path is active. */
  private fastTradeTimer: ReturnType<typeof setInterval> | null = null;
  private fastTradeKey = "";
  /** Serializes fast snapshots so a later snapshot never overwrites newer state. */
  private fastSnapshotTail: Promise<void> = Promise.resolve();
  /** Coalesced authoritative REST refresh after fast acks. */
  private fastRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private fastRefreshRunning = false;
  private fastRefreshPending = false;
  private fastRefreshWaiters: Array<() => void> = [];
  private priceWarmTimer: ReturnType<typeof setInterval> | null = null;
  private priceWarmBusy = false;
  private readonly priceWarmSymbols = new Set<string>();
  private readonly fastRefreshSymbols = new Set<string>();
  /** Symbols for which the >3 s mismatch warning already forced a refresh. */
  private readonly mismatchRefreshDone = new Set<string>();

  constructor(cfg?: EnvConfig) {
    this.cfg = cfg ?? serverConfig();
    this.persistenceProfile = persistenceProfileFromConfig(this.cfg);
    applyRuntimeRiskOverrides(this.cfg, this.persistenceProfile);
    this.limiter = new RateLimiter(this.cfg.rateInternalPerMin);
    this.rest = new BinanceRestClient(this.cfg, this.limiter, async () => {
      const generation = this.lifecycleGeneration;
      if (this.cfg.fastExecution) {
        await syncClock(
          async () => (await readWithRetry("time", () => this.rest.getTime())).serverTime,
          3,
          () => this.isGenerationCurrent(generation),
          this.persistenceProfile,
        );
        // The kept-alive fast order channel signs with its own copy of the
        // offset; keep it on the same clock after every resync.
        this.fastOrderChannel?.syncClockOffset();
        return;
      }
      await syncClock(
        async () => (await this.rest.getTime()).serverTime,
        3,
        () => this.isGenerationCurrent(generation),
        this.persistenceProfile,
      );
    });
    this.metadata = new MetadataCache(this.rest, this.persistenceProfile);
    this.lease = new StreamOwnerLease("uds", this.cfg.leaseTtlMs, this.persistenceProfile);
    this.orders = new OrderService({
      cfg: this.cfg,
      persistenceProfile: this.persistenceProfile,
      rest: this.rest,
      getConstraints: (symbol) => this.metadata.getConstraints(symbol),
      getReferencePrice: (symbol) => this.getReferencePrice(symbol),
      getProtectionTriggerPrice: async (symbol) => {
        const ticker = await this.rest.getTickerPrice(symbol);
        return { price: ticker.price, at: ticker.time ?? Date.now() };
      },
      getRiskSnapshot: () => this.getRiskSnapshot(),
      fetchFreshRisk: async () => {
        const [account, positions] = await Promise.all([
          this.rest.getAccount(),
          this.rest.getPositionRisk(),
        ]);
        // The daily-loss figure needs the current USD value of any non-USD
        // commission asset, so prices are refreshed at evaluation time.
        await this.refreshCommissionPrices();
        return { account, positions };
      },
      freeze: (reason, code) => this.freeze(reason, code),
      unfreeze: () => this.unfreezeIfClear(),
      emit: (event, data) => publishLive(event, data),
    });
    this.recon = this.createReconciler(0);
    if (this.cfg.fastExecution) this.initFastServices();
  }

  /** Creates the kept-alive order channel and fast services (idempotent). */
  private initFastServices(): void {
    if (!this.fastOrderChannel) this.fastOrderChannel = new FastOrderChannel(this.cfg);
    if (!this.fastOrders && this.fastOrderChannel) {
      this.fastOrders = new FastOrderService({
        cfg: this.cfg,
        profile: this.persistenceProfile,
        transport: this.fastOrderChannel.client as unknown as FastOrderTransport,
        getConstraints: (symbol) => this.metadata.getConstraints(symbol),
        getCachedPrice: (symbol) => this.cachedPriceOnly(symbol),
        onPositionChanged: (symbol) => {
          void this.fastProtection?.resizePosition(symbol).catch(() => undefined);
        },
        onAck: (symbol) => this.scheduleFastRefresh(symbol ? [symbol] : []),
        onClockSkew: () => this.onFastClockSkew(),
      });
    }
    if (!this.fastProtection && this.fastOrderChannel) {
      this.fastProtection = new FastProtectionService({
        cfg: this.cfg,
        profile: this.persistenceProfile,
        transport: this.fastOrderChannel.client as unknown as FastAlgoTransport,
        getConstraints: (symbol) => this.metadata.getConstraints(symbol),
        onAck: (symbol) => this.scheduleFastRefresh(symbol ? [symbol] : []),
        onClockSkew: () => this.onFastClockSkew(),
      });
    }
  }

  /**
   * Recovery for a -1021 rejected by the fast channel: resync the exchange
   * clock with 3 samples (lowest RTT kept) and apply it to the fast channel
   * so the caller can retry once.
   */
  private async onFastClockSkew(): Promise<void> {
    const generation = this.lifecycleGeneration;
    if (!this.isGenerationCurrent(generation)) return;
    log.warn("fast channel -1021; resyncing clock", { generation });
    try {
      await this.syncClockForGeneration(generation);
    } catch (err) {
      log.warn("fast channel clock resync failed", { error: String(err) });
    }
  }

  /**
   * Schedules ONE coalesced authoritative REST read (positions, regular open
   * orders, per-symbol open algo orders) after a fast ack or a forced sync.
   */
  scheduleFastRefresh(symbols: string[] = []): void {
    if (!this.cfg.fastExecution) return;
    for (const s of symbols) if (s) this.fastRefreshSymbols.add(s);
    if (this.fastRefreshRunning) {
      this.fastRefreshPending = true;
      return;
    }
    if (this.fastRefreshTimer) return;
    const generation = this.lifecycleGeneration;
    this.fastRefreshTimer = setTimeout(() => {
      this.fastRefreshTimer = null;
      void this.runFastRefresh(generation).catch((err: unknown) => {
        if (this.isGenerationCurrent(generation)) log.warn("fast authoritative refresh failed", { error: String(err) });
      });
    }, FAST_REFRESH_DELAY_MS);
  }

  private async runFastRefresh(generation: number): Promise<void> {
    if (!this.isGenerationCurrent(generation)) return;
    if (this.fastRefreshRunning) {
      this.fastRefreshPending = true;
      return;
    }
    this.fastRefreshRunning = true;
    try {
      do {
        this.fastRefreshPending = false;
        const readSeq = beginAuthoritativeRead();
        const wanted = new Set(this.fastRefreshSymbols);
        this.fastRefreshSymbols.clear();
        // Start the per-symbol algo read alongside positions/orders for symbols
        // already known from the ack; otherwise it runs serially after them.
        const algoPrefetch = new Map<string, Promise<{ rows?: BinanceAlgoOrder[]; err?: unknown }>>();
        for (const symbol of wanted) {
          if (!symbol) continue;
          algoPrefetch.set(
            symbol,
            this.rest.getOpenAlgoOrders(symbol).then(
              (rows) => ({ rows }),
              (err) => ({ err }),
            ),
          );
        }
        const positionsBefore = new Map(
          [...liveState().positions.entries()].map(([s, p]) => [s, `${p.side}:${p.qty}`] as const),
        );
        const [posRes, ordersRes] = await Promise.allSettled([
          this.rest.getPositionRisk(),
          this.rest.getOpenOrders(),
        ]);
        if (!this.isGenerationCurrent(generation)) return;
        if (posRes.status === "fulfilled") {
          applyPositionSnapshot(posRes.value, Date.now(), readSeq);
          for (const row of posRes.value) {
            if (Number(row.positionAmt) !== 0) wanted.add(row.symbol);
          }
          for (const symbol of liveState().positions.keys()) wanted.add(symbol);
          for (const symbol of positionsBefore.keys()) wanted.add(symbol);
          this.syncMarkPriceSubscriptions();
        } else {
          log.debug("fast refresh: positions read failed", { error: String(posRes.reason) });
        }
        if (ordersRes.status === "fulfilled") {
          applyAuthoritativeOpenOrders(ordersRes.value, readSeq);
          for (const o of ordersRes.value) wanted.add(o.symbol);
          for (const o of liveState().openOrders.values()) wanted.add(o.symbol);
        } else {
          log.debug("fast refresh: open orders read failed", { error: String(ordersRes.reason) });
        }
        for (const intent of findActiveIntents(this.persistenceProfile)) wanted.add(intent.symbol);
        for (const intent of listProtectionIntents(this.persistenceProfile)) wanted.add(intent.symbol);
        await Promise.all([...wanted].filter(Boolean).map(async (symbol) => {
          try {
            const prefetched = algoPrefetch.get(symbol);
            let algoRows: BinanceAlgoOrder[];
            if (prefetched) {
              const result = await prefetched;
              if (result.err) throw result.err;
              algoRows = result.rows ?? [];
            } else {
              algoRows = await this.rest.getOpenAlgoOrders(symbol);
            }
            if (!this.isGenerationCurrent(generation)) return;
            const legsBefore = [...liveState().openOrders.values()].filter(
              (o) => o.symbol === symbol && o.kind === "algo",
            ).length;
            applyAuthoritativeAlgoOrders(symbol, algoRows, readSeq);
            const legsAfter = [...liveState().openOrders.values()].filter(
              (o) => o.symbol === symbol && o.kind === "algo",
            ).length;
            if (legsBefore > 0 && legsAfter === 0 && liveState().positions.has(symbol)) {
              log.warn("fast refresh: algo read reported no legs for an open position", {
                symbol,
                readReturned: Array.isArray(algoRows) ? algoRows.length : "non-array",
                legsBefore,
              });
            }
            markAlgoStateFresh(symbol);
          } catch (err) {
            if (this.isGenerationCurrent(generation)) markAlgoStateStale(symbol);
            log.debug("fast refresh: algo read failed", { symbol, error: String(err) });
          }
        }));
        if (!this.isGenerationCurrent(generation)) return;
        // Stops follow the authoritative size; local-only no-op when they match.
        for (const [symbol, pos] of liveState().positions) {
          if (positionsBefore.get(symbol) !== `${pos.side}:${pos.qty}`) {
            void this.fastProtection?.resizePosition(symbol).catch(() => undefined);
          }
        }
        for (const symbol of positionsBefore.keys()) {
          if (!liveState().positions.has(symbol)) {
            void this.fastProtection?.resizePosition(symbol).catch(() => undefined);
          }
        }
        updateTradingGauges();
        setHealthSignal({ snapshot: { fetchedAt: Date.now() } });
        publishFastState(this);
        publishLive("snapshot", { at: Date.now() });
        publishLive("account-update", { at: Date.now() });
      } while (this.fastRefreshPending && this.isGenerationCurrent(generation));
    } finally {
      this.fastRefreshRunning = false;
      const waiters = this.fastRefreshWaiters;
      this.fastRefreshWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  /** Resolves after the next coalesced authoritiative refresh finishes. */
  private waitForFastRefresh(): Promise<void> {
    return new Promise((resolve) => {
      this.fastRefreshWaiters.push(resolve);
    });
  }

  /**
   * Local vs exchange consistency check (fast path, every 3 s tick). A
   * disagreement that lasts more than 3 s shows the visible sync warning and
   * forces one authoritative refresh per mismatch episode.
   */
  private async checkFastStateConsistency(generation: number, checkOrders: boolean): Promise<void> {
    // Use the REST client, not the fast order channel: a background consistency
    // read that lands on the single warm order socket opens a second TLS
    // connection, and the order behind it waits ~500 ms for that handshake.
    let rows: Array<{ symbol: string; positionAmt: string }>;
    try {
      rows = await this.rest.getPositionRisk();
    } catch {
      return;
    }
    if (!this.isGenerationCurrent(generation) || !Array.isArray(rows)) return;
    const now = Date.now();
    const exchange = new Map(
      rows.filter((r) => Number(r.positionAmt) !== 0).map((r) => [r.symbol, Number(r.positionAmt)] as const),
    );
    const symbols = new Set([
      ...liveState().positions.keys(),
      ...exchange.keys(),
      ...stateMismatchEntries().map((e) => e.symbol),
    ]);
    for (const symbol of symbols) {
      const p = liveState().positions.get(symbol);
      const local = p ? (p.side === "long" ? 1 : -1) * Number(p.qty) : 0;
      if (Math.abs(local - (exchange.get(symbol) ?? 0)) > 1e-12) {
        noteStateMismatch(symbol, now);
      } else {
        clearStateMismatch(symbol);
        this.mismatchRefreshDone.delete(symbol);
      }
    }
    if (checkOrders) {
      try {
        const exchangeOrders = await this.rest.getOpenOrders();
        if (!this.isGenerationCurrent(generation)) return;
        if (Array.isArray(exchangeOrders)) {
          const exBySymbol = new Map<string, Set<string>>();
          for (const o of exchangeOrders) {
            const sym = o.symbol ?? "";
            const id = o.clientOrderId ?? "";
            if (!sym || !id) continue;
            const set = exBySymbol.get(sym) ?? new Set<string>();
            set.add(id);
            exBySymbol.set(sym, set);
          }
          const localBySymbol = new Map<string, Set<string>>();
          for (const o of liveState().openOrders.values()) {
            if (o.kind !== "order") continue;
            const set = localBySymbol.get(o.symbol) ?? new Set<string>();
            set.add(o.clientOrderId);
            localBySymbol.set(o.symbol, set);
          }
          const orderSymbols = new Set([
            ...exBySymbol.keys(),
            ...localBySymbol.keys(),
            ...stateMismatchEntries().map((e) => e.symbol),
          ]);
          for (const sym of orderSymbols) {
            const ex = exBySymbol.get(sym) ?? new Set<string>();
            const lo = localBySymbol.get(sym) ?? new Set<string>();
            const equal = ex.size === lo.size && [...ex].every((id) => lo.has(id));
            if (equal) {
              clearStateMismatch(sym);
              this.mismatchRefreshDone.delete(sym);
            } else {
              noteStateMismatch(sym, now);
            }
          }
        }
      } catch {
        // Best effort; the next tick retries.
      }
    }
    const overdue = stateMismatchEntries().filter((e) => now - e.since >= STATE_SYNC_WARN_MS);
    const need = overdue.map((e) => e.symbol).filter((s) => !this.mismatchRefreshDone.has(s));
    if (need.length > 0) {
      for (const s of need) this.mismatchRefreshDone.add(s);
      this.scheduleFastRefresh(need);
      // Shows the visible SYNC WARNING through the fast-state payload.
      publishFastState(this);
    }
  }

  /** Active risk caps (runtime overrides applied on top of env defaults). */
  riskLimits() {
    return { ...this.cfg.risk };
  }

  /** Saves risk cap overrides per profile and applies them to this manager. */
  updateRiskLimits(patch: Partial<Pick<import("../env/config").EnvConfig["risk"], "maxOrderNotionalUsd" | "maxGrossExposureUsd" | "maxOpenPositions" | "dailyLossPct">>): ReturnType<BinanceLiveManager["riskLimits"]> {
    const map: Array<[keyof typeof patch, string]> = [
      ["maxOrderNotionalUsd", "risk_max_order_notional"],
      ["maxGrossExposureUsd", "risk_max_gross_exposure"],
      ["maxOpenPositions", "risk_max_open_positions"],
      ["dailyLossPct", "risk_daily_loss_pct"],
    ];
    for (const [field, key] of map) {
      const value = patch[field];
      if (value == null) continue;
      if (!Number.isFinite(value) || value <= 0) throw new Error(`${key} must be a positive number`);
      setRuntime(key, String(value), Date.now(), this.persistenceProfile);
      (this.cfg.risk as Record<string, unknown>)[field] = field === "maxOpenPositions" ? Math.floor(value) : value;
    }
    return this.riskLimits();
  }

  /** Switches fastExecution for this profile; refused while orders or positions are open. */
  async setFastExecution(enabled: boolean): Promise<{ ok: boolean; fastExecution: boolean; error?: string }> {
    const state = liveState();
    if (state.positions.size > 0 || state.openOrders.size > 0) {
      return { ok: false, fastExecution: this.cfg.fastExecution === true, error: "Cannot switch execution mode while a position or open order exists" };
    }
    if (enabled) {
      this.initFastServices();
      if (!this.fastOrderChannel) return { ok: false, fastExecution: false, error: "Fast order channel unavailable" };
      const status = await this.fastOrderChannel.start();
      if (!status.ready) return { ok: false, fastExecution: this.cfg.fastExecution === true, error: `Fast order channel not ready: ${status.error ?? "unknown"}` };
    }
    this.cfg.fastExecution = enabled;
    setRuntime("fast_execution", enabled ? "1" : "0", Date.now(), this.persistenceProfile);
    if (enabled) {
      this.startFastTradePublisher(this.lifecycleGeneration);
      void this.fastProtection?.sweepOrphans();
    }
    return { ok: true, fastExecution: enabled };
  }

  /** Test harness only: drops the user-data stream socket (forces reconnect). */
  dropStreamForTest(): boolean {
    const stream = this.stream as unknown as { forceDropForTest?: () => void } | null;
    if (!stream?.forceDropForTest) return false;
    stream.forceDropForTest();
    return true;
  }

  /**
   * Seeds the reference price cache from a live public quote (for example the
   * browser's chart ticker poll) so the hot order path does not need a fresh
   * REST ticker before submitting. The background refresher keeps used symbols
   * warm while the operator trades.
   */
  noteReferencePrice(symbol: string, price: number | string): void {
    const n = Number(price);
    if (!symbol || !Number.isFinite(n) || n <= 0) return;
    this.priceCache.set(symbol, { price: String(n), ts: Date.now() });
    if (this.priceWarmSymbols.size >= 24 && !this.priceWarmSymbols.has(symbol)) return;
    this.priceWarmSymbols.add(symbol);
    if (this.priceWarmTimer) return;
    this.priceWarmTimer = setInterval(() => {
      if (this.priceWarmBusy) return;
      this.priceWarmBusy = true;
      void Promise.allSettled(
        [...this.priceWarmSymbols].map(async (sym) => {
          const ticker = await this.rest.getTickerPrice(sym);
          const p = Number(ticker.price);
          if (Number.isFinite(p) && p > 0) this.priceCache.set(sym, { price: String(p), ts: Date.now() });
        }),
      ).finally(() => {
        this.priceWarmBusy = false;
      });
    }, 5_000);
  }

  /** Cached-only reference price: never fetches on the hot path. */
  cachedPriceOnly(symbol: string): string | null {
    const pos = liveState().positions.get(symbol);
    if (pos && Number(pos.markPrice) > 0) return pos.markPrice;
    if (pos && Number(pos.entryPrice) > 0) return pos.entryPrice;
    const cached = this.priceCache.get(symbol);
    if (cached && Date.now() - cached.ts < PRICE_CACHE_MS) return cached.price;
    return null;
  }

  /** Single trading signal for UI and order routes (fast and old paths). */
  tradeGate() {
    return fastTradeGate(this.cfg, this);
  }

  /** Starts pushing canTrade changes (250 ms change detection, in memory only). */
  private startFastTradePublisher(generation: number): void {
    if (!this.cfg.fastExecution) return;
    if (this.fastTradeTimer) clearInterval(this.fastTradeTimer);
    const publish = () => {
      if (!this.isGenerationCurrent(generation)) return;
      const gate = fastTradeGate(this.cfg, this);
      const key = `${gate.canTrade}|${gate.syncing}|${gate.reason ?? ""}`;
      if (key === this.fastTradeKey) return;
      this.fastTradeKey = key;
      publishLive("trade-state", { fast: true, canTrade: gate.canTrade, syncing: gate.syncing, reason: gate.reason });
    };
    publish();
    this.fastTradeTimer = setInterval(publish, 250);
  }

  async fastPlaceOrder(input: FastOrderInput): Promise<FastOrderOutcome> {
    bumpMutationEpoch();
    const reject = (error: string): FastOrderOutcome => ({ ok: false, clientOrderId: input.clientOrderId, error });
    if (!this.fastOrders) return reject("Fast order channel is not available");
    const gate = this.tradeGate();
    if (!gate.canTrade) return reject(`Trading blocked: ${gate.reason ?? "syncing"}`);
    // Risk limits need a reference price for MARKET/STOP orders. Warm it once
    // before the hot path; the order service fails closed if it is still missing.
    if (input.type !== "LIMIT" && !input.reduceOnly && !this.cachedPriceOnly(input.symbol)) {
      try {
        await this.getReferencePrice(input.symbol);
      } catch {
        // Fall through: the order service rejects with RISK_REFERENCE_PRICE_UNAVAILABLE.
      }
    }
    const placed = await this.fastOrders.place(input);
    // Return the confirmed position in the same response: the ack scheduled a
    // fresh exchange read; wait for it instead of returning a stale empty book
    // that the browser would apply over a newer pushed state.
    if (placed.ok && input.type === "MARKET" && (this.fastRefreshTimer !== null || this.fastRefreshRunning)) {
      await this.waitForFastRefresh();
    }
    return placed;
  }

  async fastCancelOrder(clientOrderId: string, symbol: string): Promise<FastOrderOutcome> {
    bumpMutationEpoch();
    if (!this.fastOrders) return { ok: false, clientOrderId, error: "Fast order channel is not available" };
    const gate = this.tradeGate();
    if (!gate.canTrade) return { ok: false, clientOrderId, error: `Trading blocked: ${gate.reason ?? "syncing"}` };
    return this.fastOrders.cancel(clientOrderId, symbol);
  }

  async fastProtect(symbol: string, tpPrice?: string, slPrice?: string): Promise<FastProtectResult> {
    bumpMutationEpoch();
    if (!this.fastProtection) return { ok: false, error: "Fast protection is not available" };
    const gate = this.tradeGate();
    if (!gate.canTrade) {
      const error = `Trading blocked: ${gate.reason ?? "syncing"}`;
      return { ok: false, error };
    }
    return this.fastProtection.protect(symbol, { tpPrice, slPrice });
  }

  async fastRemoveProtection(symbol: string): Promise<FastRemoveResult> {
    bumpMutationEpoch();
    if (!this.fastProtection) return { ok: false, error: "Fast protection is not available" };
    const gate = this.tradeGate();
    if (!gate.canTrade) return { ok: false, error: `Trading blocked: ${gate.reason ?? "syncing"}` };
    return this.fastProtection.remove(symbol);
  }

  async fastClosePosition(symbol: string): Promise<FastOrderOutcome> {
    bumpMutationEpoch();
    if (!this.fastOrders) return { ok: false, clientOrderId: "", error: "Fast order channel is not available" };
    const channel = this.fastOrderChannel?.status();
    if (!channel?.ready) return { ok: false, clientOrderId: "", error: `Close blocked: order channel ${channel?.error ?? "not ready"}` };
    const outcome = await this.fastOrders.close(symbol);
    if (outcome.ok) void this.fastProtection?.sweepOrphans([symbol]);
    return outcome;
  }

  private isGenerationCurrent(generation: number): boolean {
    return this.lifecycleGeneration === generation && this.status !== "idle";
  }

  private assertGeneration(generation: number): void {
    if (!this.isGenerationCurrent(generation)) throw new Error("manager startup cancelled");
  }

  private createReconciler(generation: number): Reconciler {
    return new Reconciler({
      persistenceProfile: this.persistenceProfile,
      rest: this.rest,
      snapshot: () => this.snapshot(generation),
      freeze: (reason, code) => {
        if (this.isGenerationCurrent(generation)) this.freeze(reason, code);
      },
      unfreeze: () => {
        if (this.isGenerationCurrent(generation)) this.unfreezeIfClear();
      },
      isCurrent: () => this.isGenerationCurrent(generation),
      // Restores run in recon's post phase, outside its settle lock.
      restoreProtection: (intent) => withRiskMutation(() => this.orders.restoreProtection(intent)),
    });
  }

  private clearTimers(): void {
    if (this.reconTimer) {
      clearInterval(this.reconTimer);
      this.reconTimer = null;
    }
    if (this.clockTimer) {
      clearInterval(this.clockTimer);
      this.clockTimer = null;
    }
    if (this.fastTradeTimer) {
      clearInterval(this.fastTradeTimer);
      this.fastTradeTimer = null;
    }
    if (this.priceWarmTimer) {
      clearInterval(this.priceWarmTimer);
      this.priceWarmTimer = null;
    }
    if (this.fastOrphanTimer) {
      clearInterval(this.fastOrphanTimer);
      this.fastOrphanTimer = null;
    }
    if (this.fastRefreshTimer) {
      clearTimeout(this.fastRefreshTimer);
      this.fastRefreshTimer = null;
    }
    if (this.markPriceTimer) {
      clearTimeout(this.markPriceTimer);
      this.markPriceTimer = null;
    }
    if (this.retentionTimer) {
      clearTimeout(this.retentionTimer);
      this.retentionTimer = null;
    }
    this.heartbeatMonitor?.stop();
    this.heartbeatMonitor = null;
    if (this.accountUpdateSnapshotTimer) {
      clearTimeout(this.accountUpdateSnapshotTimer);
      this.accountUpdateSnapshotTimer = null;
    }
    if (this.accountUpdateSnapshotRetryTimer) {
      clearTimeout(this.accountUpdateSnapshotRetryTimer);
      this.accountUpdateSnapshotRetryTimer = null;
    }
    for (const timer of this.algoOrderRefreshTimers.values()) clearTimeout(timer);
    this.algoOrderRefreshTimers.clear();
    this.markPriceStream.stop();
  }

  private cleanupRuntime(): void {
    this.clearTimers();
    this.stream?.stop();
    this.stream = null;
  }

  private async cleanupRuntimeAndWait(): Promise<void> {
    this.clearTimers();
    const stream = this.stream;
    this.stream = null;
    if (stream) await stream.stopAndWait();
  }

  private syncClockForGeneration(generation: number): Promise<ClockState> {
    if (this.cfg.fastExecution) {
      // 3 samples, lowest-RTT kept: a single sample on a slow demo response
      // (+2.6 s ping) gave a ~+900 ms offset that signed fast orders ahead
      // of server time and produced -1021 rejections for minutes.
      return syncClock(
        async () => (await readWithRetry("time", () => this.rest.getTime())).serverTime,
        3,
        () => this.isGenerationCurrent(generation),
        this.persistenceProfile,
      ).then((clock) => {
        this.fastOrderChannel?.syncClockOffset();
        return clock;
      });
    }
    return syncClock(
      async () => (await this.rest.getTime()).serverTime,
      3,
      () => this.isGenerationCurrent(generation),
      this.persistenceProfile,
    );
  }

  /** Fast startup: reuse a stored offset for up to 5 minutes, else one sample. */
  private startupClockForGeneration(generation: number): Promise<ClockState> {
    if (!this.cfg.fastExecution) return this.syncClockForGeneration(generation);
    return syncFastClock(
      this.rest,
      () => this.isGenerationCurrent(generation),
      this.persistenceProfile,
    ).then((clock) => {
      this.fastOrderChannel?.syncClockOffset();
      return clock;
    });
  }

  /**
   * Idempotent startup with one shared in-flight promise per generation.
   * A call racing an in-flight start must NOT return that older promise:
   * it would complete with timers bound to a superseded generation, which
   * then no-ops forever (silent recon/PnL stall). Racing calls chain after
   * the older start settles (it self-cancels via its generation assert)
   * and then start fresh; the no-race path still begins synchronously.
   */
  ensureStarted(): Promise<void> {
    if (this.status === "ready") return Promise.resolve();
    if (this.startPromise && this.startPromiseGeneration === this.lifecycleGeneration) {
      return this.startPromise;
    }
    const generation = ++this.lifecycleGeneration;
    let tracked: Promise<void>;
    if (this.startPromise) {
      const prior = this.startPromise;
      tracked = prior
        .catch(() => undefined)
        .then(() => this.start(generation))
        .finally(() => {
          if (this.startPromise === tracked) this.startPromise = null;
        });
    } else {
      const startup = this.start(generation);
      tracked = startup.finally(() => {
        if (this.startPromise === tracked) this.startPromise = null;
      });
    }
    this.startPromise = tracked;
    this.startPromiseGeneration = generation;
    return tracked;
  }

  private async start(generation: number): Promise<void> {
    if (this.status === "ready") return;
    if (this.cfg.fastExecution) return this.startFast(generation);
    this.status = "starting";
    // A superseded in-flight start may have armed timers for a dead
    // generation; drop them before arming this generation's set.
    this.clearTimers();
    this.error = null;
    this.recon = this.createReconciler(generation);
    setHealthSignal({ managerRunning: true, brokerStatus: "starting", brokerError: null });
    let startupStream: UserDataStream | null = null;
    try {
      await this.syncClockForGeneration(generation);
      this.assertGeneration(generation);
      await this.metadata.ensureLoaded(true);
      this.assertGeneration(generation);
      this.applyExchangeRateLimits();

      // The manager is constructed only with an attached profile config, so
      // startup always runs the full authenticated path. Position mode is an
      // account invariant: keep monitoring if the check fails, but leave the
      // mode unverified so the execution gate remains closed.
      try {
        const mode = await this.rest.getPositionMode();
        this.assertGeneration(generation);
        const hedge = mode.dualSidePosition === true;
        setHealthSignal({
          positionMode: {
            mode: hedge ? "hedge" : "one-way",
            checkedAt: Date.now(),
            error: hedge ? "Hedge position mode is enabled; expected one-way mode" : null,
          },
        });
        if (hedge) {
          log.error("unexpected Binance position mode; live submissions disabled", { expected: "one-way", actual: "hedge" });
        }
      } catch (err) {
        this.assertGeneration(generation);
        setHealthSignal({ positionMode: { mode: "unknown", checkedAt: Date.now(), error: String(err) } });
        log.error("could not verify Binance position mode; live submissions disabled", { error: String(err) });
      }

      this.metadata.refreshLeverageBrackets().catch((err) => {
        if (this.isGenerationCurrent(generation)) log.warn("leverage brackets unavailable", { error: String(err) });
      });
      await this.snapshot(generation);
      this.assertGeneration(generation);
      startupStream = new UserDataStream({
        cfgEnv: this.cfg.env,
        rest: this.rest,
        lease: this.lease,
        takeSnapshot: () => this.snapshot(generation),
        processEvent: (ev) => this.processEvent(ev, generation),
        reconcile: () => this.reconcileRun("stream-buffer-overflow", generation),
        freeze: (reason, code) => {
          if (this.isGenerationCurrent(generation)) this.freeze(reason, code);
        },
        alert: (key, data) => alert(key, data),
        leaseWaitTimeoutMs: Math.max(5_000, this.cfg.leaseTtlMs + 5_000),
        onStatus: (s) => {
          if (!this.isGenerationCurrent(generation)) return;
          const stream = this.stream?.status();
          setHealthSignal({ stream: {
            connected: s.connected,
            leaseOwned: s.leaseOwned === true,
            phase: s.phase,
            startedAt: s.startedAt ?? stream?.startedAt ?? null,
            lastEventAt: s.lastEventAt ?? stream?.lastEventAt ?? null,
            lastApplicationEventAt: s.lastApplicationEventAt ?? stream?.lastApplicationEventAt ?? null,
            reconnects: s.reconnects,
            listenKeyRenewedAt: null,
            generation: s.generation ?? stream?.generation ?? 0,
            bufferOverflow: s.bufferOverflow ?? stream?.bufferOverflow ?? false,
            circuitState: s.circuitState ?? stream?.circuitState ?? "unknown",
          } });
          publishLive("stream-status", { connected: s.connected, phase: s.phase, reconnects: s.reconnects, generation: s.generation, bufferOverflow: s.bufferOverflow });
          if (s.connected) void this.fastProtection?.sweepOrphans();
          if (!s.connected) alert("stream_down", { reconnects: s.reconnects });
        },
      });
      this.stream = startupStream;
      await startupStream.start();
      this.assertGeneration(generation);
      await this.recon.run("startup");
      this.assertGeneration(generation);
      // History hydration runs after reconciliation (whose backfill just
      // persisted fresh rows) and before the first state publish, so a
      // restart immediately exposes persisted fills and orders to
      // /api/live/state and the SSE initial snapshot. Failures are
      // non-fatal: the next recon pass persists the same rows again.
      try {
        hydrateFillsFromLog(this.persistenceProfile);
        const symbols = historySymbols(this.persistenceProfile, liveState().positions.keys());
        await backfillHistoricalOrders(this.rest, symbols, this.persistenceProfile);
        this.assertGeneration(generation);
        hydrateHistoricalOrders(this.persistenceProfile);
      } catch (err) {
        log.warn("history hydration failed", { error: String(err) });
      }
      this.reconTimer = setInterval(() => {
        if (!this.isGenerationCurrent(generation)) return;
        void this.recon.run("interval").catch((err) => {
          if (this.isGenerationCurrent(generation)) log.error("reconciliation crash", { error: String(err) });
        });
      }, this.cfg.reconIntervalMs);
      // Income ledger backfill: startup + per-recon cadence keeps lifetime
      // realized PnL, commissions, and funding fees current without touching
      // the reconciliation safety path itself. Awaited so its account-update
      // publish settles before start() returns (bounded: ≤5 pages).
      await this.syncIncome("startup", generation);
      this.assertGeneration(generation);
      publishLive("account-update", { at: Date.now() });
      // Primary: public mark-price stream for every open position.
      this.markPriceStream.syncSymbols([...liveState().positions.keys()]);
      setHealthSignal({ markPrice: this.markPriceSignal() });
      // Fallback: periodic REST poll (slower cadence than before — the
      // stream is primary now; the poll only heals gaps).
      this.markPriceTimer = setTimeout(
        () => this.markPriceLoop(),
        this.cfg.markPriceIntervalMs ?? MARK_PRICE_REFRESH_MS_FALLBACK,
      );
      this.status = "ready";
      this.scheduleRetention(RETENTION_INITIAL_DELAY_MS);
      this.heartbeatMonitor?.stop();
      this.heartbeatMonitor = createHeartbeatMonitor({
        url: this.cfg.heartbeatUrl,
        isActive: () => this.status === "ready" && this.isGenerationCurrent(generation),
      });
      this.startClockRefresh(generation);
      updateTradingGauges();
      trackSystemStart(this.cfg.env);
      setHealthSignal({ brokerStatus: "ready", brokerError: null });
      audit("system", "live.manager.started", { env: this.cfg.env }, undefined, this.persistenceProfile);
      log.info("live manager ready", { env: this.cfg.env });
    } catch (err) {
      if (this.isGenerationCurrent(generation)) {
        await this.cleanupRuntimeAndWait();
      } else {
        await startupStream?.stopAndWait();
      }
      if (!this.isGenerationCurrent(generation)) {
        return;
      }
      this.status = "error";
      this.error = err instanceof BinanceApiError
        ? err.exchangeMsg
        : err instanceof TransportTimeoutError
          ? "Binance request timed out"
          : err instanceof StreamLeaseUnavailableError
            ? err.message
            : err instanceof CircuitBreakerOpenError
              ? `Circuit ${err.circuitName} is open; wait for it to reset and retry`
              : err instanceof Error && err.message
                ? err.message
                : "Binance connection failed";
      setHealthSignal({ managerRunning: false, brokerStatus: "error", brokerError: this.error });
      audit("system", "live.manager.error", { error: this.error }, undefined, this.persistenceProfile);
      alert("manager_error", { error: this.error });
      log.error("live manager failed to start", { error: this.error, raw: String(err) });
      throw err;
    }
  }

  /**
   * Fast connect path (flag-gated). The panel gets exchange truth as soon as
   * the snapshot lands; the user-data stream, reconciliation, history, income
   * and metadata refresh continue in the background. The execution gate still
   * requires the stream, reconciliation and snapshot, so submissions stay
   * blocked until those safety signals are healthy.
   */
  private async startFast(generation: number): Promise<void> {
    if (this.status === "ready") return;
    this.status = "starting";
    this.clearTimers();
    this.error = null;
    this.recon = this.createReconciler(generation);
    setHealthSignal({ managerRunning: true, brokerStatus: "starting", brokerError: null });
    markFastConnect("managerStart");
    let startupStream: UserDataStream | null = null;
    try {
      // Order channel opens now, in parallel, and must settle before the panel
      // leaves its syncing state. A channel failure is reported, not fatal.
      const channelStart = this.fastOrderChannel
        ? this.fastOrderChannel.start().catch(() => undefined)
        : Promise.resolve();

      startupStream = new UserDataStream({
        cfgEnv: this.cfg.env,
        rest: this.rest,
        lease: this.lease,
        takeSnapshot: () => this.snapshot(generation),
        processEvent: (ev) => this.processEvent(ev, generation),
        reconcile: () => this.reconcileRun("stream-buffer-overflow", generation),
        freeze: (reason, code) => {
          if (this.isGenerationCurrent(generation)) this.freeze(reason, code);
        },
        alert: (key, data) => alert(key, data),
        leaseWaitTimeoutMs: Math.max(5_000, this.cfg.leaseTtlMs + 5_000),
        onStatus: (s) => {
          if (!this.isGenerationCurrent(generation)) return;
          if (s.connected) markFastConnect("streamConnected");
          const stream = this.stream?.status();
          setHealthSignal({ stream: {
            connected: s.connected,
            leaseOwned: s.leaseOwned === true,
            phase: s.phase,
            startedAt: s.startedAt ?? stream?.startedAt ?? null,
            lastEventAt: s.lastEventAt ?? stream?.lastEventAt ?? null,
            lastApplicationEventAt: s.lastApplicationEventAt ?? stream?.lastApplicationEventAt ?? null,
            reconnects: s.reconnects,
            listenKeyRenewedAt: null,
            generation: s.generation ?? stream?.generation ?? 0,
            bufferOverflow: s.bufferOverflow ?? stream?.bufferOverflow ?? false,
            circuitState: s.circuitState ?? stream?.circuitState ?? "unknown",
          } });
          publishLive("stream-status", { connected: s.connected, phase: s.phase, reconnects: s.reconnects, generation: s.generation, bufferOverflow: s.bufferOverflow });
          if (s.connected) void this.fastProtection?.sweepOrphans();
          if (!s.connected) alert("stream_down", { reconnects: s.reconnects });
        },
      });
      this.stream = startupStream;

      const streamStart = startupStream.start().then(() => {
        if (this.isGenerationCurrent(generation)) markFastConnect("streamListenKey");
      });
      const clockReady = this.startupClockForGeneration(generation).then(() => {
        if (this.isGenerationCurrent(generation)) markFastConnect("clockReady");
      });
      const metadataReady = readWithRetry("exchangeInfo", () => this.metadata.ensureLoaded(false)).then(() => {
        if (!this.isGenerationCurrent(generation)) return;
        this.applyExchangeRateLimits();
        markFastConnect("metadataReady");
      });
      const positionModeReady = readWithRetry("position mode", () => this.rest.getPositionMode()).then((mode) => {
        if (!this.isGenerationCurrent(generation)) return;
        const hedge = mode.dualSidePosition === true;
        setHealthSignal({
          positionMode: {
            mode: hedge ? "hedge" : "one-way",
            checkedAt: Date.now(),
            error: hedge ? "Hedge position mode is enabled; expected one-way mode" : null,
          },
        });
        if (hedge) {
          log.error("unexpected Binance position mode; live submissions disabled", { expected: "one-way", actual: "hedge" });
        }
        markFastConnect("positionModeReady");
      }).catch((err) => {
        if (!this.isGenerationCurrent(generation)) return;
        setHealthSignal({ positionMode: { mode: "unknown", checkedAt: Date.now(), error: String(err) } });
        log.error("could not verify Binance position mode; live submissions disabled", { error: String(err) });
      });
      const snapshotReady = this.snapshotFast(generation).then(() => {
        if (this.isGenerationCurrent(generation)) markFastConnect("dataLoaded");
      });

      await Promise.all([streamStart, clockReady, metadataReady, positionModeReady, snapshotReady, channelStart]);
      this.assertGeneration(generation);

      // Background work: metadata refresh, leverage brackets, recon, history, income.
      this.metadata.refreshLeverageBrackets().catch((err) => {
        if (this.isGenerationCurrent(generation)) log.warn("leverage brackets unavailable", { error: String(err) });
      });
      void this.metadata.ensureLoaded(true).catch((err) => {
        if (this.isGenerationCurrent(generation)) log.warn("exchange metadata refresh failed", { error: String(err) });
      });
      void (async () => {
        try {
          await this.recon.run("startup");
          if (this.isGenerationCurrent(generation)) markFastConnect("reconReady");
        } catch (err) {
          if (this.isGenerationCurrent(generation)) log.error("startup reconciliation failed", { error: String(err) });
        }
      })();
      this.reconTimer = setInterval(() => {
        if (!this.isGenerationCurrent(generation)) return;
        void this.recon.run("interval").catch((err) => {
          if (this.isGenerationCurrent(generation)) log.error("reconciliation crash", { error: String(err) });
        });
      }, this.cfg.reconIntervalMs);
      void (async () => {
        try {
          hydrateFillsFromLog(this.persistenceProfile);
          const symbols = historySymbols(this.persistenceProfile, liveState().positions.keys());
          await backfillHistoricalOrders(this.rest, symbols, this.persistenceProfile);
          if (!this.isGenerationCurrent(generation)) return;
          hydrateHistoricalOrders(this.persistenceProfile);
          markFastConnect("historyReady");
        } catch (err) {
          log.warn("history hydration failed", { error: String(err) });
        }
      })();
      void this.syncIncome("startup", generation).then(() => {
        if (this.isGenerationCurrent(generation)) markFastConnect("incomeReady");
      });
      publishLive("account-update", { at: Date.now() });
      this.markPriceStream.syncSymbols([...liveState().positions.keys()]);
      setHealthSignal({ markPrice: this.markPriceSignal() });
      this.markPriceTimer = setTimeout(
        () => this.markPriceLoop(),
        this.cfg.markPriceIntervalMs ?? MARK_PRICE_REFRESH_MS_FALLBACK,
      );
      this.status = "ready";
      markFastConnect("ready");
      this.startFastTradePublisher(generation);
      void this.fastProtection?.sweepOrphans();
      if (this.fastOrphanTimer) clearInterval(this.fastOrphanTimer);
      this.fastOrphanTick = 0;
      this.fastOrphanTimer = setInterval(() => {
        if (!this.isGenerationCurrent(generation)) return;
        // Safety net: retry stop resizes that failed on a slow/error response.
        // resizePosition is local-only when the cached legs already match.
        for (const symbol of liveState().positions.keys()) {
          void this.fastProtection?.resizePosition(symbol).catch(() => undefined);
        }
        // Local vs exchange check every tick; regular-order check and orphan
        // sweep every 3rd tick (9 s) to keep the REST budget free.
        void this.checkFastStateConsistency(generation, this.fastOrphanTick === 0).catch(() => undefined);
        this.fastOrphanTick = (this.fastOrphanTick + 1) % 3;
        if (this.fastOrphanTick === 0) {
          void this.fastProtection?.sweepOrphans().catch(() => undefined);
        }
      }, 3000);
      this.scheduleRetention(RETENTION_INITIAL_DELAY_MS);
      this.heartbeatMonitor?.stop();
      this.heartbeatMonitor = createHeartbeatMonitor({
        url: this.cfg.heartbeatUrl,
        isActive: () => this.status === "ready" && this.isGenerationCurrent(generation),
      });
      this.startClockRefresh(generation);
      updateTradingGauges();
      trackSystemStart(this.cfg.env);
      setHealthSignal({ brokerStatus: "ready", brokerError: null });
      audit("system", "live.manager.started", { env: this.cfg.env, fastExecution: true }, undefined, this.persistenceProfile);
      log.info("live manager ready (fast path)", { env: this.cfg.env });
    } catch (err) {
      if (this.isGenerationCurrent(generation)) {
        await this.cleanupRuntimeAndWait();
      } else {
        await startupStream?.stopAndWait();
      }
      if (!this.isGenerationCurrent(generation)) return;
      this.status = "error";
      this.error = err instanceof BinanceApiError
        ? err.exchangeMsg
        : err instanceof TransportTimeoutError
          ? "Binance request timed out"
          : err instanceof StreamLeaseUnavailableError
            ? err.message
            : err instanceof CircuitBreakerOpenError
              ? `Circuit ${err.circuitName} is open; wait for it to reset and retry`
              : err instanceof Error && err.message
                ? err.message
                : "Binance connection failed";
      setHealthSignal({ managerRunning: false, brokerStatus: "error", brokerError: this.error });
      audit("system", "live.manager.error", { error: this.error }, undefined, this.persistenceProfile);
      alert("manager_error", { error: this.error });
      log.error("live manager failed to start (fast path)", { error: this.error, raw: String(err) });
      throw err;
    }
  }

  /** Same state application as snapshot(), with retried reads and serialized calls. */
  private snapshotFast(generation: number): Promise<void> {
    const run = this.fastSnapshotTail.catch(() => undefined).then(() => this.runSnapshotFast(generation));
    this.fastSnapshotTail = run.catch(() => undefined);
    return run;
  }

  private async runSnapshotFast(generation: number): Promise<void> {
    const readSeq = beginAuthoritativeRead();
    const [account, positions, openOrders] = await Promise.all([
      readWithRetry("account", () => this.rest.getAccount()),
      readWithRetry("positions", () => this.rest.getPositionRisk()),
      readWithRetry("open orders", () => this.rest.getOpenOrders()),
    ]);
    const symbols = new Set(openOrders.map((order) => order.symbol));
    for (const position of positions) {
      if (Number(position.positionAmt) !== 0) symbols.add(position.symbol);
    }
    for (const intent of findActiveIntents(this.persistenceProfile)) {
      if (intent.kind === "algo") symbols.add(intent.symbol);
    }
    for (const intent of listProtectionIntents(this.persistenceProfile)) symbols.add(intent.symbol);
    const perSymbol = await Promise.all([...symbols].map((symbol) =>
      readWithRetry("open algo orders", () => this.rest.getOpenAlgoOrders(symbol)).then((orders) => {
        markAlgoStateFresh(symbol);
        return orders;
      }),
    ));
    if (!this.isGenerationCurrent(generation)) return;
    applyAccountSnapshot(account);
    applyPositionSnapshot(positions, Date.now(), readSeq);
    this.syncMarkPriceSubscriptions();
    applyOpenOrdersSnapshot(openOrders, perSymbol.flat(), Date.now(), readSeq);
    updateTradingGauges();
    setHealthSignal({ snapshot: { fetchedAt: Date.now() } });
    publishLive("snapshot", { at: Date.now() });
  }

  /**
   * Periodic clock resync.
   *
   * Runs at half the staleness threshold so the signal can never go stale
   * between runs. Failures are swallowed (the stale signal itself is the
   * operator-visible symptom; -1021 skew errors still trigger on-demand
   * resyncs in the REST layer).
   */
  private startClockRefresh(generation: number): void {
    if (this.clockTimer) clearInterval(this.clockTimer);
    const refreshMs = this.cfg.fastExecution ? FAST_CLOCK_REFRESH_MS : CLOCK_REFRESH_MS;
    this.clockTimer = setInterval(() => {
      if (!this.isGenerationCurrent(generation)) return;
      void (async () => {
        try {
          await this.syncClockForGeneration(generation);
        } catch (err) {
          if (this.isGenerationCurrent(generation)) {
            log.warn("periodic clock resync failed", { error: String(err) });
          }
        }
      })();
    }, refreshMs);
  }

  stop(): void {
    void this.stopAndWait().catch(() => undefined);
  }

  /** Awaitable shutdown used by the profile coordinator. */
  async stopAndWait(): Promise<void> {
    const wasActive = this.status !== "idle" || this.startPromise !== null || this.stream !== null || this.reconTimer !== null || this.clockTimer !== null;
    if (!wasActive) return;

    this.lifecycleGeneration += 1;
    this.startPromise = null;
    this.clearTimers();
    const stream = this.stream;
    this.stream = null;
    trackSystemStop();
    this.status = "idle";
    this.error = null;
    const previousStream = healthSignals().stream;
    setHealthSignal({
      managerRunning: false,
      brokerStatus: "idle",
      brokerError: null,
      stream: previousStream
        ? { ...previousStream, connected: false, leaseOwned: false, phase: "closed" }
        : null,
    });
    if (stream) await stream.stopAndWait();
  }

  /**
   * Refreshes mark price / unrealized PnL for every open position via a
   * public premium-index REST call and republishes state. Best-effort:
   * failures are logged and left to the next tick or a reconciliation.
   */
  private async refreshPositionMarkPrices(generation: number): Promise<void> {
    const positions = positionsNeedingMarkRefresh(liveState().positions.values());
    if (positions.length === 0) return;
    let changed = false;
    for (const pos of positions) {
      try {
        const t = await this.rest.getMarkPrice(pos.symbol);
        if (!this.isGenerationCurrent(generation)) return;
        applyMarkPrice(pos.symbol, t.markPrice, t.time ?? Date.now());
        changed = true;
      } catch (err) {
        if (err instanceof CircuitBreakerOpenError) throw err;
        if (err instanceof BinanceApiError) throw err;
        // Transport-level hiccup: skip this symbol, retry next tick.
        log.debug("mark-price fetch failed", { symbol: pos.symbol, error: String(err) });
      }
    }
    if (changed) {
      updateTradingGauges();
      publishLive("account-update", { at: Date.now() });
    }
    // Keep the stream subscription aligned with the current position set.
    this.markPriceStream.syncSymbols([...liveState().positions.keys()]);
    setHealthSignal({ markPrice: this.markPriceSignal() });
    publishLive("mark-price", this.markPriceSignal());
  }

  /**
   * Adopts exchangeInfo's per-minute weights/order caps when published and
   * falls back to the local constants with a health warning when they are not.
   */
  private applyExchangeRateLimits(): void {
    this.limiter.applyExchangeLimits(this.metadata.exchangeRateLimits() ?? undefined);
    const limits = this.limiter.limits();
    setHealthSignal({
      rateLimits: {
        source: limits.source,
        weightLimit1m: limits.weightLimit1m,
        orderCountLimit1m: limits.orderCountLimit1m,
        warning:
          limits.source === "exchange"
            ? null
            : `exchangeInfo published no rate limits; using local fallback limits (${limits.weightLimit1m} weight/min, ${limits.orderCountLimit1m} orders/min)`,
      },
    });
    if (limits.source === "fallback") {
      log.warn("exchange rate limits unavailable; using local fallback limits", limits);
    }
  }

  /**
   * Mark-price poller loop. Self-scheduling (setTimeout chain) instead of a
   * captured-generation setInterval: each tick re-reads the live generation,
   * so the loop survives internal generation churn while stopping cleanly
   * when the manager goes idle and on every shutdown.
   */
  /**
   * Schedules the daily retention pass. It runs synchronously in bounded
   * batches (never inside withRiskMutationSync), and a crash is logged and
   * retried on the next day rather than failing the manager.
   */
  private scheduleRetention(delay: number): void {
    if (this.retentionTimer) clearTimeout(this.retentionTimer);
    this.retentionTimer = setTimeout(() => {
      this.retentionTimer = null;
      if (this.status === "idle") return;
      try {
        runRetentionPass();
      } catch (err) {
        log.warn("retention pass failed", { error: String(err) });
      }
      if (this.isGenerationCurrent(this.lifecycleGeneration)) this.scheduleRetention(RETENTION_INTERVAL_MS);
    }, delay);
  }

  private markPriceLoop(): void {
    if (this.status === "idle") return;
    const generation = this.lifecycleGeneration;
    void this.refreshPositionMarkPrices(generation)
      .catch((err) => {
        if (this.isGenerationCurrent(generation)) log.debug("mark-price refresh failed", { error: String(err) });
      })
      .finally(() => {
        if (this.status === "idle" || !this.isGenerationCurrent(generation)) return;
        this.publishMarkPriceIfChanged();
        this.markPriceTimer = setTimeout(
          () => this.markPriceLoop(),
          this.cfg.markPriceIntervalMs ?? MARK_PRICE_REFRESH_MS_FALLBACK,
        );
      });
  }

  /** Exchange truth into memory; the authoritative snapshot path. */
  async snapshot(generation = this.lifecycleGeneration): Promise<void> {
    if (this.cfg.fastExecution) return this.snapshotFast(generation);
    const readSeq = beginAuthoritativeRead();
    const [account, positions, openOrders] = await Promise.all([
      this.rest.getAccount(),
      this.rest.getPositionRisk(),
      this.rest.getOpenOrders(),
    ]);
    const symbols = new Set(openOrders.map((order) => order.symbol));
    for (const position of positions) {
      if (Number(position.positionAmt) !== 0) symbols.add(position.symbol);
    }
    for (const intent of findActiveIntents(this.persistenceProfile)) {
      if (intent.kind === "algo") symbols.add(intent.symbol);
    }
    for (const intent of listProtectionIntents(this.persistenceProfile)) symbols.add(intent.symbol);
    const algoOrders: BinanceAlgoOrder[] = [];
    for (const symbol of symbols) {
      algoOrders.push(...(await this.rest.getOpenAlgoOrders(symbol)));
      markAlgoStateFresh(symbol);
    }
    if (!this.isGenerationCurrent(generation)) return;
    applyAccountSnapshot(account);
    applyPositionSnapshot(positions, Date.now(), readSeq);
    this.syncMarkPriceSubscriptions();
    applyOpenOrdersSnapshot(openOrders, algoOrders, Date.now(), readSeq);
    updateTradingGauges();
    setHealthSignal({ snapshot: { fetchedAt: Date.now() } });
    publishLive("snapshot", { at: Date.now() });
  }

  private scheduleAlgoOrderRefresh(symbol: string): void {
    if (!symbol) return;
    const existing = this.algoOrderRefreshTimers.get(symbol);
    if (existing) clearTimeout(existing);
    const generation = this.lifecycleGeneration;
    const timer = setTimeout(() => {
      this.algoOrderRefreshTimers.delete(symbol);
      void this.refreshAlgoOrdersForSymbol(symbol, generation).catch((err: unknown) => {
        if (this.isGenerationCurrent(generation)) {
          log.warn("post-ALGO_UPDATE order refresh failed", { symbol, error: String(err) });
        }
      });
    }, ACCOUNT_UPDATE_SNAPSHOT_DEBOUNCE_MS);
    this.algoOrderRefreshTimers.set(symbol, timer);
  }

  /**
   * Orphaned closePosition legs: a flat symbol keeps its untriggered exit
   * order because Binance only removes the leg that fired. Only the ids the
   * live view already knew are cancelled, so a fresh position's new orders
   * (new client ids) are never touched.
   */
  private cleanupOrphanedConditionalOrders(
    symbols: string[],
    generation: number,
    source = "account-update",
  ): Promise<void> {
    const tasks: Promise<void>[] = [];
    for (const symbol of new Set(symbols)) {
      const candidateIds = openClosePositionAlgoIds(symbol);
      if (candidateIds.length === 0) continue;
      tasks.push(cancelOrphanedClosePositionAlgos(symbol, candidateIds, {
        getOpenAlgoOrders: (candidate) => this.rest.getOpenAlgoOrders(candidate),
        cancelAlgoOrder: (clientAlgoId) => this.rest.cancelAlgoOrder({ clientAlgoId }),
        isSymbolFlat: () => !liveState().positions.has(symbol),
        isCurrent: () => this.isGenerationCurrent(generation),
      }, this.persistenceProfile, source).then(() => undefined).catch((err: unknown) => {
        if (this.isGenerationCurrent(generation)) {
          log.warn("orphaned conditional order cleanup failed", { symbol, error: String(err) });
        }
      }));
    }
    return Promise.all(tasks).then(() => undefined);
  }

  /**
   * Conditional orders are only visible per symbol, so a failed read leaves
   * that symbol's protection state unknown: mark it stale (no PROTECTED claim,
   * no intent deletion) and retry once before giving up.
   */
  private async refreshAlgoOrdersForSymbol(symbol: string, generation: number, attempt = 0): Promise<void> {
    try {
      await this.refreshAlgoOrdersOnce(symbol, generation);
    } catch (err) {
      if (!this.isGenerationCurrent(generation)) return;
      markAlgoStateStale(symbol);
      if (attempt > 0) throw err;
      log.warn("post-ALGO_UPDATE order refresh failed; retrying once", { symbol, error: String(err) });
      await new Promise((resolve) => setTimeout(resolve, this.algoOrderRefreshRetryMs));
      if (!this.isGenerationCurrent(generation)) return;
      return this.refreshAlgoOrdersForSymbol(symbol, generation, attempt + 1);
    }
  }

  private async refreshAlgoOrdersOnce(symbol: string, generation: number): Promise<void> {
    const readSeq = beginAuthoritativeRead();
    const [openOrders, algoOrders] = await Promise.all([
      this.rest.getOpenOrders(symbol),
      this.rest.getOpenAlgoOrders(symbol),
    ]);
    if (!this.isGenerationCurrent(generation)) return;
    applySymbolOpenOrdersSnapshot(symbol, openOrders, algoOrders, Date.now(), readSeq);
    markAlgoStateFresh(symbol);
    updateTradingGauges();
    publishLive("snapshot", { at: Date.now(), symbol });
    await this.checkProtectionAfterAlgoRefresh(symbol, generation);
  }

  /**
   * A conditional-order refresh makes the exchange truth for this symbol
   * current, so re-check its protection now: a TP/SL cancelled without a
   * removal reason would otherwise read as protected until the next
   * reconciliation pass.
   */
  private async checkProtectionAfterAlgoRefresh(symbol: string, generation: number): Promise<void> {
    if (!this.isGenerationCurrent(generation)) return;
    if (isProtectionIntentLocked(symbol, this.persistenceProfile)) return;
    if (isAlgoStateStale(symbol)) return;
    await checkPositionProtection(symbol, {
      persistenceProfile: this.persistenceProfile,
      isCurrent: () => this.isGenerationCurrent(generation),
      restoreProtection: (intent) => withRiskMutation(() => this.orders.restoreProtection(intent)),
    });
  }

  private scheduleAccountUpdateSnapshot(): void {
    this.accountUpdateSnapshotRevision += 1;
    if (this.accountUpdateSnapshotPromise) {
      this.accountUpdateSnapshotPending = true;
      return;
    }
    if (this.accountUpdateSnapshotRetryTimer) return;
    if (this.accountUpdateSnapshotTimer) clearTimeout(this.accountUpdateSnapshotTimer);
    const generation = this.lifecycleGeneration;
    this.accountUpdateSnapshotTimer = setTimeout(() => {
      this.accountUpdateSnapshotTimer = null;
      void this.refreshAfterAccountUpdate(generation).catch((err: unknown) => {
        if (!this.isGenerationCurrent(generation)) return;
        log.warn("post-ACCOUNT_UPDATE risk snapshot refresh failed; scheduling one retry", {
          error: String(err),
        });
        this.accountUpdateSnapshotRetryTimer = setTimeout(() => {
          this.accountUpdateSnapshotRetryTimer = null;
          void this.refreshAfterAccountUpdate(generation).catch((retryErr: unknown) => {
            if (this.isGenerationCurrent(generation)) {
              log.warn("post-ACCOUNT_UPDATE risk snapshot retry failed; risk data remains stale", {
                error: String(retryErr),
              });
            }
          });
        }, ACCOUNT_UPDATE_SNAPSHOT_RETRY_MS);
      });
    }, ACCOUNT_UPDATE_SNAPSHOT_DEBOUNCE_MS);
  }

  private async refreshAfterAccountUpdate(generation: number): Promise<void> {
    if (this.accountUpdateSnapshotPromise) {
      this.accountUpdateSnapshotPending = true;
      return this.accountUpdateSnapshotPromise;
    }

    const refresh = async (): Promise<void> => {
      do {
        this.accountUpdateSnapshotPending = false;
        const revision = this.accountUpdateSnapshotRevision;
        const readEpoch = getMutationEpoch();
        const readSeq = beginAuthoritativeRead();
        const [account, positions] = await Promise.all([
          this.rest.getAccount(),
          this.rest.getPositionRisk(),
        ]);
        if (!this.isGenerationCurrent(generation)) return;
        if (getMutationEpoch() !== readEpoch) {
          this.accountUpdateSnapshotPending = true;
          continue;
        }
        if (revision !== this.accountUpdateSnapshotRevision) {
          this.accountUpdateSnapshotPending = true;
          continue;
        }
        applyAccountSnapshot(account);
        applyPositionSnapshot(positions, Date.now(), readSeq);
        this.syncMarkPriceSubscriptions();
        updateTradingGauges();
        publishLive("snapshot", { at: Date.now() });
        publishLive("account-update", { at: Date.now() });
      } while (this.accountUpdateSnapshotPending && this.isGenerationCurrent(generation));
    };

    const promise = refresh();
    this.accountUpdateSnapshotPromise = promise;
    try {
      await promise;
    } finally {
      if (this.accountUpdateSnapshotPromise === promise) {
        this.accountUpdateSnapshotPromise = null;
      }
    }
  }

  private processEvent(ev: UserStreamEvent, generation = this.lifecycleGeneration): void | Promise<void> {
    if (!this.isGenerationCurrent(generation)) return;
    // Symbols whose position just closed in this event. Their untriggered
    // closePosition legs are cancelled right after the state lock is released,
    // as part of this event instead of waiting for a later reconciliation.
    const orphanSymbols: string[] = [];
    const resizedSymbols: string[] = [];
    const finish = () => {
      const old = this.cleanupOrphanedConditionalOrders(orphanSymbols, generation, "closing-fill");
      if (this.fastProtection) {
        if (orphanSymbols.length > 0) void this.fastProtection.sweepOrphans();
        for (const s of new Set(resizedSymbols)) {
          if (!orphanSymbols.includes(s)) void this.fastProtection.resizePosition(s).catch(() => undefined);
        }
      }
      if (this.cfg.fastExecution) {
        try {
          publishFastState(this);
        } catch {
          // State push is best effort; the next event or poll heals it.
        }
      }
      return old;
    };
    const result = withRiskMutationSync(() => {
      if (!this.isGenerationCurrent(generation)) return;
      this.processEventUnlocked(ev, orphanSymbols, resizedSymbols);
    });
    return result instanceof Promise ? result.then(finish) : finish();
  }

  private processEventUnlocked(ev: UserStreamEvent, orphanSymbols: string[] = [], resizedSymbols: string[] = []): void {
    assertPersistenceProfile(this.persistenceProfile);
    const db = getDb();
    const dedupeKey = streamEventDedupeKey(ev);
    const eventRow = db
      .prepare(
        `INSERT OR IGNORE INTO order_events (profile_id, ts, event_time, source, event_type, exchange_order_id, client_order_id, symbol, payload, processed, dedupe_key)
         VALUES (?, ?, ?, 'stream', ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(
        this.persistenceProfile.id,
        Date.now(),
        typeof ev.E === "number" ? ev.E : null,
        ev.e,
        ev.e === "ORDER_TRADE_UPDATE"
          ? (ev as OrderTradeUpdateEvent).o.i
          : ev.e === "ALGO_UPDATE" &&
              (ev as AlgoUpdateEvent).o.ai != null &&
              (ev as AlgoUpdateEvent).o.ai !== "" &&
              Number.isFinite(Number((ev as AlgoUpdateEvent).o.ai))
            ? Number((ev as AlgoUpdateEvent).o.ai)
            : null,
        ev.e === "ORDER_TRADE_UPDATE"
          ? (ev as OrderTradeUpdateEvent).o.c
          : ev.e === "ALGO_UPDATE"
            ? (ev as AlgoUpdateEvent).o.caid ?? null
            : null,
        ev.e === "ORDER_TRADE_UPDATE"
          ? (ev as OrderTradeUpdateEvent).o.s
          : ev.e === "ALGO_UPDATE"
            ? (ev as AlgoUpdateEvent).o.s ?? null
            : null,
        redactJson(ev),
        dedupeKey,
      );
    let eventId: number | bigint;
    if (eventRow.changes === 0) {
      const existing = db
        .prepare(`SELECT id, processed FROM order_events WHERE profile_id = ? AND dedupe_key = ?`)
        .get(this.persistenceProfile.id, dedupeKey) as { id: number; processed: number } | undefined;
      if (!existing) throw new Error("order_events dedupe conflict without a stored row");
      if (existing.processed === 1) {
        // Re-sent stream event: already applied and emitted. Drop it silently
        // so state is not updated twice and no duplicate updates are published.
        log.debug("duplicate stream event ignored", { eventType: ev.e, eventId: existing.id });
        return;
      }
      // A prior attempt failed before committing: retry processing this row.
      eventId = existing.id;
    } else {
      eventId = eventRow.lastInsertRowid;
    }

    try {
      if (ev.e === "ORDER_TRADE_UPDATE") {
        const orderEv = ev as OrderTradeUpdateEvent;
        const o = orderEv.o;
        const skipTradeIds = new Set<string>();
        if (o.l && Number(o.l) > 0) {
          const tradeId = fillExecutionKey({ symbol: o.s, tradeId: o.t, exchangeOrderId: o.i, ts: o.T, qty: o.l, price: o.L });
          if (fillExists(tradeId, this.persistenceProfile)) skipTradeIds.add(tradeId);
        }
        const fills = applyOrderEvent(orderEv, skipTradeIds);
        const persistedFills: typeof fills = [];
        db.transaction(() => {
          for (const fill of fills) {
            if (persistFill(fill, this.persistenceProfile)) persistedFills.push(fill);
          }
          this.syncIntentFromEvent(orderEv);
          db.prepare(`UPDATE order_events SET processed = 1 WHERE id = ? AND profile_id = ?`).run(eventId, this.persistenceProfile.id);
        })();
        const closedWithPnl =
          o.X === "FILLED" &&
          persistedFills.some((f) => f.realizedPnl !== "" && Number(f.realizedPnl) !== 0);
        // The realized PnL of the closing fill(s): ORDER_TRADE_UPDATE `rp`,
        // positive or negative. Used only to verify the ledger caught up.
        const closedPnlValue = persistedFills
          .map((f) => Number(f.realizedPnl))
          .find((n) => Number.isFinite(n) && n !== 0);
        for (const fill of persistedFills) {
          rememberFill(fill);
          trackFillReceived(fill.clientOrderId, fill.symbol, fill.side, fill.qty, fill.price);
          alert("fill", { symbol: fill.symbol, side: fill.side, qty: fill.qty, price: fill.price, realizedPnl: fill.realizedPnl });
        }
        // Realized PnL freshness: a persisted closing fill moves account
        // metrics only when the income ledger catches up. Nudge the sync
        // without blocking the fill transaction or the event loop; the
        // periodic sync remains the fallback and the sync itself is
        // idempotent (dedup by tranId), so a nudge racing a recon pass is
        // harmless.
        if (closedWithPnl) {
          // Carry the fill's realized PnL (ORDER_TRADE_UPDATE `rp`) into the
          // sync: positive or negative, it is the exchange's own closing-trade
          // figure and it must reach the bottom-panel Realized total without
          // waiting for the next periodic sync pass. The ledger stays the
          // source of truth; `rp` only guarantees a timely first sync.
          void this.syncIncome("closing-fill", this.lifecycleGeneration, closedPnlValue).catch(() => undefined);
        }
        if (o.X === "FILLED") {
          trackOrderFilled(o.c, o.s, o.z, o.L);
          // A filled closePosition leg ends the position: the sibling leg is
          // now an orphan and must be cancelled immediately.
          if (o.cp === true || liveState().orders.get(o.c)?.closePosition === true) {
            orphanSymbols.push(o.s);
          }
        }
        updateTradingGauges();
        publishLive("order-update", {
          clientOrderId: orderEv.o.c,
          status: orderEv.o.X,
          symbol: orderEv.o.s,
          fills: persistedFills,
        });
        if (persistedFills.length > 0) {
          publishLive("fills", persistedFills);
          resizedSymbols.push(o.s);
        }
      } else if (ev.e === "ALGO_UPDATE") {
        const triggeredCloseSymbol = this.processAlgoUpdate(ev as AlgoUpdateEvent);
        if (triggeredCloseSymbol) orphanSymbols.push(triggeredCloseSymbol);
        db.prepare(`UPDATE order_events SET processed = 1 WHERE id = ? AND profile_id = ?`).run(eventId, this.persistenceProfile.id);
      } else {
        if (ev.e === "ACCOUNT_UPDATE") {
          const accountEv = ev as AccountUpdateEvent;
          const positionAmountChanged = applyAccountEvent(accountEv);
          if (positionAmountChanged) resizedSymbols.push(...accountEv.a.P.map((p) => p.s));
          updateTradingGauges();
          publishLive("account-update", { at: Date.now() });
          // Fast path: no extra REST snapshot fetch on account updates; the
          // next reconciliation refreshes margin and the order responses
          // already carry the new state.
          if (positionAmountChanged && !this.cfg.fastExecution) this.scheduleAccountUpdateSnapshot();
          // Going flat abandons the untriggered closePosition leg: clean it up
          // after the state lock is released (never inside the event lock).
          const flatSymbols = accountEv.a.P.filter((p) => Number(p.pa) === 0).map((p) => p.s);
          orphanSymbols.push(...flatSymbols);
          // ACCOUNT_UPDATE `up` values are fill-time snapshots, not current
          // quotes. Immediately refresh the mark for every touched symbol so
          // the position's PnL becomes mark-derived again (applyMarkPrice).
          // Best-effort and async: a failed refresh leaves the safe
          // fill-fallback snapshot in place and the next mark event, premium
          // poll, or reconciliation advances it.
          const touched = accountEv.a.P.map((p) => p.s);
          void refreshPositionMarkAfterAccountUpdate(touched, async (symbol) => {
            const t = await this.rest.getMarkPrice(symbol);
            return t.markPrice;
          }).then((refreshed) => {
            if (refreshed > 0) {
              updateTradingGauges();
              publishLive("account-update", { at: Date.now() });
            }
          }).catch((err: unknown) => {
            // Fire-and-forget safety: the refresh helper already swallows
            // per-symbol fetch errors; this guards the publish step so a
            // failure here can never crash the live event loop.
            log.warn("post-ACCOUNT_UPDATE mark refresh publish failed", { error: String(err) });
          });
        } else if (ev.e === "ACCOUNT_CONFIG_UPDATE") {
          // Fires after POST /fapi/v1/leverage: record the exchange-side
          // per-symbol leverage so fill events can seed correct position rows
          // until the next authoritative position-risk snapshot.
          const ac = (ev as { ac?: { s?: string; l?: number } }).ac;
          if (ac?.s && typeof ac.l === "number") {
            applySymbolLeverage(ac.s, String(ac.l));
            publishLive("account-update", { at: Date.now() });
          }
        }
        db.prepare(`UPDATE order_events SET processed = 1 WHERE id = ? AND profile_id = ?`).run(eventId, this.persistenceProfile.id);
      }

      setHealthSignal({
        stream: {
          connected: true,
          leaseOwned: this.stream?.status().leaseOwned === true,
          phase: "live",
          startedAt: null,
          lastEventAt: Date.now(),
          lastApplicationEventAt: this.stream?.status().lastApplicationEventAt ?? null,
          reconnects: this.stream?.status().reconnects ?? 0,
          listenKeyRenewedAt: null,
          generation: this.stream?.status().generation ?? 0,
          bufferOverflow: this.stream?.status().bufferOverflow ?? false,
          circuitState: this.stream?.status().circuitState ?? "unknown",
        },
      });
    } catch (err) {
      this.freeze("user-data event processing failed; event remains unprocessed", "EVENT_PROCESSING_FAILED");
      log.error("user-data event processing failed", { error: String(err), eventId });
      throw err;
    }
  }

  private syncIntentFromEvent(ev: OrderTradeUpdateEvent): void {
    const status = ev.o.X;
    const mapped =
      status === "FILLED"
        ? "FILLED"
        : status === "CANCELED"
          ? "CANCELED"
          : status === "EXPIRED"
            ? "EXPIRED"
            : status === "REJECTED"
              ? "REJECTED"
              : status === "PARTIALLY_FILLED"
                ? "PARTIALLY_FILLED"
                : "SUBMITTED";
    const intent = findByClientOrderId(ev.o.c, this.persistenceProfile);
    if (!intent) return;
    updateIntent(ev.o.c, {
      status: mapped,
      exchangeOrderId: ev.o.i,
      lastState: JSON.stringify({ status, executedQty: ev.o.z, avgPrice: ev.o.L, source: "stream" }),
    }, Date.now(), this.persistenceProfile);
    if (mapped === "FILLED" || mapped === "CANCELED" || mapped === "EXPIRED" || mapped === "REJECTED") {
      this.unfreezeIfClear();
    }
  }

  /** Returns the symbol when a closePosition leg fired and a sibling leg is
   * still open, so the caller cancels the sibling right away (OCO). */
  private processAlgoUpdate(ev: AlgoUpdateEvent): string | null {
      const payload = ev.o;
      const clientAlgoId = payload.caid;
      const symbol = payload.s;
      const status = payload.X ?? "UNKNOWN";
      const prior = clientAlgoId ? liveState().orders.get(clientAlgoId) : undefined;
      const closesPosition = payload.cp === true || prior?.closePosition === true;
      const order = applyAlgoOrderEvent(ev);
      if (clientAlgoId) {
        // FINISHED/TRIGGERED only say the conditional order fired; the actual
        // order's own status is read by reconciliation. Never infer FILLED.
        const intentStatus =
          status === "CANCELED"
            ? "CANCELED"
            : status === "REJECTED" || status === "REJECT"
              ? "REJECTED"
              : status === "EXPIRED"
                ? "EXPIRED"
                : "SUBMITTED";
        const actualOrderId =
          payload.ai != null && payload.ai !== "" && Number.isFinite(Number(payload.ai))
            ? Number(payload.ai)
            : undefined;
        if (findByClientOrderId(clientAlgoId, this.persistenceProfile)) {
          updateIntent(clientAlgoId, {
            status: intentStatus,
            ...(actualOrderId != null ? { exchangeOrderId: actualOrderId } : {}),
            lastState: JSON.stringify({
              status,
              algoId: payload.aid ?? null,
              actualOrderId: payload.ai ?? null,
              reason: payload.rm ?? null,
              source: "ALGO_UPDATE",
            }),
          }, Date.now(), this.persistenceProfile);
        }
      }

      if (
        symbol &&
        payload.rm &&
        (status === "CANCELED" || status === "REJECTED" || status === "REJECT" ||
        status === "EXPIRED") &&
        Number(liveState().positions.get(symbol)?.qty ?? "0") !== 0 &&
        getProtectionIntent(symbol, this.persistenceProfile)
      ) {
        const reason = `Binance removed protective algo order: ${payload.rm}`;
        setProtectionStatus(symbol, "UNPROTECTED", reason, this.persistenceProfile);
        audit("operator", "position.protection.algo_rejected", {
          symbol,
          clientAlgoId: clientAlgoId ?? null,
          status,
          reason: payload.rm,
          severity: "high",
        }, undefined, this.persistenceProfile);
        alert(`position_protection_algo_rejected:${symbol}`, {
          symbol,
          clientAlgoId: clientAlgoId ?? null,
          status,
          reason: payload.rm,
          severity: "high",
        });
        publishLive("account-update", { at: Date.now(), protection: symbol, status: "UNPROTECTED" });
      }

      if (order) {
        publishLive("order-update", {
          clientOrderId: order.clientOrderId,
          status: order.status,
          symbol: order.symbol,
          kind: "algo",
          algoId: order.algoId,
          exchangeOrderId: order.exchangeOrderId,
        });
      }
    if (symbol) this.scheduleAlgoOrderRefresh(symbol);
    if (
      closesPosition &&
      symbol &&
      (status === "TRIGGERED" || status === "FINISHED") &&
      openClosePositionAlgoIds(symbol).length > 0
    ) {
      return symbol;
    }
    return null;
  }

  /**
   * Marks submissions frozen for one typed reason. Freezes stack: a second
   * code never overwrites an active one, and clearing one leaves the others.
   * `code` is required: a call site that forgets it cannot silently fall back
   * to the weakest clear rule.
   */
  freeze(reason: string, code: FreezeCode, detail?: Record<string, unknown>): void {
    const inserted = registerFreeze(code, reason, { detail, profile: this.persistenceProfile });
    if (!inserted) return;
    trackFreezeTriggered(reason);
    audit("system", "live.freeze", { reason, code, detail: detail ?? null }, undefined, this.persistenceProfile);
    alert("freeze", { reason, code });
    publishLive("health", { frozen: true, reason, code });
    log.warn("submissions frozen", { reason, code });
  }

  /**
   * Re-evaluates every active freeze against its own clear rule. An order
   * event can only settle the intent reasons; recon/stream/ban reasons need
   * their own evidence (see lib/server/binance/freeze.ts).
   */
  unfreezeIfClear(): void {
    if (activeFreezes(this.persistenceProfile).length === 0) return;
    void this.evaluateFreezesNow(false).catch((err: unknown) => {
      log.warn("freeze evaluation failed", { error: String(err) });
    });
  }

  /**
   * Explicit operator unfreeze: clears OPERATOR and KEY_REJECTED outright, and
   * a migrated LEGACY row once a clean reconciliation has run since the freeze.
   */
  operatorUnfreeze(): void {
    void this.evaluateFreezesNow(true).catch((err: unknown) => {
      log.warn("operator unfreeze failed", { error: String(err) });
    });
  }

  private async evaluateFreezesNow(operatorAction: boolean): Promise<void> {
    const active = activeFreezes(this.persistenceProfile);
    if (active.length === 0) return;
    const stream = this.stream?.status();
    const ctx: FreezeClearContext = {
      now: Date.now(),
      hasUncertainIntents: intentsInUncertainStates(this.persistenceProfile).length > 0,
      lastCleanReconAt: lastCleanReconAt(this.persistenceProfile),
      // recover() only reports live/reconciled after the snapshot was applied.
      streamRecovered: stream != null && stream.connected && (stream.phase === "live" || stream.phase === "reconciled"),
      operatorAction,
    };
    // The ban window is read from REST only when an IP_BAN row exists, so the
    // normal path pays no extra request.
    if (active.some((row) => row.code === "IP_BAN")) {
      try {
        await this.rest.getTime();
        ctx.restProbeOk = true;
      } catch {
        ctx.restProbeOk = false;
      }
    }
    const result = evaluateFreezes(ctx, this.persistenceProfile);
    if (result.cleared.length === 0) return;
    const remaining = activeFreezes(this.persistenceProfile);
    if (remaining.length === 0) {
      trackUnfreezeCleared();
      audit("system", "live.unfreeze", { cleared: result.cleared, by: operatorAction ? "operator" : "automatic" }, undefined, this.persistenceProfile);
      alert("unfreeze", { cleared: result.cleared });
      publishLive("health", { frozen: false });
      log.info("submissions unfrozen", { cleared: result.cleared });
      return;
    }
    audit("system", "live.freeze.partial_unfreeze", {
      cleared: result.cleared,
      remaining: remaining.map((row) => row.code),
    }, undefined, this.persistenceProfile);
    publishLive("health", { frozen: true, reason: describeActiveFreezes(this.persistenceProfile), cleared: result.cleared });
    log.info("submissions remain frozen after partial unfreeze", { cleared: result.cleared, remaining: remaining.map((row) => row.code) });
  }

  /**
   * Refreshes the USD price of every non-USD asset that paid commission today,
   * through the same cache/ticker path as getReferencePrice. A failed lookup
   * records nothing: the day's fee total stays unavailable and risk-increasing
   * orders are rejected with EXECUTION_UNHEALTHY until a price can be read.
   */
  private async refreshCommissionPrices(): Promise<void> {
    const assets = commissionAssetsSinceUtcMidnight(Date.now(), this.persistenceProfile);
    await Promise.all(
      assets.map(async (asset) => {
        try {
          const reference = await this.getReferencePrice(`${asset}USDT`);
          if (reference) recordCommissionPrice(asset, Number(reference.price), reference.at);
        } catch {
          // Leave the asset unpriced; the risk check fails closed.
        }
      }),
    );
  }

  /** Mark/last price for collars and market-order notional, tagged with observation time. */
  async getReferencePrice(symbol: string): Promise<ReferencePrice | null> {
    const pos = liveState().positions.get(symbol);
    if (pos && pos.markPrice && Number(pos.markPrice) > 0) return { price: pos.markPrice, at: pos.updatedAt };
    const cached = this.priceCache.get(symbol);
    if (cached && Date.now() - cached.ts < PRICE_CACHE_MS) return { price: cached.price, at: cached.ts };
    try {
      const t = await this.rest.getTickerPrice(symbol);
      const now = Date.now();
      this.priceCache.set(symbol, { price: t.price, ts: now });
      return { price: t.price, at: now };
    } catch (err) {
      // Circuit-open is infrastructure, not missing data: let it propagate so
      // mutations surface 503 circuit_open instead of a business-shaped reject.
      if (err instanceof CircuitBreakerOpenError) throw err;
      return cached ? { price: cached.price, at: cached.ts } : null;
    }
  }

  getRiskSnapshot(): RiskSnapshot {
    const state = liveState();
    const now = Date.now();
    const daily = dailyPnlSinceUtcMidnight(now, this.persistenceProfile);
    const accountFresh =
      state.account !== null &&
      Number.isFinite(state.account.fetchedAt) &&
      now - state.account.fetchedAt <= this.cfg.riskDataMaxAgeMs;
    const positions = [...state.positions.values()];
    const unrealizedPnlFresh =
      accountFresh &&
      positions.every((position) =>
        position.markPriceSource === "exchange" &&
        Number.isFinite(position.updatedAt) &&
        now - position.updatedAt <= MARK_STALE_AFTER_MS &&
        Number.isFinite(Number(position.unrealizedProfit)),
      );
    const unrealizedPnlUsd = unrealizedPnlFresh
      ? positions.reduce((total, position) => total + Number(position.unrealizedProfit), 0)
      : null;
    const marginDataFresh =
      positions.length === 0 ||
      (state.account !== null &&
        Number.isFinite(state.account.marginHealthFetchedAt) &&
        now - state.account.marginHealthFetchedAt <= this.cfg.riskDataMaxAgeMs &&
        Number.isFinite(Number(state.account.marginHealthBalance)) &&
        Number(state.account.marginHealthBalance) > 0 &&
        state.account.maintenanceMargin !== "" &&
        Number.isFinite(Number(state.account.maintenanceMargin)) &&
        Number(state.account.maintenanceMargin) >= 0 &&
        positions.every(
          (position) => {
            const liquidationPrice = position.liquidationPrice.trim();
            const parsedLiquidationPrice = Number(liquidationPrice);
            return (
              position.markPriceSource === "exchange" &&
              Number.isFinite(position.updatedAt) &&
              now - position.updatedAt <= MARK_STALE_AFTER_MS &&
              typeof position.riskSnapshotFetchedAt === "number" &&
              Number.isFinite(position.riskSnapshotFetchedAt) &&
              now - position.riskSnapshotFetchedAt <= this.cfg.riskDataMaxAgeMs &&
              Number.isFinite(Number(position.markPrice)) &&
              Number(position.markPrice) > 0 &&
              (liquidationPrice === "" ||
                (Number.isFinite(parsedLiquidationPrice) && parsedLiquidationPrice >= 0))
            );
          },
        ));
    const marginRatio =
      marginDataFresh && positions.length > 0
        ? Number(state.account!.maintenanceMargin) / Number(state.account!.marginHealthBalance)
        : null;
    const liquidationDistancesPct =
      marginDataFresh
        ? positions.flatMap((position) => {
            const liquidationPrice = Number(position.liquidationPrice);
            if (!Number.isFinite(liquidationPrice) || liquidationPrice <= 0) return [];
            const markPrice = Number(position.markPrice);
            return [
              position.side === "long"
                ? ((markPrice - liquidationPrice) / markPrice) * 100
                : ((liquidationPrice - markPrice) / markPrice) * 100,
            ];
          })
        : null;
    const workingOrders = [...state.openOrders.values()]
      .map((order) => ({
        qty: order.origQty,
        effectivePrice:
          order.price !== "0"
            ? order.price
            : order.stopPrice !== "0"
              ? order.stopPrice
              : state.positions.get(order.symbol)?.markPrice ?? "0",
      }))
      .filter((item) => item.effectivePrice !== "0");
    const uncertainIntents = intentsInUncertainStates(this.persistenceProfile)
      .map((intent) => ({
        qty: intent.qty,
        effectivePrice:
          intent.price ??
          intent.stopPrice ??
          (() => {
            try {
              return (JSON.parse(intent.lastState ?? "{}") as { effectivePrice?: string }).effectivePrice ?? state.positions.get(intent.symbol)?.markPrice ?? "0";
            } catch {
              return state.positions.get(intent.symbol)?.markPrice ?? "0";
            }
          })(),
      }))
      .filter((item) => item.effectivePrice !== "0");
    return {
      balanceUsd: balanceUsd(),
      grossExposureUsd: grossExposureUsd(),
      openOrderCount: state.openOrders.size,
      openPositionCount: openPositionCount(),
      realizedTodayUsd: daily.netUsd,
      dailyRealizedPnlUsd: daily.realizedPnlUsd,
      dailyCommissionUsd: daily.commissionUsd,
      dailyFundingUsd: daily.fundingUsd,
      unrealizedPnlUsd,
      unrealizedPnlFresh,
      marginRatio,
      marginDataFresh,
      liquidationDistancesPct,
      workingOrders,
      uncertainIntents,
      commissionAssetsUnpriced: daily.commissionPricesMissing,
    };
  }

  /**
   * Fast-path panic flatten: reduce-only market closes via the fast order
   * channel for cached positions, then the exchange-authoritative emergency
   * flatten for anything still open and all remaining stops. Uses REST only,
   * so it works when the user-data/chart stream is down.
   */
  async fastFlattenAll(triggeredBy: string): Promise<EmergencyFlattenSummary> {
    const cached = [...liveState().positions.keys()];
    const fastClosed: EmergencyFlattenSummary["closedPositions"] = [];
    for (const symbol of cached) {
      try {
        const res = await this.fastOrders?.close(symbol);
        if (res?.ok) {
          fastClosed.push({
            symbol,
            result: { ok: true, clientOrderId: res.clientOrderId, status: res.status, exchangeOrderId: res.exchangeOrderId },
          });
        }
      } catch {
        // Fall through to the emergency path below.
      }
    }
    const summary = await this.emergencyFlatten(triggeredBy);
    summary.closedPositions = [...fastClosed, ...summary.closedPositions];
    try {
      await this.fastProtection?.sweepOrphans();
    } catch {
      // Emergency flatten already reported its own failures.
    }
    return summary;
  }

  async emergencyFlatten(triggeredBy: string): Promise<EmergencyFlattenSummary> {
    return cancelAllAndFlatten(
      this.cfg.env,
      {
        getOpenOrders: async (): Promise<BinanceOrder[]> => {
          const regular = await this.rest.getOpenOrdersEmergency();
          const algos = [...liveState().openOrders.values()]
            .filter((order) => order.kind === "algo")
            .map((order): BinanceOrder => ({
              orderId: order.exchangeOrderId ?? order.algoId ?? 0,
              clientOrderId: order.clientOrderId,
              clientAlgoId: order.clientOrderId,
              algoId: order.algoId ?? undefined,
              kind: "algo",
              symbol: order.symbol,
              side: order.side,
              type: order.type,
              status: order.status,
              price: order.price,
              stopPrice: order.stopPrice,
              origQty: order.origQty,
              executedQty: order.executedQty,
              cumQuote: "0",
              avgPrice: order.avgPrice,
              reduceOnly: order.reduceOnly,
              closePosition: order.closePosition,
              time: order.time,
              updateTime: order.updateTime,
            }));
          return [...regular, ...algos];
        },
        getOpenAlgoOrders: (symbol) => this.rest.getOpenAlgoOrdersEmergency(symbol),
        getOpenPositions: async () => (await this.rest.getPositionRiskEmergency()).filter((row) => Number(row.positionAmt) !== 0).map((row) => ({ symbol: row.symbol, positionAmt: row.positionAmt })),
        cancelAllOpenOrders: (symbol) => this.rest.cancelAllOpenOrdersEmergency(symbol),
        cancelAllAlgoOrders: (symbol) => this.rest.cancelAllAlgoOrdersEmergency(symbol),
        closePosition: (symbol, positionAmt) => this.orders.emergencyClosePosition(symbol, positionAmt),
        emit: (event, data) => publishLive(event, data),
      },
      triggeredBy,
      this.persistenceProfile,
    );
  }

  /** Manual/triggered reconciliation pass. */
  reconcileRun(trigger: string, generation = this.lifecycleGeneration): Promise<ReconResult> {
    if (!this.isGenerationCurrent(generation)) {
      const now = Date.now();
      return Promise.resolve({ result: "error", diffs: [], startedAt: now, finishedAt: now });
    }
    return this.recon.run(trigger).then(async (result) => {
      // Piggy-back the income ledger on the recon cadence (60s default) but
      // never alter the recon result or its freeze behavior.
      await this.syncIncome(trigger, generation);
      return result;
    });
  }

  private lastMarkPriceSignal: string | null = null;

  private markPriceSignal() {
    const s = this.markPriceStream.status();
    return { connected: s.connected, stale: s.stale, symbols: s.symbols.length, lastEventAt: s.lastEventAt, reconnects: s.reconnects } as const;
  }

  /**
   * Keeps the 1s mark-price stream subscribed to exactly the open-position
   * symbols. Called whenever the position set changes so a newly opened
   * position's PnL starts ticking within ~1s instead of waiting up to a full
   * fallback-poll interval (or the next reconciliation). syncSymbols is a
   * no-op when the symbol set is unchanged, so this is safe to call often.
   */
  private syncMarkPriceSubscriptions(): void {
    this.markPriceStream.syncSymbols([...liveState().positions.keys()]);
  }

  /** Publishes the freshness signal when the stream state changed. */
  private publishMarkPriceIfChanged(): void {
    const next = JSON.stringify(this.markPriceSignal());
    if (next === this.lastMarkPriceSignal) return;
    this.lastMarkPriceSignal = next;
    setHealthSignal({ markPrice: this.markPriceSignal() });
    publishLive("mark-price", this.markPriceSignal());
  }

  /**
   * Income-ledger sync (REALIZED_PNL / COMMISSION / FUNDING_FEE).
   * Best-effort: a failure never blocks trading, and raw exchange error text
   * is never surfaced — it stays in server logs only.
   */
  async syncIncome(
    trigger: string,
    generation = this.lifecycleGeneration,
    /** Optional realized PnL (stream `rp`) that must land in this pass. */
    mustIncludePnl?: number,
  ): Promise<IncomeSyncResult | null> {
    if (!this.isGenerationCurrent(generation)) return null;
    try {
      const result = await syncIncomeHistory(this.rest, this.persistenceProfile);
      // New ledger rows change accountMetrics (Realized/Commission/Funding).
      // Republish so connected browsers refetch state and the bottom-panel
      // totals update without waiting for an unrelated event.
      let inserted = result.inserted;
      if (inserted > 0) publishLive("account-update", { at: Date.now() });
      // Timeliness guarantee for closing fills: when the exchange ledger has
      // not yet caught up with the stream's realized PnL (e.g. a write-lagging
      // testnet REST ledger), re-query until the closing figure is present or
      // the short retry budget is spent. The ledger remains authoritative —
      // this never fabricates or overrides persisted rows.
      if (mustIncludePnl != null && Number.isFinite(mustIncludePnl) && mustIncludePnl !== 0) {
        for (let attempt = 0; attempt < 3 && !incomeLedgerIncludes(mustIncludePnl); attempt += 1) {
          const retry = await syncIncomeHistory(this.rest, this.persistenceProfile);
          inserted += retry.inserted;
        }
        if (inserted > 0) publishLive("account-update", { at: Date.now() });
      }
      // Success (even with zero new rows) clears the stale flag: retained
      // historical totals are current again.
      markIncomeSyncSucceeded();
      return result;
    } catch (err) {
      // A failed sync must never erase the durable ledger; it only marks the
      // retained totals stale so the UI does not imply freshness it lacks.
      markIncomeSyncFailed();
      log.warn("income history sync failed", { trigger, error: String(err) });
      return null;
    }
  }

  newClientOrderId(prefix: string): string {
    return newServerClientOrderId(prefix);
  }
}

let instance: BinanceLiveManager | null = null;

export function liveManager(cfg?: EnvConfig): BinanceLiveManager {
  if (!instance) instance = new BinanceLiveManager(cfg);
  return instance;
}

export function hasLiveManager(): boolean {
  return instance != null;
}

/** Installs the coordinator-owned manager after the prior manager is stopped. */
export function replaceLiveManagerForCoordinator(next: BinanceLiveManager): void {
  // The coordinator calls this only after fencing and stopping the previous
  // runtime. Keeping replacement here prevents any other module from creating
  // a second authoritative slot.
  instance = next;
}

export function clearLiveManagerForCoordinator(): void {
  instance = null;
}

/** Test seam. */
export function resetLiveManagerForTests(next?: BinanceLiveManager): void {
  instance?.stop();
  instance = next ?? null;
}
