/**
 * Client-side 12-hour persistence for Binance USDⓈ-M liquidations.
 *
 * Binance deprecated its public historical force-order REST endpoint and
 * stopped publishing USDS-M `liquidationSnapshot` archives, so the browser
 * collects all-market force-orders via `!forceOrder@arr` while the order-flow
 * panel is open and persists them in IndexedDB across symbol switches and
 * page reloads.
 */
import type { Liquidation } from "./liquidation";
import { LIQUIDATION_MAX_WINDOW_MS } from "./liquidation-model";

export const LIQUIDATION_DB_NAME = "maws-orderflow-liquidations";
export const LIQUIDATION_DB_VERSION = 1;
export const COLLECTOR_GAP_TOLERANCE_MS = 90_000;
export const FLUSH_INTERVAL_MS = 500;
export const FLUSH_BATCH_SIZE = 50;
export const HEARTBEAT_INTERVAL_MS = 15_000;
export const PRUNE_INTERVAL_MS = 5 * 60 * 1_000;

export type StoredLiquidation = Liquidation & { symbol: string };

export type CollectorMeta = {
  key: "collector";
  firstObservedAt: number;
  continuousSince: number;
  lastActiveAt: number;
};

export type LiquidationBackfill = {
  events: Liquidation[];
  trackingStartedAt: number;
};

export interface LiquidationBackend {
  loadSymbol(symbol: string, sinceMs: number): Promise<Liquidation[]>;
  putEvents(events: readonly StoredLiquidation[]): Promise<void>;
  pruneOlderThan(cutoffMs: number): Promise<void>;
  getMeta(): Promise<CollectorMeta | null>;
  putMeta(meta: CollectorMeta): Promise<void>;
}

/**
 * Compute session continuity metadata. Short reloads within the gap tolerance
 * preserve `continuousSince`; longer offline gaps restart `continuousSince` so
 * incomplete windows still show `*` honestly while keeping retained 24h rows.
 */
export function nextCollectorMeta(prev: CollectorMeta | null, now: number): CollectorMeta {
  if (!prev) {
    return {
      key: "collector",
      firstObservedAt: now,
      continuousSince: now,
      lastActiveAt: now,
    };
  }
  const retentionFloor = Math.max(0, now - LIQUIDATION_MAX_WINDOW_MS);
  const firstObservedAt = Math.max(retentionFloor, Math.min(now, prev.firstObservedAt));
  const continuous = now - prev.lastActiveAt <= COLLECTOR_GAP_TOLERANCE_MS;
  const continuousSince = continuous
    ? Math.max(retentionFloor, Math.min(now, prev.continuousSince))
    : now;
  return {
    key: "collector",
    firstObservedAt,
    continuousSince,
    lastActiveAt: now,
  };
}

function toLiquidation(record: StoredLiquidation): Liquidation {
  return {
    id: record.id,
    timeMs: record.timeMs,
    price: record.price,
    qty: record.qty,
    side: record.side,
  };
}

function requestPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionPromise(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function openIndexedDb(): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(LIQUIDATION_DB_NAME, LIQUIDATION_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("events")) {
        const events = db.createObjectStore("events", { keyPath: "id" });
        events.createIndex("by_symbol_time", ["symbol", "timeMs"], { unique: false });
        events.createIndex("by_time", "timeMs", { unique: false });
      }
      if (!db.objectStoreNames.contains("meta")) {
        db.createObjectStore("meta", { keyPath: "key" });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => reject(request.error ?? new Error("Failed to open IndexedDB"));
    request.onblocked = () => reject(new Error("IndexedDB open blocked"));
  });
}

/** IndexedDB-backed 24-hour liquidation storage; returns null outside browsers. */
export function createIndexedDbBackend(): LiquidationBackend | null {
  if (typeof indexedDB === "undefined") return null;
  let dbPromise: Promise<IDBDatabase> | null = null;
  const db = (): Promise<IDBDatabase> => {
    if (!dbPromise) {
      dbPromise = openIndexedDb().catch((err) => {
        dbPromise = null;
        throw err;
      });
    }
    return dbPromise;
  };

  return {
    async loadSymbol(symbol, sinceMs) {
      const conn = await db();
      const tx = conn.transaction("events", "readonly");
      const index = tx.objectStore("events").index("by_symbol_time");
      const range = IDBKeyRange.bound([symbol, sinceMs], [symbol, Number.MAX_SAFE_INTEGER]);
      const rows = (await requestPromise(index.getAll(range))) as StoredLiquidation[];
      return rows.map(toLiquidation);
    },
    async putEvents(events) {
      if (events.length === 0) return;
      const conn = await db();
      const tx = conn.transaction("events", "readwrite");
      const store = tx.objectStore("events");
      for (const event of events) store.put(event);
      await transactionPromise(tx);
    },
    async pruneOlderThan(cutoffMs) {
      const conn = await db();
      const tx = conn.transaction("events", "readwrite");
      const index = tx.objectStore("events").index("by_time");
      const range = IDBKeyRange.upperBound(cutoffMs, true);
      await new Promise<void>((resolve, reject) => {
        const cursorReq = index.openCursor(range);
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) return;
          cursor.delete();
          cursor.continue();
        };
        cursorReq.onerror = () => reject(cursorReq.error ?? new Error("Prune cursor failed"));
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("Prune transaction failed"));
        tx.onabort = () => reject(tx.error ?? new Error("Prune transaction aborted"));
      });
    },
    async getMeta() {
      const conn = await db();
      const tx = conn.transaction("meta", "readonly");
      const result = await requestPromise(tx.objectStore("meta").get("collector"));
      return (result as CollectorMeta | undefined) ?? null;
    },
    async putMeta(meta) {
      const conn = await db();
      const tx = conn.transaction("meta", "readwrite");
      tx.objectStore("meta").put(meta);
      await transactionPromise(tx);
    },
  };
}

