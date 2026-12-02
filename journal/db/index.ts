import { drizzle } from "drizzle-orm/better-sqlite3";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import * as schema from "./schema";
import { openJournalDatabase } from "./bootstrap";

// The journal runs inside the MAWS app, so its trade database lives beside
// MAWS's own state (gitignored), not inside whatever directory the process was
// started from — a standalone build's cwd is the build output.
export const dataDir = (): string =>
  process.env.JOURNAL_DATA_DIR ??
  join(process.env.MAWS_STATE_DIR || join(process.cwd(), ".maws"), "journal");

const globalForDb = globalThis as unknown as { __journalDb?: ReturnType<typeof createDb> };

const createDb = () => {
  const dir = dataDir();
  mkdirSync(dir, { recursive: true });
  return drizzle(openJournalDatabase(join(dir, "journal.db")), { schema });
};

/** Singleton across Next dev hot reloads. */
export const db = globalForDb.__journalDb ?? (globalForDb.__journalDb = createDb());

export * from "./schema";
