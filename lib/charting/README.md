# Charting engine

Vendored source of [LuxAlgo's open-source vela](https://github.com/luxalgo/vela)
charting library (v0.8.1, Apache-2.0 — see `LICENSE` and `NOTICE`, which must be
preserved). MAWS consumes this source directly instead of the published npm
package, so local fixes land here rather than in a separate repo.

Layout is upstream's `src/` flattened into this folder (`Vela.ts`, `core/`,
`data/`, `renderers/`, `ui/`, `widget/`, ...); upstream's `test/` is in
`test/` with its `../src/` imports rewritten to `../`.

Local changes on top of upstream v0.8.1:

- **Volume indicator: "Show settings in legend", "Show values in legend", "Labels on price scale" settings.** The volume indicator already had the first two output-value toggles; this adds the third (`scaleLabelsInput()`, key `labelsOnPriceScale`, off by default). Because volume columns draw via a bespoke renderer canvas layer (not a model series), the standard `seriesShownOn(s, 'priceScale')` chip loop in `ChromeRenderer.drawIndicatorValueChips` cannot reach them. The fix adds a dedicated block after that loop: when `scene.volumeLayer.scaleLabels` is true it reads the latest bar's volume, mirrors the `VolumeRenderer`'s own visible-range max-volume scale to compute the chip's Y position, formats the value with `formatCompactValue` (K/M/B), and draws a filled chip in the last bar's up/down color using the same chip geometry as indicator series chips. `VolumeLayerData` gains an optional `scaleLabels` field; `volumeLayerData()` reads the input; `ChromeRenderer` imports `formatCompactValue` from `ticks.ts`. `core/model/volume-layers.ts`, `core/native-indicators/volume/VolumeIndicator.ts`, `renderers/native/chrome/ChromeRenderer.ts`.

- **Countdown-to-bar-close chip uses an outlined style.** Instead of a solid
  colored fill, the countdown chip under the last-price label (and when shown
  alone) paints the live axis background with a 1 px border in the price
  element's color and contrast-picked text (`renderers/native/chrome/ChromeRenderer.ts`
  `drawPriceLineAndCountdown`). Covered by `test/chrome-countdown-outline.test.ts`.

- **Zoomed-out candles aggregate to a coarser timeframe (1m charts only, capped at 15m).** When
  the base candles on a 1m chart get too tight to show bodies on screen (`bodySpacing` below
  the candle body threshold), the price series draws wall-clock bucket candles from a capped
  coarser ladder (1m → 5m → 15m), centered over the base bars they cover and styled by
  the same candle cosmetics; the chart timeframe stays 1m, and zoom-out stops once 15m candles
  reach `ZOOM_CANDLE_MIN_PITCH` (`0.3` px/base-bar). Non-1m timeframes do not aggregate.
  Hovering reads the aggregated
  candle, the crosshair snaps to the bucket's center, and the status line appends
  `· zoomed out: 15m candles` to its venue/timeframe meta and shows the aggregated candle's
  OHLC/change (hover and resting). Pure logic in `renderers/native/core/zoom-candles.ts`;
  wired in `renderers/native/NativeRenderer.ts`, both geometry backends,
  `renderers/native/chrome/CrosshairRenderer.ts`, `widget/statusline.ts`, and the optional
  `getZoomCandlesInfo` renderer seam (`core/ports/IChartRenderer.ts`,
  `core/RendererControl.ts`). Only candle/bars price styles aggregate — line/area/baseline
  and plugins that replace the price series are unchanged. The aggregated series is cached
  over all loaded bars and sliced to the visible range per frame (`NativeRenderer.zoomCandlesFor`).
  Switching uses a small hysteresis band (`ZOOM_CANDLE_HYSTERESIS`, 15%): zooming out takes the
  coarser timeframe at once, while zooming in holds the current one until spacing clears the
  finer threshold, so a spacing hovering on a boundary (pinch wobble, trackpad inertia, wheel
  reversal) does not flip the series every frame. The price pane autoscales to the full high/low
  of the displayed buckets (including padded edge buckets) instead of a subset of base bars, so
  edge wicks are not clipped while panning zoomed out, and zoomed-out frames skip scanning every
  base bar for autoscale. Same-series prepends/trims skip the full median re-sort in the
  coordinate system and the sort in `normalizeBars`, keeping background history chunks from
  hitching a pan/zoom. Covered by `test/zoom-candles.test.ts` and `test/statusline-zoom-candles.test.ts`.

- **Price-pane autoscale fits the candles only.** While candles are visible, the price pane's
  automatic price range comes from the displayed candle highs/lows (aggregated buckets when
  zoomed out). Overlay indicators, `force_overlay` series, Pine drawings and strategy trade
  marker hints no longer stretch the price window, including during zoom-out. Study panes keep
  their own indicator/drawing autoscale. If the candles are hidden, the old fallback remains so
  the price axis still fits whatever indicators are shown (`renderers/native/NativeRenderer.ts`
  `computeScales`).

- **Deep history loads on demand while zooming out (1m charts only) and trims while zooming in.** The configured
  `bars` depth stays the baseline (and all non-1m timeframes remain locked to `bars`). On 1m charts, when zooming out makes at least 75% of the loaded bars visible,
  the engine fetches ONE older chunk (2,000 bars) in the background, preserves the viewport, and
  prepends it — up to a 10,000-bar ceiling (never below the configured depth). Zooming back in
  trims oldest bars beyond the viewport plus a 500-bar indicator warmup (debounced, keeping at
  least the baseline and twice the visible bar count, and landing on a previous chunk depth so
  the range cache can serve the next zoom-out without a new fetch), so small zoom moves do not
  load/trim in a loop. On-demand fetches reuse the ranged feed + bar cache and mark a source
  exhausted at genesis; replay pauses the behavior. The renderer's minimum bar spacing is now 0.1 px
  (`renderers/native/core/ViewportState.ts`), so all loaded base bars can fit a normal plot
  width and the aggregation ladder keeps stepping up (up to 2h candles with 10k 1m bars on a
  1,200 px plot). A prepended chunk recomputes native indicators once (not on both the
  backfill and complete notifications), and a zoom-in trim recomputes them right away, since
  natives are index-aligned and would otherwise plot their old length against the trimmed
  bars until the next live tick. History prepends/trims also keep the held zoom-candle bucket
  (hysteresis), so a background history change does not flip the displayed candle timeframe.
  Covered by `test/orchestrator.test.ts` (`on-demand history while zoomed out`).

- **Smooth local crosshair line.** The local vertical crosshair line follows the pointer pixel position instead of snapping to the nearest candle center; the rounded bar under it still drives the time chip, right-side shade edge and indicator highlight (`chrome/CrosshairRenderer.ts`).

