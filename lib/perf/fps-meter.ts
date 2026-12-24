import { useEffect, useState } from "react";

export const STANDARD_REFRESH_RATES = [
  24, 30, 48, 50, 60, 72, 75, 90, 100, 120, 144, 165, 180, 240, 360,
] as const;

export type FpsTone = "green" | "yellow" | "red" | "muted";
export type GpuAccelStatus = "hardware" | "software" | "unavailable" | "unknown";

export interface GpuInfo {
  status: GpuAccelStatus;
  webgl2: boolean;
  renderer: string | null;
}

export interface FpsSnapshot {
  fps: number;
  refreshRate: number;
  lateFrames: number;
  history: readonly FpsTone[];
}

export interface FpsStats {
  fps: number;
  refreshRate: number;
  lateFrames: number;
  ratio: number;
  tone: FpsTone;
  frameTimeMs: number;
  budgetMs: number;
  statusLabel: string;
}

const SOFTWARE_RENDERER_RE = /swiftshader|llvmpipe|softpipe|software|microsoft basic render/i;

let cachedGpuInfo: GpuInfo | null = null;

/**
 * Probe WebGL2 hardware acceleration once per session and release the probe
 * context immediately so we never leak a WebGL context.
 */
export function probeGpuInfo(): GpuInfo {
  if (cachedGpuInfo) return cachedGpuInfo;
  if (typeof document === "undefined") {
    return { status: "unknown", webgl2: false, renderer: null };
  }
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const gl = canvas.getContext("webgl2", { failIfMajorPerformanceCaveat: false });
    if (!gl) {
      cachedGpuInfo = { status: "unavailable", webgl2: false, renderer: null };
      return cachedGpuInfo;
    }
    const debugExt = gl.getExtension("WEBGL_debug_renderer_info");
    const rawRenderer = debugExt
      ? gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL)
      : gl.getParameter(gl.RENDERER);
    const renderer = typeof rawRenderer === "string" && rawRenderer.trim() ? rawRenderer.trim() : null;
    const isSoftware = renderer != null && SOFTWARE_RENDERER_RE.test(renderer);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    cachedGpuInfo = {
      status: isSoftware ? "software" : "hardware",
      webgl2: true,
      renderer,
    };
    return cachedGpuInfo;
  } catch {
    cachedGpuInfo = { status: "unavailable", webgl2: false, renderer: null };
    return cachedGpuInfo;
  }
}

export function gpuTone(status: GpuAccelStatus): FpsTone {
  switch (status) {
    case "hardware":
      return "green";
    case "software":
      return "yellow";
    case "unavailable":
      return "red";
    default:
      return "muted";
  }
}

export function gpuLabel(status: GpuAccelStatus): string {
  switch (status) {
    case "hardware":
      return "WebGL2 (GPU)";
    case "software":
      return "WebGL2 (CPU)";
    case "unavailable":
      return "Canvas2D (No WebGL2)";
    default:
      return "Checking…";
  }
}

/** Snap a raw measured Hz to a standard display refresh rate when within 6%. */
export function snapRefreshRate(rawHz: number): number {
  if (!Number.isFinite(rawHz) || rawHz <= 0) return 60;
  let best: number = STANDARD_REFRESH_RATES[0];
  let bestDiff = Math.abs(rawHz - best);
  for (let i = 1; i < STANDARD_REFRESH_RATES.length; i++) {
    const candidate = STANDARD_REFRESH_RATES[i]!;
    const diff = Math.abs(rawHz - candidate);
    if (diff < bestDiff) {
      best = candidate;
      bestDiff = diff;
    }
  }
  if (bestDiff / best <= 0.06) return best;
  return Math.round(rawHz);
}

/**
 * Estimate the display refresh rate from recent rAF frame deltas (in ms).
 * Uses the 15th-percentile fastest frame interval so occasional app stutters
 * do not drag down the detected monitor refresh rate.
 */
export function measureRefreshRateFromDeltas(deltasMs: readonly number[]): number {
  const valid: number[] = [];
  for (let i = 0; i < deltasMs.length; i++) {
    const d = deltasMs[i]!;
    if (Number.isFinite(d) && d >= 2 && d <= 200) {
      valid.push(d);
    }
  }
  if (valid.length === 0) return 60;
  valid.sort((a, b) => a - b);
  const idx = Math.floor(valid.length * 0.15);
  const sampleMs = valid[idx]!;
  return snapRefreshRate(1000 / sampleMs);
}

