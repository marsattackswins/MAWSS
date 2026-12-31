"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { liveApi } from "@/lib/live/api";
import { useLiveStore } from "@/lib/live/store";
import { STREAM_DOWN_WARN_MS, unprotectedSymbols } from "@/lib/trading/fast-safety";

/**
 * Fast-path safety rule: if the user-data stream has been down for more than
 * 10 s while a position is open, show a visible warning and re-fetch positions
 * from REST immediately (and every 10 s while the stream stays down).
 */
export { STREAM_DOWN_WARN_MS, unprotectedSymbols };

export function StreamSafetyBanner() {
  const fast = useLiveStore((s) => s.fastExecution);
  const stream = useLiveStore((s) => s.stream);
  const hasPosition = useLiveStore((s) => s.positions.length > 0);
  const positions = useLiveStore((s) => s.positions);
  const syncWarning = useLiveStore((s) => s.syncWarning);
  const unprotected = useMemo(() => unprotectedSymbols(positions), [positions]);
  const [warn, setWarn] = useState(false);
  const downSinceRef = useRef<number | null>(null);
  const warnedRef = useRef(false);

  useEffect(() => {
    if (!fast) {
      setWarn(false);
      return;
    }
    const down = stream != null && stream.connected === false;
    if (!down || !hasPosition) {
      downSinceRef.current = null;
      warnedRef.current = false;
      setWarn(false);
      return;
    }
    if (downSinceRef.current == null) downSinceRef.current = Date.now();
    const remaining = warnedRef.current
      ? 0
      : Math.max(0, STREAM_DOWN_WARN_MS - (Date.now() - (downSinceRef.current ?? Date.now())));
    const trigger = () => {
      warnedRef.current = true;
      setWarn(true);
      void liveApi
        .resyncFast()
        .then((res) => {
          if (res?.state) useLiveStore.getState().applyFastState({ state: res.state, trade: res.trade });
        })
        .catch(() => undefined);
    };
    if (remaining === 0) trigger();
    const timer = window.setInterval(() => {
      if (warnedRef.current || Date.now() - (downSinceRef.current ?? Date.now()) >= STREAM_DOWN_WARN_MS) trigger();
    }, Math.max(250, remaining === 0 ? STREAM_DOWN_WARN_MS : remaining));
    return () => window.clearInterval(timer);
  }, [fast, stream, hasPosition]);

  const showUnprotected = fast && unprotected.length > 0;
  const showSyncWarning = fast && syncWarning.length > 0;
  if (!warn && !showUnprotected && !showSyncWarning) return null;
  return (
    <>
      {showSyncWarning && (
        <div
          role="alert"
          data-testid="state-sync-warning"
          className="fixed left-1/2 top-[6.5rem] z-[99] -translate-x-1/2 rounded-[6px] border border-[var(--app-warn)] bg-[var(--app-warn)]/15 px-4 py-2 text-[length:var(--app-fs-12)] font-semibold text-[var(--app-warn)] shadow-(--app-shadow-menu)"
        >
          SYNC WARNING: {syncWarning.join(", ")} state differs from the exchange for more than 3 s. Refreshing from the exchange.
        </div>
      )}
      {showUnprotected && (
        <div
          role="alert"
          data-testid="unprotected-banner"
          className="fixed left-1/2 top-10 z-[99] -translate-x-1/2 rounded-[6px] border border-[var(--app-down)] bg-[var(--app-down)]/15 px-4 py-2 text-[length:var(--app-fs-12)] font-semibold text-[var(--app-down)] shadow-(--app-shadow-menu)"
        >
          UNPROTECTED: {unprotected.join(", ")} has no stop loss. Drag the SL handle on the chart to add one.
        </div>
      )}
      {warn && (
        <div
          role="alert"
          data-testid="stream-down-warning"
          className="fixed left-1/2 top-24 z-[99] -translate-x-1/2 rounded-[6px] border border-[var(--app-warn)] bg-[var(--app-warn)]/15 px-4 py-2 text-[length:var(--app-fs-12)] font-semibold text-[var(--app-warn)] shadow-(--app-shadow-menu)"
        >
          Warning: user-data stream down for more than 10 s with an open position. Positions are re-fetched from REST.
        </div>
      )}
    </>
  );
}
