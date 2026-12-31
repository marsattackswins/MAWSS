import "server-only";

import { BinanceLiveManager, clearLiveManagerForCoordinator, hasLiveManager, liveManager, replaceLiveManagerForCoordinator } from "../binance/manager";
import { acquireRiskMutationDrain } from "../binance/mutation-queue";
import { clearLiveState, liveState } from "../binance/state";
import { intentsInUncertainStates } from "../binance/intents";
import { healthSignals, resetHealthSignals } from "../health/state";
import { buildHealthStatus } from "../health/status";
import { BinanceAdapter } from "../broker/binance/adapter";
import { replaceBrokerForCoordinator, clearBrokerForCoordinator } from "../broker/factory";
import {
  PROFILE_IDS,
  serverConfig,
  productionRiskConfigurationError,
  type EnvConfig,
  type ProfileId,
  type SafeProfileMetadata,
} from "../env/config";
import { executionDecision } from "../gates/execution";
import { RUNTIME_KEYS, setRuntime } from "../runtime/flags";
import {
  allowNormalMutations,
  blockNormalMutations,
  normalMutationBlock,
  ProfileCoordinatorError,
  type ProfileErrorCode,
  type ProfileMutationBlockReason,
} from "./admission";
import { persistenceProfileFromConfig } from "./context";
import { FAST_RECV_WINDOW_MS } from "../binance/fast/clock";
import { beginFastConnect, markFastConnect, setFastConnectGeneration } from "../binance/fast/timing";

export { ProfileCoordinatorError };
export type { ProfileErrorCode };

export type ProfilePhase = "idle" | "switching" | "ready" | "degraded" | "detached" | "failed";

export type ProfileRuntimeStatus = {
  profileId: ProfileId | null;
  environment: "testnet" | "production" | null;
  phase: ProfilePhase;
  ready: boolean;
  managerStatus: string;
  managerError?: string | null;
  streamHealthy: boolean | null;
  executionAllowed: boolean;
  generation: number;
  reasonCode: string | null;
};

export type ProfileSwitchRequest = {
  profileId: unknown;
  confirmProduction?: unknown;
  requestId?: unknown;
}

export interface ProfileAssertion {
  profileId?: unknown;
  generation?: unknown;
}

function isProfileId(value: unknown): value is ProfileId {
  return typeof value === "string" && (PROFILE_IDS as readonly string[]).includes(value);
}

function environmentForProfile(profileId: ProfileId): EnvConfig["env"] {
  if (profileId === "binance-testnet") return "testnet";
  return "production";
}

function safeEnvironment(config: EnvConfig): ProfileRuntimeStatus["environment"] {
  if (config.activeProfileId === null) return null;
  if (config.env === "testnet") return "testnet";
  if (config.env === "production") return "production";
  return null;
}

function profileConfig(base: EnvConfig, profileId: ProfileId): EnvConfig {
  const profile = base.profiles[profileId];
  if (!profile.configured) {
    throw new ProfileCoordinatorError("configuration_unavailable");
  }
  if (profileId === "binance-production") {
    const riskError = productionRiskConfigurationError(base);
    if (riskError) throw new ProfileCoordinatorError("production_risk_limits_invalid", riskError);
  }
  return {
    ...base,
    env: environmentForProfile(profileId),
    activeProfileId: profileId,
    binanceApiKey: profile.apiKey,
    binanceApiSecret: profile.apiSecret,
    // Fast path: generous recvWindow absorbs slow requests and one-sample clock reuse.
    ...(base.fastExecution ? { recvWindowMs: Math.max(base.recvWindowMs, FAST_RECV_WINDOW_MS) } : {}),
  };
}

function safeRequestId(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && value.length >= 8 && value.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(value));
}

