/**
 * vela-templates.ts — Vela's OWN template core for MAWS.
 *
 * A chart template captures Vela's `ChartConfig` plus MAWS-managed indicator state.
 * This replaces the old MAWS mapping layer (`mawsToVelaConfig`): the document is
 * authoritative and never lossy round-trips through a hand-written reducer.
 *
 * Theme is NOT part of the document by design (Vela excludes the Canvas → Theme
 * row from config persistence), so a template applied to a different theme keeps
 * the app theme and only re-skins plot cosmetics.
 *
 * The template documents ride localStorage (`maws.vela-templates`); indicator state
 * is copied from the active pane when saving and restored through the app store.
 */

import {
  getChart,
  type ChartHandle,
  type ChartTemplatePrefs,
  type ChartTemplateScript,
} from "@/lib/chart-registry";
import { useAppStore } from "@/lib/store";
import { createStudy } from "@/lib/studies";
import { syncPaneNativeIndicators, syncVelaIndicators } from "@/lib/vela-indicators";
import { INDICATOR_ORDER, indicatorTitle } from "@/lib/indicators";
import { velaCatalogEntry } from "@/lib/vela-indicator-catalog";
import { stripThemeOwnedConfigColors } from "@/lib/vela-chart-settings";
import { PINE_STATE_KEY, sanitizePinePayload } from "@/lib/vela-pine-scripts";
import {
  TEMPLATE_BACKUP_KEY,
  TEMPLATE_VERSION,
  migrateTemplate,
  needsMigration,
  parseEnvelope,
} from "@/lib/vela-template-migrations";
import type { ChartPaneState, IndicatorId, IndicatorInstance, PaneNative } from "@/types";

type TemplateStudies = Array<Pick<IndicatorInstance, "type" | "settings" | "hidden">>;

/** Display prefs a template without them resets to (the cell's first-run values). */
const DEFAULT_TEMPLATE_PREFS: ChartTemplatePrefs = {
  watermark: true,
  replayWatermark: true,
  indicatorTitles: true,
  indicatorValues: true,
};

/** Stable per-template study id: applying the same template twice re-uses it, so
 *  managed handles converge instead of churning under new ids. */
function templateStudyId(templateId: string, index: number): string {
  return `template-${templateId}-${index}`;
}

type TemplateIndicators = {
  studies: TemplateStudies;
  natives: PaneNative[];
};

export type VelaChartTemplate = {
  id: string;
  name: string;
  /** Schema version of this document. A document saved before versioning is v0. */
  templateVersion: number;
  /** The renderer config document (`renderer.getConfig()`). */
  config: Record<string, unknown>;
  /** Managed MAWS and Vela-native indicators; absent on older style-only templates. */
  indicators?: TemplateIndicators;
  /**
   * Script (Pine / external) indicators. They are not part of Vela's indicator
   * ledger, so they are captured from the cell's `ext` bag; absent on templates
   * saved before script capture existed.
   */
  scripts?: ChartTemplateScript[];
  /** Host-owned display preferences; absent on older templates. */
  prefs?: ChartTemplatePrefs;
  /** Whether this template is pinned in the chart-template menu. */
  favorite?: boolean;
  createdAt: number;
  /** Read or migration problems. The template still loads and applies its valid parts. */
  issues?: string[];
  /** Indicator types this document names that the build cannot apply. */
  unsupportedIndicators?: string[];
  /**
   * The raw stored document, kept whenever a load was not clean, so a partly
   * invalid template can be repaired instead of thrown away.
   */
  original?: unknown;
  /** The stored document is NEWER than this build: it loads but is never rewritten. */
  readOnly?: boolean;
  /** Write this pane's edits into the template automatically (default OFF). */
  autoUpdate?: boolean;
};

/** One captured chart state, without the template's identity. */
export type TemplateState = {
  config: Record<string, unknown>;
  indicators?: TemplateIndicators;
  scripts?: ChartTemplateScript[];
  prefs?: ChartTemplatePrefs;
};

const STORAGE_KEY = "maws.vela-templates";
const SERVER_TEMPLATES_URL = "/api/chart-templates";
const SYNCED_KEY = "maws.vela-templates.synced";
const PENDING_KEY = "maws.vela-templates.pending";
const EMPTY_TEMPLATES: VelaChartTemplate[] = [];

/** Storage was written by a newer build: load it, never rewrite or downgrade it. */
let storageReadOnly = false;

/** One previous-version slot per template id (the envelope's `backups`). */
let backups: Record<string, VelaChartTemplate> = {};

/** Panes whose template apply is running — never auto-save during it. */
const applyingPanes = new Set<string>();

/** Debounce for the optional auto-update: one write per burst of edits. */
export const AUTO_UPDATE_DELAY_MS = 750;

