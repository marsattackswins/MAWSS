/**
 * Broker book selector (lib/selectors/broker.ts).
 *
 * Guarantees the UI renders exactly one orders/positions book at a time:
 *   - connectedBroker === "binance" AND an explicit attached profile
 *       → live book only
 *   - anything else (disconnected, stale claim, no profile)
 *       → empty book (no paper fallback)
 * There is no paper book; when disconnected the books are empty.
 */

import { describe, test, expect, beforeEach, afterEach } from "@jest/globals";
import { getBrokerBook } from "@/lib/selectors/broker";
import { useAppStore } from "@/lib/store";
import { OPTIMISTIC_EXIT_TTL_MS, useLiveStore } from "@/lib/live/store";
import type { AccountDto, OrderDto, PositionDto } from "@/lib/live/types";

const ACCOUNT: AccountDto = {
  balance: 1000,
  available: 1000,
  equity: 1000,
  margin: 0,
  unrealized: 0,
  fetchedAt: 1_700_000_000_000,
  equitySource: "exchange",
};

const liveOrder: OrderDto = {
  id: "live-order-1",
  symbol: "ETHUSDT",
  side: "sell",
  type: "limit",
  price: 2_500,
  qty: 2,
  reduceOnly: false,
  closePosition: false,
  time: 1_700_000_000_000,
};

const livePos: PositionDto = {
  id: "ETHUSDT",
  symbol: "ETHUSDT",
  side: "short",
  entry: 2_600,
  qty: 1.5,
  tp: null,
  sl: 2_800,
  leverage: 10,
  liq: 3_100,
  mark: 2_550,
  unrealized: 75,
  openedAt: 1_700_000_000_000,
};

const LIVE_SNAPSHOT = {
  orders: [liveOrder],
  positions: [livePos],
  attached: true,
  profileId: "binance-testnet" as const,
};

beforeEach(() => {
  useAppStore.setState({ connectedBroker: null });
  useLiveStore.setState({ orders: [liveOrder], positions: [livePos], optimisticExits: {} });
});

afterEach(() => {
  useAppStore.setState({ connectedBroker: null });
  useLiveStore.setState({ orders: [], positions: [], optimisticExits: {} });
});

function applyState(positions: PositionDto[]): void {
  useLiveStore.getState().applyState({ account: ACCOUNT, accountMetrics: null, positions, orders: [], fills: [] });
}

describe("getBrokerBook", () => {
  test("binance + attached profile: returns live orders/positions only", () => {
    const book = getBrokerBook({ connectedBroker: "binance" }, LIVE_SNAPSHOT);

    expect(book.orders).toHaveLength(1);
    expect(book.orders[0]).toBe(liveOrder);
    expect(book.positions).toHaveLength(1);
    expect(book.positions[0]).toBe(livePos);
  });

  test("no broker connected: returns empty orders/positions", () => {
    const book = getBrokerBook({ connectedBroker: null }, LIVE_SNAPSHOT);

    expect(book.orders).toEqual([]);
    expect(book.positions).toEqual([]);
  });

  test("binance claim without an attached runtime returns an empty book", () => {
    const book = getBrokerBook(
      { connectedBroker: "binance" },
      { orders: [liveOrder], positions: [livePos], attached: false, profileId: null },
    );

    expect(book).toEqual({ orders: [], positions: [] });
  });

  test("binance claim with no active profile returns an empty book", () => {
    const book = getBrokerBook(
      { connectedBroker: "binance" },
      { orders: [liveOrder], positions: [livePos], attached: true, profileId: null },
    );

    expect(book).toEqual({ orders: [], positions: [] });
  });

  test("returns empty books when the attached live side has nothing", () => {
    const book = getBrokerBook(
      { connectedBroker: "binance" },
      { orders: [], positions: [], attached: true, profileId: "binance-testnet" },
    );
    expect(book).toEqual({ orders: [], positions: [] });
  });

  test("disconnected never returns live items even when live is populated", () => {
    const book = getBrokerBook(
      { connectedBroker: null },
      { orders: [liveOrder], positions: [livePos], attached: false, profileId: null },
    );
    expect(book.orders).toHaveLength(0);
    expect(book.positions).toHaveLength(0);
  });
});

describe("optimistic TP/SL overlay", () => {
  test("a pending leg is overlaid on the book without mutating the source", () => {
    useLiveStore.getState().setOptimisticExit("ETHUSDT", "tp", 2_400);
    const book = getBrokerBook(
      { connectedBroker: "binance" },
      { ...LIVE_SNAPSHOT, optimisticExits: useLiveStore.getState().optimisticExits },
    );

    expect(book.positions[0].tp).toBe(2_400); // dragged leg reads as instant
    expect(book.positions[0].sl).toBe(2_800); // untouched leg stays authoritative
    expect(livePos.tp).toBeNull(); // broker value is not mutated
  });

  test("a leg is dropped once the confirmed position matches it", () => {
    useLiveStore.getState().setOptimisticExit("ETHUSDT", "tp", 2_400);
    applyState([{ ...livePos, tp: 2_400 }]);
    expect(useLiveStore.getState().optimisticExits).toEqual({});
  });

  test("an unconfirmed leg is dropped after the TTL", () => {
    useLiveStore.setState({ optimisticExits: { ETHUSDT: { tp: 2_400, at: Date.now() - OPTIMISTIC_EXIT_TTL_MS - 1 } } });
    applyState([livePos]); // broker still reports the old value
    expect(useLiveStore.getState().optimisticExits).toEqual({});
  });

  test("a leg for a closed position is dropped", () => {
    useLiveStore.getState().setOptimisticExit("ETHUSDT", "tp", 2_400);
    applyState([]); // position closed
    expect(useLiveStore.getState().optimisticExits).toEqual({});
  });
});
