/**
 * Types of Kiseki Chart's public API (the names exported from `src/index.js`).
 *
 * Written by hand: the code is plain JavaScript and has no build step. `test/types.test.js` checks that every
 * exported name is declared here. Members that only the engine itself uses are left out.
 */

/* ───────────── Basics ───────────── */

/** UNIX time in milliseconds. */
export type Time = number;

export interface Bar {
  time: Time;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

/** A color: a CSS color, an index into the theme's categorical palette, or a role name ('up', 'down', 'accent', …). */
export type ColorLike = string | number;

/** A time zone: a fixed offset from UTC in ms, or a TimeZone (an IANA zone, summer time included). */
export type Zone = number | TimeZone;

export class EventEmitter {
  /** @returns a function that removes the handler */
  on(type: string, fn: (payload: any) => void): () => void;
  off(type: string, fn: (payload: any) => void): void;
  emit(type: string, payload?: any): void;
}

/* ───────────── Data ───────────── */

/** Bars in columns: every column is a Float64Array. With `aliased`, open / high / low / close are one array (ticks). */
export class BarData {
  constructor(capacity?: number, options?: { aliased?: boolean });
  /** Tick data: one price column shared by open, high, low and close. */
  static ticks(capacity?: number): BarData;
  static from(rows: Bar[]): BarData;
  length: number;
  capacity: number;
  readonly aliased: boolean;
  time: Float64Array;
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  close: Float64Array;
  volume: Float64Array;
  ensure(n: number): void;
  push(time: Time, open: number, high: number, low: number, close: number, volume?: number): void;
  setLast(open: number, high: number, low: number, close: number, volume: number): void;
  /** Keep the first n bars. */
  truncate(n: number): void;
  /** Put the first `count` bars of `older` in front (history loaded later). Returns how many were added. */
  prepend(older: BarData, count?: number): number;
  slice(from?: number, to?: number): BarData;
  /** Say that bars from index `from` on were changed in place. */
  touch(from: number): void;
  bar(i: number): Bar;
  isUp(i: number): boolean;
  readonly lastTime: Time;
  /** Index of the first bar with a time at or after t. */
  lowerBound(t: Time): number;
  /** Typical distance between bars in ms. */
  readonly interval: number;
  minmax(): MinMaxIndex;
  range(a: number, b: number): { min: number; max: number };
  clone(): BarData;
}

/** A pyramid of min / max over blocks of 16, 256, … values. */
export class MinMaxIndex {
  n: number;
  levels: MinMaxLevel[];
  update(lo: ArrayLike<number>, hi: ArrayLike<number>, from: number, n: number): void;
  query(lo: ArrayLike<number>, hi: ArrayLike<number>, from: number, to: number): { min: number; max: number };
  forEachAbove(hi: ArrayLike<number>, from: number, to: number, threshold: number, cb: (index: number) => void): void;
  /** Coarsest level whose block size is at most maxSize; null if there is none. */
  pick(maxSize: number): MinMaxLevel | null;
}

export interface MinMaxLevel {
  min: Float64Array;
  max: Float64Array;
  len: number;
  /** Values per block. */
  size: number;
}

export interface Timeframe {
  id: string;
  label: { ja: string; en: string };
  short: { ja: string; en: string };
  group: { ja: string; en: string };
  /** One bar per N ticks (1 is raw ticks). */
  ticks?: number;
  /** Fixed-length bucket in ms (nominal for weeks and months). */
  ms?: number;
  unit?: 'week' | 'month';
}

export const TIMEFRAMES: Timeframe[];
export const timeframeById: Map<string, Timeframe>;
/** Start of the bucket that t belongs to. Days, weeks and months follow the calendar of `zone`. */
export function bucketStart(t: Time, tf: Timeframe, zone?: Zone): Time;
/** Start of the bucket after the one that starts at `start`. */
export function nextBucket(start: Time, tf: Timeframe, zone?: Zone): Time;
/** Aggregate finer data (a list of BarData in time order) into time buckets. */
export function resample(sources: BarData[], tf: Timeframe, zone?: Zone): BarData;
export function aggregateTicks(ticks: BarData, count: number): BarData;

export class Aggregator {
  constructor(tf: Timeframe, zone?: Zone, last?: Bar | null, filled?: number);
  bar: Bar | null;
  add(time: Time, price: number, size: number): { bar: Bar; isNew: boolean };
}

export function decodeText(buffer: ArrayBuffer | Uint8Array): string;
export function parseCsv(text: string): { data: BarData; precision: number };

export interface SymbolInfo {
  id: string;
  /** Plain text, or per-language values such as { en, ja }. */
  description?: string | { [lang: string]: string };
  precision?: number;
  /** No live updates (an imported file). */
  static?: boolean;
  [key: string]: any;
}

/**
 * Where data comes from. `older`, `replaySources` and `orderFlow` are optional: with `older` the chart loads earlier
 * history when the view nears the first bar, with `replaySources` a replay is exact down to the finest data there
 * is, and with `orderFlow` the footprint and liquidity heatmap have trades and a book to draw.
 */
export interface Feed {
  symbols: SymbolInfo[];
  symbol(id: string): SymbolInfo | undefined;
  /** Ids of the timeframes available for a symbol. */
  timeframes(id: string): string[];
  history(id: string, tf: string): BarData | Promise<BarData>;
  /** Live updates through onBar(bar, isNew). Returns a function that unsubscribes. */
  subscribe(id: string, tf: string, onBar: (bar: Bar, isNew: boolean) => void, history: BarData): () => void;
  /** Bars older than `before` (about `count` of them); empty when there are no more. */
  older?(id: string, tf: string, before: Time, count: number): BarData | Bar[] | Promise<BarData | Bar[]>;
  /** The finest data there is, in time order (coarse old data first), for replaying tick by tick. */
  replaySources?(id: string, tf: string): BarData[] | Promise<BarData[]>;
  /** Trades with their aggressor side and the order book over time (null when there are none). */
  orderFlow?(id: string): OrderFlowInput | null;
}

export const DEMO_SYMBOLS: SymbolInfo[];
export class DemoFeed implements Feed {
  constructor(options?: {
    utcOffset?: Zone;
    ticks?: number;
    fineDays?: number;
    page?: number;
    /** Hours of trading `orderFlow()` serves trades for (8). */
    flowHours?: number;
    /** Hours of trading it synthesizes a book for (2). */
    bookHours?: number;
    /** ms between book snapshots (1000). */
    bookInterval?: number;
  });
  symbols: SymbolInfo[];
  symbol(id: string): SymbolInfo | undefined;
  timeframes(id: string): string[];
  history(id: string, tf: string): Promise<BarData>;
  subscribe(id: string, tf: string, onBar: (bar: Bar, isNew: boolean) => void, history: BarData): () => void;
  older(id: string, tf: string, before: Time, count: number): Promise<BarData>;
  replaySources(id: string, tf: string): BarData[];
  /** Synthetic trades and book for the last hours of trading; the live feed keeps appending to them. */
  orderFlow(id: string): { trades: TradeTape; book: OrderBook; tickSize: number } | null;
}

export function sampleTrades(
  data: BarData,
  options?: { bars?: number; fast?: number; slow?: number; precision?: number; seed?: number },
): TradeInput[];

/* ───────────── Time zones ───────────── */

export class TimeZone {
  constructor(id: string);
  readonly id: string;
  /** Offset from UTC in ms at the instant t. */
  offsetAt(t: Time): number;
}
/** The zone with this IANA name (cached). Throws a RangeError for a name the runtime does not know. */
export function timeZone(id: string): TimeZone;
/** The device's zone. */
export function localZone(): Zone;
/** An IANA name, an offset in ms, a TimeZone or nothing (the device's zone) → a zone. */
export function resolveZone(zone?: string | Zone | null): Zone;
export function offsetAt(zone: Zone, t: Time): number;
/** The instant at which the zone's wall clock shows `wall` (a wall-clock time written as if it were UTC). */
export function wallToUtc(zone: Zone, wall: number): Time;
export function startOfDay(zone: Zone, t: Time): Time;

/* ───────────── Scales ───────────── */

export class TimeScale {
  barSpacing: number;
  rightIndex: number;
  width: number;
  n: number;
  maxSpacing: number;
  rightOffset: number;
  data: BarData | null;
  readonly minSpacing: number;
  readonly realtimeIndex: number;
  readonly atRealtime: boolean;
  x(i: number): number;
  indexAt(x: number): number;
  /** Visible index range [from, to]: fractional, not clamped to the data. */
  visibleRange(): [number, number];
  zoomAt(x: number, factor: number): void;
  scrollPx(dx: number): void;
  clamp(): void;
  timeToIndex(t: Time): number;
  indexToTime(i: number): Time;
}

export type ScaleMode = 'linear' | 'log' | 'percent';

export class PriceScale {
  constructor(options?: { top?: number; bottom?: number; visible?: boolean });
  /** Lowest and highest value shown. */
  lo: number;
  hi: number;
  /** Follow the visible values (turned off while the user rescales by hand). */
  auto: boolean;
  mode: ScaleMode;
  visible: boolean;
  format: (value: number) => string;
  formatTicks: ((values: number[]) => string[] | null | undefined) | null;
  minStep: number;
  y(value: number): number;
  value(y: number): number;
  fit(min: number, max: number): void;
  zoom(factor: number): void;
  pan(dy: number): void;
  setMode(mode: ScaleMode): void;
  setHeight(h: number): void;
  label(value: number): string;
  ticks(minGap?: number): { y: number; value: number; label: string }[];
}

export function niceStep(range: number, maxTicks: number): number;
export function linearTicks(lo: number, hi: number, maxTicks: number, minStep?: number): number[];

/* ───────────── Themes, formats, words ───────────── */

export interface Theme {
  name: string;
  scheme: string | { up: string; down: string };
  up: string;
  down: string;
  accent: string;
  palette: string[];
  [role: string]: any;
}

export const themes: Record<string, Theme>;
export const candleSchemes: Record<string, { up: string; down: string; [key: string]: any }>;
export function resolveTheme(theme?: string | Partial<Theme>, scheme?: string | { up: string; down: string }): Theme;
export function resolveColor(theme: Theme, color: ColorLike): string;
export function withAlpha(color: string, alpha: number): string;

export namespace format {
  function formatPrice(v: number, precision?: number): string;
  function formatCompact(v: number): string;
  function formatPercent(v: number, digits?: number): string;
  function formatSigned(v: number, precision?: number): string;
  /** Wall-clock parts in a zone (`mo` is 1 to 12, `wd` 0 for Sunday). */
  function dateParts(t: Time, zone?: Zone): { y: number; mo: number; d: number; wd: number; h: number; mi: number; s: number; ms: number };
  function formatDateTime(t: Time, zone: Zone, interval: number): string;
  function formatMark(t: Time, zone: Zone, level: number): string;
  function formatDuration(ms: number): string;
}

export function t(text: string | { [lang: string]: string }, params?: Record<string, string | number>): string;
/** Returns the language now in use ('en' when there are no messages for `lang`). */
export function setLocale(lang: string): string;
export function getLocale(): string;
export function addMessages(lang: string, map: Record<string, string>): void;

/* ───────────── Drawing primitives (for series and custom plots) ───────────── */

/** What a series or a custom plot draws with: the canvas, the visible bars and how to place them. */
export interface View {
  ctx: CanvasRenderingContext2D;
  theme: Theme;
  /** Visible bar indices [a, b). */
  a: number;
  b: number;
  x(index: number): number;
  y(value: number): number;
  barSpacing: number;
  width: number;
  height: number;
  [key: string]: any;
}

export namespace plots {
  function traceLine(v: View, arr: ArrayLike<number>, n: number, offset?: number, index?: MinMaxIndex | null, step?: boolean): void;
  function strokeLine(
    v: View,
    arr: ArrayLike<number>,
    n: number,
    options?: { color?: string; width?: number; dash?: number[] | null; offset?: number; index?: MinMaxIndex | null; step?: boolean },
  ): void;
  function fillArea(
    v: View,
    arr: ArrayLike<number>,
    n: number,
    baseY: number,
    fillStyle: string | CanvasGradient | CanvasPattern,
    options?: { offset?: number; index?: MinMaxIndex | null; step?: boolean },
  ): void;
  function fillBand(v: View, a: ArrayLike<number>, b: ArrayLike<number>, n: number, fillStyle: string, offset?: number): void;
  function fillCloud(v: View, a: ArrayLike<number>, b: ArrayLike<number>, n: number, colorAbove: string, colorBelow: string, offset?: number): void;
  function drawColumns(
    v: View,
    arr: ArrayLike<number>,
    n: number,
    options: {
      base?: number;
      baseY?: number | null;
      colors: string[];
      colorOf?: ((i: number) => number) | null;
      index?: MinMaxIndex | null;
      offset?: number;
      ratio?: number;
    },
  ): void;
  function drawDots(v: View, arr: ArrayLike<number>, n: number, color: string, radius?: number, offset?: number): void;
  function conflatedOhlc(v: View, data: BarData, up: string, down: string): void;
}

/** Resumable math: each function fills out[from..n-1] and may read what is before `from`. */
export namespace math {
  type Src = ArrayLike<number>;
  type Out = Float64Array | number[];
  function sma(src: Src, len: number, out: Out, from: number, n: number): void;
  function ema(src: Src, len: number, out: Out, from: number, n: number, alpha?: number): void;
  function rma(src: Src, len: number, out: Out, from: number, n: number): void;
  function wma(src: Src, len: number, out: Out, from: number, n: number): void;
  function stdev(src: Src, len: number, out: Out, from: number, n: number): void;
  function highest(src: Src, len: number, out: Out, from: number, n: number): void;
  function lowest(src: Src, len: number, out: Out, from: number, n: number): void;
  function midpoint(high: Src, low: Src, len: number, out: Out, from: number, n: number): void;
  function trueRange(data: BarData, out: Out, from: number, n: number): void;
}

/* ───────────── Registries ───────────── */

export class Registry<T = any> {
  constructor(kind: string);
  register(def: T): T;
  get(id: string): T;
  has(id: string): boolean;
  list(): T[];
}

export const seriesTypes: Registry<typeof Series>;
export const indicators: Registry<IndicatorDefinition>;
export const drawingTools: Registry<DrawingTool>;
export const strategies: Registry<StrategyDefinition>;
export const figureTypes: Registry<typeof Figure>;
export const markTypes: Registry<MarkType>;

/* ───────────── Series ───────────── */

/** A chart type. Extend it, implement `draw(view)` and register the class in `seriesTypes`. */
export class Series {
  static id: string;
  static label: string;
  static icon: string;
  static defaults: Record<string, any>;
  static ohlc: boolean;
  /** Draws from chart.orderflow: the chart widget loads the feed's order flow while this type is shown. */
  static orderflow?: boolean;
  /** The widest bars may be, in CSS px (80 when not set). */
  static maxSpacing?: number;
  /**
   * What a user may set on this type, by option name. The chart widget lists them in a "<Type> settings…" dialog
   * of the chart-type menu and keeps them per type.
   */
  static settings?: Record<string, SeriesSetting>;
  constructor(options?: Record<string, any>);
  options: Record<string, any>;
  data: BarData;
  chart: Chart | null;
  readonly title: string;
  draw(view: View): void;
  setData(data: BarData): void;
  update(from: number): void;
  range(a: number, b: number): { min: number; max: number };
  format(value: number): string;
  /**
   * Something of this series that can be dragged at a point of its pane (the edge of a heatmap's book), in the
   * pane's CSS px: null when there is nothing. A double click calls `reset`.
   */
  handleAt?(x: number, y: number, size: { width: number; height: number }): DragHandle | null;
}

/** One setting of a chart type (`static settings`). */
export type SeriesSetting =
  | { type: 'select'; label: string; options: [id: string, label: string][] }
  | { type: 'int' | 'float'; label: string; min?: number; max?: number; step?: number }
  | { type: 'bool'; label: string };

/** What can be dragged at a point (see `Series.handleAt`, `IndicatorDefinition.handleAt` and `Chart.handleAt`). */
export interface DragHandle {
  cursor?: string;
  move(x: number, y: number): void;
  reset?(): void;
}

/* ───────────── Indicators ───────────── */

export interface IndicatorInput {
  /** 'formula' is text in the formula language (see compileFormula), edited with a field that checks it. */
  type: 'int' | 'float' | 'bool' | 'source' | 'select' | 'data' | 'formula' | (string & {});
  label?: string;
  default?: any;
  min?: number;
  max?: number;
  step?: number;
  options?: (string | { value: string; label: string })[];
  inTitle?: boolean;
}

export interface CalcContext {
  data: BarData;
  /** Number of bars. */
  n: number;
  /** First bar to calculate; everything before it still holds the previous results. */
  from: number;
  inputs: Record<string, any>;
  out: Record<string, Float64Array>;
  src: Float64Array;
  /** The chart's time zone; read it with offsetAt(zone, time). */
  zone: Zone;
  /** The zone's offset at the latest bar, in ms. */
  utcOffset: number;
  interval: number;
  [key: string]: any;
}

export interface PlotSelf {
  state: Record<string, any>;
  index: MinMaxIndex | null;
  array: Float64Array | null;
  style: PlotStyle;
  color(c: ColorLike): string;
  format(v: number): string;
  tickSize: number;
}

export interface PlotStyle {
  color?: ColorLike;
  width?: number;
  dash?: number[] | null;
  axisLabel?: boolean;
}

export interface IndicatorPlot {
  key?: string;
  type: 'line' | 'histogram' | 'dots' | 'band' | 'cloud' | 'custom';
  color?: ColorLike;
  colors?: ColorLike[];
  colorOf?(i: number, ctx: CalcContext): number;
  width?: number;
  dash?: number[] | null;
  offset?: number | string;
  label?: string;
  base?: number;
  column?: boolean;
  a?: string;
  b?: string;
  above?: ColorLike;
  below?: ColorLike;
  opacity?: number;
  back?: boolean;
  /** `true` makes the values of `key` part of the price range; a function returns the range itself. */
  range?: boolean | ((ctx: CalcContext, self: PlotSelf, range: { min: number; max: number }, a: number, b: number) => { min: number; max: number } | null);
  colorable?: boolean;
  /** calc() assigns its own array to out[key] instead of filling one the indicator allocates. */
  external?: boolean;
  /** The value's text in the legend (instead of the indicator's number format). */
  format?(value: number): string;
  draw?(view: View, ctx: CalcContext, self: PlotSelf): void;
  last?(ctx: CalcContext, self: PlotSelf, theme: Theme): { value: number; color: string; line?: boolean } | null;
}

export interface LegendEntry {
  k?: string;
  v: string;
  color?: string;
}

export interface IndicatorDefinition {
  id: string;
  name: string;
  title?: string;
  /** One line about what it shows, for the list of indicators. */
  description?: string;
  category?: string;
  /** Overlay on the main pane (false gives it a pane of its own). */
  overlay?: boolean;
  /** 'auto' picks the digits from the size of each value. */
  precision?: number | 'inherit' | 'volume' | 'auto';
  scale?: { id: string; top?: number; bottom?: number };
  behind?: boolean;
  inputs?: Record<string, IndicatorInput>;
  buffers?: string[];
  plots: IndicatorPlot[];
  legend?(ctx: CalcContext, i: number, theme: Theme, self: PlotSelf): LegendEntry[];
  /** The instance's name in the legend, instead of name + numbers. */
  caption?(inputs: Record<string, any>): string;
  /** Not offered in the list of indicators (the host adds it itself). */
  hidden?: boolean;
  /**
   * Something of the indicator that can be dragged at a point of its pane (the edge of a volume profile), in the
   * pane's CSS px. Return null when there is nothing there.
   */
  handleAt?(at: { x: number; y: number; width: number; height: number }, self: Indicator): DragHandle | null;
  /** Not part of chart.serialize(). */
  transient?: boolean;
  /** A host opens the settings right after adding it (there is something to type first). */
  editOnAdd?: boolean;
  /**
   * The definition for these inputs, when the plots or the pane depend on them (a formula's outputs). Called
   * when the indicator is added and whenever its inputs change; it may throw to refuse the inputs.
   */
  specialize?(inputs: Record<string, any>): IndicatorDefinition;
  guides?: number[];
  zone?: [number, number];
  calc(ctx: CalcContext): void;
}

/** A running indicator, as returned by chart.addIndicator(). */
export class Indicator {
  constructor(def: IndicatorDefinition, inputs?: Record<string, any>, styles?: Record<string, PlotStyle>);
  readonly def: IndicatorDefinition;
  readonly kind: 'indicator';
  readonly id: string;
  inputs: Record<string, any>;
  styles: Record<string, PlotStyle>;
  visible: boolean;
  out: Record<string, Float64Array>;
  data: BarData | null;
  chart: Chart | null;
  readonly title: string;
  setInputs(inputs: Record<string, any>): void;
  /** Swap the definition (and optionally the inputs), keeping the id and the styles. The chart does this for `specialize`. */
  redefine(def: IndicatorDefinition, inputs?: Record<string, any> | null): void;
  setStyle(key: string, style: PlotStyle): void;
  format(value: number): string;
  legend(i: number, theme: Theme): LegendEntry[];
  serialize(): IndicatorState;
}

export function computeVolumeProfile(
  data: BarData,
  a: number,
  b: number,
  rows: number,
  options?: { valueArea?: number; maxSamples?: number; out?: object | null },
): { up: Float64Array; down: Float64Array; lo: number; hi: number; step: number; [key: string]: any };

export function computeHeatmap(
  data: BarData,
  a: number,
  b: number,
  group: number,
  step: number,
  options?: { maxSamples?: number; maxRows?: number; out?: object | null },
): { cells: Float32Array; cols: number; rows: number; col0: number; row0: number; [key: string]: any };

/** For each bar of `data`, the latest close of `other` at or before its time (NaN before the first). */
export function alignCloses(data: BarData, other: BarData, out: Float64Array, from?: number, n?: number): void;
/** The factor that puts `values` on the main series' scale at the first visible bar that has both. */
export function rebase(close: ArrayLike<number>, values: ArrayLike<number>, a: number, b: number): { k: number; f: number };

/* ───────────── Drawings ───────────── */

/** A point of a drawing: a time (`t`) and a price (`p`), so drawings stay in place on every timeframe. */
export interface DrawingPoint {
  t: Time;
  p: number;
}

export interface DrawingTool {
  id: string;
  label: string;
  /** A 24×24 SVG path. */
  icon?: string;
  points: number;
  draw(ctx: CanvasRenderingContext2D, p: { x: number; y: number }[], env: any): void;
  hit(p: { x: number; y: number }[], x: number, y: number, env?: any): boolean;
  [key: string]: any;
}

export interface Drawing {
  tool: string;
  points: DrawingPoint[];
  color?: string | null;
  [key: string]: any;
}

export interface DrawingManager {
  items: Drawing[];
  readonly busy: boolean;
  setTool(id: string | null): void;
  select(item: Drawing | null): void;
  remove(item: Drawing): void;
  /** Add a drawing from code: one step of undo, like one placed by hand. Null for an unknown tool. */
  add(drawing: { tool: string; points: DrawingPoint[]; color?: string | null }): Drawing | null;
  clear(): void;
  setColor(item: Drawing, color: string): void;
  /** Move or recolor a drawing from code (one step of undo). False when the item is not here or the points do not fit it. */
  update(item: Drawing, change: { points?: DrawingPoint[]; color?: string | number | null }): boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  /** Take back the last change to the drawings (up to 100 steps). */
  undo(): boolean;
  redo(): boolean;
  serialize(): Drawing[];
  restore(list?: Drawing[]): void;
}

export function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number;

/* ───────────── Trades and markers ───────────── */

export type TradeSide = 'buy' | 'sell' | 'in' | 'out';

export interface Fill {
  time: Time;
  price: number;
  side: TradeSide;
  qty?: number;
  label?: string;
  tag?: string;
  note?: string;
  color?: ColorLike;
  id?: string | number;
  [key: string]: any;
}

export interface RoundTrip {
  side: 'long' | 'short';
  qty?: number;
  entry: { time: Time; price: number; [key: string]: any };
  /** Without an exit the position is open. */
  exit?: { time: Time; price: number; [key: string]: any };
  label?: string;
  tag?: string;
  note?: string;
  id?: string | number;
  [key: string]: any;
}

export type TradeInput = Fill | RoundTrip;

export interface TradeMarkersOptions {
  labels?: boolean;
  connectors?: boolean;
  openLine?: boolean;
  autoscale?: boolean;
  colors?: { buy?: string; sell?: string; profit?: string; loss?: string };
  formatQty?: ((qty: number) => string) | null;
}

export class TradeMarkers {
  constructor(chart: Chart);
  readonly items: TradeInput[];
  readonly count: number;
  visible: boolean;
  /** Only what happened before this time is shown (Infinity shows everything). A replay sets it. */
  until: Time;
  set(list: TradeInput[]): void;
  add(item: TradeInput): void;
  remove(target: TradeInput | string | number): void;
  clear(): void;
  setOptions(options: TradeMarkersOptions): void;
  position(): { qty: number; avgPrice: number; realized: number; unrealized: number; bought: number; sold: number };
  reveal(target: TradeInput | string | number, animate?: boolean): void;
}

export function barIndexAt(data: BarData, time: Time): number;
export function normalizeTrades(list: TradeInput[], until?: Time): { items: { id: string | number; source: TradeInput }[]; fills: any[]; trades: any[] };
export function tradeResult(trade: any, lastPrice?: number): { open: boolean; diff: number; pct: number; amount: number | null } | null;
export function groupFills(fills: any[], gap: number): { buy: any[]; sell: any[] };
export function positionOf(fills: any[]): { qty: number; avgPrice: number; realized: number; bought: number; sold: number };
/** What of a list of trades had happened before `horizon`; a round trip whose exit is still to come is open. */
export function tradesBefore(list: TradeInput[], horizon: Time): TradeInput[];

export interface BarMarker {
  time: Time;
  position?: 'above' | 'below';
  shape?: 'circle' | 'square' | 'arrowUp' | 'arrowDown';
  color?: ColorLike;
  text?: string;
  id?: string | number;
  [key: string]: any;
}

export interface BarMarkers {
  readonly items: BarMarker[];
  readonly count: number;
  visible: boolean;
  /** Only markers before this time are shown. A replay sets it. */
  until: Time;
  set(list: BarMarker[]): void;
  add(item: BarMarker): void;
  remove(target: BarMarker | string | number): void;
  clear(): void;
}

/* ───────────── Order flow ───────────── */

/** A trade's side: the buyer took the ask (+1) or the seller hit the bid (−1). */
export type AggressorSide = 1 | -1 | 'buy' | 'sell' | 'ask' | 'bid';

export interface TradeInputRow {
  time: Time;
  price: number;
  size?: number;
  qty?: number;
  volume?: number;
  /** Without one, the tick rule decides (up = buy, down = sell, unchanged = as before). */
  side?: AggressorSide;
}

/** The trades in time order, columnar. `side` is +1 for a buy and −1 for a sell. */
export class TradeTape {
  constructor(capacity?: number);
  static from(rows: TradeInputRow[]): TradeTape;
  /** From ticks (or any bars: the close is the price), with their sides or by the tick rule. */
  static fromTicks(ticks: BarData, from?: number, to?: number, sides?: ArrayLike<number> | null): TradeTape;
  length: number;
  capacity: number;
  time: Float64Array;
  price: Float64Array;
  size: Float64Array;
  side: Int8Array;
  readonly lastTime: Time;
  push(time: Time, price: number, size: number, side?: AggressorSide | 0): void;
  /** Index of the first trade at or after `t`. */
  lowerBound(t: Time): number;
  trade(i: number): { time: Time; price: number; size: number; side: 'buy' | 'sell' };
  slice(from?: number, to?: number): TradeTape;
}
/** 1 for a buy, −1 for a sell, 0 when unknown. */
export function sideOf(side: unknown): 1 | -1 | 0;

/** A price level: `[price, size]` or `{ price, size }`. */
export type BookLevel = [number, number] | { price: number; size: number };

export interface BookSnapshotInput {
  time: Time;
  bids: BookLevel[];
  asks: BookLevel[];
}

/** The order book over time: depth snapshots, each standing until the next. */
export class OrderBook {
  constructor(capacity?: number);
  static from(snapshots: BookSnapshotInput[]): OrderBook;
  length: number;
  levels: number;
  time: Float64Array;
  bestBid: Float64Array;
  bestAsk: Float64Array;
  start: Uint32Array;
  bidCount: Uint32Array;
  askCount: Uint32Array;
  price: Float64Array;
  size: Float32Array;
  readonly lastTime: Time;
  /** Typical spacing between neighbouring levels. */
  readonly levelStep: number;
  /** Adds a snapshot (one at the same time replaces the last); returns its index, or −1 when it is older. */
  push(time: Time, bids: BookLevel[], asks: BookLevel[]): number;
  lowerBound(t: Time): number;
  /** The snapshot in effect at a time (−1 before the first). */
  at(t: Time): number;
  /** Snapshot k: bids from the best down, asks from the best up. */
  snapshot(k: number): { time: Time; bids: [number, number][]; asks: [number, number][] } | null;
}

export interface OrderFlowInput {
  trades?: TradeTape | TradeInputRow[] | null;
  book?: OrderBook | BookSnapshotInput[] | null;
  tickSize?: number | null;
}

export interface Footprint {
  k: number;
  tickSize: number;
  /** Index of the lowest row (row r is centred on r·k ticks). */
  row0: number;
  rows: number;
  /** Sell volume per row (they hit the bid), lowest row first. */
  bid: Float64Array;
  /** Buy volume per row (they took the ask). */
  ask: Float64Array;
  buy: number;
  sell: number;
  volume: number;
  delta: number;
  trades: number;
  vwap: number;
  /** The row with the most volume, as an offset from row0. */
  poc: number;
  unfinishedHigh: boolean;
  unfinishedLow: boolean;
}

export interface FlowSummary {
  buy: number;
  sell: number;
  volume: number;
  delta: number;
  vwap: number;
  trades: number;
}

/** `chart.orderflow`: the trades and book behind the bars, for the footprint and liquidity heatmap. */
export class OrderFlow {
  constructor(chart?: Chart | null);
  trades: TradeTape | null;
  book: OrderBook | null;
  /** Price increment the footprint counts in (default: one unit of the symbol's last decimal). */
  tickSize: number;
  /** Only trades and snapshots before this time count. A replay sets it. */
  until: Time;
  readonly hasTrades: boolean;
  readonly hasBook: boolean;
  /** Replace the order flow; omitted parts are cleared. */
  set(flow?: OrderFlowInput): void;
  clear(): void;
  addTrade(trade: TradeInputRow): void;
  addSnapshot(snapshot: BookSnapshotInput): void;
  /** The trades of bar i: [from, to) in the tape. */
  barTrades(i: number): [number, number];
  /** Footprint of bar i with rows of k ticks (null when it has no trades). */
  footprint(i: number, k?: number): Footprint | null;
  /** Buy, sell, delta and VWAP of bar i (null when it has no trades). */
  summary(i: number): FlowSummary | null;
  /** The same for the bars [i0, i1] together. */
  summaryOf(i0: number, i1: number): FlowSummary | null;
  /** Index of the book snapshot in effect at a time (−1 when there is none). */
  bookAt(time: Time): number;
  /** The book at the end of bar i. */
  bookOf(i: number): { time: Time; bids: [number, number][]; asks: [number, number][] } | null;
}

export function computeFootprint(tape: TradeTape, from: number, to: number, tickSize: number, k?: number, options?: { maxRows?: number }): Footprint | null;
/** The price range a row covers, edge to edge. */
export function rowSpan(row: number, k: number, tickSize: number): [number, number];
export function rowPrice(row: number, k: number, tickSize: number): number;
export const BUY_IMBALANCE: 1;
export const SELL_IMBALANCE: 2;
/** Diagonal imbalances per row: ask[r] ≥ ratio × bid[r − 1] (buy), bid[r] ≥ ratio × ask[r + 1] (sell). */
export function findImbalances(bid: ArrayLike<number>, ask: ArrayLike<number>, options?: { ratio?: number; min?: number }): Uint8Array;
/** Runs of at least `count` rows with an imbalance on the same side. */
export function stackedImbalances(flags: Uint8Array, count?: number): { side: 'buy' | 'sell'; from: number; to: number }[];

export interface DepthGrid {
  /** Resting size per cell, column after column (cols × rows). */
  cells: Float32Array;
  cols: number;
  rows: number;
  col0: number;
  row0: number;
  group: number;
  step: number;
  bid: Float64Array;
  ask: Float64Array;
  last: Int32Array;
  max: number;
}

export function computeDepthGrid(
  book: OrderBook,
  data: { time: ArrayLike<number>; length: number },
  a: number,
  b: number,
  group: number,
  step: number,
  options?: { lo?: number; hi?: number; until?: Time; stale?: number; samples?: number; maxRows?: number },
): DepthGrid | null;
/** The colors of a heatmap from the least to the most: 'thermal' (dark blue to pale gold) or 'ink' (one hue). */
export function heatColors(theme: Theme, palette?: 'thermal' | 'ink', count?: number): string[];

/* ───────────── Chart ───────────── */

export interface ChartOptions {
  /** Main series type (an id in seriesTypes). */
  type?: string;
  theme?: string | Partial<Theme>;
  /** Candle colors: 'wa' | 'intl' | 'sumi', or your own pair. */
  scheme?: string | { up: string; down: string };
  /** An IANA name ('America/New_York'), a fixed offset from UTC in ms, or a TimeZone. Defaults to the device's zone. */
  timeZone?: string | Zone;
  /** A fixed offset in ms: the older spelling of `timeZone`. */
  utcOffset?: number;
  overlayLabels?: boolean;
  formatPrice?(value: number): string;
  formatTicks?(values: number[]): string[] | null | undefined;
  formatTime?(time: Time, info: { kind: 'mark'; level: number } | { kind: 'crosshair'; interval: number }): string | null | undefined;
  legend?: boolean;
  priceAxis?: boolean;
  timeAxis?: boolean;
  grid?: boolean | 'horizontal';
  interactive?: boolean;
  crosshair?: boolean | 'vertical';
  priceLine?: boolean | 'label';
  rightOffset?: number;
  series?: Record<string, any>;
}

export interface PriceLineOptions {
  price: number;
  title?: string;
  color?: ColorLike | null;
  dash?: number[] | null;
  width?: number;
  axisLabel?: boolean;
  autoscale?: boolean | 'near';
  box?: boolean;
  /** Let the user drag the line up and down. The price snaps to the tick size and stays inside min / max. */
  draggable?: boolean;
  min?: number;
  max?: number;
}

export interface PriceLine extends PriceLineOptions {
  readonly id: string;
}

/** `items` are the objects the host passed in; x and y are CSS px relative to the chart. */
export interface TradeHit {
  items: TradeInput[];
  side: 'buy' | 'sell';
  x: number;
  y: number;
}

export interface PriceLineEvent {
  line: PriceLine;
  price: number;
  /** The price the drag began at. */
  from: number;
}

/**
 * Asked for older bars when the view nears the first one. Return bars that end before `before` (about `count` of
 * them); an empty result means there is no more history.
 */
export type HistoryLoader = (request: { before: Time; count: number }) => BarData | Bar[] | null | undefined | Promise<BarData | Bar[] | null | undefined>;

export interface ChartState {
  type: string;
  scaleMode: ScaleMode;
  indicators: IndicatorState[];
  drawings: Drawing[];
  [key: string]: any;
}

export interface IndicatorState {
  id: string;
  inputs: Record<string, any>;
  styles?: Record<string, PlotStyle>;
  visible?: boolean;
  /** Only with a pane of its own: the pane's height as a share of the main pane's. */
  height?: number;
}

export interface ChartEvents {
  crosshair: any;
  range: any;
  data: any;
  history: { added: number; done: boolean; error: unknown };
  indicators: any;
  type: any;
  tool: any;
  drawings: any;
  'drawing:select': any;
  'indicator:settings': Indicator;
  /** The heights of the panes changed (dragged, or reset). */
  panes: any;
  /** Options of the series changed by dragging on the chart (the liquidity heatmap's `profileWidth`). */
  'series:options': Record<string, any>;
  theme: any;
  frame: any;
  trades: any;
  'trade:hover': TradeHit | null;
  'trade:click': TradeHit;
  markers: any;
  orderflow: OrderFlow;
  'marker:hover': { items: BarMarker[]; [key: string]: any } | null;
  'marker:click': { items: BarMarker[]; [key: string]: any };
  'priceline:drag': PriceLineEvent;
  'priceline:change': PriceLineEvent;
  timezone: Zone;
}

export class Chart extends EventEmitter {
  constructor(container: HTMLElement, options?: ChartOptions);
  on<K extends keyof ChartEvents>(type: K, fn: (payload: ChartEvents[K]) => void): () => void;
  on(type: string, fn: (payload: any) => void): () => void;

