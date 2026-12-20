import type { LiveProfileId } from "@/lib/live/types";

/**
 * Where the Trade Journal is served inside the MAWS app. Its routes live under
 * app/(journal)/journal, so /journal and /journal/... are served by this same
 * Next server — no proxy, no second process.
 */
export const MAWS_JOURNAL_URL = "/journal" as const;

/**
 * One stable journal account per trading profile. Testnet and Live fills never
 * mix: each profile mirrors into its own account.
 */
export const MAWS_JOURNAL_ACCOUNTS: Record<LiveProfileId, string> = {
  "binance-testnet": "maws-binance-testnet",
  "binance-production": "maws-binance-production",
};

export function journalAccountIdForProfile(profileId: LiveProfileId): string {
  return MAWS_JOURNAL_ACCOUNTS[profileId];
}

export function journalAccountNameForProfile(profileId: LiveProfileId): string {
  return profileId === "binance-production" ? "Binance Live" : "Binance Testnet";
}
