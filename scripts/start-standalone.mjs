import dotenv from "dotenv";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { APP_PORT } from "./app-port.mjs";
import { BINANCE_CREDENTIALS, generateOperator } from "./disposable-bootstrap.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const cyan = "\x1b[36m";
const bold = "\x1b[1m";
const dim = "\x1b[2m";
const yellow = "\x1b[33m";
const reset = "\x1b[0m";

console.log(`
${cyan}${bold}  ███╗   ███╗    █████╗    ██╗    ██╗   ███████╗
  ████╗ ████║   ██╔══██╗   ██║    ██║   ██╔════╝
  ██╔████╔██║   ███████║   ██║ █╗ ██║   ███████╗
  ██║╚██╔╝██║   ██╔══██║   ██║███╗██║   ╚════██║
  ██║ ╚═╝ ██║   ██║  ██║   ╚███╔███╔╝   ███████║
  ╚═╝     ╚═╝   ╚═╝  ╚═╝    ╚══╝╚══╝    ╚══════╝${reset}
  ${dim}Market Analysis & Workflow System • Prd Server${reset}
`);

// Keep local development behavior consistent with `next start`. Runtime
// environment variables already supplied by the process take precedence.
dotenv.config({ path: path.join(root, ".env.local") });
dotenv.config({ path: path.join(root, ".env") });

// The generated standalone server reads PORT itself; pin the ONE address before it
// loads, overwriting whatever a launcher passed (PORT=0 would hand out a random
// port on every start, and the browser stores the whole workspace per origin — a
// new port opens an empty default workspace; see app-port.mjs).
process.env.PORT = String(APP_PORT);

// ── Local run without an operator password ──────────────────────────────────
//
// A local `npm start` asks for no password, exactly like `npm run dev`: the
// server binds loopback only and serves the exact localhost:3000 /
// 127.0.0.1:3000 origin without a login. A run configured for Binance Testnet
// or Live keeps the normal operator login, because that is the case the
// password protects. The loopback bind is forced here, so a request from
// another machine can never reach the login-free surface.
const trim = (value) => (typeof value === "string" ? value.trim() : "");
const connectsToBinance = BINANCE_CREDENTIALS.some((name) => trim(process.env[name]) !== "");

if (!connectsToBinance) {
  process.env.HOSTNAME = "127.0.0.1";
  process.env.MAWS_LOCAL_DEV = "1";
  process.env.MAWS_LOCAL_DEV_BIND = "127.0.0.1";
  process.env.MAWS_LOCAL_START = "1";
  if (!trim(process.env.MAWS_OPERATOR_AUTH)) {
    // The server needs some verifier to boot; this one lives in this process
    // only and is never printed or written to disk.
    process.env.MAWS_OPERATOR_AUTH = generateOperator().verifier;
  }
  console.log(`${dim}  local run: no operator password · listening on 127.0.0.1 only`);
  console.log(`${dim}  configure a Binance Testnet or Live profile to sign in`);
}

// The standalone server changes its working directory to `.next/standalone`.
// Resolve the database path before it starts so runtime state stays outside
// the disposable build output and Windows can rebuild while the server stops.
// The production server gets its own database by default so dev and prod
// never share leases, kill-switch state, or audit history.
// Same for the supervisor state directory: the app must write
// .maws/app-state.json next to the supervisor, not inside the build output.
process.env.MAWS_STATE_DIR = process.env.MAWS_STATE_DIR?.trim() || path.join(root, ".maws");
const configuredDbPath = process.env.MAWS_DB_PATH?.trim();
process.env.MAWS_DB_PATH = configuredDbPath
  ? path.isAbsolute(configuredDbPath)
    ? configuredDbPath
    : path.resolve(root, configuredDbPath)
  : path.join(root, ".maws", "maws-prod.db");

// Graceful shutdown (stream-lease release on SIGINT/SIGTERM) is installed by
// instrumentation.ts inside the standalone server itself.

// Warn loudly when the build predates source changes: `npm start` serves the
// last `npm run build`, so a stale build can silently run old server code.
function warnIfStaleBuild() {
  const buildId = path.join(root, ".next", "standalone", ".next", "BUILD_ID");
  let builtAt = 0;
  try {
    builtAt = fs.statSync(buildId).mtimeMs;
  } catch {
    console.log(`${bold}  warning: no build found — run "npm run build" before "npm start"${reset}`);
    return;
  }
  let newestSrc = 0;
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(p);
      else if (/\.tsx?$/.test(entry.name)) {
        const m = fs.statSync(p).mtimeMs;
        if (m > newestSrc) newestSrc = m;
      }
    }
  };
  visit(path.join(root, "lib"));
  visit(path.join(root, "app"));
  visit(path.join(root, "components"));
  if (newestSrc > builtAt + 2_000) {
    const age = Math.round((Date.now() - builtAt) / 60_000);
    console.log(`${bold}${yellow}  warning: build is stale — sources changed after the last "npm run build"${reset}
  ${yellow}build: ${new Date(builtAt).toLocaleString()} (${age} min ago) · newest source edit supersedes it
  → stop this server, run "npm run build", then "npm start" again${reset}`);
  }
}
warnIfStaleBuild();

const serverPath = path.join(root, ".next", "standalone", "server.js");
await import(pathToFileURL(serverPath).href);
