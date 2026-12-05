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

## Volume Heat (fakes only)

Volume Heat is a built-in chart indicator (`lib/volume-heat`, listed as
"Volume Heat" in the existing indicator picker). It draws from the candles the
chart already holds — **no request of any kind is made for it** — and it is an
approximation by construction: Binance publishes one volume per bar, so the bar's
volume is spread uniformly across its high–low range. Every cell is therefore an
estimate, and the UI says so in the legend title and the settings tooltip.

Verified against fakes only:

- distribution maths (cells of a bar sum to that bar's volume; zero-range bars;
huge wicks; gaps; linear and log windows), percentile normalisation, the
bitmap-cache decision (reuse on a whole-pixel pan, recompute on zoom/new
bar/settings/rescale) — `tests/unit/volume-heat.test.ts`;
- the candle-contrast rule (candles stay at least 3:1 against the busiest cell,
or at their own bare-chart ratio where the palette ships a fainter candle) in
all five palettes and all three ramps — `tests/unit/theme-contrast.test.ts`;
- the layer paints below the candles, uses no pointer events of its own, and
stops painting when the indicator is removed — exercised through the renderer
layer seam in the e2e run below.

Not verified: no comparison of the heat against a real tape has been made. The
approximation cannot be "correct" — only consistent with candle volume.

## Volume Heat live check

1. Open a chart on `BTCUSDT.P` 1m and add **Volume Heat** from the indicators
library.
2. The legend title must read `Volume Heat — approximation from candle volume`.
3. Compare one busy 1m bar with Binance's website → Futures → `BTCUSDT` →
**Chart**: the heat column for that bar must span exactly the bar's own
high–low range, densest where the bar spent its time only if you accept the
uniform-spread assumption (it is uniform by design, so the column reads evenly).
4. Switch to Price heat and confirm the bands sit where the range traded most;
switch to Bar heat and confirm the brightest bars are the highest-volume bars
of the visible range.
5. Pan: the heat must move with the candles and stay aligned (no drift). Zoom:
the grid must re-cell rather than stretch.
6. Set opacity to 35% and confirm candles, the last-price line, the crosshair
and any drawing stay readable; the settings cap at 35% deliberately.

## Order-flow DOM

Not built yet — see the `order-flow-dom` feature commit.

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
