/**
 * Broker book selection: one source of truth for which orders/positions the
 * UI renders. Only `connectedBroker === "binance"` shows the live book;
 * in all other states (disconnected) the books are empty — there is no
 * paper book to fall back to.
 */

import { useAppStore, type Store } from "@/lib/store";
import { useLiveStore, type OptimisticExit } from "@/lib/live/store";
import type { OrderDto, PositionDto } from "@/lib/live/types";
import type { ChartOrder, ChartPosition } from "@/types";

/** Chart-compatible position; live DTOs additionally carry mark/unrealized/notional/margin and PnL-freshness fields. */
export type BookPosition = ChartPosition & Partial<Pick<PositionDto, "mark" | "unrealized" | "notional" | "marginType" | "isolatedMargin" | "isolatedWallet" | "markAgeMs" | "markPriceStale">>;

export interface BrokerBook {
  orders: ChartOrder[];
  positions: BookPosition[];
}

/** Empty book returned when no live broker is connected. */
const EMPTY_BOOK: BrokerBook = { orders: [], positions: [] };

/**
 * Overlays local optimistic TP/SL legs onto the broker positions so a drag
 * reads as instant while the request is in flight. The overlay entry is dropped
 * (in the store) once the confirmed position matches it, so this is purely
 * presentational and always converges to the broker's truth.
 */
export function applyOptimisticExits(
  positions: BookPosition[],
  exits?: Record<string, OptimisticExit>,
): BookPosition[] {
  if (!exits || Object.keys(exits).length === 0) return positions;
  return positions.map((p) => {
    const exit = exits[p.symbol];
    if (!exit || (exit.tp === undefined && exit.sl === undefined)) return p;
    return {
      ...p,
      tp: exit.tp !== undefined ? exit.tp : p.tp,
      sl: exit.sl !== undefined ? exit.sl : p.sl,
    };
  });
}

/**
 * Pure selector over a combined store snapshot. Live book is returned
 * when (and only when) the binance broker is the connected one.
 * Returns an empty book when disconnected — there is no fallback paper book.
 */
export function getBrokerBook(
  app: Pick<Store, "connectedBroker">,
  live: Pick<ReturnType<typeof useLiveStore.getState>, "orders" | "positions" | "attached" | "profileId"> & {
    optimisticExits?: Record<string, OptimisticExit>;
  },
): BrokerBook {
  if (app.connectedBroker === "binance" && live.attached && live.profileId !== null) {
    return {
      orders: live.orders as ChartOrder[],
      positions: applyOptimisticExits(live.positions as BookPosition[], live.optimisticExits),
    };
  }
  return EMPTY_BOOK;
}

/** Reactive variant for React components (subscribes to both stores). */
export function useBrokerBook(): BrokerBook {
  const connectedBroker = useAppStore((s) => s.connectedBroker);
  const liveOrders = useLiveStore((s) => s.orders);
  const livePositions = useLiveStore((s) => s.positions);
  const attached = useLiveStore((s) => s.attached);
  const profileId = useLiveStore((s) => s.profileId);
  const optimisticExits = useLiveStore((s) => s.optimisticExits);
  return getBrokerBook({ connectedBroker }, { orders: liveOrders, positions: livePositions, attached, profileId, optimisticExits });
}

export type { OrderDto, PositionDto };
