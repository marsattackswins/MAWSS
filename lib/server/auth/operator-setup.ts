import "server-only";

import fs from "node:fs";
import path from "node:path";
import { resetServerConfigForTests } from "../env/config";

const VERIFIER_RE = /^[0-9a-f]{16,}:[0-9a-f]{16,}$/i;

export function findProjectRoot(): string {
  if (process.env.MAWS_STATE_DIR) {
    return path.resolve(process.env.MAWS_STATE_DIR, "..");
  }
  const cwd = process.cwd();
  if (path.basename(cwd) === "standalone" && path.basename(path.dirname(cwd)) === ".next") {
    return path.resolve(cwd, "..", "..");
  }
  return cwd;
}

export function readPersistedOperatorAuth(): string | null {
  const root = findProjectRoot();
  const tokenFile = path.join(root, ".maws", "operator-auth");
  try {
    if (fs.existsSync(tokenFile)) {
      const content = fs.readFileSync(tokenFile, "utf8").trim();
      if (VERIFIER_RE.test(content)) return content;
    }
  } catch {
    // Continue to check .env.local
  }

  const envFile = path.join(root, ".env.local");
  try {
    if (fs.existsSync(envFile)) {
      const lines = fs.readFileSync(envFile, "utf8").split(/\r?\n/);
      for (const line of lines) {
        const match = line.match(/^\s*MAWS_OPERATOR_AUTH\s*=\s*(.+)$/);
        if (match) {
          const val = match[1].trim().replace(/^['"]|['"]$/g, "");
          if (VERIFIER_RE.test(val)) return val;
        }
      }
    }
  } catch {
    // Ignore read errors
  }
  return null;
}

export function isOperatorConfigured(): boolean {
  const current = process.env.MAWS_OPERATOR_AUTH?.trim();
  if (current && VERIFIER_RE.test(current)) return true;
  return readPersistedOperatorAuth() !== null;
}

export function persistOperatorAuth(verifier: string): void {
  if (!VERIFIER_RE.test(verifier)) {
    throw new Error("Invalid verifier format");
  }

  const root = findProjectRoot();
  const stateDir = path.join(root, ".maws");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "operator-auth"), verifier, { encoding: "utf8", mode: 0o600 });

  const envFile = path.join(root, ".env.local");
  let content = "";
  try {
    if (fs.existsSync(envFile)) {
      content = fs.readFileSync(envFile, "utf8");
    }
  } catch {
    content = "";
  }

  if (/^\s*MAWS_OPERATOR_AUTH\s*=.*$/m.test(content)) {
    content = content.replace(/^\s*MAWS_OPERATOR_AUTH\s*=.*$/m, `MAWS_OPERATOR_AUTH=${verifier}`);
  } else {
    content = content ? `${content.trimEnd()}\nMAWS_OPERATOR_AUTH=${verifier}\n` : `MAWS_OPERATOR_AUTH=${verifier}\n`;
  }
  fs.writeFileSync(envFile, content, { encoding: "utf8" });

  process.env.MAWS_OPERATOR_AUTH = verifier;
  resetServerConfigForTests();
}

const LOOPBACK_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;

export function isLoopbackRequest(hostHeader: string | null, originHeader: string | null): boolean {
  if (hostHeader && LOOPBACK_HOST_RE.test(hostHeader.trim())) return true;
  if (originHeader && LOOPBACK_ORIGIN_RE.test(originHeader.trim())) return true;
  return false;
}
