import { create } from "zustand";

import { useAppStore } from "@/lib/store";

import type {
  AccountDto,
  AccountMetricsDto,
  FillDto,
  HealthDto,
  LiveProfileEnvironment,
  LiveProfileId,
  LiveProfilePhase,
  LiveStateDto,
  OrderDto,
  PendingFillDto,
  PositionDto,
  ProfileRuntimeStatusDto,
} from "./types";

export interface LiveNotice {
  id: number;
  tone: "info" | "error" | "success";
  text: string;
}

/**
 * A locally-committed TP/SL leg, rendered until the broker-confirmed position
 * reflects it. Keyed by symbol. `at` bounds how long an unconfirmed leg may
 * mask the server value so a silently-dropped request cannot stick.
 */
export interface OptimisticExit {
  tp?: number | null;
  sl?: number | null;
  at: number;
}

/** Local optimistic order shown as "pending" until the server confirms it. */
export interface PendingOrder {
  clientOrderId: string;
  symbol: string;
  side: "buy" | "sell";
  type: string;
  price: number;
  qty: number;
  at: number;
}

type StatePayload = Omit<LiveStateDto, "accountMetrics"> & { accountMetrics: AccountMetricsDto | null };

export const PENDING_ORDER_TTL_MS = 15_000;

/** How long an unconfirmed optimistic exit may mask the broker value. */
export const OPTIMISTIC_EXIT_TTL_MS = 20_000;

/** Same-tick price equality; both sides are tick-rounded, allow float dust. */
function samePrice(a: number | null | undefined, b: number | null | undefined): boolean {
  if (a == null || b == null) return false;
  return Math.abs(a - b) <= Math.max(1e-6, Math.abs(a) * 1e-9);
}

/**
 * Drops an optimistic exit leg once the broker-confirmed position matches it
 * (the request landed) or it has aged past the TTL (likely dropped). Legs for a
 * symbol with no open position are moot.
 */
function pruneConfirmedExits(
  exits: Record<string, OptimisticExit>,
  positions: PositionDto[],
): Record<string, OptimisticExit> {
  if (Object.keys(exits).length === 0) return exits;
  const now = Date.now();
  const out: Record<string, OptimisticExit> = {};
  for (const [symbol, exit] of Object.entries(exits)) {
    const pos = positions.find((p) => p.symbol === symbol);
    if (!pos) continue;
    const fresh = now - exit.at < OPTIMISTIC_EXIT_TTL_MS;
    const kept: OptimisticExit = { at: exit.at };
    if (exit.tp !== undefined && fresh && !samePrice(exit.tp, pos.tp)) kept.tp = exit.tp;
    if (exit.sl !== undefined && fresh && !samePrice(exit.sl, pos.sl)) kept.sl = exit.sl;
    if (kept.tp !== undefined || kept.sl !== undefined) out[symbol] = kept;
  }
  return out;
}

export interface RiskCapsDto {
  maxOrderNotionalUsd: number;
  maxGrossExposureUsd: number;
  maxOpenPositions: number;
  dailyLossPct: number;
  maxOpenOrders?: number;
  priceCollarPct?: number;
  maxLeverage?: number;
}

interface LiveStore {
  attached: boolean;
  riskCaps: RiskCapsDto | null;
  setRiskCaps(v: RiskCapsDto | null): void;
  profileId: LiveProfileId | null;
  environment: LiveProfileEnvironment | null;
  phase: LiveProfilePhase;
  ready: boolean;
  executionAllowed: boolean;
  generation: number;
  reasonCode: string | null;
  env: LiveProfileEnvironment | null;
  envLabel: string | null;
  managerStatus: string;
  managerError: string | null;
  account: AccountDto | null;
  accountMetrics: AccountMetricsDto | null;
  positions: PositionDto[];
  /** Optimistic fill markers (pending) on symbols with no confirmed position. */
  pendingFills: PendingFillDto[];
  /** Symbols where local state disagreed with the exchange for 3 s or more. */
  syncWarning: string[];
  orders: OrderDto[];
  fills: FillDto[];
  health: HealthDto | null;
  stream: { connected: boolean; leaseOwned?: boolean; phase: string; reconnects: number } | null;
  /** Mark-price stream freshness: drives the Live/Stale badge. */
  markPrice: { connected: boolean; stale: boolean; symbols: number; lastEventAt: number | null; reconnects: number } | null;
  notices: LiveNotice[];
  /**
   * Optimistic TP/SL legs awaiting broker confirmation, keyed by symbol. The
   * broker book overlays these so a drag reads as instant; each leg is dropped
   * once the confirmed position matches it (or the TTL expires).
   */
  optimisticExits: Record<string, OptimisticExit>;
  /** True while a UI order submission is in flight (double-submit guard). */
  orderSubmitting: boolean;
  /** Server fast path is active. */
  fastExecution: boolean;
  /** Single fast-path trade signal (order channel + snapshot + not frozen). */
  canTrade: boolean;
  tradeSyncing: boolean;
  canTradeReason: string | null;
  /** Optimistic pending orders, keyed by clientOrderId. */
  pendingOrders: PendingOrder[];
  setFastExecution(v: boolean): void;
  setTradeState(s: { canTrade: boolean; syncing?: boolean; reason: string | null }): void;
  addPendingOrder(o: PendingOrder): void;
  removePendingOrder(clientOrderId: string): void;
  applyFastState(payload: { state: StatePayload; trade?: { canTrade: boolean; syncing?: boolean; reason: string | null } }): void;
  setOrderSubmitting(v: boolean): void;