- **Indicator-pane crosshair highlight.** The host can switch on a candle-width translucent band in every non-price pane under the hovered candle (`indicatorHighlight` renderer feature, `scene.indicatorHighlight`). It draws in `CrosshairRenderer` on the cursor layer, uses the same snapped candle body geometry as the price candles (`candleGeometry`, including zoomed-out buckets), and records its band as a dirty rect. The color includes its alpha, so the host color picker sets the color and opacity. The renderer feature is off until the host applies it; MAWS exposes it in Chart settings → Canvas → Chart chrome and turns it on by default. Covered by `test/indicator-highlight.test.ts`.

- **Hot layers clear only what they painted.** The crosshair, grid backdrop, chrome
  (axes/chips) and volume layers used to clear their whole plot-sized canvas every
  frame; a full `clearRect` costs about 0.7 ms per canvas per frame in Firefox, and
  clears are one of the biggest costs of a drag. Each layer now records the rects it
  painted and clears only those before the next paint
  (`renderers/native/chrome/CrosshairRenderer.ts`, `ChromeRenderer.ts`,
  `renderers/native/backdrop/BackdropRenderer.ts`,
  `renderers/native/volume/VolumeRenderer.ts`). The volume canvas keeps its full
  clear while the VPVR profile shares it, because the profile paints above the
  columns. The volume columns also batch into two fills per frame (one path for up
  columns, one for down) instead of one fill per direction flip
  (`renderers/native/volume/paintVolume.ts`), which cut volume draw calls from about
  a hundred per frame to a handful. The backing store also caps `devicePixelRatio`
  at 2 (`NativeRenderer.ts` `syncSize`), so very high browser/OS zoom does not
  multiply the pixel cost. The timeline-mark (news/event) lane paints inside the data
  area, above the time axis, so it records its band as a dirty rect too — hover, pan
  and zoom no longer leave old glyphs on the lane.

- **Theme labels drop the upstream "Vela" naming.** The chart-settings dialog's
  theme select reads `Muted` / `Classic` / `Light` instead of `Vela Muted (Dark)` /
  `Standard Classic` / `Light` (`renderers/native/chrome/SettingsDialog.ts`), so it
  matches the shell's theme names.

- **Stochastic x 3 joins the catalog.** A momentum study that overlays three
  stochastic sets — fast 5/3/3, base 14/3/3, slow 21/3/3 — as six %K/%D lines
  over one shared 80/50/20 band, so a fast cross reads against the base and slow
  readings without stacking three studies. The maths are the plain Stochastic's
  (`sma(stoch(close, high, low, len), %K smoothing)`, then `sma(%K, %D smoothing)`);
  each set keeps its own lengths, %K/%D inks and a `%D` switch, and its calculation
  inputs stay out of the legend name so the chip reads `Stochastic x 3`. Declared
  as `stochastic-x-3` in `core/native-indicators/classics/oscillators.ts`, listed
  in `../vela-indicator-catalog.ts`, short title in
  `test/classic-indicators.test.ts`.

- **Loading affordance names the load.** While a bar load is in flight with
  nothing painted, the chart shows a seven-candle mark — wicks plus hollow/filled
  bodies, each at its own level — with a `Loading SYMBOL ·
  TF` caption instead of three pulsing dots. The load's identity rides
  `IChartRenderer.setLoading(loading, context)` (the orchestrator passes
  `config.market`), so a symbol/timeframe switch re-aims the caption without
  rebuilding the mark. Its ink is the theme's own plot text colour held inside a
  4:1–7:1 contrast band against the plot background (`loadingAccent`), so the
  mark reads the same weight on OLED black, the dim default dark, classic,
  gruvbox and light without losing the palette's hue; a theme swap under a live
  load re-tints it in place (`retheme`). Styles and motion are inline plus Web
  Animations (no stylesheet crosses the renderer boundary). `renderers/native/`
  `chrome/LoadingAffordance.ts`, covered by `test/loading-affordance.test.ts`
  and the load-context case in `test/set-market.test.ts`.

- **Position drawing placement and resizing.** The long/short tool now uses a
  press-drag-release placement gesture. Dragging its entry handle moves the full
  position; stop and target handles share one right edge, which stays aligned
  and at least 48 px wide while resizing. Implemented through the drawing
  handle-movement hook and covered by `test/drawings-measure.test.ts` and
  `test/drawings-interaction.test.ts`.
- **Binance perpetual futures stream at native push speed again.** The futures
  WebSocket subscribes on Binance's `/market` path (the legacy path often
  connected and then delivered no candles at all, silently dropping the chart
  back to three-second polling). A futures socket that still opens without
  data first retries on Binance's alternate futures host, and only then falls
  back to polling; a silent spot socket falls back directly. See
  `data/providers/binance/BinanceProvider.ts` and
  `test/binance-provider.test.ts`.
- **Drawing toolbar: crosshair cursor glyph.** The idle/select button in the
  drawing toolbar uses a `crosshair` icon instead of the arrow pointer
  (`core/icons.ts`, `renderers/native/drawings/DrawingToolbar.ts`). Updated
  to a TradingView-style plus-crosshair: two crossing lines (H+V) with a
  small filled dot at the intersection, replacing the previous
  circle-with-tick-marks design.
- **Drawing toolbar: dividers removed.** The two horizontal dividers Vela
  injects between the cursor button, tool groups, and mode buttons are removed
  (`renderers/native/drawings/DrawingToolbar.ts` `rebuild()`). In the MAWS
  horizontal top bar they rendered as unwanted vertical stripes.
- **Settings-dialog dropdowns: font, surface, and clamp.** The chart-settings
  dialog's selects rendered their open list with a different font family and
  surface than the dialog (the list pinned `font: 14px var(--vela-font)` while
  the dialog inherits the host page's font, and used the plot background
  instead of the overlay tone), and a viewport clamp let wide option lists
  (time zone…) cross the dialog edge. `ui/components/select/view.ts`
  (`openSelectList`) stamps the trigger's computed font family on the list,
  `ui/components/select/styles.ts` paints md lists with
  `--vela-surface-overlay` (matching the sm lists and the kit's submenu
  panel), and `renderers/native/chrome/SettingsDialog.ts` passes the
  indicator dialog's list-popover placement (`listPopover()`: dialog-panel
  boundary, 8px inset) to every select row. Covered by
  `test/ui-form-primitives.test.ts`.