/**
 * The chart a workspace-level template action aims at.
 *
 * The zustand `activePaneId` can outlive the mounted grid: layout switches
 * rebuild workspace cells while the store still names a pane that is no longer
 * on screen, so every shell-side edit then aimed at a chart that did not exist
 * and a template click was a SILENT NO-OP (nothing anywhere changed). Resolve
 * against the registry instead: the active pane first, then the visible stored
 * panes in order — the first pane with a LIVE renderer wins — and re-seat the
 * stale pointer so later shell edits match the chart on screen.
 */
function resolveTemplateTarget(preferredPaneId?: string): { paneId: string; handle: ChartHandle } | null {
  if (preferredPaneId) {
    const handle = getChart(preferredPaneId);
    return handle?.vela?.renderer?.getConfig == null ? null : { paneId: preferredPaneId, handle };
  }
  const st = useAppStore.getState();
  const ids = [st.activePaneId, ...st.panes.slice(0, st.layoutCount).map((p) => p.id)];
  for (const id of ids) {
    const handle = id ? getChart(id) : undefined;
    if (handle?.vela?.renderer?.getConfig == null) continue;
    if (id !== st.activePaneId) st.setActivePane(id);
    return { paneId: id, handle };
  }
  return null;
}

/** In-module cache so the UI re-renders when templates change (tiny pub-sub). */
let templates = EMPTY_TEMPLATES;
let templatesLoaded = false;
let serverSyncStarted = false;
let localRevision = 0;
let serverWriteQueue: Promise<void> = Promise.resolve();
const listeners = new Set<(t: VelaChartTemplate[]) => void>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

/** Problems collected while one template is read (they mark it "needs attention"). */
type SanitizeReport = { issues: string[]; unsupported: string[] };

function sanitizeIndicators(value: unknown, report: SanitizeReport): TemplateIndicators | undefined {
  if (!isRecord(value)) return undefined;
  // Historical ledgers carried only one of the two lists; a missing list is empty,
  // and only a list that is present but unreadable is a problem worth reporting.
  const rawStudies = value.studies === undefined ? [] : Array.isArray(value.studies) ? value.studies : null;
  const rawNatives = value.natives === undefined ? [] : Array.isArray(value.natives) ? value.natives : null;
  if (rawStudies === null) report.issues.push("The saved indicator list was unreadable and was skipped.");
  if (rawNatives === null) report.issues.push("The saved native-indicator list was unreadable and was skipped.");
  const studies = (rawStudies ?? []).flatMap((raw) => {
    if (!isRecord(raw) || typeof raw.type !== "string") {
      report.issues.push("One saved indicator had no type and was skipped.");
      return [];
    }
    if (!INDICATOR_ORDER.includes(raw.type as IndicatorId)) {
      // Keep the type visible instead of dropping it in silence: apply names it
      // in a warning so the user knows the template was partly applied.
      if (!report.unsupported.includes(raw.type)) report.unsupported.push(raw.type);
      report.issues.push(`Unknown indicator "${raw.type}" is kept but cannot be applied.`);
      return [];
    }
    if (!isRecord(raw.settings)) {
      report.issues.push(`Indicator "${raw.type}" had no readable settings and was skipped.`);
      return [];
    }
    return [{
      type: raw.type as IndicatorId,
      settings: raw.settings as IndicatorInstance["settings"],
      ...(typeof raw.hidden === "boolean" ? { hidden: raw.hidden } : {}),
    }];
  });
  const natives = (rawNatives ?? []).flatMap((raw) => {
    // A bare type string is the pre-versioning ledger shape and still loads.
    const entry = typeof raw === "string" ? { type: raw } : raw;
    if (!isRecord(entry) || typeof entry.type !== "string") return [];
    const inputs = isRecord(entry.inputs) ? scalarBag(entry.inputs) : {};
    const props = isRecord(entry.props) ? scalarBag(entry.props) : undefined;
    return [{
      type: entry.type,
      inputs: inputs as PaneNative["inputs"],
      ...(props && Object.keys(props).length > 0 ? { props } : {}),
      ...(typeof entry.hidden === "boolean" ? { hidden: entry.hidden } : {}),
    }];
  });
  return { studies, natives };
}

/** Only the input/prop values a Vela handle can hold (no nested payloads). */
function scalarBag(value: Record<string, unknown>): Record<string, number | string | boolean> {
  return Object.fromEntries(
    Object.entries(value).filter(([, input]) =>
      typeof input === "number" || typeof input === "string" || typeof input === "boolean",
    ),
  ) as Record<string, number | string | boolean>;
}

/** Validate a template's captured scripts (the same rules the cell ext bag uses). */
function sanitizeScripts(value: unknown): ChartTemplateScript[] {
  // Accept both the live array and the cell ext payload (`{ scripts: [...] }`).
  const scripts = isRecord(value) && Array.isArray(value.scripts) ? value.scripts : value;
  return sanitizePinePayload({ scripts }).map((script) => ({
    id: script.id,
    name: script.name,
    script: script.script,
    ...(script.inputs ? { inputs: script.inputs } : {}),
    ...(script.props ? { props: script.props } : {}),
    ...(script.hidden ? { hidden: true } : {}),
  }));
}