  setOptimisticExit(symbol: string, leg: "tp" | "sl", price: number | null): void;
  clearOptimisticExit(symbol: string, leg: "tp" | "sl"): void;
  setAttached(v: boolean): void;
  setProfileRuntime(status: ProfileRuntimeStatusDto): void;
  beginProfileSwitch(): void;
  /** Fast path: show the trading panel in syncing state before the server confirms. */
  beginSyncingPanel(): void;
  clearProfileRuntime(): void;
  setEnv(env: LiveProfileEnvironment | null, label: string | null): void;
  setManager(status: string, error: string | null): void;
  applyState(state: StatePayload): void;
  clearState(): void;
  setHealth(h: HealthDto): void;
  setStream(s: { connected: boolean; leaseOwned?: boolean; phase: string; reconnects: number }): void;
  setMarkPrice(s: { connected: boolean; stale: boolean; symbols: number; lastEventAt: number | null; reconnects: number } | null): void;
  notify(tone: LiveNotice["tone"], text: string): void;
  dismissNotice(id: number): void;
}

let noticeSeq = 1;

/** Non-persisted store: live exchange state is server-authoritative. */
export const useLiveStore = create<LiveStore>()((set) => ({
  attached: false,
  riskCaps: null,
  setRiskCaps: (v) => set({ riskCaps: v }),
  profileId: null,
  environment: null,
  phase: "idle",
  ready: false,
  executionAllowed: false,
  generation: 0,
  reasonCode: null,
  env: null,
  envLabel: null,
  managerStatus: "idle",
  managerError: null,
  account: null,
  accountMetrics: null,
  positions: [],
  pendingFills: [],
  syncWarning: [],
  orders: [],
  fills: [],
  health: null,
  stream: null,
  markPrice: null,
  notices: [],
  optimisticExits: {},
  orderSubmitting: false,
  fastExecution: false,
  canTrade: false,
  tradeSyncing: false,
  canTradeReason: null,
  pendingOrders: [],

  setFastExecution: (v) => set({ fastExecution: v }),
  setTradeState: (s) =>
    set({
      canTrade: s.canTrade === true,
      tradeSyncing: s.syncing === true || (s.canTrade !== true && s.syncing !== false),
      canTradeReason: s.reason ?? null,
    }),
  addPendingOrder: (o) =>
    set((st) => ({
      pendingOrders: [...st.pendingOrders.filter((p) => p.clientOrderId !== o.clientOrderId).slice(-19), o],
    })),
  removePendingOrder: (clientOrderId) =>
    set((st) => ({ pendingOrders: st.pendingOrders.filter((p) => p.clientOrderId !== clientOrderId) })),
  applyFastState: (payload) =>
    set((st) => {
      const orderIds = new Set(payload.state.orders.map((o) => o.id));
      const now = Date.now();
      const pending = st.pendingOrders.filter(
        (p) => !orderIds.has(p.clientOrderId) && now - p.at < PENDING_ORDER_TTL_MS,
      );
      const trade = payload.trade;
      return {
        account: payload.state.account,
        accountMetrics: payload.state.accountMetrics ?? null,
        positions: payload.state.positions,
        pendingFills: payload.state.pendingFills ?? [],
        syncWarning: payload.state.syncWarning ?? [],
        orders: payload.state.orders,
        fills: payload.state.fills,
        optimisticExits: pruneConfirmedExits(st.optimisticExits, payload.state.positions),
        pendingOrders: pending,
        ...(trade
          ? {
              canTrade: trade.canTrade === true,
              tradeSyncing: trade.syncing === true || (trade.canTrade !== true && trade.syncing !== false),
              canTradeReason: trade.reason ?? null,
            }
          : {}),
      };
    }),
  setOrderSubmitting: (v) => set({ orderSubmitting: v }),
  setOptimisticExit: (symbol, leg, price) =>
    set((st) => ({
      optimisticExits: {
        ...st.optimisticExits,
        [symbol]: { ...st.optimisticExits[symbol], [leg]: price, at: Date.now() },
      },
    })),
  clearOptimisticExit: (symbol, leg) =>
    set((st) => {
      const current = st.optimisticExits[symbol];
      if (!current) return {};
      const next: OptimisticExit = { at: current.at };
      if (leg !== "tp") next.tp = current.tp;
      if (leg !== "sl") next.sl = current.sl;
      const map = { ...st.optimisticExits };
      if (next.tp === undefined && next.sl === undefined) delete map[symbol];
      else map[symbol] = next;
      return { optimisticExits: map };
    }),
  setAttached: (v) => set({ attached: v }),
  setProfileRuntime: (status) =>
    set((state) => ({
      profileId: status.profileId,
      environment: status.environment,
      phase: status.phase,
      ready: status.profileId !== null && status.ready === true,
      executionAllowed: status.profileId !== null && status.phase === "ready" && status.ready === true && status.executionAllowed === true,
      generation: status.generation,
      reasonCode: status.reasonCode,
      managerStatus: status.managerStatus,
      managerError: status.managerError ?? null,
      env: status.environment,
      envLabel: status.environment === "testnet" ? "Testnet" : status.environment === "production" ? "Live" : null,
      health: status.phase === "ready" && state.profileId === status.profileId && state.generation === status.generation ? state.health : null,
      stream: status.streamHealthy == null ? null : { connected: status.streamHealthy, leaseOwned: status.streamHealthy, phase: status.streamHealthy ? "live" : "degraded", reconnects: 0 },
    })),
  beginProfileSwitch: () =>
    set((state) => ({
      phase: "switching",
      ready: false,
      executionAllowed: false,
      reasonCode: "profile_switch_in_progress",
      managerStatus: state.managerStatus || "switching",
    })),
  beginSyncingPanel: () =>
    set((state) => ({
      attached: true,
      phase: "switching",
      ready: false,
      executionAllowed: false,
      reasonCode: "profile_switch_in_progress",
      managerStatus: state.managerStatus || "switching",
    })),
  clearProfileRuntime: () =>
    set({
      profileId: null,
      environment: null,
      phase: "idle",
      ready: false,
      executionAllowed: false,
      generation: 0,
      reasonCode: null,
      env: null,
      envLabel: null,
      managerStatus: "idle",
      managerError: null,
      health: null,
      stream: null,
      markPrice: null,
      optimisticExits: {},
    }),
  setEnv: (env, label) => set({ env, envLabel: label }),
  setManager: (status, error) => set({ managerStatus: status, managerError: error }),
  applyState: (s) =>
    set((st) => {
      const orderIds = new Set(s.orders.map((o) => o.id));
      const now = Date.now();
      const tradeFields = s.fast === true
        ? {
            fastExecution: true,
            canTrade: s.canTrade === true,
            tradeSyncing: s.syncing === true || (s.canTrade !== true && s.syncing !== false),
            canTradeReason: s.reason ?? null,
          }
        : {};
      return {
        account: s.account,
        accountMetrics: s.accountMetrics ?? null,
        positions: s.positions,
        pendingFills: s.pendingFills ?? [],
        syncWarning: s.syncWarning ?? [],
        orders: s.orders,
        fills: s.fills,
        optimisticExits: pruneConfirmedExits(st.optimisticExits, s.positions),
        pendingOrders: st.pendingOrders.filter(
          (p) => !orderIds.has(p.clientOrderId) && now - p.at < PENDING_ORDER_TTL_MS,
        ),
        ...tradeFields,
      };
    }),
  clearState: () =>
    set({
      account: null,
      accountMetrics: null,
      positions: [],
      pendingFills: [],
      syncWarning: [],
      orders: [],
      fills: [],
      optimisticExits: {},
      pendingOrders: [],
      canTrade: false,
      tradeSyncing: false,
      canTradeReason: null,
    }),
  setHealth: (h) => set({ health: h, markPrice: h.signals?.markPrice ?? null }),
  setStream: (s) => set({ stream: s }),
  setMarkPrice: (s) => set({ markPrice: s }),
  notify: (tone, text) =>
    set((st) => {
      // "Show only rejection notifications": drop info/success notices when
      // enabled, so the feed surfaces only errors (rejections, halts).
      const onlyRejections = useAppStore.getState().chartSettings.showOnlyRejectionNotifications === true;
      if (onlyRejections && tone !== "error") return {};
      return { notices: [...st.notices.slice(-4), { id: noticeSeq++, tone, text }] };
    }),
  dismissNotice: (id) => set((st) => ({ notices: st.notices.filter((n) => n.id !== id) })),
}));
