/**
 * Chart pan/zoom frame-timing harness (local only — never wired into CI).
 *
 * Serves the app with the e2e disposable setup (scratch DB, throwaway operator,
 * no exchange credentials), logs in through the real login route, feeds the
 * chart from the fake Binance fixture, and measures frame deltas, canvas paints
 * and pointer-to-draw latency in a headed GPU browser.
 *
 *   npm run perf:pan -- --name baseline
 *   npm run perf:pan -- --name dev-chrome --dev --channel chrome
 *   npm run perf:pan -- --name baseline --suite          # full interaction suite
 *   npm run perf:pan -- --name baseline --suite --attribution
 *
 * Modes: production build (default) or `--dev` (next dev, own dist dir).
 * `--suite` measures the whole interaction set (pan, zoom, crosshair, live ticks,
 * drawing drag, replay, multi-chart sync) plus heap over time; `--mem-seconds N`
 * sets the soak length and `--attribution` adds a CPU profile per key scenario.
 * Browsers: `--browser chromium|firefox` (default Chromium) or
 * `--channel chrome|msedge` for installed Chromium browsers.
 * `--browser firefox --external-url https://tradoorterminal.com` profiles the
 * anonymous external chart UI in a fresh context.
 * Writes %USERPROFILE%/maws-perf/<name>.json and prints the summary table.
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium, firefox } from "@playwright/test";
import { APP_PORT } from "./app-port.mjs";
import { createDisposableContext } from "./disposable-bootstrap.mjs";
import {
  FakeBinanceFeed,
  klineEvent,
  minuteKlineRows,
  miniTickerEvent,
} from "../e2e/fake-feed.ts";

const WS_PORT = 8787;
let RUNS = 5; // --runs N overrides (smoke runs only)
const PAN_MS = 5_000;
const HOVER_MS = 5_000;
const DRAG_MS = 3_000;
const REPLAY_MS = 4_000;
const REPLAY_SPEED = "5";
const BUDGET_MS = 1000 / 120;
const OUT_DIR = path.join(os.homedir(), "maws-perf");
const CANDLES = 5_000;
const HEAVY_CANDLES = 20_000;
const SYMBOL = "BTCUSDT";
const PAN_SYNC = {
  symbol: false,
  interval: false,
  crosshair: true,
  time: true,
  dateRange: true,
};

const args = new Map();
for (let i = 2; i < process.argv.length; i += 1) {
  const raw = process.argv[i];
  if (!raw.startsWith("--")) continue;
  const [key, inline] = raw.slice(2).split("=");
  if (inline !== undefined) {
    args.set(key, inline);
  } else if (process.argv[i + 1] && !process.argv[i + 1].startsWith("--")) {
    args.set(key, process.argv[i + 1]);
    i += 1;
  } else {
    args.set(key, "true");
  }
}
const DEV = args.get("dev") === "true";
const BROWSER = args.get("browser") ?? "chromium";
const CHANNEL = args.get("channel") ?? null;
const EXTERNAL_URL = args.get("external-url") ?? null;
const NAME = args.get("name") ?? `${DEV ? "dev" : "prod"}-${CHANNEL ?? "bundled"}`;
const NO_BUILD = args.get("no-build") === "true";
const SWEEP = args.get("sweep") === "true";
const TRACE = args.get("trace") === "true";
const RATES = args.get("rates") === "true";
const SUITE = args.get("suite") === "true";
const DEBUG = args.get("debug") === "true";
const ATTRIBUTION = args.get("attribution") === "true";
const MEM_SECONDS = Math.max(10, Number(args.get("mem-seconds")) || 60);
// --scenario <substring> runs only the matching suite scenarios (setup still runs).
const ONLY = args.get("scenario") ?? null;
const LAYOUT_FILTER = args.get("layout") ?? "both";
if (args.get("runs")) RUNS = Math.max(1, Number(args.get("runs")) || 1);
if (!["chromium", "firefox"].includes(BROWSER)) {
  throw new Error(`unsupported browser "${BROWSER}"; expected chromium or firefox`);
}
if (BROWSER === "firefox" && CHANNEL) {
  throw new Error("--channel is only supported with --browser chromium");
}
if (EXTERNAL_URL && BROWSER !== "firefox") {
  throw new Error("--external-url is supported only with --browser firefox");
}
if (EXTERNAL_URL && new URL(EXTERNAL_URL).hostname !== "tradoorterminal.com") {
  throw new Error("--external-url must use the user-approved tradoorterminal.com host");
}

const disposable = createDisposableContext({ source: {}, purpose: "e2e" });
let server = null;
let feed = null;
let browser = null;
let tickTimer = null;
const sweepCells = [];
const rateCells = [];
let lastSeeded = null;
let paneSeed = null;

function log(...parts) {
  console.log(...parts);
}

/** Where an installed browser lives on Windows (Playwright channels reuse it). */
function channelExecutable(channel) {
  if (process.platform !== "win32") return null;
  const candidates =
    channel === "chrome"
      ? [
          "C:/Program Files/Google/Chrome/Application/chrome.exe",
          "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
          path.join(process.env.LOCALAPPDATA ?? "", "Google/Chrome/Application/chrome.exe"),
        ]
      : channel === "msedge"
        ? [
            "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
            "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
            path.join(process.env.LOCALAPPDATA ?? "", "Microsoft/Edge/Application/msedge.exe"),
          ]
        : [];
  return candidates.find((p) => p && fs.existsSync(p)) ?? null;
}

/** Read-only peek at the Windows per-app GPU preference. Never writes. */
function gpuPreferenceFor(executable) {
  if (process.platform !== "win32" || !executable) return "n/a";
  const base = path.basename(executable).toLowerCase();
  const out = spawnSyncLines([
    "powershell",
    ["-NoProfile", "-Command", 'reg query "HKCU\\Software\\Microsoft\\DirectX\\UserGpuPreferences"'],
  ]);
  const line = out.find((l) => l.toLowerCase().includes(base));
  return line ? line.replace(/\s+/g, " ").trim() : "not set (system default)";
}

function spawnSyncLines([cmd, argv]) {
  try {
    const stdout = execFileSync(cmd, argv, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return stdout.split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

function assertPortAvailable(port) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", () => reject(new Error(
      `MAWS fixed port ${port} is already in use; close the other app before running the performance harness`,
    )));
    probe.once("listening", () => probe.close((error) => (error ? reject(error) : resolve())));
    probe.listen(port, "127.0.0.1");
  });
}

function serverEnv(port, distDir) {
  const env = { ...process.env, ...disposable.env };
  // Disposable sets the e2e port and dist dir; the harness owns both.
  env.MAWS_ALLOWED_ORIGIN = `http://localhost:${port}`;
  env.MAWS_NEXT_DIST_DIR = distDir;
  env.NEXT_PUBLIC_BINANCE_FAPI_WS = `ws://127.0.0.1:${WS_PORT}`;
  env.NEXT_PUBLIC_BINANCE_FAPI_WS_FALLBACK = `ws://127.0.0.1:${WS_PORT}`;
  env.NODE_OPTIONS = `--require ${path.resolve("e2e/server-network-guard.cjs")}`;
  env.NEXT_TELEMETRY_DISABLED = "1";
  for (const name of Object.keys(env)) {
    if (name.startsWith("MAWS_E2E_")) delete env[name];
  }
  return env;
}

function run(command, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      shell: true,
      env,
      stdio: ["ignore", "inherit", "inherit"],
    });
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`${command} exited ${code}`)),
    );
  });
}

/** Kill the whole server tree: on Windows the npx wrapper leaves the real
 *  listener alive, and the next run would fail on EADDRINUSE. */
function stopServer() {
  if (!server || server.killed) return;
  const pid = server.pid;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      server.kill("SIGTERM");
    }
  } catch {
    /* already gone */
  }
}

async function waitFor(url, timeoutMs = 120_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`server did not answer at ${url}`);
}

function readCpuName() {
  return new Promise((resolve) => {
    const child = spawn("powershell", ["-NoProfile", "-Command", "(Get-CimInstance Win32_Processor).Name"]);
    let out = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.on("exit", () => resolve(out.trim().split("\n")[0] ?? "unknown"));
    child.on("error", () => resolve("unknown"));
  });
}

/** Scripted pan: real pointer events for PAN_MS, ~120 moves/second. */
async function pan(page, box, durationMs) {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const before = await cellSnapshot(page);
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  const started = Date.now();
  let step = 0;
  let mid = null;
  while (Date.now() - started < durationMs) {
    const t = (Date.now() - started) / durationMs;
    // Sweep left then back, so the pan moves away from the latest-bar boundary.
    // Same shape as the in-page driver: sweep plus a net drift, so the viewport
    // ends visibly shifted and the pan can be told apart from a splitter drag.
    const amp = Math.min(box.width / 4, 240);
    const dx = -(Math.sin(t * Math.PI * 2) * amp * 0.35 + t * amp);
    await page.mouse.move(cx + dx, cy, { steps: 1 });
    step += 1;
    if (!mid && t >= 0.6) mid = await cellSnapshot(page);
    await new Promise((r) => setTimeout(r, 4));
  }
  await page.mouse.up();
  const after = await cellSnapshot(page);
  return {
    moves: step,
    panDiffPct: assertPanned(before, mid ?? after, after, "pan"),
    panVerified: true,
  };
}

async function wheelBurst(page, box) {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx, cy);
  for (let i = 0; i < 18; i += 1) {
    await page.mouse.wheel(0, -120);
    await new Promise((r) => setTimeout(r, 55));
  }
  return { moves: 0, panVerified: false, wheelEvents: 18 };
}

/**
 * Canvas paint evidence. rAF deltas only prove the main thread was free; this
 * records the frames in which a 2D context actually drew, and the time from
 * each pointermove to the first drawing frame after it.
 */
