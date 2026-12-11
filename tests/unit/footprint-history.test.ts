import { afterEach, describe, expect, test } from "@jest/globals";
import {
  HISTORY_LIMIT,
  historyKey,
  historyLockName,
  loadFootprintHistory,
  mergeHistoryBars,
  saveFootprintHistory,
  setHistoryBackend,
  subscribeFootprintHistory,
  withHistoryLock,
  type HistoryBackend,
  type HistoryBar,
} from "@/lib/footprint/history";

/**
 * Local history: the merge rule, the one-writer lock, and the storage seam.
 *
 * jsdom has no IndexedDB, so the backend is injected. That is the same seam the
 * app uses — the IndexedDB implementation is one `HistoryBackend` and nothing
 * else in the module knows which one it holds.
 */
function bar(time: number, buy = 1, sell = 1): HistoryBar {
  return { time, rows: [[time, buy, sell]], buy, sell, volume: buy + sell, coverage: 1, partial: false };
}

function memoryBackend(): HistoryBackend & { writes: number; prunes: number } {
  const store = new Map<string, HistoryBar[]>();
  const backend = {
    writes: 0,
    prunes: 0,
    async read(key: string) {
      return [...(store.get(key) ?? [])];
    },
    async write(key: string, bars: ReadonlyArray<HistoryBar>) {
      backend.writes += 1;
      const byTime = new Map((store.get(key) ?? []).map((entry) => [entry.time, entry]));
      for (const entry of bars) byTime.set(entry.time, entry);
      store.set(
        key,
        [...byTime.values()].sort((a, b) => a.time - b.time),
      );
    },
    async prune(key: string, keepFrom: number) {
      backend.prunes += 1;
      store.set(key, (store.get(key) ?? []).filter((entry) => entry.time >= keepFrom));
    },
  };
  return backend;
}

afterEach(() => {
  setHistoryBackend(undefined);
  delete (navigator as unknown as { locks?: unknown }).locks;
});

describe("history key", () => {
  test("is one series per symbol and bar interval", () => {
    expect(historyKey({ symbol: "BTCUSDT", barSeconds: 60 })).toBe("BTCUSDT|60");
    expect(historyKey({ symbol: "BTCUSDT", barSeconds: 300 })).not.toBe(
      historyKey({ symbol: "BTCUSDT", barSeconds: 60 }),
    );
    expect(historyLockName("BTCUSDT|60")).toBe("maws-footprint-history:BTCUSDT|60");
  });
});

describe("mergeHistoryBars", () => {
  test("orders by open time and lets the incoming bar win", () => {
    const merged = mergeHistoryBars([bar(120), bar(60, 1, 1)], [bar(60, 5, 5), bar(180)]);
    expect(merged.map((entry) => entry.time)).toEqual([60, 120, 180]);
    expect(merged[0]).toMatchObject({ buy: 5, sell: 5 });
  });

  test("keeps only the newest `limit` bars", () => {
    const stored = Array.from({ length: 10 }, (_, i) => bar(i));
    const merged = mergeHistoryBars(stored, [], 4);
    expect(merged.map((entry) => entry.time)).toEqual([6, 7, 8, 9]);
  });

  test("ignores malformed entries instead of failing the merge", () => {
    const merged = mergeHistoryBars([bar(1), null as unknown as HistoryBar], []);
    expect(merged).toHaveLength(1);
  });
});

describe("saveFootprintHistory", () => {
  test("writes under the series' Web Lock, merges, and prunes at the cap", async () => {
    const backend = memoryBackend();
    setHistoryBackend(backend);
    const held: string[] = [];
    (navigator as unknown as { locks: unknown }).locks = {
      request: async (name: string, fn: () => Promise<unknown>) => {
        held.push(name);
        return fn();
      },
    };

    const key = historyKey({ symbol: "BTCUSDT", barSeconds: 60 });
    await saveFootprintHistory(key, [bar(60), bar(120)]);
    await saveFootprintHistory(key, [bar(120, 9, 9), bar(180)]);

    expect(held).toEqual([historyLockName(key), historyLockName(key)]);
    expect(backend.writes).toBe(2);
    const stored = await loadFootprintHistory(key);
    expect(stored.map((entry) => entry.time)).toEqual([60, 120, 180]);
    expect(stored[1]).toMatchObject({ buy: 9, sell: 9 });
  });

  test("without the Web Locks API the write still lands (one-tab case)", async () => {
    const backend = memoryBackend();
    setHistoryBackend(backend);
    await saveFootprintHistory(historyKey({ symbol: "ETHUSDT", barSeconds: 60 }), [bar(60)]);
    expect(backend.writes).toBe(1);
    expect(await loadFootprintHistory(historyKey({ symbol: "ETHUSDT", barSeconds: 60 }))).toHaveLength(
      1,
    );
  });

  test("a failing backend degrades to no history, never a throw", async () => {
    setHistoryBackend({
      read: async () => {
        throw new Error("quota");
      },
      write: async () => {
        throw new Error("quota");
      },
      prune: async () => {},
    });
    await expect(
      saveFootprintHistory(historyKey({ symbol: "BTCUSDT", barSeconds: 60 }), [bar(60)]),
    ).resolves.toEqual([]);
    await expect(loadFootprintHistory(historyKey({ symbol: "BTCUSDT", barSeconds: 60 }))).resolves.toEqual(
      [],
    );
  });

  test("nothing is written for an empty batch", async () => {
    const backend = memoryBackend();
    setHistoryBackend(backend);
    await saveFootprintHistory(historyKey({ symbol: "BTCUSDT", barSeconds: 60 }), []);
    expect(backend.writes).toBe(0);
  });

  test("prunes once a series reaches its cap", async () => {
    const backend = memoryBackend();
    setHistoryBackend(backend);
    const key = historyKey({ symbol: "BTCUSDT", barSeconds: 60 });
    await saveFootprintHistory(key, Array.from({ length: HISTORY_LIMIT + 5 }, (_, i) => bar(i)));
    expect(backend.prunes).toBe(1);
    const stored = await loadFootprintHistory(key);
    expect(stored).toHaveLength(HISTORY_LIMIT);
    expect(stored[0]!.time).toBeGreaterThan(0);
  });
});

describe("cross-tab coordination", () => {
  test("withHistoryLock runs the body and returns its value", async () => {
    await expect(withHistoryLock("k", async () => 42)).resolves.toBe(42);
  });

  test("subscribing without BroadcastChannel is a no-op, not a crash", () => {
    const unsubscribe = subscribeFootprintHistory(() => {});
    expect(typeof unsubscribe).toBe("function");
    expect(() => unsubscribe()).not.toThrow();
  });
});