  readonly options: ChartOptions;
  /** The time zone times are shown in. */
  readonly zone: Zone;
  /** The zone's offset from UTC at the latest bar, in ms. */
  readonly utcOffset: number;
  readonly theme: Theme;
  readonly symbol: { name: string; description: string; precision: number; [key: string]: any };
  readonly data: BarData;
  readonly timeScale: TimeScale;
  readonly main: Series;
  readonly indicators: Indicator[];
  readonly drawings: DrawingManager;
  readonly trades: TradeMarkers;
  readonly markers: BarMarkers;
  /** Trades with their side and the order book, for the footprint and liquidity heatmap. */
  readonly orderflow: OrderFlow;
  readonly priceLines: PriceLine[];
  readonly root: HTMLElement;
  readonly width: number;
  readonly height: number;
  readonly stats: { frameMs: number; drawMs: number };

  setSymbol(info: { name?: string; description?: string; precision?: number; [key: string]: any }, timeframeLabel?: string): void;
  /**
   * Show these bars. `keepView` keeps the visible range as it is; `keepZoom` keeps the bar spacing and shows the
   * latest bars.
   */
  setData(data: BarData, options?: { keepView?: boolean; keepZoom?: boolean }): void;
  /** Put older bars in front of the data; the view stays on the bars it showed. Returns how many were added. */
  prepend(older: BarData | Bar[]): number;
  /** Load older history on demand, when the view nears the first bar. Pass null to stop. */
  setHistoryLoader(loader: HistoryLoader | null): void;
  /** Overwrites the latest bar when `time` matches, appends when it is newer. */
  update(bar: Bar): void;
  append(bar: Bar): void;
  setTimeZone(zone: string | Zone): void;

