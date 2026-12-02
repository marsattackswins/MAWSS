import { describe, test, expect, beforeEach, afterEach } from "@jest/globals";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  isLoopbackRequest,
  persistOperatorAuth,
  readPersistedOperatorAuth,
  isOperatorConfigured,
} from "@/lib/server/auth/operator-setup";
import { GET, POST } from "@/app/(maws)/api/auth/setup/route";
import { verifyOperatorPassword } from "@/lib/server/auth/password";

describe("operator setup", () => {
  let tempDir: string;
  const originalStateDir = process.env.MAWS_STATE_DIR;
  const originalOperatorAuth = process.env.MAWS_OPERATOR_AUTH;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "maws-setup-test-"));
    process.env.MAWS_STATE_DIR = path.join(tempDir, ".maws");
    delete process.env.MAWS_OPERATOR_AUTH;
  });

  afterEach(() => {
    if (originalStateDir) process.env.MAWS_STATE_DIR = originalStateDir;
    else delete process.env.MAWS_STATE_DIR;

    if (originalOperatorAuth) process.env.MAWS_OPERATOR_AUTH = originalOperatorAuth;
    else delete process.env.MAWS_OPERATOR_AUTH;

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe("isLoopbackRequest", () => {
    test("allows localhost and 127.0.0.1", () => {
      expect(isLoopbackRequest("localhost:3000", null)).toBe(true);
      expect(isLoopbackRequest("127.0.0.1:3000", null)).toBe(true);
      expect(isLoopbackRequest(null, "http://localhost:3000")).toBe(true);
      expect(isLoopbackRequest(null, "http://127.0.0.1:3000")).toBe(true);
    });

    test("rejects remote or foreign hosts", () => {
      expect(isLoopbackRequest("example.com", null)).toBe(false);
      expect(isLoopbackRequest("192.168.1.50:3000", null)).toBe(false);
      expect(isLoopbackRequest(null, "https://example.com")).toBe(false);
    });
  });

  describe("persistence", () => {
    test("persists verifier to .env.local and state dir", () => {
      const dummyVerifier = "a".repeat(16) + ":" + "b".repeat(64);
      persistOperatorAuth(dummyVerifier);

      expect(process.env.MAWS_OPERATOR_AUTH).toBe(dummyVerifier);
      expect(isOperatorConfigured()).toBe(true);
      expect(readPersistedOperatorAuth()).toBe(dummyVerifier);

      const stateFile = path.join(tempDir, ".maws", "operator-auth");
      expect(fs.readFileSync(stateFile, "utf8")).toBe(dummyVerifier);

      const envFile = path.join(tempDir, ".env.local");
      expect(fs.readFileSync(envFile, "utf8")).toContain(`MAWS_OPERATOR_AUTH=${dummyVerifier}`);
    });
  });

  describe("setup routes", () => {
    test("GET /api/auth/setup returns status and loopback check", async () => {
      const req = new Request("http://localhost:3000/api/auth/setup", {
        headers: { host: "localhost:3000" },
      });
      const res = await GET(req);
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json).toEqual({ configured: false, canSetup: true });
    });

    test("POST /api/auth/setup rejects remote requests", async () => {
      const req = new Request("http://example.com/api/auth/setup", {
        method: "POST",
        headers: { host: "example.com", "content-type": "application/json" },
        body: JSON.stringify({ password: "my-secure-password" }),
      });
      const res = await POST(req);
      expect(res.status).toBe(403);
    });

    test("POST /api/auth/setup rejects short passwords", async () => {
      const req = new Request("http://localhost:3000/api/auth/setup", {
        method: "POST",
        headers: { host: "localhost:3000", "content-type": "application/json" },
        body: JSON.stringify({ password: "12" }),
      });
      const res = await POST(req);
      expect(res.status).toBe(400);
    });

    test("POST /api/auth/setup configures password and returns session cookie", async () => {
      const req = new Request("http://localhost:3000/api/auth/setup", {
        method: "POST",
        headers: {
          host: "localhost:3000",
          origin: "http://localhost:3000",
          "content-type": "application/json",
          "user-agent": "test-agent",
        },
        body: JSON.stringify({ password: "mypassword123" }),
      });
      const res = await POST(req);
      expect(res.status).toBe(200);

      const setCookie = res.headers.get("set-cookie");
      expect(setCookie).toBeTruthy();
      expect(setCookie).toContain("maws.session=");

      const verifier = process.env.MAWS_OPERATOR_AUTH!;
      expect(verifier).toBeTruthy();
      expect(verifyOperatorPassword("mypassword123", verifier)).toBe(true);
    });
  });
});
