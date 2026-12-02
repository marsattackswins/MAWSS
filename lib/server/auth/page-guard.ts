import "server-only";

import { resolveOperatorSession } from "./session-guard";
import { canReadPublicDataWithoutSession, isLocalDevAnonymousRequest } from "./local-dev";
import { serverConfig } from "../env/config";

/**
 * Server-side page authentication guard.
 *
 * Returns true if the request should render protected page content:
 * - a valid, unexpired, non-revoked operator session; or
 * - the local development launcher (loopback bind, non-production runtime,
 *   exact localhost Host). Development asks for no password; a production
 *   build never matches that mode.
 *
 * Returns false if the page should redirect to /login.
 *
 * Throws if server configuration cannot be loaded (fail closed).
 */
export function isOperatorPageAuthorized(
  cookieHeader: string | null,
  hostHeader?: string | null,
): boolean {
  const cfg = serverConfig(); // Throws on config error (fail closed)

  if (resolveOperatorSession(cookieHeader, cfg) !== null) return true;
  return isLocalDevAnonymousRequest({
    headers: { get: (name) => (name.toLowerCase() === "host" ? (hostHeader ?? null) : null) },
  });
}

/**
 * The chart shell only. An operator session always passes; in local-dev
 * convenience mode (loopback launcher + exact localhost Host) an anonymous
 * browser may open the chart. Account/admin pages use isOperatorPageAuthorized
 * and never accept the anonymous path.
 */
export function isChartPageAuthorized(headersList: { get(name: string): string | null }): boolean {
  const cfg = serverConfig(); // Throws on config error (fail closed)
  if (resolveOperatorSession(headersList.get("cookie"), cfg) !== null) return true;
  return canReadPublicDataWithoutSession({ headers: headersList });
}

/** @deprecated Use isOperatorPageAuthorized, which protects every operator page. */
export function isAdminPageAuthorized(cookieHeader: string | null): boolean {
  return isOperatorPageAuthorized(cookieHeader);
}
