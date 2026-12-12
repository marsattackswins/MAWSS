import { describe, expect, test } from "@jest/globals";
import fs from "node:fs";
import path from "node:path";
import { footprintLayerHasContent } from "@/lib/footprint/layer";

/**
 * Production hygiene for the Footprint chart type.
 *
 * Two rules, both about what ships:
 *  1. No production code may detect a test mock. Registration is a plain call,
 *     made once by the component that mounts charts — the same arrangement as
 *     Volume Heat — so a suite that mocks the chart seam never loads it.
 *  2. The dev probes (`window.__mawsFootprintType`, `window.__mawsFootprintEngine`)
 *     exist only under `process.env.NODE_ENV !== "production"`, and must not
 *     appear in a production build's JavaScript.
 *
 * The build scan needs a production build. When this checkout has none (the
 * unit CI job does not build), the test falls back to the source proof: every
 * probe assignment sits under the NODE_ENV guard, which the compiler folds to
 * `false` and eliminates. Set FOOTPRINT_REQUIRE_BUILD=1 to make a missing build
 * a failure instead (the stage gate does this after `next build`).
 */

const ROOT = path.resolve(__dirname, "..", "..");
const FOOTPRINT = path.join(ROOT, "lib", "footprint");
const PROBE_IDENTIFIERS = ["__mawsFootprintType", "__mawsFootprintEngine", "__mawsFootprintPayload"];
const BUILD_DIRS = [".next-footprint-prod", ".next-e2e-build", "out"];

function sources(): Array<{ name: string; source: string }> {
  const out: Array<{ name: string; source: string }> = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name)) {
        out.push({ name: path.relative(ROOT, full), source: fs.readFileSync(full, "utf8") });
      }
    }
  };
  walk(FOOTPRINT);
  return out;
}

function jsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...jsFiles(full));
    else if (entry.name.endsWith(".js")) out.push(full);
  }
  return out;
}

describe("production code never detects a test mock", () => {
  test("no footprint module inspects a seam for a jest mock", () => {
    const offenders = sources().filter(
      (file) =>
        /typeof\s+register(?:ChartType|RendererLayer)\s*!==/.test(file.source) ||
        /__mocks__|jest\.mock|NODE_ENV\s*===\s*["']test["']/.test(file.source),
    );
    expect(offenders.map((file) => file.name)).toEqual([]);
  });

  test("every dev probe is assigned under the production guard", () => {
    const offenders: string[] = [];
    for (const file of sources()) {
      for (const id of PROBE_IDENTIFIERS) {
        const at = file.source.indexOf(id);
        if (at < 0) continue;
        // Either guard shape counts: `!== "production"` around the probe, or
        // `=== "production"` on an early return above it (engine.noteDev).
        const guards = [
          'process.env.NODE_ENV !== "production"',
          'process.env.NODE_ENV === "production"',
        ].map((guard) => file.source.lastIndexOf(guard, at));
        if (Math.max(...guards) < 0) offenders.push(`${file.name} → ${id}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("the engine's dev trace returns before it touches the window", () => {
    const engine = sources().find((file) => file.name.endsWith("engine.ts"));
    expect(engine).toBeTruthy();
    expect(engine!.source).toMatch(
      /function noteDev\(message: string\): void \{\s*\n\s*if \(process\.env\.NODE_ENV === "production" \|\| typeof window === "undefined"\) return;/,
    );
  });
});

describe("the scale fallback still reaches render()", () => {
  test("a footprint style with data is painted (the notice needs a render)", () => {
    expect(footprintLayerHasContent({ priceStyle: "footprint", data: { kind: "footprint" } })).toBe(
      true,
    );
  });

  test("another style, or no data, paints nothing", () => {
    expect(footprintLayerHasContent({ priceStyle: "candles", data: { kind: "footprint" } })).toBe(
      false,
    );
    expect(footprintLayerHasContent({ priceStyle: "footprint", data: undefined })).toBe(false);
    expect(footprintLayerHasContent({ priceStyle: "footprint", data: { kind: "heat" } })).toBe(false);
  });
});

describe("the production build carries no dev probe", () => {
  const dirs = BUILD_DIRS.map((dir) => path.join(ROOT, dir)).filter((dir) => fs.existsSync(dir));

  test("scans every JS file of the build output", () => {
    if (dirs.length === 0) {
      if (process.env.FOOTPRINT_REQUIRE_BUILD === "1") {
        throw new Error(
          `no production build found in ${BUILD_DIRS.join(", ")} — run npx next build with MAWS_NEXT_DIST_DIR=.next-footprint-prod`,
        );
      }
      // Source proof (see the header): the guard above is the whole argument.
      expect(sources().some((file) => file.source.includes("NODE_ENV"))).toBe(true);
      return;
    }
    const found: string[] = [];
    let scanned = 0;
    for (const dir of dirs) {
      for (const file of jsFiles(dir)) {
        scanned += 1;
        const text = fs.readFileSync(file, "utf8");
        for (const id of PROBE_IDENTIFIERS) {
          if (text.includes(id)) found.push(`${path.relative(ROOT, file)} → ${id}`);
        }
      }
    }
    console.info(`footprint probe scan: ${scanned} JS files in ${dirs.length} build dir(s)`);
    expect(scanned).toBeGreaterThan(0);
    expect(found).toEqual([]);
  });
});
