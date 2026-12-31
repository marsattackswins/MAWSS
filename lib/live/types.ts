/** Client-side mirror of the server DTOs. Never imports server-only code. */

export type LiveProfileId = "binance-testnet" | "binance-production";
export type LiveProfileEnvironment = "testnet" | "production";
export type LiveProfilePhase = "idle" | "switching" | "ready" | "degraded" | "detached" | "failed";

export interface ProfileRuntimeStatusDto {
  profileId: LiveProfileId | null;
  environment: LiveProfileEnvironment | null;
  phase: LiveProfilePhase;
  ready: boolean;
  managerStatus: string;
  managerError?: string | null;
  streamHealthy: boolean | null;
  executionAllowed: boolean;
  generation: number;
  reasonCode: string | null;
}

export interface ProfileMetadataDto {
  profileId: LiveProfileId;
  label: string;
  environment: LiveProfileEnvironment;
  configured: boolean;
  requiresProductionConfirmation: boolean;
  executionEnabled: boolean;
}

export interface SessionInfo {
  authenticated: boolean;
  csrf?: string;
  env: LiveProfileEnvironment | null;
  envLabel?: string;
  connectedBroker?: string;
  /** Server fast-execution flag: show the syncing panel before the server confirms. */
  fastExecution?: boolean;
  sessionExpiresAt?: number;
}

export interface AccountDto {
  balance: number;
  available: number;
  equity: number;
  margin: number;
  unrealized: number;
  fetchedAt: number | null;
  /** Which equity derivation produced the value: exchange marginBalance or fallback sum. */
  equitySource: "exchange" | "fallback";
}

export interface AccountMetricsDto {
  /** Lifetime realized trading PnL from the durable exchange income ledger. */
  realizedPnl: number;
  /** Lifetime commission cost as a positive magnitude. */
  commission: number;
  /** Lifetime funding fees, signed as reported (paid = negative). */
  fundingFee: number;
  /** realizedPnl − commission + fundingFee. */
  netRealized: number;
  /** Ledger high-water mark; null when income history has not synced yet. */
  fetchedAt: number | null;
}

export interface PositionDto {
  id: string;
  symbol: string;
  side: "long" | "short";
  entry: number;
  qty: number;
  tp: number | null;
  sl: number | null;
  leverage: number;
  liq: number | null;
  mark: number;
  unrealized: number;
  /** Age of the mark behind `unrealized`, in ms, at DTO build time. */
  markAgeMs?: number;
  /** True when unrealized still holds the fill-time ACCOUNT_UPDATE snapshot. */
  markPriceStale?: boolean;
  protectionStatus?: "PROTECTED" | "UNPROTECTED";
  /** False when the SL leg exists but its quantity differs from the position. */
  slQtyMatch?: boolean;
  /** Optimistic fill pending marker (not a confirmed quantity). */
  pending?: boolean;
  openedAt: number;
  notional?: number;
  marginType?: string;
  isolatedMargin?: number;
  isolatedWallet?: number;
}

export interface OrderDto {
  id: string;
  kind?: "order" | "algo";
  symbol: string;
  side: "buy" | "sell";
  type: "limit" | "stop";
  price: number;
  qty: number;
  reduceOnly: boolean;
  closePosition: boolean;
  time: number;
  /** Local optimistic order shown before the server confirms it. */
  pending?: boolean;
}

export interface FillDto {
  ts: number;
  symbol: string;
  side: "buy" | "sell";
  qty: number;
  price: number;
  realizedPnl: number;
}

export interface HistoryOrderDto {
  exchangeOrderId: string;
  clientOrderId: string | null;
  symbol: string;
  side: "BUY" | "SELL";
  type: string;
  status: string;
  price: string;
  stopPrice: string;
  origQty: string;
  executedQty: string;
  avgPrice: string;
  reduceOnly: number;
  time: number;
  updateTime: number;
}

export interface HistoryIncomeDto {
  ts: number;
  incomeType: string;
  symbol: string | null;
  amount: string;
  asset: string;
}