  readonly type: string;
  setType(type: string): void;
  setSeriesOptions(options: Record<string, any>): void;
  /** Every pane back to its default height. A double click on a pane border does the same. */
  resetPanes(): void;
  /** What can be dragged at a point of a pane besides the chart (see `DragHandle`); coordinates are the pane's. */
  handleAt(pane: any, x: number, y: number): DragHandle | null;

  addIndicator(id: string, inputs?: Record<string, any>, styles?: Record<string, PlotStyle> | null): Indicator;
  removeIndicator(indicator: Indicator): void;
  setIndicatorVisible(indicator: Indicator, visible: boolean): void;
  updateIndicator(indicator: Indicator, inputs?: Record<string, any> | null, styles?: Record<string, PlotStyle> | null): void;
  refreshIndicator(indicator: Indicator, from?: number): void;
  /**
   * Overlay another symbol's closes, rebased to the main series at the first visible bar (so both start from the
   * same point whatever their prices). Read it best on the percent scale.
   */
  addComparison(data: BarData, options?: { name?: string; color?: ColorLike; precision?: number }): Indicator;
  updateComparison(comparison: Indicator, data: BarData): void;

  setTheme(theme: string | Partial<Theme>, scheme?: string | { up: string; down: string }): void;
  refreshLocale(): void;
  setScaleMode(mode: ScaleMode): void;
  readonly scaleMode: ScaleMode;

