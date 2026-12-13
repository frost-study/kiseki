# Kiseki Chart: specification

Everything Kiseki Chart does and how to call it: the widgets and their attributes, the engine's API, formulas,
backtesting, figures, the plugin registries, how the performance figures were measured, the design rules, and how the project is laid out and tested.
For what it is and a first try, see the [README](../README.md).

- [Running it](#running-it)
- [Features](#features)
- [Embedding in a web page](#embedding-in-a-web-page) · [One file, and types](#one-file-and-types)
- [Using the engine directly](#using-the-engine-directly) · [Replay](#replay) · [History on demand](#history-on-demand) ·
  [Comparing symbols](#comparing-symbols) · [Time zones](#time-zones) ·
  [Trade markers and price lines](#trade-markers-and-price-lines) · [Markers on bars](#markers-on-bars) ·
  [Order flow](#order-flow)
- [Formulas](#formulas) · [The language](#the-language) · [Series and functions](#series-and-functions) ·
  [Why a formula can be trusted](#why-a-formula-can-be-trusted)
- [Backtesting](#backtesting) · [How orders fill](#how-orders-fill) · [Strategies](#strategies) ·
  [Rules as formulas](#rules-as-formulas) · [The result](#the-result) · [The strategy tester](#the-strategy-tester) ·
  [Trading practice](#trading-practice)
- [Figures](#figures)
- [Extending](#extending) · [Indicators](#indicators) · [Chart types](#chart-types) · [Drawing tools](#drawing-tools) ·
  [Translations](#translations) · [Connecting data](#connecting-data)
- [Built for millions of points](#built-for-millions-of-points) · [Benchmark](#benchmark) ·
  [Compared with other libraries](#compared-with-other-libraries)
- [Design](#design)
- [Controls](#controls)
- [Project layout](#project-layout)
- [Testing](#testing)

## Running it

```bash
npm run dev    # serves the demo at http://localhost:5177 (a static server that needs only Node)
npm test       # unit tests (node:test)
npm run build  # writes the single-file builds into dist/
```

Open `http://localhost:5177/` for the full chart, `http://localhost:5177/widgets.html` for the widget gallery and
`http://localhost:5177/bench.html` for the benchmark. The same pages are published at
[frost-study.github.io/kiseki](https://frost-study.github.io/kiseki/)
([widgets](https://frost-study.github.io/kiseki/widgets.html), [benchmark](https://frost-study.github.io/kiseki/bench.html)).
Because there is no build step, any static file server works (GitHub Pages included). Node 22 or later is needed for the
tools and the tests; the library itself needs only a browser.

All data in the demo is synthetic: the symbols are fictional and unrelated to any real market.

On your own machine the demo page also has a Claude panel that works the chart on request; [docs/assistant.md](assistant.md)
explains how to set it up. `KISEKI_CLAUDE=0 npm run dev` serves the files alone.

The screenshots in `docs/` are made by `node tools/screenshots.mjs` (it drives a local Chrome; set `CHROME` if it is elsewhere).

## Features

- **12 chart types** — candlestick, hollow candles, Heikin-Ashi, bars, high–low range, line, step line, area, baseline, columns,
  footprint, liquidity heatmap
- **16 timeframes** — raw ticks, 10 / 100 / 1000-tick bars, 1 / 5 / 15 seconds, 1 minute to monthly
- **17 indicators** — SMA, EMA, WMA, Bollinger Bands, VWAP, Ichimoku, Parabolic SAR, volume, volume profile, volume bubbles,
  volume heatmap, RSI, MACD, Stochastic, ATR, OBV, and a formula of your own
- **Formulas** — indicators, conditions and trading rules typed as text such as `ema(close, 20) - ema(close, 50)`:
  checked as you type, never run as code, unable to look ahead
- **Strategy tester** — a rule or a strategy played over the past, with its trades on the chart, the equity in a pane,
  the statistics and every trade listed; orders fill on the finest data, with commission, slippage, stops and targets
- **Trading practice** — buy and sell against a simulated account while a replay plays; stepping back takes trades back
- **9 drawing tools** — trend line, ray, extended line, horizontal / vertical line, rectangle, parallel channel,
  Fibonacci retracement, measure
- **Replay** — pick a moment and the chart ends there; play on tick by tick at any speed, or step bar by bar, forward and back
- **Order flow** — a footprint (bid × ask at every price inside each bar, with imbalances, POC and delta) and a liquidity
  heatmap (the order book over time, with the best bid and ask and the trades as bubbles), from trades and book snapshots
- **Trade markers** — entries and exits at their exact time and price, with the result of each round trip, plus price lines
  for levels such as an average cost, which can be made draggable (a stop, a target, an alert)
- **Comparison** — other symbols overlaid on the main series, rebased to where the view begins
- **Time zones** — any IANA zone, with summer time followed; daily, weekly and monthly bars are cut by that zone's calendar
- **History on demand** — older bars are loaded as the view nears the first one
- Multiple panes (drag the borders to resize), log and percent scales, two themes (Paper and Ink), three candle color schemes
- Live updates, CSV import by drag and drop (quoted cells, thousands separators and Shift_JIS files are handled), image export,
  undo and redo for drawings, automatic saving of settings and drawings

## Embedding in a web page

![The widget gallery](widgets.png)

Load one script and write a tag. The gallery page (`widgets.html`) lets you change settings and copy the code.

```html
<script type="module" src="https://your.host/embed.js"></script>

<kiseki-ribbon symbols="MYTH/USD,FABLE,AUR/JPY" target=".follow"></kiseki-ribbon>
<kiseki-heatmap symbols="MYTH/USD,FABLE,AUR/JPY,NOVA" target=".follow"></kiseki-heatmap>
<kiseki-price-card symbol="FABLE" range="1M" style="width: 320px"></kiseki-price-card>
<kiseki-summary class="follow" symbols="MYTH/USD,FABLE" range="3M"></kiseki-summary>
<kiseki-chart class="follow" symbol="FABLE" timeframe="1h" style="height: 520px"></kiseki-chart>
```

| Tag | What it shows | Main attributes |
|---|---|---|
| `kiseki-chart` | The full chart: timeframes, chart types, indicators, drawing tools | `symbol` `timeframe` `type` `indicators` `hide` (`mast` `strip` `dock` `brand`) `symbol-change` `persist` `sample-trades` `replay` `tester` |
| `kiseki-summary` | Price, change over a period, a chart, and the period high / low / spread / volume. Several symbols become tabs | `symbols` `range` `type` |
| `kiseki-price-card` | A card with the price and a small chart, plus a bar showing where the price sits in the period range | `symbol` `range` |
| `kiseki-ribbon` | A scrolling strip of prices and daily changes with tiny sparklines | `symbols` `speed` `mode="static"` `target` |
| `kiseki-heatmap` | Every symbol as a tile, sized by what it trades and shaded by how far it moved today | `symbols` `size` (`turnover` / `equal`) `scale` `target` |

Common attributes: `theme` (`light` / `dark` / `auto`), `scheme` (candle colors), `lang` (`en` / `ja`), `time-zone`
(an IANA name such as `America/New_York`; the device's zone by default), `live="false"`.

- **Styles never mix.** Every widget renders inside a Shadow DOM, so host-page CSS and widget CSS cannot affect each other.
  [examples/embed-host.html](../examples/embed-host.html) shows the widgets on a page with deliberately aggressive CSS.
- **Sizing** is ordinary CSS `width` / `height`. Layouts adapt to the widget's own width, not the viewport.
- **Linking.** Elements matched by the `target` selector of a ribbon or a heatmap get their `symbol` attribute set when a symbol
  is chosen. A `kiseki:symbol` event is dispatched as well.
- **Keyboard and screen readers.** The heatmap's tiles are drawn on a canvas, but each has a real button over it: Tab reaches
  the map, the arrow keys move to the neighbouring tile, and every tile is read out with its price and change.
- **Scrolling is never hijacked.** The summary and price card do not intercept the wheel or touch scrolling.
- **Motion can be stopped.** The ribbon pauses on hover, on keyboard focus, and with its button, and does not move at all when the
  OS asks for reduced motion. Direction is shown with ▲▼ as well as color.
- **No scripts allowed?** Use an iframe:
  `<iframe src="…/embed.html?widget=price-card&symbol=FABLE&range=1M" width="320" height="212" style="border:0"></iframe>`
- **From JavaScript**, call `createPriceCardWidget(element, { symbol: 'FABLE' })` and friends; `destroy()` cleans up.
- **Real data.** Call `setFeed(yourFeed)` before placing widgets (see [Connecting data](#connecting-data)).

To load the widgets from another origin, serve `embed.js` and `src/` with CORS enabled (the bundled dev server does).

### One file, and types

The source runs as it is, one request per module. `npm run build` also writes two single files into `dist/`, with the
project's own small bundler ([tools/bundle.mjs](../tools/bundle.mjs), nothing to install): `kiseki-embed.js` (the widgets;
loading it registers the tags) and `kiseki-chart.js` (the engine). They are not minified, so they read like the source;
the engine is about 200 kB gzipped. [examples/single-file.html](../examples/single-file.html) runs on one of them, and the
live demo serves both under `dist/`.

Type definitions are written by hand and sit next to what they describe: [src/index.d.ts](../src/index.d.ts) for the engine and
[src/widgets/index.d.ts](../src/widgets/index.d.ts) (with `embed.d.ts`) for the widgets, so
`import { Chart } from './src/index.js'` is typed in TypeScript and in editors that check JavaScript. A test fails when a
name is exported without a declaration.

## Using the engine directly

```js
import { Chart, BarData } from './src/index.js';

const chart = new Chart(document.getElementById('chart'), { theme: 'light', type: 'candlestick' });

const data = BarData.from([
  { time: 1764000000000, open: 100, high: 104, low: 99, close: 103, volume: 1200 },
  // …
]);
chart.setSymbol({ name: 'DEMO', precision: 2 }, '1h');
chart.setData(data);

chart.addIndicator('sma', { length: 20 });
chart.addIndicator('rsi');
chart.setType('heikinashi');

// Live: overwrites the latest bar when `time` matches, appends when it is newer
chart.update({ time, open, high, low, close, volume });
```

For ticks, pass data created with `BarData.ticks()` and add points with
`chart.append({ time, open: p, high: p, low: p, close: p, volume: size })`.

Hosts with their own number and date formats can pass `formatPrice(value)`, `formatTicks(values)` (all axis tick labels at once)
and `formatTime(time, { kind: 'mark' | 'crosshair', … })`; returning nothing from `formatTime` keeps the built-in text.
`scheme` also accepts your own candle colors, `{ up, down }`, and `priceLine: 'label'` keeps the last-value label without the line.

The `baseline` chart type measures from the first visible close; `chart.setSeriesOptions({ base: 0, baseColor: '#888' })` measures
from a fixed value instead (which then always stays in the price range) and colors the baseline's own line.

Display options for small, embedded views: `legend` `priceAxis` `timeAxis` `grid` `interactive` `crosshair` `priceLine`
`rightOffset` `series`. `chart.fitTimeRange(from)` keeps the span from `from` to the latest bar fitted to the full width.

Main API: `setData` `update` `append` `prepend` `setHistoryLoader` `setType` `addIndicator` `removeIndicator` `updateIndicator`
`addComparison` `setTheme` `setTimeZone` `setScaleMode` `showLastBars` `setVisibleTimeRange` `scrollToTime` `fitContent`
`scrollToRealtime` `trades` `markers` `orderflow` `drawings` `addPriceLine` `removePriceLine` `toCanvas` `serialize` `restore` `on(event, fn)`
`resetPanes`

`serialize()` saves an indicator with a pane of its own together with that pane's `height`, as a share of the main pane's,
and `restore()` applies it. The chart emits `'panes'` when heights change.

### Replay

`Replay` rebuilds the bars of a timeframe as they were at any moment of the past, from the finest data there is, and
`ReplayPlayer` plays it on a chart. In the full chart widget it is the **Replay** button: click a bar to start there, then
play, step, scrub or change the timeframe without losing the moment.

```js
import { Replay, ReplayPlayer } from './src/index.js';

// Coarse old data first, fine recent data last (the same shape resample() takes). Ticks give tick-by-tick playback.
const player = new ReplayPlayer(chart, { sources: [minuteBars, ticks], timeframe: '15m', speed: 4 });
player.seek(Date.UTC(2026, 10, 25, 9, 30));   // the chart now ends there; the last bar is as it stood at 9:30
player.play();                                // 4 bars a second; closed hours are not waited for
player.pause().stepBar();                     // or by hand: step(rows), stepBar(), stepBarBack()
player.on('time', ({ time, position, length }) => showClock(time));
player.stop();                                // the chart gets back what it showed before

// The engine alone has no clock and no DOM: use it for backtests or a UI of your own.
const replay = new Replay({ sources: [ticks], timeframe: '5m' });
replay.seek(time);
replay.advanceTo(later, { append: (bar) => onNewBar(bar), update: (bar) => onChange(bar) });
```

- **No look-ahead.** The bars depend only on what had happened by the cursor: the forming bar has the open, high, low, close
  and volume it had at that moment, not the ones it ended with. Seeking to a moment and stepping there give the same bars,
  from either side, and with everything played the result equals `resample()` of the sources. The tests check all three.
- **It is a live feed.** While playing, the chart is fed through `append` / `update` exactly as live data feeds it, so
  indicators are calculated incrementally and nothing else needs to know a replay is on.
- **Your trades appear when they happened.** `chart.trades` and `chart.markers` are cut at the replay's horizon: a fill shows
  up when its time comes, and a round trip stays an open position until its exit. (`chart.trades.until = time` does the
  same by hand; `tradesBefore(list, time)` filters a list of your own.) `chart.orderflow` is cut the same way, so a
  footprint or the book never shows what had not traded or been quoted yet.
- **Pace** is in bars per second, so every timeframe plays at a watchable speed; a lull longer than a bar (a night, a
  weekend) costs one bar's time. `player.tick(dt)` advances by hand for hosts with their own clock.

### History on demand

```js
chart.setHistoryLoader(async ({ before, count }) => fetchBars({ before, count }));   // a BarData or an array of bars
chart.on('history', ({ added, done }) => {});   // done: the loader returned nothing older
```

The loader is asked when the first bar comes within a screen of the left edge; what it returns is put in front with
`chart.prepend(older)` (which can also be called directly). The view stays on the bars it showed, and drawings, trades and
markers are kept by time, so nothing moves. Indicators are recalculated once per page. A feed can offer the same through
an optional `older(symbol, timeframe, before, count)`; the demo shows it with `?page=500`.

### Comparing symbols

```js
const nova = chart.addComparison(novaBars, { name: 'NOVA', color: 3 });   // returns the indicator
chart.setScaleMode('percent');
chart.updateComparison(nova, newerBars);
chart.removeIndicator(nova);
```

The other series is drawn as a line that starts where the main series stands at the left edge of the view, so both are
measured from the same point however far you scroll, and on the percent scale both read as change since then. The series
are matched by time, so they need not share a calendar. In the widget it is the **Compare** menu.

### Time zones

```js
const chart = new Chart(el, { timeZone: 'America/New_York' });   // an IANA name, an offset in ms, or nothing (the device's zone)
chart.setTimeZone('Asia/Tokyo');
```

Summer time is followed: axis labels, the crosshair, day boundaries and session indicators such as VWAP use the zone's
offset at each bar, and `bucketStart` / `resample` / `Replay` cut daily, weekly and monthly bars by its calendar (a day
that is 23 or 25 hours long is still one bar). The offsets come from the browser's own `Intl` data.

### Trade markers and price lines

![Trade markers](trades.png)

`chart.trades` shows where a position was entered and left ("in" and "out"), at the exact time and price.
A working page is in [examples/trades.html](../examples/trades.html); the demo has synthetic ones under Settings → Sample trades
(or `?trades=1`).

```js
chart.trades.set([
  // One fill: a time, a price and a side. `qty`, `label`, `tag`, `note` and `color` are optional.
  { time: 1764031020000, price: 3184, side: 'buy', qty: 100, label: 'Dip buy', note: 'Shown in the details' },
  // A round trip: entry and exit are joined by a line in the color of the result, and the exit shows it (+2.65%).
  { side: 'long', qty: 50, entry: { time: 1764050400000, price: 3210 }, exit: { time: 1764241200000, price: 3295 } },
  // No exit yet: an open position, with a line running on at its entry price.
  { side: 'short', qty: 50, entry: { time: 1764291600000, price: 3300 } },
]);

// A level of your own, such as the average cost of what is held (moving-average method).
const { avgPrice } = chart.trades.position();
chart.addPriceLine({ price: avgPrice, title: 'Avg cost', color: 'accent' });

chart.on('trade:click', ({ items }) => chart.trades.reveal(items[0]));   // items are the objects you passed in
```

- **Exact in time.** A fill lands on the bar that contains its time, never between two bars, and times are kept as times:
  the same list stays right on every timeframe, on tick bars, and while live bars arrive.
- **Exact in price.** A ring and a tick mark the price on the bar itself. The arrow (up from below for a buy, down from above
  for a sell) stays outside the candle so it hides nothing, but never strays far from its price.
  Visible fills are kept inside the price range.
- **Readable when crowded.** Zoomed out, fills that would overlap share one arrow (×n) while their marks stay in place,
  and labels give way to newer ones instead of piling up. The cost per frame depends on the screen, not on the number of fills.
- **Details on hover.** Pointing at a marker shows the side, price, quantity, time, result and holding period, draws the exact
  price across the pane and puts it on the price axis. A tap does the same on touch screens.
  `trade:hover` and `trade:click` let the host react.

Also: `add(entry)` `remove(idOrEntry)` `clear()` `visible` `reveal(idOrEntry)` `position()` and
`setOptions({ labels, connectors, openLine, autoscale, colors: { buy, sell, profit, loss }, formatQty })`.
Colors follow the candle scheme unless set. `side` also accepts `'in'` / `'out'`.
`label` names a fill (it heads the details); `tag` is the short text printed beside the arrow instead (it defaults to `label`).
On a touch screen a tapped marker keeps its details open until the next tap.
`addPriceLine({ price, title, color, dash, width, axisLabel, autoscale, box, draggable, min, max })` returns the line for
`updatePriceLine` / `removePriceLine`.
`draggable: true` lets the user drag the line (a stop, a target, an alert): the price snaps to the tick size, stays within
`min` / `max`, and the price scale holds still meanwhile. `priceline:drag` is emitted while it moves and `priceline:change`
once it is let go, both with `{ line, price, from }`.
`autoscale: true` keeps the line in the price range; `autoscale: 'near'` does so only while the line is within one price
range's height of the visible bars, so a target just above the highs is shown and one far away does not flatten the
candles. `box: true` prints the title in a box at the right edge (surface color, the line's color as the border, plain text
inside; boxes keep clear of each other) instead of as colored text above the line.

### Markers on bars

`chart.markers` puts a small shape with a short text above or below a bar: journal pins, dividends, notes, events. Unlike
trade markers they have no price; they sit just outside the bar's high or low, and several on one side of a bar stack.

```js
chart.markers.set([
  { time: 1764031020000, position: 'above', shape: 'circle', color: 'accent', text: 'J', id: 'entry-12' },
  { time: 1764031020000, position: 'below', shape: 'square', color: '#2a7', text: 'D' },
]);
chart.on('marker:click', ({ items }) => open(items[0].id));   // items are the objects you passed in
chart.on('marker:hover', (hit) => showHint(hit));              // null when the pointer leaves
```

- `position` is `'above'` (default) or `'below'`; `shape` is `'circle'` (default), `'square'`, `'arrowUp'` or `'arrowDown'`;
  `color` is a CSS color or a role name (`'up'`, `'down'`, `'accent'`, …).
- A marker lands on the bar that contains its `time`, so the same list stays right on every timeframe.
- Hover and click are hit-tested within 14 px of a marker's centre; the chart draws no tooltip, the host decides what to show.
- Also: `add(item)` `remove(idOrItem)` `clear()` `visible` `items` `count`.

### Order flow

`chart.orderflow` holds what happened inside the bars: every trade with the side that took the other's order, and the order
book over time. Two chart types draw from it, `footprint` and `liquidity` (the liquidity heatmap). Neither depends on the
timeframe: a trade belongs to the bar whose time span holds it, and a book snapshot stands until the next one.

```js
chart.orderflow.set({
  // or a TradeTape; side 'buy' | 'sell' (also 1 / -1, 'ask' / 'bid'); without one, the tick rule decides
  trades: [{ time: 1764031020150, price: 3833, size: 200, side: 'buy' } /* … */],
  // or an OrderBook; each side a list of [price, size], in any order
  book: [{ time: 1764031020000, bids: [[3832, 900], [3831, 1400]], asks: [[3833, 700], [3834, 2600]] } /* … */],
  tickSize: 1,                                   // default: one unit of the symbol's last decimal
});
chart.setType('footprint');                      // or 'liquidity'

chart.orderflow.addTrade({ time, price, size, side: 'sell' });   // live
chart.orderflow.addSnapshot({ time, bids, asks });

chart.orderflow.footprint(i);   // bar i: { row0, rows, bid, ask, buy, sell, delta, volume, vwap, poc, unfinishedHigh, unfinishedLow, … }
chart.orderflow.summary(i);     // { buy, sell, volume, delta, vwap, trades }; summaryOf(i0, i1) for a range of bars
chart.orderflow.bookOf(i);      // { time, bids, asks }: the book as bar i left it
```

- **Storage.** `TradeTape` and `OrderBook` are columnar like `BarData` (typed arrays; a bar's trades are one binary search
  away), so millions of trades and hours of one-second snapshots cost no GC pressure. A host can also keep appending to the
  tape and book it passed in; the chart reads them on every frame. Footprints and totals are kept per bar and worked out
  again only when that bar's trades change.
- **Sides.** In a row, `bid` is what sold into the bid and `ask` what bought from the ask. A trade without a side is
  classified by the tick rule (above the previous trade a buy, below it a sell, at the same price as before); the side the
  exchange reports is better when the feed has it.
- **No look-ahead.** `chart.orderflow.until` hides trades and snapshots from that time on; a replay sets it to its horizon.
- **In the chart widget**, choosing Footprint or Liquidity heatmap loads `feed.orderFlow(symbol)` (see
  [Connecting data](#connecting-data)); without it the types fall back to candles and a price line.

![Footprint](footprint.png)

**Footprint.** Each bar opened up into its prices.

- Zoomed in, every row prints `bid × ask`; `mode: 'delta'` prints ask − bid and `'volume'` their sum. The font shrinks to as
  little as 8 px to fit, and a bar whose numbers still do not fit stays as cells.
- Every number on screen is printed in one unit, so that a glance compares them. `unit: 'auto'` (the default) picks the
  unit in which the largest number fits the room the bars have; the legend then says, for example, `Unit ×100`. A power of
  ten (1, 10, 100, … or 0.1, 0.01, 0.001) fixes it, and `'compact'` gives each number its own unit (4086 next to 40.8K).
  A number smaller than half the unit is printed as a faint 0. The delta and volume under each bar use the same unit. Choosing the type zooms in so they fit,
  and bars may be up to 160 px wide (a chart type can raise the 80 px limit with `static maxSpacing`).
- Rows are one tick tall, or k ticks when that is too small to read (k from 1, 2, 5, 10, 20, 25, 50, …; `rowTicks` fixes
  it). They are pinned to the tick grid, centred on multiples of k ticks, so a price stays in the same row while you zoom
  and scroll.
- Cells are shaded by the row's volume against the bar's busiest row (six steps), in the up color where buying was larger
  and the down color where selling was; `cells: 'volume'` uses the heat color, `'none'` leaves them plain.
- **Diagonal imbalances** are printed in bold, in the color of the side that won. Buying at a price is compared with the
  selling one row lower, and selling with the buying one row higher, because that is where the other side's market order
  would have traded at that moment: `ask[r] ≥ ratio × bid[r − 1]` and `bid[r] ≥ ratio × ask[r + 1]`. `ratio` is 3 (300 %),
  `minImbalance` the least volume that counts. A row with nothing on the other side counts; the bar's top row is never a
  sell imbalance and its bottom row never a buy one, having no row to compare with. Three or more in a row (`stacked`) are
  marked by a bar along the right edge of the bar.
- The **POC**, the row with the most volume, is outlined. An **unfinished auction**, where both sides traded at the bar's
  high or low, gets a dashed line there. The bar's delta and volume are written under it, and a thin candle along its left
  edge keeps the open, high, low and close in view.
- Narrower bars become shaded cells; narrower still, or bars without trades, are candles.

![Liquidity heatmap](liquidity.png)

**Liquidity heatmap.** The order book over time, with the trades on top.

- Columns follow the bars (several bars per column when they are narrow) and rows are a price step: the book's own level
  spacing, made coarser as you zoom out. A column shows the average resting size across its time, sampled at a few
  evenly spaced moments, each the snapshot in effect then. Shading runs up to the 98th percentile of the visible cells
  (`ceiling`), so one huge order does not wash out everything else.
- The best bid and ask run through it as steps. Trades are bubbles at their VWAP, their area by volume and split into the
  buying and the selling share; groups of bars share a bubble when bars are narrow. The book as it stands at the right
  edge of the view is drawn as a profile along the right edge. Without a book, the price is the trades' line.
- `palette: 'thermal'` runs from dark blue through teal to gold on Ink, and from paper through blue to dark brown on Paper.
  Each step is lighter than the one before on Ink (darker on Paper), so more always reads as more, even in grey. `'ink'`
  is the theme's single heat hue. `curve: 'linear'` makes walls stand out; `'sqrt'` brings out thin liquidity too.
- Other options: `price` `'bbo'` | `'trades'` | `'both'`, `bubbles`, `bubbleSize`, `bubbleMin`, `profile`, `profileWidth`.
- `profileWidth` (4 to 60, in percent of the plot) is also set by dragging the edge of the book at the right of the
  chart; a double click puts the default back. The chart then emits `'series:options'`.

**Settings of a chart type.** In the chart widget, the chart-type menu has a "Footprint settings…" (or "Liquidity heatmap
settings…") item that opens a dialog with the settings the type declares. They are kept per type in the widget's state, so
a footprint's unit is still there after an hour of candles. `widget.setTypeOptions({ unit: 100 })` sets them from code (a
second argument names another type; `null` puts the defaults back).

The building blocks are exported for views of your own: `TradeTape`, `OrderBook`, `OrderFlow`, `computeFootprint`,
`findImbalances`, `stackedImbalances`, `rowSpan`, `rowPrice`, `computeDepthGrid`, `heatColors`.

**Demo data.** The demo feed serves the last 8 hours of trading as trades with a side, and the last 2 hours as book
snapshots, one a second with 40 levels a side. Both are synthetic: sides follow the tick rule with runs, and resting sizes
follow a slowly drifting field with a few larger walls that are pulled when the price comes near. The live feed keeps
adding to both.

## Formulas

A formula is an expression over the bars, written as text. It is how an indicator can be typed instead of programmed,
and how a trading rule is written down (see [Rules as formulas](#rules-as-formulas)).

```js
import { compileFormula } from './src/index.js';

const f = compileFormula('crossover(close, highest(high, 20)[1]) and volume > 2 * sma(volume, 20)');
f.outputs;                                  // [{ key: 'o0', name: '…', type: 'bool', scale: 'other' }]
const run = f.bind();                       // its own buffers; bind again for another chart
run.update(data, 0, data.length, { zone }); // every bar
run.update(data, data.length - 1);          // a live tick: only the last bar, in constant time
run.out.o0;                                 // Float64Array: 1 (true), 0 (false) or NaN (unknown) per bar
```

On a chart it is the indicator `formula`: `chart.addIndicator('formula', { expr: 'ema(close, 20)\nema(close, 50)' })`,
or **Indicators → Formula** in the widget, which opens a field that checks the text as you type and lists everything
that can be used. Each output becomes a plot. Numbers are lines, on the price scale when they are prices (an average
of closes, a channel) and in a pane of their own when they are not (an RSI, a difference of two averages, a volume);
`pane: 'price' | 'own'` overrides that. A condition shades the bars on which it is true. The indicator is saved as its
text, so it travels with `chart.serialize()` like any other.

### The language

| | |
|---|---|
| Statements | One per line, or separated by `;`. `name = expression` defines a variable. A bare expression is an output; when there is none, the last variable is. `#` and `//` start a comment. |
| Values | Numbers, `true`, `false`, `na` (unknown), the built-in series, variables. |
| Operators | From loosest to tightest: `c ? a : b` · `or` `\|\|` · `and` `&&` · `not` `!` · `<` `<=` `>` `>=` `==` `!=` (not chained) · `+` `-` · `*` `/` `%` · unary `-` · `^` · `x[n]` and calls. |
| History | `x[n]` is the value of `x` n bars ago, with `n` a constant whole number from 0 up. There is nothing else that reaches another bar, and no way to reach a later one. |
| Types | Numbers and true/false. They do not mix: `close > 1` is a condition, and `(close > 1) + 1` is an error that says so. |
| Unknown | A value that cannot be known yet (an average still warming up, a division of zero by zero) is `na`, and whatever is computed from it is `na`, except in logic, which is three-valued (`false and na` is false). `nz(x, y)` gives a default; `isna(x)` asks. |

Errors point at the place and say what to do: *Line 2, column 9: Unknown function “smaa”. Did you mean “sma”?* A
`FormulaError` carries `line`, `col`, `pos`, `end`, and a `template` with `params` so the message can be translated
(the Japanese UI does).

### Series and functions

| | |
|---|---|
| Series | `open` `high` `low` `close` `volume` · `hl2` `hlc3` `ohlc4` · `tr` (true range) · `vwap` (since the start of the day) · `index` · `time` `year` `month` `day` `weekday` `hour` `minute` (in the chart's time zone) |
| Averages | `sma(x, n)` `ema(x, n)` `wma(x, n)` `rma(x, n)` |
| Windows | `sum(x, n)` `stdev(x, n)` `highest(x, n)` `lowest(x, n)` `count(cond, n)` `cum(x)` |
| Change | `change(x, n = 1)` `roc(x, n = 1)` |
| Oscillators | `rsi(x, n = 14)` `atr(n = 14)` `stoch(n = 14)` `macd(x, fast = 12, slow = 26)` |
| Crossings | `crossover(a, b)` `crossunder(a, b)` `cross(a, b)` |
| State | `barssince(cond)` `valuewhen(cond, x)` `rising(x, n)` `falling(x, n)` |
| Math | `abs` `sqrt` `log` `exp` `floor` `ceil` `sign` `round(x, digits = 0)` `pow(a, b)` `min(a, b, …)` `max(a, b, …)` `clamp(x, lo, hi)` |
| Logic | `nz(x, y = 0)` `isna(x)` `if(cond, a, b)` |

Window lengths are constant whole numbers from 1 to 5000. `highest` and `lowest` cost the same whatever the length. `rsi` and `atr` give exactly what the indicators of the same
name give. `FORMULA_FUNCTIONS` and `FORMULA_SERIES` list all of this with a description each, for a help panel of your
own (the widget's and the Claude assistant's are built from them).

### Why a formula can be trusted

A formula is text that may come from anywhere: a saved layout, a link, another person, an AI. So:

- **It is never run as code.** The text is tokenized and parsed by hand into a graph of typed nodes; there is no `eval`
  and no `new Function`, and names are looked up in a table of the language's own, so nothing in the page can be named.
- **It is bounded.** At most 4000 characters, 400 nodes, 16 outputs, 64 levels of nesting, and windows and look-backs
  of 5000 bars. What it will cost is known before it runs, and limited too: a formula may hold 64 series in memory
  (every step is an array as long as the data), and its windows (other than `highest` and `lowest`, which cost the same at any length) may add up to 10,000 bars, which is
  the most that one bar can cost to compute. A formula over a limit does not compile, and says which.
- **It cannot look ahead.** Every node reads rows up to its own and no further. The tests compile random formulas over
  the whole grammar and check that appending bars never changes an earlier result, and that updating bar by bar (the
  forming bar changing several times) equals computing everything at once, exactly.

Equal subexpressions are computed once (`ema(close, 20)` used three times is one loop), constants are folded, and a
million bars take from under 10 ms (a difference of two averages) to about 100 ms (seven outputs over 23 nodes).

## Backtesting

`runBacktest` plays a strategy over the past and tells what it would have done.

```js
import { runBacktest } from './src/index.js';

const result = runBacktest({
  sources: [minuteBars, ticks],     // the finest data there is, oldest first (the same shape a Replay takes)
  timeframe: '1h',                  // the bars the strategy sees
  strategy: 'ma-cross',             // a registered strategy, or a definition (see below)
  inputs: { fast: 10, slow: 40 },
  from: Date.UTC(2026, 0, 1),       // trade from here on; earlier bars only warm the indicators up
  capital: 100_000,
  size: { type: 'percent', value: 50 },   // what an order trades without a quantity: 'percent' of equity, 'cash', 'units'
  commission: 0.0005,               // a fraction of each fill's value
  slippage: 0.5,                    // price units against you on market and stop fills
  tickSize: 0.5,
  allowShort: false,
});
chart.trades.set(result.trades);    // the round trips, on the chart
```

A [Replay](#replay) rebuilds the bars and a `Broker` fills the orders. Each step takes the source rows of the next bar
and (1) feeds them to the broker, so the orders decided at the previous close fill inside this bar, on the fine data;
(2) lets the replay apply them, so the strategy's data holds that bar, complete, and nothing after it; (3) updates the
indicators, notes the equity and calls the strategy. A strategy therefore sees a bar only once it has closed, and what
it orders can only fill on rows after that bar. `new Backtest(options)` is the same engine for stepping by hand
(`step()`, `result()`).

### How orders fill

The `Broker` is a simulated account that fills orders on prices that really traded, and never on one it had seen
before the order existed. It can be used alone (`broker.submit(order)`, `onPrice(time, price)`, `onBar(time, o, h, l, c)`).

| | |
|---|---|
| On ticks | A market order fills at the next price, plus slippage against you. A resting limit fills at its own price when a price at or beyond it prints; a stop fills at the price that triggered it, plus slippage. |
| On bars | A bar is walked open → the extreme nearer the open → the other extreme → close. The open is a jump, so gaps count: a stop gapped through fills at the open (worse than its price), a limit at the open (better). Orders inside a leg fill at their own price. |
| Stop and target | `setStop(price)` / `setTarget(price)` protect the whole position and are cleared when it closes or reverses. When both lie within what is left of a bar and the path cannot tell which came first, the stop is taken to have been hit first (an order that the path reaches before either still fills first). A level the position opened beyond, because the entry gapped past it, triggers at once at the price there is. |
| Attached levels | An order can carry its own stop and target, as distances from the price it fills at: `attach: { stop: { percent: 2 }, target: { distance: 150 } }`. They stand from the fill on, so the rest of the bar the entry filled in can already hit them. |
| One position | Buys and sells net against each other; a fill larger than the position reverses it. Round trips are matched first in, first out. |
| Costs | `commission` × value + `fee`, per fill. A trade's `pnl` is net of the costs of both its legs. |
| Tick size | Market fills round to the nearest tick, limits and targets to the tick at or better than their price, stops against you. |

There is no margin and no buying-power check. An order that cannot be accepted comes back `rejected` with a reason
instead of throwing. Events: `order`, `fill`, `trade`.

### Strategies

A strategy is a definition, registered like an indicator (`strategies.register(def)`) or passed as it is. The built-in
ones, `ma-cross`, `breakout` and `rsi-reversion` in [src/backtest/builtins.js](../src/backtest/builtins.js), are short
enough to read as examples.

```js
import { strategies } from './src/index.js';

strategies.register({
  id: 'pullback',
  name: 'Pullback',
  title: 'Pullback in an uptrend',
  description: 'Buys a dip of the RSI while the price is above its long average',
  inputs: {
    trend: { type: 'int', label: 'Trend length', default: 200, min: 2 },
    stop: { type: 'float', label: 'Stop (× ATR)', default: 2, min: 0 },
  },
  init(ctx) {                            // once; the warm-up bars are already in ctx.data
    ctx.state.avg = ctx.indicator('sma', { length: ctx.inputs.trend });
    ctx.state.rsi = ctx.indicator('rsi', { length: 3 });
    ctx.state.atr = ctx.indicator('atr');
  },
  onBar(ctx) {                           // after every bar that closes; ctx.i is that bar
    const { avg, rsi, atr } = ctx.state;
    const i = ctx.i;
    if (ctx.position.qty) {
      if (rsi.value[i] > 70) ctx.exit({ tag: 'RSI high' });
    } else if (ctx.close > avg.value[i] && rsi.value[i] < 15) {
      ctx.buy({ tag: 'Dip', attach: { stop: { distance: ctx.inputs.stop * atr.value[i] } } });
    }
  },
});
```

| `ctx` | |
|---|---|
| `data` `i` `time` `open` `high` `low` `close` `volume` | The completed bars; bar `i` has just closed and nothing after it exists |
| `inputs` `state` `zone` | The inputs, an object of the strategy's own, the time zone |
| `indicator(id, inputs)` | A registered indicator over the bars, kept up to date: `ma.value[ctx.i]`, `bb.upper[ctx.i]` |
| `position` `equity` `cash` `broker` | The account (`position`: `{ qty, avgPrice, side }`) |
| `buy(o)` `sell(o)` | A market order, or a limit / stop order with `limit` / `stop`. Size: `qty`, or `cash`, `percent`, or the run's `size`; without `qty`, an order against the position reverses it. `tag` names it on the chart. |
| `exit(o)` | Close the whole position at the next price |
| `setStop(price)` `setTarget(price)` `cancelAll()` | Protective levels and working orders |

### Rules as formulas

`ruleStrategy` makes a strategy from conditions written as [formulas](#formulas), so a rule can be saved, shared and
typed without being code.

```js
import { ruleStrategy, runBacktest } from './src/index.js';

const strategy = ruleStrategy({
  long: 'crossover(ema(close, 20), ema(close, 50))',   // go long when this is true
  exit: 'crossunder(ema(close, 20), ema(close, 50))',  // leave the long
  short: '', cover: '',                                // the same for the short side
  stop: { atr: 2 },                                    // { percent }, { atr, length }, or a formula for the distance
  target: { percent: 6 },
});
runBacktest({ sources, timeframe: '1h', strategy });
```

Once a bar has closed: in a long, `exit` or `short` leaves it (`short` reverses when shorts are allowed); in a short,
`cover` or `long`; flat, `long` enters, otherwise `short`. A rule that is still unknown counts as false. The stop and
the target travel with the entry order, measured from the price it really fills at. A rule that does not compile, or
is a number where a condition is needed, throws a `RuleError` that says which rule and where.

### The result

`{ strategy, timeframe, from, to, bars, trades, fills, orders, equity, stats, final, options }`.

- `trades` are round trips in the shape `chart.trades.set()` takes: `{ side, qty, entry: { time, price }, exit, pnl,
  pnlPct, cost, mae, mfe, tag, exitReason, exitTag }`. A position still open at the end is listed without an `exit`.
- `equity` is `{ time, value, length }`: the starting capital, then the account at the end of every traded bar.
- `stats` (also `summarize({ trades, equity, capital, data })` on its own) holds `netProfit` `netProfitPct`
  `grossProfit` `grossLoss` `profitFactor` · `trades` `wins` `losses` `winRate` `avgTrade` `avgWin` `avgLoss` `payoff`
  `expectancy` `largestWin` `largestLoss` `maxWinStreak` `maxLossStreak` `avgHoldMs` · `maxDrawdown` `maxDrawdownPct`
  (with when) `sharpe` `sortino` `cagr` · `exposure` `buyHoldPct` `costs` `open` `openPnl`. Profits count closed trades;
  losses are negative, drawdowns positive; a number that is not defined (a ratio of nothing) is `NaN`. Sharpe and
  Sortino are from daily equity, annualised by the trading days actually seen.

A backtest is a description of the past under stated assumptions, not a forecast. The assumptions here are the ones
above: fills at traded prices on the finest data given, the costs you set, and no limit on size.

### The strategy tester

In the full chart widget the **Strategy** button opens a panel under the chart: choose a built-in or registered
strategy or write **Rules**, set the account and costs, and press **Run**. The trades appear on the chart, the equity in
a pane, and the panel shows the statistics and the trades; clicking a trade shows it on the chart. Runs use the
feed's `replaySources`, the data a replay plays, and say whether fills came from ticks or bars. Changing the symbol or
the timeframe runs the test again. `tester="false"` leaves the tester and the trading practice out (`widget.tester` is then `null`).

```js
const widget = createChartWidget(el, { symbol: 'FABLE' });
widget.tester.config.strategy = 'breakout';     // or 'rules', with widget.tester.config.rules
const result = widget.tester.run();             // shows it; null (and a message) when it could not run
widget.tester.close();
```

### Trading practice

`Practice` is an account for trading by hand on a [Replay](#replay). In the widget it is the **Practice** button of
the replay bar: a quantity, Buy, Sell, Close, and a stop and a target as lines that can be dragged.

```js
import { Practice, Replay } from './src/index.js';

const replay = new Replay({ sources: [ticks], timeframe: '5m' });
const practice = new Practice(replay, { capital: 100_000 });
replay.seek(time);   practice.sync();     // after every move of the replay, in either direction
practice.buy(10);                         // fills on the first row after this moment
replay.stepBar();    practice.sync();
practice.setStop(98.5);
practice.broker.position;  practice.report();   // { trades, equity, stats }
```

- **No look-ahead.** An order fills on a row that came after it was given, never on one already seen.
- **Path-free.** The account at a moment depends only on what was done before it. Stepping the replay back takes back
  what was done from that moment on, which is how a decision is tried again; reaching a moment by playing, seeking or
  stepping back and forth leaves the same account. The tests walk a random path and compare.
- **Another timeframe.** `practice.attach(otherReplay)` carries the session to another replay of the same market, once
  that replay stands at the moment. When its rows are other rows, an order goes after every row it had seen: a daily bar
  that was complete is all of its hours, so on hourly rows the order waits for the next day's first hour.

## Figures

`Chart` draws bar-indexed time series. **Figures** are for everything else: a sparkline, a fan of bands over time, a bump
chart, a bar chart on categories, a grid of cells, a donut, a treemap. A figure owns one canvas inside a container, is drawn from `setData`,
and tells the host where everything is, so the host can lay real DOM controls over it. A working page is in
[examples/figures.html](../examples/figures.html).

```js
import { CartesianFigure, createFigure } from './src/index.js';

// A preset by name. A fixed width and height means no ResizeObserver, so a page can hold hundreds of them.
const spark = createFigure(el, 'sparkline', { width: 88, height: 24, baseline: 'start', tone: 'direction' });
spark.setData([101, 103, 102, 108]);

// A plot composed from marks. A missing width or height follows the container (which then needs a size of its own).
const fig = new CartesianFigure(el, {
  margin: { top: 8 },
  x: { scale: 'time', axis: { ticks: 5, format: (t) => new Date(t).toISOString().slice(0, 7) } },
  y: { axis: { format: (v) => v.toFixed(1) }, grid: true, include: [0] },
});
fig.setData([
  { type: 'area', points: [{ x: t0, y0: 1, y1: 3 }, { x: t1, y0: 2, y1: 5 }], color: 0, opacity: 0.2 },
  { type: 'line', id: 'you', datum: row, points: [{ x: t0, y: 2 }, { x: t1, y: 4 }], color: 'series', width: 2 },
  { type: 'text', at: 'end', y: 4, text: 'You', place: { group: 'ends', mode: 'spread', gap: 15 } },
]);
fig.on('layout', (marks) => placeControls(marks));       // after every layout
fig.on('click', ({ mark }) => select(mark?.datum));       // pointer events are only listened to once a handler is added
```

- **Every figure** (`Figure`, an `EventEmitter`): `setData` `setOptions` `setTheme` `setActive(id)` `setSelected(id)` `markAt(x, y)`
  `markById(id)` `toCanvas()` `destroy()`. Options `theme` / `scheme` (the same theme objects and color roles as `Chart`),
  `width` / `height`, `hitSlop`, `emphasis`. Drawing is batched into one animation frame shared by all figures,
  follows the device pixel ratio, and never animates. A figure never takes the wheel or a touch drag from the page.
- **`marks`** is what was drawn that has an `id`, in CSS px relative to the canvas: `{ id, datum, kind, x, y, w, h }` plus
  `cx cy r` for a `'circle'` and `runs` (polylines) and `tol` for a `'path'`. `x y w h` is always the bounding box.
  `'layout'` is emitted after each layout; `'hover'` and `'click'` carry `{ mark, x, y }` (`mark` is `null` off a mark).
  `setActive` draws a ring (a halo behind a line) for keyboard focus; `setSelected` the same for a selection.
- **`CartesianFigure`**: x and y scales (`linear`, `time` in UNIX ms, `band`; either can be `reverse`d; the domain comes from
  the marks unless given), optional axes and grid with host-formatted labels (`format(value)` or `formatTicks(values)`),
  and margins that fit the labels and the end labels. Marks are drawn in the order given:
  `line` (gaps, step, halo, dash; `fade` makes a trail whose segments grow more opaque, `vertices` dots its points) · `area`
  (between `y0` and `y1`) · `bar` (vertical or horizontal; give each segment its own `from` / `to`, see `stackValues`, for
  stacked or diverging bars; `pattern` hatches it, `strokeInside` keeps an outline within its size) · `dot` (optionally outlined, dashed) · `rule` · `region` (outlined; `label` prints words in a
  corner) · `cell` (band × band; dashed outline, `shade`, and a `label` that can start or end at an edge and be cut with an ellipsis) · `text` (`at: 'end'` end labels; `place` keeps labels from overlapping; `rotate`) · `arrow` (an exact
  `headLength` × `headWidth`) · `link` (an S-shaped ribbon between two points, `direction: 'h' | 'v'`). Colors are CSS colors, palette indices
  or role names (`'up'` `'down'` `'accent'` `'muted'` `'text'` `'series'` `'grid'` `'axis'` `'faint'` `'surface'` …).
- **Presets** are registered in `figureTypes` (`'cartesian'`, `'sparkline'`, `'donut'`, `'treemap'`) and created with `createFigure(el, id, options)`.
  `'sparkline'`: a line on its own y scale, a dashed baseline at the first value (`baseline: 'start'`), at a number, or none
  (`null`), and an end dot that follows the direction of the change (`tone: 'direction'`) or has the line's color.
  `'donut'`: `setData([{ id, value, color, datum }])` draws ring sectors (`outer`, `innerRatio`, `cornerRadius`, `padAngle`, an optional
  `label` in the middle); each sector with an `id` is a `'arc'` mark. `'treemap'`: `setData([{ id, value, fill, border, stripe, lines }])`
  lays the tiles out squarified (`gap`, rounded to whole pixels) and prints each tile's `lines` while they fit; a tile's mark says
  how many lines were `shown`, so a host can show the rest elsewhere.
  Add your own the way `seriesTypes` works: extend `Figure` (implement `paint(ctx)`, call `this.expose(...)` for marks that can be
  pointed at) and `figureTypes.register(Class)`; new marks go through `markTypes.register({ id, extent, draw })`.
- **Pure helpers**, tested without a DOM: `linearScale` `timeScale` `bandScale` `makeScale` `timeTicks` (calendar ticks)
  · `spreadLabels` `placeTickLabels` `placeBoxes` · `stackValues` · `hitTest` · `nextInDirection` (the mark to move to with an arrow
  key, for tiles and cells) · `squarify` `fitLines` `ellipsize` (treemap; they live in `layout.js`, so they load without a figure) · `donutSlices` `sectorOutline` `sectorBounds` (donut) ·
  `fadeOpacities` `linkPoints`.
- **Words.** Figures print no words of their own: tick labels, end labels and text marks all come from the host.

## Extending

There are three registries for `Chart` (`figureTypes` and `markTypes` are described under [Figures](#figures), and
`strategies` under [Backtesting](#strategies)). The built-ins are registered through the same API, so plugins are treated exactly like them, and the
UI lists the registries directly, so whatever you register shows up in the menus.
Working examples of each are in [examples/plugins.js](../examples/plugins.js).

### Indicators

Write a declaration (inputs and plots) and the calculation. The settings dialog, legend, value range and LOD come for free.

```js
import { indicators, math } from './src/index.js';

indicators.register({
  id: 'donchian',
  name: 'DC',
  title: 'Donchian Channel',
  overlay: true,                       // overlay on the main pane (false gives it its own pane)
  precision: 'inherit',                // same decimals as the price
  inputs: { length: { type: 'int', label: 'Length', default: 20, min: 1 } },
  plots: [
    { type: 'band', a: 'upper', b: 'lower', color: 6, opacity: 0.06 },
    { key: 'upper', type: 'line', color: 6 },
    { key: 'lower', type: 'line', color: 6 },
  ],
  calc({ data, inputs, out, from, n }) {
    math.highest(data.high, inputs.length, out.upper, from, n);
    math.lowest(data.low, inputs.length, out.lower, from, n);
  },
});
```

`calc` fills `out[key][from..n-1]`. Everything before `from` still holds the previous results, so recursive indicators
(EMA, SAR, …) can read them and continue.
Plot types are `line` / `histogram` / `dots` / `band` / `cloud` / `custom`. A numeric color is an index into the theme's
categorical palette; `'up'`, `'down'` and `'accent'` are role colors.
`custom` plots implement `draw(view, ctx, self)` themselves and suit things whose shape depends on the visible range
(the volume profile, bubbles and heatmap are built this way — see [src/indicators/volume.js](../src/indicators/volume.js)).
Values the host computed itself (a benchmark, a forecast band, a series that is not derived from the bars) go through an input
of any type, e.g. `inputs: { values: { type: 'data', default: null, inTitle: false } }`: `chart.updateIndicator(ind, { values })`
recalculates, and `calc` copies the values into `out[key]`. A `custom` plot with a `key` and `range: true` takes part in the
price range, so a shaded band can be autoscaled to.
A line's color, width, dash and axis label can be set per instance: `chart.addIndicator('sma', { length: 25 }, { value: { color: '#c60', width: 1, dash: [5, 4], axisLabel: false } })`
(the keys are the plots' `key`s; `chart.updateIndicator(ind, inputs, styles)` changes them later).
A definition whose plots depend on its inputs gives `specialize(inputs)`, which returns the definition for those
inputs; the chart calls it when the indicator is added and whenever its inputs change, and moves the indicator between
the price pane and a pane of its own when `overlay` changes (the `formula` indicator is built this way — see
[src/indicators/formula.js](../src/indicators/formula.js)).
Every field of a definition is documented at the top of [src/indicators/Indicator.js](../src/indicators/Indicator.js).

### Chart types

Extend `Series` and implement `draw(view)`. With the primitives in [src/core/plots.js](../src/core/plots.js)
(`strokeLine`, `fillArea`, `fillBand`, `drawColumns`, …), thinning at dense zoom levels is handled for you.

```js
import { Series, seriesTypes, plots } from './src/index.js';

class DotSeries extends Series {
  static id = 'dots';
  static label = 'Dots';
  draw(v) {
    plots.drawDots(v, this.data.close, this.data.length, v.theme.accent, 2);
  }
}
seriesTypes.register(DotSeries);
```

A type with `static orderflow = true` draws from `chart.orderflow`, and the chart widget loads the feed's order flow while
it is shown; `static maxSpacing` lets bars grow wider than 80 px.

`static settings` lets a type describe what a user may set, by option name: `{ type: 'select', label, options: [[id, label], …] }`,
`{ type: 'int' | 'float', label, min, max, step }` or `{ type: 'bool', label }`. The chart widget shows them in a dialog and
keeps them per type (see `FootprintSeries` and `LiquiditySeries`). A series or an indicator definition may also implement
`handleAt(x, y, size)` (the indicator's takes `{ x, y, width, height }` and the instance), returning
`{ cursor, move(x, y), reset?() }` when something of it can be dragged at that point of its pane, as the book of the
heatmap and the volume profile can; `chart.handleAt(pane, x, y)` asks them.

### Drawing tools

Give the number of points, how to draw, and how to hit-test. Points are stored as time and price, so drawings stay in place
when the timeframe changes. Every change to the drawings can be taken back: `chart.drawings.undo()` / `redo()`
(Ctrl+Z / Ctrl+Shift+Z; `canUndo` and `canRedo` say whether there is anything to).

```js
import { drawingTools, distToSegment } from './src/index.js';

drawingTools.register({
  id: 'segment',
  label: 'Segment',
  icon: 'M5 18L19 6',                  // a 24×24 SVG path
  points: 2,
  draw(ctx, p) { ctx.beginPath(); ctx.moveTo(p[0].x, p[0].y); ctx.lineTo(p[1].x, p[1].y); ctx.stroke(); },
  hit: (p, x, y) => distToSegment(x, y, p[0].x, p[0].y, p[1].x, p[1].y) < 6,
});
```

### Translations

Source strings are English and pass through `t()` when displayed. A translation is a dictionary keyed by the English text.

```js
import { addMessages, setLocale, t } from './src/index.js';

addMessages('ja', { 'Donchian Channel': 'ドンチャン・チャネル' });
setLocale('ja');
chart.refreshLocale();                         // rebuilds the legend and axis labels
t('{n} drawings removed', { n: 3 });           // → '3 件の描画を削除しました'
```

### Connecting data

The chart knows nothing about where data comes from. Provide an object shaped like the demo feed in
[src/data/feed.js](../src/data/feed.js) — `symbols`, `symbol(id)`, `timeframes(id)`, `history(id, tf)` and
`subscribe(id, tf, onBar, history)` — and pass it to `setFeed()` to switch to real data.
Three more methods are optional: `older(id, tf, before, count)` serves history in pages as the user scrolls back, and
`replaySources(id, tf)` returns the finest data there is (coarse old bars first, ticks last) so that a replay runs tick by
tick; without it the widget replays the bars it has. `orderFlow(id)` returns `{ trades, book, tickSize }` (see
[Order flow](#order-flow)) for the footprint and the liquidity heatmap. The `Feed` type in [src/index.d.ts](../src/index.d.ts) spells it out.

## Built for millions of points

The work per frame scales with the width of the screen, not with the number of bars.

| Mechanism | Role |
|---|---|
| Columnar `BarData` | Every column is a `Float64Array`. Ticks share one array for O/H/L/C, so they cost one price column |
| `MinMaxIndex` (LOD) | A pyramid of min / max over blocks of 16, 256, … bars. Used for range queries and for drawing when thousands of bars fall on one pixel |
| Resumable indicator math | `calc` only computes the changed range `[from, n)`, so a live tick costs constant time |
| Batched updates | `chart.update()` / `append()` only mark data dirty. Recalculation and drawing happen once, in the next frame |
| Two canvases | The crosshair and drawings live on their own layer, so moving the mouse never redraws the series |

### Benchmark

[bench.html](../bench.html) ([live](https://frost-study.github.io/kiseki/bench.html)) times the chart in your own browser, and
`node tools/bench.mjs` runs the same page in headless Chrome and prints this table. Each frame is a real animation frame; the
figure is the main-thread time from the start of the chart's frame to the end of drawing the series layer, in ms
(median / 95th percentile over 90 frames). **Zoomed out** shows every point at once, **panning** moves a 150-bar view every
frame, and **live tick** changes the last bar (the indicators update incrementally). **Load** is `setData` plus the first frame.

| Data | Points | Load (ms) | Zoomed out | Panning | Live tick |
|---|--:|--:|--:|--:|--:|
| Bars + volume + EMA | 10,000 | 3.5 | 2.0 / 3.2 | 0.6 / 0.9 | 0.7 / 0.9 |
| Bars + volume + EMA | 100,000 | 7.3 | 2.0 / 2.3 | 0.7 / 0.8 | 0.6 / 0.8 |
| Bars + volume + EMA | 1,000,000 | 32.3 | 1.9 / 2.7 | 0.2 / 0.5 | 0.5 / 0.8 |
| Bars + volume + EMA | 3,000,000 | 105 | 3.2 / 3.5 | 0.6 / 0.9 | 0.8 / 1.0 |
| Ticks (line) | 1,000,000 | 21.5 | 1.0 / 1.3 | 0.4 / 0.5 | 0.4 / 0.6 |
| Ticks (line) | 3,000,000 | 38.3 | 1.5 / 1.7 | 0.4 / 0.6 | 0.5 / 0.6 |
| Ticks (line) | 10,000,000 | 127 | 1.1 / 1.4 | 0.5 / 0.6 | 0.6 / 0.6 |

Headless Chrome 159 on an Apple M4 (10 cores), chart about 1090 × 420 CSS px at device pixel ratio 2.
Only loading grows with the data; a frame costs about the same at ten thousand points as at ten million.
The time the GPU spends rasterizing is not on this clock, and a visible window can differ from headless, so read the numbers
as a shape rather than a promise. In the demo, add `?ticks=3000000` to the URL to change how many ticks are synthesized.

### Compared with other libraries

`node tools/compare.mjs` gives Kiseki and four other open-source libraries the same synthetic data, the same box and the
same steps, one after another in headless Chrome, and prints these tables. A figure is the main-thread time one step costs
in ms (median / 95th percentile): the library's own call, the microtasks it leaves behind and every animation-frame callback
that runs before the next step. **Load** is the call that sets the data plus the first frame, **zoomed out** shows every
point and shifts the view by one bar a frame, **panning** moves a 150-bar view, **live tick** changes the last bar.
Every library draws only the series (no volume, no indicators), with animation and interaction off.

**Candles, 100,000 points**

| Library | Load (ms) | Zoomed out | Panning | Live tick |
|---|--:|--:|--:|--:|
| Kiseki | 5.5 | 0.6 / 1.3 | 0.6 / 0.9 | 0.8 / 1.1 |
| Lightweight Charts 5.3.0 | 87.3 | 1.3 / 1.6 | 1.4 / 2.0 | 17.1 / 25.2 |
| KLineChart 10.1.1 | 169 | — | 0.6 / 2.5 | 1.5 / 2.3 |
| Apache ECharts 6.1.0 | 72.3 | 4.5 / 5.6 | 2.9 / 4.4 | 26.7 / 39.4 |

**Candles, 1,000,000 points**

| Library | Load (ms) | Zoomed out | Panning | Live tick |
|---|--:|--:|--:|--:|
| Kiseki | 29.5 | 1.8 / 2.3 | 0.7 / 1.0 | 0.8 / 1.1 |
| Lightweight Charts 5.3.0 | 540 | 2.5 / 3.3 | 1.9 / 2.6 | 196 / 342 |
| KLineChart 10.1.1 | 1770 | — | 0.8 / 2.6 | 1.0 / 2.7 |
| Apache ECharts 6.1.0 | 277 | 10.1 / 11.6 | 3.8 / 5.8 | 282 / 405 |

**Line, 1,000,000 points**

| Library | Load (ms) | Zoomed out | Panning | Live tick |
|---|--:|--:|--:|--:|
| Kiseki | 30.4 | 0.9 / 1.5 | 0.7 / 1.0 | 0.5 / 0.7 |
| Lightweight Charts 5.3.0 | 494 | 1.0 / 1.3 | 1.1 / 1.6 | 145 / 252 |
| Apache ECharts 6.1.0 | 217 | 11.9 / 13.6 | 3.6 / 4.5 | 190 / 209 |
| uPlot 1.6.32 | 12.3 | 7.4 / 8.0 | 0.5 / 0.6 | 0.2 / 0.5 |

Same machine and browser as above (chart 1086 × 418 CSS px). A dash: KLineChart draws a bar at least one pixel wide, so it
shows at most about a thousand bars at once. uPlot loads a line faster and updates it faster; it has no candlesticks.
Read the tables as orders of magnitude, on one machine, for one way of using each library (the one its documentation shows
for a large series; see [tools/compare/compare.js](../tools/compare/compare.js)), and run them yourself before relying on them.
The comparison is the only thing in this repository that runs code from elsewhere: it fetches the other libraries from the
jsDelivr CDN at those pinned versions, checked against a hash, when it is run. Nothing of them is kept, and the page is not
part of the published site.

Memory is roughly 8 bytes × (3 + number of indicator buffers) per point, so several indicators on top of millions of points
can reach the browser's limits (a tab with 3 million points and five indicators, including Bollinger Bands and MACD, ran out of memory).

## Design

The look is "paper and ink", tuned to stay comfortable over long sessions. Colors, fonts and line treatment live in
[src/core/theme.js](../src/core/theme.js) and [src/widgets/styles.js](../src/widgets/styles.js).

- **Chrome never outweighs data** — rules are faint 1px lines; vertical rules are clear only at major boundaries such as dates
- **Moderate saturation and contrast** — text is a dark ink tone rather than pure black; up / down are a calm vermilion and indigo
- **One accent color** — selection is shown by inverting light and dark or by an underline. No gradients, no blinking,
  and shadows only, faintly, under floating surfaces such as menus
- **Vermilion and indigo candles** — easier to tell apart under color-vision deficiencies than red / green (which is still available)
- **Indicator colors** — the palette order was validated so that neighbouring colors stay distinguishable regardless of
  color vision and keep at least 3:1 contrast with the background
- **Single-hue heatmap** — rainbow scales make order hard to read, so volume is shown as one hue getting darker
- **The order book's heatmap** — a book spans far more than traded volume, so its default scale moves through a few hues to
  separate the levels, but its lightness only ever rises (on Ink) or falls (on Paper), so the order still reads in grey and
  under color-vision deficiencies; the single-hue scale is one option away
- **System sans-serif for text, monospaced digits** — columns line up and prices are easy to scan

## Controls

| Input | Action |
|---|---|
| Drag | Pan (keeps gliding when released) |
| Wheel / pinch | Zoom around the cursor |
| Drag the price or time axis | Rescale (double-click to reset) |
| Drag a pane border | Resize the panes (double-click to make them even again) |
| Drag the outer edge of a volume profile, or the book of the liquidity heatmap | Make it wider or narrower (double-click to reset) |
| Drag the top edge of the strategy tester, or the left edge of the Claude panel | Resize it (arrow keys when focused; double-click to reset) |
| Drag a dialog's title bar | Move it aside, and the page behind is no longer dimmed, so a setting can be watched taking effect (double-click the title to put it back) |
| ← → / ↑ ↓ / Home / End | Pan / zoom / oldest / latest |
| Esc / Delete | Cancel drawing / remove the selected drawing |
| Ctrl+Z / Ctrl+Shift+Z | Undo / redo a change to the drawings |
| Drag a draggable price line | Move it (snaps to the tick size) |
| Replay: click a bar | Start the replay there |
| Replay: Space / `.` / `,` | Play or pause / one bar forward / one bar back |
| Practice: drag the stop or the target line | Move it; stepping the replay back takes back the trades made since |
| Strategy tester: click a trade (or Enter on its row) | Show that trade on the chart |
| Point at / tap a trade marker | Exact price, time and result |
| Point at / tap a bar marker | `marker:hover` / `marker:click` for the host |

## Project layout

```
src/
  core/        Chart, scales, LOD, drawing primitives, interaction, themes, i18n
  series/      chart types
  indicators/  indicator runtime, math helpers, built-in definitions
  drawings/    drawing tools
  trades/      trade markers (entries and exits at their exact time and price)
  markers/     markers on bars (pins, dividends, events)
  orderflow/   trades with their side and the order book over time; footprint and depth grid calculations
  replay/      the past as it was: the replay engine and the player that drives a chart with it
  formula/     the formula language: parser, typed graph, one loop per kind of node
  backtest/    the simulated broker, the backtest runner, statistics, strategies, rules as formulas, trading practice
  figures/     charts that are not bar-indexed time series (sparkline, plots composed from marks)
  data/        timeframe aggregation, synthetic data, CSV
  widgets/     embeddable widgets (full chart, summary, price card, price ribbon, heatmap)
  assistant/   the Claude panel of the demo page and the chart tools it runs
  ui/          entry points of the demo page, the widget gallery and the benchmark
embed.js       entry point for embedding (loading it registers the <kiseki-…> tags)
embed.html     page for iframe embedding
bench.html     benchmark page
examples/      plugin examples, an example host page, a trade marker example, a backtest in a page, a page on the
               single-file build
docs/          this specification and the screenshots
test/          unit tests
tools/         dev server (with the Claude bridge and its MCP server), the single-file bundler, screenshot and
               benchmark runners, the comparison with other libraries, the in-browser randomized stress test
dist/          single-file builds, made by `npm run build` (not in the repository)
```

## Testing

- `npm test` runs the unit tests. Besides the LOD index, scales, aggregation, CSV parsing and trade marker placement, they
  check for every indicator that bar-by-bar incremental results equal a full recalculation, and that values match
  independently written naive implementations. For the replay they check that it never looks ahead, that seeking and
  stepping agree, and that it ends on exactly what `resample()` gives; for time zones, the days on which the clocks change.
  For order flow they check footprint sums, rows that keep their prices, diagonal and stacked imbalances, the book grid's
  averages, that nothing from after a replay's horizon is shown, and that the demo's trades and book agree with each other
  (the best bid and ask always around the last trade).
  For formulas they check every function against a naive implementation, and, over random formulas, that appended
  bars never change earlier results and that bar-by-bar updates equal a full computation. For the broker they check each
  fill rule on hand-computed price paths; for the backtest, that a run on data cut at a moment equals the full run up to
  that moment, on ticks, bars and mixed sources, and that the equity equals the capital plus every trade. For trading
  practice they check that an order never fills on a row already seen and that the account is the same by any path.
  The type definitions and the single-file builds are checked against what the modules really export.
- **Randomized stress test** — with the demo page open, run
  `(await import('/tools/fuzz.browser.js')).run({ steps: 500, seed: 1 })` in the console. It calls the public API in random order
  with extreme values and looks for exceptions and inconsistent state. Auto-saving is paused while it runs; reload afterwards.
