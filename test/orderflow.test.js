import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BarData } from '../src/core/BarData.js';
import { seriesTypes } from '../src/core/Registry.js';
import { resolveTheme } from '../src/core/theme.js';
import { DemoFeed } from '../src/data/feed.js';
import { SideRule, activeStart } from '../src/data/orderflow-sim.js';
import { resample, timeframeById } from '../src/data/timeframes.js';
import { OrderBook } from '../src/orderflow/OrderBook.js';
import { OrderFlow } from '../src/orderflow/OrderFlow.js';
import { TradeTape, sideOf } from '../src/orderflow/TradeTape.js';
import { BUY_IMBALANCE, SELL_IMBALANCE, UNIT_EXPONENTS, autoUnitExponent, computeFootprint, findImbalances, formatInUnit, niceTicks, rowPrice, rowSpan, sizeDecimals, stackedImbalances, unitExponent, unitLabel } from '../src/orderflow/footprint.js';
import { cellQuantile, computeDepthGrid, heatColors, luminance } from '../src/orderflow/heatmap.js';
import { ReplayPlayer } from '../src/replay/ReplayPlayer.js';
import '../src/series/builtins.js';
import '../src/series/orderflow.js';

const MIN = 60_000;
const T0 = Date.UTC(2026, 0, 5, 9);

/* ───────────── Trades ───────────── */

test('TradeTape: an explicit side wins; otherwise the tick rule (up buys, down sells, unchanged keeps the side)', () => {
  const tape = new TradeTape(2); // grows past its capacity
  tape.push(1, 100, 1); // the first trade of all: a buy
  tape.push(2, 101, 1); // up
  tape.push(3, 101, 1); // unchanged
  tape.push(4, 100, 2); // down
  tape.push(5, 100, 1); // unchanged
  tape.push(6, 100, 1, 'buy');
  tape.push(7, 100, 1); // unchanged: the side of the trade before
  tape.push(8, 99, -3, 'ask'); // a negative size counts as none
  assert.equal(tape.length, 8);
  assert.deepEqual(Array.from(tape.side.subarray(0, tape.length)), [1, 1, 1, -1, -1, 1, 1, 1]);
  assert.equal(tape.size[7], 0);
  assert.deepEqual(tape.trade(3), { time: 4, price: 100, size: 2, side: 'sell' });
  assert.equal(tape.lastTime, 8);
  assert.ok(Number.isNaN(new TradeTape().lastTime));
});

test('sideOf: the spellings of a side', () => {
  for (const s of [1, 'buy', 'ask', 'b', 'B', 7]) assert.equal(sideOf(s), 1, String(s));
  for (const s of [-1, 'sell', 'bid', 's', 'S', -0.5]) assert.equal(sideOf(s), -1, String(s));
  for (const s of [0, undefined, null, 'long', NaN]) assert.equal(sideOf(s), 0, String(s));
});

test('TradeTape: from objects and from ticks, lowerBound and slice', () => {
  const tape = TradeTape.from([
    { time: 10, price: 5, qty: 2, side: 'sell' },
    { time: 10, price: 5, volume: 3 }, // keeps the side before
    { time: 20, price: 6, size: 1 },
  ]);
  assert.deepEqual(Array.from(tape.size.subarray(0, 3)), [2, 3, 1]);
  assert.deepEqual(Array.from(tape.side.subarray(0, 3)), [-1, -1, 1]);
  assert.equal(tape.lowerBound(10), 0);
  assert.equal(tape.lowerBound(11), 2);
  assert.equal(tape.lowerBound(99), 3);
  const part = tape.slice(1);
  assert.equal(part.length, 2);
  assert.deepEqual(part.trade(0), { time: 10, price: 5, size: 3, side: 'sell' });

  const ticks = BarData.ticks();
  [10, 11, 11, 9].forEach((p, i) => ticks.push(i * 1000, p, p, p, p, 1));
  assert.deepEqual(Array.from(TradeTape.fromTicks(ticks).side.subarray(0, 4)), [1, 1, 1, -1]);
  assert.deepEqual(Array.from(TradeTape.fromTicks(ticks, 1, 3, [0, -1, 1, 0]).side.subarray(0, 2)), [-1, 1]);
});

/* ───────────── Footprint ───────────── */

const TRADES = [
  // price, size, side
  [100.0, 2, 'buy'],
  [100.0, 1, 'sell'],
  [100.5, 3, 'buy'],
  [99.5, 4, 'sell'],
  [100.5, 1, 'sell'],
  [99.5, 1, 'buy'],
];
const tapeOf = (rows, t = 0) => TradeTape.from(rows.map(([price, size, side], j) => ({ time: t + j, price, size, side })));

test('computeFootprint: bid (sells) and ask (buys) per price, totals, POC and unfinished auctions', () => {
  const fp = computeFootprint(tapeOf(TRADES), 0, 6, 0.5);
  assert.equal(fp.row0, 199); // 99.5 / 0.5
  assert.equal(fp.rows, 3);
  assert.deepEqual(Array.from(fp.bid), [4, 1, 1]);
  assert.deepEqual(Array.from(fp.ask), [1, 2, 3]);
  assert.deepEqual([fp.buy, fp.sell, fp.volume, fp.delta, fp.trades], [6, 6, 12, 0, 6]);
  assert.ok(Math.abs(fp.vwap - 1199.5 / 12) < 1e-9);
  assert.equal(fp.poc, 0); // 99.5 traded 5
  assert.equal(fp.unfinishedHigh, true); // both sides traded at the high
  assert.equal(fp.unfinishedLow, true);
  assert.equal(computeFootprint(tapeOf(TRADES), 0, 3, 0.5).unfinishedLow, true); // 100.0: 2 bought, 1 sold
  assert.equal(computeFootprint(tapeOf(TRADES), 0, 3, 0.5).unfinishedHigh, false); // 100.5: only bought
  assert.equal(computeFootprint(tapeOf(TRADES), 3, 3, 0.5), null);
  assert.equal(computeFootprint(tapeOf(TRADES), 0, 6, 0.5, 1, { maxRows: 2 }), null);
});

