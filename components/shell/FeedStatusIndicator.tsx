"use client";

/**
 * FeedStatusIndicator.tsx — market-feed health dot.
 *
 * A small dot, coloured by the SAME `mawsFeed.getKlineStatus` value that
 * `lib/trading/dispatch.ts` gates order submission on, so what the user sees and
 * what blocks the order can never disagree. It leads the ticker in the top-left
 * symbol block, beside the series it describes.
 *
 * Colours are fixed, vivid status tones shared by every surface that shows feed
 * health (this dot and the topbar asset pill). Theme market tokens are too
 * close together in Muted and Gruvbox (sage vs. rose; tan vs. sienna), so a
 * tint built from them was hard to tell apart. These four stay distinct on
 * dark and light surfaces alike.
 *
 * The markup (span[role="status"] + "Market feed status: <state>" aria-label +
 * background color) is the one the e2e suite has asserted since the ChartCanvas
 * legend days.
 */

import { useEffect, useState } from "react";
import { mawsFeed } from "@/lib/maws/feed";
import { useActivePane } from "@/lib/store";
import type { Timeframe } from "@/types";

const COLORS = {
  connecting: "#94a3b8",
  live: "#22c55e",
  delayed: "#ef4444",
  reconnecting: "#f59e0b",
} as const;

export type FeedState = keyof typeof COLORS;
export type FeedHealth = { state: FeedState; label: string; color: string };

function readFeedHealth(symbol: string, timeframe: Timeframe): FeedHealth {
  // Recovery outranks the stale snapshot: the socket is already being replaced.
  if (mawsFeed.isKlineRecovering(symbol, timeframe)) {
    return { state: "reconnecting", label: "Reconnecting", color: COLORS.reconnecting };
  }
  const status = mawsFeed.getKlineStatus(symbol, timeframe);
  if (status === "live") {
    return { state: "live", label: "Live", color: COLORS.live };
  }
  if (status === "delayed") {
    return { state: "delayed", label: "Data delayed", color: COLORS.delayed };
  }
  // "idle" and "connecting" both read as Connecting: the state is shown before
  // the first frame, and color is never the only signal.
  return { state: "connecting", label: "Connecting", color: COLORS.connecting };
}

/** Shared feed-health state for surfaces that colour themselves instead of showing a dot. */
export function useFeedHealth(): FeedHealth {
  const pane = useActivePane();
  const [health, setHealth] = useState<FeedHealth>(() =>
    readFeedHealth(pane.symbol, pane.timeframe),
  );

  useEffect(() => {
    const read = () => setHealth(readFeedHealth(pane.symbol, pane.timeframe));
    read();
    // Feed freshness is polled internally (no event), so sample it once a second
    // like the topbar's own live/disabled state does.
    const id = window.setInterval(read, 1_000);
    return () => window.clearInterval(id);
  }, [pane.symbol, pane.timeframe]);

  return health;
}

export function FeedStatusIndicator({
  testId = "feed-status",
  className = "",
}: {
  /** Distinct id where a second dot (the bottom bar) lives on the same page. */
  testId?: string;
  className?: string;
} = {}) {
  const health = useFeedHealth();

  return (
    <span
      role="status"
      aria-label={`Market feed status: ${health.label}`}
      title={`Market feed status: ${health.label}`}
      data-testid={testId}
      data-feed-state={health.state}
      className={className}
      style={{
        display: "inline-block",
        width: 7,
        height: 7,
        borderRadius: "50%",
        background: health.color,
        flexShrink: 0,
        boxShadow: "0 0 0 1px rgba(0,0,0,0.2)",
      }}
    />
  );
}
