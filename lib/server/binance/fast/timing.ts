import "server-only";

import { log } from "../../log/logger";
import { publishLive } from "../sse";

/**
 * Fast connect milestones, measured from the click (server-side entry) to each
 * stage. Published as SSE `fast-timing` frames for measurement and logs.
 */
export interface FastConnectTimingView {
  profileId: string | null;
  generation: number;
  startedAt: number;
  marks: Record<string, number>;
  durations: Record<string, number>;
}

let current: FastConnectTimingView | null = null;

function durations(startedAt: number, marks: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [name, at] of Object.entries(marks)) out[name] = at - startedAt;
  return out;
}

export function beginFastConnect(profileId: string | null, startedAt = Date.now()): void {
  current = {
    profileId,
    generation: 0,
    startedAt,
    marks: { click: startedAt },
    durations: { click: 0 },
  };
}

export function setFastConnectGeneration(generation: number): void {
  if (current) current.generation = generation;
}

/** Records the first time a milestone is reached. */
export function markFastConnect(name: string, at = Date.now()): void {
  if (!current || current.marks[name] !== undefined) return;
  current.marks[name] = at;
  current.durations = durations(current.startedAt, current.marks);
  const sinceClickMs = at - current.startedAt;
  publishLive("fast-timing", {
    profileId: current.profileId,
    generation: current.generation,
    mark: name,
    at,
    sinceClickMs,
  });
  log.info("fast connect mark", { mark: name, sinceClickMs, profile: current.profileId });
}

export function fastConnectTiming(): FastConnectTimingView | null {
  if (!current) return null;
  return {
    profileId: current.profileId,
    generation: current.generation,
    startedAt: current.startedAt,
    marks: { ...current.marks },
    durations: { ...current.durations },
  };
}

export function resetFastConnectTimingForTests(): void {
  current = null;
}
