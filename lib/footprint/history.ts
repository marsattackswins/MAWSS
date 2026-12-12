/**
 * Local footprint history — the closed bars a reload keeps.
 *
 * A footprint chart has no historical source: the aggregate-trade stream is
 * live-only, so before this store a reload showed a candle chart with empty
 * columns until new prints arrived. Closed bars are now kept per
 * `symbol|barSeconds` in IndexedDB and replayed on the next activation.
 *
 * Coordinate the tabs, not the data:
 *  - ONE tab writes a key at a time (Web Locks, `maws-footprint-history:<key>`),
 *    so two tabs cannot interleave a read-modify-write of the same series;
 *  - writers announce the key on a BroadcastChannel, and every other tab
 *    re-reads it, so a second tab shows the same history without its own writes.
 *
 * Best-effort by contract: no IndexedDB, no locks, a quota error or a blocked
 * database all degrade to "no history" — never to a broken chart.
 *
 * Display only: this module stores bars the engine already drew. It opens no
 * socket and holds no order state.
 */
import type { FootprintBarPayload } from "./settings";

export const HISTORY_DB = "maws-footprint-history";
export const HISTORY_STORE = "bars";
export const HISTORY_VERSION = 1;
/** Bars kept per `symbol|barSeconds` key (1m bars: ~2 days). */
export const HISTORY_LIMIT = 3000;
export const HISTORY_CHANNEL = "maws-footprint-history";
/** Rows are base-grid rows, exactly like a live payload. */
export type HistoryBar = FootprintBarPayload;

export type HistoryKey = { symbol: string; barSeconds: number };

/** One key's bar series: `symbol|barSeconds`. */
export function historyKey({ symbol, barSeconds }: HistoryKey): string {
  return `${symbol}|${Math.max(1, Math.floor(barSeconds))}`;
}

/** The Web Lock name for one key — one writer per series. */
export function historyLockName(key: string): string {
  return `maws-footprint-history:${key}`;
}

/**
 * Merge stored and incoming bars into one ascending, deduplicated series.
 *
 * A bar is keyed by its open time. The incoming bar wins when it carries at
 * least as much volume: it comes from a live model, whose count only grows. A
 * tab that restored an older copy must not wipe a fuller bar another tab just
 * wrote — that is how a second tab used to replace 180/120 with 0/0.
 */
export function mergeHistoryBars(
  stored: ReadonlyArray<HistoryBar>,
  incoming: ReadonlyArray<HistoryBar>,
  limit = HISTORY_LIMIT,
): HistoryBar[] {
  const byTime = new Map<number, HistoryBar>();
  for (const bar of stored) if (bar && Number.isFinite(bar.time)) byTime.set(bar.time, bar);
  for (const bar of incoming) {
    if (!bar || !Number.isFinite(bar.time)) continue;
    const held = byTime.get(bar.time);
    if (held && bar.buy + bar.sell < held.buy + held.sell) continue;
    byTime.set(bar.time, bar);
  }
  const out = [...byTime.values()].sort((a, b) => a.time - b.time);
  const cap = Math.max(1, Math.floor(limit));
  return out.length > cap ? out.slice(out.length - cap) : out;
}

/** The storage seam: an in-memory fake in tests, IndexedDB in the app. */
export type HistoryBackend = {
  read(key: string, limit: number): Promise<HistoryBar[]>;
  write(key: string, bars: ReadonlyArray<HistoryBar>): Promise<void>;
  prune(key: string, keepFrom: number): Promise<void>;
};

/**
 * IndexedDB backend. Every method swallows its failure: a browser that refuses
 * storage must not break a chart, it only loses history.
 */