/** Read one stored entry into a template, or null when it cannot be loaded at all. */
function readTemplate(
  raw: unknown,
  envelopeVersion: number,
  readOnly: boolean,
): VelaChartTemplate | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.name !== "string") return null;
  const id = raw.id;
  const name = raw.name;
  const fromVersion = typeof raw.templateVersion === "number" ? raw.templateVersion : envelopeVersion;
  // A NEWER document is never migrated down: read what this build understands.
  const migrated = readOnly || fromVersion >= TEMPLATE_VERSION
    ? { doc: raw, issues: [] as string[], unsupported: [] as string[] }
    : migrateTemplate(raw, fromVersion);
  const doc = migrated.doc;
  // Without a chart document there is nothing to apply.
  if (!isRecord(doc.config)) return null;
  const report: SanitizeReport = {
    issues: [...migrated.issues],
    unsupported: [...migrated.unsupported],
  };
  if (doc.indicators !== undefined && !isRecord(doc.indicators)) {
    report.issues.push("The indicator ledger was not readable and was skipped.");
  }
  const indicators = sanitizeIndicators(doc.indicators, report);
  const scripts = Array.isArray(doc.scripts) ? sanitizeScripts(doc.scripts) : undefined;
  if (doc.scripts !== undefined && !Array.isArray(doc.scripts)) {
    report.issues.push("The saved scripts were unreadable and were skipped.");
  }
  const savedPrefs = doc.prefs;
  const prefs = isRecord(savedPrefs) &&
    typeof savedPrefs.watermark === "boolean" &&
    typeof savedPrefs.replayWatermark === "boolean" &&
    typeof savedPrefs.indicatorTitles === "boolean" &&
    typeof savedPrefs.indicatorValues === "boolean"
    ? {
        watermark: savedPrefs.watermark,
        replayWatermark: savedPrefs.replayWatermark,
        indicatorTitles: savedPrefs.indicatorTitles,
        indicatorValues: savedPrefs.indicatorValues,
      }
    : undefined;
  if (savedPrefs !== undefined && !prefs) {
    report.issues.push("The saved display settings were unreadable and reset to defaults.");
  }
  const issues = [...new Set(report.issues)];
  const unsupportedIndicators = [...new Set(report.unsupported)];
  const needsAttention = issues.length > 0 || unsupportedIndicators.length > 0;
  return {
    id,
    name,
    templateVersion: readOnly ? Math.max(fromVersion, TEMPLATE_VERSION) : TEMPLATE_VERSION,
    config: doc.config,
    ...(indicators ? { indicators } : {}),
    ...(scripts ? { scripts } : {}),
    ...(prefs ? { prefs } : {}),
    ...(typeof doc.favorite === "boolean" ? { favorite: doc.favorite } : {}),
    createdAt: typeof doc.createdAt === "number" ? doc.createdAt : 0,
    ...(needsAttention
      ? { issues, unsupportedIndicators, original: JSON.parse(JSON.stringify(raw)) }
      : {}),
    ...(readOnly ? { readOnly: true } : {}),
  };
}

type ParsedStorage = {
  templates: VelaChartTemplate[];
  backups: Record<string, VelaChartTemplate>;
};

function parseTemplates(raw: string | null): ParsedStorage {
  if (!raw) return { templates: [], backups: {} };
  const envelope = parseEnvelope(raw);
  if (!envelope) {
    console.error("[maws] Could not read chart templates from browser storage.");
    return { templates: [], backups: {} };
  }
  if (envelope.newer) {
    storageReadOnly = true;
    console.warn(
      `[maws] Chart templates were saved by a newer version of MAWS (v${envelope.version}). They load read-only and will not be rewritten.`,
    );
  }
  const readOne = (entry: unknown, label: string): VelaChartTemplate | null => {
    try {
      return readTemplate(entry, envelope.version, envelope.newer);
    } catch (error) {
      // One bad entry must not hide the templates beside it.
      console.error(`[maws] Skipped unreadable chart template ${label}.`, error);
      return null;
    }
  };
  const parsedTemplates = envelope.templates.flatMap((entry, index) => {
    const template = readOne(entry, `#${index + 1}`);
    return template ? [template] : [];
  });
  const parsedBackups: Record<string, VelaChartTemplate> = {};
  for (const id of Object.keys(envelope.backups)) {
    const backup = readOne(envelope.backups[id], `backup "${id}"`);
    if (backup) parsedBackups[id] = backup;
  }
  return { templates: parsedTemplates, backups: parsedBackups };
}

/**
 * Keep the raw stored value before the first migration rewrite, once. If a
 * migration turns out to be wrong, the user still has the exact original JSON.
 */