test('computeFootprint: rows of k ticks stay on the same prices whatever the bar holds', () => {
  const fp = computeFootprint(tapeOf(TRADES), 0, 6, 0.5, 2);
  assert.equal(fp.row0, 100);
  assert.deepEqual(Array.from(fp.bid), [5, 1]); // 99.5 and 100.0 share a row
  assert.deepEqual(Array.from(fp.ask), [3, 3]);
  assert.deepEqual(rowSpan(100, 2, 0.5), [99.25, 100.25]);
  // a bar that only traded 100.5 lands in the row above, not in a row of its own
  assert.equal(computeFootprint(tapeOf([[100.5, 1, 'buy']]), 0, 1, 0.5, 2).row0, 101);
  // odd k: rows centred on multiples of k ticks
  const five = computeFootprint(tapeOf([[98, 1, 'buy'], [102, 1, 'buy'], [103, 1, 'sell']]), 0, 3, 1, 5);
  assert.deepEqual([five.row0, five.rows], [20, 2]);
  assert.deepEqual(Array.from(five.ask), [2, 0]);
  assert.deepEqual(rowSpan(20, 5, 1), [97.5, 102.5]);
  assert.equal(rowPrice(20, 5, 1), 100);
  // rows tile the price line without gaps or overlaps
  for (const k of [1, 2, 4, 5, 10]) {
    for (let r = -3; r < 3; r++) assert.equal(rowSpan(r, k, 0.25)[1], rowSpan(r + 1, k, 0.25)[0], `k ${k} row ${r}`);
  }
});

test('findImbalances: diagonal, with a minimum, a missing partner counts, the edges do not', () => {
  const bid = [0, 10, 30, 40];
  const ask = [5, 31, 9, 1];
  // row 1: 31 bought ≥ 3 × 0 sold below · row 2: 30 sold ≥ 3 × 1 bought above
  // row 0 buying has no row below, row 3 selling no row above
  assert.deepEqual(Array.from(findImbalances(bid, ask)), [0, BUY_IMBALANCE, SELL_IMBALANCE, 0]);
  assert.deepEqual(Array.from(findImbalances(bid, ask, { min: 32 })), [0, 0, 0, 0]);
  assert.deepEqual(Array.from(findImbalances(bid, ask, { ratio: 40 })), [0, BUY_IMBALANCE, 0, 0]); // 30 < 40 × 1
  assert.deepEqual(Array.from(findImbalances([0, 0], [0, 0])), [0, 0]); // nothing traded: nothing to say
  assert.deepEqual(Array.from(findImbalances([], [])), []);
});

test('stackedImbalances: runs of at least `count` rows on one side', () => {
  const B = BUY_IMBALANCE;
  const S = SELL_IMBALANCE;
  assert.deepEqual(stackedImbalances(Uint8Array.from([B, B, B, 0, S, S, S, S, B, B])), [
    { side: 'buy', from: 0, to: 2 },
    { side: 'sell', from: 4, to: 7 },
  ]);
  assert.deepEqual(stackedImbalances(Uint8Array.from([B, B, B, 0, S, S, S, S, B, B]), 2).at(-1), { side: 'buy', from: 8, to: 9 });
  assert.deepEqual(stackedImbalances(Uint8Array.from([B | S, B | S, B | S])), [
    { side: 'buy', from: 0, to: 2 },
    { side: 'sell', from: 0, to: 2 },
  ]);
  assert.deepEqual(stackedImbalances(new Uint8Array(0)), []);
});

test('niceTicks: 1, 2, 5, 10, 20, 25, 50, 100, …', () => {
  const pairs = [[0, 1], [1, 1], [1.5, 2], [3, 5], [6, 10], [11, 20], [21, 25], [26, 50], [51, 100], [101, 200], [201, 250]];
  for (const [n, k] of pairs) assert.equal(niceTicks(n), k, String(n));
});

/* ───────────── Book ───────────── */

test('OrderBook: snapshots, best prices, the one in effect, replacing and ignoring', () => {
  const book = new OrderBook(1);
  assert.equal(book.push(1000, [[99, 5], [98, 7], [97, 0]], [[101, 4], { price: 102, size: 6 }]), 0);
  assert.equal(book.bidCount[0], 2); // the empty level is left out
  assert.deepEqual([book.bestBid[0], book.bestAsk[0]], [99, 101]);
  assert.equal(book.push(2000, [[100, 3]], [[101, 2]]), 1);
  assert.equal(book.push(2000, [[99.5, 1]], [[100.5, 1]]), 1); // same time: replaces
  assert.equal(book.push(1500, [[1, 1]], []), -1); // older: ignored
  assert.equal(book.length, 2);
  assert.equal(book.levels, 6);
  assert.deepEqual([book.bestBid[1], book.bestAsk[1]], [99.5, 100.5]);
  assert.deepEqual([999, 1000, 1999, 2000, 1e12].map((t) => book.at(t)), [-1, 0, 0, 1, 1]);
  assert.deepEqual(book.snapshot(0), { time: 1000, bids: [[99, 5], [98, 7]], asks: [[101, 4], [102, 6]] });
  assert.equal(book.snapshot(5), null);
  assert.equal(book.levelStep, 1); // the latest snapshot has one level a side; the one before is 1 apart
  book.push(3000, [[99.75, 1], [99.5, 1]], [[100, 1], [100.25, 1]]);
  assert.equal(book.levelStep, 0.25);
  assert.equal(book.lastTime, 3000);

  const empty = OrderBook.from([{ time: 5, bids: [], asks: [] }]);
  assert.ok(Number.isNaN(empty.bestBid[0]) && Number.isNaN(empty.bestAsk[0]));
  assert.equal(empty.levelStep, 0);
  // many snapshots with many levels: storage grows and keeps what was there
  const big = new OrderBook(2);
  for (let k = 0; k < 300; k++) big.push(k, Array.from({ length: 30 }, (_, j) => [100 - j, k + 1]), [[101, 1]]);
  assert.deepEqual(big.snapshot(7).bids[29], [71, 8]);
});

