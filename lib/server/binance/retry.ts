import "server-only";

import { CircuitBreakerOpenError } from "../resilience/circuit-breaker";
import { BinanceApiError } from "./rest";
import { TransportNetworkError, TransportTimeoutError } from "./transport";

/**
 * Retry policy for EXIT mutations only: cancel, close-position and flatten.
 * These calls are safe to repeat (idempotent or reduce-only against fresh
 * exchange truth) and must not silently drop on a transient failure.
 * Order creation is never retried.
 */
export const EXIT_MUTATION_MAX_ATTEMPTS = 3;
const BASE_DELAY_MS = 250;
const MAX_DELAY_MS = 2_000;
const MAX_SERVER_HINT_MS = 10_000;

/**
 * Internal signal: an exit mutation hit a transient failure on a non-final
 * attempt and must be retried outside the mutation lock.
 */
export class TransientMutationError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = "TransientMutationError";
  }
}

/**
 * Returns the server hint in ms (0 when none) for a retryable error, or null
 * when the error must not be retried (4xx business rejection, 418 IP ban,
 * open circuit breaker, validation error).
 */
export function transientRetryHintMs(err: unknown): number | null {
  if (err instanceof CircuitBreakerOpenError) return null;
  if (err instanceof TransientMutationError) return err.retryAfterMs ?? 0;
  if (err instanceof TransportTimeoutError) return 0;
  if (err instanceof TransportNetworkError) return 0;
  if (err instanceof BinanceApiError) {
    if (err.httpStatus === 429) return err.retryAfterMs ?? 0;
    if (err.httpStatus >= 500) return 0;
    return null;
  }
  return null;
}

/** Exponential backoff with jitter; a server Retry-After hint wins when longer. */
export function exitRetryDelayMs(failedAttempt: number, serverHintMs: number | null = null): number {
  const exp = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.max(0, failedAttempt - 1));
  const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(exp / 4)));
  const backoff = exp + jitter;
  const hint =
    serverHintMs != null && serverHintMs > 0 ? Math.min(serverHintMs, MAX_SERVER_HINT_MS) : 0;
  return Math.max(backoff, hint);
}
