import "server-only";

import type Database from "better-sqlite3";

type MigrationUp = string[] | ((db: Database.Database) => void);

interface Migration {
  version: number;
  name: string;
  up: MigrationUp;
}

/**
 * Schema history is tracked in `user_version`. Migrations are append-only;
 * never edit a shipped migration, append a new one instead.
 */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "M0001 sessions, audit, runtime flags, order intents",
    up: [
      `CREATE TABLE IF NOT EXISTS sessions (
         session_hash TEXT PRIMARY KEY,
         csrf_token TEXT NOT NULL,
         created_at INTEGER NOT NULL,
         expires_at INTEGER NOT NULL,
         last_seen_at INTEGER NOT NULL,
         revoked_at INTEGER,
         user_agent TEXT
       )`,
      `CREATE TABLE IF NOT EXISTS audit_log (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         ts INTEGER NOT NULL,
         actor TEXT NOT NULL,
         action TEXT NOT NULL,
         detail TEXT NOT NULL,
         ip TEXT
       )`,
      `CREATE TABLE IF NOT EXISTS runtime_config (
         key TEXT PRIMARY KEY,
         value TEXT NOT NULL,
         updated_at INTEGER NOT NULL
       )`,
      `CREATE TABLE IF NOT EXISTS order_intents (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         client_order_id TEXT UNIQUE NOT NULL,
         client_algo_id TEXT UNIQUE,
         kind TEXT NOT NULL,
         symbol TEXT NOT NULL,
         side TEXT NOT NULL,
         type TEXT NOT NULL,
         qty TEXT NOT NULL,
         price TEXT,
         stop_price TEXT,
         reduce_only INTEGER NOT NULL DEFAULT 0,
         status TEXT NOT NULL,
         exchange_order_id TEXT,
         last_state TEXT,
         created_at INTEGER NOT NULL,
         updated_at INTEGER NOT NULL
       )`,
      `CREATE INDEX IF NOT EXISTS idx_intents_status ON order_intents(status)`,
    ],
  },
  {
    version: 2,
    name: "M0002 exchange metadata cache",
    up: [
      `CREATE TABLE IF NOT EXISTS exchange_symbol_filters (
         symbol TEXT PRIMARY KEY,
         status TEXT NOT NULL,
         base_asset TEXT NOT NULL,
         quote_asset TEXT NOT NULL,
         filters TEXT NOT NULL,
         updated_at INTEGER NOT NULL
       )`,
      `CREATE TABLE IF NOT EXISTS exchange_leverage_brackets (
         symbol TEXT PRIMARY KEY,
         brackets TEXT NOT NULL,
         updated_at INTEGER NOT NULL
       )`,
      `CREATE TABLE IF NOT EXISTS exchange_clock (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         offset_ms INTEGER NOT NULL,
         rtt_ms INTEGER NOT NULL,
         samples INTEGER NOT NULL,
         updated_at INTEGER NOT NULL
       )`,
    ],
  },
  {
    version: 3,
    name: "M0003 events, reconciliation, stream lease, fills",
    up: [
      `CREATE TABLE IF NOT EXISTS order_events (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         ts INTEGER NOT NULL,
         event_time INTEGER,
         source TEXT NOT NULL,
         event_type TEXT NOT NULL,
         exchange_order_id TEXT,
         client_order_id TEXT,
         symbol TEXT,
         payload TEXT NOT NULL,
         processed INTEGER NOT NULL DEFAULT 0
       )`,
      `CREATE INDEX IF NOT EXISTS idx_events_client ON order_events(client_order_id)`,
      `CREATE TABLE IF NOT EXISTS reconciliation_runs (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         started_at INTEGER NOT NULL,
         finished_at INTEGER,
         trigger TEXT NOT NULL,
         result TEXT,
         details TEXT
       )`,
      `CREATE TABLE IF NOT EXISTS stream_owner_lease (
         lease_key TEXT PRIMARY KEY,
         owner TEXT NOT NULL,
         acquired_at INTEGER NOT NULL,
         expires_at INTEGER NOT NULL
       )`,
      `CREATE TABLE IF NOT EXISTS fills_log (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         ts INTEGER NOT NULL,
         exchange_order_id TEXT,
         client_order_id TEXT,
         symbol TEXT NOT NULL,
         side TEXT NOT NULL,
         qty TEXT NOT NULL,
         price TEXT NOT NULL,
         fee TEXT,
         fee_asset TEXT,
         realized_pnl TEXT,
         source TEXT NOT NULL
       )`,
    ],
  },
  {
    version: 4,
    name: "M0004 shadow event logger",
    up: [
      `CREATE TABLE IF NOT EXISTS shadow_events (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         ts INTEGER NOT NULL,
         event_time INTEGER,
         event_type TEXT NOT NULL,
         symbol TEXT,
         side TEXT,
         qty TEXT,
         price TEXT,
         realized_pnl TEXT,
         client_order_id TEXT,
         exchange_order_id TEXT,
         payload TEXT NOT NULL
       )`,
      `CREATE INDEX IF NOT EXISTS idx_shadow_ts ON shadow_events(ts)`,
      `CREATE INDEX IF NOT EXISTS idx_shadow_symbol ON shadow_events(symbol)`,
    ],
  },
  {
    version: 5,
    name: "M0005 idempotent fill execution keys",
    up: [
      `ALTER TABLE fills_log ADD COLUMN trade_id TEXT`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_fills_trade_id ON fills_log(trade_id) WHERE trade_id IS NOT NULL`,
    ],
  },
  {
    version: 6,
    name: "M0006 profile-scoped persistence and legacy quarantine",
    up: migrateProfileScopedSchema,
  },
  {
    version: 7,
    name: "M0007 exchange income ledger (realized pnl, commission, funding)",
    up: [
      // PROFILE_CHECK is declared below MIGRATIONS (hoisting-safe only for
      // function-up migrations), so the constraint is inlined here. The
      // composite (profile_id, income_id) key is the table's only primary
      // key: SQLite rejects a column-level PK plus a table-level one.
      `CREATE TABLE IF NOT EXISTS account_income (
         profile_id TEXT NOT NULL CHECK (profile_id IN ('paper', 'binance-testnet', 'binance-production', 'shadow', 'legacy-unknown')),
         income_id TEXT NOT NULL,
         ts INTEGER NOT NULL,
         income_type TEXT NOT NULL,
         symbol TEXT,
         amount TEXT NOT NULL,
         asset TEXT NOT NULL,
         info TEXT,
         source TEXT NOT NULL,
         PRIMARY KEY (profile_id, income_id)
       )`,
      `CREATE INDEX IF NOT EXISTS idx_income_profile_time ON account_income(profile_id, ts)`,
      `CREATE INDEX IF NOT EXISTS idx_income_profile_type ON account_income(profile_id, income_type)`,
    ],
  },
  {
    version: 8,
    name: "M0008 durable historical order log",
    up: [
      // Read-only record of exchange orders imported from /fapi/v1/allOrders.
      // Kept separate from order_intents: imported history must never carry
      // intent lifecycle semantics (uncertainty, freeze, drift) or be treated
      // as an execution command this server issued.
      `CREATE TABLE IF NOT EXISTS orders_log (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         profile_id TEXT NOT NULL CHECK (profile_id IN ('paper', 'binance-testnet', 'binance-production', 'shadow', 'legacy-unknown')),
         exchange_order_id TEXT NOT NULL,
         client_order_id TEXT,
         symbol TEXT NOT NULL,
         side TEXT NOT NULL,
         type TEXT NOT NULL,
         status TEXT NOT NULL,
         price TEXT,
         stop_price TEXT,
         orig_qty TEXT,
         executed_qty TEXT,
         avg_price TEXT,
         reduce_only INTEGER NOT NULL DEFAULT 0,
         close_position INTEGER NOT NULL DEFAULT 0,
         time INTEGER NOT NULL,
         update_time INTEGER NOT NULL,
         source TEXT NOT NULL,
         UNIQUE (profile_id, exchange_order_id)
       )`,
      `CREATE INDEX IF NOT EXISTS idx_orders_profile_time ON orders_log(profile_id, time)`,
      `CREATE INDEX IF NOT EXISTS idx_orders_profile_symbol ON orders_log(profile_id, symbol)`,
      `CREATE INDEX IF NOT EXISTS idx_orders_profile_client ON orders_log(profile_id, client_order_id)`,
    ],
  },
  {
    version: 9,
    name: "M0009 durable protective order intents",
    up: [
      `CREATE TABLE IF NOT EXISTS protection_intents (
         profile_id TEXT NOT NULL CHECK (profile_id IN ('paper', 'binance-testnet', 'binance-production', 'shadow', 'legacy-unknown')),
         symbol TEXT NOT NULL,
         side TEXT NOT NULL CHECK (side IN ('long', 'short')),
         tp_price TEXT,
         sl_price TEXT,
         updated_at INTEGER NOT NULL,
         status TEXT NOT NULL CHECK (status IN ('PROTECTED', 'UNPROTECTED')),
         failure_reason TEXT,
         restore_attempted_at INTEGER NOT NULL DEFAULT 0,
         PRIMARY KEY (profile_id, symbol)
       )`,
      `CREATE INDEX IF NOT EXISTS idx_protection_profile_status ON protection_intents(profile_id, status)`,
    ],
  },
  {
    version: 10,
    name: "M0010 protection intent lifecycle and rollback prices",
    up: [
      `ALTER TABLE protection_intents
         ADD COLUMN intent_status TEXT NOT NULL DEFAULT 'CONFIRMED'
         CHECK (intent_status IN ('PENDING_REPLACE', 'CONFIRMED'))`,
      `ALTER TABLE protection_intents ADD COLUMN previous_tp_price TEXT`,
      `ALTER TABLE protection_intents ADD COLUMN previous_sl_price TEXT`,
      `ALTER TABLE protection_intents ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0`,
      `UPDATE protection_intents SET created_at = updated_at WHERE created_at = 0`,
    ],
  },
  {
    version: 11,
    name: "M0011 canonical exchange order ids",
    up: [
      // JSON numbers bound through better-sqlite3 reach TEXT columns as "123.0",
      // which never matches the integer ids the REST lookups send.
      `UPDATE order_intents
          SET exchange_order_id = CAST(CAST(exchange_order_id AS INTEGER) AS TEXT)
        WHERE exchange_order_id GLOB '*[0-9].0'
          AND CAST(CAST(exchange_order_id AS INTEGER) AS TEXT) || '.0' = exchange_order_id`,
    ],
  },
  {
    version: 12,
    name: "M0012 typed, concurrent submission freezes",
    up: [
      // Additive only: the legacy runtime `frozen`/`frozen_reason` pair keeps
      // working (the execution gate reads it); typed rows join it so several
      // causes can be active at once and each clears under its own rule.
      `CREATE TABLE IF NOT EXISTS freeze_reasons (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         profile_id TEXT NOT NULL CHECK (profile_id IN ('paper', 'binance-testnet', 'binance-production', 'shadow', 'legacy-unknown')),
         code TEXT NOT NULL,
         reason TEXT NOT NULL,
         detail TEXT,
         set_at INTEGER NOT NULL,
         cleared_at INTEGER,
         cleared_by TEXT
       )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_freeze_active
         ON freeze_reasons(profile_id, code) WHERE cleared_at IS NULL`,
      `CREATE INDEX IF NOT EXISTS idx_freeze_profile
         ON freeze_reasons(profile_id, cleared_at)`,
      // A profile frozen before this migration keeps a LEGACY row, so it stays
      // frozen until a clean reconciliation and an operator unfreeze.
      `INSERT INTO freeze_reasons (profile_id, code, reason, detail, set_at, cleared_at, cleared_by)
       SELECT f.profile_id, 'LEGACY',
              COALESCE(NULLIF(r.value, ''), 'frozen before typed freeze reasons'),
              NULL, f.updated_at, NULL, NULL
         FROM runtime_config f
         LEFT JOIN runtime_config r
           ON r.profile_id = f.profile_id AND r.key = 'frozen_reason'
        WHERE f.key = 'frozen' AND f.value = 'true'`,
    ],
  },
  {
    version: 13,
    name: "M0013 durable critical alert outbox",
    up: [
      `CREATE TABLE IF NOT EXISTS alert_outbox (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         created_at INTEGER NOT NULL,
         event TEXT NOT NULL,
         payload TEXT NOT NULL,
         attempts INTEGER NOT NULL DEFAULT 0,
         next_attempt_at INTEGER NOT NULL,
         delivered_at INTEGER,
         last_error TEXT
       )`,
      `CREATE INDEX IF NOT EXISTS idx_alert_outbox_pending
         ON alert_outbox(delivered_at, next_attempt_at)`,
    ],
  },
  {
    version: 14,
    name: "M0014 order_events stream dedupe key",
    up: [
      // Re-sent user-stream events must not insert duplicate rows or re-emit
      // updates. Existing rows keep NULL (SQLite allows multiple NULLs in a
      // unique index); new stream rows carry a stable dedupe key hash.
      `ALTER TABLE order_events ADD COLUMN dedupe_key TEXT`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_order_events_dedupe
         ON order_events(profile_id, dedupe_key)`,
    ],
  },
];