/* ───────────── Heatmap ───────────── */

function minuteBars(n, t0 = 0) {
  const d = new BarData();
  for (let i = 0; i < n; i++) d.push(t0 + i * MIN, 100, 101, 99, 100, 1);
  return d;
}

test('computeDepthGrid: a column averages the book across its time; the forming one holds the latest book', () => {
  const book = OrderBook.from([
    { time: 0, bids: [[99, 10]], asks: [[101, 20]] },
    { time: 30_000, bids: [[99, 30]], asks: [[101, 20]] },
  ]);
  const bars = minuteBars(3);
  const g = computeDepthGrid(book, bars, 0, 2, 1, 1, { samples: 2 });
  assert.deepEqual([g.cols, g.rows, g.row0, g.col0], [3, 3, 99, 0]);
  assert.deepEqual(Array.from(g.cells), [20, 0, 20, 30, 0, 20, 30, 0, 20]); // column 0: half of each snapshot
  assert.equal(g.max, 30);
  assert.deepEqual(Array.from(g.bid), [99, 99, 99]);
  assert.deepEqual(Array.from(g.ask), [101, 101, 101]);
  assert.deepEqual(Array.from(g.last), [1, 1, 1]);
  // two bars a column
  const two = computeDepthGrid(book, bars, 0, 2, 2, 1, { samples: 4 });
  assert.deepEqual([two.cols, two.col0], [2, 0]);
  assert.equal(two.cells[0], (10 + 30 * 3) / 4); // four moments across both bars: one before the change
  // a price window and a coarser step
  const cut = computeDepthGrid(book, bars, 0, 2, 1, 2, { lo: 98, hi: 100 });
  assert.deepEqual([cut.row0, cut.rows], [49, 2]); // rows centred on 98 and 100; 101 falls in the row above, left out
  assert.deepEqual(Array.from(cut.cells.subarray(0, 2)), [0, 20]); // 99 is in the 100 row: three moments of 10, three of 30
  assert.equal(computeDepthGrid(book, bars, 0, 2, 1, 1, { maxRows: 1 }).step, 2);
  assert.equal(computeDepthGrid(new OrderBook(), bars, 0, 2, 1, 1), null);
});

test('computeDepthGrid: nothing at or after `until`, and a stale book stops counting', () => {
  const book = OrderBook.from([
    { time: 0, bids: [[99, 10]], asks: [[101, 20]] },
    { time: 30_000, bids: [[99, 30]], asks: [[101, 20]] },
  ]);
  const bars = minuteBars(3);
  const g = computeDepthGrid(book, bars, 0, 2, 1, 1, { samples: 2, until: 30_000 });
  assert.deepEqual(Array.from(g.cells.subarray(0, 3)), [10, 0, 20]); // the second snapshot has not happened yet
  assert.ok(Number.isNaN(g.bid[1]) && Number.isNaN(g.bid[2]));
  const stale = computeDepthGrid(book, bars, 0, 2, 1, 1, { stale: 10_000 });
  assert.ok(Number.isNaN(stale.bid[2]), 'a minute and a half after the last snapshot');
  assert.equal(stale.bid[0], 99);
});

test('cellQuantile: a high quantile of the cells that are not empty', () => {
  const cells = new Float32Array(200);
  for (let j = 0; j < 100; j++) cells[2 * j] = j + 1; // 1 … 100, and as many empty cells
  assert.equal(cellQuantile(cells, 0.5), 51);
  assert.equal(cellQuantile(cells, 1), 100);
  assert.equal(cellQuantile(new Float32Array(4)), 0);
});

test('heatColors: lightness only rises (dark theme) or only falls (light theme), so more always reads as more', () => {
  for (const name of ['dark', 'light']) {
    const theme = resolveTheme(name);
    for (const palette of ['thermal', 'ink']) {
      const colors = heatColors(theme, palette, 32);
      assert.equal(colors.length, 32);
      const lum = colors.map(luminance);
      for (let j = 1; j < lum.length; j++) {
        if (name === 'dark') assert.ok(lum[j] >= lum[j - 1] - 1e-9, `${name} ${palette} ${j}`);
        else assert.ok(lum[j] <= lum[j - 1] + 1e-9, `${name} ${palette} ${j}`);
      }
      // the faintest color sits close to the background, the strongest far from it
      const bg = luminance(theme.bg);
      assert.ok(Math.abs(lum[0] - bg) < Math.abs(lum[31] - bg), `${name} ${palette}`);
    }
  }
});

/* ───────────── chart.orderflow ───────────── */

function flowChart(data) {
  const chart = { data, main: { precision: 1 }, invalidated: 0, events: [] };
  chart.invalidate = () => chart.invalidated++;
  chart.emit = (type) => chart.events.push(type);
  chart.orderflow = new OrderFlow(chart);
  return chart;
}

