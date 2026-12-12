# MAWS Verification Status

What has been executed against a real exchange versus what has only been
exercised with fakes. Last updated 2026-12-03 on `master` after the order-flow
tape + delta/CVD stage.

## Verified

| Check | Result | Notes |
| --- | --- | --- |
| Unit tests | Pass (fakes only) | 146 suites / 2117 tests green. No exchange socket or credential is used. |
| Type check | Pass | `npx tsc --noEmit` clean. |
| Lint | Pass | App-scoped ESLint run (app, components, lib, tests, scripts, proxy) reports 0 errors. The Trade Journal code (`journal/`, `app/(journal)/`) is excluded by the app's ESLint config and keeps its own conventions. |
| Production build | Pass | `npx next build` succeeds. |
| Browser e2e (fresh clone, CI shape) | Pass (fakes only) | Cloned the committed tree with no `.env*` and no installed dependencies, then `npm ci`, `npx playwright install chromium`, and `CI=true npx playwright test --project=chromium --repeat-each=3`: **45 passed, 0 failed, 0 skipped, 0 flaky**. FakeBinanceFeed plus a stubbed REST layer; no exchange is contacted. |
| Footprint chart type | Pass (fakes only) | `lib/footprint/*` registers through the public chart-type and renderer-layer seams; `e2e/footprint.spec.ts` proves the grid draws in Split/Delta/Total and Cluster/Ladder, cell text at large detail, pan alignment, pointer pass-through, the hover tooltip, the log-scale notice and socket release. Unit suites cover the tick grid, folding, layout, bitmap cache, local history and the ladder geometry. |
| Footprint local history | Pass (fakes only) | Closed bars persist per symbol/timeframe in IndexedDB; one writer per series under a Web Lock, other tabs re-read on a BroadcastChannel notice. A reload test paints stored cells with no new prints. |
| Footprint perf | Partial (fakes only) | Production build, single pane: median frame delta 17.4-17.5 ms for candles and Footprint at 50 and 200 fake trades/s (5 runs, medians), grid painted 1666 px on every ON run. 4-pane ON cells were INVALID: the seeded 4-pane layout painted no footprint canvas, so no comparison is claimed. |
| Secret scan | Pass (tracked tree) | Clean in a fresh clone. A local working-tree run also flags the gitignored `.env.local` operator verifier by design; no secret is tracked or committed. |
| Order-flow tape + delta/CVD | Pass (fakes only) | `lib/orderflow/*` is fed by a fake aggTrade socket: normalize/dedupe, big-print threshold, rolling 1m/5m totals and per-bar delta/CVD are unit-tested, and `e2e/orderflow.spec.ts` drives the docked panel (live rows, explicit stale state, zero sockets once the panel closes). The exchange is never contacted and the REST backfill route is stubbed in e2e. |
| Public demo-host calls | Pass (unsigned) | `GET /fapi/v1/time` and `/fapi/v1/exchangeInfo` returned data from Binance demo hosts. The Algo order endpoint returned `401` without a key, which confirms only the unauthenticated path. |

## E2E coverage

The suite contains 15 unique tests, every one running behind a real
`POST /api/auth/login` session against a disposable server. The run above
repeats each test three times; there are no `test.skip` or `test.fixme`
entries.

Two dead paper cases were removed with the feature:

| Spec | Test | Kind | Reason | Replaced by |
| --- | --- | --- | --- | --- |
| `e2e/order-lifecycle.spec.ts` | order lifecycle tests pending rewrite for Testnet authenticated flow | skipped file | The bodies were tied to paper trading and had already been removed. | Login-first attachment tests in `e2e/disconnected.spec.ts`; a full Testnet order lifecycle remains unverified end to end. |
| `e2e/smoke.spec.ts` | paper order opens, TP closes it, and position/P&L/balance update — REMOVED: paper trading was removed from the product | `test.skip` | The feature is gone by design. | `tests/trading-tests/disconnected-behavior.test.ts` — every mutation returns `not_connected` and never reaches the broker. |

The two former `test.fixme` cases in `e2e/disconnected.spec.ts` are now real
login-first tests: the profile menu lists exactly Testnet and Live, and a
disconnected order submission returns `409 not_connected`.