/** Derive tone (90% / 60% thresholds), frame timings, and fill ratio. */
export function computeFpsStats(
  fps: number,
  refreshRate: number,
  lateFrames = 0,
): FpsStats {
  const safeHz = refreshRate > 0 ? refreshRate : 60;
  const safeFps = fps > 0 ? fps : 0;
  const ratio = safeFps > 0 ? Math.min(1, safeFps / safeHz) : 0;
  const tone: FpsTone =
    safeFps === 0 ? "muted" : ratio >= 0.9 ? "green" : ratio >= 0.6 ? "yellow" : "red";
  const statusLabel =
    safeFps === 0
      ? "Measuring…"
      : ratio >= 0.9
        ? "Smooth"
        : ratio >= 0.6
          ? "Moderate"
          : "Slow";
  return {
    fps: safeFps,
    refreshRate: safeHz,
    lateFrames: Math.max(0, lateFrames),
    ratio,
    tone,
    frameTimeMs: safeFps > 0 ? 1000 / safeFps : 0,
    budgetMs: 1000 / safeHz,
    statusLabel,
  };
}

/** Compute how many segments of a bar meter should be lit. */
export function filledFpsBars(fps: number, refreshRate: number, totalBars: number): number {
  if (fps <= 0 || totalBars <= 0) return 0;
  const safeHz = refreshRate > 0 ? refreshRate : 60;
  const ratio = Math.min(1, Math.max(0, fps / safeHz));
  return Math.max(1, Math.round(ratio * totalBars));
}

/** Plain-language summary for the hover tooltip. */
export function formatFpsTooltip(stats: FpsStats, gpu: GpuInfo): string {
  const gpuText = gpuLabel(gpu.status);
  if (stats.fps <= 0) {
    return `Measuring frame rate on a ${stats.refreshRate} Hz display · ${gpuText}`;
  }
  const pace =
    stats.tone === "green"
      ? "Running smoothly"
      : stats.tone === "yellow"
        ? "Moderate frame rate"
        : "Slow frame rate";
  return `${pace} at ${stats.fps} FPS on a ${stats.refreshRate} Hz display (${stats.frameTimeMs.toFixed(1)} ms/frame) · ${gpuText}`;
}

/** Parse a raw userAgent into a concise human-readable browser + OS label. */
export function formatBrowserLabel(userAgent?: string): string {
  const ua =
    userAgent ??
    (typeof navigator !== "undefined" ? navigator.userAgent : "");
  if (!ua) return "Unknown";

  const os = /Windows/i.test(ua)
    ? "Windows"
    : /Macintosh|Mac OS X/i.test(ua)
      ? "macOS"
      : /CrOS/i.test(ua)
        ? "ChromeOS"
        : /Android/i.test(ua)
          ? "Android"
          : /iPhone|iPad|iPod/i.test(ua)
            ? "iOS"
            : /Linux/i.test(ua)
              ? "Linux"
              : null;

  const browser =
    /Edg\/(\d+)/.exec(ua)?.[1]
      ? `Edge ${/Edg\/(\d+)/.exec(ua)![1]}`
      : /OPR\/(\d+)/.exec(ua)?.[1]
        ? `Opera ${/OPR\/(\d+)/.exec(ua)![1]}`
        : /Firefox\/(\d+)/.exec(ua)?.[1]
          ? `Firefox ${/Firefox\/(\d+)/.exec(ua)![1]}`
          : /Chrome\/(\d+)/.exec(ua)?.[1]
            ? `Chrome ${/Chrome\/(\d+)/.exec(ua)![1]}`
            : /Version\/(\d+).*Safari\//.exec(ua)?.[1]
              ? `Safari ${/Version\/(\d+).*Safari\//.exec(ua)![1]}`
              : ua;

  return os && browser !== ua ? `${browser} (${os})` : browser;
}