const PROFILE_START_TIMEOUT_MS = 45_000;

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function waitForReady(config: EnvConfig, manager: BinanceLiveManager): Promise<void> {
  const deadline = Date.now() + 30_000;
  const pollMs = config.fastExecution ? 25 : 100;
  while (manager.status === "ready" && reasonForHealth(config, manager) !== null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  if (manager.status !== "ready") throw new Error("manager startup failed");
  const reason = reasonForHealth(config, manager);
  if (reason !== null) throw new Error(`manager readiness check failed: ${reason}`);
}

function safeStartupFailure(error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : "";
  if (!message || message.length > 240 || /api[-_]?secret|signature=|x-mbx-api-key/i.test(message)) {
    return "Binance profile startup checks failed";
  }
  return message;
}

function reasonForHealth(config: EnvConfig, manager: BinanceLiveManager | null): string | null {
  if (!manager || manager.status !== "ready") return "manager_not_ready";
  const health = buildHealthStatus(config);
  if (config.fastExecution) {
    // Fast connect: readiness means the panel has exchange truth (snapshot +
    // position mode). The user-data stream and reconciliation finish in the
    // background; the execution gate still requires them, so submissions stay
    // blocked until both are healthy.
    const signals = health.signals;
    if (config.env === "production" && !health.clockHealthy) return "clock_unhealthy";
    if (!health.positionModeHealthy) return "position_mode_invalid";
    if (!signals.snapshot || Date.now() - signals.snapshot.fetchedAt > config.gateSnapshotMaxAgeMs) return "snapshot_stale";
    if (health.execution.frozen) return "execution_frozen";
    return null;
  }
  if (!health.streamHealthy) {
    const stream = health.signals.stream;
    if (!stream) return "stream_not_started";
    if (stream.leaseOwned !== true) return stream.phase === "standby" ? "stream_standby" : "stream_lease_not_owned";
    if (stream.circuitState === "open") return "stream_circuit_open";
    if (stream.phase === "snapshot") return "stream_snapshot_pending";
    if (stream.phase === "reconnecting") return "stream_reconnecting";
    if (stream.phase === "connecting") return "stream_connecting";
    return stream.connected ? "stream_stale" : "stream_disconnected";
  }
  // Clock drift does not block signing: requests already carry
  // offset-corrected timestamps and a -1021 resyncs + retries. A large raw
  // drift only disqualifies production, where wall-clock truth matters.
  if (config.env === "production" && !health.clockHealthy) return "clock_unhealthy";
  if (!health.signals.snapshot || Date.now() - health.signals.snapshot.fetchedAt > config.gateSnapshotMaxAgeMs) return "snapshot_stale";
  if (!health.positionModeHealthy) return "position_mode_invalid";
  if (!health.reconHealthy) return health.signals.recon.lastResult === "drift" ? "reconciliation_drift" : "reconciliation_failed";
  if (health.execution.frozen) return "execution_frozen";
  return null;
}

export function profileErrorStatus(code: ProfileErrorCode): number {
  if (code === "invalid_profile" || code === "production_confirmation_required") return 400;
  if (code === "target_start_failed") return 502;
  if (code === "rollback_failed" || code === "configuration_unavailable" || code === "production_risk_limits_invalid") return 503;
  return 409;
}

export function profileAssertionFromRequest(req: Request): ProfileAssertion {
  const profileId = req.headers.get("x-maws-profile-id") ?? undefined;
  const generation = req.headers.get("x-maws-profile-generation") ?? undefined;
  return { profileId, generation };
}

export function assertProfileRequest(req: Request): void {
  profileCoordinator().assertRequest(profileAssertionFromRequest(req));
}

export function assertProfileMutationRequest(req: Request): void {
  profileCoordinator().assertNormalMutation(profileAssertionFromRequest(req));
}

export class ProfileCoordinator {
  private manager: BinanceLiveManager | null = null;
  private runtimeConfig: EnvConfig | null = null;
  private phase: ProfilePhase = "idle";
  private generation = 0;
  private switchPromise: Promise<ProfileRuntimeStatus> | null = null;
  private failureReason: ProfileErrorCode | null = null;
  private failureMessage: string | null = null;

  getStatus(): ProfileRuntimeStatus {
    if (!this.manager && hasLiveManager()) {
      this.manager = liveManager();
      this.runtimeConfig = this.manager.cfg;
      if (this.phase === "idle" && this.manager.status === "ready") this.phase = "ready";
    }
    const config = this.runtimeConfig ?? (this.phase === "idle" ? serverConfig() : null);
    const manager = this.manager;
    const profileId = config ? config.activeProfileId : null;
    const reasonCode = this.phase === "switching" ? "profile_switch_in_progress" : this.failureReason ?? (this.phase === "idle" ? null : config ? reasonForHealth(config, manager) : null);
    const ready = this.phase === "ready" && reasonCode === null;
    const decision = manager && config ? executionDecision(config) : null;
    const stream = healthSignals().stream;
    return {
      profileId,
      environment: config ? safeEnvironment(config) : null,
      phase: this.phase,
      ready,
      managerStatus: manager?.status ?? "idle",
      managerError: manager?.error ?? this.failureMessage,
      streamHealthy: stream ? buildHealthStatus(config ?? serverConfig()).streamHealthy : null,
      executionAllowed: ready && decision?.canSubmit === true,
      generation: this.generation,
      reasonCode,
    };
  }

  getActiveConfig(): EnvConfig {
    return this.runtimeConfig ?? serverConfig();
  }

  getActiveManager(): BinanceLiveManager | null {
    if (!this.manager && hasLiveManager()) {
      this.manager = liveManager();
      this.runtimeConfig = this.manager.cfg;
    }
    return this.manager;
  }

  getProfileMetadata(): SafeProfileMetadata[] {
    return PROFILE_IDS.map((profileId) => {
      const profile = serverConfig().profiles[profileId];
      return {
        profileId: profile.profileId,
        label: profile.label,
        environment: profile.environment,
        configured: profile.configured,
        requiresProductionConfirmation: profileId === "binance-production",
        executionEnabled: profile.executionEnabled,
      };
    });
  }

  async switchProfile(request: ProfileSwitchRequest): Promise<ProfileRuntimeStatus> {
    if (this.switchPromise) throw new ProfileCoordinatorError("profile_switch_in_progress");
    if (!isProfileId(request.profileId)) throw new ProfileCoordinatorError("invalid_profile");
    if (request.profileId === "binance-production" && request.confirmProduction !== true) {
      throw new ProfileCoordinatorError("production_confirmation_required");
    }
    if (!safeRequestId(request.requestId)) throw new ProfileCoordinatorError("invalid_profile");
    const target = request.profileId;
    const pending = this.performSwitch(target);
    const tracked = pending.finally(() => {
      if (this.switchPromise === tracked) this.switchPromise = null;
    });
    this.switchPromise = tracked;
    return tracked;
  }

  /**
   * Detaches the server from any active live profile and returns to the idle
   * (disconnected) state. Used by the disconnect endpoint.
   */
  async detach(): Promise<ProfileRuntimeStatus> {
    if (this.switchPromise) throw new ProfileCoordinatorError("profile_switch_in_progress");
    const pending = this.detachProfile();
    const tracked = pending.finally(() => {
      if (this.switchPromise === tracked) this.switchPromise = null;
    });
    this.switchPromise = tracked;
    return tracked;
  }

  private async detachProfile(): Promise<ProfileRuntimeStatus> {
    const base = serverConfig();
    const previousManager = this.manager;
    const previousConfig = this.runtimeConfig ?? base;
    this.phase = "switching";
    this.failureReason = null;
    this.generation += 1;
    blockNormalMutations("profile_switch_in_progress");

    try {
      await this.checkExposure(previousManager, previousConfig);
      if (previousManager) await previousManager.stopAndWait();
    } catch (error) {
      this.phase = previousManager?.status === "ready" ? "ready" : "failed";
      this.failureReason = error instanceof ProfileCoordinatorError ? error.code : "target_start_failed";
      allowNormalMutations();
      throw error instanceof ProfileCoordinatorError
        ? error
        : new ProfileCoordinatorError("target_start_failed");
    }

    // Disconnected means no runtime at all: the base configuration stays
    // loaded (it never carries credentials), and no manager/broker exists
    // until the operator explicitly attaches a profile again.
    this.manager = null;
    this.runtimeConfig = null;
    clearBrokerForCoordinator();
    clearLiveManagerForCoordinator();
    clearLiveState();
    resetHealthSignals();
    this.phase = "idle";
    this.failureReason = null;
    this.failureMessage = null;
    allowNormalMutations();
    return this.getStatus();
  }

  private async performSwitch(target: ProfileId): Promise<ProfileRuntimeStatus> {
    const base = serverConfig();
    if (base.fastExecution) beginFastConnect(target, Date.now());
    const targetConfig = profileConfig(base, target);
    const previousManager = this.manager;
    const previousConfig = this.runtimeConfig ?? (previousManager?.cfg ?? base);
    const previousProfile = previousConfig.activeProfileId;
    if (previousProfile === target && this.phase === "ready") return this.getStatus();

    this.phase = "switching";
    this.failureReason = null;
    this.failureMessage = null;
    this.generation += 1;
    if (base.fastExecution) setFastConnectGeneration(this.generation);
    blockNormalMutations("profile_switch_in_progress");

    try {
      await this.checkExposure(previousManager, previousConfig);
    } catch (error) {
      this.phase = previousManager?.status === "ready" ? "ready" : "failed";
      this.failureReason = error instanceof ProfileCoordinatorError ? error.code : "exposure_unknown";
      allowNormalMutations();
      throw error;
    }

    if (previousManager) {
      try {
        await previousManager.stopAndWait();
      } catch {
        this.manager = null;
        this.runtimeConfig = null;
        clearBrokerForCoordinator();
        clearLiveManagerForCoordinator();
        clearLiveState();
        resetHealthSignals();
        this.phase = "failed";
        this.failureReason = "target_start_failed";
        blockNormalMutations("profile_runtime_unavailable");
        throw new ProfileCoordinatorError("target_start_failed");
      }
    }

    clearLiveState();
    resetHealthSignals();
    let targetManager: BinanceLiveManager | null = null;
    try {
      targetManager = new BinanceLiveManager(targetConfig);
      replaceLiveManagerForCoordinator(targetManager);
      replaceBrokerForCoordinator(new BinanceAdapter(targetConfig, targetManager));
      this.manager = targetManager;
      this.runtimeConfig = targetConfig;
      await withTimeout(
        (async () => {
          await targetManager.ensureStarted();
          await waitForReady(targetConfig, targetManager);
        })(),
        PROFILE_START_TIMEOUT_MS,
        "Binance profile startup timed out while waiting for readiness",
      );
      this.phase = "ready";
      this.failureReason = null;
      this.failureMessage = null;
      if (targetConfig.fastExecution) markFastConnect("profileReady");
      this.enableExecutionForReadyProfile(targetConfig);
      allowNormalMutations();
      return this.getStatus();
    } catch (error) {
      if (targetConfig.fastExecution) markFastConnect("failed");
      const readinessReason = targetManager ? reasonForHealth(targetConfig, targetManager) : null;
      const targetError = targetManager?.error;
      this.failureMessage = targetError
        ?? (readinessReason ? `Binance profile startup check failed: ${readinessReason.replaceAll("_", " ")}` : safeStartupFailure(error));
      const targetCleaned = targetManager ? await this.cleanFailedTarget(targetManager) : true;
      const rollback = targetCleaned && previousManager ? await this.rollback(previousManager, previousConfig) : null;
      if (rollback) throw new ProfileCoordinatorError("target_start_failed");
      this.manager = null;
      this.runtimeConfig = null;
      clearBrokerForCoordinator();
      clearLiveManagerForCoordinator();
      clearLiveState();
      resetHealthSignals();
      if (!previousManager) {
        this.phase = "failed";
        this.failureReason = "target_start_failed";
      } else {
        this.phase = "detached";
        this.failureReason = targetCleaned ? "rollback_failed" : "target_start_failed";
      }
      blockNormalMutations("profile_runtime_unavailable");
      throw new ProfileCoordinatorError(this.failureReason);
    }
  }

  private async cleanFailedTarget(manager: BinanceLiveManager): Promise<boolean> {
    try {
      await manager.stopAndWait();
      return true;
    } catch {
      // The target is still fenced and remains non-active; rollback is unsafe.
      return false;
    }
  }

  private async rollback(previousManager: BinanceLiveManager | null, previousConfig: EnvConfig): Promise<ProfileRuntimeStatus | null> {
    if (!previousManager) return null;
    try {
      clearLiveState();
      resetHealthSignals();
      replaceLiveManagerForCoordinator(previousManager);
      replaceBrokerForCoordinator(new BinanceAdapter(previousConfig, previousManager));
      this.manager = previousManager;
      this.runtimeConfig = previousConfig;
      await withTimeout(
        (async () => {
          await previousManager.ensureStarted();
          await waitForReady(previousConfig, previousManager);
        })(),
        PROFILE_START_TIMEOUT_MS,
        "Previous profile restore timed out while waiting for readiness",
      );
      this.phase = "ready";
      this.failureReason = null;
      this.failureMessage = null;
      this.enableExecutionForReadyProfile(previousConfig);
      allowNormalMutations();
      return this.getStatus();
    } catch {
      await previousManager.stopAndWait().catch(() => undefined);
      return null;
    }
  }

  /**
   * Connecting a configured profile is the operator's explicit choice to trade:
   * turn on the per-profile runtime execution flag once the profile is ready.
   * Kill switch and freezes still block submissions independently. Without this
   * the flag is only ever set through the gates endpoint, which no UI calls, so
   * every normal order and TP/SL request stayed halted after connecting.
   */
  private enableExecutionForReadyProfile(config: EnvConfig): void {
    const profileId = config.activeProfileId;
    if (!profileId) return;
    const profile = config.profiles[profileId];
    if (!profile.configured || !profile.executionEnabled) return;
    const persistence = persistenceProfileFromConfig(config);
    setRuntime(RUNTIME_KEYS.executionEnabled, "true", Date.now(), persistence);
  }

  private async checkExposure(manager: BinanceLiveManager | null, config: EnvConfig): Promise<void> {
    if (!manager) return;
    try {
      await manager.snapshot();
      const persistenceProfile = persistenceProfileFromConfig(config);
      const hadInFlightMutation = intentsInUncertainStates(persistenceProfile).length > 0;
      const recon = await manager.reconcileRun("profile-switch-preflight");
      const release = await acquireRiskMutationDrain();
      release();
      const signals = healthSignals();
      if (!signals.snapshot || Date.now() - signals.snapshot.fetchedAt > config.gateSnapshotMaxAgeMs) {
        throw new ProfileCoordinatorError("exposure_unknown");
      }
      if (recon.result === "error" || signals.recon.lastResult === "error") {
        throw new ProfileCoordinatorError("exposure_unknown");
      }
      const state = liveState();
      if (state.positions.size > 0 || state.openOrders.size > 0) throw new ProfileCoordinatorError("exposure_present");
      if (recon.result === "drift" || signals.recon.lastResult === "drift") {
        throw new ProfileCoordinatorError("reconciliation_drift");
      }
      const uncertain = intentsInUncertainStates(persistenceProfile);
      if (hadInFlightMutation || uncertain.length > 0) throw new ProfileCoordinatorError("in_flight_mutation");
      if (!state.account) throw new ProfileCoordinatorError("exposure_unknown");
    } catch (error) {
      if (error instanceof ProfileCoordinatorError) throw error;
      throw new ProfileCoordinatorError("exposure_unknown");
    }
  }

  assertRequest(assertion: ProfileAssertion): void {
    if (this.phase === "switching") throw new ProfileCoordinatorError("profile_switch_in_progress");
    const config = this.runtimeConfig ?? (this.phase === "idle" ? serverConfig() : null);
    const currentProfile = config ? config.activeProfileId : null;
    if (assertion.profileId !== undefined && assertion.profileId !== currentProfile) throw new ProfileCoordinatorError("stale_profile");
    if (assertion.generation !== undefined) {
      const generation = typeof assertion.generation === "number" ? assertion.generation : Number(assertion.generation);
      if (!Number.isSafeInteger(generation) || generation !== this.generation) throw new ProfileCoordinatorError("stale_profile");
    }
  }

  assertNormalMutation(assertion: ProfileAssertion = {}): void {
    const blocked = normalMutationBlock();
    if (blocked === "profile_switch_in_progress") throw new ProfileCoordinatorError("profile_switch_in_progress");
    // Detached / never attached: the server holds no exchange runtime, so
    // every submission is rejected with not_connected until an explicit attach.
    if (!this.manager || !this.runtimeConfig) throw new ProfileCoordinatorError("not_connected");
    this.assertRequest(assertion);
    if (blocked === "profile_runtime_unavailable") throw new ProfileCoordinatorError("stale_profile");
  }

  /**
   * Best-effort teardown for process exit. Releases the user-data stream
   * lease (via manager stop) so a following server instance can attach
   * immediately instead of waiting out the lease TTL. Never throws.
   */
  async shutdownForExit(): Promise<void> {
    const manager = this.manager;
    this.manager = null;
    this.runtimeConfig = null;
    this.phase = "idle";
    this.failureReason = null;
    if (manager) {
      try {
        await manager.stopAndWait();
      } catch {
        // The lease row expires via TTL even if teardown fails mid-way.
      }
    }
    clearBrokerForCoordinator();
    clearLiveManagerForCoordinator();
    clearLiveState();
  }

  resetForTests(): void {
    this.switchPromise = null;
    this.manager = null;
    this.runtimeConfig = null;
    this.phase = "idle";
    this.generation = 0;
    this.failureReason = null;
    allowNormalMutations();
    clearBrokerForCoordinator();
  }
}

const globalForCoordinator = globalThis as typeof globalThis & {
  __mawsProfileCoordinator?: ProfileCoordinator | null;
};

export function profileCoordinator(): ProfileCoordinator {
  if (!globalForCoordinator.__mawsProfileCoordinator) {
    globalForCoordinator.__mawsProfileCoordinator = new ProfileCoordinator();
  }
  return globalForCoordinator.__mawsProfileCoordinator;
}

export function activeProfileConfig(): EnvConfig {
  return profileCoordinator().getActiveConfig();
}

export function activeProfileManager(): BinanceLiveManager | null {
  return profileCoordinator().getActiveManager();
}

export function profileRuntimeStatus(): ProfileRuntimeStatus {
  return profileCoordinator().getStatus();
}

export function profileMetadata(): SafeProfileMetadata[] {
  return profileCoordinator().getProfileMetadata();
}

export function resetProfileCoordinatorForTests(): void {
  globalForCoordinator.__mawsProfileCoordinator?.resetForTests();
  globalForCoordinator.__mawsProfileCoordinator = null;
}

export type { ProfileMutationBlockReason };
