import { describe, test, expect, beforeEach } from "@jest/globals";
import { compareSecretTokens } from "@/lib/server/auth/token";
import { createSession, sessionCookieName } from "@/lib/server/auth/session";
import { secureCookieContext } from "@/lib/server/http/guards";
import { freshEnv, makeCfg } from "./helpers";
import { saveProtectionIntent, setProtectionStatus } from "@/lib/server/binance/protection";
import { liveState } from "@/lib/server/binance/state";

describe("health token authentication", () => {
  beforeEach(() => {
    freshEnv(makeCfg());
  });

  describe("compareSecretTokens timing-safe helper", () => {
    test("returns true for matching tokens", () => {
      expect(compareSecretTokens("secret123", "secret123")).toBe(true);
      expect(compareSecretTokens("a".repeat(64), "a".repeat(64))).toBe(true);
    });

    test("returns false for non-matching tokens", () => {
      expect(compareSecretTokens("secret123", "secret124")).toBe(false);
      expect(compareSecretTokens("short", "longer")).toBe(false);
      expect(compareSecretTokens("a".repeat(64), "b".repeat(64))).toBe(false);
    });

    test("returns false for null or undefined inputs", () => {
      expect(compareSecretTokens(null, "secret")).toBe(false);
      expect(compareSecretTokens("secret", null)).toBe(false);
      expect(compareSecretTokens(undefined, "secret")).toBe(false);
      expect(compareSecretTokens("secret", undefined)).toBe(false);
      expect(compareSecretTokens(null, null)).toBe(false);
      expect(compareSecretTokens(undefined, undefined)).toBe(false);
    });

    test("returns false for empty strings", () => {
      expect(compareSecretTokens("", "secret")).toBe(false);
      expect(compareSecretTokens("secret", "")).toBe(false);
      expect(compareSecretTokens("", "")).toBe(false);
    });

    test("is case-sensitive", () => {
      expect(compareSecretTokens("Secret123", "secret123")).toBe(false);
      expect(compareSecretTokens("ABCD", "abcd")).toBe(false);
    });
  });

  describe("route-level health token behavior", () => {
    test("health endpoint reports unprotected positions", async () => {
      const cfg = freshEnv(makeCfg({ env: "testnet", activeProfileId: null }));
      liveState().positions.set("BTCUSDT", {
        symbol: "BTCUSDT", side: "long", qty: "0.001", entryPrice: "50000", markPrice: "50000",
        unrealizedProfit: "0", leverage: "1", liquidationPrice: "0", notional: "50", updatedAt: Date.now(),
      });
      saveProtectionIntent({ symbol: "BTCUSDT", side: "long", tpPrice: "52000", slPrice: "48000" });
      setProtectionStatus("BTCUSDT", "UNPROTECTED", "protective order missing");
      const { sessionId } = createSession("health-session");
      const { GET } = await import("@/app/(maws)/api/health/route");

      const response = await GET(new Request("http://localhost:3000/api/health", {
        headers: { cookie: `${sessionCookieName(secureCookieContext(cfg))}=${sessionId}` },
      }));
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toMatchObject({
        protectionHealthy: false,
        unprotectedPositions: ["BTCUSDT"],
      });
    });

    test("valid x-maws-health-token header should authorize", () => {
      const cfg = makeCfg({ healthToken: "test-secret-token" });
      const headerToken = "test-secret-token";
      
      // Simulate route logic
      const tokenValid = compareSecretTokens(headerToken, cfg.healthToken);
      expect(tokenValid).toBe(true);
    });

    test("invalid header token should not authorize", () => {
      const cfg = makeCfg({ healthToken: "test-secret-token" });
      const headerToken = "wrong-token";
      
      const tokenValid = compareSecretTokens(headerToken, cfg.healthToken);
      expect(tokenValid).toBe(false);
    });

    test("missing header token should not authorize", () => {
      const cfg = makeCfg({ healthToken: "test-secret-token" });
      const headerToken = null;
      
      const tokenValid = compareSecretTokens(headerToken, cfg.healthToken);
      expect(tokenValid).toBe(false);
    });

    test("token validation when no token configured", () => {
      const cfg = makeCfg({ healthToken: null });
      const headerToken = "some-token";
      
      const tokenValid = compareSecretTokens(headerToken, cfg.healthToken);
      expect(tokenValid).toBe(false);
    });

    test("empty header token should not authorize", () => {
      const cfg = makeCfg({ healthToken: "test-secret-token" });
      const headerToken = "";
      
      const tokenValid = compareSecretTokens(headerToken, cfg.healthToken);
      expect(tokenValid).toBe(false);
    });
  });

  describe("security properties", () => {
    test("timing-safe comparison handles different-length inputs safely", () => {
      const short = "abc";
      const long = "abcdefgh";
      
      // Different lengths should return false without timing leak
      expect(compareSecretTokens(short, long)).toBe(false);
      expect(compareSecretTokens(long, short)).toBe(false);
    });

    test("whitespace differences matter", () => {
      expect(compareSecretTokens("secret", "secret ")).toBe(false);
      expect(compareSecretTokens(" secret", "secret")).toBe(false);
      expect(compareSecretTokens("secret\n", "secret")).toBe(false);
    });

    test("null bytes do not truncate comparison", () => {
      const withNull = "secret\0extra";
      const withoutNull = "secret";
      
      expect(compareSecretTokens(withNull, withoutNull)).toBe(false);
    });
  });
});