function backupBeforeMigration(raw: string | null): void {
  if (!raw || typeof window === "undefined") return;
  try {
    if (window.localStorage.getItem(TEMPLATE_BACKUP_KEY) != null) return;
    const envelope = parseEnvelope(raw);
    if (!envelope || envelope.newer || !needsMigration(envelope)) return;
    window.localStorage.setItem(TEMPLATE_BACKUP_KEY, raw);
  } catch (error) {
    console.warn("[maws] Could not back up chart templates before migration.", error);
  }
}

function ensureLoaded(): void {
  if (templatesLoaded || typeof window === "undefined") return;
  templatesLoaded = true;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed = parseTemplates(raw);
    templates = parsed.templates;
    backups = parsed.backups;
    backupBeforeMigration(raw);
  } catch (error) {
    templates = [];
    backups = {};
    console.error("[maws] Could not load chart templates from browser storage.", error);
  }
  startServerSync();
}

/** Drop in-memory-only fields before a template goes back to storage. */
function serializeTemplate(template: VelaChartTemplate): Record<string, unknown> {
  const { readOnly: _readOnly, ...rest } = template;
  return rest as Record<string, unknown>;
}

/** Say a storage problem where the user can see it (never only in the console). */
function warnUser(message: string): void {
  console.warn(`[maws] ${message}`);
  if (typeof window !== "undefined" && typeof window.alert === "function") {
    try {
      window.alert(message);
    } catch {
      /* an alert-blocking browser still got the console warning */
    }
  }
}

function buildEnvelope(
  next: VelaChartTemplate[],
  nextBackups: Record<string, VelaChartTemplate> = backups,
): string {
  const storedBackups: Record<string, unknown> = {};
  for (const id of Object.keys(nextBackups)) storedBackups[id] = serializeTemplate(nextBackups[id]);
  return JSON.stringify({
    templateVersion: TEMPLATE_VERSION,
    templates: next.map(serializeTemplate),
    backups: storedBackups,
  });
}

function canSyncServer(): boolean {
  return typeof window !== "undefined" && typeof window.fetch === "function";
}

function localFlag(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function setLocalFlag(key: string, on: boolean): void {
  try {
    if (on) window.localStorage.setItem(key, "1");
    else window.localStorage.removeItem(key);
  } catch {
    /* the server still holds the template document */
  }
}

function persist(
  next: VelaChartTemplate[],
  nextBackups: Record<string, VelaChartTemplate> = backups,
): boolean {
  if (typeof window === "undefined") return false;
  if (storageReadOnly) {
    console.warn(
      "[maws] Chart templates were saved by a newer version of MAWS. This build will not rewrite them.",
    );
    return false;
  }
  try {
    const raw = buildEnvelope(next, nextBackups);
    window.localStorage.setItem(STORAGE_KEY, raw);
    localRevision += 1;
    if (canSyncServer()) {
      setLocalFlag(PENDING_KEY, true);
      void queueServerWrite(raw);
    }
    return true;
  } catch (error) {
    console.error("[maws] Could not save chart templates to browser storage.", error);
    warnUser("MAWS could not save your chart templates. Browser storage may be full or blocked.");
    return false;
  }
}

async function putServerEnvelope(raw: string): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const sessionRes = await window.fetch("/api/auth/session", {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (!sessionRes.ok) return false;
      const session = (await sessionRes.json().catch(() => null)) as { csrf?: unknown } | null;
      if (typeof session?.csrf !== "string" || !session.csrf) return false;
      const res = await window.fetch(SERVER_TEMPLATES_URL, {
        method: "PUT",
        credentials: "same-origin",
        headers: {
          "content-type": "application/json",
          "x-maws-csrf": session.csrf,
        },
        body: raw,
      });
      if (res.ok) return true;
      if (res.status !== 403) return false;
    } catch {
      return false;
    }
  }
  return false;
}

/** Writes are serialized so an older save can never overwrite a newer one. */
function queueServerWrite(raw: string): Promise<boolean> {
  const task = async (): Promise<boolean> => {
    const ok = await putServerEnvelope(raw);
    if (ok) {
      let isLatest = false;
      try {
        isLatest = window.localStorage.getItem(STORAGE_KEY) === raw;
      } catch {
        /* ignore */
      }
      if (isLatest) setLocalFlag(PENDING_KEY, false);
    }
    return ok;
  };
  const run = serverWriteQueue.then(task, task);
  serverWriteQueue = run.then(() => undefined, () => undefined);
  return run.catch((error) => {
    console.warn("[maws] Could not sync chart templates with local server storage.", error);
    return false;
  });
}

