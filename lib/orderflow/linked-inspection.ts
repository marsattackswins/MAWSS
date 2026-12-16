/** Shared selection for linking order-flow rows to the active chart. */
export type LinkedInspection = {
  paneId: string;
  symbol: string;
  timeMs: number;
  price: number;
  source: "trade" | "liquidation" | "dom";
  id: string;
  side: "buy" | "sell" | "long" | "short" | "price";
  detail: string;
  quantity?: number;
  unit?: string;
  notionalUsd?: number;
  bidUsd?: number;
  askUsd?: number;
  volumeUsd?: number;
  /** Tape: trade above the rolling 95th percentile. */
  big?: boolean;
  /** DOM: aggressive sells, aggressive buys and net pull/stack at this price. */
  soldUsd?: number;
  boughtUsd?: number;
  pullStackUsd?: number;
  /** DOM: price is the point of control. */
  isPoc?: boolean;
  /** True when the row was clicked (kept after the pointer leaves). Hover previews are not pinned. */
  pinned?: boolean;
} | null;

let current: LinkedInspection = null;
const listeners = new Set<() => void>();

export function getLinkedInspection(): LinkedInspection {
  return current;
}

export function subscribeLinkedInspection(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setLinkedInspection(next: LinkedInspection): void {
  if (
    current?.paneId === next?.paneId &&
    current?.symbol === next?.symbol &&
    current?.timeMs === next?.timeMs &&
    current?.price === next?.price &&
    current?.source === next?.source &&
    current?.id === next?.id &&
    current?.side === next?.side &&
    current?.detail === next?.detail &&
    current?.quantity === next?.quantity &&
    current?.unit === next?.unit &&
    current?.notionalUsd === next?.notionalUsd &&
    current?.bidUsd === next?.bidUsd &&
    current?.askUsd === next?.askUsd &&
    current?.volumeUsd === next?.volumeUsd &&
    Boolean(current?.big) === Boolean(next?.big) &&
    current?.soldUsd === next?.soldUsd &&
    current?.boughtUsd === next?.boughtUsd &&
    current?.pullStackUsd === next?.pullStackUsd &&
    Boolean(current?.isPoc) === Boolean(next?.isPoc) &&
    Boolean(current?.pinned) === Boolean(next?.pinned)
  ) return;
  current = next;
  for (const listener of listeners) listener();
}
