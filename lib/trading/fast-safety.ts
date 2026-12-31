/** Fast-path safety helpers shared by the banners and tests. */

export const STREAM_DOWN_WARN_MS = 10_000;

/** Local state vs exchange disagreement longer than this shows a warning. */
export const STATE_SYNC_WARN_MS = 3_000;

/** True when the stream-down warning must show (fast path, stream down, open position, 10 s). */
export function streamDownWarningDue(input: {
  fast: boolean;
  connected: boolean | null;
  hasPosition: boolean;
  downMs: number;
}): boolean {
  return input.fast && input.connected === false && input.hasPosition && input.downMs >= STREAM_DOWN_WARN_MS;
}

/**
 * Symbols with an open position and no stop loss for the current size.
 * `slQtyMatch === false` means the SL leg has a different quantity than the
 * position, so the position is effectively unprotected.
 */
export function unprotectedSymbols(
  positions: Array<{ symbol: string; qty: number; sl: number | null; slQtyMatch?: boolean }>,
): string[] {
  return positions
    .filter((p) => p.qty > 0 && (p.sl == null || p.slQtyMatch === false))
    .map((p) => p.symbol);
}

/** Symbols where local state disagreed with the exchange for 3 s or more. */
export function syncWarningSymbols(
  entries: Array<{ symbol: string; since: number }> | undefined,
  now: number,
): string[] {
  return (entries ?? [])
    .filter((e) => now - e.since >= STATE_SYNC_WARN_MS)
    .map((e) => e.symbol);
}
