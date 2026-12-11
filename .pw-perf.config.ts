import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { createDisposableContext } from "./scripts/disposable-bootstrap.mjs";

// Footprint perf harness: a PRODUCTION build on 3001 (never port 3000, never
// the user's .next directory — this build lives in .next-footprint-prod).
const FAKE_WS_PORT = 8787;
const DIST = ".next-footprint-prod";
const disposable = createDisposableContext({ source: {}, purpose: "e2e" });
process.env.MAWS_E2E_OPERATOR_PASSWORD ??= disposable.password;
if (!process.env.MAWS_E2E_SESSION_FILE) {
  process.env.MAWS_E2E_SESSION_FILE = path.join(os.tmpdir(), `maws-perf-session-${crypto.randomUUID()}.json`);
  fs.rmSync(process.env.MAWS_E2E_SESSION_FILE, { force: true });
}

const webServerEnv: Record<string, string> = {};
for (const [name] of Object.entries(process.env)) {
  if (name.startsWith("MAWS_")) webServerEnv[name] = "";
}
Object.assign(webServerEnv, disposable.env, {
  MAWS_NEXT_DIST_DIR: DIST,
  NEXT_PUBLIC_BINANCE_FAPI_WS: `ws://127.0.0.1:${FAKE_WS_PORT}`,
  NEXT_PUBLIC_BINANCE_FAPI_WS_FALLBACK: `ws://127.0.0.1:${FAKE_WS_PORT}`,
  NODE_OPTIONS: `--require ${path.resolve("e2e/server-network-guard.cjs")}`,
});

export default defineConfig({
  testDir: "./e2e",
  testMatch: /footprint-perf\.spec\.ts/,
  timeout: 900_000,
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
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1440, height: 900 },
        // Frame cadence, not a fixed vsync clock: a rAF delta then reflects the
        // painting work of that frame.
        launchOptions: { args: ["--disable-frame-rate-limit", "--disable-gpu-vsync"] },
      },
    },
  ],
  webServer: [
    {
      command: `npx next start -p 3001`,
      url: "http://127.0.0.1:3001/api/liveness",
      reuseExistingServer: false,
      timeout: 120_000,
      env: webServerEnv,
    },
  ],
});
