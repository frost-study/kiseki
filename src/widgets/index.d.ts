/**
 * Types of the widgets (the names exported from `embed.js` and `src/widgets/index.js`).
 * Loading either file also registers the custom elements <kiseki-chart>, <kiseki-summary>, <kiseki-price-card>,
 * <kiseki-ribbon> and <kiseki-heatmap>.
 */
import type { Chart, Feed, ReplayPlayer, TreemapFigure, Zone } from '../index.js';

export type { Feed } from '../index.js';

/** A value as it arrives from an attribute ('false', '0', 'off' and 'no' turn a flag off) or from JavaScript. */
export type Flag = boolean | string;
export type RangeId = '1D' | '1W' | '1M' | '3M' | '1Y' | 'ALL';

export interface CommonOptions {
  theme?: 'light' | 'dark' | 'auto' | (string & {});
  /** Candle colors: 'wa' | 'intl' | 'sumi'. */
  scheme?: string;
  lang?: 'en' | 'ja';
  /** The zone times are shown in: an IANA name, an offset in ms or a TimeZone. The device's by default. */
  timeZone?: string | Zone;
  /** Data feed for this widget (the shared one by default). */
  feed?: Feed;
}

export interface ChartWidgetOptions extends CommonOptions {
  symbol?: string;
  timeframe?: string;
  type?: string;
  /** Ids of the initial indicators ('sma,rsi' or a list; empty for none). */
  indicators?: string | string[];
  live?: Flag;
  /** Live playback speed of the demo feed. */
  speed?: number | string;
  /** Parts to hide: 'mast' (header), 'strip' (controls), 'dock' (drawing tools), 'brand'. */
  hide?: string | string[];
  symbolChange?: Flag;
  /** localStorage key for saving settings (nothing is saved when omitted). */
  persist?: string;
  sampleTrades?: Flag;
  /** false hides the replay button. */
  replay?: Flag;
}

export interface ChartWidget {
  readonly chart: Chart;
  readonly feed: Feed;
  readonly state: Record<string, any>;
  readonly root: HTMLElement;
  setSymbol(id: string): void;
  setTimeframe(id: string): void;
  setType(id: string): void;
  setTheme(theme: string, scheme?: string): void;
  setLanguage(lang: string): void;
  setLive(on: boolean): void;
  setSampleTrades(on: boolean): void;
  /** Show times in another zone; nothing means the device's zone. */
  setTimeZone(zone?: string | Zone): void;
  /** Overlay another symbol, or take it off again, as the Compare menu does. */
  toggleCompare(id: string): void;
  /** The main price scale's mode, or 'auto' to switch autoscaling on or off. */
  setScale(mode: 'linear' | 'log' | 'percent' | 'auto'): void;
  /** Replay speed in bars per second, or 'real' for the market's own pace. */
  setReplaySpeed(speed: number | 'real'): void;
  /** Start a replay that cuts the chart before the bar at `barIndex`. */
  startReplay(barIndex: number): void;
  stopReplay(): void;
  /** The player while a replay is on, otherwise null. */
  replay(): ReplayPlayer | null;
  /** Apply changed options without recreating the widget. */
  update(next: Partial<ChartWidgetOptions>): void;
  pauseSaving(on?: boolean): void;
  destroy(): void;
}

export interface SummaryWidgetOptions extends CommonOptions {
  symbols?: string | string[];
  symbol?: string;
  range?: RangeId | (string & {});
  type?: 'area' | 'candlestick' | (string & {});
  live?: Flag;
}

export interface SummaryWidget {
  readonly chart: Chart;
  select(symbol: string): void;
  setRange(id: RangeId | (string & {})): void;
  setType(id: string): void;
  destroy(): void;
}

export interface PriceCardWidgetOptions extends CommonOptions {
  symbol?: string;
  range?: RangeId | (string & {});
  live?: Flag;
}

export interface PriceCardWidget {
  readonly chart: Chart;
  destroy(): void;
}

export interface RibbonWidgetOptions extends CommonOptions {
  symbols?: string | string[];
  speed?: number | string;
  /** 'static' does not scroll. */
  mode?: 'scroll' | 'static' | (string & {});
  /** CSS selector of elements whose `symbol` attribute is set when a symbol is chosen. */
  target?: string;
}

export interface RibbonWidget {
  setPaused(on: boolean): void;
  destroy(): void;
}

export interface HeatmapWidgetOptions extends CommonOptions {
  /** Symbols to show (all when omitted). */
  symbols?: string | string[];
  /** Tile size: 'turnover' (price × volume of the last complete day) or 'equal'. */
  size?: 'turnover' | 'equal';
  /** The daily change, in percent, at which the shade is deepest (default 3). */
  scale?: number | string;
  target?: string;
}

export interface HeatmapWidget {
  readonly figure: TreemapFigure;
  destroy(): void;
}

export function createChartWidget(container: HTMLElement, options?: ChartWidgetOptions): ChartWidget;
export function createSummaryWidget(container: HTMLElement, options?: SummaryWidgetOptions): SummaryWidget;
export function createPriceCardWidget(container: HTMLElement, options?: PriceCardWidgetOptions): PriceCardWidget;
export function createRibbonWidget(container: HTMLElement, options?: RibbonWidgetOptions): RibbonWidget;
export function createHeatmapWidget(container: HTMLElement, options?: HeatmapWidgetOptions): HeatmapWidget;

export interface WidgetInfo {
  id: string;
  /** Name of the custom element. */
  tag: string;
  create(container: HTMLElement, options?: Record<string, any>): { destroy(): void };
  attributes: string[];
}

export const WIDGETS: WidgetInfo[];

/** The data feed shared by the widgets on a page. Synthetic data unless one is set. */
export function getFeed(): Feed;
/** Replace the shared data feed. Call before placing widgets. */
export function setFeed(feed: Feed): void;
/** Switch the UI language of every widget on the page. Returns the language now in use. */
export function setWidgetLocale(lang: string): string;
/** Returns a function that removes the listener. */
export function onLocaleChange(fn: (lang: string) => void): () => void;

export const RANGES: { id: RangeId; label: { ja: string; en: string }; span: number; tf: string }[];

export interface Quote {
  symbol: string;
  last: number;
  prev: number;
  change: number;
  pct: number;
  time: number;
  turnover: number;
  [key: string]: any;
}

/** The one quotes service of a feed: however many watchers a symbol has, it is fetched and subscribed to once. */
export function quotesFor(feed: Feed): {
  watch(symbol: string, fn: (quote: Quote) => void): () => void;
};

declare global {
  interface HTMLElementTagNameMap {
    'kiseki-chart': HTMLElement;
    'kiseki-summary': HTMLElement;
    'kiseki-price-card': HTMLElement;
    'kiseki-ribbon': HTMLElement;
    'kiseki-heatmap': HTMLElement;
  }
  interface GlobalEventHandlersEventMap {
    /** Dispatched (bubbling) when a symbol is chosen in a ribbon or a heatmap. */
    'kiseki:symbol': CustomEvent<{ symbol: string }>;
  }
}
