import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "@jest/globals";

/**
 * Order flow is display-only. Six guards, checked against the SOURCE (not
 * against what the modules happen to export today):
 *
 *  1. nothing under lib/server, lib/trading, lib/live (orders, dispatch, gates,
 *     risk, protection) may import or read the new modules;
 *  2. the new modules may not import the server/trading/live layers;
 *  3. no order-entry call or order endpoint name appears in the new modules;
 *  4. no server-only marker in the new modules (they run in the browser);
 *  5. the new modules never write to a socket (the stream is read-only);
 *  6. only display-oriented paths are imported from the shell's store.
 */

const ROOT = path.resolve(__dirname, "..", "..");
const ORDERFLOW_LIB = path.join(ROOT, "lib", "orderflow");
const ORDERFLOW_COMPONENTS = path.join(ROOT, "components", "orderflow");

/** Every file under `dir` (recursively) whose name matches `pattern`. */
function listFiles(dir: string, pattern = /\.(ts|tsx)$/): string[] {
  const out: string[] = [];
  const walk = (current: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") continue;
        walk(full);
      } else if (pattern.test(entry.name)) {
        out.push(full);
      }
    }
  };
  walk(dir);
  return out;
}

function read(file: string): string {
  return fs.readFileSync(file, "utf8");
}

const orderflowFiles = [...listFiles(ORDERFLOW_LIB), ...listFiles(ORDERFLOW_COMPONENTS)];
const guardedDirs = [
  path.join(ROOT, "lib", "server"),
  path.join(ROOT, "lib", "trading"),
  path.join(ROOT, "lib", "live"),
  path.join(ROOT, "components", "trading"),
];

test("there is at least one order-flow module to scan", () => {
  expect(orderflowFiles.length).toBeGreaterThan(8);
});

describe("the guarded layers never reach order flow", () => {
  for (const dir of guardedDirs) {
    const files = listFiles(dir);
    test(`${path.relative(ROOT, dir)} has no order-flow import`, () => {
      expect(files.length).toBeGreaterThan(0);
      const offenders = files.filter((file) => {
        const source = read(file);
        return /(?:@\/)?lib\/orderflow|components\/orderflow/.test(source);
      });
      expect(offenders.map((file) => path.relative(ROOT, file))).toEqual([]);
    });
  }
});

describe("order flow stays outside trading and the server", () => {
  test("no module imports lib/server, lib/trading or lib/live", () => {
    const offenders: string[] = [];
    for (const file of orderflowFiles) {
      const source = read(file);
      if (/@\/lib\/(server|trading|live)(?:\/|["'])/.test(source)) {
        offenders.push(path.relative(ROOT, file));
      }
    }
    expect(offenders).toEqual([]);
  });

  test("no module marks itself server-only", () => {
    const offenders = orderflowFiles.filter((file) => /from "server-only"/.test(read(file)));
    expect(offenders.map((file) => path.relative(ROOT, file))).toEqual([]);
  });

  test("no module names an order action or order endpoint", () => {
    const forbidden = [
      /dispatchClosePosition/,
      /dispatchCancelOrder/,
      /dispatchRemoveProtection/,
      /submitOrderFromUi/,
      /\/api\/live\/orders/,
      /\/fapi\/v[0-9]+\/order/,
    ];
    const offenders: string[] = [];
    for (const file of orderflowFiles) {
      const source = read(file);
      for (const rule of forbidden) {
        if (rule.test(source)) offenders.push(`${path.relative(ROOT, file)} → ${rule.source}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("the stream manager never writes to the socket", () => {
    const source = read(path.join(ORDERFLOW_LIB, "streams.ts"));
    expect(source).not.toMatch(/\.send\(/);
    expect(source).not.toMatch(/\bSUBSCRIBE\b/);
    expect(source).not.toMatch(/\bUNSUBSCRIBE\b/);
  });

  test("only the stream URL, the model and the formatters are imported", () => {
    const allowed = new Set([
      "@/lib/market/binance-intervals",
      "@/lib/market/visibility",
      "@/lib/timeframes",
      "@/lib/timezone",
      "@/lib/maws/feed",
      "@/lib/maws/universe",
      "@/lib/store",
      "@/components/ui/panel-states",
      // The Tape panel hosts the ladder as its DOM tab; still display only.
      "@/components/orderflow/DomLadderPanel",
      "@/components/orderflow/OrderflowFooter",
      "@/components/orderflow/OrderflowInspectionCard",
      "@/types",
      "./agg-trade",
      "./agg-trades-rest",
      "./delta-model",
      "./depth",
      "./depth-rest",
      "./depth-stream",
      "./dom-ladder-model",
      "./feature",
      "./format",
      "./frame-batch",
      "./liquidation",
      "./liquidation-model",
      "./liquidation-store",
      "./ring-buffer",
      "./streams",
      "./tape-model",
      "./use-isomorphic-layout",
      "./use-orderflow",
      "./warm-cache",
    ]);
    const offenders: string[] = [];
    for (const file of orderflowFiles) {
      const source = read(file);
      const isComponent = file.startsWith(ORDERFLOW_COMPONENTS);
      for (const match of source.matchAll(/from\s+"([^"]+)"/g)) {
        const specifier = match[1];
        if (specifier.startsWith("react") || specifier.startsWith("lucide-react")) continue;
        // Components reach the library through the aliased path.
        if (isComponent && specifier.startsWith("@/lib/orderflow/")) continue;
        if (!allowed.has(specifier)) offenders.push(`${path.relative(ROOT, file)} → ${specifier}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
