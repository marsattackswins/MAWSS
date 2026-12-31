import { liveApi, LiveApiError, LiveAuthError, setCsrf } from "./api";
import { useLiveStore } from "./store";
import { useAppStore } from "../store";
import type {
  FillDto,
  HealthDto,
  LiveProfileId,
  LiveProfilePhase,
  LiveStateDto,
  ProfileRuntimeStatusDto,
} from "./types";

let es: EventSource | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let started = false;
let attachmentEpoch = 0;

const PROFILE_LABELS: Record<LiveProfileId, string> = {
  "binance-testnet": "Testnet",
  "binance-production": "Live",
};

const PROFILE_ERROR_TEXT: Record<string, string> = {
  invalid_profile: "That profile is not available.",
  production_confirmation_required: "Production confirmation is required.",
  not_connected: "Connect Testnet or Live first.",
  profile_switch_in_progress: "Another profile switch is already in progress.",
  exposure_present: "Switching is blocked because open positions or orders exist.",
  exposure_unknown: "Switching is blocked because exposure could not be confirmed.",
  in_flight_mutation: "Switching is blocked while order work is still in flight.",
  reconciliation_drift: "Switching is blocked because reconciliation drift must be resolved.",
  target_start_failed: "The requested profile could not be started.",
  rollback_failed: "The profile could not be restored; trading is fail-closed.",
  configuration_unavailable: "That profile is not configured on the server.",
  stale_profile: "The profile changed while this action was running. Retry.",
};

export type LiveConnectOutcome = "connected" | "unauthenticated" | "error";
export type ProfileSwitchOutcome = "ready" | "unauthenticated" | "error";

function hasRuntime(status: Pick<ProfileRuntimeStatusDto, "profileId" | "environment" | "phase">): boolean {
  return status.profileId !== null && status.environment !== null && (status.phase === "ready" || status.phase === "degraded");
}

function isReady(status: ProfileRuntimeStatusDto): boolean {
  return status.profileId !== null && status.phase === "ready" && status.ready === true;
}

function statusMatches(
  left: Pick<ProfileRuntimeStatusDto, "profileId" | "generation">,
  right: Pick<ProfileRuntimeStatusDto, "profileId" | "generation">,
): boolean {
  return left.profileId === right.profileId && left.generation === right.generation;
}

function safeErrorText(error: unknown, fallback = "The live profile operation could not be completed."): string {
  if (error instanceof LiveApiError) {
    if (error.code === "production_risk_limits_invalid") return error.message;
    return PROFILE_ERROR_TEXT[error.code] ?? fallback;
  }
  if (error instanceof LiveAuthError) return "Your operator session expired. Sign in again.";
  return fallback;
}

function requestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `profile-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function applyProfileStatus(status: ProfileRuntimeStatusDto): void {
  useLiveStore.getState().setProfileRuntime(status);
}

function detachClient(clearRuntime = true): void {
  stopSse();
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  const live = useLiveStore.getState();
  live.setAttached(false);
  live.clearState();
  if (clearRuntime) live.clearProfileRuntime();

  useAppStore.getState().setConnectedBroker(null);
}

function isCurrentAttachment(status: ProfileRuntimeStatusDto, epoch: number): boolean {
  const live = useLiveStore.getState();
  return epoch === attachmentEpoch && hasRuntime(live) && statusMatches(live, status);
}

function isCurrentSubscription(status: ProfileRuntimeStatusDto, epoch: number): boolean {
  return useLiveStore.getState().attached && isCurrentAttachment(status, epoch);
}

async function refreshState(expected?: { status: ProfileRuntimeStatusDto; epoch: number }): Promise<boolean> {
  try {
    const state = await liveApi.state();
    if (expected && !isCurrentAttachment(expected.status, expected.epoch)) return false;
    useLiveStore.getState().applyState(state);
    return true;
  } catch (err) {
    if (err instanceof LiveAuthError) redirectToLogin();
    return false;
  }
}

/** Coalesces bursts of stream events into one refetch. */
function scheduleRefresh(expected: { status: ProfileRuntimeStatusDto; epoch: number }): void {
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    if (isCurrentSubscription(expected.status, expected.epoch)) void refreshState(expected);
  }, 250);
}

export function redirectToLogin(): void {
  if (typeof window !== "undefined" && window.location.pathname !== "/login") {
    // Hard navigation: the session is dead, so a full page load tears down
    // the SSE bridge and all live client state before sign-in.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.href = "/login";
  }
}

function onSseEvent(name: string, raw: string, expected: { status: ProfileRuntimeStatusDto; epoch: number }): void {
  if (!isCurrentSubscription(expected.status, expected.epoch)) return;
  const store = useLiveStore.getState();
  try {
    const data = JSON.parse(raw) as Record<string, unknown>;
    switch (name) {
      case "session-expired":
        // The server revalidated the session on its heartbeat and found it
        // gone; stop streaming and require a fresh sign-in.
        stopSse();
        redirectToLogin();
        break;
      case "stream-closed": {
        stopSse();
        const reason = (data as { reason?: unknown }).reason;
        store.notify(
          "error",
          reason === "slow_client"
            ? "Live updates stopped because this tab fell behind. Reload to resume."
            : "Live updates stopped.",
        );
        break;
      }
      case "state":
        store.applyState(data as unknown as LiveStateDto);
        break;
      case "trade-state": {
        const t = data as { canTrade?: boolean; syncing?: boolean; reason?: string | null };
        store.setTradeState({ canTrade: t.canTrade === true, syncing: t.syncing === true, reason: typeof t.reason === "string" ? t.reason : null });
        break;
      }
      case "fast-state": {
        // Fast path: apply the server state immediately — no 250 ms coalesce
        // and no extra REST snapshot.
        const p = data as { state?: LiveStateDto; trade?: { canTrade?: boolean; syncing?: boolean; reason?: string | null } };
        if (p.state) {
          store.applyFastState({
            state: p.state,
            trade: p.trade
              ? { canTrade: p.trade.canTrade === true, syncing: p.trade.syncing === true, reason: p.trade.reason ?? null }
              : undefined,
          });
        }
        break;
      }
      case "health":
        store.setHealth(data as unknown as HealthDto);
        break;
      case "mark-price": {
        const mp = data as { connected?: boolean; stale?: boolean; symbols?: number; lastEventAt?: number | null; reconnects?: number };
        store.setMarkPrice({
          connected: mp.connected === true,
          stale: mp.stale === true,
          symbols: Number(mp.symbols ?? 0),
          lastEventAt: typeof mp.lastEventAt === "number" ? mp.lastEventAt : null,
          reconnects: Number(mp.reconnects ?? 0),
        });
        break;
      }
      case "stream-status":
        store.setStream({
          connected: data.connected === true,
          leaseOwned: data.leaseOwned === true,
          phase: String(data.phase ?? ""),
          reconnects: Number(data.reconnects ?? 0),
        });
        break;
      case "order-update":
      case "account-update":
      case "snapshot":
      case "uncertainty-cleared":
        // Fast path receives immediate fast-state pushes; no REST snapshot.
        if (!store.fastExecution) scheduleRefresh(expected);
        break;
      case "fills": {
        const fills = data as unknown as FillDto[];
        if (Array.isArray(fills) && fills.length > 0) {
          const total = fills.reduce((sum, fill) => sum + (fill.realizedPnl || 0), 0);
          store.notify("info", `Fill: ${fills[0].symbol} ${fills[0].side} ${fills[0].qty} @ ${fills[0].price}${total !== 0 ? ` (P&L ${total >= 0 ? "+" : ""}${total.toFixed(2)})` : ""}`);
        }
        if (!store.fastExecution) scheduleRefresh(expected);
        break;
      }
      default:
        break;
    }
  } catch {
    // Malformed SSE payload: ignore; the next refresh heals state.
  }
}

function startSse(status: ProfileRuntimeStatusDto, epoch: number): void {
  if (es) return;
  es = new EventSource("/api/live/events");
  const names = [
    "state",
    "health",
    "stream-status",
    "order-update",
    "account-update",
    "snapshot",
    "fills",
    "uncertainty-cleared",
    "mark-price",
    "trade-state",
    "fast-state",
    "session-expired",
    "stream-closed",
  ];
  for (const name of names) {
    es.addEventListener(name, (event) => onSseEvent(name, (event as MessageEvent).data, { status, epoch }));
  }
  es.onerror = () => {
    // EventSource reconnects on its own; surface staleness via health polls.
  };
}

function stopSse(): void {
  attachmentEpoch += 1;
  es?.close();
  es = null;
}

async function attachConfirmedProfile(status: ProfileRuntimeStatusDto, verifyAfterState: boolean): Promise<boolean> {
  if (!hasRuntime(status)) return false;
  applyProfileStatus(status);
  const epoch = attachmentEpoch;
  const loaded = await refreshState({ status, epoch });
  if (!loaded || epoch !== attachmentEpoch) return false;
  let confirmed = status;
  if (verifyAfterState) {
    confirmed = await liveApi.profile();
    if (!hasRuntime(confirmed) || !statusMatches(confirmed, status) || epoch !== attachmentEpoch) return false;
    applyProfileStatus(confirmed);
  }
  useLiveStore.getState().setAttached(true);
  if (typeof liveApi.risk === "function") {
    void liveApi.risk().then((r) => {
      if (epoch !== attachmentEpoch) return;
      useLiveStore.getState().setRiskCaps(r.limits);
      useLiveStore.getState().setFastExecution(r.fastExecution === true);
    }).catch(() => undefined);
  }
  useAppStore.getState().setConnectedBroker("binance");
  useAppStore.getState().setBottomOpen(false);
  // Attachment never enables submissions: the operator enables execution
  // explicitly through the gates endpoint. Health and the admin page surface
  // any remaining readiness block without hiding the cause.
  startSse(confirmed, epoch);
  return true;
}

async function waitForReady(initial: ProfileRuntimeStatusDto, target: LiveProfileId): Promise<ProfileRuntimeStatusDto> {
  if (isReady(initial) && initial.profileId === target) return initial;
  let status = initial;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (status.profileId === target && (status.phase === "failed" || status.phase === "detached")) return status;
    await new Promise((resolve) => setTimeout(resolve, 250));
    status = await liveApi.profile();
    if (isReady(status) && status.profileId === target) return status;
  }
  return status;
}

/** Rejoin an existing explicit runtime. Never creates one or enables execution. */
export async function restoreServerProfile(): Promise<void> {
  if (started) return;
  started = true;
  try {
    const session = await liveApi.session();
    if (!session.authenticated) {
      detachClient();
      return;
    }
    setCsrf(session.csrf ?? null);
    useLiveStore.getState().setFastExecution(session.fastExecution === true);
    const status = await liveApi.profile();
    detachClient(false);
    applyProfileStatus(status);
    if (hasRuntime(status) && !(await attachConfirmedProfile(status, true))) {
      detachClient(false);
    }
  } catch (error) {
    detachClient();
    if (error instanceof LiveAuthError) redirectToLogin();
    else useLiveStore.getState().notify("error", safeErrorText(error, "Trading profile status is unavailable."));
  } finally {
    started = false;
  }
}

/** Compatibility entry point: the target must always come from an explicit choice. */
export async function connectLiveBroker(target: LiveProfileId, confirmProduction = false): Promise<LiveConnectOutcome> {
  const outcome = await switchLiveProfile(target, confirmProduction);
  return outcome === "ready" ? "connected" : outcome;
}

export async function switchLiveProfile(target: LiveProfileId, confirmProduction = false): Promise<ProfileSwitchOutcome> {
  const previous = useLiveStore.getState();
  try {
    const session = await liveApi.session();
    if (!session.authenticated) {
      detachClient();
      redirectToLogin();
      return "unauthenticated";
    }
    setCsrf(session.csrf ?? null);
    if (previous.profileId === target && hasRuntime(previous)) {
      stopSse();
      const previousStatus: ProfileRuntimeStatusDto = {
        profileId: previous.profileId,
        environment: previous.environment,
        phase: previous.phase,
        ready: previous.ready,
        managerStatus: previous.managerStatus,
        managerError: previous.managerError,
        streamHealthy: previous.stream?.connected ?? null,
        executionAllowed: previous.executionAllowed,
        generation: previous.generation,
        reasonCode: previous.reasonCode,
      };
      if (await attachConfirmedProfile(previousStatus, false)) {
        useLiveStore.getState().notify("success", `${PROFILE_LABELS[target]} is ready.`);
        return "ready";
      }
    }
    useLiveStore.getState().setFastExecution(session.fastExecution === true);
    // Fast path: open the trading panel in syncing state before the server
    // confirms, so the operator sees it within one frame of the click.
    if (session.fastExecution === true) {
      useLiveStore.getState().beginSyncingPanel();
      useAppStore.getState().setConnectedBroker("binance");
    }
    stopSse();
    useLiveStore.getState().beginProfileSwitch();
    const response = await liveApi.switchProfile({ profileId: target, confirmProduction, requestId: requestId() });
    const status = await waitForReady(response, target);

    if (!isReady(status) || status.profileId !== target) {
      applyProfileStatus(status);
      throw new LiveApiError(status.reasonCode ?? "target_start_failed", PROFILE_ERROR_TEXT[status.reasonCode ?? ""] ?? "The requested profile is not ready.", 409);
    }

    if (!(await attachConfirmedProfile(status, true))) {
      throw new LiveApiError("target_start_failed", "The requested profile could not be attached.", 502);
    }
    useLiveStore.getState().notify("success", `${PROFILE_LABELS[target]} is ready.`);
    return "ready";
  } catch (error) {
    let observed: ProfileRuntimeStatusDto | null = null;
    try {
      observed = await liveApi.profile();
    } catch {
      // The original stable error category is more useful than a second failure.
    }
    if (observed) {
      if (observed.phase === "switching") {
        try {
          observed = await waitForReady(observed, target);
        } catch {
          // Keep the original error if the status endpoint is unavailable.
        }
      }
      applyProfileStatus(observed);
      if (hasRuntime(observed)) {
        stopSse();
        if (await attachConfirmedProfile(observed, false)) {
          if (observed.profileId === target) {
            useLiveStore.getState().notify("success", `${PROFILE_LABELS[target]} is ready.`);
            return "ready";
          }
          useLiveStore.getState().notify("error", `${safeErrorText(error)} Previous profile restored.`);
          return "error";
        }
      }
      detachClient(false);
      applyProfileStatus(observed);
    } else {
      // Do not claim the previous profile is restored without a fresh server status.
      detachClient(false);
      applyProfileStatus({
        profileId: null,
        environment: null,
        phase: "failed",
        ready: false,
        managerStatus: "idle",
        streamHealthy: null,
        executionAllowed: false,
        generation: previous.generation,
        reasonCode: error instanceof LiveApiError ? error.code : "target_start_failed",
      });
    }
    useLiveStore.getState().notify("error", safeErrorText(error));
    return "error";
  }
}

/** Detaches the browser from live state; server monitoring remains independent. */
export async function disconnectLiveBroker(): Promise<void> {
  detachClient();
  await liveApi.disconnect().catch(() => undefined);
}

/**
 * Restores a persisted live session after page hydration.
 * Only attempts restore when a "binance" broker was last persisted.
 */
export async function restoreLiveSessionIfAttached(attachedBroker: string | null): Promise<void> {
  if (started || attachedBroker !== "binance") return;
  await restoreServerProfile();
}

export function stopLiveBridgeForTests(): void {
  stopSse();
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
}

export function profileLabel(profileId: LiveProfileId | null): string {
  return profileId ? PROFILE_LABELS[profileId] : "No active profile";
}

export function profilePhaseLabel(phase: LiveProfilePhase): string {
  if (phase === "switching") return "Switching profile…";
  if (phase === "degraded") return "Degraded";
  if (phase === "detached") return "Detached / fail-closed";
  if (phase === "failed") return "Unavailable";
  if (phase === "ready") return "Ready";
  return "Disconnected";
}

export function profileErrorMessage(code: string | null): string {
  return code ? PROFILE_ERROR_TEXT[code] ?? "The live profile operation could not be completed." : "The live profile operation could not be completed.";
}
