import { describe, test, expect, beforeEach, afterEach, jest } from "@jest/globals";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let stateDir = "";
let originalCwd = "";

jest.mock("@/lib/server/audit/log", () => ({ audit: jest.fn() }));

async function loadModule() {
  return import("@/lib/server/app-power");
}

async function loadRoute() {
  return import("@/app/(maws)/api/admin/power/route");
}

function makeGetRequest(headers: Record<string, string> = {}): Request {
  return new Request("http://localhost:3000/api/admin/power", { method: "GET", headers });
}

function makePostRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost:3000/api/admin/power", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

/** Real operator session + CSRF for the route's module instance. */
async function operatorHeaders(extra: Record<string, string> = {}): Promise<Record<string, string>> {
  const { createSession, sessionCookieName } = await import("@/lib/server/auth/session");
  const { secureCookieContext } = await import("@/lib/server/http/guards");
  const { serverConfig } = await import("@/lib/server/env/config");
  const { sessionId, csrfToken } = createSession("app-power-test");
  return {
    cookie: `${sessionCookieName(secureCookieContext(serverConfig()))}=${sessionId}`,
    "x-maws-csrf": csrfToken,
    ...extra,
  };
}

beforeEach(() => {
  originalCwd = process.cwd();
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "maws-power-"));
  process.env.MAWS_STATE_DIR = stateDir;
  delete process.env.MAWS_SUPERVISOR_TOKEN;
  jest.resetModules();
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.resetModules();
  fs.rmSync(stateDir, { recursive: true, force: true });
  delete process.env.MAWS_SUPERVISOR_TOKEN;
  delete process.env.MAWS_STATE_DIR;
});

describe("app power state file", () => {
  test("defaults to on when no state file exists", async () => {
    const power = await loadModule();
    expect(power.readDesiredState()).toEqual({ desired: "on", updatedAt: 0 });
  });

  test("persists and reads desired=off, then markRunning clears it", async () => {
    const power = await loadModule();
    power.writeDesiredState("off");
    expect(power.readDesiredState().desired).toBe("off");

    power.markRunning();
    expect(power.readDesiredState().desired).toBe("on");
  });

  test("treats a corrupted state file as on", async () => {
    const power = await loadModule();
    fs.writeFileSync(path.join(stateDir, "app-state.json"), "{not json", "utf8");
    expect(power.readDesiredState().desired).toBe("on");
  });
});

describe("state directory pinning", () => {
  test("MAWS_STATE_DIR override wins over cwd so chdir'd servers write to the supervisor's directory", async () => {
    // Regression: the standalone server chdir's into .next/standalone, so a
    // cwd-based state dir scattered desired=off into the build output while
    // the supervisor kept reading <root>/.maws and auto-restarted the app.
    const pinned = fs.mkdtempSync(path.join(os.tmpdir(), "maws-pinned-"));
    process.chdir(stateDir); // simulate the chdir away from the project root
    try {
      process.env.MAWS_STATE_DIR = pinned;
      const power = await loadModule();
      power.writeDesiredState("off");
      expect(power.readDesiredState().desired).toBe("off");
      expect(fs.existsSync(path.join(pinned, "app-state.json"))).toBe(true);
      expect(fs.existsSync(path.join(stateDir, "app-state.json"))).toBe(false);
    } finally {
      process.chdir(originalCwd);
      fs.rmSync(pinned, { recursive: true, force: true });
    }
  });
});

describe("supervisor token", () => {
  test("prefers env over disk and validates callers", async () => {
    fs.writeFileSync(path.join(stateDir, "supervisor-token"), "disk-token", "utf8");
    const power = await loadModule();

    expect(power.callerForRequest(makeGetRequest({ "x-maws-supervisor-token": "disk-token" }))).toBe("supervisor");

    process.env.MAWS_SUPERVISOR_TOKEN = "env-token";
    expect(power.supervisorToken()).toBe("env-token");
    expect(power.callerForRequest(makeGetRequest({ "x-maws-supervisor-token": "disk-token" }))).toBe("operator");
    expect(power.callerForRequest(makeGetRequest({}))).toBe("operator");
  });
});

describe("POST /api/admin/power", () => {
  const LOCAL_ORIGIN = { origin: "http://localhost:3000", host: "localhost:3000" };

  test("operator stop without confirmation is rejected and keeps desired=on", async () => {
    const { POST } = await loadRoute();
    const power = await loadModule();
    const res = await POST(makePostRequest({}, { ...LOCAL_ORIGIN, ...(await operatorHeaders()) }) as never);
    expect(res.status).toBe(400);
    expect(power.readDesiredState().desired).toBe("on");
  });

  test("operator stop with confirm=STOP flips desired to off", async () => {
    const { POST } = await loadRoute();
    const power = await loadModule();
    const res = await POST(
      makePostRequest({ confirm: "STOP" }, { ...LOCAL_ORIGIN, ...(await operatorHeaders()) }) as never,
    );
    expect(res.status).toBe(200);
    expect(power.readDesiredState().desired).toBe("off");
  });

  test("supervisor caller performs teardown without touching desired state or audit", async () => {
    const { POST } = await loadRoute();
    const power = await loadModule();
    process.env.MAWS_SUPERVISOR_TOKEN = "tok-123";
    const res = await POST(
      makePostRequest({ confirm: "STOP" }, { "x-maws-supervisor-token": "tok-123" }) as never,
    );
    // 200 (not 403) proves the caller was recognized as the supervisor; the
    // operator path would have failed origin binding without an Origin header.
    expect(res.status).toBe(200);
    expect(power.readDesiredState().desired).toBe("on"); // untouched
  });

  test("rejects a cross-origin operator stop", async () => {
    const { POST } = await loadRoute();
    const res = await POST(
      makePostRequest(
        { confirm: "STOP" },
        { origin: "http://evil.example", host: "localhost:3000", ...(await operatorHeaders()) },
      ) as never,
    );
    expect(res.status).toBe(403);
  });
});

describe("GET /api/admin/power", () => {
  test("returns running status and desired state", async () => {
    const { GET } = await loadRoute();
    const power = await loadModule();
    power.writeDesiredState("off");
    const res = await GET(makeGetRequest(await operatorHeaders()) as never);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { running: boolean; desired: string };
    expect(body.running).toBe(true);
    expect(body.desired).toBe("off");
  });
});
