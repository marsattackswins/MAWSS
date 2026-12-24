// Public composition root + default backends
export { Vela } from './Vela';
export type { VelaDeps, RunIndicatorResult } from './Vela';
export { RendererControl } from './core/RendererControl';
// The second pulse behind time displays — share one between a host clock and
// `chart.renderer.setWallClock` so the countdown chip never reads a different second.
export { SecondClock, type WallClock } from './core/util/wall-clock';
export { NativeRenderer } from './renderers/native/NativeRenderer';
// The drawing-toolbar VIEW as a standalone component — a workspace shell mounts ONE
// shared bar (dock:'static') and routes it to the active chart's `chart.drawings`.
export { DrawingToolbar, type DrawingToolbarOptions } from './renderers/native/drawings/DrawingToolbar';
// The workspace LAYOUT-PICKER VIEW as a standalone component — the same panel the
// workspace topbar opens, for hosts that keep their own topbar (mount it against a
// host trigger; the workspace root is the token/positioning host).
export { LayoutPicker, type LayoutPickerOptions, type LayoutPickerShape } from './widget/layout-picker';
export type { ChartConfig, ChartStyle } from './renderers/native/core/chartConfig';
export { MultiProviderFeed } from './data/MultiProviderFeed';
export { CachingDataFeed } from './data/CachingDataFeed';
export { BarStore, sharedBarStore } from './data/BarStore';
export { timeframeToMs } from './data/timeframe';
export { DataControl } from './core/DataControl';
export { DrawingsControl } from './core/DrawingsControl';
export { MarksControl } from './core/MarksControl';
export {
    ReplayControl,
    type ReplayState,
    type ReplayStartOptions,
    type ReplayEndReason,
    type ReplayBounds,
    type ReplayTick,
    type ReplayTickSource,
} from './core/ReplayControl';
export { lowerTimeframeTicks, barsToTicks } from './core/replayTicks';

// Native indicators (core-computed, no scripting engine) — register a type, then chart.addNativeIndicator(type)
export { registerNativeIndicator, unregisterNativeIndicator, getNativeIndicator, nativeIndicatorTypes, nativeIndicatorDescriptors } from './core/native-indicators';
export type { NativeIndicator, NativeIndicatorContext, NativeIndicatorDescriptor, NativeIndicatorInfo, NativeIndicatorOutput } from './core/native-indicators';
// The one "Labels on price scale" toggle every indicator declares (OFF by default).
export {
    SCALE_LABELS_KEY,
    SCALE_LABELS_TITLE,
    SCALE_LABELS_DEFAULT,
    SCALE_LABELS_GROUP,
    scaleLabelsInput,
    scaleLabelsOn,
    withScaleLabels,
} from './core/native-indicators';
// The one "Show settings in legend" toggle every indicator declares (ON by default).
export {
    LEGEND_SETTINGS_KEY,
    LEGEND_SETTINGS_TITLE,
    LEGEND_SETTINGS_DEFAULT,
    LEGEND_SETTINGS_GROUP,
    legendSettingsInput,
    legendSettingsOn,
    legendSettingsText,
    legendTitle,
    LEGEND_VALUES_KEY,
    LEGEND_VALUES_TITLE,
    LEGEND_VALUES_DEFAULT,
    legendValuesInput,
    legendValuesOn,
} from './core/native-indicators';
export { BLACK_THEME, DARK_THEME, LIGHT_THEME, resolveTheme, THEME_INDICATOR_COLORS, type ThemeIndicatorColors, resolveThemeIndicatorColors } from './core/theme';
export { TypedEventBus } from './core/events/EventBus';

// User drawings (model + registry + persistence; renderer-agnostic)
export {
    Drawing,
    DrawingStore,
    registerDrawingType,
    createDrawing,
    deserializeDrawing,
    defaultToolbar,
    buildToolbar,
} from './core/drawings';
export type {
    DrawingTypeKey,
    SerializedDrawing,
    DrawingPoint,
    DrawingStyle,
    DrawingText,
    DrawingsDocument,
    DrawingsOption,
    DrawingTypeMeta,
    ToolbarDefinition,
    ToolbarGroupConfig,
    SettingsSchema,
    SettingsField,
    Projector,
    SnapMode,
    DrawingIntent,
    DrawingMode,
    IDrawingsRendererPort,
    DrawingSeriesBar,
    DrawingSeriesState,
    DrawingSeriesGateway,
} from './core/drawings';

// Timeline marks (`chart.marks`): host events on a lane above the time axis.
export type { TimelineMark, MarkGlyph, MarkShape, MarkContent, MarkContentSource, MarkPanelItem, MarkGroup, MarkClickEvent } from './core/marks';

// Public types
export type * from './core/model';
export type {
    VelaOptions,
    MarketConfig,
    MarketSwitch,
    MarketSnapshot,
    VelaTheme,
    ThemeName,
    ProviderName,
    RendererConstructor,
    RendererDisplayOptions,
    AnimationConfig,
    IntroStyle,
    IntroConfig,
    IntroAnimation,
    AddIndicatorOptions,
    SettingsVisibilityPolicy,
} from './core/options';
export type { IndicatorHandle, IndicatorEventMap } from './core/IndicatorHandle';
export type { VelaEventMap } from './core/events/types';
// The script-run surface: the `script:run` payload and what `chart.runScript()` resolves.
export type { ScriptRun, ScriptRunCause, ScriptRunResult } from './core/script-run';
export type { StrategyState, StrategyTrade, StrategyFill } from './core/model/strategy';
export type {
    IChartRenderer,
    RendererCapabilities,
    IndicatorRenderHandle,
    CrosshairEvent,
    ClickEvent,
    AxisLongPressEvent,
    InputChangeEvent,
    VisibleRange,
    DataWindowReadout,
    DataWindowGroup,
    DataWindowRow,
    DataWindowOHLC,
    ZoomCandlesInfo,
} from './core/ports/IChartRenderer';
export type {
    ScriptingEngine,
    EngineCapabilities,
    PreparedScript,
    ExecutionRequest,
    ExecutionHandlers,
    ExecutionSession,
    ExecutionMarket,
    FetchSeries,
    EngineAlert,
    EngineWarning,
    VisibleBarRange,
    BarsChangeReason,
    EngineContextSnapshot,
    ContextSelect,
} from './core/ports/ScriptingEngine';
export type { MarketDataFeed, SymbolInfo, BarRange } from './core/ports/MarketDataFeed';
export type { DataProvider, ProviderInfo, ProviderCapabilities, SymbolDescriptor } from './core/ports/DataProvider';
export type { Resolved, ParsedSymbol } from './data/ProviderRegistry';
export type { SceneInspection, IndicatorSummary } from './core/engine/inspect';
export type { VisibleRangePreset } from './core/visible-range';

// The plugin SDK surface (also available as the `vela/plugin` subpath).
export * from './plugin';
