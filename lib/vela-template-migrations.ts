/**
 * vela-template-migrations.ts — versioned chart-template documents.
 *
 * Template JSON outlives code. Every stored document carries a
 * `templateVersion`; a document without one is v0 (everything saved before
 * versioning existed). `migrateTemplate` runs the ordered steps up to the
 * version this build understands and reports what could not be read, so a load
 * can KEEP a template instead of discarding it.
 *
 * Steps are PURE: a document in, a document plus issues out. Nothing here
 * touches storage, the app store or a chart.
 */

/** The template schema version this build writes and understands. */
export const TEMPLATE_VERSION = 1;

/** Raw stored value kept before the first migration rewrite. */
export const TEMPLATE_BACKUP_KEY = "maws.vela-templates.backup-v0";

export type MigrationOutcome = {
  /** The migrated document (a new object; the input is never changed). */
  doc: Record<string, unknown>;
  /** Human-readable problems found on the way. */
  issues: string[];
  /** Indicator types the document names that this build cannot apply. */
  unsupported: string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

/** JSON clone so a step never mutates the object it was given. */
function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

const UNSET = (list: unknown): unknown[] => (Array.isArray(list) ? list : []);

/**
 * One sticker field a bare list cannot carry. Historical ledgers wrote a native
 * as a bare Vela type string ("macd") and a study as a bare MAWS type ("ema");
 * both need the object shape the rest of the pipeline reads.
 */
function legacyStudy(raw: unknown): unknown {
  if (typeof raw === "string") return { type: raw, settings: {} };
  if (!isRecord(raw)) return raw;
  const study = clone(raw);
  if (!isRecord(study.settings)) study.settings = {};
  return study;
}

function legacyNative(raw: unknown): unknown {
  if (typeof raw === "string") return { type: raw, inputs: {} };
  if (!isRecord(raw)) return raw;
  const native = clone(raw);
  if (!isRecord(native.inputs)) native.inputs = {};
  return native;
}

/**
 * v0 → v1.
 *
 * v0 is every template saved before versioning. Its ledger could sit on the
 * document itself, could be a bare type list, and could omit any of the
 * categories added later (props, scripts, prefs). Nothing is dropped here: a
 * shape that cannot be read stays in the document and is reported, so the raw
 * JSON is still there for a repair.
 */
export function migrateV0ToV1(doc: Record<string, unknown>): MigrationOutcome {
  const issues: string[] = [];
  const unsupported: string[] = [];
  const next = clone(doc);

  // Ledgers saved beside `config` instead of under `indicators`.
  const legacyStudies = Array.isArray(next.studies) ? next.studies : undefined;
  const legacyNatives = Array.isArray(next.natives) ? next.natives : undefined;
  if (next.studies !== undefined) delete next.studies;
  if (next.natives !== undefined) delete next.natives;

  const rawIndicators = next.indicators;
  const indicators = isRecord(rawIndicators) ? clone(rawIndicators) : undefined;
  if (rawIndicators !== undefined && !isRecord(rawIndicators) && legacyStudies === undefined && legacyNatives === undefined) {
    issues.push("The indicator ledger was not readable and was kept as saved.");
  }

  if (indicators || legacyStudies || legacyNatives) {
    const ledger = indicators ?? {};
    const studies = [
      ...UNSET(ledger.studies),
      ...(legacyStudies ?? []),
    ].map(legacyStudy);
    const natives = [
      ...UNSET(ledger.natives),
      ...(legacyNatives ?? []),
    ].map(legacyNative);
    ledger.studies = studies;
    ledger.natives = natives;
    next.indicators = ledger;
  }

  // Scripts were once stored as the cell's ext payload (`{ scripts: [...] }`).
  if (isRecord(next.scripts) && Array.isArray(next.scripts.scripts)) {
    next.scripts = next.scripts.scripts;
  }

  next.templateVersion = 1;
  return { doc: next, issues, unsupported };
}

/** Ordered list of steps; each covers exactly `from` → `to`. */
const MIGRATIONS: Array<{ from: number; to: number; run: (doc: Record<string, unknown>) => MigrationOutcome }> = [
  { from: 0, to: 1, run: migrateV0ToV1 },
];

/**
 * Run the migration steps a document needs, in order, up to
 * {@link TEMPLATE_VERSION}. A document already at (or above) the current
 * version is returned unchanged.
 */
export function migrateTemplate(doc: Record<string, unknown>, fromVersion: number): MigrationOutcome {
  let version =
    typeof fromVersion === "number" && Number.isFinite(fromVersion) && fromVersion > 0
      ? Math.floor(fromVersion)
      : 0;
  let current = doc;
  const issues: string[] = [];
  const unsupported: string[] = [];
  while (version < TEMPLATE_VERSION) {
    const step = MIGRATIONS.find((entry) => entry.from === version);
    // No step for this version: leave the document as saved (never guess).
    if (!step) break;
    const outcome = step.run(current);
    current = outcome.doc;
    issues.push(...outcome.issues);
    unsupported.push(...outcome.unsupported);
    version = step.to;
  }
  return { doc: current, issues, unsupported };
}

export type TemplateEnvelope = {
  /** The version the stored document was written with (a bare array is v0). */
  version: number;
  /** The raw entries, still unvalidated. */
  templates: unknown[];
  /** One previous-version backup slot per template id (raw, unvalidated). */
  backups: Record<string, unknown>;
  /** True when storage was written by a NEWER build than this one. */
  newer: boolean;
};

/**
 * Read the stored value. Templates used to live as a bare JSON array; the
 * versioned envelope is `{ templateVersion, templates }`. Returns null when the
 * value is not a template document at all.
 */
export function parseEnvelope(raw: string | null): TemplateEnvelope | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (Array.isArray(value)) return { version: 0, templates: value, backups: {}, newer: false };
  if (!isRecord(value) || !Array.isArray(value.templates)) return null;
  const stored =
    typeof value.templateVersion === "number"
      ? value.templateVersion
      : typeof value.version === "number"
        ? value.version
        : 0;
  const version = Number.isFinite(stored) ? Math.max(0, Math.floor(stored)) : 0;
  return {
    version,
    templates: value.templates,
    backups: isRecord(value.backups) ? value.backups : {},
    newer: version > TEMPLATE_VERSION,
  };
}

/** Whether this stored value must be migrated (and so rewritten) on load. */
export function needsMigration(envelope: TemplateEnvelope): boolean {
  return envelope.version < TEMPLATE_VERSION;
}
