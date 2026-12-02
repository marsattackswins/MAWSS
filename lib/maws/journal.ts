/**
 * Where the Trade Journal is served inside the MAWS app. Its routes live under
 * app/(journal)/journal, so /journal and /journal/... are served by this same
 * Next server — no proxy, no second process.
 */
export const MAWS_JOURNAL_URL = "/journal" as const;
