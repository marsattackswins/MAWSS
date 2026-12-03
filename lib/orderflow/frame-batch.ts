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

type FrameHost = {
  requestAnimationFrame?: (cb: () => void) => number;
  cancelAnimationFrame?: (handle: number) => void;
};

function frameHost(): FrameHost {
  return typeof window === "undefined" ? {} : (window as unknown as FrameHost);
}

export function createFrameBatcher(flush: () => void): FrameBatcher {
  let handle: number | null = null;
  let viaTimeout = false;
  let pending = false;

  const run = () => {
    handle = null;
    viaTimeout = false;
    if (!pending) return;
    pending = false;
    flush();
  };

  const schedule = (() => {
    pending = true;
    if (handle != null) return;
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
