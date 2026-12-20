# Charting engine

Vendored source of [LuxAlgo's open-source vela](https://github.com/luxalgo/vela)
charting library (v0.8.1, Apache-2.0 — see `LICENSE` and `NOTICE`, which must be
preserved). MAWS consumes this source directly instead of the published npm
package, so local fixes land here rather than in a separate repo.

Layout is upstream's `src/` flattened into this folder (`Vela.ts`, `core/`,
`data/`, `renderers/`, `ui/`, `widget/`, ...); upstream's `test/` is in
`test/` with its `../src/` imports rewritten to `../`.

Local changes on top of upstream v0.8.1:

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
  multiply the pixel cost.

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
- **Chart settings: two-page book layout.** Flat settings panes are split into a left and a right page, with each section group (title plus all its rows) kept intact on one page and groups distributed in reading order balanced by row count. Style wrappers (`display:contents` groups on the Symbol page) stay atomic inside their section group, and a page with only one section splits its rows in half so it still has two panes. Structured panes keep their TOC tree / instance strip and mobile stays single-page; dialog width stays set to the pill strip (`renderers/native/chrome/SettingsDialog.ts`, `SD_STYLE_REV` 16; `ui/components/dialog/styles.ts`, `DIALOG_STYLE_ID` 13).
- **Chart settings: unchecked toggles are readable.** Unchecked switches in the dialog were nearly invisible on the dark surface; they now use a muted-foreground outline plus a 6% foreground fill (`renderers/native/chrome/SettingsDialog.ts`, `SD_STYLE_REV` 14).
- **Chart settings: checked toggles use the light selected fill.** Checked switches in the dialog were accent blue; they now use the same light fill with a dark tick as the indicator settings' white checkboxes (`--vela-selected-bg` / `--vela-selected-fg`), keeping the accent off the checkboxes (`renderers/native/chrome/SettingsDialog.ts`, `SD_STYLE_REV` 30).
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
  no MSAA (line edges are already analytically feathered) and `desynchronized: true`.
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
- **data-layer on every chart canvas.** Each renderer canvas carries a `data-layer` attribute (`backdrop`, `data`, `volume`, `chrome`, `drawings`, `cursor`, `ext-<id>`) so the dev perf overlay (`?perf=1`, BUSIEST LAYER row) and DevTools can name which layer is repainting. The attribute itself is inert.
- **Full config replace for chart templates.** `NativeRenderer.applyConfig` merges onto the live config, and `mergeConfig` is deliberately additive for `chartTypes`, `marks.groups`, `panes.heightWeights` and `stacking.series` — correct for a settings patch, wrong for a template, which left entries from the previous chart state behind. `NativeRenderer.replaceConfig(doc)` runs the same pipeline over `blankConfigBase()` (those bags empty), resets unnamed panes to the default height and clears stale indicator z keys before applying the document. `RendererControl.replaceConfig` forwards it (falling back to `applyConfig` on other renderers) and `IChartRenderer.replaceConfig` is the optional port method. MAWS `applyTemplate` uses it. (`renderers/native/core/chartConfig.ts`, `renderers/native/core/SceneGraph.ts`, `renderers/native/NativeRenderer.ts`, `core/RendererControl.ts`, `core/ports/IChartRenderer.ts`.)
