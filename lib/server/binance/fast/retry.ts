import "server-only";

import { TransportNetworkError, TransportTimeoutError } from "../transport";

/** Fast-path idempotent reads: up to 2 retries on timeout/network failure. */
export const FAST_READ_RETRIES = 2;
export const FAST_READ_RETRY_DELAY_MS = 150;

export interface RetryOptions {
  retries?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Only network-level failures are retried; exchange rejections pass through. */
export function isRetryableReadError(err: unknown): boolean {
  return err instanceof TransportTimeoutError || err instanceof TransportNetworkError;
}

/**
 * Runs an idempotent read (time, exchangeInfo, account, positions, open
 * orders) and retries it on timeout/network failure. A final failure keeps a
 * clear label and attempt count (or the original Binance error unchanged).
 */
export async function readWithRetry<T>(
  label: string,
  operation: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const retries = options.retries ?? FAST_READ_RETRIES;
  const delayMs = options.delayMs ?? FAST_READ_RETRY_DELAY_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await operation();
    } catch (err) {
      lastError = err;
      if (!isRetryableReadError(err) || attempt === retries) break;
      await sleep(delayMs);
    }
  }
  if (isRetryableReadError(lastError)) {
    const reason = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`Binance ${label} read failed after ${retries + 1} attempts: ${reason}`);
  }
  throw lastError;
}