test('OrderFlow: a trade belongs to the bar whose time span holds it; the forming bar takes the rest', () => {
  const chart = flowChart(minuteBars(3, T0));
  const flow = chart.orderflow;
  assert.equal(flow.hasTrades, false);
  assert.deepEqual(flow.barTrades(0), [0, 0]);
  flow.set({
    trades: [
      { time: T0 - 1, price: 100, size: 9, side: 'buy' }, // before the first bar: no bar's
      { time: T0, price: 100, size: 1, side: 'buy' },
      { time: T0 + MIN - 1, price: 100.1, size: 2, side: 'sell' },
      { time: T0 + MIN, price: 100.2, size: 3, side: 'buy' },
      { time: T0 + 2 * MIN + 5, price: 100.2, size: 4, side: 'sell' },
      { time: T0 + 5 * MIN, price: 100.3, size: 5, side: 'buy' }, // later than the last bar's minute: still the forming bar's
    ],
  });
  assert.deepEqual(chart.events, ['orderflow']);
  assert.equal(flow.tickSize, 0.1); // from the precision
  assert.deepEqual([0, 1, 2].map((i) => flow.barTrades(i)), [[1, 3], [3, 4], [4, 6]]);
  assert.deepEqual(flow.summary(0), { buy: 1, sell: 2, volume: 3, delta: -1, vwap: (100 + 200.2) / 3, trades: 2 });
  assert.equal(flow.summary(2).volume, 9);
  assert.equal(flow.summaryOf(0, 1).volume, 6);
  const fp = flow.footprint(0);
  assert.deepEqual([fp.row0, fp.rows, fp.delta], [1000, 2, -1]);
  assert.equal(flow.footprint(0), fp, 'kept');
  assert.equal(flow.footprint(5), null);

  // the forming bar gets a trade: its footprint and summary are worked out again, the others are kept
  const before = flow.footprint(2);
  flow.addTrade({ time: T0 + 6 * MIN, price: 100.4, qty: 1, side: 'sell' });
  assert.notEqual(flow.footprint(2), before);
  assert.equal(flow.footprint(2).trades, 3);
  assert.equal(flow.summary(2).volume, 10);
  assert.equal(flow.footprint(0), fp);

  // until: later trades do not exist yet
  flow.until = T0 + MIN + 1;
  assert.deepEqual(flow.barTrades(1), [3, 4]);
  assert.deepEqual(flow.barTrades(2), [4, 4]);
  assert.equal(flow.footprint(2), null);
  assert.equal(flow.summary(2), null);
  flow.until = Infinity;
  assert.equal(flow.footprint(2).trades, 3);

  flow.tickSize = 0.5;
  assert.equal(flow.footprint(0).rows, 1); // 100 and 100.1 round into one level
  flow.clear();
  assert.equal(flow.hasTrades, false);
  assert.equal(flow.tickSize, 0.1);
});

test('OrderFlow: the book at a bar, never from after `until`', () => {
  const chart = flowChart(minuteBars(3, T0));
  const flow = chart.orderflow;
  flow.set({
    book: [
      { time: T0 + 10_000, bids: [[99, 1]], asks: [[101, 1]] },
      { time: T0 + MIN + 10_000, bids: [[99.5, 1]], asks: [[100.5, 1]] },
    ],
  });
  assert.equal(flow.hasBook, true);
  assert.equal(flow.bookOf(0).bids[0][0], 99);
  assert.equal(flow.bookOf(1).bids[0][0], 99.5);
  assert.equal(flow.bookOf(2).bids[0][0], 99.5); // stands until the next snapshot
  flow.until = T0 + MIN + 10_000; // that snapshot is exactly at the horizon: not yet
  assert.equal(flow.bookOf(1).bids[0][0], 99);
  assert.equal(flow.bookAt(T0), -1);
  flow.addSnapshot({ time: T0 + 2 * MIN, bids: [[98, 1]], asks: [] });
  assert.equal(flow.book.length, 3);
});

test('ReplayPlayer: cuts chart.orderflow at its horizon and gives it back on stop', () => {
  const src = BarData.ticks();
  for (let j = 0; j < 600; j++) {
    const p = 100 + Math.round(Math.sin(j / 9) * 20) / 10;
    src.push(T0 + j * 1000, p, p, p, p, 1);
  }
  const full = resample([src], timeframeById.get('1m'));
  const chart = {
    data: full,
    utcOffset: 0,
    emit() {},
    invalidate() {},
    setData(d) {
      chart.data = d;
    },
    append: (b) => chart.data.push(b.time, b.open, b.high, b.low, b.close, b.volume),
    update: (b) => chart.data.setLast(b.open, b.high, b.low, b.close, b.volume),
    markers: { until: Infinity },
    trades: { until: Infinity },
    timeScale: { rightIndex: 0, indexToTime: () => 0, timeToIndex: () => 0 },
  };
  chart.orderflow = new OrderFlow(chart);
  chart.orderflow.set({ trades: TradeTape.fromTicks(src) });
  const player = new ReplayPlayer(chart, { sources: [src], timeframe: '1m' });
  player.seek(full.time[4] + 30_000);
  assert.equal(chart.orderflow.until, player.horizon);
  const n = chart.data.length;
  const [, to] = chart.orderflow.barTrades(n - 1);
  assert.ok(src.time[to - 1] < player.horizon, 'no trade from after the horizon');
  assert.equal(chart.orderflow.summary(n - 1).trades, to - chart.orderflow.barTrades(n - 1)[0]);
  player.stop();
  assert.equal(chart.orderflow.until, Infinity);
});

/* ───────────── Demo feed ───────────── */

test('activeStart: counts trading time, not the nights and weekends in between', () => {
  const times = [0, 1000, 2000, 1_000_000, 1_001_000, 1_002_000];
  assert.equal(activeStart(times, 6, 2000), 3); // two seconds of trading: the last session
  assert.equal(activeStart(times, 6, 3000), 1); // the gap is skipped, not counted
  assert.equal(activeStart(times, 6, 1e9), 0);
});