  /** Visible bars [first, last], clamped to the data. */
  visibleBars(): [number, number];
  visibleTimeRange(): { from: Time; to: Time };
  setVisibleTimeRange(from: Time, to: Time, animate?: boolean): void;
  fitTimeRange(from: Time, to?: Time | null): void;
  releaseFit(): void;
  showLastBars(count: number, animate?: boolean): void;
  fitContent(): void;
  scrollToRealtime(): void;
  scrollToTime(time: Time, animate?: boolean): void;

  addPriceLine(options: PriceLineOptions): PriceLine;
  updatePriceLine(line: PriceLine | string, options: Partial<PriceLineOptions>): void;
  /** Without an argument, removes every line. */
  removePriceLine(line?: PriceLine | string | null): void;

  invalidate(what?: string): void;
  renderNow(): void;
  toCanvas(): HTMLCanvasElement;
  serialize(): ChartState;
  restore(state: Partial<ChartState>): void;
  destroy(): void;
}

/* ───────────── Replay ───────────── */

/** Something that takes bars the way a live chart does. A Chart is one. */
export interface BarSink {
  append(bar: Bar): void;
  update(bar: Bar): void;
}

export interface ReplayOptions {
  /** The finest data there is, in time order and not overlapping (coarse old data first, fine recent data last). */
  sources: BarData[] | BarData;
  /** Bars to build: an entry of TIMEFRAMES or its id. null shows every source row as a bar. */
  timeframe?: Timeframe | string | null;
  /** The zone daily and longer bars are cut by. */
  utcOffset?: Zone;
}

/**
 * The bars of a timeframe as they were at any moment of the past, built from finer data. No look-ahead: `data`
 * depends only on the rows before the cursor, and seeking gives the same bars as stepping there.
 */
export class Replay {
  constructor(options: ReplayOptions);
  readonly sources: BarData[];
  readonly tf: Timeframe | null;
  /** Number of source rows. */
  readonly length: number;
  /** The bars as they stood at the cursor. One object for the life of the replay. */
  readonly data: BarData;
  /** Nominal length of one bar in ms. */
  readonly barMs: number;
  /** Source rows that have happened. */
  readonly position: number;
  readonly done: boolean;
  /** Time of the last row that happened (NaN before the first). */
  readonly time: Time;
  /** Time of the next row (Infinity at the end): everything before it is known, nothing from it on. */
  readonly horizon: Time;
  readonly startTime: Time;
  readonly endTime: Time;
  timeAt(row: number): Time;
  lowerBound(time: Time): number;
  positionAt(time: Time): number;
  seek(time: Time): this;
  seekTo(position: number): this;
  /** Forward only. Each bar that changed is reported once. Returns the rows applied. */
  advanceTo(time: Time, sink?: BarSink): number;
  step(rows?: number, sink?: BarSink): number;
  stepBar(sink?: BarSink): number;
  stepBarBack(): this;
  barEnd(): number;
  barStart(): number;
}

export interface ReplayPlayerOptions extends ReplayOptions {
  /** Bars per second while playing. */
  speed?: number;
  /** Cut chart.trades, chart.markers and chart.orderflow at the horizon (default true). */
  markers?: boolean;
}

export interface ReplayPlayerEvents {
  time: { time: Time; position: number; length: number };
  state: boolean;
  end: undefined;
  stop: undefined;
}

/** Plays a Replay on a Chart, feeding it the way a live feed does. */
export class ReplayPlayer extends EventEmitter {
  constructor(chart: Chart, options: ReplayPlayerOptions);
  on<K extends keyof ReplayPlayerEvents>(type: K, fn: (payload: ReplayPlayerEvents[K]) => void): () => void;
  on(type: string, fn: (payload: any) => void): () => void;
  readonly chart: Chart;
  readonly replay: Replay;
  speed: number;
  readonly playing: boolean;
  readonly time: Time;
  readonly horizon: Time;
  readonly position: number;
  readonly length: number;
  readonly done: boolean;
  /** Whether the chart is showing the replay. */
  readonly active: boolean;
  seek(time: Time): this;
  seekTo(position: number): this;
  step(rows?: number): this;
  stepBar(): this;
  stepBarBack(): this;
  play(): this;
  pause(): this;
  toggle(): this;
  /** Advance by `dt` ms of real time. Called from the animation frame while playing. Returns the rows applied. */
  tick(dt: number): number;
  /** Leave the replay; the chart gets back the data it showed before unless `restore` is false. */
  stop(options?: { restore?: boolean }): void;
}

/* ───────────── Formulas ───────────── */

export interface FormulaOutput {
  /** The key of the output's array in `run.out`. */
  key: string;
  /** Its name: the variable it was assigned to, or its own text. */
  name: string;
  /** A condition is stored as 1 (true), 0 (false) or NaN (unknown). */
  type: 'number' | 'bool';
  /** Whether the values are prices (they belong on the price scale) or something else (a pane of their own). */
  scale: 'price' | 'other';
}

/** A formula bound to buffers: update it as the data grows. */
export interface FormulaRun {
  readonly outputs: FormulaOutput[];
  readonly out: Record<string, Float64Array>;
  /**
   * Work out rows [from, n). Rows before `from` are trusted as earlier results, so pass 0 after the data was
   * replaced, prepended to, or the zone changed.
   */
  update(data: BarData, from?: number, n?: number, env?: { zone?: Zone }): void;
}

export interface Formula {
  readonly source: string;
  readonly outputs: FormulaOutput[];
  /** The built-in series the formula reads. */
  readonly uses: string[];
  /** How many earlier bars a value can depend on (Infinity for running calculations such as ema). */
  readonly lookback: number;
  readonly nodeCount: number;
  bind(): FormulaRun;
}

/**
 * Compile a formula: an expression over the bars such as `crossover(close, highest(high, 20)[1])`. The text is
 * parsed by hand and never run as code, its size is limited, and it cannot reach a later bar.
 */
export function compileFormula(source: string, limits?: { maxLength?: number; maxNodes?: number; maxOutputs?: number; maxArrays?: number; maxWork?: number }): Formula;

export class FormulaError extends Error {
  /** The message with `{name}` placeholders, for translation, and what goes in them. */
  template: string;
  params: Record<string, any>;
  /** Where in the text: offsets, and the line and column (from 1). */
  pos: number;
  end: number;
  line: number;
  col: number;
}

export const FORMULA_FUNCTIONS: readonly { name: string; signature: string; description: string; category: string }[];
export const FORMULA_SERIES: readonly { name: string; description: string }[];
/** The indicator definition for a formula: `{ expr, pane?: 'auto' | 'price' | 'own' }`. Throws a FormulaError. */
export function formulaDefinition(inputs: { expr: string; pane?: 'auto' | 'price' | 'own' }): IndicatorDefinition;

/* ───────────── Backtesting ───────────── */

export interface BrokerOptions {
  /** Starting cash (default 10000). */
  capital?: number;
  /** Fraction of each fill's notional (0.001 = 0.1 %). */
  commission?: number;
  /** Fixed cost per fill. */
  fee?: number;
  /** Price units against you on market and stop fills. */
  slippage?: number;
  /** Fill prices are rounded to this. */
  tickSize?: number;
  /** false: a sell never takes the position below zero. */
  allowShort?: boolean;
}

/** A distance from the entry's fill price (in price units, or in percent of that price), or a price itself. */
export type AttachedLevel = { distance: number } | { percent: number } | { price: number };

export interface OrderInput {
  side: 'buy' | 'sell';
  qty: number;
  type?: 'market' | 'limit' | 'stop';
  /** The limit or the stop price. */
  price?: number;
  tag?: string | null;
  /** Never increase or reverse the position. */
  reduceOnly?: boolean;
  /** A protective stop and target set the moment this order opens (or reverses) a position, from its fill price. */
  attach?: { stop?: AttachedLevel | null; target?: AttachedLevel | null } | null;
}

export interface Order extends OrderInput {
  id: number;
  status: 'working' | 'filled' | 'cancelled' | 'rejected';
  submitted: Time;
  filled?: { time: Time; price: number; qty: number };
  /** Why it was rejected or cancelled (English; see ORDER_REASONS). */
  reason?: string;
}

export interface Fill {
  time: Time;
  price: number;
  side: 'buy' | 'sell';
  qty: number;
  tag: string | null;
  orderId: number | null;
  cost: number;
  /** 'market' | 'limit' | 'stop' | 'protective stop' | 'target' */
  reason: string;
}

/** A round trip, in the shape chart.trades.set() takes. An open one has no exit and is valued at the last price. */
export interface BrokerTrade {
  side: 'long' | 'short';
  qty: number;
  entry: { time: Time; price: number };
  exit?: { time: Time; price: number };
  /** Net of the costs of both legs. */
  pnl: number;
  pnlPct: number;
  cost: number;
  /** The worst and the best move while it was open, per unit, as non-negative prices. */
  mae: number;
  mfe: number;
  /** The tag of the order that opened it, and of the one that closed it (null for the stop and the target). */
  tag: string | null;
  /** How the closing fill came about: 'market' | 'limit' | 'stop' | 'protective stop' | 'target'. */
  exitReason: string | null;
  exitTag: string | null;
}

export interface BrokerPosition {
  /** Signed: + long, − short. */
  qty: number;
  avgPrice: number;
  side: 'long' | 'short' | 'flat';
}

export const ORDER_REASONS: Readonly<Record<string, string>>;

/**
 * A simulated account. It fills orders on prices that really traded, and never on one it saw before the order
 * existed. Feed it the finest data there is: ticks with onPrice, bars with onBar.
 */
export class Broker extends EventEmitter {
  constructor(options?: BrokerOptions);
  on(type: 'order', fn: (order: Order) => void): () => void;
  on(type: 'fill', fn: (fill: Fill) => void): () => void;
  on(type: 'trade', fn: (trade: BrokerTrade) => void): () => void;
  on(type: string, fn: (payload: any) => void): () => void;
  readonly options: Readonly<Required<BrokerOptions>>;
  readonly capital: number;
  readonly time: Time;
  readonly last: number;
  readonly position: BrokerPosition;
  readonly cash: number;
  readonly realized: number;
  readonly unrealized: number;
  readonly costs: number;
  readonly equity: number;
  readonly fills: Fill[];
  /** Working orders, oldest first. */
  readonly orders: Order[];
  readonly orderCount: number;
  readonly stop: number | null;
  readonly target: number | null;
  /** Closed round trips in the order they closed, then the open lots. */
  readonly trades: BrokerTrade[];
  /** Never throws: an order that cannot be accepted comes back 'rejected' with a reason. */
  submit(order: OrderInput): Order;
  cancel(order: Order | number): boolean;
  cancelAll(): void;
  /** Protective stop for the whole position (null removes it). Takes part from the next price on. */
  setStop(price: number | null): void;
  setTarget(price: number | null): void;
  onPrice(time: Time, price: number, size?: number): void;
  onBar(time: Time, open: number, high: number, low: number, close: number): void;
  snapshot(): object;
  restore(snapshot: object): void;
  reset(): void;
}

export interface EquityCurve {
  time: Float64Array;
  value: Float64Array;
  length: number;
}

/** What the trades and the equity curve add up to. NaN where a number is not defined. */
export interface BacktestStats {
  /** Closed trades only; openPnl is what the open ones stand at. */
  netProfit: number;
  netProfitPct: number;
  grossProfit: number;
  grossLoss: number;
  profitFactor: number;
  trades: number;
  wins: number;
  losses: number;
  /** 0 to 1. */
  winRate: number;
  avgTrade: number;
  avgTradePct: number;
  avgWin: number;
  avgLoss: number;
  payoff: number;
  expectancy: number;
  largestWin: number;
  largestLoss: number;
  maxWinStreak: number;
  maxLossStreak: number;
  avgHoldMs: number;
  /** Positive magnitudes. */
  maxDrawdown: number;
  maxDrawdownPct: number;
  maxDrawdownFrom: Time;
  maxDrawdownTo: Time;
  sharpe: number;
  sortino: number;
  cagr: number;
  /** Share of the traded bars with a position, 0 to 1. */
  exposure: number;
  buyHoldPct: number;
  costs: number;
  open: number;
  openPnl: number;
}

export function summarize(o: { trades?: BrokerTrade[]; equity?: { time?: ArrayLike<number>; value: ArrayLike<number>; length?: number } | null; capital?: number; data?: BarData | null; exposureBars?: number }): BacktestStats;
/** Drawdown of every point of an equity curve, in percent of the highest equity before it (≤ 0). */
export function drawdownSeries(equity: { value: ArrayLike<number>; length?: number }): Float64Array;

export interface StrategyOrder {
  /** Exactly this quantity. Without one: `cash`, `percent` of equity, or the run's size; an order against the position reverses it. */
  qty?: number;
  cash?: number;
  percent?: number;
  /** A limit or a stop order at this price, instead of a market order. */
  limit?: number;
  stop?: number;
  tag?: string;
  reduceOnly?: boolean;
  attach?: OrderInput['attach'];
}

/** What a strategy sees and does. One object for the whole run. */
export interface StrategyContext {
  /** The completed bars. Bar `i` has just closed, and nothing after it exists. */
  readonly data: BarData;
  readonly i: number;
  readonly time: Time;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly inputs: Record<string, any>;
  /** For the strategy's own use. */
  readonly state: Record<string, any>;
  readonly zone: Zone;
  readonly broker: Broker;
  readonly position: BrokerPosition;
  readonly equity: number;
  readonly cash: number;
  /** A registered indicator over the bars, kept up to date: one property per array (`value`, `upper`, …). */
  indicator(id: string, inputs?: Record<string, any>): Record<string, Float64Array> & { readonly indicator: Indicator };
  buy(order?: StrategyOrder): Order;
  sell(order?: StrategyOrder): Order;
  /** Close the whole position at the next price (null when flat). */
  exit(order?: { tag?: string }): Order | null;
  cancelAll(): void;
  setStop(price: number | null): void;
  setTarget(price: number | null): void;
}

export interface StrategyInput {
  type: 'int' | 'float' | 'bool' | 'select';
  label?: string;
  default?: any;
  min?: number;
  max?: number;
  step?: number;
  /** For 'select': [value, label] pairs. */
  options?: [string, string][];
}

export interface StrategyDefinition {
  id?: string;
  name?: string;
  title?: string;
  description?: string;
  inputs?: Record<string, StrategyInput>;
  /** Once, before the first traded bar (the bars that warm up are already in ctx.data). */
  init?(ctx: StrategyContext): void;
  /** After every bar that closes in the tested span. Orders given here fill on the prices after that bar. */
  onBar(ctx: StrategyContext): void;
  [key: string]: any;
}

export interface BacktestOptions extends BrokerOptions {
  /** The finest data there is, oldest first, not overlapping (as Replay takes). */
  sources: BarData[] | BarData;
  /** The bars the strategy sees: an entry of TIMEFRAMES or its id. null: every source row is a bar. */
  timeframe?: Timeframe | string | null;
  utcOffset?: Zone;
  /** An id in `strategies`, or a definition. */
  strategy: string | StrategyDefinition;
  inputs?: Record<string, any>;
  /** Trade only the bars that close in [from, to]; earlier bars warm the indicators up. */
  from?: Time;
  to?: Time;
  /** What buy() and sell() trade without a quantity (default 100 % of equity). */
  size?: { type: 'percent' | 'cash' | 'units'; value: number };
  /** Sized quantities are rounded down to a multiple of this (0: fractional). */
  lot?: number;
  zone?: Zone;
}

export interface BacktestResult {
  strategy: { id: string | null; name: string; inputs: Record<string, any> };
  timeframe: string | null;
  from: Time;
  to: Time;
  bars: number;
  trades: BrokerTrade[];
  fills: Fill[];
  /** Number of orders submitted. */
  orders: number;
  /** The starting point, then one point per traded bar, at the time of its last row. */
  equity: EquityCurve;
  stats: BacktestStats;
  final: { equity: number; cash: number; position: BrokerPosition };
  options: Record<string, any>;
}

/** The engine, for stepping it yourself: `while (bt.step()) { … }`, then `bt.result()`. */
export class Backtest {
  constructor(options: BacktestOptions);
  readonly replay: Replay;
  readonly broker: Broker;
  readonly ctx: StrategyContext;
  readonly done: boolean;
  /** Bars traded so far. */
  readonly bars: number;
  step(): boolean;
  run(): this;
  result(): BacktestResult;
}

/**
 * Run a strategy over the past. It sees each bar only once it is complete, and its orders fill on the rows after
 * that bar, on the finest data given: it cannot look ahead.
 */
export function runBacktest(options: BacktestOptions): BacktestResult;
/** Feed the source rows [p0, p1) of a replay to a broker (ticks as prices, bars as bars). */
export function feedRows(replay: Replay, broker: Broker, p0: number, p1: number): void;

export type RuleDistance = string | number | { percent: number } | { atr: number; length?: number } | { formula: string } | null;

export interface Rules {
  /** Conditions written as formulas: when to go long, leave the long, go short, leave the short. */
  long?: string;
  exit?: string;
  short?: string;
  cover?: string;
  /** Protective stop and target, as a distance from the entry's fill price. */
  stop?: RuleDistance;
  target?: RuleDistance;
  name?: string;
}

export const RULE_SIDES: readonly ['long', 'exit', 'short', 'cover'];
/** A strategy from rules written as formulas. Throws a RuleError. */
export function ruleStrategy(rules: Rules): StrategyDefinition;
export function normalizeDistance(value: RuleDistance | undefined): { percent: number } | { formula: string } | null;

export class RuleError extends Error {
  /** Which rule: 'long', 'exit', 'short', 'cover', 'stop' or 'target'. */
  rule: string;
  template: string;
  params: Record<string, any>;
  pos?: number;
  end?: number;
  line?: number;
  col?: number;
}

/**
 * Trading by hand on a replay: a Broker that sees exactly the rows the replay has let happen. Orders fill on
 * the first row after they were given, and stepping the replay back takes back what was done after that moment.
 */
export class Practice {
  constructor(replay: Replay, options?: BrokerOptions);
  readonly broker: Broker;
  readonly replay: Replay;
  readonly actions: { time: Time; pos: number; kind: 'order' | 'stop' | 'target' | 'cancel'; value: any }[];
  /** Call after every move of the replay. Returns whether the account was rebuilt (the replay moved back). */
  sync(): boolean;
  /** Carry on with another replay of the same market (the timeframe changed). */
  attach(replay: Replay): void;
  submit(order: OrderInput): void;
  /** `attach`: a stop and a target set from the fill price when the order opens a position. */
  buy(qty: number, attach?: OrderInput['attach']): void;
  sell(qty: number, attach?: OrderInput['attach']): void;
  close(): boolean;
  setStop(price: number | null): void;
  setTarget(price: number | null): void;
  cancelAll(): void;
  report(): { trades: BrokerTrade[]; equity: EquityCurve; stats: BacktestStats };
}

/* ───────────── Figures ───────────── */

export interface Mark {
  id: string | number;
  kind: 'rect' | 'text' | 'circle' | 'path' | 'arc' | (string & {});
  x: number;
  y: number;
  w: number;
  h: number;
  datum?: any;
  [key: string]: any;
}

export interface FigureOptions {
  theme?: string | Partial<Theme>;
  scheme?: string | { up: string; down: string };
  width?: number;
  height?: number;
  hitSlop?: number;
  cursor?: string;
  emphasis?: { active?: Record<string, any>; selected?: Record<string, any> };
  [key: string]: any;
}

export interface FigureEvents {
  layout: Mark[];
  hover: { mark: Mark | null; x: number; y: number };
  click: { mark: Mark | null; x: number; y: number };
}

export class Figure extends EventEmitter {
  static id: string;
  static label: string;
  constructor(container: HTMLElement, options?: FigureOptions);
  on<K extends keyof FigureEvents>(type: K, fn: (payload: FigureEvents[K]) => void): () => void;
  on(type: string, fn: (payload: any) => void): () => void;
  options: FigureOptions;
  theme: Theme;
  marks: Mark[];
  readonly active: string | number | null;
  readonly selected: string | number | null;
  setData(data: any): void;
  setOptions(patch: FigureOptions): void;
  setTheme(theme: string | Partial<Theme>, scheme?: string | { up: string; down: string }): void;
  markById(id: string | number): Mark | null;
  markAt(x: number, y: number): Mark | null;
  setActive(id: string | number | null): void;
  setSelected(id: string | number | null): void;
  invalidate(what?: 'layout' | 'paint'): void;
  renderNow(): void;
  toCanvas(): HTMLCanvasElement;
  destroy(): void;
  /** For subclasses: lay out and draw. */
  paint(ctx: CanvasRenderingContext2D): void;
  /** For subclasses: report a mark that can be pointed at. */
  expose(geometry: Mark): void;
  font(size?: number, weight?: number): string;
  color(c: ColorLike): string;
}

export class CartesianFigure extends Figure {}
export class SparklineFigure extends CartesianFigure {
  direction: 'up' | 'down' | 'flat' | null;
}
export class DonutFigure extends Figure {
  ring: { cx: number; cy: number; r0: number; r1: number };
}
export class TreemapFigure extends Figure {}

export function createFigure(container: HTMLElement, type: string, options?: FigureOptions): Figure;

export interface MarkType {
  id: string;
  extent?(spec: any, env: any): any;
  draw(ctx: CanvasRenderingContext2D, spec: any, env: any): void;
  [key: string]: any;
}

export interface Scale {
  type: 'linear' | 'time' | 'band' | (string & {});
  domain: any[];
  range: [number, number];
  /** Width of a band (0 for continuous scales). */
  bandwidth: number;
  /** Value → px. */
  scale(value: any): number;
  pos(value: any): number;
  invert?(px: number): any;
  ticks(count?: number): any[];
  [key: string]: any;
}

export function linearScale(spec: { domain: [number, number]; range: [number, number]; reverse?: boolean; type?: string }): Scale;
export function timeScale(spec: { domain: [Time, Time]; range: [number, number]; reverse?: boolean; utcOffset?: Zone }): Scale;
export function bandScale(spec: { domain: any[]; range: [number, number]; reverse?: boolean; padding?: number }): Scale;
export function makeScale(spec: Record<string, any> | undefined, values: any[], range: [number, number]): Scale;
export function niceDomain(lo: number, hi: number, count?: number): [number, number];
/** Calendar ticks between two times, in the calendar of `zone`. */
export function timeTicks(lo: Time, hi: Time, count: number, zone?: Zone): Time[];

export function spreadLabels(positions: number[], options?: { gap?: number; min?: number; max?: number }): number[];
export function placeTickLabels<T extends object>(ticks: T[], minX: number, maxX: number, gap?: number): (T & { left: number })[];
export function placeBoxes(
  items: any[],
  options?: { maxX?: number; h?: number; gap?: number; minY?: number; maxY?: number },
): Map<string | number, { x: number; y: number; side: 'start' | 'end' }>;
/** For each series and category, where its bar segment runs: { from, to } in value units. */
export function stackValues(series: number[][], mode?: 'stack' | 'percent'): { from: number; to: number }[][];
/** The id of the box to move to with an arrow key, or null. */
export function nextInDirection(
  boxes: { id: string | number; x: number; y: number; w: number; h: number }[],
  fromId: string | number,
  dir: 'left' | 'right' | 'up' | 'down',
): string | number | null;

export const PHI: number;
export function squarify(
  items: { value: number; [key: string]: any }[],
  options: { width: number; height: number; gap?: number; round?: boolean; ratio?: number },
): { index: number; x0: number; y0: number; x1: number; y1: number }[];
export function fitLines(lines: any[], w: number, h: number): number;
export function ellipsize(measure: (text: string) => number, text: string, max: number, ellipsis?: string): string;

export function hitTest(marks: Mark[], x: number, y: number, slop?: number): Mark | null;
export function distanceTo(mark: Mark, x: number, y: number): number;
export function fadeOpacities(count: number, options?: { from?: number; to?: number }): number[];
export function linkPoints(a: { x: number; y: number }, b: { x: number; y: number }, direction?: 'h' | 'v', steps?: number): { x: number; y: number }[];

export function directionOf(delta: number): 'up' | 'down' | 'flat';
export function sparklineMarks(values: number[], options?: Record<string, any>): any;
export function donutSlices(
  items: { id?: string | number; value: number; [key: string]: any }[],
  options?: { startAngle?: number; padAngle?: number },
): any[];
export function sectorOutline(sector: { cx?: number; cy?: number; r0: number; r1: number; a0: number; a1: number; gap?: number; corner?: number }): any;
export function sectorBounds(sector: { cx: number; cy: number; r0: number; r1: number; a0: number; a1: number }): { x: number; y: number; w: number; h: number };
