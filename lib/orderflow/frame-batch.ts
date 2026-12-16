/**
 * Frame coalescing for the order-flow views.
 *
 * A live aggTrade stream updates every 100 ms and a panel re-render per frame
 * would repaint dozens of rows each time. Both the tape and the delta footer
 * push trades into their model on arrival (O(1)) and flush the model into
 * React at most once per animation frame, as the chart's own overlay does.
 */
export type FrameBatcher = {
  /** Request one flush on the next animation frame (coalesced). */
  (): void;
  cancel: () => void;
};

/** Wall-clock reader that survives both the browser and a test environment. */
function monotonicNow(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

type FrameHost = {
  requestAnimationFrame?: (cb: () => void) => number;
  cancelAnimationFrame?: (handle: number) => void;
};

function frameHost(): FrameHost {
  return typeof window === "undefined" ? {} : (window as unknown as FrameHost);
}

/**
 * `minIntervalMs` caps how often the flush may run (leading and trailing): a
 * burst of updates still paints once, and a second update that lands just after
 * a paint waits for the interval instead of forcing an extra frame. The default
 * of 0 keeps the plain once-per-animation-frame behaviour.
 */
export function createFrameBatcher(flush: () => void, minIntervalMs = 0): FrameBatcher {
  let handle: number | null = null;
  let viaTimeout = false;
  let pending = false;
  let throttleTimer: ReturnType<typeof setTimeout> | null = null;
  let lastFlushAt = -Infinity;

  const run = () => {
    handle = null;
    viaTimeout = false;
    if (!pending) return;
    const wait = minIntervalMs > 0 ? minIntervalMs - (monotonicNow() - lastFlushAt) : 0;
    if (wait > 0) {
      // Too soon after the last paint: hold the update, then paint next frame.
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        if (pending) schedule();
      }, wait);
      return;
    }
    pending = false;
    lastFlushAt = monotonicNow();
    flush();
  };

  const schedule = (() => {
    pending = true;
    if (handle != null || throttleTimer != null) return;
    const host = frameHost();
    if (typeof host.requestAnimationFrame === "function") {
      handle = host.requestAnimationFrame(run);
    } else {
      // No animation frames (SSR-adjacent tests): coalesce on 16 ms instead.
      handle = setTimeout(run, 16) as unknown as number;
      viaTimeout = true;
    }
  }) as FrameBatcher;

  schedule.cancel = () => {
    pending = false;
    if (throttleTimer != null) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }
    if (handle == null) return;
    const host = frameHost();
    if (!viaTimeout && typeof host.cancelAnimationFrame === "function") {
      host.cancelAnimationFrame(handle);
    } else {
      clearTimeout(handle);
    }
    handle = null;
    viaTimeout = false;
  };

  return schedule;
}