test('SideRule: the tick rule, with some trades at an unchanged price going the other way', () => {
  const rule = new SideRule(1, 100);
  assert.equal(rule.next(101, T0), 1);
  assert.equal(rule.next(100, T0 + 1), -1);
  const sides = [];
  for (let j = 0; j < 4000; j++) sides.push(rule.next(100, T0 + 2 + j));
  const turns = sides.filter((s, j) => j && s !== sides[j - 1]).length;
  assert.ok(turns > 600 && turns < 1600, String(turns)); // about 28 %
  // the same trades give the same sides once a price change has set the side, wherever the run starts
  const late = new SideRule(1, 100);
  late.next(99, T0 + 999); // a sell, then the same run of unchanged prices from the middle on
  const from = sides.findIndex((s, j) => j > 1000 && s === -1);
  const again = [];
  for (let j = from + 1; j < 4000; j++) again.push(late.next(100, T0 + 2 + j));
  assert.deepEqual(again, sides.slice(from + 1));
  // trades in the same millisecond do not all turn together
  const burst = new SideRule(1, 100);
  const same = Array.from({ length: 200 }, () => burst.next(100, T0));
  assert.ok(same.some((s, j) => j && s === same[j - 1]) && same.some((s, j) => j && s !== same[j - 1]));
});

test('DemoFeed.orderFlow: sided trades for the last hours of trading, a book around them, the same on every load', async (t) => {
  // The demo simulates the current hour up to "now", so two loads only agree when they see the same clock.
  const clock = Date.now;
  const now = clock();
  Date.now = () => now;
  t.after(() => (Date.now = clock));
  const make = () => new DemoFeed({ ticks: 60_000, fineDays: 2, flowHours: 2, bookHours: 0.5 });
  const feed = make();
  const flow = feed.orderFlow('MYTH/USD');
  const { trades, book, tickSize } = flow;
  assert.equal(tickSize, 0.1);
  assert.ok(trades.length > 1000, String(trades.length));
  assert.equal(feed.orderFlow('MYTH/USD').trades, trades, 'built once');
  for (let j = 1; j < trades.length; j++) assert.ok(trades.time[j] >= trades.time[j - 1]);
  assert.ok(Array.from(trades.side.subarray(0, trades.length)).every((s) => s === 1 || s === -1));
  const buys = Array.from(trades.side.subarray(0, trades.length)).filter((s) => s > 0).length;
  assert.ok(buys > trades.length * 0.3 && buys < trades.length * 0.7);
  // the trades are the ticks of the feed
  const ticks = await feed.history('MYTH/USD', 'tick');
  assert.equal(trades.lastTime, ticks.lastTime);
  assert.equal(trades.price[trades.length - 1], ticks.close[ticks.length - 1]);
  // about half an hour of snapshots, a second apart, 40 levels a side, around the last trade
  assert.ok(book.length > 1500 && book.length <= 1801, String(book.length));
  assert.equal(book.time[1] - book.time[0], 1000);
  assert.equal(book.bidCount[0], 40);
  assert.ok(book.levelStep > 0);
  for (let k = 0; k < book.length; k += 13) {
    const j = trades.lowerBound(book.time[k]) - 1;
    assert.ok(book.bestBid[k] < book.bestAsk[k]);
    assert.ok(book.bestBid[k] <= trades.price[j] && trades.price[j] <= book.bestAsk[k], `snapshot ${k}`);
  }
  // reloading at the same moment gives the same past
  const again = make().orderFlow('MYTH/USD');
  const T = trades.time[trades.length - 2000];
  const [j1, j2] = [trades.lowerBound(T), again.trades.lowerBound(T)];
  assert.deepEqual(Array.from(again.trades.side.subarray(j2, j2 + 1500)), Array.from(trades.side.subarray(j1, j1 + 1500)));
  assert.deepEqual(Array.from(again.trades.price.subarray(j2, j2 + 1500)), Array.from(trades.price.subarray(j1, j1 + 1500)));
  const k1 = book.length - 200;
  assert.deepEqual(again.book.snapshot(again.book.at(book.time[k1])), book.snapshot(k1));
  // imported data has none
  const csv = make();
  csv.addStatic('CSV', BarData.from([{ time: 0, open: 1, high: 1, low: 1, close: 1, volume: 1 }]));
  assert.equal(csv.orderFlow('CSV'), null);
});

test('DemoFeed.orderFlow: the live feed keeps appending trades and a snapshot a second', async () => {
  const feed = new DemoFeed({ ticks: 20_000, fineDays: 1, flowHours: 1, bookHours: 0.1 });
  feed.speed = 400;
  const { trades, book } = feed.orderFlow('MYTH/USD');
  const n = trades.length;
  const k = book.length;
  const history = await feed.history('MYTH/USD', '1m');
  const off = feed.subscribe('MYTH/USD', '1m', () => {}, history);
  await new Promise((resolve) => setTimeout(resolve, 400));
  off();
  assert.ok(trades.length > n, 'trades were appended');
  assert.ok(book.length > k, 'snapshots were appended');
  for (let j = n; j < trades.length; j++) assert.ok(trades.side[j] === 1 || trades.side[j] === -1);
  for (let s = k; s < book.length; s++) {
    assert.equal(book.time[s] - book.time[s - 1], 1000);
    assert.ok(book.time[s] <= trades.lastTime);
  }
});

/* ───────────── Drawing ───────────── */

class FakePath {
  constructor() {
    this.ops = 0;
  }
  rect() {
    this.ops++;
  }
  moveTo() {
    this.ops++;
  }
  lineTo() {
    this.ops++;
  }
  arc() {
    this.ops++;
  }
  closePath() {}
}