The Testnet-to-Production switch contract is covered by
`tests/live-tests/profile-coordinator.test.ts` — "rejects a concurrent switch
and blocks exposure without cancellation or flattening" (asserts
`exposure_present`, no `allOpenOrders` and no `order` mutation calls) — plus the
e2e "switching from Testnet to Production goes through exposure and mutation
checks", which stubs the switch route and asserts the surfaced status.

## Position-tool e2e harness gap

`e2e/smoke.spec.ts` "position tool: toolbar cells present, long placed with target > entry > stop anchors"
arms the same control surface the toolbar cells call, drag-places the tool with
real mouse input, and asserts the resulting anchors. What it cannot do in this
fixture is drag an existing level: Vela's chart has no deterministic candles of
its own under the e2e stubs, so the drawing maps onto a degenerate price scale
and canvas hit-testing lands nowhere. On-canvas level dragging was verified by
hand against a fed chart (dragging inside the tool translates all three levels
and preserves the risk/reward distances), not in CI.

## Not verified

| Check | Result | Notes |
| --- | --- | --- |
| `listenKeyExpired` event handling | Not verified | The new rotate/reconnect/resnapshot path is exercised only against the fake WS (`tests/live-tests/stream-liveness.test.ts`). No real expiry event has been observed. |
| WebSocket ping interval assumption | Not verified | Liveness assumes Binance pings every 3 minutes and declares the socket dead after 12 minutes of silence (`SERVER_PING_INTERVAL_MS`, `PING_TIMEOUT_MS` in `lib/server/binance/stream.ts`). This cadence has not been measured against a live stream. |
| -2022 behavior in production | Not verified | Production now refuses any reduce-only fallback (re-read, record, alert, send nothing). The production branch has only been exercised with fakes; the demo venue's -2022 defect has not been reproduced against the real exchange. |
| Commission asset handling | Not verified | Non-USD commission (e.g. BNB) is converted with the latest `<ASSET>USDT` ticker price at daily-loss evaluation time. A non-USD fee asset with no fresh price makes the day's fee total unavailable: risk-increasing orders are rejected and a health alert is raised; closes and reduce-only orders are unaffected. No real non-USDT commission has been observed. |
| Engine safety batch (fixes A–F) | Tested against fakes only | Freeze reasons, the reduce-only fallback, stream expiry/liveness, fresh-risk reads, daily-loss fees and the emergency lane are covered exclusively by fake HTTP/WS transports. No signed request or private socket was used. |
| Signed demo calls | Not verified | No HMAC-signed request has been sent to demo hosts. |
| `totalMaintMargin` presence | Not verified | Presence in the account payload is assumed from documentation, not observed. |
| Algo place / cancel / list | Not verified | Neither demo nor live. |
| `ALGO_UPDATE` events | Not verified | No private stream has been observed emitting them. |
| Orphan-order behavior | Not verified | Auto-cancel and adoption paths are unproven. |
| UNPROTECTED flagging | Not verified | Exercised only against fakes. |
| Emergency flatten cleanup | Not verified | Not shown to leave zero conditional orders. |
| Hidden key prompt | Not verified | The interactive hidden-input path has not been exercised end to end. |
| `npm run verify:testnet` | Not verified | Has not been run to completion and no report has been reviewed. |
| Position level dragging (canvas) | Not verified in CI | Only by hand against a fed chart; see the harness gap above. |
| Order-flow values vs. the exchange | Not verified | Every print, total and delta comes from the fake feed. No real aggTrade stream has been consumed and `/api/binance/aggTrades` has never been called against `fapi.binance.com`. |

## Order-flow live check

The tape and the delta/CVD footer are verified against fakes only. To check them
against the real market:

1. Open the app, dock **Order flow \u2192 Tape**, and leave it on `BTCUSDT.P` 1m.
2. Compare the print flow with Binance's website \u2192 Futures \u2192 `BTCUSDT`
   \u2192 **Trades** tab for the same minute.
3. Compare the side: Binance's "buyer/maker" column says *sell* exactly when a
   print shows as **Sell** here (the maker flag is inverted, per
   `Aggregate-Trade-Streams`).
4. Big-print highlights are local (rolling 95th percentile, at least 20 samples);
   Binance shows no such marker, so tune the threshold against the print sizes
   you actually see rather than expecting a match.