function indexedDbBackend(): HistoryBackend | null {
  if (typeof indexedDB === "undefined") return null;
  let opened: Promise<IDBDatabase> | null = null;
  const open = (): Promise<IDBDatabase> => {
    opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(HISTORY_DB, HISTORY_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(HISTORY_STORE)) {
          const store = db.createObjectStore(HISTORY_STORE, { keyPath: ["key", "time"] });
          store.createIndex("key", "key");
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("indexeddb open failed"));
    });
    return opened;
  };
  const run = async <T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const db = await open();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(HISTORY_STORE, mode);
      const request = fn(tx.objectStore(HISTORY_STORE));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("indexeddb request failed"));
    });
  };
  return {
    async read(key, limit) {
      const records = await run<Array<{ key: string; time: number; bar: HistoryBar }>>(
        "readonly",
        (store) => store.index("key").getAll(IDBKeyRange.only(key)) as never,
      );
      return records
        .map((record) => record.bar)
        .sort((a, b) => a.time - b.time)
        .slice(-Math.max(1, limit));
    },
    async write(key, bars) {
      const db = await open();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(HISTORY_STORE, "readwrite");
        const store = tx.objectStore(HISTORY_STORE);
        for (const bar of bars) store.put({ key, time: bar.time, bar });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("indexeddb write failed"));
        tx.onabort = () => reject(tx.error ?? new Error("indexeddb write aborted"));
      });
    },
    async prune(key, keepFrom) {
      const db = await open();
      await new Promise<void>((resolve) => {
        const tx = db.transaction(HISTORY_STORE, "readwrite");
        const store = tx.objectStore(HISTORY_STORE);
        const range = IDBKeyRange.bound([key, -Infinity], [key, keepFrom], false, true);
        const cursor = store.openCursor(range);
        cursor.onsuccess = () => {
          const entry = cursor.result;
          if (!entry) return;
          store.delete(entry.primaryKey);
          entry.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      });
    },
  };
}

let backend: HistoryBackend | null | undefined;
/** The app backend, or null where the environment has no IndexedDB. */
export function historyBackend(): HistoryBackend | null {
  if (backend === undefined) backend = indexedDbBackend();
  return backend;
}

/** Replace the backend (tests). Pass `undefined` to restore the real one. */
export function setHistoryBackend(next: HistoryBackend | null | undefined): void {
  backend = next;
}

/**
 * Run `fn` while holding the key's write lock. Without the Web Locks API the
 * body runs unlocked: one tab is the common case, and a race there loses a bar
 * merge, never correctness of what is drawn.
 */
export async function withHistoryLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks?.request) return fn();
  return locks.request(historyLockName(key), fn as () => Promise<T>) as Promise<T>;
}

/** Every stored bar of one key, oldest first. Never throws. */
export async function loadFootprintHistory(
  key: string,
  limit = HISTORY_LIMIT,
): Promise<HistoryBar[]> {
  const store = historyBackend();
  if (!store) return [];
  try {
    return await store.read(key, limit);
  } catch {
    return [];
  }
}

/** Merge bars into one key's series under the key's lock, then announce it. */
export async function saveFootprintHistory(
  key: string,
  bars: ReadonlyArray<HistoryBar>,
  limit = HISTORY_LIMIT,
): Promise<HistoryBar[]> {
  const store = historyBackend();
  if (!store || bars.length === 0) return [];
  try {
    return await withHistoryLock(key, async () => {
      const stored = await store.read(key, limit);
      const merged = mergeHistoryBars(stored, bars, limit);
      await store.write(key, bars);
      if (merged.length >= limit) {
        const cutoff = merged[Math.max(0, merged.length - limit)]!.time;
        await store.prune(key, cutoff);
      }
      announceHistoryWrite(key);
      return merged;
    });
  } catch {
    return [];
  }
}

function channel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === "undefined") return null;
  try {
    return new BroadcastChannel(HISTORY_CHANNEL);
  } catch {
    return null;
  }
}

function announceHistoryWrite(key: string): void {
  const bus = channel();
  if (!bus) return;
  try {
    bus.postMessage({ key });
  } finally {
    bus.close();
  }
}

/**
 * Listen for other tabs' history writes. Returns an unsubscribe. The callback
 * gets the written key, so a tab re-reads only the series that changed.
 */
export function subscribeFootprintHistory(onWrite: (key: string) => void): () => void {
  const bus = channel();
  if (!bus) return () => {};
  bus.onmessage = (event: MessageEvent<{ key?: unknown }>) => {
    const key = event.data?.key;
    if (typeof key === "string") onWrite(key);
  };
  return () => {
    bus.onmessage = null;
    bus.close();
  };
}
