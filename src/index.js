/**
 * Kiseki Chart — a dependency-free charting engine.
 *
 * There are six registries for extension (the last two are for figures):
 *   seriesTypes.register(SeriesClass)   main series types
 *   indicators.register(def)            indicators
 *   drawingTools.register(def)          drawing tools
 *   strategies.register(def)            trading strategies for the backtester
 *   figureTypes.register(FigureClass)   figures (charts that are not bar-indexed time series: sparkline, …)
 *   markTypes.register(def)             marks of the cartesian figure
 * Built-ins are registered through the same API (the imports below).
 *
 * Host data that is not a series goes through the chart itself: chart.trades (entries and exits at their
 * exact time and price), chart.addPriceLine() (levels such as an average cost) and chart.orderflow (the trades
 * with their aggressor side and the order book over time, for the footprint and liquidity heatmap chart types).
 *
 * Three things work on the bars without a chart: formulas (compileFormula: indicators and conditions typed as
 * text, never run as code), the backtester (runBacktest: a strategy over the past, filled on the finest data,
 * unable to look ahead) and trading practice on a replay (Practice).
 */
import './series/builtins.js';
import './series/orderflow.js';
import './indicators/builtins.js';
import './indicators/volume.js';
import './indicators/compare.js';
import './indicators/formula.js';
import './indicators/equity.js';
import './backtest/builtins.js';
import './drawings/tools.js';
import './figures/builtins.js';

export { Chart } from './core/Chart.js';
export { EventEmitter } from './core/EventEmitter.js';
export { BarData } from './core/BarData.js';
export { MinMaxIndex } from './core/MinMaxIndex.js';
export { TimeScale } from './core/TimeScale.js';
export { PriceScale, linearTicks, niceStep } from './core/PriceScale.js';
export { seriesTypes, indicators, drawingTools, strategies, figureTypes, markTypes, Registry } from './core/Registry.js';
export { themes, candleSchemes, resolveTheme, resolveColor, withAlpha } from './core/theme.js';
export * as format from './core/format.js';
export { TimeZone, timeZone, localZone, resolveZone, offsetAt, wallToUtc, startOfDay } from './core/timezone.js';
export { t, setLocale, getLocale, addMessages } from './core/i18n.js';
export * as plots from './core/plots.js';
export { Series } from './series/Series.js';
export { TradeTape, sideOf } from './orderflow/TradeTape.js';
export { OrderBook } from './orderflow/OrderBook.js';
export { OrderFlow } from './orderflow/OrderFlow.js';
export { computeFootprint, findImbalances, stackedImbalances, rowSpan, rowPrice, BUY_IMBALANCE, SELL_IMBALANCE } from './orderflow/footprint.js';
export { computeDepthGrid, heatColors } from './orderflow/heatmap.js';
export { Indicator } from './indicators/Indicator.js';
export * as math from './indicators/math.js';
export { computeHeatmap, computeVolumeProfile } from './indicators/volume.js';
export { alignCloses, rebase } from './indicators/compare.js';
export { compileFormula, FormulaError, FORMULA_FUNCTIONS, FORMULA_SERIES } from './formula/Formula.js';
export { formulaDefinition } from './indicators/formula.js';
export { distToSegment } from './drawings/tools.js';
export { TradeMarkers, barIndexAt, groupFills, normalizeTrades, positionOf, tradeResult } from './trades/TradeMarkers.js';
export { Replay, tradesBefore } from './replay/Replay.js';
export { ReplayPlayer } from './replay/ReplayPlayer.js';
export { Broker, ORDER_REASONS } from './backtest/Broker.js';
export { Backtest, runBacktest, feedRows } from './backtest/Backtest.js';
export { summarize, drawdownSeries } from './backtest/stats.js';
export { ruleStrategy, normalizeDistance, RuleError, RULE_SIDES } from './backtest/rules.js';
export { Practice } from './backtest/Practice.js';
export { Figure } from './figures/Figure.js';
export { CartesianFigure } from './figures/CartesianFigure.js';
export { SparklineFigure, sparklineMarks, directionOf } from './figures/sparkline.js';
export { DonutFigure, donutSlices, sectorOutline, sectorBounds } from './figures/donut.js';
export { TreemapFigure, squarify, fitLines, ellipsize, PHI } from './figures/treemap.js';
export { createFigure } from './figures/create.js';
export { linearScale, timeScale, bandScale, makeScale, niceDomain, timeTicks } from './figures/scales.js';
export { spreadLabels, placeTickLabels, placeBoxes, stackValues, nextInDirection } from './figures/layout.js';
export { hitTest, distanceTo } from './figures/hit.js';
export { fadeOpacities, linkPoints } from './figures/marks.js';
export { sampleTrades } from './data/sample-trades.js';
export { TIMEFRAMES, timeframeById, bucketStart, nextBucket, resample, aggregateTicks, Aggregator } from './data/timeframes.js';
export { decodeText, parseCsv } from './data/csv.js';
export { DemoFeed, DEMO_SYMBOLS } from './data/feed.js';