function recordingContext() {
  const log = { texts: [], fills: 0, strokes: 0, fonts: new Set() };
  const ctx = new Proxy(
    { measureText: (s) => ({ width: String(s).length * 6 }) },
    {
      get(target, key) {
        if (key in target) return target[key];
        if (key === 'fillText') return (s, x, y) => log.texts.push([String(s), x, y, target.fillStyle, target.font]);
        if (key === 'fill') return () => log.fills++;
        if (key === 'stroke' || key === 'strokeRect') return () => log.strokes++;
        return () => {};
      },
      set(target, key, value) {
        target[key] = value;
        if (key === 'font') log.fonts.add(value);
        return true;
      },
    },
  );
  return { ctx, log };
}

/** A view of bars [a, b] at `bs` px apart, `ppx` price per px, the price `mid` in the middle of a 400 px pane. */
function view(ctx, { a, b, bs, mid = 100, ppx = 0.01, theme = resolveTheme('dark') }) {
  const height = 400;
  const y = (v) => height / 2 - (v - mid) / ppx;
  return {
    ctx,
    dpr: 1,
    theme,
    width: 800,
    height,
    x0: 40 - a * bs,
    bs,
    a,
    b,
    ra: a,
    rb: b,
    y,
    scale: { value: (px) => mid + (height / 2 - px) * ppx },
    bitmap: () => ctx.save(),
  };
}

function orderflowChart(type, bars, flow, options = {}) {
  globalThis.Path2D ??= FakePath;
  const Type = seriesTypes.get(type);
  const series = new Type(options);
  const chart = { data: bars, main: series, invalidate() {}, emit() {} };
  chart.orderflow = new OrderFlow(chart);
  chart.orderflow.set(flow);
  series.attach(chart, null);
  series.precision = 2;
  series.setData(bars);
  return { chart, series };
}

/** Five one-minute bars around 100, with trades at 0.01 steps inside each. */
function sampleFlow() {
  const bars = new BarData();
  const rows = [];
  for (let i = 0; i < 5; i++) {
    const t = T0 + i * MIN;
    const prices = [];
    for (let j = 0; j < 30; j++) {
      const p = Math.round((100 + i * 0.03 + ((j * 7) % 9) * 0.01) * 100) / 100;
      prices.push(p);
      rows.push({ time: t + j * 1000, price: p, size: 1 + (j % 4) * (i + 1), side: j % 3 ? 'buy' : 'sell' });
    }
    bars.push(t, prices[0], Math.max(...prices), Math.min(...prices), prices.at(-1), 30);
  }
  return { bars, trades: rows, tickSize: 0.01 };
}

test('footprint chart type: numbers when the bars are wide, cells when narrower, candles where there are no trades', () => {
  const { bars, trades, tickSize } = sampleFlow();
  const { series } = orderflowChart('footprint', bars, { trades, tickSize });
  assert.equal(series.constructor.orderflow, true);

  // wide: bid × ask in every row, with the bar's delta and volume underneath
  let { ctx, log } = recordingContext();
  series.draw(view(ctx, { a: 0, b: 4, bs: 120, ppx: 0.0005 }));
  assert.equal(series.rowTicks, 1);
  const texts = log.texts.map((r) => r[0]);
  assert.ok(texts.includes('×'));
  assert.ok(texts.some((s) => s.startsWith('Δ')));
  const fp = series.chart.orderflow.footprint(0, 1);
  assert.ok(texts.includes(String(fp.bid[0])) && texts.includes(String(fp.ask[0])));

  // narrower, and zoomed out in price: shaded cells only, rows of several ticks
  ({ ctx, log } = recordingContext());
  series.draw(view(ctx, { a: 0, b: 4, bs: 20, ppx: 0.01 }));
  assert.ok(series.rowTicks > 1);
  assert.equal(log.texts.filter((r) => r[0] === '×').length, 0);
  assert.ok(log.fills > 0);

  // too narrow for cells: candles, like the candlestick type
  ({ ctx, log } = recordingContext());
  series.draw(view(ctx, { a: 0, b: 4, bs: 3 }));
  assert.equal(series.rowTicks, 0);
  assert.ok(log.fills > 0);

  // no trades at all: candles; legend without order flow
  const bare = orderflowChart('footprint', bars, {}).series;
  ({ ctx, log } = recordingContext());
  bare.draw(view(ctx, { a: 0, b: 4, bs: 120 }));
  assert.equal(bare.rowTicks, 0);
  assert.ok(!bare.legend(0, resolveTheme('dark')).some((e) => e.k === 'Δ'));
  assert.ok(series.legend(0, resolveTheme('dark')).some((e) => e.k === 'Δ'));
});

test('footprint chart type: delta and volume modes print one number a row; fixed rows are kept', () => {
  const { bars, trades, tickSize } = sampleFlow();
  for (const mode of ['delta', 'volume']) {
    const { series } = orderflowChart('footprint', bars, { trades, tickSize }, { mode, rowTicks: 2, cells: 'volume' });
    const { ctx, log } = recordingContext();
    series.draw(view(ctx, { a: 0, b: 4, bs: 60, ppx: 0.0005 }));
    assert.equal(series.rowTicks, 2);
    assert.equal(log.texts.filter((r) => r[0] === '×').length, 0, mode);
    const fp = series.chart.orderflow.footprint(0, 2);
    const first = mode === 'delta' ? fp.ask[0] - fp.bid[0] : fp.ask[0] + fp.bid[0];
    assert.ok(log.texts.some((r) => r[0].replace('−', '-').replace('+', '') === String(first)), mode);
  }
});