5. Bar delta and CVD are not shown on Binance's website: sample one minute of
   Binance prints, add the buy volumes and subtract the sell volumes, and compare
   with the footer's bar delta.
6. The `1m`/`5m` totals must track that same minute window; the footer labels a
   bar it could not backfill as "since connect", never as complete history.
7. Close the panel and confirm no `/market/ws` socket stays open (DevTools
   \u2192 Network \u2192 WS) and that no new sockets appear while it is closed.

## Volume Heat

Volume Heat is a built-in chart indicator (`lib/volume-heat`, listed as
"Volume Heat" in the existing indicator picker). It draws from the candles the
chart already holds — **no request of any kind is made for it** — and it is an
approximation by construction: Binance publishes one volume per bar, so the bar's
volume is spread uniformly across its high–low range. Every cell is therefore an
estimate; the on-chart legend and the hover tooltip both say
"approximation from candle volume", and so does the settings tooltip.

### Legibility contract (what the ramp promises)

The ramp is a chromatic, perceptually ordered walk — **Sequential** (deep
blue-violet → blue → teal → amber → red) by default, plus single-hue **Accent**,
the candle-hue **Bull**/**Bear** ramps, and a monotone-lightness **Colorblind**
blue→yellow walk. Five discrete steps, each painted as an opaque cell colour:
cold cells sit close to the plot surface, the busiest cells are pushed further
toward the ramp's hot end and sit on a progressively darker base (dark palettes
only). The measurement:

- opaque ramp stops: adjacent steps ≥ ΔE2000 6 apart, the two ends ≥ ΔE2000 40
apart, every ramp chromatic (max chroma ≥ 20) — all five palettes, all five
ramps;
- as composited at the palette's ceiling: both candle colours keep 3:1 (or the
palette's own bare ratio, less 10 % for the two palettes whose candle sits
exactly on the 3:1 line: light's teal, gruvbox's sienna), and the chart chrome
(crosshair, last-price line) keeps what it had on the bare plot less 10 %;
- the ceiling is `min(35 %, whatever the palette allows)`. It is never 0 — the
first version returned 0 % in gruvbox and light, so those two palettes drew
nothing at all;
- normalisation: percentile clip (95 %) plus a **Stretch** gamma (default 180 %)
so no more than 30 % of non-empty cells land in the top three steps of a
realistic day of 1m volume.

The white palette is the one place where the physics is tight: its teal candle
is 3.0:1 on white, so any meaningful tint costs that ratio, and its dark
text/crosshair pulls the other way. The ramp there paints at a low ceiling —
visible as a tint, deliberately faint. That is a palette limit, not a rendering
bug.

### Verified

- browser pass (real Chromium, disposable server on 3001, stubbed klines with
quiet bars, spikes and a day-long trend): adding Volume Heat from the picker
paints 42 368 non-transparent pixels on `canvas[data-layer="ext-volume-heat"]`
in grid mode (36 945 bar, 632 772 price), the layer canvas sits **under** the
data canvas, the legend shows numeric ends plus the approximation caption and
hovering a cell opens the tooltip with `≈` volume and the caption. The committed
spec asserting the same numbers is `e2e/volume-heat.spec.ts`; it could not be
executed in this environment because `playwright.config.ts` refuses to reuse an
occupied port 3000 (the operator's dev server), so the pass above was made by a
throwaway script against the same disposable bootstrap. It is not committed and
not a substitute for the suite;
- layer stacking: a native indicator that paints through a `below-data` SDK
layer is mounted with the bottom z key (`NativeRenderer.mountIndicator`), so the
heat canvas paints behind the candles instead of over them — before the fix the
canvas landed after the data canvas and price heat hid every candle;
- distribution maths (cells of a bar sum to that bar's volume; zero-range bars;
huge wicks; gaps; linear and log windows), percentile normalisation + stretch
spread, the bitmap-cache decision (reuse on a whole-pixel pan, recompute on
zoom/new bar/settings/rescale), the ramp/contrast contract above, the legend
model and the hover readout — `tests/unit/volume-heat.test.ts`;
- the palette-level candle rule across every ramp — `tests/unit/theme-contrast.test.ts`.

### Still only unit/fakes

- no comparison of the heat against a real tape has been made; the approximation
cannot be "correct", only consistent with candle volume;
- price heat is a volume-at-price profile painted across the full plot width, so
it necessarily covers the plot background (the candles, and their candle-colour
contrast, still hold because the layer sits behind the data canvas);
- no OFF-vs-ON frame-time comparison could be made: `scripts/perf-pan.mjs`
refuses to run while port 3000 is occupied (the origin-keyed workspace state is
the reason the harness pins the port), and the operator's dev server holds it;
- the per-palette screenshots are a manual check (see the heat legibility report),
not an assertion: the e2e run proves pixels and labels, not that a human finds
every palette pleasant.

## Volume Heat live check

1. Open a chart and add **Volume Heat** from the indicators library.
2. The on-chart legend must read `Vol heat · approximation from candle volume`
with the ramp's cold and hot volume values at its ends.
3. Compare one busy bar with the exchange chart: the heat column for that bar
spans exactly the bar's own high–low range, evenly (uniform spread by design).
4. Switch to Price heat (bands sized by volume-at-price) and Bar heat (whole
bars tinted by their own volume).
5. Hover any cell: the tooltip names the estimated volume, what it covers (this
price band and its share of the bar, the whole bar's total, or the bar's volume)
and repeats the approximation caption.
6. Pan and zoom: the heat follows the candles with no drift and re-cells on zoom.
7. Raise opacity to 35 % and confirm candles, the last-price line, the crosshair
and drawings stay readable — the ramp lowers its own ceiling where a palette
cannot afford 35 %.

## Order-flow DOM ladder (fakes only)

The DOM ladder (`components/orderflow/DomLadderPanel.tsx`, `lib/orderflow/depth.ts`,
`lib/orderflow/depth-stream.ts`) is a read-only dock panel fed by Binance's
**partial book depth** stream: `<symbol>@depth20@100ms` on the routed `/public`
endpoint (levels 5/10/20; speeds 250/500/100 ms). Each message replaces the whole
top-20 book, so there is no local book and no diff sync. **Top-of-book only** —
nothing here knows about depth beyond the 20 received levels.

Verified against fakes only:

- normalizer (combined and raw payloads, best-first sorting, zero-quantity levels
dropped, non-USDT symbols refused), the ordering gate (`u` must be strictly newer
than the accepted frame), the crossed-book gate (never displayed; the panel reads
`Resyncing` until a valid frame), the statistics (spread, mid, top-N imbalance,
per-level cumulative size) — `tests/unit/orderflow-depth.test.ts`;
- the socket manager's life cycle (open on the first subscriber, close on the
last, stale after 5 s of silence, backoff reconnect, no write method at all) —
same suite, fake transport and timers;
- the disconnected allowlist, extended only for the new `/public` partial-depth
stream family, with the /market variant, undocumented level counts and
undocumented speeds still rejected — `tests/unit/disconnected-policy.test.ts`;
- `e2e/dom-ladder.spec.ts` drives the real dock against the deterministic fake
depth stream: live rows, the spread and imbalance text, the resyncing state for a
crossed frame, the explicit stale state, and the socket count falling to zero when
the dock entry is closed.

Not verified: no real depth socket has been consumed, so the 100 ms cadence, the
level counts actually returned and the ordering ids are assumed from the docs. A
diff-synced full book (sequence numbers `U`/`u`/`pu`, local book maintenance) is a
possible later extension; it is deliberately out of scope for v1.

## Order-flow DOM live check

1. Open the app, dock **DOM ladder**, chart `BTCUSDT.P`.
2. Compare the first five asks and bids with Binance's website → Futures →
`BTCUSDT` → **Order book** (choose "Both" / top 20). Prices and sizes should
match within a second or two; the website is not tick-synchronised, so do not
expect digit-for-digit equality on a busy market.
3. The mid must sit between the best bid and best ask; the spread must equal
best ask − best bid at those same prices.
4. Hover a level: the tooltip's cumulative size must equal the sum of the sizes
from the touch down to that level (over the received levels only — this is not a
full book).
5. Compare the imbalance with the same 20 levels on the website's order book:
sign should agree with whichever side is heavier.
6. Stop the feed (DevTools → Network → WS → close the depth socket, or block the
host): the panel must read **Stale** within about five seconds and keep the old
numbers labelled as not live.
7. Close the dock entry and confirm no `/public/ws` socket stays open (DevTools →
Network → WS), and that reopening starts a fresh one.

## Release rule

Do not attach the Production profile or trade live size with this code until
`npm run verify:testnet` passes and its report is reviewed.

## Engine safety batch 2 (fakes only)

Everything below is exercised against the fake exchange transport, fake
timers and a temporary SQLite database. None of it has been run against a real
exchange account, a real alert webhook or a real external monitor.

| Area | Verified how | Real operation |
| --- | --- | --- |
| Operator unfreeze (`POST /api/live/freezes`) | Session/CSRF/Origin tests, service-token rejection, per-code clear rules, LEGACY requiring a clean recon, rate limit, and the execution/kill-switch invariant (`tests/live-tests/operator-unfreeze.test.ts`). UI banner covered by `e2e/operator-unfreeze.spec.ts` with stubbed state. | Not verified. No real freeze has been cleared end to end. |
| Request budget | Mark poll targets only stream-stale marks; exchangeInfo limits adopted with a fallback health warning (`tests/live-tests/request-budget.test.ts`). | Not verified against a live `exchangeInfo` payload or Binance's header accounting. |
| Retention and database health | Batched deletion, 24 h-guard rails for unprocessed events/intents/fills/income/protection, override windows, size warning (`tests/unit/retention.test.ts`). | Not verified on a production-sized database; no VACUUM is ever run automatically. |
| SSE hardening | Heartbeat session revalidation and slow-client close (`tests/live-tests/sse-route.test.ts`). | Not verified behind a real proxy. |
| Alert outbox | Durable rows, backoff, 24 h give-up, non-critical throttle (`tests/live-tests/alert-outbox.test.ts`). | Not verified against a real webhook endpoint. |
| Heartbeat | Optional 60 s GET, failure swallowed, stop semantics (`tests/live-tests/heartbeat.test.ts`). | Not verified against a real external monitor; the monitor must alert on silence. |
| Fail-closed fixes | MIN_NOTIONAL/MAX_NUM_ORDERS, unreadable pending exposure, mark-stream connect timeout and 30 s recycle, protection restore retries (policy), unpriced commission asset diagnosis (`tests/live-tests/fail-closed.test.ts`, `tests/live-tests/mark-price-stream.test.ts`). | Protection restore retry pacing is unit-tested at policy level only; no real restore loop has run. |

## Footprint wrap-up (2026-12-12)

- Browser proof (isolated server, fake Binance feed, no live endpoint): 11
  footprint e2e tests pass — the grid in Split/Delta/Total, each detail level,
  pan alignment and pointer pass-through, the log-scale notice, history after a
  reload, Cluster/Ladder, the tooltip, socket release on leaving the style, four
  panes on four symbols, and two tabs. `e2e/footprint.spec.ts` also passed 24/24
  (`--repeat-each=3`) in a fresh clone with `npm ci`.
- Four panes: every pane starts its own footprint engine and subscribes its own
  aggTrade stream, and all four paint the grid. An earlier "drawn = 0" was the
  layer's level-of-detail rule: under ~3 px per bar the cell draws the plain
  candle by design, which is a fallback, not an empty layer. The perf harness now
  labels each run `cells` or `fallback`.
- Two tabs: one aggregate-trade socket upstream for both tabs, identical
  closed-bar totals (no doubling), live updates in both, the recording hand-off
  when the first tab closes, and a reload restores the stored minutes from
  IndexedDB. Two history defects were found and fixed on the way (a closed bar
  frozen at its first write; a stale tab able to wipe a fuller bar).
- Perf: single pane and four panes, 50 and 200 fake trades/s, 5 runs per cell.
  Footprint is within 0–1 % of candles in the medians. The display ran at 57 Hz
  this session, so every cell is cadence-bound at ~17.5 ms; the earlier 8.5 ms
  baseline reproduces only at 120.5 Hz, and the old commit `4f74dad` shows the
  same 17.3–17.7 ms on this machine today.
- Still fakes only, and display only: no order action, no order-flow import, no
  live exchange call. Open live checks: a real aggTrade stream against a live
  market, a reload with IndexedDB under quota pressure, and two physical tabs on
  one machine.
