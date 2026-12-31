import "server-only";

import { getDb } from "../db/connection";
import { log } from "../log/logger";
import { setHealthSignal } from "../health/state";
import {
  activePersistenceProfile,
  assertPersistenceProfile,
  type PersistenceProfile,
} from "../profile/context";

export interface ClockState {
  offsetMs: number;
  rttMs: number;
  samples: number;
  updatedAt: number;
}

export interface TimeFetcher {
  (): Promise<number>;
}

const STALE_MS = 5 * 60 * 1000;

/**
 * Safety margin applied to every signed timestamp (NOT to the stored offset).
 *
 * Binance rejects a request whose `timestamp` is more than `recvWindow` in the
 * past but only ~1000ms in the future, so an estimate that is a hair too high
 * is far more dangerous than one a hair too low. Biasing the timestamp into the
 * past absorbs the residual ±RTT/2 measurement error and small forward jumps of
 * a drifting host clock; the 5s recvWindow leaves ample room for it.
 */
export const CLOCK_PAST_BIAS_MS = 250;

let state: ClockState | null = null;

export function clockState(): ClockState | null {
  return state;
}

/** Timestamp corrected for measured exchange/local skew, biased into the past. */
export function getTimestamp(now = Date.now()): number {
  return now + (state?.offsetMs ?? 0) - CLOCK_PAST_BIAS_MS;
}

/**
 * A synced clock is healthy while its measurement is fresh. The measured
 * offset is *applied* to every timestamp, so a large-but-correct skew (a
 * misconfigured host clock) still signs correctly — it must not be treated as
 * unhealthy, which previously caused an endless resync/`-1021` cycle.
 */
export function clockIsHealthy(now = Date.now()): boolean {
  return state != null && now - state.updatedAt < STALE_MS;
}

/**
 * Syncs the exchange clock from N samples of (serverTime - midpoint(send,recv))
 * and keeps the LOWEST-RTT sample: its ±RTT/2 error is the smallest, so it is
 * the most accurate estimate of the true skew. A median is skewed by the
 * slower samples' inflated error.
 */
export async function syncClock(
  fetchTime: TimeFetcher,
  samples = 3,
  isCurrent?: () => boolean,
  profile: PersistenceProfile = activePersistenceProfile(),
): Promise<ClockState> {
  assertPersistenceProfile(profile);
  let best: { offset: number; rtt: number } | null = null;
  let rttTotal = 0;
  for (let i = 0; i < samples; i++) {
    const t0 = Date.now();
    const serverTime = await fetchTime();
    if (isCurrent && !isCurrent()) throw new Error("clock sync cancelled");
    const t1 = Date.now();
    const rtt = t1 - t0;
    rttTotal += rtt;
    if (best === null || rtt < best.rtt) best = { offset: serverTime - (t0 + t1) / 2, rtt };
  }
  if (isCurrent && !isCurrent()) throw new Error("clock sync cancelled");
  // A very slow sample (demo/testnet latency spikes) has a huge ±RTT/2 error
  // and can corrupt a good offset by many seconds. Keep the existing offset
  // when the best sample RTT is untrustworthy.
  const MAX_TRUSTED_RTT_MS = 3000;
  if (best!.rtt > MAX_TRUSTED_RTT_MS && state) {
    log.warn("clock sync sample too slow; keeping existing offset", { rttMs: best!.rtt, offsetMs: state.offsetMs });
    state = { ...state, updatedAt: Date.now() };
    setHealthSignal({ clock: state });
    return state;
  }
  const offsetMs = Math.round(best!.offset);
  state = {
    offsetMs,
    rttMs: Math.round(rttTotal / samples),
    samples,
    updatedAt: Date.now(),
  };
  setHealthSignal({ clock: state });
  try {
    assertPersistenceProfile(profile);
    getDb()
      .prepare(
        `INSERT INTO exchange_clock (profile_id, id, offset_ms, rtt_ms, samples, updated_at)
         VALUES (?, 1, ?, ?, ?, ?)
         ON CONFLICT(profile_id) DO UPDATE SET id = excluded.id, offset_ms = excluded.offset_ms,
           rtt_ms = excluded.rtt_ms, samples = excluded.samples, updated_at = excluded.updated_at`,
      )
      .run(profile.id, state.offsetMs, state.rttMs, state.samples, state.updatedAt);
  } catch (err) {
    log.warn("clock persistence failed", { error: String(err) });
  }
  log.info("clock synced", { offsetMs: state.offsetMs, rttMs: state.rttMs });
  return state;
}

export function clockNeedsSync(now = Date.now()): boolean {
  return !clockIsHealthy(now);
}

export function resetClockForTests(): void {
  state = null;
}
