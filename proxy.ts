import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { resolveOperatorSession } from "@/lib/server/auth/session-guard";
import { createSession, sessionCookieName, SESSION_TTL_MS } from "@/lib/server/auth/session";
import {
  canReadPublicDataWithoutSession,
  isLocalDevPublicPath,
} from "@/lib/server/auth/local-dev";
import { secureCookieContext } from "@/lib/server/http/guards";
import { serverConfig } from "@/lib/server/env/config";

// Token validation and response sanitization remain in the specific handlers.
function hasScopedToken(request: NextRequest): boolean {
  const path = request.nextUrl.pathname;
  if (request.method === "GET" && ["/api/health", "/api/health/broker", "/api/admin/health", "/api/admin/metrics"].includes(path)) {
    return request.headers.has("x-maws-health-token");
  }
  if (request.method === "POST" && path === "/api/live/emergency/flatten") {
    return request.headers.has("x-maws-emergency-token");
  }
  return ["GET", "POST"].includes(request.method) && path === "/api/admin/power" && request.headers.has("x-maws-supervisor-token");
}

/** Protect pages (including rewrites) and APIs; handlers recheck auth and CSRF. */
export function proxy(request: NextRequest): NextResponse {
  const { pathname } = request.nextUrl;
  if (["/login", "/api/auth/login", "/api/auth/session", "/api/auth/setup", "/api/liveness"].includes(pathname) || hasScopedToken(request)) {
    return NextResponse.next();
  }
  let cfg: ReturnType<typeof serverConfig>;
  try {
    cfg = serverConfig();
    if (resolveOperatorSession(request.headers.get("cookie"), cfg)) {
      const response = NextResponse.next();
      response.headers.set("cache-control", "private, no-store");
      return response;
    }
  } catch {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json({ error: { code: "config", message: "Service unavailable" } }, {
        status: 503, headers: { "cache-control": "private, no-store" },
      });
    }
    const response = NextResponse.redirect(new URL("/login", request.url));
    response.headers.set("cache-control", "private, no-store");
    return response;
  }
  // Local development (`npm run dev`) is credential-free. The session branch
  // above already returned for a signed-in operator, so this is the anonymous
  // path: launcher marker, loopback bind, exact localhost/127.0.0.1 Host.
  // Every page is served and given a real operator session, so the console and
  // its APIs behave exactly as they do after signing in — no password prompt.
  // A production build never matches this mode.
  if (canReadPublicDataWithoutSession(request)) {
    if (!pathname.startsWith("/api/")) {
      const secure = secureCookieContext(cfg);
      const { sessionId } = createSession(request.headers.get("user-agent"));
      const response = NextResponse.next();
      response.cookies.set({
        name: sessionCookieName(secure),
        value: sessionId,
        path: "/",
        httpOnly: true,
        sameSite: "strict",
        maxAge: Math.floor(SESSION_TTL_MS / 1000),
        secure,
      });
      response.headers.set("cache-control", "private, no-store");
      return response;
    }
    // API calls carry the session cookie the page minted; public reads stay
    // anonymous. Everything else keeps the normal 401 below.
    if (isLocalDevPublicPath(pathname)) return NextResponse.next();
  }
  if (pathname.startsWith("/api/")) {
    return NextResponse.json({ error: { code: "unauthenticated", message: "Sign in required" } }, {
      status: 401, headers: { "cache-control": "private, no-store" },
    });
  }
  const response = NextResponse.redirect(new URL("/login", request.url));
  response.headers.set("cache-control", "private, no-store");
  return response;
}

export const config = {
  matcher: ["/", "/admin/:path*", "/status/:path*", "/journal/:path*", "/api/:path*"],
};
