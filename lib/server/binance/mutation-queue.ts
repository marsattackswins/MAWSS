import "server-only";

/**
 * Single-process serialization for mutations that change exchange exposure.
 * Two priority lanes share one lock:
 *  - high: cancel, close-position and flatten (operator exits)
 *  - normal: everything else (new order submission, protection, reconcile settle)
 * High-lane waiters are always admitted before normal-lane waiters. A running
 * task is never preempted.
 *
 * `mutationEpoch` increases whenever a mutation is requested. Reconciliation
 * reads outside the lock and compares the epoch before applying its results, so
 * a pass never overwrites state written by a mutation that raced its reads.
 */
let active = false;
const highWaiters: Array<() => void> = [];
const normalWaiters: Array<() => void> = [];
let mutationEpoch = 0;

/** Retained for the emergency lane compatibility helpers. */
export const EMERGENCY_MAX_WAIT_MS = 3_000;

export function getMutationEpoch(): number {
  return mutationEpoch;
}

function bumpEpoch(): void {
  mutationEpoch += 1;
}

/** Marks a fast-path mutation so in-flight reconciliation/snapshot reads are stale. */
export function bumpMutationEpoch(): void {
  bumpEpoch();
}

function acquire(priority: "normal" | "high"): Promise<void> {
  if (!active) {
    active = true;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    if (priority === "high") highWaiters.push(resolve);
    else normalWaiters.push(resolve);
  });
}

function release(): void {
  const next = highWaiters.shift() ?? normalWaiters.shift();
  if (next) next();
  else active = false;
}

export interface MutationOptions {
  /**
   * Set false only for the reconciliation settle phase: it applies results of
   * reads it already validated against the epoch and must not invalidate
   * itself. All real mutations keep the default (true).
   */
  mutationEpoch?: boolean;
}

export async function withRiskMutation<T>(
  operation: () => Promise<T>,
  options: MutationOptions = {},
): Promise<T> {
  if (options.mutationEpoch !== false) bumpEpoch();
  await acquire("normal");
  try {
    return await operation();
  } finally {
    release();
  }
}

/** High-priority lane: cancel, close-position and flatten overtake new orders. */
export async function withPriorityMutation<T>(
  operation: () => Promise<T>,
  options: MutationOptions = {},
): Promise<T> {
  if (options.mutationEpoch !== false) bumpEpoch();
  await acquire("high");
  try {
    return await operation();
  } finally {
    release();
  }
}

/**
 * Legacy emergency helper: high lane plus a wait budget. Kept for callers that
 * explicitly want a lock-less degraded path; OrderService no longer uses it
 * (running a close outside the lock is what caused the -4509 race).
 */
export async function withEmergencyMutation<T>(
  operation: () => Promise<T>,
  maxWaitMs = EMERGENCY_MAX_WAIT_MS,
): Promise<{ result: T; waitedOut: boolean }> {
  bumpEpoch();
  if (!active) {
    active = true;
    try {
      return { result: await operation(), waitedOut: false };
    } finally {
      release();
    }
  }

  let acquired = false;
  await new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const grant = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      acquired = true;
      resolve();
    };
    highWaiters.unshift(grant);
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const index = highWaiters.indexOf(grant);
      if (index >= 0) highWaiters.splice(index, 1);
      resolve();
    }, maxWaitMs);
  });

  if (!acquired) return { result: await operation(), waitedOut: true };
  try {
    return { result: await operation(), waitedOut: false };
  } finally {
    release();
  }
}

/** Synchronous seam for event handlers that must preserve synchronous errors. */
function releaseAfter<T>(result: T | Promise<T>): T | Promise<T> {
  if (result instanceof Promise) return result.finally(release);
  release();
  return result;
}

export function withRiskMutationSync<T>(operation: () => T): T | Promise<T> {
  bumpEpoch();
  if (!active) {
    active = true;
    try {
      return releaseAfter(operation());
    } catch (error) {
      release();
      throw error;
    }
  }
  return acquire("normal").then(() => {
    try {
      return releaseAfter(operation());
    } catch (error) {
      release();
      throw error;
    }
  });
}

/** Waits for all currently queued mutation work, then holds the queue. */
export async function acquireRiskMutationDrain(): Promise<() => void> {
  await acquire("normal");
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
  };
}

export function resetMutationQueueForTests(): void {
  active = false;
  highWaiters.length = 0;
  normalWaiters.length = 0;
  mutationEpoch = 0;
}