test('liquidity chart type: the book as a heatmap, BBO, bubbles and the profile; the trade line without a book', () => {
  const { bars, trades } = sampleFlow();
  const book = [];
  for (let s = 0; s < 300; s++) {
    const mid = 100 + Math.floor(s / 60) * 0.03;
    book.push({
      time: T0 + s * 1000,
      bids: Array.from({ length: 10 }, (_, j) => [Math.round((mid - 0.01 * (j + 1)) * 100) / 100, 5 + j + (j === 4 ? 80 : 0)]),
      asks: Array.from({ length: 10 }, (_, j) => [Math.round((mid + 0.01 * j) * 100) / 100, 5 + j]),
    });
  }
  const { series, chart } = orderflowChart('liquidity', bars, { trades, book, tickSize: 0.01 });
  let { ctx, log } = recordingContext();
  const v = view(ctx, { a: 0, b: 4, bs: 120, ppx: 0.0005 });
  series.drawBack(v);
  assert.ok(series.grid, 'a grid was drawn');
  assert.equal(series.grid.cols, 5);
  const strongest = series.grid.cells.indexOf(series.grid.max) % series.grid.rows;
  assert.ok(Math.abs((series.grid.row0 + strongest) * series.grid.step - 99.95) < 0.0051, 'the wall five levels down');
  series.draw(v);
  assert.ok(log.fills > 0 && log.strokes > 0);
  const legend = series.legend(4, resolveTheme('dark')).map((e) => e.k);
  for (const k of ['Bid', 'Ask', 'Buy', 'Sell']) assert.ok(legend.includes(k), k);

  // a replay before the second bar: the grid ends there
  chart.orderflow.until = T0 + MIN;
  series.drawBack(v);
  assert.ok(Number.isNaN(series.grid.bid[2]));
  chart.orderflow.until = Infinity;

  // without a book: no grid, the trades drawn as a line
  const lone = orderflowChart('liquidity', bars, { trades }).series;
  ({ ctx, log } = recordingContext());
  const v2 = view(ctx, { a: 0, b: 4, bs: 120 });
  lone.drawBack(v2);
  assert.equal(lone.grid, null);
  lone.draw(v2);
  assert.ok(log.strokes > 0);
  assert.deepEqual(lone.lastValues(resolveTheme('dark')).map((e) => e.value), [bars.close[4]]);
});

/* ───────────── One unit for every number of a footprint ───────────── */

test('footprint units: a unit setting is a power of ten, and the automatic one fits the largest number', () => {
  assert.deepEqual([1, 10, 100, 1000, 0.01, 0.001, 1e6].map(unitExponent), [0, 1, 2, 3, -2, -3, 6]);
  assert.deepEqual(['100', '0.1'].map(unitExponent), [2, -1]);
  for (const bad of [5, 0, -10, 1e7, 1e-4, 'auto', 'compact', NaN, undefined, null]) assert.equal(unitExponent(bad), null, String(bad));
  assert.deepEqual(UNIT_EXPONENTS, [-3, -2, -1, 0, 1, 2, 3, 4, 5, 6]);

  assert.equal(autoUnitExponent(4086), 0); // four digits fit as they are
  assert.equal(autoUnitExponent(40_800), 1);
  assert.equal(autoUnitExponent(103_200), 2);
  assert.equal(autoUnitExponent(103_200, 3), 3);
  assert.equal(autoUnitExponent(9999.4), 0);
  assert.equal(autoUnitExponent(9999.6), 1); // 10,000 once rounded
  assert.equal(autoUnitExponent(12.34, 4, 2), -2);
  assert.equal(autoUnitExponent(12.34, 3, 2), -1);
  assert.equal(autoUnitExponent(0.004, 4, 3), -3);
  assert.equal(autoUnitExponent(12.34, 4, 0), 0); // never finer than the sizes are quoted
  assert.equal(autoUnitExponent(0), 0);
  assert.equal(autoUnitExponent(1e15), 6); // the coarsest unit there is

  assert.deepEqual([sizeDecimals([1, 20, 300]), sizeDecimals([1.5, 2]), sizeDecimals([0.25, 3]), sizeDecimals([0.1234]), sizeDecimals([])], [0, 1, 2, 3, 0]);
  assert.equal(sizeDecimals([0.1 + 0.2]), 1); // floating-point noise is not a decimal

  assert.deepEqual([formatInUnit(4086, 0), formatInUnit(4086, 1), formatInUnit(40_800, 1), formatInUnit(44, 2), formatInUnit(0, 3)], ['4086', '409', '4080', '0', '0']);
  assert.deepEqual([formatInUnit(12.3, -2), formatInUnit(-0.5, -1), formatInUnit(NaN, 0)], ['12.30', '0.5', '—']);
  assert.deepEqual([0, -2, 1, 2, 3, 4, 5, 6].map(unitLabel), ['', '', '×10', '×100', '×1K', '×10K', '×100K', '×1M']);
});

/** The sample flow with sizes of very different magnitude: 4 to five digits. */
function unevenFlow() {
  const flow = sampleFlow();
  flow.trades.forEach((row, k) => (row.size = k % 7 === 0 ? 20_000 + k * 11 : 3 + (k % 5) * 40));
  return flow;
}

/** What the rows of the bars print: not the × between bid and ask, nor the delta and volume under each bar. */
const rowTexts = (log) => log.texts.filter((r, k) => r[0] !== '×' && !r[0].startsWith('Δ') && !log.texts[k - 1]?.[0].startsWith('Δ'));
const rowNumbers = (log) => rowTexts(log).map((r) => r[0]);