- **Settings dialog: host-section refresh no longer blinks.** `setHostSections()`
  used `reopenIfLive()` (close + open), so a host adding/removing rows on an
  open dialog (e.g. MAWS's "Advanced" color toggle) flashed the whole panel.
  It now uses `rebuildIfLive()` → the existing in-place `refresh()` path (shell
  stays mounted, panes rebuild on the current tab) and preserves the pane's
  scroll offset across the rebuild. `renderers/native/chrome/SettingsDialog.ts`.
- **App icon resolver override (no source change).** `widget/statusline.ts`,
  `widget/symbol-picker.ts` and `widget/object-tree.ts` draw the provider-resolved
  ticker icon, and the bundled providers resolve it to Ledger's crypto-icon CDN —
  crypto only, so TradFi contracts (XAUUSDT.P, equity perps) 404 and fall back to an
  initials badge. MAWS reassigns `mawsVelaProvider.resolveSymbolIcon` in
  `lib/vela-feed-adapter.ts` to its own `/api/logo` proxy, which serves the Binance
  futures/TradFi catalog the watchlist already uses. Keep that override if the
  adapter is ever rewritten.
- **Active-cell ring in a multi-cell grid.** The selected chart's overlay ring was
  `2px solid var(--vela-fg-bright)` — a white frame heavy enough to compete with the
  chart. It is now `1px solid var(--vela-cell-active-border)`, a muted grey wash
  (26% white on dark themes, 30% ink on light) added to `core/tokens.ts`.
  `workspace/VelaWorkspace.ts` (stylesheet) + `core/tokens.ts`.
- **Layout-picker host budget (`maxCells` / `gridSize`).** `LayoutPickerOptions.maxCells`
  (default: the full 4×4 = 16) dims and disables every canvas square whose rectangle
  would exceed the host's pane budget, and `gridSize` shrinks the canvas itself
  (default 4, so a 4×4 grid). MAWS passes `maxCells: 4` and `gridSize: 2` from
  `lib/vela-layout-picker.ts` — a four-zone picker on the same interaction model,
  with no preset rows. `layoutGridCanvas` takes both arguments too. With the
  defaults the panel behaves exactly as upstream. `widget/layout-picker.ts`.
- **Layout-picker visual rework.** The zone canvas now sits in a subtle ink-wash well
  (`.vela-lp-canvas`, `color-mix(in srgb, var(--vela-fg) 5%, transparent)` — not a
  surface token, which is identical to the panel in gruvbox) so the squares read as one
  control instead of loose chips, the LAYOUT column sizes to its content (dropped the
  fixed 132px width and its dead space), squares grew to 26px, and the panel
  padding/radius and sync-row corners were rounded to match. `layoutGridCanvas`'s
  inline column size follows (26px). No interaction or option changes.
  `widget/layout-picker.ts`.
- **Layout-picker export for host chrome.** `index.ts` re-exports `LayoutPicker` (with
  its option/shape types) so a host that keeps its own topbar can mount the same panel
  the workspace topbar opens against its own trigger — MAWS wires it in
  `lib/vela-layout-picker.ts`. No behavior change inside the engine.
- **A committed config document marks the cell state dirty.** The settings
  dialog applies its patch to the RENDERER (`applyConfig`) and never touches the
  cell's own `state`, and the workspace's `onConfigChanged` wiring only mirrors
  style prefs onto sync-group peers — so a config-only edit (animation toggles,
  spacing, crosshair width, per-style cosmetics) never raised `onStateDirty`, the
  host was never told, and the persisted document kept the OLD value: the edit
  felt saved (it applied live) and reverted on the next load. `ChartCell`'s
  `onConfigChanged` handler now marks the cell dirty, which is what makes the
  host persist it. Covered by the "a config document marks the cell state dirty"
  case in `test/chart-cell-persistence.test.ts`.
- **Indicator-pane sizes survive reloads.** The native renderer includes live
  pane height weights in its chart config, restores weights for panes created
  after config application, and reports separator drags/resets as config
  changes. The workspace's last-edit unload flush also notifies host-managed
  persistence when its own storage adapter is disabled. Covered by
  `test/native-chart-config.test.ts` and `test/workspace-destroy-flush.test.ts`.
- **`renderer.setNativeData` passthrough on the control facade.** The public
  `chart.renderer` is the `RendererControl` facade, which had no `setNativeData`
  seam — so every host overlay that pushes into a registered renderer layer
  (`SessionBreaks`, `EventBreaks`, `TradeMarks`, via
  `handle.renderer.setNativeData(id, …)`) threw inside its `try/catch` and
  silently painted nothing. `RendererControl.setNativeData()` now forwards to the
  active renderer's optional method (no-op on renderers without native layers).
  `core/RendererControl.ts`.
- **`renderer.priceToPixelY(price)` — the host-overlay anchor seam.** The app's
  on-chart trade manager pins a DOM pill to a position's entry line, which needs
  the price→pixel projection the renderer keeps private (`coords.priceToY` +
  the price pane's scale/bounds; the same call `lib/vela-layers.ts` layers get).
  Added as an *optional* method on `IChartRenderer`, implemented by
  `NativeRenderer`, and forwarded by the `RendererControl` facade — a renderer
  without the seam returns `null` and the overlay simply doesn't anchor.
  `core/ports/IChartRenderer.ts`, `core/RendererControl.ts`,
  `renderers/native/NativeRenderer.ts`; used by `components/charts/TradeManager.tsx`.
  `renderer.pixelYToPrice(y)` is the inverse, for host drags that resolve a price
  under the pointer (the trade manager's TP/SL drag handles).
- **Context menu: Settings pinned last.** The chart-body menu rendered
  `Settings…` from `bodyItems()` and then appended the host's contributed
  actions, so a preferences verb sat mid-list ahead of
  "Hide drawings" / "Hide indicators". The assembly in `widget/context-menu.ts`
  now emits the base items without the settings entry, then the contributed
  actions, then settings — the menu ends on Settings for every zone that
  contributes actions. The pure model (`context-menu-model.ts`) is unchanged.
- **Chart settings: a wide, steady card with a full-width list.** The dialog was a
  560px fit-content card whose rows hugged the left edge (`max-content max-content`),
  so half the panel sat empty and the rail read as a flat list of links. It is now a
  fixed `min(880px, 94vw)` × `min(76vh, 720px)` card: the shell fills the height, only
  the pane scrolls, settings rows spread label ↔ right-aligned control with a hairline
  under each group title, and the switches / swatches use accent ink. App-side, the
  renderer's own Time zone group is now in the visibility policy, so the workspace's
  exchange-aware section is the only one in the Symbol tab.
  `renderers/native/chrome/SettingsDialog.ts` (`SD_STYLE_REV` 8),
  `ui/components/dialog/styles.ts`, `ui/components/field/{styles,controller}.ts`,
  `lib/vela-cell-wiring.ts`.
- **Chart settings: search + pill tabs in the header block.** The section picker was
  a 200px column down the card's left edge and every setting had to be found by
  scanning six tabs. The header block now reads top-to-bottom like the app's command
  surfaces: title, one find field (magnifier, "Search all settings", `Ctrl K` / `⌘K`
  badge), then a single row of pill tabs (it scrolls sideways rather than wrapping) whose active pill is accent-filled, closed
  by a hairline. The find field filters live: rows that miss the query hide, a group
  title stays only while a hit follows it, the pill row keeps only sections that still
  have a hit, the pane lands on the first such section, and an empty query restores the
  group gates. A row also matches its group title and its tab name, so "grid" and
  "canvas" both work. `Ctrl/Cmd+K` focuses the field while the dialog is open, `Escape`
  in the field clears it. Mobile drops the burger-opened sidebar: the pill row scrolls
  sideways instead. `renderers/native/chrome/SettingsDialog.ts` (`SD_STYLE_REV` 9),
  `ui/components/dialog/styles.ts` (`DIALOG_STYLE_ID` 7 — the settings header carries
  no rule; the pill row closes the block).
- **Settings dialog title renamed to `Settings` and tiered header/rail surfaces.** Changed the dialog header title from `'Chart settings'` to `'Settings'` to match the host shell, and gave the header (`4.5%` foreground tint + bottom hairline), category rail (`2%` tint + smooth `scale(1.08)` hover/active emphasis), and content pane (`--vela-surface`) distinct surface tiers (`renderers/native/chrome/SettingsDialog.ts`, `SD_STYLE_REV` 28; `ui/components/dialog/styles.ts`, `DIALOG_STYLE_ID` 19).
- **Chart settings: width fixed to the pill strip while searching.** The card used `width: fit-content`, so filtering the pill row during a search changed its width. On open it now measures the full pill strip and sets that width in px, clamped by the CSS `min(600px, 94vw)` / `max(880px, 94vw)` bounds, so the card matches the categories row and never resizes while searching (`renderers/native/chrome/SettingsDialog.ts`, `ui/components/dialog/styles.ts`, `DIALOG_STYLE_ID` 11).
- **Chart settings: search field idle/focus colours.** The find field in the dialog header rests on a 4% foreground tint and switches to `--vela-surface` while focused (`SettingsDialog.ts`, `SD_STYLE_REV` 26).
- **Chart settings: settings groups as bordered blocks.** Each section group in the two-page layout is a rounded bordered block (14×16 padding, faint fill) with its own internal field grid, so group boundaries are visible; the center divider between the two pages is removed now that blocks mark the edges; search hides blocks with no hit (`renderers/native/chrome/SettingsDialog.ts`, `SD_STYLE_REV` 18).
- **Chart settings: units sit inside the number pill.** The `%` and `bars` units on number rows moved from a sibling text span into the number control itself (`.vela-num-unit`), right-aligned inside the input border; the unit hides while hover steppers show. This keeps every setting control aligned on the same right edge across blocks (`renderers/native/chrome/SettingsDialog.ts`, `SD_STYLE_REV` 19).
- **Chart settings: height fits the tallest page.** After opening, every pane is measured (hidden, shown one at a time) and the dialog height is locked to the tallest content, capped at 90vh, so no tab shows a scrollbar when it fits and switching tabs or searching does not resize the card (`renderers/native/chrome/SettingsDialog.ts`, `ui/components/dialog/styles.ts`, `DIALOG_STYLE_ID` 16).
- **Chart settings: host tabs before Events.** Added the `'before-events'` host-section placement so the MAWS Trading tab sits ahead of Events and sources (`renderers/native/chrome/SettingsDialog.ts`, `lib/vela-chart-settings.ts`).
- **Chart settings: host slider row.** Added a `'slider'` host-row kind (`label`, `min`, `max`, `step`, `get`, `set`, optional `format`). It renders a range input plus a readout and snaps to its step grid (80–140 in 5% steps) and is used by the Theme group's "Interface font size" row (scales shell text only; charts keep their own font size) (`renderers/native/chrome/SettingsDialog.ts`, `SD_STYLE_REV` 40; `lib/vela-chart-settings.ts`).
- **Chart settings: live refresh keeps one search field.** `refresh()` now removes the previous header search field before `buildContent()` inserts a new one, so host-section rebuilds (for example while dragging the interface font size slider) no longer stack extra "Search all settings" boxes in the header (`renderers/native/chrome/SettingsDialog.ts`).
- **Chart settings: card fits its host.** The settings card (width to the pill strip, height to the tallest tab) is now clamped to the chart workspace bounds instead of the window, so the header, Apply and close button never clip at the host edges. A `ResizeObserver` re-fits the open card on host resizes, the header is non-shrinking, and the search field can shrink (`renderers/native/chrome/SettingsDialog.ts`, `SD_STYLE_REV` 40; `ui/components/dialog/styles.ts`, `DIALOG_STYLE_ID` 23).
- **Chart drag pan stops on release.** Dragging the plot tracks the pointer 1:1 and stops where the pointer is released; the release no longer launches an inertial fling (`renderers/native/core/InputController.ts`).
- **Chart settings: two-page book layout.** Flat settings panes are split into a left and a right page, with each section group (title plus all its rows) kept intact on one page and groups distributed in reading order balanced by row count. Style wrappers (`display:contents` groups on the Symbol page) stay atomic inside their section group, and a page with only one section splits its rows in half so it still has two panes. Structured panes keep their TOC tree / instance strip and mobile stays single-page; dialog width stays set to the pill strip (`renderers/native/chrome/SettingsDialog.ts`, `SD_STYLE_REV` 16; `ui/components/dialog/styles.ts`, `DIALOG_STYLE_ID` 13).
- **Chart settings: unchecked toggles are readable.** Unchecked switches in the dialog were nearly invisible on the dark surface; they now use a muted-foreground outline plus a 6% foreground fill (`renderers/native/chrome/SettingsDialog.ts`, `SD_STYLE_REV` 14).
- **Chart settings: checked toggles use the light selected fill.** Checked switches in the dialog were accent blue; they now use the same light fill with a dark tick as the indicator settings' white checkboxes (`--vela-selected-bg` / `--vela-selected-fg`), keeping the accent off the checkboxes (`renderers/native/chrome/SettingsDialog.ts`, `SD_STYLE_REV` 30).
- **Chart settings: card fits the chart host with no scroll.** The card is pinned to the chart area, so its height is now capped by the host height minus 12 px (not the window or 90vh). If the tallest pane (for example Scales and lines) is still taller, spacing steps down through `vela-sd-compact` and `vela-sd-dense` (smaller pane padding, block padding, page gap and grid row gap) until it fits. The card is now measured with `height:auto` (real rendered height, no hidden-pane guess), so it is always exactly as tall as the tallest tab needs, and compact/dense spacing is applied only if that height exceeds the chart area In compact mode the two pages and their blocks stretch to the full pane height and the rows spread evenly with `space-between`, so the data reaches the bottom of the pane instead of crowding at the top (`renderers/native/chrome/SettingsDialog.ts`, `SD_STYLE_REV` 34; `ui/components/dialog/styles.ts`, `DIALOG_STYLE_ID` 20). (Superseded: the `space-between` stretch read as entries spaced out to fill the card, so it was removed — see the two entries below.)
- **Chart settings: rows keep their natural spacing; card fits the tallest tab.** The
  two pages and their blocks no longer stretch to fill the card (`space-between`
  removed) — entries keep their natural row spacing and top-align. `fitToTallest`
  measures every pane with the card at `height:auto` (each shown alone, via
  `offsetHeight` so the open animation's transform cannot skew it) and locks the card to
  the tallest tab's content height, floored at 320 px and capped at the viewport;
  switching tabs or searching still never resizes it, and a taller tab scrolls in the
  (barless) pane. `renderers/native/chrome/SettingsDialog.ts`, `SD_STYLE_REV` 36.
- **Chart settings: one uniform vertical rhythm in the compact card.** The compact card
  (height set by `fitToTallest`) drives every vertical gap from a single value — the
  grid `row-gap` (10 px), the page gap between blocks (10 px) and the card's own
  padding — and drops the group title's own 26 px top margin / 8 px bottom padding so a
  title spaces exactly like a row. The `.vela-field-sep` spacer is also made inert
  (`display:none`): it was an invisible spacer row, so the two rows straddling it sat
  ~30 px apart while every other pair sat 10 px apart — the remaining "one entry spaced
  differently from its neighbours". Each group already carries its own bordered block, so
  the whitespace it added was redundant. Previously a section sat 26 px below the previous
  row while rows sat 14 px apart, and the single price-scale separator doubled its gap, so
  entries looked unevenly spaced once the stretch rules were gone.
  `renderers/native/chrome/SettingsDialog.ts`, `SD_STYLE_REV` 37.
- **Chart settings: content pane shows no scrollbar.** The pane still scrolls, but its scrollbar is hidden (`scrollbar-width:none` / `::-webkit-scrollbar{display:none}`) so categories such as Scales and lines do not show a bar on the right edge (`renderers/native/chrome/SettingsDialog.ts`, `SD_STYLE_REV` 31).
- **Chart settings: dialog opens centered.** The settings dialog used to open top-aligned (`8vh` padding, `data-align="top"`); it now opens centered in its host, the same default center as the command center and indicators panels (`renderers/native/chrome/SettingsDialog.ts`).
- **Chart settings: footer removed; header Reset icon and conditional Apply.** The bottom bar with "Reset defaults" + "Done" is gone. Reset is now an icon-only button beside the close button in the header, and an Apply button (white block) appears between the search field and Reset only while current settings differ from the open/last-applied snapshot (reverting a change hides Apply again); clicking Apply updates the snapshot while the dialog stays open (`renderers/native/chrome/SettingsDialog.ts`, `SD_STYLE_REV` 13).
- **Chart settings: explicit "Done" in the footer.** The dialog's footer had only
  "Reset defaults" on the left, leaving the header ✕ as the only dismiss in a
  long, live-edit panel. A trailing primary button (`.vela-sd-btn--primary`, the
  accent fill) now sits at the footer's right edge and closes the dialog.
  `renderers/native/chrome/SettingsDialog.ts` (`footer:` builder + stylesheet,
  which also bumped `SD_STYLE_REV` to 7 so cached style tags refresh).
- **Settings-dialog host sections: `'canvas'` placement.** `HostSettingsSection`
  accepts a fourth placement, `'canvas'`, which inlines the section's rows into
  the built-in Canvas tab (a section title, no tab marker — same semantics as
  `'symbol'`). MAWS uses it to fold its Theme group into the Canvas tab so
  canvas + theme settings share one tab (`renderers/native/chrome/SettingsDialog.ts`,
  `renderHostSections()` — appended before the next tab marker so the pane
  split files the rows under Canvas).
- **Cell view cluster: no zoom / reset buttons.** The hover pill pinned to the
  bottom-center of a cell's plot carried zoom out / zoom in / reset view next to
  its drag handle and maximize chip. Wheel, pinch and `mod+Arrow` already zoom and
  "Reset chart" is in the context menu, so the two zoom buttons and the reset
  button are gone (`widget/cell-controls.ts` `refresh()`); the cluster keeps only
  the drag handle and maximize chip. A grid with no button to show (a single,
  un-maximized cell) never reveals the pill at all, so a lone chart no longer grows
  one on hover. Covered by `test/cell-controls.test.ts`.
- **Stochastic: the reference dialog's Inputs / Style split, and a working higher
  timeframe.** The catalog's Stochastic declared every control on one Inputs tab
  under `Settings` / `Style` group headers and read none of those style rows back.
  It now declares two dialog tabs: the calculation block (defaults 14 / 1 / 3, the
  reference's fast stochastic) on Inputs, and one compact `inline=` row per drawn
  element on Style (`%K`, `%D`, `Upper` / `Middle` / `Lower Band` at editable
  levels, `Background`)
  followed by the "Labels on price scale" / "Values in status line" toggles.
  `Timeframe` and `Wait for timeframe closes` calculate on a resampled series via
  the new `classics/htf.ts` (bucket helpers + projection back onto the chart's
  bars). `core/native-indicators/classics/oscillators.ts`.
- **Indicator dialogs: size locked across tabs; per-plot price-scale labels work.**
  The indicator-inputs dialog sized itself to its content, so switching tabs (or a
  `when` gate firing) re-sized and re-centered it under the pointer. On open it now
  locks to the largest tab's natural size (measured over two frames — Zag flips
  open state asynchronously) and shorter tabs scroll instead
  (`renderers/shared/IndicatorInputsDialog.ts`). The native renderer never read a
  plot's `display.priceScale` when drawing the scale gutters, so the "Labels on
  price scale" toggle did nothing: the chrome layer now draws one colored value
  chip per line-like plot at its latest value — in the indicator's own scale
  column for merged indicators, in the pane master scale otherwise, fill anchors
  and non-pane plots exempt — and the last-price chip still draws after them.
  `renderers/native/chrome/ChromeRenderer.ts` (`drawIndicatorValueChips`).

- **"Labels on price scale": one catalog-wide toggle, OFF by default.** The chrome
  layer draws a value chip on the price scale for every plot that shows there, and
  a series that declares no `display` shows everywhere — so every indicator stamped
  its latest value onto the axis whether or not that value reads there (a bounded
  oscillator's `0.0` beside the price scale is noise). The catalog now declares one
  shared switch, `core/native-indicators/scale-labels.ts` (`SCALE_LABELS_KEY` =
  `labelsOnPriceScale`, OFF), which:
  - the classics adapter appends last to every spec's schema (`classics/define.ts`
    `classicInputs()` — on a tabbed spec it lands on that spec's trailing tab, beside
    the "Show settings in legend" switch it follows), and
  - stamps onto the plots it emits (`withScaleLabels()` in `ClassicIndicator.recompute()`),
    keeping a plot's own explicit `priceScale` and leaving pane-hidden fill anchors
    alone.

  A study that draws only markers or segments declares `scaleLabels: false` and
  gets no switch (ZigZag, Williams Fractal) — it has no latest value to label.
  Host-registered
  natives opt in by appending `scaleLabelsInput()` to their schema and stamping
  `withScaleLabels()`/`scaleLabelsOn()` onto their series — MAWS does this for PMO
  (`lib/vela-native-indicators.ts`). Layer-backed natives with no value series
  (volume, VRVP, Order Blocks) have nothing to label and declare no switch. Values
  and their chips persist with the indicator's inputs, so a per-chart toggle
  restores with the workspace. Covered by `test/scale-labels.test.ts`.
- **Legend names, live values, and price-scale labels are separate.** Every
  calculation input opts into the settings-based name with `InputSchema.legend: true` —
  set by the shared
  `lengthInput`/`intInput`/`floatInput`/`optionInput`/`sourceInput` factories
  (`classics/shared.ts`) and left off look-only inputs (widths, opacity, offsets) and
  explicitly switched off on oscillator thresholds. `legendSettingsText()`
  (`core/native-indicators/legend-settings.ts`) joins those values in declaration
  order, and every descriptor's `titleFor` turns it into the instance's name:
  `Stoch 14 1 3`, `RSI 14 Close`, `MACD 12 26 9 Close`, `PMO 35 20 10 Close`.
  - The `legendSettings` switch ("Show settings in legend", ON) rides in each
    indicator's settings dialog — the classics get it from `classicInputs()`; PMO,
    order blocks, VRVP and volume declare it themselves (volume's name carries its
    bar-height look, `Volume 20`). Off ⇒ plain `Stoch`; live-value visibility is
    controlled separately.
  - The `legendValues` switch ("Show values in legend", ON) hides or shows that
    indicator's live value independently of its name. It follows the chart-wide
    Values switch; the data window still reports every plot.
  - `titleFor` wins over `shortTitle` and is re-derived on every structural remount
    (every input edit), so the chip follows the dialog live. The settings header and
    the legend share the name. Covered by `test/status-title.test.ts` and the
    inputs-aware-title case in `test/orchestrator.test.ts`.

- **A session's first run never executes over ZERO loaded bars.** `EngineOrchestrator`
  poked every session with `'complete'` as soon as the history load *finished*, even
  when it finished with **no bars** (a provider answering empty, or a persisted script
  restored before the first snapshot). Real runtimes read `bars[0]` unguarded, so PineTS
  threw `Cannot read properties of undefined (reading 'openTime')` inside `onError`, the
  session died, and the legend row stayed on "loading" for the rest of the page's life —
  once per restore, for every persisted script. Now:
  - `executeIndicator` hands a session `historyState: 'backfill'` while `bars.length === 0`,
    so the engine's own run policy holds it (Pine's `deferred`), and
  - `notifySessionsBars` **withholds** a `'complete'` announced over zero bars and
    re-delivers it as `'complete'` on the first real bar — the release is byte-identical
    to the original, just later. Any other poke over an empty array is dropped (there is
    nothing to compute), and a new load (`resetHistoryState`) takes the release back.

  Covered by `test/orchestrator.test.ts` (`a Pine-shaped engine never runs over ZERO
  loaded bars`), which fails with the exact console error above when the guard is removed.
- **Main chart pane maximize button removed.** The renderer's main price-pane maximize
  control occupied the same top-right position as MAWS's workspace chart-maximize
  control in multi-chart view. `renderers/native/chrome/PaneControls.ts` now leaves
  that action to the workspace, while study-pane maximize controls remain available.
  Covered by `test/pane-controls.test.ts`.
- **Dense native WebGL geometry keeps painter order and DPR stroke width.** Thin
  dense lines flush at each series boundary so later fills, candles, and series
  cannot be reordered above them. The `GL_LINES` hairline path is used only at
  integer DPR; fractional DPR retains the analytic-AA quads. Adjacent eligible
  fill bands share one strip upload while keeping separate run ranges and their
  original painter order. Covered by `test/native-polyline-lod.test.ts`.
- **A dense frame uploads its GPU geometry once.** Each pane's triangles, fill strips and
  hairline ranges are appended to one reusable vertex buffer with an ordered draw list, so
  painter order (fills under their series, interleave layers between z slots) is unchanged
  while the nine-plus per-flush `bufferData` calls collapse to one. Firefox/ANGLE was
  spending ~2 ms per drag frame in those driver calls alone. The WebGL context also requests
  no MSAA (line edges are already analytically feathered). It does NOT request
  `desynchronized: true`: Chrome honors that hint by presenting the canvas outside the
  compositor's frame sync, which let the transparent data canvas tear against the other canvas
  layers (backdrop, chrome, crosshair) and flash dark artifact shadows during pan/zoom. The
  context stays on the synchronized path, so every layer is presented in the same frame.
- **Round line joins are skipped below 4 px bar spacing; area fills allocate no
  per-point objects.** A join is a 6–20-triangle fan at every vertex of every
  series, and below 4 px spacing its ~1 px radius is invisible beside the
  overlapping AA quads — a Firefox CPU profile showed it at 42% of non-idle
  samples during dense dragging. `LINE_JOIN_MIN_SPACING` is now 4. Area fills
  reuse x/y scratch arrays and interpolate vertex colors in-place (`Batch.quad4Gradient`)
  instead of allocating a point object and RGBA arrays per bar; candle layout
  writes into a reusable geometry object. Covered by `test/native-polyline-lod.test.ts`,
  `test/native-gl-batch.test.ts`, and `test/native-candle-lod.test.ts`.
- **Pointer hover work is coalesced to one pass per frame.** `NativeRenderer.handlePointerMove`
  only records the latest position and invalidates the cursor tier; the readout, mark
  hit-tests and `onCrosshairMove` subscribers run once from `renderFrame`/`animTick`.
  A high-polling-rate mouse no longer runs them (and their DOM subscribers) per raw
  event. `widget/statusline.ts` also re-walks its width ladder only when the readout's
  digit counts (or visibility/parts/fit mode) change — a value tick with the same
  width only rewrites the numbers, avoiding a forced layout per crosshair move.
  Covered by `test/statusline-fit.test.ts`.
- **The ticker/OHLC readout sits against the chart's top edge.** A 4px upward
  adjustment compensates for the baseline-aligned rows' line-box offset, closing the
  remaining visible gap below the app toolbar. Covered by `test/statusline-replay.test.ts`.
- **Legend plot values update existing DOM nodes.** When a pan changes indicator
  readouts, `InputsUI.setPlotValues` updates the existing text nodes and colored spans
  instead of removing and recreating them. This preserves the accessible tree structure
  while avoiding per-frame DOM churn. Covered by `test/inputs-ui-plot-values.test.ts`.
- **Empty overlay layers skip their full-canvas paint.** The volume and VPVR layers, the user
  drawing layer, and SDK layers that opt into `hasContent` (MAWS session/event breaks and
  trade zones) clear once when they have nothing to show, then do no work until content
  returns. The canvas stays in place (no layout or compositor-visibility churn), so layer
  order and hit-testing are unchanged; layers that omit `hasContent` paint every frame as
  before. This removes several full-viewport transparent-canvas clears per frame — work that
  costs Firefox a main-thread surface touch even when the layer is empty. Covered by
  `test/native-volume-layers.test.ts`.
- **Dense sub-pixel candle aggregation reuses overlapping color runs.** The common zoomed-out
  case now extends a pixel column's existing candle-coverage run in place instead of allocating
  a replacement object for each overlapping bar. Gap/color handling is unchanged; a local
  synthetic 20,000-bar microbenchmark showed about 40–55% lower median aggregation time across
  alternating-color and trend-like inputs. Covered by `test/native-candle-lod.test.ts`.

- **True Black is OLED true black.** `BLACK_THEME` (a MAWS-added palette, not
  upstream) paints every surface `#000000` — `bgPanel`, `bgCard` and `bgBar`
  were raised greys (`#111111` / `#1a1a1a` / `#171b26`) and made the shell's
  panels and bars read grey beside the black chart. Hairline `#222222` borders
  do the separation; only transient chip/hover tones stay lifted. MAWS migrates
  persisted raised tones via `migrateOledBlackSurfaces` in `lib/app-theme.ts`.
  `core/theme.ts`.
- **Gruvbox theme name.** `ThemeName` gains `'gruvbox'` and `resolveTheme`
  maps it to a new `GRUVBOX_THEME` palette (hardcoded gruvbox dark: bg0
  `#282828`, fg1 text, neutral green `#98971a` / red `#cc241d` candles — the
  colorscheme's base tones, not its bright variants, so bodies/borders/wicks
  read muted against bg0). Upstream code paths that
  only ever see `dark`/`classic`/`light` are untouched; MAWS selects it from
  its own theme switch and settings rows. `core/options.ts`, `core/theme.ts`.
- **Gruvbox menu surface.** `VelaTheme` gains optional `bgOverlay`, consumed
  by `themeTokens` as `--vela-surface-overlay` (default `bgCard`, so other
  themes are unchanged). `GRUVBOX_THEME` sets it to bg0 `#282828` — the same
  surface the settings dialog uses — so dropdown menus (select lists, the
  layout-picker popover, the drawing-toolbar flyout, kit menus' switch
  wells) match the global settings menu instead of reading as the lighter
  bg1 card tone. Elevated surfaces that are not menus (inputs, badges,
  toasts, pickers' inner fields) keep `bgCard`. MAWS mirrors the same split
  for its React menus via `--app-menu` in `lib/app-theme.ts` (gruvbox →
  `backgroundColor`, other themes → `elevatedColor`). `core/options.ts`,
  `core/theme.ts`, `core/tokens.ts`, `widget/layout-picker.ts`,
  `renderers/native/drawings/DrawingToolbar.ts`.

Conventions:

- Run the engine's own suite with `npm run test:charting` (vitest). The app's
  jest suite ignores this folder and stubs the engine wholesale via
  `__mocks__/vela.js` and `__mocks__/vela-providers-binance.js`.
- This folder is excluded from the app's eslint config; keep changes in
  upstream's style so future upstream syncs stay diffable.
- The engine is Apache-2.0 with a NOTICE-based attribution requirement: the
  in-chart attribution mark must stay enabled (or carry an equivalent notice).
  **Local change:** the mark is restyled, not removed — the V draws at 16 px
  (14 px on mobile) and the wordmark stays hidden instead of expanding on hover,
  so the notice stays visible while the logo stays quiet.
  (`renderers/native/chrome/AttributionMark.ts`)
- The npm package `@luxalgo/vela` stays in dependencies only to satisfy the
  peer dependency of `@luxalgo/vela-pinets` (which imports
  `@luxalgo/vela/plugin` for `stableSeriesId` and the default plot colors).
  All app code imports the vendored source above (`@/lib/charting`), never the
  registry copy.
- **`below-data` layer owners keep the bottom z key.** `mountIndicator` gave every
  native indicator that paints through an SDK layer the top z key
  (`assignIndicatorZTop`), which put a layer that declared `placement: 'below-data'`
  (MAWS's volume-heat overlay) *above* the data canvas — its opaque cells then
  painted over the candles. The mount now checks the backing definition: an
  `above-data` layer still mounts at the top (its key must agree with where its
  canvas actually sits), a `below-data` layer mounts with `assignIndicatorZ`, the
  same bottom key a plain series gets, so the declared placement holds.
  (`renderers/native/NativeRenderer.ts`)
- **Anchor-offset warnings demoted to debug.** `NativeRenderer.refreshAnchorOffset` emitted `console.warn` when an indicator's anchorTime matched no loaded bar, or when it started before the first bar with no series to align on. Both are expected runtime conditions (trimmed history, draft indicators, timeframe switches) that the code already handles gracefully by falling back to offset 0. Changed to `console.debug` so they no longer pollute the browser console. (`renderers/native/NativeRenderer.ts`)
- **Pan/zoom frame cost.** Two changes, both measured with the app's pan harness (`lib/../scripts/perf-pan.mjs`, 120 Hz budget): (1) `chrome/tz.ts` rebuilt an `Intl.DateTimeFormat` and `widget/format.ts` a `NumberFormat` on every call — both run from the backdrop/chrome painters each frame, so the formatters and the per-hour zone offset are now cached; (2) the volume columns and the VPVR profile share ONE canvas (`volume/paintVolume.ts` batches columns into one path per direction, `vpvr/paintVpvr.ts` batches rows into four colour/alpha buckets, `VolumeRenderer.render` reports whether it cleared the surface and `VpvrRenderer.render` accepts `{ clear }` so only one of them wipes it per frame). Canvas layers per chart went 10 → 9 and compositor rasters 424/s → 362/s on the harness. `chrome/CrosshairRenderer.ts` also skips its full-canvas clear when there is no crosshair, ghost or separator hover and the layer is already clean.
- **Symbol picker: restyled to match the command center and indicators dialog.** The CSS constant in   `widget/symbol-picker.ts` (`CSS`, style-id `vela-widget-symbolpicker`) was rewritten to consume `--app-*` tokens (with `--vela-*` fallbacks) so the dialog card, header tint, search bar, tab strip, column-header row, result rows, exchange badge, and favourite diamond all follow the same visual language as the React command centre and indicators panels: 12 px rounded card, 4.5%/2% tinted header/tab surfaces, 34 px 8 px-radius search bar, 30 px category tabs with scale(1.08) active emphasis, 36 px grid rows with 55%-hover tint, border-free amber venue label, teal diamond.   The search bar now sits in the header row between the title label and the close button, and the card uses the command centre's fixed height and centred placement. The Exchange column now shows known venues as a brand lockup — their inline SVG logo mark plus a bold uppercase brand wordmark in the venue's colour (Binance, Hyperliquid, Coinbase) — with the old plain coloured label kept as the fallback for unknown venues.   - **Symbol picker column alignment (simple grid fix).** The column header bar now lives INSIDE the scroll container as a sticky top row, and the header and every result row share ONE CSS grid template (`--sp-cols` on `.vela-sp-list`, mobile overrides the same variable) with the same side margins and padding, so every column lines up and the scrollbar cannot shift the rows. The columns are Asset, Price, 24H Change, Exchange and Fav. All of them (header label and row cells) are left-aligned: each label sits directly above the start of its data. Price and 24H Change are two separate columns; mobile hides both.   - **Symbol picker width.** The card is 840 px wide on desktop (still capped at `100vw - 24px`), with a 16 px column gap and wider Price (100 px), 24H Change (96 px) and Exchange (140 px) tracks, so the five columns are not cramped. The sizing rule uses `.vela-dialog.vela-sp-dialog` because the base `.vela-dialog` sheet loads later and caps dialogs at 560 px wide and 70 vh tall; the two-class selector beats that cap. Mobile keeps its fullscreen card and 3-column template.
   - **Symbol picker opens contained in the workspace.** The Dialog is created with `contained: true`, so the backdrop and positioner are absolute inside the workspace instead of fixed to the viewport. Before, the 840 px card centred on the window and the workspace's right edge (the side panel boundary) clipped its right side, hiding the Fav column. The card now sizes with `calc(100% - 24px)` against the positioner, so it never outgrows the chart area.
   - **Column positions stay fixed across categories.** `.vela-sp-list` now sets `scrollbar-gutter: stable`, so it always reserves the vertical scrollbar width. Before, a category with only a few rows (ETFs, Commodities, Forex) had no scrollbar, so its client width was 8 px wider and the Price, 24H Change, Exchange and Fav columns jumped to the right when switching tabs. Column left edges now match in every category.
   - **Category strip fits the panel.** The seven tabs (`All` … `Commodities`) now use `flex: 1 1 0` with `min-width: 0`, centred labels and ellipsis, so they share the strip width equally and the strip never scrolls on desktop. The `scale(1.08)` active emphasis was replaced by an 8% tint wash and semibold label, because a scaled tab overlapped its neighbours once tabs were equal-width. Hover only brightens the label text (no fill); only the active tab wears the fill. The selected tab uses the same overlay colour as the hovered rows: `--app-overlay`, a translucent wash of the theme's text colour whose alpha is computed in `applyAppTheme` (`lib/theme-contrast.ts` `overlayWash`) so the fill clears the surface by at least 1.5:1 on every palette (around 20% on black, 13-16% on dark, classic, gruvbox and light). The chart settings dialog uses the same token with `--vela-hover` as fallback. Its left/right edges line up with the row overlays below: the picker strip pads 6 px left and 14 px right (6 px row margin + 8 px scrollbar gutter); the command center strip pads 12 px to match its row list; the settings rail pads 20 px to match the pane content. Mobile keeps horizontal scrolling with `flex: none` (14 px padding) so the labels stay readable on a phone.
   - **Symbol picker drags like the indicators and settings panels.** The dialog is now created with `draggable: true`, so the card can be moved by dragging bare header space; the search field and close button keep their own gestures (the drag never starts on an input/button). On mobile the shell fullscreens the card and the kit CSS nulls the drag `transform`, so it is desktop-only in effect — the same behaviour the indicators panel already had. `widget/symbol-picker.ts`.
- **data-layer on every chart canvas.** Each renderer canvas carries a `data-layer` attribute (`backdrop`, `data`, `volume`, `chrome`, `drawings`, `cursor`, `ext-<id>`) so the dev perf overlay (`?perf=1`, BUSIEST LAYER row) and DevTools can name which layer is repainting. The attribute itself is inert.
- **Full config replace for chart templates.** `NativeRenderer.applyConfig` merges onto the live config, and `mergeConfig` is deliberately additive for `chartTypes`, `marks.groups`, `panes.heightWeights` and `stacking.series` — correct for a settings patch, wrong for a template, which left entries from the previous chart state behind. `NativeRenderer.replaceConfig(doc)` runs the same pipeline over `blankConfigBase()` (those bags empty), resets unnamed panes to the default height and clears stale indicator z keys before applying the document. `RendererControl.replaceConfig` forwards it (falling back to `applyConfig` on other renderers) and `IChartRenderer.replaceConfig` is the optional port method. MAWS `applyTemplate` uses it. (`renderers/native/core/chartConfig.ts`, `renderers/native/core/SceneGraph.ts`,   `renderers/native/NativeRenderer.ts`, `core/RendererControl.ts`, `core/ports/IChartRenderer.ts`.)

- **Render path: fewer per-frame calls, smaller GPU chart budget.** (1) `WebGL2Backend.render()`
  rebound the geometry program, VAO, uniform and buffer before every recorded draw command;
  those bindings now stay in place across consecutive geometry commands and are restored only
  after a drawing-slice composite swaps them (`renderers/native/backend/WebGL2Backend.ts`).
  (2) The WebGL chart budget default dropped from 8 to 4 cells (`workspace/VelaWorkspace.ts`
  `maxWebglCells` default; MAWS passes 4 in `components/charts/VelaWorkspaceHost.tsx`), so a
  large grid keeps at most four live WebGL contexts and the remaining cells use the canvas2d
  backend. (3) The status line rebuilt its OHLC cells with `replaceChildren` on every pointer
  move; it now reuses the cell nodes and rewrites only changed text and ink
  (`widget/statusline.ts` `renderValues`), which removes most of the crosshair's DOM and
  layout work.

