/**
 * Where the journal is mounted inside the MAWS app. Its pages live under
 * app/(journal)/journal, so every in-app journal URL — pages, API routes and
 * static assets — starts here. One constant, no env var.
 */
export const JOURNAL_BASE = "/journal";

/**
 * Prefix a root-relative URL with the journal base. Next handles <Link> and
 * static assets for a real basePath, but the journal is mounted as a route
 * subtree instead, so raw fetch()/href strings route through here.
 */
export const withBasePath = (url: string): string => {
  if (!url.startsWith("/")) return url;
  return url === "/" ? JOURNAL_BASE : `${JOURNAL_BASE}${url}`;
};