export class LiquidationPersistence {
  private pending: StoredLiquidation[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private sessionMeta: CollectorMeta | null = null;
  private metaPromise: Promise<CollectorMeta> | null = null;
  private flushChain: Promise<void> = Promise.resolve();
  private sessionEpoch = 0;
  private active = false;

  constructor(
    private readonly backend: LiquidationBackend | null = createIndexedDbBackend(),
    private readonly now: () => number = () => Date.now(),
  ) {}

  enqueue(symbol: string, liquidation: Liquidation): void {
    if (!this.backend) return;
    this.pending.push({ ...liquidation, symbol });
    if (this.pending.length >= FLUSH_BATCH_SIZE) {
      void this.flush();
      return;
    }
    if (this.flushTimer == null) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        void this.flush();
      }, FLUSH_INTERVAL_MS);
    }
  }

  async flush(): Promise<void> {
    if (this.flushTimer != null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.backend || this.pending.length === 0) return this.flushChain;
    const batch = this.pending.splice(0, this.pending.length);
    const backend = this.backend;
    this.flushChain = this.flushChain
      .then(() => backend.putEvents(batch))
      .catch(() => {
        /* best-effort persistence; never break live order flow */
      });
    return this.flushChain;
  }

  async ensureSessionMeta(): Promise<CollectorMeta> {
    const now = this.now();
    if (this.sessionMeta) return this.sessionMeta;
    if (this.metaPromise) return this.metaPromise;
    if (!this.backend) {
      this.sessionMeta = nextCollectorMeta(null, now);
      return this.sessionMeta;
    }
    const backend = this.backend;
    this.metaPromise = backend
      .getMeta()
      .then(async (prev) => {
        const next = nextCollectorMeta(prev, this.now());
        this.sessionMeta = next;
        await backend.putMeta(next);
        return next;
      })
      .catch(() => {
        const fallback = nextCollectorMeta(null, this.now());
        this.sessionMeta = fallback;
        return fallback;
      })
      .finally(() => {
        this.metaPromise = null;
      });
    return this.metaPromise;
  }

  async loadSymbol(symbol: string): Promise<LiquidationBackfill> {
    const now = this.now();
    const meta = await this.ensureSessionMeta();
    if (!this.backend) {
      return { events: [], trackingStartedAt: meta.continuousSince };
    }
    await this.flush();
    const cutoff = now - LIQUIDATION_MAX_WINDOW_MS;
    try {
      const stored = await this.backend.loadSymbol(symbol, cutoff);
      const pendingForSymbol = this.pending
        .filter((row) => row.symbol === symbol && row.timeMs >= cutoff)
        .map(toLiquidation);
      return {
        events: pendingForSymbol.length > 0 ? [...stored, ...pendingForSymbol] : stored,
        trackingStartedAt: meta.continuousSince,
      };
    } catch {
      return { events: [], trackingStartedAt: meta.continuousSince };
    }
  }

  async startSession(): Promise<void> {
    const epoch = (this.sessionEpoch += 1);
    this.active = true;
    await this.ensureSessionMeta();
    if (!this.active || this.sessionEpoch !== epoch || !this.backend) return;
    void this.pruneExpired();
    if (this.heartbeatTimer == null) {
      this.heartbeatTimer = setInterval(() => {
        void this.touchHeartbeat();
      }, HEARTBEAT_INTERVAL_MS);
    }
    if (this.pruneTimer == null) {
      this.pruneTimer = setInterval(() => {
        void this.pruneExpired();
      }, PRUNE_INTERVAL_MS);
    }
  }

  async stopSession(): Promise<void> {
    this.active = false;
    const epoch = (this.sessionEpoch += 1);
    if (this.heartbeatTimer != null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pruneTimer != null) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    await this.flush();
    if (this.sessionEpoch !== epoch) return;
    await this.touchHeartbeat();
    if (this.sessionEpoch !== epoch) return;
    this.sessionMeta = null;
  }

  private async touchHeartbeat(): Promise<void> {
    if (!this.backend || !this.sessionMeta) return;
    const updated: CollectorMeta = {
      ...this.sessionMeta,
      lastActiveAt: this.now(),
    };
    this.sessionMeta = updated;
    try {
      await this.backend.putMeta(updated);
    } catch {
      /* best-effort heartbeat */
    }
  }

  private async pruneExpired(): Promise<void> {
    if (!this.backend) return;
    try {
      await this.backend.pruneOlderThan(this.now() - LIQUIDATION_MAX_WINDOW_MS);
    } catch {
      /* best-effort pruning */
    }
  }
}

export const liquidationStore = new LiquidationPersistence();