const PROFILE_CHECK =
  "CHECK (profile_id IN ('paper', 'binance-testnet', 'binance-production', 'shadow', 'legacy-unknown'))";

function rebuildTable(db: Database.Database, table: string, definition: string, copySql: string): void {
  const temporary = `${table}__profile_scoped`;
  db.exec(`CREATE TABLE ${temporary} (${definition})`);
  db.exec(`INSERT INTO ${temporary} ${copySql}`);
  db.exec(`DROP TABLE ${table}`);
  db.exec(`ALTER TABLE ${temporary} RENAME TO ${table}`);
}

function migrateProfileScopedSchema(db: Database.Database): void {
  rebuildTable(
    db,
    "runtime_config",
    `profile_id TEXT NOT NULL ${PROFILE_CHECK},
     key TEXT NOT NULL,
     value TEXT NOT NULL,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (profile_id, key)`,
    `SELECT 'legacy-unknown', key, value, updated_at FROM runtime_config`,
  );
  rebuildTable(
    db,
    "order_intents",
    `id INTEGER PRIMARY KEY AUTOINCREMENT,
     profile_id TEXT NOT NULL ${PROFILE_CHECK},
     client_order_id TEXT NOT NULL,
     client_algo_id TEXT,
     kind TEXT NOT NULL,
     symbol TEXT NOT NULL,
     side TEXT NOT NULL,
     type TEXT NOT NULL,
     qty TEXT NOT NULL,
     price TEXT,
     stop_price TEXT,
     reduce_only INTEGER NOT NULL DEFAULT 0,
     status TEXT NOT NULL,
     exchange_order_id TEXT,
     last_state TEXT,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     UNIQUE (profile_id, client_order_id),
     UNIQUE (profile_id, client_algo_id)`,
    `SELECT id, 'legacy-unknown', client_order_id, client_algo_id, kind, symbol, side, type, qty,
            price, stop_price, reduce_only, status, exchange_order_id, last_state, created_at, updated_at
       FROM order_intents`,
  );
  rebuildTable(
    db,
    "exchange_symbol_filters",
    `profile_id TEXT NOT NULL ${PROFILE_CHECK},
     symbol TEXT NOT NULL,
     status TEXT NOT NULL,
     base_asset TEXT NOT NULL,
     quote_asset TEXT NOT NULL,
     filters TEXT NOT NULL,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (profile_id, symbol)`,
    `SELECT 'legacy-unknown', symbol, status, base_asset, quote_asset, filters, updated_at
       FROM exchange_symbol_filters`,
  );
  rebuildTable(
    db,
    "exchange_leverage_brackets",
    `profile_id TEXT NOT NULL ${PROFILE_CHECK},
     symbol TEXT NOT NULL,
     brackets TEXT NOT NULL,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (profile_id, symbol)`,
    `SELECT 'legacy-unknown', symbol, brackets, updated_at FROM exchange_leverage_brackets`,
  );
  rebuildTable(
    db,
    "exchange_clock",
    `profile_id TEXT NOT NULL ${PROFILE_CHECK},
     id INTEGER NOT NULL DEFAULT 1 CHECK (id = 1),
     offset_ms INTEGER NOT NULL,
     rtt_ms INTEGER NOT NULL,
     samples INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (profile_id)`,
    `SELECT 'legacy-unknown', id, offset_ms, rtt_ms, samples, updated_at FROM exchange_clock`,
  );
  rebuildTable(
    db,
    "order_events",
    `id INTEGER PRIMARY KEY AUTOINCREMENT,
     profile_id TEXT NOT NULL ${PROFILE_CHECK},
     ts INTEGER NOT NULL,
     event_time INTEGER,
     source TEXT NOT NULL,
     event_type TEXT NOT NULL,
     exchange_order_id TEXT,
     client_order_id TEXT,
     symbol TEXT,
     payload TEXT NOT NULL,
     processed INTEGER NOT NULL DEFAULT 0`,
    `SELECT id, 'legacy-unknown', ts, event_time, source, event_type, exchange_order_id,
            client_order_id, symbol, payload, processed
       FROM order_events`,
  );
  rebuildTable(
    db,
    "reconciliation_runs",
    `id INTEGER PRIMARY KEY AUTOINCREMENT,
     profile_id TEXT NOT NULL ${PROFILE_CHECK},
     started_at INTEGER NOT NULL,
     finished_at INTEGER,
     trigger TEXT NOT NULL,
     result TEXT,
     details TEXT`,
    `SELECT id, 'legacy-unknown', started_at, finished_at, trigger, result, details
       FROM reconciliation_runs`,
  );
  rebuildTable(
    db,
    "stream_owner_lease",
    `profile_id TEXT NOT NULL ${PROFILE_CHECK},
     lease_key TEXT NOT NULL,
     owner TEXT NOT NULL,
     acquired_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL,
     PRIMARY KEY (profile_id, lease_key)`,
    `SELECT 'legacy-unknown', lease_key, owner, acquired_at, expires_at FROM stream_owner_lease`,
  );
  rebuildTable(
    db,
    "fills_log",
    `id INTEGER PRIMARY KEY AUTOINCREMENT,
     profile_id TEXT NOT NULL ${PROFILE_CHECK},
     ts INTEGER NOT NULL,
     trade_id TEXT,
     exchange_order_id TEXT,
     client_order_id TEXT,
     symbol TEXT NOT NULL,
     side TEXT NOT NULL,
     qty TEXT NOT NULL,
     price TEXT NOT NULL,
     fee TEXT,
     fee_asset TEXT,
     realized_pnl TEXT,
     source TEXT NOT NULL,
     UNIQUE (profile_id, trade_id)`,
    `SELECT id, 'legacy-unknown', ts, trade_id, exchange_order_id, client_order_id, symbol, side,
            qty, price, fee, fee_asset, realized_pnl, source
       FROM fills_log`,
  );
  rebuildTable(
    db,
    "shadow_events",
    `id INTEGER PRIMARY KEY AUTOINCREMENT,
     profile_id TEXT NOT NULL ${PROFILE_CHECK},
     ts INTEGER NOT NULL,
     event_time INTEGER,
     event_type TEXT NOT NULL,
     symbol TEXT,
     side TEXT,
     qty TEXT,
     price TEXT,
     realized_pnl TEXT,
     client_order_id TEXT,
     exchange_order_id TEXT,
     payload TEXT NOT NULL`,
    `SELECT id, 'legacy-unknown', ts, event_time, event_type, symbol, side, qty, price,
            realized_pnl, client_order_id, exchange_order_id, payload
       FROM shadow_events`,
  );

  db.exec(`ALTER TABLE audit_log ADD COLUMN profile_id TEXT ${PROFILE_CHECK}`);
  db.exec(`UPDATE audit_log SET profile_id = 'legacy-unknown' WHERE profile_id IS NULL`);

  db.exec(`CREATE INDEX idx_runtime_profile_key ON runtime_config(profile_id, key)`);
  db.exec(`CREATE INDEX idx_intents_status_profile ON order_intents(profile_id, status)`);
  db.exec(`CREATE INDEX idx_intents_client_order_profile ON order_intents(profile_id, client_order_id)`);
  db.exec(`CREATE INDEX idx_intents_exchange_order_profile ON order_intents(profile_id, exchange_order_id)`);
  db.exec(`CREATE INDEX idx_intents_status ON order_intents(status)`);
  db.exec(`CREATE INDEX idx_events_client ON order_events(client_order_id)`);
  db.exec(`CREATE INDEX idx_events_profile_client ON order_events(profile_id, client_order_id)`);
  db.exec(`CREATE INDEX idx_events_profile_exchange ON order_events(profile_id, exchange_order_id)`);
  db.exec(`CREATE INDEX idx_reconciliation_profile_time ON reconciliation_runs(profile_id, started_at)`);
  db.exec(`CREATE INDEX idx_lease_profile_owner ON stream_owner_lease(profile_id, owner)`);
  db.exec(`CREATE INDEX idx_fills_profile_time ON fills_log(profile_id, ts)`);
  db.exec(`CREATE INDEX idx_fills_profile_client ON fills_log(profile_id, client_order_id)`);
  db.exec(`CREATE INDEX idx_fills_profile_exchange ON fills_log(profile_id, exchange_order_id)`);
  db.exec(`CREATE INDEX idx_fills_trade_id ON fills_log(trade_id)`);
  db.exec(`CREATE INDEX idx_shadow_ts ON shadow_events(ts)`);
  db.exec(`CREATE INDEX idx_shadow_symbol ON shadow_events(symbol)`);
  db.exec(`CREATE INDEX idx_shadow_profile_time ON shadow_events(profile_id, ts)`);
  db.exec(`CREATE INDEX idx_shadow_profile_symbol ON shadow_events(profile_id, symbol)`);
  db.exec(`CREATE INDEX idx_audit_profile_time ON audit_log(profile_id, ts)`);
}

export function currentVersion(db: Database.Database): number {
  const row = db.pragma("user_version", { simple: true });
  return typeof row === "number" ? row : 0;
}

export function runMigrations(db: Database.Database): void {
  const version = currentVersion(db);
  for (const m of MIGRATIONS) {
    if (m.version <= version) continue;
    const tx = db.transaction(() => {
      if (typeof m.up === "function") m.up(db);
      else for (const stmt of m.up) db.exec(stmt);
      db.pragma(`user_version = ${m.version}`);
    });
    tx();
  }
}