const PAINT_SCRIPT = () => {
  const proto = CanvasRenderingContext2D.prototype;
  const state = {
    on: false,
    paints: 0,
    paintedFrames: 0,
    frames: 0,
    frameId: 0,
    frameStartedAt: 0,
    frameBudgetMs: 1000 / 120,
    dirty: false,
    pending: [],
    latencies: [],
    moves: 0,
    // A frame that started with a pointer event waiting and still drew nothing.
    pendingMoves: 0,
    missedFrames: 0,
    drewSinceFrame: false,
    // Which canvas layer each draw/text lands on (`data-layer` on every chart
    // canvas): names the layer that actually repaints during an interaction.
    layers: {},
    byPane: {},
    text: {},
    textCalls: 0,
    textMs: 0,
    workerCount: 0,
    transferredCanvases: 0,
    timing: { byPane: {}, byLayer: {}, instrumentationOverheadMs: 0, unmeasuredPrepCalls: 0 },
    lastDraw: null,
    measureName: "",
  };
  const clockSamples = 8192;
  const clockCalibrationStarted = performance.now();
  for (let i = 0; i < clockSamples; i += 1) performance.now();
  state.clockCallUpperBoundMs =
    (performance.now() - clockCalibrationStarted) / clockSamples;
  window.__mawsPaint = state;
  const layerOf = (ctx) => {
    const el = ctx && ctx.canvas;
    const layer = el && el.dataset ? el.dataset.layer : undefined;
    if (layer) return layer;
    if (el && !el.__mawsLayerKey) {
      el.__mawsLayerKey = `canvas-${[...document.querySelectorAll("canvas")].indexOf(el)}`;
    }
    return el?.__mawsLayerKey || "untagged";
  };
  const paneOf = (ctx) => {
    const canvas = ctx && ctx.canvas;
    if (!canvas) return "unknown";
    if (canvas.__mawsPaneKey) return canvas.__mawsPaneKey;
    const cell = canvas.closest?.(".vela-cell");
    const rect = (cell ?? canvas).getBoundingClientRect();
    const key = rect && rect.width > 0 && rect.height > 0
      ? `${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)},${Math.round(rect.height)}`
      : "hidden";
    canvas.__mawsPaneKey = key;
    return key;
  };
  const mark = (ctx) => {
    if (!state.on) return;
    state.paints += 1;
    state.dirty = true;
    state.drewSinceFrame = true;
    const layer = layerOf(ctx);
    state.layers[layer] = (state.layers[layer] ?? 0) + 1;
    const pane = paneOf(ctx);
    if (pane !== "hidden") {
      state.byPane[pane] = state.byPane[pane] ?? {};
      state.byPane[pane][layer] = (state.byPane[pane][layer] ?? 0) + 1;
    }
    if (state.pending.length > 0) {
      const now = performance.now();
      for (const at of state.pending) state.latencies.push(now - at);
      state.pending.length = 0;
    }
  };
  const timingStats = (group, key, layer) => {
    group[key] = group[key] ?? {};
    group[key][layer] = group[key][layer] ?? {
      drawCalls: 0,
      drawMs: 0,
      jsPreparationMs: 0,
      preparationSamples: 0,
      paintedFrames: 0,
      instrumentationOverheadMs: 0,
      methods: {},
      contextKinds: {},
      lastFrame: -1,
    };
    return group[key][layer];
  };
  const timedCall = (ctx, name, original, rest, after) => {
    if (!state.on) return original.apply(ctx, rest);
    const hookStarted = performance.now();
    const callStarted = performance.now();
    let result;
    try {
      result = original.apply(ctx, rest);
    } finally {
      const callEnded = performance.now();
      const drawMs = callEnded - callStarted;
      mark(ctx);
      const layer = layerOf(ctx);
      const pane = paneOf(ctx);
      const frameId = state.frameId;
      const contextKind = ctx?.canvas?.__mawsKind ?? "unknown";
      const previousEnd =
        state.lastDraw?.frameId === frameId
          ? state.lastDraw.endedAt
          : state.frameStartedAt;
      const prepMs = callStarted - previousEnd;
      const prepMeasured =
        Number.isFinite(prepMs) && prepMs >= 0 && prepMs <= state.frameBudgetMs * 2;
      const byPane = timingStats(state.timing.byPane, pane, layer);
      state.timing.byLayer[layer] = state.timing.byLayer[layer] ?? timingStats({}, "all", layer);
      const byLayer = state.timing.byLayer[layer];
      for (const stats of [byPane, byLayer]) {
        stats.drawCalls += 1;
        stats.drawMs += drawMs;
        stats.methods[name] = (stats.methods[name] ?? 0) + 1;
        stats.contextKinds[contextKind] = (stats.contextKinds[contextKind] ?? 0) + 1;
        if (stats.lastFrame !== frameId) {
          stats.paintedFrames += 1;
          stats.lastFrame = frameId;
        }
        if (prepMeasured) {
          stats.jsPreparationMs += prepMs;
          stats.preparationSamples += 1;
        }
      }
      if (!prepMeasured) state.timing.unmeasuredPrepCalls += 1;
      state.lastDraw = { frameId, endedAt: callEnded };
      if (after) after(drawMs);
      const overheadMs = Math.max(0, performance.now() - hookStarted - drawMs);
      state.timing.instrumentationOverheadMs += overheadMs;
      byPane.instrumentationOverheadMs += overheadMs;
      byLayer.instrumentationOverheadMs += overheadMs;
    }
    return result;
  };
  const names = [
    "drawImage",
    "fillRect",
    "strokeRect",
    "fill",
    "stroke",
    "clearRect",
    "fillText",
    "strokeText",
    "putImageData",
  ];
  for (const name of names) {
    const original = proto[name];
    if (typeof original !== "function") continue;
    proto[name] = function instrumented(...rest) {
      return timedCall(this, name, original, rest, (durationMs) => {
        if (name !== "fillText" && name !== "strokeText") return;
        const layer = layerOf(this);
        state.text[layer] = (state.text[layer] ?? 0) + 1;
        state.textCalls += 1;
        state.textMs += durationMs;
      });
    };
  }
  window.addEventListener(
    "pointermove",
    () => {
      if (!state.on) return;
      state.moves += 1;
      state.pendingMoves += 1;
      state.pending.push(performance.now());
      if (state.pending.length > 400) state.pending.shift();
    },
    true,
  );
  // The price/marks layer is WebGL2 (NativeRenderer picks it in "auto" mode), so
  // a 2D-only wrapper would miss the main draw entirely.
  const glProto = window.WebGL2RenderingContext?.prototype;
  if (glProto) {
    for (const name of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced", "clear", "blitFramebuffer"]) {
      const original = glProto[name];
      if (typeof original !== "function") continue;
      glProto[name] = function instrumentedGl(...rest) {
        return timedCall(this, name, original, rest);
      };
    }
  }
  // Tag every canvas with the context kind it actually got, for the inventory.
  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function tagged(type, ...rest) {
    const ctx = getContext.call(this, type, ...rest);
    if (ctx && (type === "2d" || type === "webgl2" || type === "webgl")) {
      if (!this.__mawsKind) this.__mawsKind = type;
    }
    return ctx;
  };
  const transferControlToOffscreen = HTMLCanvasElement.prototype.transferControlToOffscreen;
  if (typeof transferControlToOffscreen === "function") {
    HTMLCanvasElement.prototype.transferControlToOffscreen = function instrumentedTransfer(...rest) {
      this.__mawsTransferred = true;
      state.transferredCanvases += 1;
      return transferControlToOffscreen.apply(this, rest);
    };
  }
  if (typeof window.Worker === "function") {
    const NativeWorker = window.Worker;
    window.Worker = new Proxy(NativeWorker, {
      construct(target, args, newTarget) {
        state.workerCount += 1;
        return Reflect.construct(target, args, newTarget);
      },
    });
  }
  window.__mawsCanvasInventory = () => {
    // One [data-chart-host] wraps the whole grid, so group by the plot's own rect:
    // every canvas inside one cell is inset:0 over the same box.
    const canvases = [...document.querySelectorAll("[data-chart-host] .vela-cell canvas")]
      .map((c) => {
        const rect = c.getBoundingClientRect();
        return {
          el: c,
          rect,
          kind: c.__mawsKind ?? "unknown",
          cssW: Math.round(rect.width),
          cssH: Math.round(rect.height),
          backingW: c.width,
          backingH: c.height,
          dpr: +(c.width / Math.max(1, rect.width)).toFixed(2),
          pixels: c.width * c.height,
        };
      })
      .filter((c) => c.cssW > 0 && c.cssH > 0);
    const groups = new Map();
    for (const c of canvases) {
      const key = `${Math.round(c.rect.left)}x${Math.round(c.rect.top)}:${Math.round(c.rect.width)}x${Math.round(c.rect.height)}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(c);
    }
    return [...groups.entries()].map(([key, list], index) => ({
      pane: index,
      box: key,
      canvases: list
        .sort((a, b) => b.pixels - a.pixels)
        .map(({ el, rect, ...rest }) => rest),
      backingPixels: list.reduce((sum, c) => sum + c.pixels, 0),
    }));
  };
  const loop = () => {
    state.frameId += 1;
    state.frameStartedAt = performance.now();
    if (state.on) {
      state.frames += 1;
      // A move that arrived before this frame and produced no draw by the time
      // the frame ended is a missed frame.
      if (state.pendingMoves > 0 && !state.drewSinceFrame) state.missedFrames += 1;
      state.pendingMoves = 0;
      if (state.dirty) {
        state.paintedFrames += 1;
        state.dirty = false;
      }
      state.drewSinceFrame = false;
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  window.__mawsPaintReset = (frameBudgetMs, scenario = "pan") => {
    state.paints = 0;
    state.paintedFrames = 0;
    state.frames = 0;
    state.frameId = 0;
    state.frameStartedAt = performance.now();
    state.frameBudgetMs = Number(frameBudgetMs) > 0 ? Number(frameBudgetMs) : 1000 / 120;
    state.dirty = false;
    state.pending.length = 0;
    state.latencies.length = 0;
    state.moves = 0;
    state.pendingMoves = 0;
    state.missedFrames = 0;
    state.drewSinceFrame = false;
    state.layers = {};
    state.byPane = {};
    state.text = {};
    state.textCalls = 0;
    state.textMs = 0;
    state.timing = {
      byPane: {},
      byLayer: {},
      instrumentationOverheadMs: 0,
      unmeasuredPrepCalls: 0,
      clockCallUpperBoundMs: state.clockCallUpperBoundMs,
    };
    state.lastDraw = null;
    state.measureName = String(scenario).replace(/[^a-zA-Z0-9._-]/g, "-");
    const startMark = `maws-perf:${state.measureName}:start`;
    const endMark = `maws-perf:${state.measureName}:end`;
    performance.clearMarks(startMark);
    performance.clearMarks(endMark);
    performance.clearMeasures(`maws-perf:${state.measureName}`);
    performance.mark(startMark);
    state.on = true;
  };
  window.__mawsPaintStop = () => {
    state.on = false;
    const measureName = `maws-perf:${state.measureName}`;
    performance.mark(`${measureName}:end`);
    performance.measure(
      measureName,
      `maws-perf:${state.measureName}:start`,
      `${measureName}:end`,
    );
    const cleanGroups = (groups) =>
      Object.fromEntries(
        Object.entries(groups).map(([key, layers]) => [
          key,
          Object.fromEntries(
            Object.entries(layers).map(([layer, stats]) => {
              const clean = { ...stats };
              delete clean.lastFrame;
              return [layer, clean];
            }),
          ),
        ]),
      );
    const cleanLayers = (layers) =>
      Object.fromEntries(
        Object.entries(layers).map(([layer, stats]) => {
          const clean = { ...stats };
          delete clean.lastFrame;
          return [layer, clean];
        }),
      );
    const measure = performance.getEntriesByName(measureName).at(-1);
    return {
      paints: state.paints,
      paintedFrames: state.paintedFrames,
      frames: state.frames,
      missedFrames: state.missedFrames,
      latencies: state.latencies.slice(),
      moves: state.moves,
      layers: state.layers,
      byPane: state.byPane,
      text: state.text,
      textCalls: state.textCalls,
      textMs: +state.textMs.toFixed(1),
      timing: {
        byPane: cleanGroups(state.timing.byPane),
        byLayer: cleanLayers(state.timing.byLayer),
        instrumentationOverheadMs: +state.timing.instrumentationOverheadMs.toFixed(3),
        unmeasuredPrepCalls: state.timing.unmeasuredPrepCalls,
        clockCallUpperBoundMs: +state.timing.clockCallUpperBoundMs.toFixed(6),
        estimatedClockReadOverheadMs: +(
          Object.values(state.timing.byLayer).reduce((sum, stats) => sum + stats.drawCalls, 0) *
          state.timing.clockCallUpperBoundMs *
          2
        ).toFixed(3),
        frameBudgetMs: +state.frameBudgetMs.toFixed(3),
        markMeasureMs: measure ? +measure.duration.toFixed(2) : null,
      },
    };
  };
};

/** The biggest VISIBLE cell: the grid keeps dormant pool cells in the DOM too. */
const visibleCell = `(() => {
  const cells = [...document.querySelectorAll("[data-chart-host] .vela-cell")];
  const scored = cells
    .map((c) => ({ c, r: c.getBoundingClientRect() }))
    .filter((x) => x.r.width > 50 && x.r.height > 50)
    .sort((a, b) => b.r.width * b.r.height - a.r.width * a.r.height);
  return scored[0]?.c ?? null;
})()`;

/**
 * In-page pointer driver: dispatches PointerEvents aligned to rAF, `perFrame`
 * per frame, so the chart sees the ~120/s a 120 Hz mouse produces (and 240/s as
 * an upper bound) instead of the ~65/s a CDP round-trip allows.
 *
 * Split in two phases so the caller can screenshot the chart WHILE the pointer
 * is still down: the live chart re-anchors to the right edge after a release, so
 * a before/after comparison at rest cannot tell a pan from a no-op.
 */
async function rafPanStart(page, perFrame) {
  return page.evaluate(({ perFrameCount, cellExpr }) => {
    const VISIBLE_CELL = () => (0, eval)(cellExpr);
    const cell = VISIBLE_CELL();
    if (!cell) throw new Error("no visible .vela-cell");
    const rect = cell.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    // InputController is attached to the geometry (WebGL2) canvas; hit-testing
    // can land on an overlay in the multi-pane grid, so address it directly.
    const target =
      [...cell.querySelectorAll("canvas")].find((c) => c.__mawsKind === "webgl2") ??
      document.elementFromPoint(cx, cy) ??
      cell;
    // A dedicated id: reusing the real mouse's id 1 after a Playwright drag
    // leaves the events routed to a stale capture target.
    const POINTER_ID = 42;
    const make = (type, x, y, buttons) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: x,
        clientY: y,
        pointerId: POINTER_ID,
        pointerType: "mouse",
        isPrimary: true,
        button: 0,
        buttons,
      });
    target.dispatchEvent(make("pointerdown", cx, cy, 1));
    // Synthetic pointers have no implicit capture; take it so moves continue to
    // reach the controller's gesture handler.
    try {
      target.setPointerCapture?.(POINTER_ID);
    } catch {
      /* capture unsupported for synthetic ids */
    }
    const amp = Math.min(rect.width / 4, 240);
    const state = { target, make, cx, cy, amp, started: performance.now(), dispatched: 0, perFrame: perFrameCount };
    state.pointerId = POINTER_ID;
    state.step = () => {
      const t = (performance.now() - state.started) / 5000;
      if (t >= 0.6) return;
      const dx = -(Math.sin(t * Math.PI * 2) * amp * 0.35 + t * amp);
      for (let i = 0; i < state.perFrame; i += 1) {
        state.target.dispatchEvent(state.make("pointermove", state.cx + dx, state.cy, 1));
        state.dispatched += 1;
      }
      requestAnimationFrame(state.step);
    };
    window.__mawsRafPan = state;
    requestAnimationFrame(state.step);
    return { ok: true };
  }, { perFrameCount: perFrame, cellExpr: visibleCell });
}

async function rafPanFinish(page) {
  return page.evaluate(
    () =>
      new Promise((resolve) => {
        const state = window.__mawsRafPan;
        if (!state) return resolve(0);
        const done = () => {
          state.target.dispatchEvent(state.make("pointerup", state.cx + state.amp, state.cy, 0));
          window.__mawsRafPan = null;
          resolve(state.dispatched);
        };
        const tick = () => {
          const t = (performance.now() - state.started) / 5000;
          if (t >= 1) return done();
          const dx = -(Math.sin(t * Math.PI * 2) * state.amp * 0.35 + t * state.amp);
          for (let i = 0; i < state.perFrame; i += 1) {
            state.target.dispatchEvent(state.make("pointermove", state.cx + dx, state.cy, 1));
            state.dispatched += 1;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
  );
}


/** Playwright-driven drag, split so the mid-drag state can be captured. */
async function panVerified(page, box) {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const amp = Math.min(box.width / 4, 240);
  const before = await cellSnapshot(page);
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  const started = Date.now();
  let step = 0;
  const moveTo = async (t) => {
    const dx = -(Math.sin(t * Math.PI * 2) * amp * 0.35 + t * amp);
    await page.mouse.move(cx + dx, cy, { steps: 1 });
    step += 1;
  };
  while ((Date.now() - started) / PAN_MS < 0.6) {
    await moveTo(Math.min(0.599, (Date.now() - started) / PAN_MS));
    await new Promise((r) => setTimeout(r, 4));
  }
  const mid = await cellSnapshot(page);
  while ((Date.now() - started) / PAN_MS < 1) {
    await moveTo(Math.min(1, (Date.now() - started) / PAN_MS));
    await new Promise((r) => setTimeout(r, 4));
  }
  await page.mouse.up();
  const after = await cellSnapshot(page);
  return { moves: step, panDiffPct: assertPanned(before, mid, after, "playwright") };
}

/** In-page rAF drag, verified the same way. */
async function rafPanVerified(page, perFrame) {
  const before = await cellSnapshot(page);
  await rafPanStart(page, perFrame);
  await page.waitForTimeout(600);
  const mid = await cellSnapshot(page);
  const moves = await rafPanFinish(page);
  const after = await cellSnapshot(page);
  return {
    moves,
    panDiffPct: assertPanned(before, mid, after, `raf${perFrame}`),
    panVerified: true,
  };
}

/** Cell box + a real pixel signature from its 2D canvases. */
async function cellSnapshot(page) {
  const cell = page.locator("[data-chart-host] .vela-cell").first();
  const box = await cell.boundingBox();
  const signature = await cell.evaluate((cellEl) => {
    const sample = (pixels) => {
      let hash = 2166136261;
      for (let i = 0; i < pixels.length; i += 4) {
        hash = Math.imul(hash ^ pixels[i], 16777619);
        hash = Math.imul(hash ^ pixels[i + 1], 16777619);
        hash = Math.imul(hash ^ pixels[i + 2], 16777619);
        hash = Math.imul(hash ^ pixels[i + 3], 16777619);
      }
      return hash >>> 0;
    };
    return [...cellEl.querySelectorAll("canvas")]
      .map((canvas) => {
        if (canvas.width === 0 || canvas.height === 0) return null;
        const w = Math.min(400, Math.floor(canvas.width * 0.3));
        const h = Math.min(120, Math.floor(canvas.height * 0.5));
        const x = Math.max(0, Math.floor(canvas.width * 0.1));
        const y = Math.max(0, Math.floor((canvas.height - h) / 2));
        try {
          if (canvas.__mawsKind === "2d") {
            const ctx = canvas.getContext("2d");
            if (!ctx) return null;
            return sample(ctx.getImageData(x, y, w, h).data);
          }
          // Indicator-free layouts may repaint only the WebGL data canvas.
          if (canvas.__mawsKind === "webgl2") {
            const gl = canvas.getContext("webgl2");
            if (!gl) return null;
            const pixels = new Uint8Array(w * h * 4);
            const binding = gl.getParameter(gl.FRAMEBUFFER_BINDING);
            try {
              gl.bindFramebuffer(gl.FRAMEBUFFER, null);
              gl.readPixels(x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
            } finally {
              gl.bindFramebuffer(gl.FRAMEBUFFER, binding);
            }
            return sample(pixels);
          }
          return null;
        } catch {
          return null;
        }
      })
      .filter((value) => value !== null);
  });
  return { box, signature };
}

/**
 * A splitter drag resizes cells (the box changes); a pan leaves the box alone
 * and repaints different bars. Compare the pixel signature taken mid-drag —
 * the live chart re-anchors on release, so a post-release comparison proves
 * nothing.
 */
function assertPanned(before, mid, after, label) {
  const boxStr = (b) => (b ? `${Math.round(b.width)}x${Math.round(b.height)}@${Math.round(b.x)},${Math.round(b.y)}` : "null");
  if (boxStr(before.box) !== boxStr(after.box)) {
    throw new Error(`${label}: cell box changed (${boxStr(before.box)} → ${boxStr(after.box)}) — the drag resized a splitter, not the viewport`);
  }
  const n = Math.min(before.signature.length, mid.signature.length);
  if (n === 0) throw new Error(`${label}: no readable 2D canvas to verify the pan`);
  let changed = 0;
  for (let i = 0; i < n; i += 1) if (before.signature[i] !== mid.signature[i]) changed += 1;
  const pct = +((changed / n) * 100).toFixed(1);
  if (changed === 0) {
    throw new Error(
      `${label}: no canvas changed mid-drag — the pan did not move the viewport ` +
        `(signature ${JSON.stringify(before.signature)} → ${JSON.stringify(mid.signature)})`,
    );
  }
  return pct;
}

const SAMPLER = () => {
  const state = { deltas: [], long: 0, last: 0, on: false };
  window.__mawsPerf = state;
  const loop = (t) => {
    if (state.on) {
      if (state.last) state.deltas.push(t - state.last);
      state.last = t;
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  try {
    new PerformanceObserver((list) => {
      if (state.on) state.long += list.getEntries().length;
    }).observe({ entryTypes: ["longtask"] });
  } catch {
    /* longtask unsupported */
  }
};

/**
 * Counters that say WHERE the time goes, installed in the test browser only —
 * no app file is patched. They answer what frame timing cannot:
 *   - how often the zustand store rewrites its localStorage key, and how many
 *     bytes it writes (the store flushes 400 ms after a change),
 *   - how many big `JSON.stringify` calls a `set()` triggers and what they cost
 *     (zustand's persist re-serializes the whole payload on EVERY set, before the
 *     write is debounced),
 *   - how many React commits a scenario costs.
 */
const PROBE_SCRIPT = () => {
  const state = {
    storeWrites: 0,
    storeBytes: 0,
    otherWrites: 0,
    stringifyCalls: 0,
    stringifyChars: 0,
    stringifyMs: 0,
    stringifyMax: 0,
    bigStringify: 0,
    bigStringifyChars: 0,
    bigStringifyMs: 0,
    commits: 0,
  };
  window.__mawsProbeState = state;

  // 4 KB: below this a stringify is an ordinary small object, not the workspace.
  const BIG = 4096;
  const stringify = JSON.stringify;
  JSON.stringify = function instrumentedStringify(...rest) {
    const started = performance.now();
    const out = stringify.apply(this, rest);
    const ms = performance.now() - started;
    state.stringifyCalls += 1;
    state.stringifyMs += ms;
    const chars = typeof out === "string" ? out.length : 0;
    state.stringifyChars += chars;
    if (chars > state.stringifyMax) state.stringifyMax = chars;
    if (chars >= BIG) {
      state.bigStringify += 1;
      state.bigStringifyChars += chars;
      state.bigStringifyMs += ms;
    }
    return out;
  };

  const setItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function instrumentedSetItem(key, value) {
    if (typeof key === "string" && key.startsWith("maws.")) {
      state.storeWrites += 1;
      state.storeBytes += typeof value === "string" ? value.length : 0;
    } else {
      state.otherWrites += 1;
    }
    return setItem.call(this, key, value);
  };

  // React calls this hook on every committed root. Present from page start, so
  // React sees it at module init; counts work in a production bundle too.
  if (!window.__REACT_DEVTOOLS_GLOBAL_HOOK__) {
    const hook = {
      supportsFiber: true,
      isDisabled: false,
      renderers: new Map(),
      inject() {},
      checkDCE() {},
      onCommitFiberRoot() {
        state.commits += 1;
      },
      onCommitFiberUnmount() {},
      onPostCommitFiberRoot() {},
      onScheduleFiberRoot() {},
      setStrictMode() {},
      sub() {
        return () => {};
      },
    };
    try {
      Object.defineProperty(window, "__REACT_DEVTOOLS_GLOBAL_HOOK__", {
        value: hook,
        configurable: true,
        writable: true,
      });
    } catch {
      /* a devtools build already owns the hook */
    }
  }

  window.__mawsProbeReset = () => {
    state.storeWrites = 0;
    state.storeBytes = 0;
    state.otherWrites = 0;
    state.stringifyCalls = 0;
    state.stringifyChars = 0;
    state.stringifyMs = 0;
    state.stringifyMax = 0;
    state.bigStringify = 0;
    state.bigStringifyChars = 0;
    state.bigStringifyMs = 0;
    state.commits = 0;
  };
  window.__mawsProbeRead = () => ({ ...state });
};

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarise(deltas, longTasks) {
  const sorted = [...deltas].sort((a, b) => a - b);
  return {
    frames: deltas.length,
    p50: +percentile(sorted, 50).toFixed(2),
    p95: +percentile(sorted, 95).toFixed(2),
    p99: +percentile(sorted, 99).toFixed(2),
    worst: +(sorted[sorted.length - 1] ?? 0).toFixed(2),
    overBudget: deltas.filter((d) => d > BUDGET_MS + 0.4).length,
    over16: deltas.filter((d) => d > 16.7).length,
    longTasks,
  };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return +(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2).toFixed(2);
}

function formatLayerTiming(timing, refreshHz, totalPaintedFrames) {
  const frameBudgetMs = 1000 / refreshHz;
  const formatLayers = (layers) =>
    Object.fromEntries(
      Object.entries(layers ?? {}).map(([layer, stats]) => {
        const drawMs = stats.drawMs;
        const prepMs = stats.jsPreparationMs;
        const frames = stats.paintedFrames;
        const estimatedClockReadOverheadMs =
          stats.drawCalls * timing.clockCallUpperBoundMs * 2;
        return [
          layer,
          {
            ...stats,
            drawMs: +drawMs.toFixed(3),
            drawMsAfterTimerEstimate: +Math.max(0, drawMs - estimatedClockReadOverheadMs).toFixed(3),
            jsPreparationMs: +prepMs.toFixed(3),
            timePerDrawCallMs: +(drawMs / Math.max(1, stats.drawCalls)).toFixed(6),
            estimatedClockReadOverheadMs: +estimatedClockReadOverheadMs.toFixed(3),
            drawBudgetPct: +((drawMs / Math.max(1, frames) / frameBudgetMs) * 100).toFixed(2),
            totalCpuBudgetPct:
              +(((drawMs + prepMs) / Math.max(1, frames) / frameBudgetMs) * 100).toFixed(2),
            sceneDrawBudgetPct:
              +((drawMs / Math.max(1, totalPaintedFrames) / frameBudgetMs) * 100).toFixed(2),
            sceneTotalCpuBudgetPct:
              +(((drawMs + prepMs) / Math.max(1, totalPaintedFrames) / frameBudgetMs) * 100).toFixed(2),
            instrumentationOverheadMs: +stats.instrumentationOverheadMs.toFixed(3),
          },
        ];
      }),
    );
  const formatGroup = (group) =>
    Object.fromEntries(
      Object.entries(group ?? {}).map(([key, layers]) => [key, formatLayers(layers)]),
    );
  return {
    byPane: formatGroup(timing.byPane),
    byLayer: formatLayers(timing.byLayer),
    instrumentationOverheadMs: timing.instrumentationOverheadMs,
    unmeasuredPrepCalls: timing.unmeasuredPrepCalls,
    clockCallUpperBoundMs: timing.clockCallUpperBoundMs,
    estimatedClockReadOverheadMs: timing.estimatedClockReadOverheadMs,
    frameBudgetMs: timing.frameBudgetMs,
    markMeasureMs: timing.markMeasureMs,
    definitions: {
      drawDuration:
        "Synchronous time inside Canvas2D/WebGL draw API calls; WebGL duration is CPU submission time, not GPU execution.",
      jsPreparation:
        "Gap from the prior instrumented draw end, or the harness rAF callback start, to this draw call. It includes intervening JS/host work and is a preparation proxy.",
      frameBudgetPct:
        "Mean draw time per layer-painted frame divided by measured refresh budget; totalCpuBudgetPct also includes the preparation proxy.",
      instrumentationOverhead:
        "Measured wrapper time outside each native draw call. drawMs includes two performance.now reads; drawMsAfterTimerEstimate subtracts an upper-bound clock-call calibration.",
    },
  };
}

function medianLayerTiming(runTimings) {
  const groupMedian = (groupName) => {
    const groups = runTimings.map((timing) => timing?.[groupName] ?? {});
    const keys = [...new Set(groups.flatMap((group) => Object.keys(group)))];
    return Object.fromEntries(
      keys.map((key) => {
        const layers = groups.map((group) => group[key] ?? {});
        const layerNames = [...new Set(layers.flatMap((item) => Object.keys(item)))];
        return [
          key,
          Object.fromEntries(
            layerNames.map((layer) => {
              const entries = layers.map((item) => item[layer] ?? {});
              const fields = [
                "drawCalls",
                "drawMs",
                "drawMsAfterTimerEstimate",
                "jsPreparationMs",
                "preparationSamples",
                "paintedFrames",
                "timePerDrawCallMs",
                "estimatedClockReadOverheadMs",
                "drawBudgetPct",
                "totalCpuBudgetPct",
                "sceneDrawBudgetPct",
                "sceneTotalCpuBudgetPct",
                "instrumentationOverheadMs",
              ];
              return [
                layer,
                Object.fromEntries(
                  fields.map((field) => [
                    field,
                    field === "timePerDrawCallMs"
                      ? medianPrecise(entries.map((entry) => Number(entry[field]) || 0))
                      : median(entries.map((entry) => Number(entry[field]) || 0)),
                  ]),
                ),
              ];
            }),
          ),
        ];
      }),
    );
  };
  const layerMedian = () => {
    const groups = runTimings.map((timing) => timing?.byLayer ?? {});
    const layers = [...new Set(groups.flatMap((group) => Object.keys(group)))];
    return Object.fromEntries(
      layers.map((layer) => {
        const entries = groups.map((group) => group[layer] ?? {});
        const fields = [
          "drawCalls",
          "drawMs",
          "drawMsAfterTimerEstimate",
          "jsPreparationMs",
          "preparationSamples",
          "paintedFrames",
          "timePerDrawCallMs",
          "estimatedClockReadOverheadMs",
          "drawBudgetPct",
          "totalCpuBudgetPct",
          "sceneDrawBudgetPct",
          "sceneTotalCpuBudgetPct",
          "instrumentationOverheadMs",
        ];
        return [
          layer,
          Object.fromEntries(
            fields.map((field) => [
              field,
              field === "timePerDrawCallMs"
                ? medianPrecise(entries.map((entry) => Number(entry[field]) || 0))
                : median(entries.map((entry) => Number(entry[field]) || 0)),
            ]),
          ),
        ];
      }),
    );
  };
  return {
    byPane: groupMedian("byPane"),
    byLayer: layerMedian(),
    definitions: runTimings.find((timing) => timing?.definitions)?.definitions ?? null,
    instrumentationOverheadMs: median(
      runTimings.map((timing) => timing?.instrumentationOverheadMs ?? 0),
    ),
    clockCallUpperBoundMs: medianPrecise(
      runTimings.map((timing) => timing?.clockCallUpperBoundMs ?? 0),
    ),
    estimatedClockReadOverheadMs: median(
      runTimings.map((timing) => timing?.estimatedClockReadOverheadMs ?? 0),
    ),
    unmeasuredPrepCalls: median(runTimings.map((timing) => timing?.unmeasuredPrepCalls ?? 0)),
    frameBudgetMs: median(runTimings.map((timing) => timing?.frameBudgetMs ?? 0)),
    markMeasureMs: median(runTimings.map((timing) => timing?.markMeasureMs ?? 0)),
  };
}

function medianPrecise(values, digits = 6) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return +value.toFixed(digits);
}

async function cdpMetrics(cdp) {
  if (!cdp) return null;
  const { metrics } = await cdp.send("Performance.getMetrics");
  const map = {};
  for (const m of metrics) map[m.name] = m.value;
  return map;
}

const INDICATOR_POOL = ["ema", "sma", "rsi", "macd", "aroon", "bb"];

/** Last path segment of a script URL, for the CPU-profile table. */
function shortUrl(url) {
  if (!url) return "?";
  const parts = url.split("/");
  return parts[parts.length - 1] || "?";
}

/**
 * One CDP CPU profile around a scenario, aggregated by self time.
 *
 * The production bundle mangles function names, so attribution wants `--dev`;
 * the timing pass stays on the production build either way.
 */
async function profileAction(cdp, page, label, action) {
  await cdp.send("Profiler.enable");
  await cdp.send("Profiler.setSamplingInterval", { interval: 250 });
  await cdp.send("Profiler.start");
  const result = await action();
  const { profile } = await cdp.send("Profiler.stop");
  await cdp.send("Profiler.disable");

  const nodes = new Map((profile.nodes ?? []).map((node) => [node.id, node]));
  const self = new Map();
  let totalUs = 0;
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  for (let i = 0; i < samples.length; i += 1) {
    const node = nodes.get(samples[i]);
    if (!node) continue;
    const us = deltas[i] ?? 0;
    totalUs += us;
    const frame = node.callFrame ?? {};
    const key = `${frame.functionName || "(anonymous)"} @ ${shortUrl(frame.url)}:${frame.lineNumber ?? "?"}`;
    self.set(key, (self.get(key) ?? 0) + us);
  }
  const top = [...self.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 25)
    .map(([name, us]) => ({
      name,
      ms: +(us / 1000).toFixed(1),
      pct: +((us / Math.max(1, totalUs)) * 100).toFixed(1),
    }));
  log(
    `${label} profile: ${(totalUs / 1000).toFixed(0)}ms sampled · top ${top[0] ? `${top[0].name} ${top[0].pct}%` : "none"}`,
  );
  return { samples: samples.length, totalMs: +(totalUs / 1000).toFixed(0), top, result };
}

/** Slope of the heap floor over the second half of the soak, in MiB per minute. */
function summariseMemory(samples) {
  if (samples.length < 3) return { slopeMiBPerMin: 0, note: "too few samples" };
  const half = samples.slice(Math.floor(samples.length / 2));
  const n = half.length;
  const meanX = half.reduce((sum, p) => sum + p.t, 0) / n;
  const meanY = half.reduce((sum, p) => sum + p.heapBytes, 0) / n;
  let num = 0;
  let den = 0;
  for (const p of half) {
    num += (p.t - meanX) * (p.heapBytes - meanY);
    den += (p.t - meanX) ** 2;
  }
  const slopeBytesPerSec = den ? num / den : 0;
  const heaps = samples.map((p) => p.heapBytes);
  return {
    firstMiB: +(heaps[0] / 1048576).toFixed(1),
    lastMiB: +(heaps[heaps.length - 1] / 1048576).toFixed(1),
    minMiB: +(Math.min(...heaps) / 1048576).toFixed(1),
    maxMiB: +(Math.max(...heaps) / 1048576).toFixed(1),
    nodesFirst: samples[0].nodes,
    nodesLast: samples[samples.length - 1].nodes,
    slopeMiBPerMin: +((slopeBytesPerSec * 60) / 1048576).toFixed(2),
  };
}

/**
 * Heap samples while the app is actually used: ticks keep arriving and the
 * pointer keeps hovering/zooming, so a rising floor is the app's, not an idle
 * browser's. `Performance.getMetrics` is read from the same CDP session the
 * frame timings use.
 */
/**
 * Cost of one zustand persist write's serialization: the persisted workspace is
 * `JSON.stringify`d on EVERY `set()` (the write itself is debounced 400 ms), so
 * this is what each store update pays — per drawing-drag move, per layout
 * change, per crosshair-synced pane patch.
 */
async function measureSerialization(page, runs = 20) {
  return page.evaluate((count) => {
    const raw = window.localStorage.getItem("maws.workspace.v6");
    if (!raw) return null;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    let chars = 0;
    const started = performance.now();
    for (let i = 0; i < count; i += 1) {
      const out = JSON.stringify(parsed);
      chars = out.length;
    }
    const ms = performance.now() - started;
    return {
      chars,
      kb: +(chars / 1024).toFixed(1),
      runs: count,
      perSetMs: +(ms / count).toFixed(3),
    };
  }, runs);
}

async function memorySoak(page, cdp, box, seconds) {
  const samples = [];
  const started = Date.now();
  let step = 0;
  while (Date.now() - started < seconds * 1000) {
    const offset = 60 + ((step * 37) % Math.max(80, Math.round(box.width - 120)));
    await page.mouse.move(box.x + offset, box.y + box.height * 0.45);
    if (step % 2 === 0) await page.mouse.wheel(0, step % 4 === 0 ? -120 : 120);
    await new Promise((resolve) => setTimeout(resolve, 250));
    step += 1;
    if (step % 8 === 0) {
      const metrics = await cdpMetrics(cdp);
      const heapBytes = Math.round(metrics.JSHeapUsedSize ?? 0);
      samples.push({
        t: +((Date.now() - started) / 1000).toFixed(1),
        heapBytes,
        heapMiB: +(heapBytes / 1048576).toFixed(2),
        nodes: Math.round(metrics.Nodes ?? 0),
        listeners: Math.round(metrics.JSEventListeners ?? 0),
      });
    }
  }
  return { seconds, samples, ...summariseMemory(samples) };
}

/** The workspace's persisted drawing points for pane 0 — the store writes them
 *  on every `drawing:edited`, so a drag can be verified without app hooks. */
async function drawingPoints(page) {
  return page.evaluate(() => {
    try {
      const raw = window.localStorage.getItem("maws.workspace.v6");
      const parsed = raw ? JSON.parse(raw) : null;
      const st = parsed ? (parsed.state ?? parsed) : null;
      const list = st?.panes?.[0]?.drawings ?? [];
      return list.map((d) => ({ tool: d.tool, points: d.points }));
    } catch {
      return null;
    }
  });
}

/**
 * The row of the drawings layer holding the most opaque pixels: for a seeded
 * horizontal ray that is the line itself. Returns backing-pixel y and the same
 * point in CSS pixels, which is where a drag must start.
 */
async function findDrawingRow(page) {
  // Every cell, not just the largest: the pooled grid keeps dormant cells in the
  // DOM, and the seeded drawing belongs to the first pane.
  return page.evaluate(() => {
    const cells = [...document.querySelectorAll("[data-chart-host] .vela-cell")];
    let best = null;
    cells.forEach((cell, cellIndex) => {
      const canvas = cell.querySelector('canvas[data-layer="drawings"]');
      if (!canvas || canvas.width === 0 || canvas.height === 0) return;
      const rect = canvas.getBoundingClientRect();
      if (rect.width < 40 || rect.height < 40) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      let data;
      try {
        data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      } catch {
        return;
      }
      let top = 0;
      let topRow = -1;
      let topX = canvas.width / 2;
      let totalInk = 0;
      let strongInk = 0;
      const rows = [];
      for (let y = 0; y < canvas.height; y += 1) {
        const rowStart = y * canvas.width * 4;
        let hits = 0;
        let strong = 0;
        let xTotal = 0;
        // Every 4th pixel is enough to find a full-width line, at a quarter of the cost.
        // Alpha 8, not 40: an antialiased 1px stroke at low opacity still counts.
        for (let x = 0; x < canvas.width; x += 4) {
          const alpha = data[rowStart + x * 4 + 3];
          if (alpha > 8) {
            hits += 1;
            xTotal += x;
          }
          if (alpha > 100) strong += 1;
        }
        totalInk += hits;
        strongInk += strong;
        if (hits > 0) rows.push({ y, hits });
        if (hits > top) {
          top = hits;
          topRow = y;
          topX = xTotal / hits;
        }
      }
      if (topRow < 0) return;
      const candidate = {
        cellIndex,
        y: topRow,
        pixels: top,
        totalInk,
        strongInk,
        rows: rows.sort((a, b) => b.hits - a.hits).slice(0, 4),
        width: canvas.width,
        height: canvas.height,
        cssX: rect.left + (topX / canvas.width) * rect.width,
        cssY: rect.top + (topRow / canvas.height) * rect.height,
        dpr: +(canvas.height / Math.max(1, rect.height)).toFixed(2),
      };
      if (!best || candidate.totalInk > best.totalInk) best = candidate;
    });
    if (!best) return null;
    // A row of ink has to stand out from the layer's other pixels to be a line.
    return { ...best, weak: best.pixels < best.width / 16 };
  });
}

/**
 * Drags the seeded drawing with browser mouse input and verifies its stored
 * anchor moved, not just the crosshair.
 */
async function drawingDrag(page, point) {
  const before = await drawingPoints(page);
  if (!before || before.length === 0) throw new Error("no drawing in the workspace store to drag");
  // The chart's price scale maps the clicked screen y to a different canvas row;
  // use the painted line's row rather than the original pointer coordinate.
  const grabX = point.x;
  const grabY = point.y;
  await page.mouse.move(grabX, grabY);
  await page.mouse.down();
  const started = Date.now();
  let moves = 0;
  while (Date.now() - started < DRAG_MS) {
    const t = Math.min(1, (Date.now() - started) / DRAG_MS);
    const dy = 3 + Math.sin(t * Math.PI) * 70 + t * 30;
    await page.mouse.move(grabX, grabY + dy, { steps: 1 });
    moves += 1;
    await new Promise((resolve) => setTimeout(resolve, 4));
  }
  await page.mouse.up();
  // The store flushes 400 ms after a change, so read it back after that window.
  await page.waitForTimeout(650);
  const after = await drawingPoints(page);
  const priceBefore = before[0]?.points?.[0]?.price ?? null;
  const priceAfter = after?.[0]?.points?.[0]?.price ?? null;
  const moved =
    priceBefore != null && priceAfter != null ? Math.abs(priceAfter - priceBefore) : 0;
  if (!(moved > 0)) {
    throw new Error("the drawing anchor price did not change — the drag missed the line");
  }
  return { moves, grabY: Math.round(grabY), priceBefore, priceAfter, movedPrice: +moved.toFixed(2) };
}

/** Crosshair sweep: pointer moves only (no buttons), aligned to rAF. */
async function rafHover(page, perFrame, durationMs = HOVER_MS) {
  return page.evaluate(
    ({ perFrameCount, cellExpr, ms }) =>
      new Promise((resolve) => {
        const cell = (0, eval)(cellExpr);
        if (!cell) return resolve({ moves: 0 });
        const rect = cell.getBoundingClientRect();
        const cx = rect.left + rect.width * 0.5;
        const cy = rect.top + rect.height * 0.5;
        const target =
          [...cell.querySelectorAll("canvas")].find((c) => c.__mawsKind === "webgl2") ?? cell;
        const amp = Math.min(rect.width / 4, 200);
        let moves = 0;
        const started = performance.now();
        const step = () => {
          const t = (performance.now() - started) / ms;
          if (t >= 1) return resolve({ moves });
          const dx = Math.sin(t * Math.PI * 2) * amp;
          for (let i = 0; i < perFrameCount; i += 1) {
            target.dispatchEvent(
              new PointerEvent("pointermove", {
                bubbles: true,
                cancelable: true,
                composed: true,
                clientX: cx + dx,
                clientY: cy,
                pointerId: 23,
                pointerType: "mouse",
                isPrimary: true,
                button: 0,
                buttons: 0,
              }),
            );
            moves += 1;
          }
          requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
    { perFrameCount: perFrame, cellExpr: visibleCell, ms: durationMs },
  );
}

/** Wheel zoom in and back out — one zoom gesture, symmetric so the range returns. */
async function wheelZoom(page, box, direction = 1) {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx, cy);
  const steps = 18;
  for (let i = 0; i < steps; i += 1) {
    await page.mouse.wheel(0, direction > 0 ? -120 : 120);
    await new Promise((resolve) => setTimeout(resolve, 55));
  }
  for (let i = 0; i < steps; i += 1) {
    await page.mouse.wheel(0, direction > 0 ? 120 : -120);
    await new Promise((resolve) => setTimeout(resolve, 55));
  }
  return { moves: steps * 2 };
}

/** No interaction: whatever the frame cost is, it comes from the feed ticks. */
async function idleFor(seconds) {
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  return { moves: 0 };
}

function remainingOf(text) {
  const hit = /(\d+)\s*left/.exec(text ?? "");
  return hit ? Number(hit[1]) : null;
}

/** Arm replay in the top bar, then click the plot to pick the starting bar. */
async function startReplay(page, box) {
  const replayButton = page.getByRole("button", { name: /^Replay$/ }).first();
  if ((await replayButton.count()) === 0) return { ok: false, reason: "no Replay button in the top bar" };
  await replayButton.click();
  await page.waitForTimeout(400);
  await page.mouse.click(box.x + box.width * 0.55, box.y + box.height * 0.5);
  try {
    await page.waitForSelector('select:has(option[value="20"])', { timeout: 10_000 });
  } catch {
    return { ok: false, reason: "the replay bar did not appear after the seek click" };
  }
  await startReplaySpeed(page, REPLAY_SPEED);
  return { ok: true };
}

/** Speed is set through the native setter so React's change handler sees it (a
 *  plain .value assignment is swallowed by its value tracker). */
async function startReplaySpeed(page, speed) {
  return page.evaluate((value) => {
    const sel = [...document.querySelectorAll("select")].find((s) =>
      s.querySelector('option[value="20"]'),
    );
    if (!sel) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
    if (setter) setter.call(sel, value);
    else sel.value = value;
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    return sel.value === value;
  }, speed);
}

/**
 * One replay window: the bar is kept alive across runs, but a replay that would
 * run out of history mid-window is restarted from a fresh seek first (so the
 * measured frames are playback, not a reload).
 */
async function replayWindow(page, box, ms) {
  let info = await replayBarInfo(page);
  const left = info.present ? remainingOf(info.text) ?? 0 : 0;
  if (!info.present || left < 60) {
    if (info.present) await exitReplay(page);
    const restarted = await startReplay(page, box);
    if (!restarted.ok) throw new Error(restarted.reason);
    info = await replayBarInfo(page);
  }
  return replayPlayFor(page, ms);
}

/** The replay bar's buttons and its "N left" text, read straight from the DOM
 *  (the bar is rebuilt on every replay event, so Playwright locators go stale). */
async function replayBarInfo(page) {
  return page.evaluate(() => {
    const sel = [...document.querySelectorAll("select")].find((s) =>
      s.querySelector('option[value="20"]'),
    );
    const bar = sel ? sel.parentElement : null;
    if (!bar) return { present: false, buttons: 0, text: "" };
    return {
      present: true,
      buttons: bar.querySelectorAll("button").length,
      text: bar.innerText.replace(/\s+/g, " ").slice(0, 200),
    };
  });
}

/** Press a button of the replay bar by position: 0 Exit, 1 step back, 2 play, 3 step fwd. */
async function clickReplayButton(page, which) {
  return page.evaluate((index) => {
    const sel = [...document.querySelectorAll("select")].find((s) =>
      s.querySelector('option[value="20"]'),
    );
    const bar = sel ? sel.parentElement : null;
    const buttons = bar ? [...bar.querySelectorAll("button")] : [];
    const target = buttons[index];
    if (!target) return false;
    target.click();
    return true;
  }, which);
}

/** Play for the window, reporting how far the cursor advanced. */
async function replayPlayFor(page, ms) {
  const before = await replayBarInfo(page);
  if (!before.present) throw new Error("the replay bar is gone");
  if (before.buttons < 4) throw new Error(`the replay bar has ${before.buttons} buttons — no play control`);
  if (!(await clickReplayButton(page, 2))) throw new Error("could not press play on the replay bar");
  await page.waitForTimeout(ms);
  const after = await replayBarInfo(page);
  return {
    moves: 0,
    barPresent: after.present,
    remainingBefore: remainingOf(before.text),
    remainingAfter: remainingOf(after.text),
  };
}

async function exitReplay(page) {
  await clickReplayButton(page, 0).catch(() => false);
  await page.waitForTimeout(300);
}

/**
 * Arms the Horizontal Ray tool through the real top bar: the quick button when it
 * fits, otherwise the "More tools" flyout. Returns how it was armed, or null.
 */
async function armHray(page) {
  const armed = await page.evaluate(() => {
    const visible = (el) => el.getClientRects().length > 0;
    const direct = [...document.querySelectorAll('[aria-label="Horizontal Ray"]')].find(visible);
    if (direct) {
      direct.click();
      return "direct";
    }
    const more = [...document.querySelectorAll('[aria-label^="More tools"]')].find(visible);
    if (!more) return null;
    more.click();
    return "more";
  });
  if (!armed) return null;
  if (armed === "more") {
    await page.waitForTimeout(250);
    const clicked = await page.evaluate(() => {
      const row = [...document.querySelectorAll(".maws-more-panel [aria-label]")].find(
        (el) => el.getAttribute("aria-label") === "Horizontal Ray",
      );
      if (!row) return false;
      row.click();
      return true;
    });
    if (!clicked) return null;
  }
  return armed;
}

/** Persisted workspace fields this harness can read back without app hooks. */
async function debugState(page, tag) {
  return page.evaluate((label) => {
    let st = null;
    try {
      const raw = window.localStorage.getItem("maws.workspace.v6");
      const parsed = raw ? JSON.parse(raw) : null;
      st = parsed ? (parsed.state ?? parsed) : null;
    } catch {
      /* unreadable */
    }
    const cells = [...document.querySelectorAll("[data-chart-host] .vela-cell")].map((c) => {
      const r = c.getBoundingClientRect();
      return `${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}`;
    });
    return {
      tag: label,
      drawingTool: st?.drawingTool ?? null,
      drawingsHidden: st?.drawingsHidden ?? null,
      activePaneId: st?.activePaneId ?? null,
      panes: (st?.panes ?? []).map((p) => ({ id: p.id, drawings: (p.drawings ?? []).length })),
      cells,
    };
  }, tag);
}

/** Creates the drawing the way a user does (arm the tool, click the plot) and
 *  verifies it landed on the drawings layer. */
/** One click on the plot through the chart's own pointer path (the geometry
 *  canvas, like the pan driver) — a real mouse click does not reach the same
 *  coordinate mapping and leaves a degenerate anchor. */
async function clickPlot(page, x, y) {
  return page.evaluate(
    ({ cx, cy, cellExpr }) => {
      const cell = (0, eval)(cellExpr);
      if (!cell) return false;
      const target =
        [...cell.querySelectorAll("canvas")].find((c) => c.__mawsKind === "webgl2") ?? cell;
      const make = (type, buttons) =>
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          composed: true,
          clientX: cx,
          clientY: cy,
          pointerId: 61,
          pointerType: "mouse",
          isPrimary: true,
          button: 0,
          buttons,
        });
      target.dispatchEvent(make("pointerdown", 1));
      target.dispatchEvent(make("pointerup", 0));
      return true;
    },
    { cx: x, cy: y, cellExpr: visibleCell },
  );
}

async function createDrawing(page, box) {
  const armed = await armHray(page);
  if (!armed) return { ok: false, reason: "the Horizontal Ray tool was not reachable in the top bar" };
  const x = box.x + box.width * 0.5;
  const y = box.y + box.height * 0.35;
  await clickPlot(page, x, y);
  await page.waitForTimeout(650);
  let drawings = await drawingPoints(page);
  if (!drawings || drawings.length === 0) {
    // Some builds want a second click to finish the anchor.
    await clickPlot(page, x, y);
    await page.waitForTimeout(650);
    drawings = await drawingPoints(page);
  }
  // Back to the cursor tool, so the drag moves the drawing instead of drawing more.
  await page.keyboard.press("Escape").catch(() => {});
  if (!drawings || drawings.length === 0) {
    return { ok: false, reason: "the chart recorded no drawing after the placement click" };
  }
  const line = await findDrawingRow(page);
  if (!line) return { ok: false, reason: "the drawing has no visible line to drag" };
  return { ok: true, armed, x: line.cssX, y: line.cssY, drawings: drawings.length };
}

/** The app's own persisted layout: panes, indicator entries, VPVR switch. */
async function seedLayout(page, { panes, indicators, vpvr, sync, magnet }) {
  if (!Array.isArray(paneSeed) || paneSeed.length < panes) {
    throw new Error(`cannot seed ${panes} panes from the ${paneSeed?.length ?? 0} pane baseline`);
  }
  const natives = [
    ...(indicators >= 1 ? ["volume"] : []),
    ...(vpvr ? [{ type: "vpvr" }] : []),
    ...INDICATOR_POOL.slice(0, Math.max(0, indicators - 1)).map((type) => ({ type })),
  ];
  // Run BEFORE the app boots: written from the page, a seed races the store's own
  // 400ms-debounced flush and the app happily rehydrates its old layout over it.
  await page.addInitScript(
    ({ paneCount, nativeList, syncState, magnetState, paneStates }) => {
      const key = "maws.workspace.v6";
      const raw = window.localStorage.getItem(key);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const state = parsed.state ?? parsed;
      state.layoutCount = paneCount;
      if (syncState) state.layoutSync = syncState;
      if (magnetState !== null) state.magnet = magnetState;
      state.panes = paneStates.slice(0, paneCount).map((pane) => ({
        ...pane,
        // Stated every seed, so a previous scenario's drawing cannot leak on in.
        drawings: [],
        velaState: { ...(pane.velaState ?? {}), indicators: { natives: nativeList, manifest: [] } },
      }));
      window.localStorage.setItem(key, JSON.stringify(parsed));
    },
    {
      paneCount: panes,
      nativeList: natives,
      syncState: sync ?? null,
      magnetState: magnet ?? null,
      paneStates: paneSeed,
    },
  );
  await page.reload();
  await page.waitForSelector("[data-chart-host]", { timeout: 180_000 });
  await page
    .waitForFunction(
      ({ expected }) => document.querySelectorAll("[data-chart-host]").length >= expected,
      { expected: panes },
      { timeout: 30_000 },
    )
    .catch(() => {});
  await page.waitForTimeout(2500);
  await page.bringToFront();
  const confirmed = await page.evaluate(() => {
    const raw = window.localStorage.getItem("maws.workspace.v6");
    const parsed = raw ? JSON.parse(raw) : null;
    const state = parsed ? (parsed.state ?? parsed) : null;
    const list = state?.panes ?? [];
    const first = list[0]?.velaState?.indicators?.natives ?? [];
    return {
      panes: list.length,
      layoutCount: state?.layoutCount ?? 0,
      indicators: first.length,
      vpvr: first.some((n) => (typeof n === "string" ? n : n?.type) === "vpvr") ? 1 : 0,
      hosts: document.querySelectorAll("[data-chart-host]").length,
      visibleCells: [...document.querySelectorAll("[data-chart-host] .vela-cell")].filter((cell) => {
        const rect = cell.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }).length,
      canvases: document.querySelectorAll("[data-chart-host] .vela-cell canvas").length,
    };
  });
  return { confirmed, natives };
}

const TRACE_CATEGORIES = [
  "devtools.timeline",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.timeline.frame",
  "v8",
  "v8.execute",
  "disabled-by-default-v8.cpu_profiler",
  "blink.user_timing",
  "gpu",
  "cc",
  "viz",
  "toplevel",
];

/** One CDP trace of a single pan, written as raw trace JSON. */
async function recordTrace(cdp, page, box, file, frameBudgetMs) {
  const stream = fs.createWriteStream(file);
  stream.write('{"traceEvents":[');
  let written = 0;
  const onChunk = (payload) => {
    for (const event of payload.value) {
      stream.write((written === 0 ? "" : ",") + JSON.stringify(event));
      written += 1;
    }
  };
  cdp.on("Tracing.dataCollected", onChunk);
  const complete = new Promise((resolve) => cdp.once("Tracing.tracingComplete", resolve));
  await cdp.send("Tracing.start", {
    categories: TRACE_CATEGORIES.join(","),
    options: "sampling-frequency=1000",
    transferMode: "ReportEvents",
  });
  await page.evaluate((frameBudgetMs) => {
    window.__mawsPaintReset(frameBudgetMs, "pan-4pane-trace");
    const sampler = window.__mawsPerf;
    sampler.deltas = [];
    sampler.long = 0;
    sampler.last = 0;
    sampler.on = true;
  }, frameBudgetMs);
  const beforeMetrics = await cdpMetrics(cdp);
  const startedAt = Date.now();
  const result = await pan(page, box, PAN_MS);
  const elapsedMs = Date.now() - startedAt;
  const afterMetrics = await cdpMetrics(cdp);
  const paint = await page.evaluate(() => {
    window.__mawsPerf.on = false;
    return {
      paint: window.__mawsPaintStop(),
      deltas: window.__mawsPerf.deltas,
      longTasks: window.__mawsPerf.long,
    };
  });
  await cdp.send("Tracing.end");
  await complete;
  cdp.off("Tracing.dataCollected", onChunk);
  stream.write("]}");
  await new Promise((resolve) => stream.end(resolve));
  return {
    ...result,
    elapsedMs,
    taskMs: Math.round((afterMetrics.TaskDuration - beforeMetrics.TaskDuration) * 1000),
    ...paint,
  };
}

async function externalCanvasInventory(page) {
  return page.evaluate(() => {
    const canvases = [...document.querySelectorAll("canvas")].map((canvas, index) => {
      const rect = canvas.getBoundingClientRect();
      return {
        index,
        kind: canvas.__mawsKind ?? "unknown",
        transferredToOffscreen: canvas.__mawsTransferred ?? false,
        layer: canvas.dataset?.layer ?? `canvas-${index}`,
        cssW: Math.round(rect.width),
        cssH: Math.round(rect.height),
        backingW: canvas.width,
        backingH: canvas.height,
        left: Math.round(rect.left),
        top: Math.round(rect.top),
      };
    });
    const groups = new Map();
    for (const canvas of canvases) {
      if (canvas.cssW < 50 || canvas.cssH < 50) continue;
      const key = `${canvas.left},${canvas.top},${canvas.cssW},${canvas.cssH}`;
      groups.set(key, [...(groups.get(key) ?? []), canvas]);
    }
    const charts = [...groups.values()]
      .map((layers) => ({
        box: {
          x: layers[0].left,
          y: layers[0].top,
          width: layers[0].cssW,
          height: layers[0].cssH,
        },
        layers,
        backingPixels: layers.reduce((sum, layer) => sum + layer.backingW * layer.backingH, 0),
      }))
      .sort((a, b) => b.box.width * b.box.height - a.box.width * a.box.height);
    const largest = charts[0];
    const hit = largest
      ? document.elementFromPoint(
          largest.box.x + largest.box.width / 2,
          largest.box.y + largest.box.height / 2,
        )
      : null;
    return {
      charts,
      canvases,
      workerCount: window.__mawsPaint?.workerCount ?? 0,
      transferredCanvases: window.__mawsPaint?.transferredCanvases ?? 0,
      offscreenCanvasAvailable: typeof OffscreenCanvas === "function",
      hitTest: hit
        ? { tag: hit.tagName, className: String(hit.className ?? ""), isCanvas: hit.tagName === "CANVAS" }
        : null,
      webgl2Available: typeof WebGL2RenderingContext === "function",
      longTaskObserver:
        typeof PerformanceObserver !== "undefined" &&
        PerformanceObserver.supportedEntryTypes?.includes("longtask") === true,
    };
  });
}

async function externalPan(page, box) {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const amp = Math.min(box.width / 4, 240);
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  const started = Date.now();
  let moves = 0;
  while (Date.now() - started < PAN_MS) {
    const t = (Date.now() - started) / PAN_MS;
    const dx = Math.sin(t * Math.PI * 2) * amp * 0.35 + t * amp;
    await page.mouse.move(cx + dx, cy, { steps: 1 });
    moves += 1;
    await new Promise((resolve) => setTimeout(resolve, 4));
  }
  await page.mouse.up();
  return { moves, panVerified: false };
}

async function externalZoom(page, box) {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx, cy);
  for (let i = 0; i < 18; i += 1) {
    await page.mouse.wheel(0, -120);
    await new Promise((resolve) => setTimeout(resolve, 55));
  }
  return { moves: 0, panVerified: false };
}

async function measureExternalScenario(
  page,
  label,
  action,
  refreshHz,
  runsCount,
  canvasTimingAvailable,
  longTaskObserver,
) {
  const runs = [];
  for (let i = 0; i < runsCount; i += 1) {
    await page.bringToFront();
    await page.evaluate(({ frameBudgetMs, scenario }) => {
      window.__mawsPerf.deltas = [];
      window.__mawsPerf.long = 0;
      window.__mawsPerf.last = 0;
      window.__mawsPerf.on = true;
      window.__mawsPaintReset(frameBudgetMs, scenario);
    }, { frameBudgetMs: 1000 / refreshHz, scenario: label });
    const startedAt = Date.now();
    const result = await action();
    const elapsedMs = Date.now() - startedAt;
    const raw = await page.evaluate(() => {
      window.__mawsPerf.on = false;
      return {
        deltas: window.__mawsPerf.deltas,
        longTasks: window.__mawsPerf.long,
        paint: window.__mawsPaintStop(),
      };
    });
    const frameStats = summarise(raw.deltas, raw.longTasks);
    const latencies = [...raw.paint.latencies].sort((a, b) => a - b);
    const layerTiming = canvasTimingAvailable
      ? formatLayerTiming(raw.paint.timing, refreshHz, raw.paint.paintedFrames)
      : null;
    runs.push({
      ...frameStats,
      longTasks: longTaskObserver ? frameStats.longTasks : null,
      elapsedMs,
      moves: result.moves,
      panVerified: result.panVerified,
      paintFps: canvasTimingAvailable
        ? +(raw.paint.paintedFrames / (elapsedMs / 1000)).toFixed(1)
        : null,
      paintFrames: canvasTimingAvailable ? raw.paint.paintedFrames : null,
      paintCalls: canvasTimingAvailable ? raw.paint.paints : null,
      pointerMoves: raw.paint.moves,
      textCalls: canvasTimingAvailable ? raw.paint.textCalls : null,
      textMs: canvasTimingAvailable ? raw.paint.textMs : null,
      toDrawP50: canvasTimingAvailable ? +percentile(latencies, 50).toFixed(2) : null,
      toDrawP95: canvasTimingAvailable ? +percentile(latencies, 95).toFixed(2) : null,
      toDrawP99: canvasTimingAvailable ? +percentile(latencies, 99).toFixed(2) : null,
      instrumentationOverheadMs: layerTiming?.instrumentationOverheadMs ?? null,
      layerTiming,
    });
  }
  const fields = [
    "frames",
    "p50",
    "p95",
    "p99",
    "worst",
    "longTasks",
    "moves",
    "elapsedMs",
    "paintFps",
    "paintFrames",
    "paintCalls",
    "pointerMoves",
    "textCalls",
    "textMs",
    "toDrawP50",
    "toDrawP95",
    "toDrawP99",
    "instrumentationOverheadMs",
  ];
  return {
    runs,
    median: Object.fromEntries(
      fields.map((field) => {
        const values = runs
          .map((run) => run[field])
          .filter((value) => typeof value === "number" && Number.isFinite(value));
        return [field, values.length ? median(values) : null];
      }),
    ),
    layerTiming: canvasTimingAvailable
      ? medianLayerTiming(runs.map((run) => run.layerTiming))
      : null,
  };
}

async function profileExternalFirefox() {
  const browser = await firefox.launch({ headless: false });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.addInitScript(PAINT_SCRIPT);
    await context.addInitScript(SAMPLER);
    const page = await context.newPage();
    page.on("pageerror", (error) => log(`  Tradoor page error: ${error.message.slice(0, 240)}`));
    await page.goto(EXTERNAL_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForFunction(
      () => [...document.querySelectorAll("canvas")].some((canvas) => {
        const rect = canvas.getBoundingClientRect();
        return rect.width >= 50 && rect.height >= 50;
      }),
      undefined,
      { timeout: 60_000 },
    );
    await page.waitForTimeout(5000);
    const inventory = await externalCanvasInventory(page);
    const chart = inventory.charts[0];
    if (!chart) throw new Error("Tradoor did not expose a visible chart canvas in Firefox");
    const canvasTimingAvailable = inventory.transferredCanvases === 0;
    const refresh = await page.evaluate(
      () => new Promise((resolve) => {
        const deltas = [];
        let last = 0;
        const sample = (time) => {
          if (last) deltas.push(time - last);
          last = time;
          if (deltas.length < 120) requestAnimationFrame(sample);
          else resolve(deltas);
        };
        requestAnimationFrame(sample);
      }),
    );
    const refreshHz = +(
      1000 / percentile([...refresh].sort((a, b) => a - b), 50)
    ).toFixed(1);
    const renderer = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      const gl = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
      const info = gl?.getExtension("WEBGL_debug_renderer_info");
      return info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : "WebGL renderer unavailable";
    });
    const results = {
      pan: await measureExternalScenario(
        page,
        "tradoor-pan",
        () => externalPan(page, chart.box),
        refreshHz,
        RUNS,
        canvasTimingAvailable,
        inventory.longTaskObserver,
      ),
      zoom: await measureExternalScenario(
        page,
        "tradoor-zoom",
        () => externalZoom(page, chart.box),
        refreshHz,
        RUNS,
        canvasTimingAvailable,
        inventory.longTaskObserver,
      ),
    };
    const payload = {
      name: NAME,
      takenAt: new Date().toISOString(),
      target: new URL(EXTERNAL_URL).origin,
      safeMode: "Fresh unauthenticated Firefox context; no account or trading controls used.",
      machine: {
        browser: "firefox",
        browserVersion: browser.version(),
        executablePath: firefox.executablePath(),
        viewport: "1440x900",
        refreshHz,
        frameBudgetMs: +(1000 / refreshHz).toFixed(3),
        cpu: await readCpuName(),
        webglRenderer: renderer,
        webglSoftwareRenderer: /swiftshader|llvmpipe|warp|software/i.test(renderer),
        longTaskObserver: inventory.longTaskObserver,
        taskDurationMetrics: "Unavailable: Playwright Firefox has no CDP Performance.getMetrics.",
        compositorMetrics: "Unavailable: this harness does not collect Firefox compositor traces.",
        timingInstrumentation:
          "Harness-injected Canvas2D and WebGL2 wrappers; no product renderer hooks.",
        canvasTimingAvailable,
        canvasTimingScope: canvasTimingAvailable
          ? "Page-realm canvas calls only."
          : "Unavailable: canvases were transferred to OffscreenCanvas; page-realm wrappers cannot time worker drawing.",
      },
      chartInventory: inventory,
      scenarios: results,
    };
    const file = path.join(OUT_DIR, `${NAME}.json`);
    fs.writeFileSync(file, JSON.stringify(payload, null, 2));
    log(
      `Tradoor Firefox ${browser.version()} · ${refreshHz}Hz · ${renderer} · ${inventory.charts.length} visible canvas groups`,
    );
    for (const [label, result] of Object.entries(results)) {
      const m = result.median;
      if (canvasTimingAvailable) {
        log(
          `${label}: raf p95 ${m.p95}ms · p99 ${m.p99}ms · paint ${m.paintFps}fps · pointer→draw p95 ${m.toDrawP95}ms · text ${m.textCalls} calls/${m.textMs}ms`,
        );
      } else {
        log(
          `${label}: raf p95 ${m.p95}ms · p99 ${m.p99}ms · canvas paint timing unavailable (OffscreenCanvas worker)`,
        );
      }
    }
    log(`saved ${file}`);
  } finally {
    await browser.close();
  }
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const executable = CHANNEL ? channelExecutable(CHANNEL) : null;
  if (CHANNEL && !executable) {
    log(`channel "${CHANNEL}" is not installed on this machine — skipped (no JSON written)`);
    return;
  }
  if (EXTERNAL_URL) {
    await profileExternalFirefox();
    return;
  }

  const port = APP_PORT;
  await assertPortAvailable(port);
  const distDir = DEV ? ".next-perf-dev" : ".next-perf";
  const base = `http://localhost:${port}`;
  const env = serverEnv(port, distDir);

  if (DEV) {
    log(`starting dev server on ${port} (distDir ${distDir}) …`);
    server = spawn("npx", ["next", "dev", "-p", String(port)], {
      shell: true,
      env,
      stdio: ["ignore", "ignore", "inherit"],
    });
  } else {
    if (!NO_BUILD) {
      log(`building (distDir ${distDir}) …`);
      await run("npx next build", env);
    }
    log(`starting production server on ${port} …`);
    server = spawn("npx", ["next", "start", "-p", String(port)], {
      shell: true,
      env,
      stdio: ["ignore", "ignore", "inherit"],
    });
  }
  await waitFor(`${base}/api/liveness`, DEV ? 300_000 : 120_000);

  feed = new FakeBinanceFeed(WS_PORT);
  let price = 64_230.1;
  const setTickRate = (perSecond) => {
    if (tickTimer) clearInterval(tickTimer);
    tickTimer = setInterval(() => {
      price += (Math.random() - 0.5) * 6;
      const nowSec = Math.floor(Date.now() / 1000);
      const minute = Math.floor(nowSec / 60) * 60;
      feed.broadcast(klineEvent(`${SYMBOL.toLowerCase()}@kline_1m`, SYMBOL, "1m", minute, price));
      feed.broadcast(miniTickerEvent(`${SYMBOL.toLowerCase()}@miniTicker`, SYMBOL, price, Date.now()));
    }, Math.round(1000 / perSecond));
  };
  setTickRate(10);

  const launchOptions = { headless: false };
  if (BROWSER === "chromium") {
    launchOptions.args = [
      "--enable-gpu",
      "--ignore-gpu-blocklist",
      "--enable-gpu-rasterization",
      // A headed window that is occluded or unfocused is throttled to 1 rAF/s
      // (or paused entirely), which would fake 1000ms frames. Keep it painting.
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--disable-background-timer-throttling",
      "--disable-features=CalculateNativeWinOcclusion",
    ];
  }
  if (CHANNEL) launchOptions.channel = CHANNEL;
  const browserType = BROWSER === "firefox" ? firefox : chromium;
  browser = await browserType.launch(launchOptions);
  const browserVersion = browser.version();
  const browserSession =
    BROWSER === "chromium" ? await browser.newBrowserCDPSession() : null;
  let sysInfo = null;
  if (browserSession) {
    try {
      sysInfo = await browserSession.send("SystemInfo.getInfo");
    } catch {
      /* older builds */
    }
    await browserSession.detach().catch(() => {});
  }
  const gpuDevice = sysInfo?.gpu?.devices?.[0] ?? null;
  const features = sysInfo?.gpu?.featureStatus ?? {};
  const canvasAccelerated = features.canvas ?? features["gpu_compositing"] ?? "unknown";
  const executablePath = CHANNEL ? executable : browserType.executablePath();

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(PAINT_SCRIPT);
  await context.addInitScript(SAMPLER);
  await context.addInitScript(PROBE_SCRIPT);
  const login = await context.request.post(`${base}/api/auth/login`, {
    headers: { origin: base },
    data: { password: disposable.password },
  });
  if (login.status() !== 200) {
    const body = await login.text();
    // Status + a short reason only: never the request body or any env value.
    throw new Error(`login failed: ${login.status()} ${body.slice(0, 120)}`);
  }

  let klineRows = minuteKlineRows(CANDLES);
  const page = await context.newPage();
  if (BROWSER === "firefox") {
    page.on("pageerror", (error) => log(`  Firefox page error: ${error.message.slice(0, 240)}`));
    page.on("console", (message) => {
      if (message.type() === "error") log(`  Firefox console error: ${message.text().slice(0, 240)}`);
    });
  }
  const cdp = BROWSER === "chromium" ? await context.newCDPSession(page) : null;
  if (cdp) await cdp.send("Performance.enable");
  await page.bringToFront();
  await page.route("**/api/binance/klines*", (route) => route.fulfill({ json: klineRows }));
  await page.route("**/api/binance/symbols*", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/binance/ticker*", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/news/**", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/calendar/**", (route) => route.fulfill({ json: [] }));

  await page.goto(base, { waitUntil: BROWSER === "firefox" ? "domcontentloaded" : "load" });
  await page.waitForSelector("[data-chart-host]", { timeout: DEV ? 240_000 : 90_000 });
  await page.waitForTimeout(DEV ? 4000 : 3000);
  paneSeed = await page.evaluate(() => {
    const raw = window.localStorage.getItem("maws.workspace.v6");
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const state = parsed.state ?? parsed;
    return Array.isArray(state.panes) ? state.panes : null;
  });
  if (!paneSeed || paneSeed.length < 4) {
    throw new Error(`expected at least 4 persisted pane seeds, found ${paneSeed?.length ?? 0}`);
  }

  await page.bringToFront();
  const refresh = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const times = [];
        let last = 0;
        const loop = (t) => {
          if (last) times.push(t - last);
          last = t;
          if (times.length < 120) requestAnimationFrame(loop);
          else resolve(times);
        };
        requestAnimationFrame(loop);
      }),
  );
  const sortedRefresh = [...refresh].sort((a, b) => a - b);
  const refreshHz = +(1000 / percentile(sortedRefresh, 50)).toFixed(1);
  const adapter = await page.evaluate(() => {
    try {
      const c = document.createElement("canvas");
      const gl = c.getContext("webgl");
      const info = gl?.getExtension("WEBGL_debug_renderer_info");
      return info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : "unknown";
    } catch {
      return "unknown";
    }
  });

  if (refreshHz < 30) {
    throw new Error(
      `refresh measured ${refreshHz}Hz — the browser window is throttled (occluded/minimised); numbers would be meaningless`,
    );
  }

  const box = await page.locator("[data-chart-host]").first().boundingBox();
  if (!box) throw new Error("chart host has no box");

  const results = {};
  const wanted = (label) => !ONLY || label.includes(ONLY);
  const measure = async (label, action, options = {}) => {
    if (!wanted(label)) {
      log(`${label}: skipped (--scenario ${ONLY})`);
      return;
    }
    const runs = [];
    let attempts = 0;
    while (runs.length < RUNS && attempts < RUNS + 3) {
      attempts += 1;
      await page.bringToFront();
      await page.evaluate(({ frameBudgetMs, scenario }) => {
        const s = window.__mawsPerf;
        s.deltas = [];
        s.long = 0;
        s.last = 0;
        s.on = true;
        window.__mawsPaintReset(frameBudgetMs, scenario);
        window.__mawsProbeReset();
      }, { frameBudgetMs: 1000 / refreshHz, scenario: label });
      const before = await cdpMetrics(cdp);
      const startedAt = Date.now();
      const result = await action();
      const moves = typeof result === "number" ? result : (result?.moves ?? 0);
      const elapsedMs = Date.now() - startedAt;
      const panDiffPct =
        typeof result === "number" ? 0 : (result.panDiffPct ?? 0);
      const panVerified =
        typeof result === "number" ? null : (result?.panVerified ?? null);
      const afterMetrics = await cdpMetrics(cdp);
      const raw = await page.evaluate(() => {
        const s = window.__mawsPerf;
        s.on = false;
        return {
          deltas: s.deltas,
          long: s.long,
          paint: window.__mawsPaintStop(),
          probe: window.__mawsProbeRead(),
        };
      });
      const layerTiming = formatLayerTiming(
        raw.paint.timing,
        refreshHz,
        raw.paint.paintedFrames,
      );
      const summary = summarise(raw.deltas, raw.long);
      const paintLatencies = [...raw.paint.latencies].sort((a, b) => a - b);
      const paintFps = +(raw.paint.paintedFrames / (elapsedMs / 1000)).toFixed(1);
      const metrics = {
        layouts: cdp ? Math.round(afterMetrics.LayoutCount - before.LayoutCount) : null,
        styleRecalcs: cdp
          ? Math.round(afterMetrics.RecalcStyleCount - before.RecalcStyleCount)
          : null,
        taskMs: cdp ? Math.round((afterMetrics.TaskDuration - before.TaskDuration) * 1000) : null,
        paintFps,
        paintFrames: raw.paint.paintedFrames,
        paintCalls: raw.paint.paints,
        layerTiming,
        instrumentationOverheadMs: layerTiming.instrumentationOverheadMs,
        missedFrames: raw.paint.missedFrames,
        pointerMoves: raw.paint.moves,
        panVerified,
        toDrawP50: +percentile(paintLatencies, 50).toFixed(2),
        toDrawP95: +percentile(paintLatencies, 95).toFixed(2),
        toDrawP99: +percentile(paintLatencies, 99).toFixed(2),
        toDrawSamples: paintLatencies.length,
        // Where the work went, and what the state layer cost.
        textCalls: raw.paint.textCalls,
        textMs: raw.paint.textMs,
        chromeDraws: raw.paint.layers?.chrome ?? 0,
        dataDraws: raw.paint.layers?.data ?? 0,
        drawingsDraws: raw.paint.layers?.drawings ?? 0,
        cursorDraws: raw.paint.layers?.cursor ?? 0,
        cursorDrawPanes: Object.values(raw.paint.byPane ?? {}).filter((pane) => pane.cursor > 0).length,
        paneDraws: raw.paint.byPane,
        volumeDraws: raw.paint.layers?.volume ?? 0,
        textPerFrame: +(raw.paint.textCalls / Math.max(1, raw.paint.paintedFrames)).toFixed(1),
        storeWrites: raw.probe.storeWrites,
        storeBytes: raw.probe.storeBytes,
        stringifyCalls: raw.probe.stringifyCalls,
        stringifyMs: +raw.probe.stringifyMs.toFixed(1),
        stringifyMaxChars: raw.probe.stringifyMax,
        bigStringify: raw.probe.bigStringify,
        bigStringifyMs: +raw.probe.bigStringifyMs.toFixed(1),
        commits: raw.probe.commits,
      };
      // A frame longer than 100ms is the browser throttling an occluded window
      // (exactly ~1000ms), not the app: discard and retry that run.
      if (summary.worst > 100) {
        log(`  (discarded a throttled run: worst ${summary.worst}ms)`);
        await page.waitForTimeout(400);
        continue;
      }
      runs.push({ ...summary, ...metrics, moves, elapsedMs, panDiffPct });
      await page.waitForTimeout(600);
    }
    if (runs.length === 0) {
      throw new Error(
        `${label}: every run was discarded as throttled — the browser window is occluded or unfocused; bring it to the front and retry`,
      );
    }
    const keys = [
      "p50",
      "p95",
      "p99",
      "worst",
      "frames",
      "overBudget",
      "over16",
      "longTasks",
      "moves",
      "layouts",
      "styleRecalcs",
      "taskMs",
      "paintFps",
      "paintFrames",
      "paintCalls",
      "instrumentationOverheadMs",
      "pointerMoves",
      "toDrawP50",
      "toDrawP95",
      "toDrawP99",
      "toDrawSamples",
      "missedFrames",
      "panDiffPct",
      "textCalls",
      "textMs",
      "chromeDraws",
      "dataDraws",
      "drawingsDraws",
      "cursorDraws",
      "cursorDrawPanes",
      "volumeDraws",
      "textPerFrame",
      "storeWrites",
      "storeBytes",
      "stringifyCalls",
      "stringifyMs",
      "stringifyMaxChars",
      "bigStringify",
      "bigStringifyMs",
      "commits",
    ];
    const medians = {};
    for (const key of keys) medians[key] = median(runs.map((r) => r[key] ?? 0));
    const layerTiming = medianLayerTiming(runs.map((run) => run.layerTiming));
    results[label] = { runs, median: medians, layerTiming };
    log(
      `${label}: raf p99 ${medians.p99}ms · worst ${medians.worst}ms · paint ${medians.paintFps}fps · ` +
        `pointer→draw p50 ${medians.toDrawP50}ms p95 ${medians.toDrawP95}ms p99 ${medians.toDrawP99}ms · ` +
        `moves ${medians.pointerMoves} · missed frames ${medians.missedFrames} · task ${medians.taskMs}ms · ` +
        `text ${medians.textCalls}/wk (${medians.textMs}ms, ${medians.textPerFrame}/frame) · ` +
        `store ${medians.storeWrites} writes/${Math.round(medians.storeBytes / 1024)}KB · ` +
        `big json ${medians.bigStringify}× (${medians.bigStringifyMs}ms, max ${Math.round(medians.stringifyMaxChars / 1024)}KB) · ` +
        `commits ${medians.commits} · layers c${medians.chromeDraws}/d${medians.dataDraws} · ` +
        `cursor panes ${medians.cursorDrawPanes} · timing hooks ${medians.instrumentationOverheadMs}ms`,
    );
    log(`  per-layer timing median: ${JSON.stringify(layerTiming)}`);
  };

  setTickRate(10);
  const captureInventory = () => page.evaluate(() => window.__mawsCanvasInventory());
  let inventory = await captureInventory();
  let inventoryTotals = {
    panes: inventory.length,
    canvases: inventory.reduce((sum, p) => sum + p.canvases.length, 0),
    backingPixels: inventory.reduce((sum, p) => sum + p.backingPixels, 0),
    byKind: inventory.flatMap((p) => p.canvases).reduce((acc, c) => {
      acc[c.kind] = (acc[c.kind] ?? 0) + 1;
      return acc;
    }, {}),
  };
  const reportInventory = (label) => {
    inventoryTotals = {
      panes: inventory.length,
      canvases: inventory.reduce((sum, p) => sum + p.canvases.length, 0),
      backingPixels: inventory.reduce((sum, p) => sum + p.backingPixels, 0),
      byKind: inventory.flatMap((p) => p.canvases).reduce((acc, c) => {
        acc[c.kind] = (acc[c.kind] ?? 0) + 1;
        return acc;
      }, {}),
    };
    log(
      `canvas inventory (${label}): ${inventoryTotals.panes} plots · ${inventoryTotals.canvases} canvases ` +
        `(${JSON.stringify(inventoryTotals.byKind)}) · ${inventoryTotals.backingPixels.toLocaleString()} backing px`,
    );
  };
  reportInventory("initial");

  const panBox = async () => {
    // The grid centre is the splitter: dragging there resizes panes and never
    // pans a chart. Always aim inside the first cell's plot.
    const cell = page.locator("[data-chart-host] .vela-cell").first();
    const b = (await cell.count()) > 0 ? await cell.boundingBox() : null;
    const box = b ?? (await page.locator("[data-chart-host]").first().boundingBox());
    if (!box) throw new Error("chart host has no box");
    return box;
  };

  let memory = null;
  const attribution = {};
  const serialization = {};

  if (DEBUG) {
    // Fast diagnosis for the two UI-driven scenarios: what the drawings layer
    // actually holds, and what the replay bar does after the seek click.
    page.on("console", (msg) => {
      if (msg.type() === "error") log(`  console error: ${msg.text().slice(0, 200)}`);
    });
    const seeded = await seedLayout(page, { panes: 1, indicators: 0, vpvr: false });
    lastSeeded = seeded;
    log(`debug seeded: ${JSON.stringify(seeded.confirmed)}`);
    log(`debug drawing row before: ${JSON.stringify(await findDrawingRow(page))}`);
    log(JSON.stringify(await debugState(page, "before arm")));
    const debugBox0 = await panBox();
    log(`debug armed: ${await armHray(page)}`);
    await page.waitForTimeout(400);
    log(JSON.stringify(await debugState(page, "after arm")));
    await clickPlot(page, debugBox0.x + debugBox0.width * 0.5, debugBox0.y + debugBox0.height * 0.35);
    await page.waitForTimeout(700);
    log(JSON.stringify(await debugState(page, "after click")));
    log(`debug drawing row after: ${JSON.stringify(await findDrawingRow(page))}`);
    log(`debug drawings: ${JSON.stringify(await drawingPoints(page))}`);
    try {
      const debugLine = await findDrawingRow(page);
      log(`debug line: ${JSON.stringify(debugLine)}`);
      const dragged = await drawingDrag(page, debugLine ?? {
        x: debugBox0.x + debugBox0.width * 0.5,
        y: debugBox0.y + debugBox0.height * 0.35,
      });
      log(`debug drag: ${JSON.stringify(dragged)}`);
    } catch (error) {
      log(`debug drag FAILED: ${String(error?.message ?? error)}`);
    }
    log(`debug drawings after drag: ${JSON.stringify(await drawingPoints(page))}`);
    const layers = await page.evaluate(() =>
      [...document.querySelectorAll("[data-chart-host] .vela-cell canvas")].map((c) => ({
        layer: c.dataset.layer ?? null,
        kind: c.__mawsKind ?? null,
        backing: `${c.width}x${c.height}`,
        css: `${Math.round(c.getBoundingClientRect().width)}x${Math.round(c.getBoundingClientRect().height)}`,
      })),
    );
    log(`debug canvases: ${JSON.stringify(layers)}`);
    const debugBox = await panBox();
    await page.getByRole("button", { name: /^Replay$/ }).first().click();
    await page.waitForTimeout(300);
    await page.mouse.click(debugBox.x + debugBox.width * 0.55, debugBox.y + debugBox.height * 0.5);
    log(`debug replay start: ${JSON.stringify(await replayBarInfo(page))}`);
    await startReplaySpeed(page);
    for (let i = 0; i < 8; i += 1) {
      await page.waitForTimeout(1000);
      if (i === 1) log(`debug replay play: ${await clickReplayButton(page, 2)}`);
      log(`debug replay +${i + 1}s: ${JSON.stringify(await replayBarInfo(page))}`);
    }
  } else if (SUITE) {
    // The whole interaction set a trader actually uses, on the two layouts that
    // matter: one pane (no indicators) and the 4-pane grid with six indicators
    // and VPVR, with viewport sync measured both off and on.
    const baseLayout = { panes: 1, indicators: 0, vpvr: false };
    const heavyLayout = { panes: 4, indicators: 6, vpvr: true };

    let seeded = await seedLayout(page, baseLayout);
    lastSeeded = seeded;
    inventory = await captureInventory();
    reportInventory("suite 1-pane");
    log(`suite 1-pane: ${JSON.stringify(seeded.confirmed)}`);
    let cellBox = await panBox();
    serialization.onePane = await measureSerialization(page);
    log(`serialization (1 pane): ${JSON.stringify(serialization.onePane)}`);

    await measure("pan-1pane", () => pan(page, cellBox, PAN_MS));
    await measure("zoom-1pane", () => wheelZoom(page, cellBox, 1));
    await measure("crosshair-1pane", () => rafHover(page, 1, HOVER_MS));
    await measure("live-10tps-1pane", () => idleFor(PAN_MS / 1000));
    setTickRate(50);
    await measure("live-50tps-1pane", () => idleFor(PAN_MS / 1000));
    setTickRate(10);

    if (ATTRIBUTION) {
      attribution["pan-1pane"] = await profileAction(cdp, page, "pan-1pane", () =>
        pan(page, cellBox, PAN_MS),
      );
      attribution["crosshair-1pane"] = await profileAction(cdp, page, "crosshair-1pane", () =>
        rafHover(page, 1, HOVER_MS),
      );
      setTickRate(50);
      attribution["live-50tps-1pane"] = await profileAction(cdp, page, "live-50tps-1pane", () =>
        idleFor(PAN_MS / 1000),
      );
      setTickRate(10);
    }

    // Drawing drag: a horizontal ray placed through the real toolbar (magnet off,
    // so its anchor IS the click point), then dragged with one pointermove per
    // frame — the store sees `updateDrawing` on every move.
    seeded = await seedLayout(page, { ...baseLayout, magnet: false });
    lastSeeded = seeded;
    cellBox = await panBox();
    const placed = await createDrawing(page, cellBox);
    log(
      `suite drawing: ${JSON.stringify(
        placed.ok ? { armed: placed.armed, x: Math.round(placed.x), y: Math.round(placed.y) } : placed,
      )}`,
    );
    if (!placed.ok) {
      results["drawing-drag-1pane"] = { error: placed.reason };
      log(`drawing-drag-1pane: SKIPPED — ${placed.reason}`);
    } else if (ATTRIBUTION) {
      try {
        attribution["drawing-drag-1pane"] = await profileAction(
          cdp,
          page,
          "drawing-drag-1pane",
          () => drawingDrag(page, placed),
        );
      } catch (error) {
        log(`drawing-drag attribution: SKIPPED — ${String(error?.message ?? error)}`);
      }
    }
    if (placed.ok) {
      try {
        let dragEvidence = null;
        await measure("drawing-drag-1pane", async () => {
          dragEvidence = await drawingDrag(page, placed);
          return dragEvidence;
        });
        if (results["drawing-drag-1pane"]) {
          results["drawing-drag-1pane"].evidence = dragEvidence;
        }
      } catch (error) {
        results["drawing-drag-1pane"] = { error: String(error?.message ?? error) };
        log(`drawing-drag-1pane: SKIPPED — ${String(error?.message ?? error)}`);
      }
    }

    // Replay: started through the real top-bar flow, played at the bar's 20×.
    seeded = await seedLayout(page, baseLayout);
    lastSeeded = seeded;
    cellBox = await panBox();
    const replay = await startReplay(page, cellBox);
    if (!replay.ok) {
      results["replay-1pane"] = { error: replay.reason };
      log(`replay-1pane: SKIPPED — ${replay.reason}`);
    } else {
      let evidence = null;
      try {
        await measure("replay-1pane", async () => {
          evidence = await replayWindow(page, cellBox, REPLAY_MS);
          return { moves: 0 };
        });
      } catch (error) {
        results["replay-1pane"] = { error: String(error?.message ?? error) };
        log(`replay-1pane: SKIPPED — ${String(error?.message ?? error)}`);
      }
      if (evidence && results["replay-1pane"]) results["replay-1pane"].evidence = evidence;
      if (evidence) {
        log(
          `replay-1pane: cursor left ${evidence.remainingBefore} → ${evidence.remainingAfter} bars`,
        );
      }
      await exitReplay(page);
    }

    // Multi-chart: the same grid with viewport sync OFF and ON, so the cost of
    // propagating a pan to the other cells is measured, not assumed.
    seeded = await seedLayout(page, { ...heavyLayout, sync: { symbol: false, interval: false, crosshair: false, time: false, dateRange: false } });
    lastSeeded = seeded;
    inventory = await captureInventory();
    reportInventory("suite 4-pane, sync off");
    let gridBox = await panBox();
    await measure("pan-4pane-nosync", () => pan(page, gridBox, PAN_MS));
    await measure("crosshair-4pane-nosync", () => rafHover(page, 1, HOVER_MS));

    seeded = await seedLayout(page, { ...heavyLayout, sync: { symbol: false, interval: false, crosshair: true, time: true, dateRange: true } });
    lastSeeded = seeded;
    gridBox = await panBox();
    serialization.fourPane = await measureSerialization(page);
    log(`serialization (4 panes): ${JSON.stringify(serialization.fourPane)}`);
    await measure("pan-4pane-sync", () => pan(page, gridBox, PAN_MS));
    await measure("crosshair-4pane-sync", () => rafHover(page, 1, HOVER_MS));

    // Heap over time on the heaviest layout, with the app being used throughout.
    if (!wanted("memory")) {
      log(`memory: skipped (--scenario ${ONLY})`);
    } else {
      memory = await memorySoak(page, cdp, gridBox, MEM_SECONDS);
    }
    if (memory) {
      log(
        `memory: ${memory.samples.length} samples over ${MEM_SECONDS}s · heap ${memory.firstMiB}→${memory.lastMiB} MiB ` +
          `(min ${memory.minMiB} max ${memory.maxMiB}) · slope ${memory.slopeMiBPerMin} MiB/min · nodes ${memory.nodesFirst}→${memory.nodesLast}`,
      );
    }
  } else if (SWEEP) {
    const profiles = [
      { key: "no-indicators", indicators: 0, vpvr: false },
      { key: "baseline-load", indicators: 6, vpvr: true },
    ];
    for (const profile of profiles) {
      for (const panes of [1, 2, 4]) {
        const label = `panes${panes}-${profile.key}`;
        if (!wanted(label)) {
          log(`${label}: skipped (--scenario ${ONLY})`);
          continue;
        }
        const seeded = await seedLayout(page, { panes, ...profile, sync: PAN_SYNC });
        lastSeeded = seeded;
        inventory = await captureInventory();
        reportInventory(`${panes}-pane ${profile.key} sweep`);
        sweepCells.push({
          panes,
          profile: profile.key,
          indicators: profile.indicators,
          vpvr: profile.vpvr,
          sync: PAN_SYNC,
          natives: seeded.natives,
          confirmed: seeded.confirmed,
        });
        const cellBox = await panBox();
        try {
          await measure(label, () => pan(page, cellBox, PAN_MS));
          sweepCells[sweepCells.length - 1].median = results[label].median;
          sweepCells[sweepCells.length - 1].layerTiming = results[label].layerTiming;
        } catch (error) {
          const message = String(error?.message ?? error);
          sweepCells[sweepCells.length - 1].error = message;
          log(`${label}: FAILED — ${message}`);
        }
      }
    }
  } else if (RATES) {
    const layouts = [
      { key: "1pane", panes: 1, indicators: 0, vpvr: false },
      { key: "4pane", panes: 4, indicators: 6, vpvr: true },
    ].filter((l) => LAYOUT_FILTER === "both" || l.key === LAYOUT_FILTER);
    const drivers = [
      { key: "playwright", perFrame: 0 },
      { key: "raf1", perFrame: 1 },
      { key: "raf2", perFrame: 2 },
    ];
    for (const layout of layouts) {
      const seeded = await seedLayout(page, layout);
      lastSeeded = seeded;
      inventory = await captureInventory();
      reportInventory(`${layout.key} layout`);
      log(`layout ${layout.key}: ${JSON.stringify(seeded.confirmed)}`);
      const cellBox = await panBox();
      for (const driver of drivers) {
        const label = `${layout.key}-${driver.key}`;
        const action =
          driver.perFrame === 0
            ? () => panVerified(page, cellBox)
            : () => rafPanVerified(page, driver.perFrame);
        let failure = null;
        try {
          await measure(label, action);
        } catch (error) {
          failure = String(error?.message ?? error);
          log(`${label}: SKIPPED — ${failure}`);
        }
        rateCells.push({
          layout: layout.key,
          panes: layout.panes,
          indicators: layout.indicators,
          vpvr: layout.vpvr,
          driver: driver.key,
          eventsPerFrame: driver.perFrame,
          median: results[label]?.median ?? null,
          ...(failure ? { skipped: failure } : {}),
        });
      }
    }
  } else if (TRACE) {
    const seeded = await seedLayout(page, { panes: 4, indicators: 6, vpvr: true, sync: PAN_SYNC });
    lastSeeded = seeded;
    inventory = await captureInventory();
    reportInventory("4-pane trace layout");
    log(`trace layout: ${JSON.stringify(seeded.confirmed)} natives=${JSON.stringify(seeded.natives)}`);
    const traceRuns = args.has("runs") ? RUNS : 1;
    const runs = [];
    for (let i = 0; i < traceRuns; i += 1) {
      const suffix = traceRuns === 1 ? "" : `-run${i + 1}`;
      const traceFile = path.join(OUT_DIR, `${NAME}${suffix}-trace.json`);
      await page.bringToFront();
      const measured = await recordTrace(cdp, page, await panBox(), traceFile, 1000 / refreshHz);
      const paintLatencies = [...measured.paint.latencies].sort((a, b) => a - b);
      const paintFps = +(measured.paint.paintedFrames / (measured.elapsedMs / 1000)).toFixed(1);
      const layerTiming = formatLayerTiming(
        measured.paint.timing,
        refreshHz,
        measured.paint.paintedFrames,
      );
      const frameStats = summarise(measured.deltas, measured.longTasks);
      runs.push({
        ...frameStats,
        elapsedMs: measured.elapsedMs,
        moves: measured.moves,
        panDiffPct: measured.panDiffPct,
        taskMs: measured.taskMs,
        paintFps,
        paintFrames: measured.paint.paintedFrames,
        paintCalls: measured.paint.paints,
        missedFrames: measured.paint.missedFrames,
        pointerMoves: measured.paint.moves,
        toDrawP50: +percentile(paintLatencies, 50).toFixed(2),
        toDrawP95: +percentile(paintLatencies, 95).toFixed(2),
        toDrawP99: +percentile(paintLatencies, 99).toFixed(2),
        instrumentationOverheadMs: layerTiming.instrumentationOverheadMs,
        layerTiming,
      });
      log(`saved trace ${traceFile} (${(fs.statSync(traceFile).size / 1024 / 1024).toFixed(1)} MB)`);
    }
    results["pan-4pane-trace"] = {
      runs,
      median: Object.fromEntries(
        [
          "frames",
          "p50",
          "p95",
          "p99",
          "worst",
          "longTasks",
          "moves",
          "elapsedMs",
          "taskMs",
          "paintFps",
          "paintFrames",
          "paintCalls",
          "missedFrames",
          "pointerMoves",
          "toDrawP50",
          "toDrawP95",
          "toDrawP99",
          "instrumentationOverheadMs",
        ].map((field) => [field, median(runs.map((run) => run[field] ?? 0))]),
      ),
      layerTiming: medianLayerTiming(runs.map((run) => run.layerTiming)),
    };
  } else {
    await measure("pan-1pane", () => pan(page, box, PAN_MS));
    await measure("wheel-zoom", () => wheelBurst(page, box));

    const seeded = await seedLayout(page, { panes: 4, indicators: 6, vpvr: true, sync: PAN_SYNC });
    lastSeeded = seeded;
    log(
      `heavy layout: panes ${seeded.confirmed.panes}, indicators ${seeded.confirmed.indicators}${seeded.confirmed.vpvr ? " (vpvr on)" : " (vpvr MISSING)"}`,
    );
    const grid = await panBox();
    await measure("pan-4pane-5k", () => pan(page, grid, PAN_MS));

    // Same layout, 50 ticks/second.
    setTickRate(50);
    await measure("pan-4pane-burst-50tps", () => pan(page, grid, PAN_MS));
    setTickRate(10);

    // Same layout on 20,000 candles.
    klineRows = minuteKlineRows(HEAVY_CANDLES);
    await page.reload();
    await page.waitForSelector("[data-chart-host]", { timeout: DEV ? 240_000 : 90_000 });
    await page.waitForTimeout(DEV ? 4000 : 2500);
    const grid20k = await panBox();
    await measure("pan-4pane-20k", () => pan(page, grid20k, PAN_MS));
  }

  const machine = {
    mode: DEV ? "dev" : "prod",
    browser: BROWSER,
    channel: CHANNEL ?? (BROWSER === "firefox" ? "playwright-firefox" : "bundled-chromium"),
    browserVersion,
    executablePath,
    canvasAccelerated,
    gpuFeatureStatus: features,
    gpuDevice: gpuDevice
      ? {
          vendorId: gpuDevice.vendorId,
          deviceId: gpuDevice.deviceId,
          vendorString: gpuDevice.vendorString,
          deviceString: gpuDevice.deviceString,
          driverVendor: gpuDevice.driverVendor,
        }
      : null,
    webglAdapter: adapter,
    windowsGpuPreference: gpuPreferenceFor(executablePath),
    cpu: await readCpuName(),
    refreshHz,
    refreshMedianMs: +percentile(sortedRefresh, 50).toFixed(2),
    viewport: "1440x900",
    headed: true,
    node: process.version,
    platform: `${os.platform()} ${os.release()}`,
    budgetMs: +(1000 / refreshHz).toFixed(3),
    panSync: PAN_SYNC,
    timingInstrumentation:
      "Harness-injected CanvasRenderingContext2D and WebGL2 prototype wrappers; no product renderer hooks.",
    candles: CANDLES,
    heavyCandles: HEAVY_CANDLES,
    ticksPerSecond: [10, 50],
    runsPerScenario: RUNS,
    heavyLayout: lastSeeded?.confirmed ?? null,
    suite: SUITE,
    attribution: ATTRIBUTION,
    memorySeconds: SUITE ? MEM_SECONDS : 0,
  };

  const payload = {
    name: NAME,
    takenAt: new Date().toISOString(),
    machine,
    inventory,
    inventoryTotals,
    ...(SUITE ? { memory, attribution, serialization } : {}),
    ...(SWEEP ? { sweep: sweepCells } : {}),
    ...(RATES ? { rates: rateCells } : {}),
    scenarios: results,
  };
  const file = path.join(OUT_DIR, `${NAME}.json`);
  fs.writeFileSync(file, JSON.stringify(payload, null, 2));

  log("");
  log(
    `machine: ${machine.mode}/${machine.channel} · browser ${browserVersion} · ${refreshHz}Hz · canvas ${canvasAccelerated} · ${adapter}`,
  );
  log(`  gpu pref: ${machine.windowsGpuPreference}`);
  log("");
  const header = [
    "scenario",
    "raf p99",
    "worst",
    "paint fps",
    "→draw p50",
    "→draw p99",
    "longtasks",
    "over 8.3",
    "layouts",
    "task ms",
  ];
  log(header.join("\t"));
  for (const [label, data] of Object.entries(results)) {
    if (!data.median) {
      log(`${label}\tSKIPPED\t${data.error ?? "no successful runs"}`);
      continue;
    }
    const m = data.median;
    log(
      [
        label,
        m.p99,
        m.worst,
        m.paintFps,
        m.toDrawP50,
        m.toDrawP99,
        m.longTasks,
        m.overBudget,
        m.layouts,
        m.taskMs,
      ].join("\t"),
    );
  }
  log("");
  log(`saved ${file}`);

  if (tickTimer) clearInterval(tickTimer);
  await browser.close();
  await feed.close();
  stopServer();
  try {
    disposable.cleanup();
  } catch {
    /* SQLite file still locked by the server we just killed */
  }
}

main().catch(async (error) => {
  console.error(error);
  try {
    await browser?.close();
  } catch {
    /* ignore */
  }
  try {
    await feed?.close();
  } catch {
    /* ignore */
  }
  if (tickTimer) clearInterval(tickTimer);
  stopServer();
  disposable.cleanup();
  process.exit(1);
});
