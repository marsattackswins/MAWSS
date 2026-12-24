import { afterEach, describe, expect, it, jest } from "@jest/globals";

const STORAGE_KEY = "maws.vela-templates";
const storage = new Map<string, string>();
let originalWindow: PropertyDescriptor | undefined;

type ServerState = { initialized: boolean; envelope: unknown };
type PutRecord = { body: unknown };

function installWindow(
  server: ServerState,
  puts: PutRecord[],
): void {
  originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
      fetch: jest.fn(async (url: string, init?: { method?: string; body?: string }) => {
        if (url === "/api/auth/session") {
          return { ok: true, status: 200, json: async () => ({ csrf: "test-csrf" }) };
        }
        if (url !== "/api/chart-templates") {
          return { ok: false, status: 404, json: async () => ({}) };
        }
        if (init?.method === "PUT") {
          const body = JSON.parse(init.body ?? "{}") as unknown;
          puts.push({ body });
          server.envelope = body;
          server.initialized = true;
          return { ok: true, status: 200, json: async () => ({ saved: true }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ initialized: server.initialized, envelope: server.envelope }),
        };
      }),
    },
  });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

const template = {
  id: "saved",
  name: "Saved layout",
  templateVersion: 1,
  config: { version: 1 },
  createdAt: 123,
};

afterEach(() => {
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
  storage.clear();
});

describe("Vela chart template server sync", () => {
  it("migrates templates saved in this browser to an empty local server store", async () => {
    storage.set(STORAGE_KEY, JSON.stringify({ templateVersion: 1, templates: [template] }));
    const server: ServerState = { initialized: false, envelope: null };
    const puts: PutRecord[] = [];
    installWindow(server, puts);

    jest.resetModules();
    const { getTemplates } = await import("@/lib/vela-templates");
    expect(getTemplates().map((t) => t.id)).toEqual(["saved"]);
    await settle();

    expect(puts).toHaveLength(1);
    const body = puts[0].body as { templates: Array<{ id: string }> };
    expect(body.templates.map((t) => t.id)).toEqual(["saved"]);
    expect(server.initialized).toBe(true);
  });

  it("loads the shared server templates in a browser with empty local storage", async () => {
    const server: ServerState = {
      initialized: true,
      envelope: { templateVersion: 1, templates: [template], backups: {} },
    };
    installWindow(server, []);

    jest.resetModules();
    const { getTemplates } = await import("@/lib/vela-templates");
    getTemplates();
    await settle();

    expect(getTemplates().map((t) => t.name)).toEqual(["Saved layout"]);
  });

  it("pushes a template removal to the server store", async () => {
    const server: ServerState = {
      initialized: true,
      envelope: { templateVersion: 1, templates: [template], backups: {} },
    };
    const puts: PutRecord[] = [];
    installWindow(server, puts);

    jest.resetModules();
    const { getTemplates, removeTemplate } = await import("@/lib/vela-templates");
    getTemplates();
    await settle();
    expect(puts).toHaveLength(0);

    removeTemplate("saved");
    await settle();
    expect(puts).toHaveLength(1);
    const body = puts[0].body as { templates: unknown[] };
    expect(body.templates).toEqual([]);
  });
});
