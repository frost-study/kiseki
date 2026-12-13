# Kiseki Chart

**Market charts that stay smooth at ten million points, with no dependencies and no build step.**

Kiseki is a canvas charting engine and five embeddable widgets, written as plain ES modules. Candlesticks, lines and raw
ticks all go through the same machinery, a replay shows the past exactly as it stood, and every chart type, indicator and
drawing tool in the demo is a plugin you could have written yourself. On top of that replay sit a strategy tester and a
practice account, so a trading idea can be typed as a formula, tested on the past and traded by hand, all without a way
to peek at what came next.

**[Open the live demo](https://frost-study.github.io/kiseki/)** ·
[Widget gallery](https://frost-study.github.io/kiseki/widgets.html) ·
[Benchmark in your browser](https://frost-study.github.io/kiseki/bench.html) ·
[Specification](docs/specification.md)

[![The full chart: candles, Bollinger Bands, an EMA, volume, MACD and drawings](docs/chart.png)](https://frost-study.github.io/kiseki/)

## Try it in one paste

Save this as an HTML file and open it. It is the whole chart above: timeframes, chart types, indicators, drawing tools,
replay and the strategy tester, running on synthetic data.

```html
<script type="module" src="https://frost-study.github.io/kiseki/dist/kiseki-embed.js"></script>

<kiseki-chart symbol="FABLE" timeframe="1h" style="height: 520px"></kiseki-chart>
```

Or run the demo from a clone. There is no `npm install`, because there is nothing to install:

```bash
git clone https://github.com/frost-study/kiseki.git
cd kiseki
npm run dev    # http://localhost:5177
```

## Why Kiseki

### A frame costs the same at ten thousand points as at ten million

The work per frame scales with the width of the screen, not with the amount of data. Main-thread time per frame, in ms
(median), measured in headless Chrome on an Apple M4:

| Data | Points | Load | Zoomed out to everything | Panning | Live tick |
|---|--:|--:|--:|--:|--:|
| Bars + volume + EMA | 10,000 | 3.5 | 2.0 | 0.6 | 0.7 |
| Bars + volume + EMA | 1,000,000 | 32.3 | 1.9 | 0.2 | 0.5 |
| Ticks (line) | 10,000,000 | 127 | 1.1 | 0.5 | 0.6 |

The same steps on the same one million candles, next to other open-source libraries:

| Library | Load | Zoomed out | Panning | Live tick |
|---|--:|--:|--:|--:|
| **Kiseki** | **29.5** | **1.8** | **0.7** | **0.8** |
| Lightweight Charts 5.3.0 | 540 | 2.5 | 1.9 | 196 |
| KLineChart 10.1.1 | 1770 | — | 0.8 | 1.0 |
| Apache ECharts 6.1.0 | 277 | 10.1 | 3.8 | 282 |

These are orders of magnitude on one machine, for one way of using each library, and not every case goes Kiseki's way:
uPlot loads and updates a plain line faster. The method, the 95th percentiles and the rest of the tables are in the
[specification](docs/specification.md#built-for-millions-of-points). Better still,
[time it in your own browser](https://frost-study.github.io/kiseki/bench.html).

### Nothing to install, nothing to build

`package.json` lists no dependencies and no devDependencies. The source runs in the browser as it is, so any static file
server can host it. The dev server, the test runner, the bundler and the screenshot tool need only Node. When you want a
single file, `npm run build` writes one for the widgets and one for the engine (about 200 kB gzipped, not minified, so it
still reads like the source).

### A replay that never looks ahead

Pick a moment and the chart ends there. Play on tick by tick at any speed, or step bar by bar, forward and back. The
forming bar has the open, high, low, close and volume it had at that moment, not the ones it ended with, and your own
trades appear when they happened. The tests check that seeking and stepping give the same bars and that nothing leaks
from the future, and the same engine drives the backtests below.

### Type an indicator, test a rule

![The strategy tester: a rule's trades on the chart, the equity below, the statistics and every trade](docs/tester.png)

An indicator can be a line of text: `ema(close, 20) - ema(close, 50)`, or `close > highest(high, 20)[1]` to shade the
bars where a condition holds. So can a trading rule. Press **Strategy**, write when to go long and when to leave, give
it a stop of two ATRs, and the rule is played over the whole past: every trade lands on the chart, the equity runs in a
pane of its own, and the table under it lists what each trade made.

What makes the numbers worth reading is where the fills come from. The strategy is shown a bar only once that bar has
closed, and its orders fill on the prices that came after, taken from the finest data there is: tick by tick where
there are ticks, so a stop and a target inside one bar are hit in the order they really were. A formula has no way to
reach a later bar (`close[-1]` is an error, not a feature), and the tests run strategies on data cut short at random
moments to check that nothing that happened up to a moment depends on what came after it.

The formula language is parsed by hand and never run as code, so a formula can come from a shared link, a saved layout
or an AI without being trusted. Strategies can also be written in JavaScript and registered like any other plugin:

```js
import { strategies, runBacktest } from './src/index.js';

strategies.register({
  id: 'inside-bar',
  name: 'Inside bar',
  inputs: { stop: { type: 'float', label: 'Stop (%)', default: 2 } },
  onBar(ctx) {                                    // once a bar has closed; nothing after it exists yet
    const { high, low } = ctx.data;
    const i = ctx.i;
    if (i < 1 || ctx.position.qty) return;
    const inside = high[i] < high[i - 1] && low[i] > low[i - 1];
    if (inside) ctx.buy({ attach: { stop: { percent: ctx.inputs.stop }, target: { percent: 2 * ctx.inputs.stop } } });
  },
});

const result = runBacktest({ sources: [ticks], timeframe: '15m', strategy: 'inside-bar', commission: 0.0005 });
result.stats.profitFactor;  result.trades;  result.equity;
```

### Practise on the past

![Trading practice on a replay: the position, its stop and its target as lines on the chart](docs/practice.png)

Start a replay, switch on **Practice**, and buy and sell against a simulated account while the past plays forward. An
order fills on the first price after you gave it, never on one you had already seen. The stop and the target are lines
you can drag. Step the replay back and the trades made after that moment are taken back with it, so a decision can be
tried again without knowing how it ended. When you leave, the same report as the tester's shows how the session went.

### Widgets that behave on someone else's page

![The widget gallery](docs/widgets.png)

A full chart, a summary, a price card, a price ribbon and a heatmap, each one tag. They render inside a Shadow DOM, so
the host's CSS and theirs cannot touch each other. They size with ordinary CSS, never take the wheel or a touch scroll
from the page, and stop moving when the OS asks for reduced motion. The heatmap is drawn on a canvas, yet every tile can
be reached by keyboard and is read out by a screen reader. The
[gallery](https://frost-study.github.io/kiseki/widgets.html) lets you change the settings and copy the code.

### Everything is a plugin

The built-in chart types, indicators and drawing tools are registered through the same small API that is open to you,
and the menus list the registries directly, so whatever you register shows up next to them. A Donchian channel, with its
settings dialog, legend and incremental live updates, is this much:

```js
import { indicators, math } from './src/index.js';

indicators.register({
  id: 'donchian',
  name: 'DC',
  title: 'Donchian Channel',
  overlay: true,                       // on the main pane (false gives it a pane of its own)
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

### Your trades, exactly where they happened

![Trade markers](docs/trades.png)

Entries and exits land on the bar that contains their time, at their exact price, with the result of each round trip.
The same list stays right on every timeframe, and price lines for a stop, a target or an alert can be dragged.

### Inside the bar: footprint and the order book

<img src="docs/footprint.png" alt="Footprint: bid × ask at every price of each 1-minute bar, imbalances in bold, the POC outlined" width="49%"> <img src="docs/liquidity.png" alt="Liquidity heatmap: resting orders over time, the best bid and ask, trades as bubbles" width="49%">

Give the chart trades with their side and snapshots of the order book, and two more chart types open up. The **footprint**
splits every bar into its prices, bid × ask, with diagonal imbalances in bold, stacked ones marked, the POC outlined and the
delta underneath. The **liquidity heatmap** shows where orders rested over time, with the best bid and ask and the trades
as bubbles on top. Every footprint number is printed in one unit, chosen to fit (`Unit ×100` in the legend), and the chart
type has a settings dialog. Both stay exact in a replay: nothing from after the cursor shows.

### Ask Claude, and watch it work the chart

On your own machine the demo has a Claude panel beside the chart. Ask in plain words: "switch to 4h and add Bollinger
Bands and MACD", "draw lines at the swing highs and lows of the last two weeks", "is the buying or the selling stronger in
this bar?", "test buying a break of the 20-bar high with a 2 ATR stop". Claude reads the bars, the indicators and the
order flow, works the chart the way you would, writes formulas and runs backtests, and looks at a picture of the chart
to check its work, while you watch. It runs through [Claude Code](https://code.claude.com), on your Claude
plan or with an API key, and it has no tools but the chart's. See [Asking Claude from the chart](docs/assistant.md).

## What is in the box

- **12 chart types**: candlestick, hollow candles, Heikin-Ashi, bars, high–low range, line, step line, area, baseline, columns,
  footprint, liquidity heatmap
- **16 timeframes**: raw ticks, tick bars, seconds, and 1 minute to monthly
- **17 indicators**: SMA, EMA, WMA, Bollinger Bands, VWAP, Ichimoku, Parabolic SAR, RSI, MACD, Stochastic, ATR, OBV,
  volume, volume profile, volume bubbles, a volume heatmap, and a formula of your own
- **Formulas**: a small expression language with 38 functions for indicators, conditions and trading rules, checked as
  you type and never run as code
- **Strategy tester**: rules written as formulas or strategies written in JavaScript, filled on the finest data, with
  commission, slippage, stops and targets, statistics, an equity curve and every trade on the chart
- **Trading practice** on a replay, against a simulated account
- **9 drawing tools** with undo and redo: trend line, ray, extended line, horizontal and vertical lines, rectangle,
  parallel channel, Fibonacci retracement, measure
- **Order flow**: trades with their side and the order book over time, behind the footprint and the liquidity heatmap
- **Replay**, **trade markers**, **draggable price lines**, **markers on bars**
- **Comparison** of symbols, rebased to where the view begins
- **Time zones**: any IANA zone, summer time included, with daily and longer bars cut by that zone's calendar
- **History on demand**: older bars are loaded as the view nears the first one
- **Figures** for what is not a time series: sparklines, plots composed from marks, donuts, treemaps
- Multiple panes, resized by dragging (so are the strategy tester, the Claude panel, a volume profile and the order book,
  and the heights are saved), log and percent scales, light and dark themes, three candle color schemes, CSV import by drag and drop,
  image export, automatic saving of settings and drawings
- **Type definitions** for the whole public API, and an **English and Japanese** UI
- **Claude** beside the chart in the local demo, working it on request

## Using it

### As tags

```html
<script type="module" src="https://your.host/embed.js"></script>

<kiseki-ribbon symbols="MYTH/USD,FABLE,AUR/JPY" target=".follow"></kiseki-ribbon>
<kiseki-price-card symbol="FABLE" range="1M" style="width: 320px"></kiseki-price-card>
<kiseki-chart class="follow" symbol="FABLE" timeframe="1h" style="height: 520px"></kiseki-chart>
```

Clicking a symbol in the ribbon switches the chart. Where scripts are not allowed, the same widgets work in an iframe.
[All five tags and their attributes](docs/specification.md#embedding-in-a-web-page)

### From JavaScript

```js
import { Chart, BarData } from './src/index.js';

const chart = new Chart(document.getElementById('chart'), { theme: 'light', type: 'candlestick' });
chart.setSymbol({ name: 'DEMO', precision: 2 }, '1h');
chart.setData(BarData.from([
  { time: 1764000000000, open: 100, high: 104, low: 99, close: 103, volume: 1200 },
  // …
]));

chart.addIndicator('sma', { length: 20 });
chart.addIndicator('rsi');

// Live: overwrites the latest bar when `time` matches, appends when it is newer
chart.update({ time, open, high, low, close, volume });
```

[The engine's API](docs/specification.md#using-the-engine-directly)

### With your own data

The chart knows nothing about where data comes from. The engine takes whatever you pass to `setData` and `update`; the
widgets read from a feed, a small object (a list of symbols and four methods) that you hand to `setFeed()`.
[Connecting data](docs/specification.md#connecting-data)

### Getting the files

Kiseki is not published to npm. Copy `embed.js` and `src/` to your server, or run `npm run build` and take the two files in
`dist/`. The demo site serves those builds too, which is what the one-paste example above loads; that is fine for trying
it out, but host your own copy for anything you rely on.

## Documentation

The [specification](docs/specification.md) covers everything in detail:

| | |
|---|---|
| [Embedding in a web page](docs/specification.md#embedding-in-a-web-page) | The five widgets, their attributes, linking, iframes, the single-file build and the types |
| [Using the engine directly](docs/specification.md#using-the-engine-directly) | `Chart`, replay, history on demand, comparison, time zones, trade markers, price lines, markers, order flow |
| [Formulas](docs/specification.md#formulas) | The expression language: syntax, the series and functions, how it is kept safe |
| [Backtesting](docs/specification.md#backtesting) | The broker's fill rules, strategies, rules as formulas, the statistics, trading practice on a replay |
| [Figures](docs/specification.md#figures) | Sparklines, composed plots, donuts and treemaps |
| [Extending](docs/specification.md#extending) | Indicators, chart types, drawing tools, strategies, translations, data feeds |
| [Built for millions of points](docs/specification.md#built-for-millions-of-points) | How it stays fast, the benchmark and the comparison with other libraries |
| [Design](docs/specification.md#design) | The "paper and ink" look and the reasons behind the colors |
| [Controls](docs/specification.md#controls) | Mouse, touch and keyboard |
| [Project layout](docs/specification.md#project-layout) and [testing](docs/specification.md#testing) | Where things are and how they are checked |
| [Asking Claude from the chart](docs/assistant.md) | Setting it up with a Claude plan or an API key, what Claude can do on the chart, how it works and how it is kept local |

Working pages are in [examples/](examples/): [plugins](examples/plugins.js), [a backtest in a page](examples/backtest.html),
[trade markers](examples/trades.html),
[figures](examples/figures.html), [widgets on a hostile page](examples/embed-host.html) and
[the single-file build](examples/single-file.html).

All data in the demo is synthetic: the symbols are fictional and unrelated to any real market.

## License

[MIT](LICENSE)