/** Build a structured diagnostics report for Copy for AI. */
export function buildFpsDiagnosticReport(
  stats: FpsStats,
  gpu: GpuInfo,
  userAgent?: string,
): string {
  const lines = [
    "MAWS Display & Frame-Rate Diagnostics",
    `App FPS: ${stats.fps > 0 ? `${stats.fps} FPS` : "Measuring"} (${stats.statusLabel})`,
    `Display Refresh Rate: ${stats.refreshRate} Hz`,
    `Frame Time: ${stats.fps > 0 ? `${stats.frameTimeMs.toFixed(1)} ms` : "—"} (target budget ${stats.budgetMs.toFixed(1)} ms)`,
    `Late Frames (last window): ${stats.lateFrames}`,
    `Chart Renderer: ${gpuLabel(gpu.status)}`,
    `GPU: ${gpu.renderer ?? "Unavailable"}`,
    `Browser: ${formatBrowserLabel(userAgent)}`,
  ];
  if (gpu.status === "unavailable" || gpu.status === "software") {
    lines.push(
      "Note: Hardware WebGL2 is unavailable or software-emulated; charts fall back to slower CPU rendering. Check browser graphics acceleration, chrome://gpu (or edge://gpu), and GPU drivers.",
    );
  } else if (stats.tone === "red" || stats.tone === "yellow") {
    lines.push(
      "Note: Frame rate is below display refresh rate. Check battery/energy-saver throttling, display refresh settings, or competing GPU tabs/apps.",
    );
  }
  return lines.join("\n");
}

const SAMPLE_WINDOW_MS = 500;
const DELTA_BUFFER_SIZE = 48;
const HISTORY_LEN = 30;

/**
 * Lightweight rAF-based FPS, late-frame, and refresh-rate hook.
 * Updates React state at most once per 500ms (and only when values change)
 * so the meter itself never causes frame stutters.
 */
export function useFpsMeter(): { snapshot: FpsSnapshot; gpu: GpuInfo } {
  const [snapshot, setSnapshot] = useState<FpsSnapshot>({
    fps: 0,
    refreshRate: 60,
    lateFrames: 0,
    history: [],
  });
  const [gpu, setGpu] = useState<GpuInfo>({
    status: "unknown",
    webgl2: false,
    renderer: null,
  });

  useEffect(() => {
    setGpu(probeGpuInfo());

    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
      return;
    }

    let rafId = 0;
    let disposed = false;
    let lastTime = performance.now();
    let windowStart = lastTime;
    let lastHistoryPush = lastTime;
    let frames = 0;
    let late = 0;
    let currentHz = 60;
    const deltas: number[] = [];
    const historyBuf: FpsTone[] = [];

    const resetWindow = (now: number) => {
      lastTime = now;
      windowStart = now;
      lastHistoryPush = now;
      frames = 0;
      late = 0;
    };

    const onVisibilityChange = () => {
      if (!document.hidden) {
        deltas.length = 0;
        resetWindow(performance.now());
      }
    };

    const tick = (now: number) => {
      if (disposed) return;
      const dt = now - lastTime;
      lastTime = now;

      if (dt >= 2 && dt <= 200) {
        if (deltas.length >= DELTA_BUFFER_SIZE) deltas.shift();
        deltas.push(dt);
        const budgetMs = 1000 / currentHz;
        if (dt > budgetMs * 1.5) late += 1;
      }

      frames += 1;
      const elapsed = now - windowStart;
      if (elapsed >= SAMPLE_WINDOW_MS) {
        const nextFps = Math.max(1, Math.round((frames * 1000) / elapsed));
        currentHz = measureRefreshRateFromDeltas(deltas);
        const nextLate = late;
        let historyChanged = false;
        if (now - lastHistoryPush >= 1000) {
          lastHistoryPush = now;
          const tone = computeFpsStats(nextFps, currentHz, nextLate).tone;
          if (historyBuf.length >= HISTORY_LEN) historyBuf.shift();
          historyBuf.push(tone);
          historyChanged = true;
        }
        const nextHistory = historyChanged ? [...historyBuf] : null;
        setSnapshot((prev) => {
          if (
            !historyChanged &&
            prev.fps === nextFps &&
            prev.refreshRate === currentHz &&
            prev.lateFrames === nextLate
          ) {
            return prev;
          }
          return {
            fps: nextFps,
            refreshRate: currentHz,
            lateFrames: nextLate,
            history: nextHistory ?? prev.history,
          };
        });
        windowStart = now;
        frames = 0;
        late = 0;
      }

      rafId = window.requestAnimationFrame(tick);
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    rafId = window.requestAnimationFrame(tick);

    return () => {
      disposed = true;
      window.cancelAnimationFrame(rafId);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  return { snapshot, gpu };
}
