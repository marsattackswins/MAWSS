"use client";

/**
 * Fast-path latency samples for the debug overlay and the browser stress run.
 * clickAt -> sentAt (request leaves the browser) -> ackAt (response received)
 * -> uiAt (state applied to the store).
 */
export interface FastLatencySample {
  clientOrderId: string;
  symbol: string;
  side: string;
  type: string;
  ok: boolean;
  error?: string;
  clickToSentMs: number | null;
  sentToAckMs: number | null;
  ackToUiMs: number | null;
  clickToUiMs: number | null;
  at: number;
}

const MAX_SAMPLES = 40;
let samples: FastLatencySample[] = [];
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

export function recordFastLatency(sample: FastLatencySample): void {
  samples = [...samples.slice(-(MAX_SAMPLES - 1)), sample];
  emit();
}

export function fastLatencySamples(): FastLatencySample[] {
  return samples;
}

export function subscribeFastLatency(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function clearFastLatencyForTests(): void {
  samples = [];
  emit();
}

/** Server-measurable boundaries sent alongside the POST for the overlay. */
export function perfNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}
