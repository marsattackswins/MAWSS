import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { createDisposableContext } from "./scripts/disposable-bootstrap.mjs";

// THROWAWAY local config for the footprint work. It never starts the port-3000
// server (the user's dev server lives there) and uses its own dist dir.
const FAKE_WS_PORT = 8787;
const disposable = createDisposableContext({ source: {}, purpose: "e2e" });
process.env.MAWS_E2E_OPERATOR_PASSWORD ??= disposable.password;
if (!process.env.MAWS_E2E_SESSION_FILE) {
  process.env.MAWS_E2E_SESSION_FILE = path.join(os.tmpdir(), `maws-e2e-session-${crypto.randomUUID()}.json`);
  fs.rmSync(process.env.MAWS_E2E_SESSION_FILE, { force: true });
}

const webServerEnv: Record<string, string> = {};
for (const [name] of Object.entries(process.env)) {
  if (name.startsWith("MAWS_")) webServerEnv[name] = "";
}
Object.assign(webServerEnv, disposable.env, {
  MAWS_NEXT_DIST_DIR: ".next-e2e-footprint",
  NEXT_PUBLIC_BINANCE_FAPI_WS: `ws://127.0.0.1:${FAKE_WS_PORT}`,
  NEXT_PUBLIC_BINANCE_FAPI_WS_FALLBACK: `ws://127.0.0.1:${FAKE_WS_PORT}`,
  NODE_OPTIONS: `--require ${path.resolve("e2e/server-network-guard.cjs")}`,
});

export default defineConfig({
  testDir: "./e2e",
  testMatch: /footprint.*\.spec\.ts/,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  workers: 1,
  fullyParallel: false,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: "http://localhost:3001",
    viewport: { width: 1440, height: 900 },
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
  ],
  webServer: [
    {
      command: "npx next dev -p 3001",
      url: "http://127.0.0.1:3001/api/liveness",
      reuseExistingServer: false,
      timeout: 120_000,
      env: webServerEnv,
    },
  ],
});
