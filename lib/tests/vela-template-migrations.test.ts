import { describe, expect, it } from "@jest/globals";
import {
  TEMPLATE_VERSION,
  migrateTemplate,
  migrateV0ToV1,
  needsMigration,
  parseEnvelope,
} from "@/lib/vela-template-migrations";

/**
 * Stage (d) — template versioning.
 *
 * The migration steps are pure: one stored document in, one migrated document
 * plus the problems found out. These tests pin each step and the envelope read.
 */

describe("template storage envelope", () => {
  it("treats the old bare array as v0 and a versioned document as its own version", () => {
    const legacy = parseEnvelope(JSON.stringify([{ id: "a" }]));
    expect(legacy).toEqual({ version: 0, templates: [{ id: "a" }], backups: {}, newer: false });
    expect(needsMigration(legacy!)).toBe(true);

    const versioned = parseEnvelope(
      JSON.stringify({ templateVersion: 1, templates: [{ id: "b" }] }),
    );
    expect(versioned).toEqual({ version: 1, templates: [{ id: "b" }], backups: {}, newer: false });
    expect(needsMigration(versioned!)).toBe(false);
  });

  it("flags a newer stored version instead of downgrading it", () => {
    const envelope = parseEnvelope(
      JSON.stringify({ templateVersion: TEMPLATE_VERSION + 3, templates: [] }),
    );
    expect(envelope?.newer).toBe(true);
    expect(envelope?.version).toBe(TEMPLATE_VERSION + 3);
  });

  it("rejects a value that is not a template document", () => {
    expect(parseEnvelope(null)).toBeNull();
    expect(parseEnvelope("not json")).toBeNull();
    expect(parseEnvelope(JSON.stringify({ templates: "oops" }))).toBeNull();
  });
});

describe("v0 → v1 migration", () => {
  it("converts bare native and study type strings without losing the ledger", () => {
    const v0 = {
      id: "old",
      name: "Old",
      config: { version: 1 },
      createdAt: 1,
      indicators: {
        studies: ["ema"],
        natives: ["volume", { type: "macd", inputs: { fastLength: 9 } }],
      },
    };

    const { doc, issues } = migrateV0ToV1(v0);

    expect(doc.templateVersion).toBe(1);
    expect(doc.indicators).toEqual({
      studies: [{ type: "ema", settings: {} }],
      natives: [{ type: "volume", inputs: {} }, { type: "macd", inputs: { fastLength: 9 } }],
    });
    expect(issues).toEqual([]);
    // The stored object is never changed.
    expect(v0.indicators.studies).toEqual(["ema"]);
    expect(v0).not.toHaveProperty("templateVersion");
  });

  it("folds a ledger saved beside config and unwraps an ext script payload", () => {
    const v0 = {
      id: "old",
      name: "Old",
      config: { version: 1 },
      createdAt: 1,
      studies: [{ type: "rsi", settings: { period: 7 } }],
      natives: ["vwap"],
      scripts: {
        scripts: [
          { id: "pine:1", name: "One", script: "//@version=5\nindicator(\"One\")" },
        ],
      },
    };

    const { doc } = migrateV0ToV1(v0);

    expect(doc).not.toHaveProperty("studies");
    expect(doc).not.toHaveProperty("natives");
    expect(doc.indicators).toEqual({
      studies: [{ type: "rsi", settings: { period: 7 } }],
      natives: [{ type: "vwap", inputs: {} }],
    });
    expect(Array.isArray(doc.scripts)).toBe(true);
  });

  it("reports an unreadable ledger but keeps the document", () => {
    const { doc, issues } = migrateV0ToV1({
      id: "x",
      name: "x",
      config: {},
      indicators: ["ema"],
    });

    expect(doc.indicators).toEqual(["ema"]);
    expect(doc.templateVersion).toBe(1);
    expect(issues.join(" ")).toContain("indicator ledger");
  });

  it("runs the ordered steps up to the current version and no further", () => {
    const migrated = migrateTemplate({ id: "a", name: "a", config: {} }, 0);
    expect(migrated.doc.templateVersion).toBe(TEMPLATE_VERSION);

    const current = { id: "a", name: "a", config: {}, templateVersion: TEMPLATE_VERSION };
    const already = migrateTemplate(current, TEMPLATE_VERSION);
    expect(already.doc).toBe(current);
    expect(already.issues).toEqual([]);
  });
});