test('footprint chart type: every number on screen is printed in one unit', () => {
  const { bars, trades, tickSize } = unevenFlow();
  const flow = { trades, tickSize };
  const wide = { a: 0, b: 4, bs: 120, ppx: 0.0005 };

  // automatic: the largest number decides, and the legend says which unit it is
  let { series } = orderflowChart('footprint', bars, flow);
  let { ctx, log } = recordingContext();
  series.draw(view(ctx, wide));
  const exponent = series.unitExponent;
  assert.ok(exponent >= 1, 'tens of thousands do not fit in four digits');
  const bidAsk = [];
  for (let i = 0; i < 5; i++) {
    const fp = series.chart.orderflow.footprint(i, series.rowTicks);
    for (let r = 0; r < fp.rows; r++) bidAsk.push(formatInUnit(fp.bid[r], exponent), formatInUnit(fp.ask[r], exponent));
  }
  const printed = rowNumbers(log);
  assert.ok(printed.length > 20);
  for (const s of printed) assert.match(s, /^\d{1,4}$/, s);
  for (const s of bidAsk) assert.ok(printed.includes(s), s);
  assert.equal(new Set(rowTexts(log).map((r) => r[4].replace('600 ', ''))).size, 1, 'one size of type');
  assert.equal(series.legend(0, resolveTheme('dark')).find((e) => e.k === 'Unit').v, unitLabel(exponent));

  // a fixed unit is kept whatever the numbers
  for (const [unit, e] of [['1000', 3], [100, 2], ['1', 0]]) {
    ({ series } = orderflowChart('footprint', bars, flow, { unit }));
    ({ ctx, log } = recordingContext());
    series.draw(view(ctx, { ...wide, bs: 200 }));
    assert.equal(series.unitExponent, e);
    const fp = series.chart.orderflow.footprint(0, series.rowTicks);
    assert.ok(rowNumbers(log).includes(formatInUnit(fp.ask[fp.poc], e)));
    assert.equal(series.legend(0, resolveTheme('dark')).some((x) => x.k === 'Unit'), e > 0);
  }

  // a size smaller than half the unit is a zero, printed without a sign in the delta
  ({ series } = orderflowChart('footprint', bars, flow, { unit: 1000, mode: 'delta' }));
  ({ ctx, log } = recordingContext());
  series.draw(view(ctx, wide));
  const deltas = rowNumbers(log);
  assert.ok(deltas.includes('0') && !deltas.includes('+0') && !deltas.includes('−0'));
  assert.ok(deltas.some((s) => /^[+−]\d+$/.test(s)));

  // each number in its own unit, as before the setting: K and M suffixes, and no unit to name
  ({ series } = orderflowChart('footprint', bars, flow, { unit: 'compact' }));
  ({ ctx, log } = recordingContext());
  series.draw(view(ctx, wide));
  assert.equal(series.unitExponent, null);
  assert.ok(rowNumbers(log).some((s) => s.endsWith('K')));
  assert.ok(!series.legend(0, resolveTheme('dark')).some((x) => x.k === 'Unit'));

  // narrower bars leave room for fewer digits: a coarser unit, still one for all
  ({ series } = orderflowChart('footprint', bars, flow));
  ({ ctx, log } = recordingContext());
  series.draw(view(ctx, { ...wide, bs: 62 }));
  assert.ok(series.unitExponent > exponent);
  for (const s of rowNumbers(log)) assert.match(s, /^\d{1,3}$/, s);
});

test('footprint chart type: sizes with decimals keep them, and are never printed finer than they are quoted', () => {
  const { bars, trades, tickSize } = sampleFlow();
  trades.forEach((row, k) => (row.size = 0.05 + (k % 6) * 0.25));
  const { series } = orderflowChart('footprint', bars, { trades, tickSize });
  const { ctx, log } = recordingContext();
  series.draw(view(ctx, { a: 0, b: 4, bs: 160, ppx: 0.0005 }));
  assert.equal(series.unitExponent, -2);
  for (const s of rowNumbers(log)) assert.match(s, /^\d+\.\d{2}$/, s);
});

test('chart types describe their settings, and the book along the edge of a heatmap is dragged wider', () => {
  for (const id of ['footprint', 'liquidity']) {
    const Type = seriesTypes.get(id);
    for (const [key, spec] of Object.entries(Type.settings)) {
      assert.ok(key in Type.defaults, `${id}.${key} has a default`);
      assert.ok(['select', 'int', 'float', 'bool'].includes(spec.type) && spec.label, `${id}.${key}`);
      if (spec.type === 'select') assert.ok(spec.options.some(([value]) => value === String(Type.defaults[key])), `${id}.${key} offers its default`);
    }
  }

  const { bars } = sampleFlow();
  const book = [];
  for (let k = 0; k < 300; k++) {
    book.push({
      time: T0 + k * 1000,
      bids: Array.from({ length: 10 }, (_, j) => [Math.round((100 - 0.01 * (j + 1)) * 100) / 100, 5 + j]),
      asks: Array.from({ length: 10 }, (_, j) => [Math.round((100 + 0.01 * j) * 100) / 100, 5 + j]),
    });
  }
  const { series, chart } = orderflowChart('liquidity', bars, { book, tickSize: 0.01 });
  const paint = () => {
    const v = view(ctx, { a: 0, b: 4, bs: 120, ppx: 0.0005 });
    series.drawBack(v);
    series.draw(v);
  };
  const set = [];
  chart.setSeriesOptions = (o) => (Object.assign(series.options, o), set.push(o));
  const { ctx } = recordingContext();
  assert.equal(series.handleAt(688, 50, { width: 800, height: 400 }), null, 'nothing to grab before it was drawn');
  paint();
  const edge = 800 - (800 * series.options.profileWidth) / 100;
  assert.equal(series.handleAt(edge - 9, 50, { width: 800, height: 400 }), null);
  const handle = series.handleAt(edge + 2, 50, { width: 800, height: 400 });
  assert.equal(handle.cursor, 'ew-resize');
  handle.move(600, 50);
  assert.equal(series.options.profileWidth, 25);
  handle.move(799, 50); // not narrower than the least
  assert.equal(series.options.profileWidth, 4);
  handle.move(10, 50); // nor wider than the most
  assert.equal(series.options.profileWidth, 60);
  handle.reset();
  assert.equal(series.options.profileWidth, seriesTypes.get('liquidity').defaults.profileWidth);
  series.options.profile = false;
  paint();
  assert.equal(series.handleAt(edge, 50, { width: 800, height: 400 }), null, 'no book, no edge');
});
