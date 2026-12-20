import { eq } from "drizzle-orm";
import { accounts, db, executions, trades } from "@journal/db";
import type { ImportedExecution } from "@journal/importers";
import { getDb } from "@/lib/server/db/connection";
import {
  journalAccountIdForProfile,
  journalAccountNameForProfile,
} from "@/lib/maws/journal";
import type { LiveProfileId } from "@/lib/live/types";
import { nowIso } from "./ids";
import { insertExecutions } from "./executions";

/** The two MAWS profiles that mirror their fills into the journal. */
export const MAWS_JOURNAL_PROFILES: readonly LiveProfileId[] = [
  "binance-testnet",
  "binance-production",
];

type FillRow = {
  ts: number;
  trade_id: string | null;
  symbol: string;
  side: string;
  qty: string;
  price: string;
  fee: string | null;
};

export interface MawsJournalSyncResult {
  profileId: LiveProfileId;
  accountId: string;
  inserted: number;
  duplicates: number;
  skipped: number;
}

/** Removes the retired mock/demo account and all of its rows. */
export function removeDemoAccounts(): void {
  const demo = db
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.broker, "demo"))
    .all();
  if (demo.length === 0) return;
  db.transaction((tx) => {
    for (const { id } of demo) {
      tx.delete(trades).where(eq(trades.accountId, id)).run();
      tx.delete(executions).where(eq(executions.accountId, id)).run();
      tx.delete(accounts).where(eq(accounts.id, id)).run();
    }
  });
}

function ensureAccount(profileId: LiveProfileId): string {
  const id = journalAccountIdForProfile(profileId);
  const existing = db.select().from(accounts).where(eq(accounts.id, id)).get();
  if (existing) {
    if (existing.archivedAt) {
      db.update(accounts).set({ archivedAt: null }).where(eq(accounts.id, id)).run();
    }
    return id;
  }
  db.insert(accounts)
    .values({
      id,
      name: journalAccountNameForProfile(profileId),
      broker: "binance",
      kind: "import",
      currency: "USD",
      initialBalance: 0,
      profitCalcMethod: "fifo",
      credentialsEnc: null,
      autoSync: false,
      createdAt: nowIso(),
    })
    .run();
  return id;
}

function readFills(profileId: LiveProfileId): FillRow[] {
  return getDb()
    .prepare(
      `SELECT ts, trade_id, symbol, side, qty, price, fee
       FROM fills_log WHERE profile_id = ? ORDER BY ts ASC, id ASC`,
    )
    .all(profileId) as FillRow[];
}

/** MAWS fills as journal executions; the exchange trade id keeps re-syncs idempotent. */
export function fillsToExecutions(rows: FillRow[]): ImportedExecution[] {
  const result: ImportedExecution[] = [];
  for (const row of rows) {
    const ts = Number(row.ts);
    const quantity = Number(row.qty);
    const price = Number(row.price);
    if (
      !row.symbol ||
      !Number.isFinite(ts) ||
      !Number.isFinite(quantity) ||
      quantity <= 0 ||
      !Number.isFinite(price)
    ) {
      continue;
    }
    const fee = Number(row.fee ?? 0);
    const tradeId = row.trade_id ? String(row.trade_id) : null;
    result.push({
      symbol: row.symbol,
      side: row.side === "SELL" ? "sell" : "buy",
      quantity,
      price,
      fee: Number.isFinite(fee) ? Math.abs(fee) : 0,
      executedAt: new Date(ts).toISOString(),
      assetClass: "futures",
      ...(tradeId
        ? { importMetadata: { id: `maws:${tradeId}`, order: result.length } }
        : {}),
    });
  }
  return result;
}

/** Copies one profile's MAWS fills into its own journal account. */
export function syncMawsJournalProfile(profileId: LiveProfileId): MawsJournalSyncResult {
  removeDemoAccounts();
  const accountId = ensureAccount(profileId);
  const executions = fillsToExecutions(readFills(profileId));
  const result = insertExecutions(accountId, executions, "sync");
  db.update(accounts)
    .set({ lastSyncAt: nowIso() })
    .where(eq(accounts.id, accountId))
    .run();
  return {
    profileId,
    accountId,
    inserted: result.inserted,
    duplicates: result.duplicates,
    skipped: result.skipped,
  };
}