async function fetchServerEnvelope(): Promise<{ initialized: boolean; envelope: unknown } | null> {
  try {
    const res = await window.fetch(SERVER_TEMPLATES_URL, {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as
      | { initialized?: unknown; envelope?: unknown }
      | null;
    if (!data || typeof data !== "object") return null;
    return { initialized: data.initialized === true, envelope: data.envelope };
  } catch {
    return null;
  }
}

/**
 * Local-server sync. The server file is the shared source of truth across browsers;
 * localStorage stays as the cache and offline fallback. A browser's existing local
 * templates migrate into the server file once, so nothing saved in another browser
 * is lost. `SYNCED_KEY` marks that one-time migration as done.
 */
async function syncFromServerOnce(): Promise<void> {
  if (storageReadOnly) return;
  const startRevision = localRevision;
  const server = await fetchServerEnvelope();
  if (!server) return;
  if (localRevision !== startRevision) return;
  try {
    if (!server.initialized) {
      if (templates.length > 0 || Object.keys(backups).length > 0) {
        const ok = await queueServerWrite(buildEnvelope(templates, backups));
        if (!ok || localRevision !== startRevision) return;
      }
      setLocalFlag(SYNCED_KEY, true);
      return;
    }
    if (server.envelope == null) return;
    if (localFlag(PENDING_KEY)) {
      const ok = await queueServerWrite(buildEnvelope(templates, backups));
      if (ok && localRevision === startRevision) setLocalFlag(SYNCED_KEY, true);
      return;
    }
    const raw = JSON.stringify(server.envelope);
    const serverParsed = parseTemplates(raw);
    if (storageReadOnly) {
      templates = serverParsed.templates;
      backups = serverParsed.backups;
      emit();
      return;
    }
    if (!localFlag(SYNCED_KEY) && (templates.length > 0 || Object.keys(backups).length > 0)) {
      const mergedTemplates = [...serverParsed.templates];
      const ids = new Set(mergedTemplates.map((t) => t.id));
      for (const local of templates) {
        if (!ids.has(local.id)) {
          ids.add(local.id);
          mergedTemplates.push(local);
        }
      }
      const mergedBackups = { ...serverParsed.backups };
      for (const id of Object.keys(backups)) {
        if (mergedBackups[id] == null) mergedBackups[id] = backups[id];
      }
      const mergedRaw = buildEnvelope(mergedTemplates, mergedBackups);
      const ok = await queueServerWrite(mergedRaw);
      if (!ok || localRevision !== startRevision) return;
      templates = mergedTemplates;
      backups = mergedBackups;
      try {
        window.localStorage.setItem(STORAGE_KEY, mergedRaw);
      } catch {
        /* browser cache is best effort; server has the document */
      }
      setLocalFlag(SYNCED_KEY, true);
      emit();
      return;
    }
    templates = serverParsed.templates;
    backups = serverParsed.backups;
    try {
      window.localStorage.setItem(STORAGE_KEY, raw);
    } catch {
      /* browser cache is best effort; server has the document */
    }
    setLocalFlag(SYNCED_KEY, true);
    emit();
  } catch (error) {
    console.warn("[maws] Could not sync chart templates with local server storage.", error);
  }
}

function startServerSync(): void {
  if (serverSyncStarted) return;
  serverSyncStarted = true;
  if (!canSyncServer()) return;
  void syncFromServerOnce();
}

function emit(): void {
  for (const l of listeners) l(templates);
}

export function subscribeTemplates(fn: (t: VelaChartTemplate[]) => void): () => void {
  ensureLoaded();
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getTemplates(): readonly VelaChartTemplate[] {
  ensureLoaded();
  return templates;
}

/**
 * Capture one pane's chart-side state exactly as a template stores it. The
 * shape is unchanged from stage (b); save, update and the modified check share it.
 */
function capturePaneState(
  handle: ChartHandle,
  pane: ChartPaneState | undefined,
): TemplateState | null {
  const config = handle.vela.renderer.getConfig();
  if (!isRecord(config)) return null;
  const doc = JSON.parse(JSON.stringify(config)) as Record<string, unknown>;
  const savedPrefs = pane?.velaState;
  const prefs = handle.getTemplatePrefs?.() ?? (
    typeof savedPrefs?.watermark === "boolean" &&
    typeof savedPrefs.replayWatermark === "boolean" &&
    typeof savedPrefs.indicatorTitles === "boolean" &&
    typeof savedPrefs.indicatorValues === "boolean"
      ? {
          watermark: savedPrefs.watermark,
          replayWatermark: savedPrefs.replayWatermark,
          indicatorTitles: savedPrefs.indicatorTitles,
          indicatorValues: savedPrefs.indicatorValues,
        }
      : undefined
  );
  const indicators = pane
    ? {
        studies: pane.studies.map(({ type, settings, hidden }) => ({
          type,
          settings: JSON.parse(JSON.stringify(settings)) as IndicatorInstance["settings"],
          ...(hidden === undefined ? {} : { hidden }),
        })),
        natives: JSON.parse(JSON.stringify(pane.natives ?? [])) as PaneNative[],
      }
    : undefined;
  // Script indicators live in the cell's `ext` bag, not in the ledger: read the
  // live serialization first (it carries the last source that actually ran), and
  // fall back to the persisted ext payload when the host has no live seam.
  const scripts = captureTemplateScripts(handle, pane);
  return {
    config: doc,
    ...(indicators ? { indicators } : {}),
    ...(scripts ? { scripts } : {}),
    ...(prefs ? { prefs } : {}),
  };
}

/** The pane a template action aims at (the active pane by default). */
function paneState(paneId?: string): ChartPaneState | undefined {
  const st = useAppStore.getState();
  const id = paneId ?? st.activePaneId;
  return st.panes.find((p) => p.id === id);
}

/** Snapshot the ACTIVE pane's renderer config and indicator set as a named template. */
export function saveTemplate(name: string): boolean {
  ensureLoaded();
  const trimmed = name.trim();
  if (!trimmed) return false;
  const target = resolveTemplateTarget();
  if (!target) return false;
  const state = capturePaneState(target.handle, paneState(target.paneId));
  if (!state) return false;
  const now = Date.now();
  const existing = templates.find((t) => t.name.toLowerCase() === trimmed.toLowerCase());
  let saved: VelaChartTemplate;
  let next: VelaChartTemplate[];
  if (existing) {
    // Saving over a name is an overwrite: keep exactly ONE previous version, and
    // drop the old issues/raw copy (this is a clean capture).
    saved = {
      id: existing.id,
      name: existing.name,
      templateVersion: TEMPLATE_VERSION,
      ...state,
      ...(existing.favorite === undefined ? {} : { favorite: existing.favorite }),
      ...(existing.autoUpdate ? { autoUpdate: true } : {}),
      createdAt: existing.createdAt,
    };
    const nextBackups = { ...backups, [existing.id]: existing };
    next = templates.map((t) => (t.id === existing.id ? saved : t));
    if (!persist(next, nextBackups)) return false;
    backups = nextBackups;
  } else {
    saved = {
      id: Math.random().toString(36).slice(2, 10),
      name: trimmed,
      templateVersion: TEMPLATE_VERSION,
      ...state,
      favorite: false,
      createdAt: now,
    };
    next = [...templates, saved];
    if (!persist(next)) return false;
  }
  templates = next;
  // A save also makes this the pane's active template.
  useAppStore.getState().setPaneActiveTemplate(target.paneId, saved.id);
  emit();
  return true;
}

/**
 * Apply a template's chart config, indicators, scripts and display prefs to a
 * live pane. The template is AUTHORITATIVE: every category is applied, so a
 * category the template does not carry is cleared (or reset to its default),
 * and no part of the pane's previous state survives.
 */
export function applyTemplate(id: string, targetPaneId?: string): boolean {
  ensureLoaded();
  const tpl = templates.find((t) => t.id === id);
  if (!tpl) return false;
  const target = resolveTemplateTarget(targetPaneId);
  const renderer = target?.handle.vela.renderer;
  if (!target || renderer?.applyConfig == null) return false;
  // Auto-save must never read this pane while its template is being applied.
  applyingPanes.add(target.paneId);
  try {
    // REPLACE, not merge: additive config bags (chart types, marks, stacking,
    // pane heights) must not keep values the template does not name.
    const doc = stripThemeOwnedConfigColors(tpl.config);
    if (renderer.replaceConfig) renderer.replaceConfig(doc);
    else renderer.applyConfig(doc);

    // Indicators are always applied; an absent category clears the pane.
    const studies = (tpl.indicators?.studies ?? []).map((study, index) => ({
      ...createStudy(study.type, study.settings, study.hidden),
      id: templateStudyId(tpl.id, index),
    }));
    useAppStore.setState((state) => ({
      panes: state.panes.map((pane) =>
        pane.id === target.paneId ? { ...pane, studies } : pane,
      ),
    }));
    const natives = JSON.parse(
      JSON.stringify(tpl.indicators?.natives ?? []),
    ) as PaneNative[];
    useAppStore.getState().setPaneNatives(target.paneId, natives);
    const skippedNatives = syncPaneNativeIndicators(target.handle.vela, natives);
    // Active sync: the chart must converge even when the store value did not
    // change (re-applying the same template) and before the subscription runs.
    // The bridge serializes reconciliations per chart.
    if (typeof target.handle.vela.getVisibleRange === "function") {
      void syncVelaIndicators(target.handle.vela, studies);
    }

    // Scripts are always applied; a template with no scripts clears them.
    target.handle.applyTemplateScripts?.(
      JSON.parse(JSON.stringify(tpl.scripts ?? [])) as ChartTemplateScript[],
    );

    // Display prefs are always applied; a template without them resets them.
    const prefs = tpl.prefs ?? DEFAULT_TEMPLATE_PREFS;
    target.handle.applyTemplatePrefs?.(prefs);
    const current = useAppStore.getState().panes.find((pane) => pane.id === target.paneId);
    useAppStore.getState().setPaneVelaState(target.paneId, {
      ...(current?.velaState ?? {}),
      ...prefs,
    });

    // Apply what this build understands and SAY what it could not. A console
    // error alone left the user with a template that looked applied.
    const skipped = [...new Set([...(tpl.unsupportedIndicators ?? []), ...skippedNatives])];
    if (skipped.length > 0) {
      const message = `Template "${tpl.name}" was applied without ${
        skipped.length === 1 ? "this indicator" : "these indicators"
      }: ${skipped.join(", ")}. This version of MAWS cannot apply ${skipped.length === 1 ? "it" : "them"}.`;
      console.warn(`[maws] ${message}`);
      target.handle.showTemplateWarning?.(message);
    }

    // Remember the template this pane now shows (survives reload).
    useAppStore.getState().setPaneActiveTemplate(target.paneId, tpl.id);
  } catch (error) {
    console.error(`[maws] Could not apply chart template "${tpl.name}".`, error);
    return false;
  } finally {
    applyingPanes.delete(target.paneId);
  }
  emit();
  return true;
}

export function removeTemplate(id: string): void {
  ensureLoaded();
  const next = templates.filter((t) => t.id !== id);
  const nextBackups = { ...backups };
  delete nextBackups[id];
  if (!persist(next, nextBackups)) return;
  templates = next;
  backups = nextBackups;
  // A pane must not keep pointing at a template that no longer exists.
  for (const pane of useAppStore.getState().panes) {
    if (pane.activeTemplateId === id) {
      useAppStore.getState().setPaneActiveTemplate(pane.id, null);
    }
  }
  emit();
}

export function toggleTemplateFavorite(id: string): boolean {
  ensureLoaded();
  const template = templates.find((t) => t.id === id);
  if (!template) return false;
  const next = templates.map((t) =>
    t.id === id ? { ...t, favorite: !t.favorite } : t,
  );
  if (!persist(next)) return false;
  templates = next;
  emit();
  return true;
}

/**
 * Capture the target pane's script indicators: the live cell serialization when the
 * host exposes it, else the persisted `ext` payload the cell bridge wrote last.
 */
function captureTemplateScripts(
  handle: ChartHandle,
  pane: { velaState?: Record<string, unknown> } | undefined,
): ChartTemplateScript[] | undefined {
  try {
    if (handle.getTemplateScripts) return sanitizeScripts(handle.getTemplateScripts());
  } catch (error) {
    console.error("[maws] Could not read script indicators for the chart template.", error);
  }
  const ext = pane?.velaState?.ext;
  if (isRecord(ext) && PINE_STATE_KEY in ext) return sanitizeScripts(ext[PINE_STATE_KEY]);
  return undefined;
}

/** A template that a load or migration could not fully read. */
export function templateNeedsAttention(template: VelaChartTemplate): boolean {
  return Boolean(template.issues?.length || template.unsupportedIndicators?.length);
}

/** The template a pane last applied or saved. */
export function activeTemplateForPane(paneId?: string): VelaChartTemplate | undefined {
  ensureLoaded();
  const id = paneState(paneId)?.activeTemplateId;
  return id ? templates.find((t) => t.id === id) : undefined;
}

/** Stable JSON: key order must not decide whether a template looks edited. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** One normalized capture signature: equal content always gives the same string. */
function templateSignature(state: TemplateState): string {
  return stableStringify({
    config: stripThemeOwnedConfigColors(state.config),
    indicators: {
      studies: (state.indicators?.studies ?? []).map((study) => ({
        type: study.type,
        settings: study.settings ?? {},
        hidden: Boolean(study.hidden),
      })),
      natives: (state.indicators?.natives ?? []).map((native) => ({
        type: native.type,
        inputs: native.inputs ?? {},
        props: native.props ?? {},
        hidden: Boolean(native.hidden),
      })),
    },
    scripts: (state.scripts ?? []).map((script) => ({
      id: script.id,
      name: script.name,
      script: script.script,
      inputs: script.inputs ?? {},
      props: script.props ?? {},
      hidden: Boolean(script.hidden),
    })),
    prefs: state.prefs ?? DEFAULT_TEMPLATE_PREFS,
  });
}

/**
 * Whether the pane's current chart differs from its active template. It
 * compares exactly the capture a save would write.
 */
export function isTemplateModified(paneId?: string, templateId?: string): boolean {
  ensureLoaded();
  const pane = paneState(paneId);
  if (!pane) return false;
  const id = templateId ?? pane.activeTemplateId;
  if (!id) return false;
  const template = templates.find((t) => t.id === id);
  if (!template) return false;
  // Mid-apply the chart is transient: never call it modified.
  if (applyingPanes.has(pane.id)) return false;
  const handle = getChart(pane.id);
  if (!handle) return false;
  const live = capturePaneState(handle, pane);
  if (!live) return false;
  return templateSignature(live) !== templateSignature(template);
}

export type TemplateUpdateOptions = {
  /** Must return true before a Needs-attention template may be overwritten. */
  confirmNeedsAttention?: () => boolean;
};

/** Overwrite a template with the pane's current state, keeping one previous version. */
export function updateTemplate(
  id: string,
  paneId?: string,
  options: TemplateUpdateOptions = {},
): boolean {
  ensureLoaded();
  const template = templates.find((t) => t.id === id);
  if (!template || storageReadOnly) return false;
  const pane = paneState(paneId);
  if (!pane || applyingPanes.has(pane.id)) return false;
  if (templateNeedsAttention(template) && !options.confirmNeedsAttention?.()) return false;
  const handle = getChart(pane.id);
  if (!handle) return false;
  const state = capturePaneState(handle, pane);
  if (!state) return false;
  const updated: VelaChartTemplate = {
    id: template.id,
    name: template.name,
    templateVersion: TEMPLATE_VERSION,
    ...state,
    ...(template.favorite === undefined ? {} : { favorite: template.favorite }),
    ...(template.autoUpdate ? { autoUpdate: true } : {}),
    createdAt: template.createdAt,
  };
  const nextBackups = { ...backups, [id]: template };
  const next = templates.map((t) => (t.id === id ? updated : t));
  if (!persist(next, nextBackups)) return false;
  backups = nextBackups;
  templates = next;
  useAppStore.getState().setPaneActiveTemplate(pane.id, id);
  emit();
  return true;
}

/** Whether a template has the one previous version an overwrite keeps. */
export function hasPreviousVersion(id: string): boolean {
  ensureLoaded();
  return backups[id] != null;
}

/** Put the previous version back. One slot: a restore consumes it. */
export function restorePreviousVersion(id: string): boolean {
  ensureLoaded();
  const backup = backups[id];
  const template = templates.find((t) => t.id === id);
  if (!backup || !template || storageReadOnly) return false;
  const restored: VelaChartTemplate = {
    ...backup,
    id: template.id,
    name: template.name,
    templateVersion: TEMPLATE_VERSION,
    ...(template.favorite === undefined ? {} : { favorite: template.favorite }),
    createdAt: template.createdAt,
  };
  const nextBackups = { ...backups };
  delete nextBackups[id];
  const next = templates.map((t) => (t.id === id ? restored : t));
  if (!persist(next, nextBackups)) return false;
  backups = nextBackups;
  templates = next;
  emit();
  return true;
}

/** Turn the optional auto-update of one template on or off (default OFF). */
export function setTemplateAutoUpdate(id: string, enabled: boolean): boolean {
  ensureLoaded();
  if (storageReadOnly) return false;
  const template = templates.find((t) => t.id === id);
  if (!template) return false;
  const next = templates.map((t) => (t.id === id ? { ...t, autoUpdate: enabled } : t));
  if (!persist(next)) return false;
  templates = next;
  emit();
  return true;
}

/**
 * Watch the store and write an active template after a burst of edits, for panes
 * whose template has auto-update ON. Returns the disposer.
 */
export function startTemplateAutoUpdate(): () => void {
  ensureLoaded();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = (): void => {
    timer = null;
    if (storageReadOnly) return;
    for (const pane of useAppStore.getState().panes) {
      const id = pane.activeTemplateId;
      if (!id || applyingPanes.has(pane.id)) continue;
      const template = templates.find((t) => t.id === id);
      // OFF is the default; a Needs-attention template is never written without a person.
      if (!template?.autoUpdate || templateNeedsAttention(template)) continue;
      if (!isTemplateModified(pane.id, id)) continue;
      updateTemplate(id, pane.id);
    }
  };
  const unsubscribe = useAppStore.subscribe((state, prev) => {
    const edited =
      state.panes.length !== prev.panes.length ||
      state.panes.some((pane, index) => pane !== prev.panes[index]);
    if (!edited) return;
    if (timer != null) clearTimeout(timer);
    timer = setTimeout(flush, AUTO_UPDATE_DELAY_MS);
  });
  return () => {
    unsubscribe();
    if (timer != null) clearTimeout(timer);
    timer = null;
  };
}

/** Indicator names shown beneath a template's name in the template menu. */
export function templateIndicatorSummary(t: VelaChartTemplate): string {
  const names = [
    ...(t.indicators?.studies ?? []).map((study) => indicatorTitle(study.type, "")),
    ...(t.indicators?.natives ?? []).map((native) =>
      velaCatalogEntry(native.type)?.title ?? native.type.replace(/-/g, " "),
    ),
  ];
  return [...new Set(names)].join(", ") || "No indicators";
}

/** One-line summary of what the template covers (built-in groups present). */
export function templateSummary(t: VelaChartTemplate): string {
  const groups = Object.keys(t.config ?? {});
  const labels: Record<string, string> = {
    series: "Style",
    candles: "Candles",
    grid: "Grid",
    crosshair: "Crosshair",
    layout: "Scales",
    priceScale: "Price axis",
    timeScale: "Time axis",
    margins: "Margins",
    panes: "Panes",
    marks: "Labels",
    chartTypes: "Overrides",
  };
  const parts = groups.map((g) => labels[g] ?? g).slice(0, 4);
  if (t.indicators) parts.unshift("Indicators");
  if (t.prefs) parts.unshift("Display");
  return parts.join(" · ") || "Custom";
}
