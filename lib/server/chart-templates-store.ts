import "server-only";

import fs from "node:fs";
import path from "node:path";

/** Local on-disk store for chart templates, shared by every browser on this machine. */
const FILE = "chart-templates.json";
const MAX_BYTES = 5_000_000;

function storeDir(): string {
  const override = process.env.MAWS_STATE_DIR?.trim();
  return override ? path.resolve(override) : path.join(process.cwd(), ".maws");
}

function storeFile(): string {
  return path.join(storeDir(), FILE);
}

export type ChartTemplateEnvelope = {
  templateVersion?: number;
  templates: unknown[];
  backups?: Record<string, unknown>;
};

export function isChartTemplateEnvelope(value: unknown): value is ChartTemplateEnvelope {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.templates)) return false;
  if (record.templateVersion !== undefined && typeof record.templateVersion !== "number") return false;
  if (
    record.backups !== undefined &&
    (record.backups == null || typeof record.backups !== "object" || Array.isArray(record.backups))
  ) {
    return false;
  }
  return true;
}

/** Read the stored envelope. `initialized:false` means no file exists yet. */
export function readChartTemplateStore(): {
  initialized: boolean;
  envelope: ChartTemplateEnvelope | null;
} {
  let raw: string;
  try {
    raw = fs.readFileSync(storeFile(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { initialized: false, envelope: null };
    }
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isChartTemplateEnvelope(parsed)) return { initialized: true, envelope: null };
    return { initialized: true, envelope: parsed };
  } catch {
    return { initialized: true, envelope: null };
  }
}

/** Write the envelope atomically with owner-only permissions. */
export function writeChartTemplateStore(envelope: ChartTemplateEnvelope): boolean {
  const raw = JSON.stringify(envelope);
  if (Buffer.byteLength(raw, "utf8") > MAX_BYTES) return false;
  const dir = storeDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = storeFile();
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, raw, { encoding: "utf8", mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* best effort on platforms without POSIX modes */
  }
  return true;
}