export interface LiveHistoryDto {
  orders: HistoryOrderDto[];
  income: HistoryIncomeDto[];
}

export interface TradeStateDto {
  fast: boolean;
  canTrade: boolean;
  syncing: boolean;
  reason: string | null;
}

export interface PendingFillDto {
  symbol: string;
  side: "buy" | "sell";
  qty: number;
  at: number;
}

export interface LiveStateDto {
  account: AccountDto;
  accountMetrics: AccountMetricsDto;
  positions: PositionDto[];
  /** Optimistic fill markers on symbols with no confirmed position yet. */
  pendingFills?: PendingFillDto[];
  /** Symbols where local state disagreed with the exchange for 3 s or more. */
  syncWarning?: string[];
  orders: OrderDto[];
  fills: FillDto[];
  /** Fast-path trade gate fields (present on state/SSE payloads). */
  fast?: boolean;
  canTrade?: boolean;
  syncing?: boolean;
  reason?: string | null;
}

export interface ExecutionDecisionDto {
  env: LiveProfileEnvironment | null;
  envAllowsSubmissions: boolean;
  profileExecutionEnabled: boolean;
  runtimeEnabled: boolean;
  killSwitch: boolean;
  frozen: boolean;
  frozenReason: string;
  managerReady?: boolean;
  streamLeaseOwned?: boolean;
  streamHealthy?: boolean;
  snapshotFresh?: boolean;
  positionModeVerified?: boolean;
  canSubmit: boolean;
  reasons: string[];
}

export interface HealthDto {
  env: LiveProfileEnvironment | null;
  brokerConnected: boolean;
  execution: ExecutionDecisionDto;
  clockHealthy: boolean;
  managerReady?: boolean;
  streamHealthy: boolean;
  reconHealthy: boolean;
  positionModeHealthy?: boolean;
  positionMode?: { mode: string; checkedAt: number | null; error: string | null };
  circuitBreakersHealthy?: boolean;
  openCircuits?: string[];
  circuitBreakerStates?: Record<string, string>;
  submissionsFrozen: boolean;
  frozenReasons: string[];
  commissionAssetsUnpriced?: string[];
  database?: {
    totalBytes: number;
    sizeWarning: boolean;
    warningBytes: number;
    rowCounts: Record<string, number>;
  };
  healthy: boolean;
  signals: {
    brokerStatus: string;
    brokerError: string | null;
    stream: { connected: boolean; leaseOwned?: boolean; reconnects: number; lastEventAt: number | null } | null;
    clock: { offsetMs: number; rttMs?: number; updatedAt: number } | null;
    recon: { lastRunAt: number | null; lastResult: string | null } | null;
    positionMode?: { mode: string; checkedAt: number | null; error: string | null };
    markPrice?: { connected: boolean; stale: boolean; symbols: number; lastEventAt: number | null; reconnects: number } | null;
  };
}

export interface MetaDto {
  env: LiveProfileEnvironment | null;
  envLabel: string;
  connectedBroker: string;
  managerStatus: string;
  managerError: string | null;
  execution: ExecutionDecisionDto;
  health: HealthDto;
}

/** One active submission freeze, with the evidence it still needs. */
export interface FreezeDto {
  code: string;
  reason: string;
  since: number;
  clearRule: string | null;
  clearsWithOperator: boolean;
  blockingReason: string | null;
  /** True when pressing "Clear freeze" would actually clear this row. */
  operatorCanClearNow: boolean;
}

export interface FreezeListDto {
  frozen: boolean;
  freezes: FreezeDto[];
}

export interface FreezeClearResultDto {
  ok: boolean;
  cleared: string[];
  frozen: boolean;
  freezes: FreezeDto[];
}

export interface OrderActionResult {
  ok: boolean;
  clientOrderId: string;
  status?: string;
  error?: string;
  duplicate?: boolean;
  exchangeOrderId?: number | null;
  stopsCanceled?: number;
  stopCancelErrors?: string[];
  state?: LiveStateDto;
  trade?: TradeStateDto;
}
