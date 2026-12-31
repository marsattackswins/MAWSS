import "server-only";

import { clockState, syncClock, type ClockState } from "../clock";
import type { PersistenceProfile } from "../../profile/context";
import type { BinanceRestClient } from "../rest";
import { readWithRetry } from "./retry";

/** Fast path reuses one stored clock offset for 5 minutes. */
export const FAST_CLOCK_REUSE_MS = 5 * 60 * 1000;
/** Background refinement cadence (kept below the 5-minute staleness bound). */
export const FAST_CLOCK_REFRESH_MS = 4 * 60 * 1000;
/** Generous recvWindow so a slow request is not rejected with -1021. */
export const FAST_RECV_WINDOW_MS = 20_000;

/**
 * Fast-path clock sync: reuse a fresh stored offset (no network call), else
 * take ONE sample. Timeouts are retried up to 2 times. Never 3 sequential
 * samples on the connect path.
 */
export async function syncFastClock(
  rest: BinanceRestClient,
  isCurrent: (() => boolean) | undefined,
  profile: PersistenceProfile,
  options: { reuseIfFresh?: boolean } = {},
): Promise<ClockState> {
  if (options.reuseIfFresh !== false) {
    const existing = clockState();
    if (existing && Date.now() - existing.updatedAt < FAST_CLOCK_REUSE_MS) return existing;
  }
  return syncClock(
    async () => (await readWithRetry("time", () => rest.getTime())).serverTime,
    1,
    isCurrent,
    profile,
  );
}
