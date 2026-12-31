"use client";

import { useSyncExternalStore } from "react";

import { useLiveStore } from "@/lib/live/store";
import { fastLatencySamples, subscribeFastLatency, type FastLatencySample } from "@/lib/trading/fast-latency";

const EMPTY: FastLatencySample[] = [];

/** Small fast-path latency overlay: click -> sent -> ack -> UI in ms. */
export function FastDebugOverlay() {
  const fast = useLiveStore((s) => s.fastExecution);
  const caps = useLiveStore((s) => s.riskCaps);
  const samples = useSyncExternalStore(subscribeFastLatency, fastLatencySamples, () => EMPTY);
  if (!fast) return null;
  const last = samples.slice(-6).reverse();
  const okCount = samples.filter((s) => s.ok).length;
  const fmt = (v: number | null) => (v == null ? "—" : `${Math.round(v)}ms`);
  return (
    <div
      data-testid="fast-latency-overlay"
      className="fixed bottom-2 left-2 z-[95] w-[330px] rounded-[6px] border border-(--app-border) bg-(--app-elevated)/95 p-2 text-[length:var(--app-fs-10)] text-(--app-text) shadow-(--app-shadow-menu)"
    >
      <div className="mb-1 flex items-center justify-between font-semibold">
        <span>Fast orders · click → sent → ack → UI</span>
        <span className="tabular-nums text-(--app-muted)">
          {okCount}/{samples.length} ok
        </span>
      </div>
      {caps ? (
        <div data-testid="fast-risk-caps" className="mb-1 flex flex-wrap gap-x-2 border-b border-(--app-border) pb-1 text-[length:var(--app-fs-10)] text-(--app-muted)">
          <span>caps:</span>
          <span>order≤${caps.maxOrderNotionalUsd}</span>
          <span>gross≤${caps.maxGrossExposureUsd}</span>
          <span>pos≤{caps.maxOpenPositions}</span>
          <span>loss≤{caps.dailyLossPct}%</span>
        </div>
      ) : null}
      {last.length === 0 ? (
        <div className="text-(--app-muted)">No fast orders yet.</div>
      ) : (
        <div className="space-y-0.5 font-mono tabular-nums">
          {last.map((s) => (
            <div key={`${s.clientOrderId}-${s.at}`} className="flex items-center justify-between gap-2">
              <span className={s.ok ? "text-[var(--app-up)]" : "text-[var(--app-down)]"}>
                {s.ok ? "OK" : "ERR"} {s.symbol} {s.side} {s.type}
              </span>
              <span>
                {fmt(s.clickToSentMs)} / {fmt(s.sentToAckMs)} / {fmt(s.ackToUiMs)}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
