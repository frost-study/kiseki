import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BarData } from '../src/core/BarData.js';
import { DemoFeed } from '../src/data/feed.js';
import { bucketStart, resample, timeframeById } from '../src/data/timeframes.js';
import { strategies } from '../src/core/Registry.js';
import { Backtest, feedRows, runBacktest } from '../src/backtest/Backtest.js';
import { Broker, ORDER_REASONS } from '../src/backtest/Broker.js';
import { drawdownSeries, summarize } from '../src/backtest/stats.js';
import { normalizeTrades } from '../src/trades/TradeMarkers.js';
import { tradesBefore } from '../src/replay/Replay.js';
import '../src/backtest/builtins.js';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 5, 9);

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Ticks with uneven gaps, shared timestamps and a closed stretch every so often (as in replay.test.js). */
function ticks(n, seed = 1, start = T0) {
  const rand = rng(seed);
  const d = BarData.ticks();
  let t = start;
  let p = 1000;
  for (let i = 0; i < n; i++) {
    const r = rand();
    t += r < 0.15 ? 0 : r < 0.97 ? Math.floor(rand() * 9000) + 1 : 14 * HOUR;
    p = Math.max(1, p + Math.round((rand() - 0.5) * 20));
    d.push(t, p, p, p, p, 1 + Math.floor(rand() * 5));
  }
  return d;
}

/** Hourly bars, then minute bars, then ticks: the shape a feed's replaySources has. */
function mixed(seed = 5) {
  const rand = rng(seed);
  const tk = ticks(2500, seed, T0 + 12 * DAY);
  const minutes = new BarData();
  let p = 1000;
  const bar = (d, t) => {
    const o = p;
    const c = Math.max(5, o + Math.round((rand() - 0.5) * 30));
    const h = Math.max(o, c) + Math.round(rand() * 10);
    const l = Math.min(o, c) - Math.round(rand() * 10);
    d.push(t, o, h, l, c, 1 + Math.floor(rand() * 9));
    p = c;
  };
  const hours = new BarData();
  for (let t = T0; t < T0 + 8 * DAY; t += HOUR) bar(hours, t);
  for (let t = T0 + 8 * DAY; t < tk.time[0] - MIN; t += MIN) if (rand() < 0.6) bar(minutes, t);
  return [hours, minutes, tk];
}

const rows = (d, n = d.length) => Array.from({ length: n }, (_, i) => [d.time[i], d.open[i], d.high[i], d.low[i], d.close[i], d.volume[i]]);

/** Feed prices to a broker as ticks at times 1, 2, 3, … after `t`. */
function feed(broker, prices, t = broker.time === broker.time ? broker.time : 0) {
  for (const p of prices) broker.onPrice(++t, p, 1);
  return t;
}

const near = (a, b, eps = 1e-9, msg) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b)), `${msg ?? ''} ${a} ≠ ${b}`);

/* ───────────── Broker ───────────── */

test('broker: nothing fills at a price seen before the order existed', () => {
  const b = new Broker();
  b.onPrice(1, 100);
  const market = b.submit({ side: 'buy', qty: 1 });
  assert.equal(market.status, 'working');
  assert.equal(market.submitted, 1);
  assert.equal(b.fills.length, 0, 'not at the price already seen');
  b.onPrice(2, 103);
  assert.deepEqual(market.filled, { time: 2, price: 103, qty: 1 });

  // a limit that the last seen price would have satisfied waits for the next price
  b.onPrice(3, 90);
  const limit = b.submit({ side: 'buy', qty: 1, type: 'limit', price: 95 });
  assert.equal(limit.status, 'working');
  b.onPrice(4, 96);
  assert.equal(limit.status, 'working', '96 is above the limit; the 90 before the order does not count');
  b.onPrice(5, 94);
  assert.equal(limit.filled.price, 95);

  // a stop set (or moved) after a price takes effect from the next price on
  b.onPrice(6, 80);
  b.setStop(85);
  assert.equal(b.position.qty, 2);
  b.onPrice(7, 86);
  assert.equal(b.position.qty, 2);
  b.onPrice(8, 84);
  assert.equal(b.position.qty, 0);
  assert.equal(b.fills.at(-1).reason, 'protective stop');
  assert.equal(b.fills.at(-1).price, 84);

  // a level set in a listener during a price waits for the next one, even when that price is through it
  const c = new Broker();
  c.on('fill', (f) => {
    if (f.reason === 'market') c.setStop(f.price + 5);
  });
  c.onPrice(1, 100);
  c.submit({ side: 'buy', qty: 1 });
  c.onPrice(2, 100);
  assert.equal(c.position.qty, 1, 'the stop above the fill does not act on the fill’s own price');
  c.onPrice(3, 100);
  assert.equal(c.position.qty, 0);
  // and the same on a bar
  const d = new Broker();
  d.on('fill', (f) => {
    if (f.reason === 'market') d.setStop(f.price - 1);
  });
  d.onBar(1, 100, 101, 99, 100);
  d.submit({ side: 'buy', qty: 1 });
  d.onBar(2, 100, 101, 90, 95);
  assert.equal(d.position.qty, 1, 'set during the bar, the stop waits for the next one');
  d.onBar(3, 95, 96, 94, 95);
  assert.equal(d.position.qty, 0);
  assert.equal(d.fills.at(-1).price, 95, 'gapped through at the open');
});

test('broker: on ticks, markets and stops fill at the price plus slippage, limits at their own price or better', () => {
  const b = new Broker({ slippage: 0.5 });
  b.onPrice(1, 100);
  b.submit({ side: 'buy', qty: 1 });
  b.onPrice(2, 101);
  assert.equal(b.fills[0].price, 101.5, 'market buy: next price + slippage');

  const sellLimit = b.submit({ side: 'sell', qty: 1, type: 'limit', price: 105 });
  b.onPrice(3, 104);
  b.onPrice(4, 106);
  assert.equal(sellLimit.filled.price, 105, 'a resting limit fills at its price, never with slippage');

  const marketable = b.submit({ side: 'buy', qty: 1, type: 'limit', price: 100 });
  b.onPrice(5, 99);
  assert.equal(marketable.filled.price, 99, 'marketable on the first price it sees: at that price');

  const stop = b.submit({ side: 'sell', qty: 1, type: 'stop', price: 97 });
  b.onPrice(6, 98);
  assert.equal(stop.status, 'working');
  b.onPrice(7, 96);
  assert.equal(stop.filled.price, 95.5, 'a stop becomes a market order: the price that touched it − slippage');

  const buyStop = b.submit({ side: 'buy', qty: 2, type: 'stop', price: 100 });
  b.onPrice(8, 102);
  assert.equal(buyStop.filled.price, 102.5);
  assert.deepEqual(b.fills.map((f) => f.reason), ['market', 'limit', 'limit', 'stop', 'stop']);
  assert.equal(b.position.qty, 2);

  // the target is a limit for the whole position; the protective stop a stop
  b.setTarget(110);
  b.onPrice(9, 109);
  b.onPrice(10, 111);
  assert.equal(b.fills.at(-1).price, 110);
  assert.equal(b.fills.at(-1).reason, 'target');
  assert.equal(b.fills.at(-1).qty, 2);
  assert.equal(b.position.side, 'flat');
  assert.equal(b.target, null, 'cleared once flat');
});

test('broker: a bar is walked open → nearer extreme → other extreme → close, and gaps are honoured', () => {
  // gaps at the open: a stop fills at the (worse) open, a limit at the (better) open, a market at the open
  const g = new Broker();
  g.onBar(1, 100, 101, 99, 100);
  const stop = g.submit({ side: 'buy', qty: 1, type: 'stop', price: 105 });
  const limit = g.submit({ side: 'sell', qty: 1, type: 'limit', price: 104 });
  g.onBar(2, 107, 110, 106, 108);
  assert.equal(stop.filled.price, 107);
  assert.equal(limit.filled.price, 107);
  const market = g.submit({ side: 'buy', qty: 1 });
  g.onBar(3, 99, 103, 98, 101);
  assert.equal(market.filled.price, 99);

  // high is 4 away, low 3: the low comes first. A buy limit at 98 fills on the way down, the stop at 103 on the way up.
  const b = new Broker();
  b.onBar(1, 100, 100, 100, 100);
  const up = b.submit({ side: 'buy', qty: 1, type: 'stop', price: 103 });
  const down = b.submit({ side: 'buy', qty: 1, type: 'limit', price: 98 });
  b.onBar(2, 100, 104, 97, 101);
  assert.deepEqual(b.fills.map((f) => [f.orderId, f.price]), [[down.id, 98], [up.id, 103]]);
  // the other way round when the high is nearer
  const c = new Broker();
  c.onBar(1, 100, 100, 100, 100);
  const sellStop = c.submit({ side: 'sell', qty: 1, type: 'stop', price: 97.5 });
  const sellLimit = c.submit({ side: 'sell', qty: 1, type: 'limit', price: 102 });
  c.onBar(2, 100, 102.5, 97, 99);
  assert.deepEqual(c.fills.map((f) => f.orderId), [sellLimit.id, sellStop.id]);
  assert.deepEqual(c.fills.map((f) => f.price), [102, 97.5]);
  // on a tie, the extreme against the bar's direction comes first (a rising bar went down first)
  const t = new Broker();
  t.onBar(1, 100, 100, 100, 100);
  t.submit({ side: 'buy', qty: 1, type: 'stop', price: 103 });
  t.submit({ side: 'sell', qty: 1, type: 'stop', price: 97 });
  t.onBar(2, 100, 104, 96, 102);
  assert.deepEqual(t.fills.map((f) => f.side), ['sell', 'buy']);
});

test('broker: a stop and a target both inside one bar: the stop is taken to come first, whatever the path', () => {
  const long = () => {
    const b = new Broker();
    b.onPrice(1, 100);
    b.submit({ side: 'buy', qty: 1 });
    b.onPrice(2, 100);
    b.setStop(95);
    b.setTarget(105);
    return b;
  };
  // the path would reach the high (target) first, yet both are in the bar: stop
  let b = long();
  b.onBar(3, 100, 105.5, 94, 104);
  assert.deepEqual([b.fills.at(-1).reason, b.fills.at(-1).price], ['protective stop', 95]);
  near(b.trades[0].pnl, -5);
  // only the target in the bar
  b = long();
  b.onBar(3, 100, 106, 96, 104);
  assert.deepEqual([b.fills.at(-1).reason, b.fills.at(-1).price], ['target', 105]);
  // gapped through either at the open: the gap decides, at the open
  b = long();
  b.onBar(3, 106, 107, 94, 100);
  assert.deepEqual([b.fills.at(-1).reason, b.fills.at(-1).price], ['target', 106]);
  b = long();
  b.onBar(3, 94, 107, 93, 100);
  assert.deepEqual([b.fills.at(-1).reason, b.fills.at(-1).price], ['protective stop', 94]);
  // a short mirrors
  const s = new Broker({ slippage: 0.25 });
  s.onPrice(1, 100);
  s.submit({ side: 'sell', qty: 2 });
  s.onPrice(2, 100);
  s.setStop(104);
  s.setTarget(96);
  s.onBar(3, 100, 104.5, 95, 97);
  assert.deepEqual([s.fills.at(-1).reason, s.fills.at(-1).price, s.fills.at(-1).side, s.fills.at(-1).qty], ['protective stop', 104.25, 'buy', 2]);
});

test('broker: an order the path reaches before the stop or the target fills first, and only then does stop-first decide', () => {
  for (const reduceOnly of [true, false]) {
    const b = new Broker({ capital: 10_000 });
    b.onBar(0, 100, 100, 100, 100);
    b.submit({ side: 'buy', qty: 1 });
    b.onBar(1, 100, 100, 100, 100);
    b.setStop(95);
    b.setTarget(105);
    b.submit({ side: 'sell', qty: 1, type: 'limit', price: 103, reduceOnly });
    // 100 → 106 → 90 → 100: the limit at 103 lies before the target, and long before the stop.
    b.onBar(2, 100, 106, 90, 100);
    assert.deepEqual(b.fills.slice(1).map((f) => [f.side, f.price, f.reason]), [['sell', 103, 'limit']], `reduceOnly ${reduceOnly}`);
    assert.equal(b.position.qty, 0);
    assert.equal(b.equity, 10_003);
  }
  // With nothing in between, the stop is still taken to come first.
  const b = new Broker({ capital: 10_000 });
  b.onBar(0, 100, 100, 100, 100);
  b.submit({ side: 'buy', qty: 1 });
  b.onBar(1, 100, 100, 100, 100);
  b.setStop(95);
  b.setTarget(105);
  b.submit({ side: 'sell', qty: 1, type: 'limit', price: 105.5, reduceOnly: true });
  b.onBar(2, 100, 106, 90, 100);
  assert.deepEqual(b.fills.slice(1).map((f) => [f.side, f.price, f.reason]), [['sell', 95, 'protective stop']]);
});

test('broker: a level the position opened beyond triggers at once, at the price there is, on bars and on ticks alike', () => {
  // A stop nearer than the slippage: the entry fills beyond its own stop.
  const run = (feed) => {
    const b = new Broker({ capital: 10_000, slippage: 2 });
    feed(b, 0, 101);
    b.submit({ side: 'buy', qty: 1, type: 'stop', price: 105, attach: { stop: { distance: 1 } } });
    return b;
  };
  const bars = run((b, t, p) => b.onBar(t, p, p, p, p));
  bars.onBar(1, 101, 130, 100, 110); // 101 → 100 → 130 → 110: entered on the way up at 105 + 2, stop at 106
  assert.deepEqual(bars.fills.map((f) => [f.side, f.price, f.reason]), [['buy', 107, 'stop'], ['sell', 103, 'protective stop']]);
  const ticks = run((b, t, p) => b.onPrice(t, p));
  ticks.onPrice(1, 105);
  assert.deepEqual(ticks.fills.map((f) => [f.side, f.price, f.reason]), [['buy', 107, 'stop'], ['sell', 103, 'protective stop']]);

  // A target set before the entry, and an entry that gaps past it: the target is a limit through the market.
  const gap = new Broker({ capital: 10_000 });
  gap.onPrice(0, 99);
  gap.submit({ side: 'buy', qty: 1, type: 'stop', price: 100 });
  gap.setTarget(105);
  gap.onPrice(1, 107);
  assert.deepEqual(gap.fills.map((f) => [f.side, f.price, f.reason]), [['buy', 107, 'stop'], ['sell', 107, 'target']]);
  assert.equal(gap.equity, 10_000);
  // A target that rested while the position was open still fills at its own price.
  const rest = new Broker({ capital: 10_000 });
  rest.onPrice(0, 99);
  rest.submit({ side: 'buy', qty: 1 });
  rest.setTarget(105);
  rest.onPrice(1, 100);
  rest.onPrice(2, 107);
  assert.deepEqual(rest.fills.map((f) => [f.side, f.price, f.reason]), [['buy', 100, 'market'], ['sell', 105, 'target']]);

  // A short opened above its target, in a bar that goes on up: the target buys back where the entry was.
  const short = new Broker({ capital: 10_000 });
  short.onBar(0, 100, 100, 100, 100);
  short.submit({ side: 'sell', qty: 1, type: 'limit', price: 103 });
  short.setTarget(106);
  short.onBar(1, 100, 120, 99, 110);
  assert.deepEqual(short.fills.map((f) => [f.side, f.price, f.reason]), [['sell', 103, 'limit'], ['buy', 103, 'target']]);
});

test('broker: an entry inside a bar is stopped out only on the rest of the path', () => {
  const run = (close) => {
    const b = new Broker();
    b.onBar(1, 100, 100, 100, 100);
    b.submit({ side: 'buy', qty: 1, type: 'stop', price: 103 });
    b.setStop(99); // set while flat: it guards the position the entry opens
    // low first (2 away, high 4): 100 → 98 → 104 → close. The low came before the entry.
    b.onBar(2, 100, 104, 98, close);
    return b;
  };
  let b = run(99.5);
  assert.equal(b.position.qty, 1, 'the 98 before the entry does not stop it out');
  assert.equal(b.stop, 99);
  const [open] = b.trades;
  assert.equal(open.exit, undefined);
  assert.deepEqual([open.entry.price, open.mae, open.mfe], [103, 3.5, 1], 'MAE / MFE only from the prices after the entry');
  b = run(98.5);
  assert.equal(b.position.qty, 0, 'the fall to the close after the entry does');
  assert.deepEqual(b.fills.map((f) => [f.reason, f.price]), [['stop', 103], ['protective stop', 99]]);

  // an entry at the open, with a stop and a target both inside the bar: the stop
  const c = new Broker();
  c.onBar(1, 100, 100, 100, 100);
  c.submit({ side: 'buy', qty: 1 });
  c.setStop(97);
  c.setTarget(102);
  c.onBar(2, 100, 102.5, 96, 101);
  assert.deepEqual(c.fills.map((f) => [f.reason, f.price]), [['market', 100], ['protective stop', 97]]);
});

test('broker: a fill larger than the position reverses it and is split in the trade records', () => {
  const b = new Broker({ commission: 0.001 });
  b.onPrice(1, 100);
  b.submit({ side: 'buy', qty: 2 });
  b.onPrice(2, 100);
  b.setStop(90);
  b.setTarget(120);
  b.onPrice(3, 110);
  b.submit({ side: 'sell', qty: 5 });
  b.onPrice(4, 110);
  assert.equal(b.fills.length, 2, 'one fill');
  assert.deepEqual(b.position, { qty: -3, avgPrice: 110, side: 'short' });
  assert.equal(b.stop, null, 'cleared on the reversal');
  assert.equal(b.target, null);
  b.onPrice(5, 108);
  const [closed, open] = b.trades;
  // buy cost 0.2; sell cost 0.55, of which 2/5 belongs to the part that closes
  assert.deepEqual([closed.side, closed.qty, closed.entry, closed.exit], ['long', 2, { time: 2, price: 100 }, { time: 4, price: 110 }]);
  near(closed.pnl, 20 - 0.2 - 0.22);
  near(closed.cost, 0.42);
  near(closed.pnlPct, (19.58 / 200) * 100);
  assert.deepEqual([open.side, open.qty, open.entry, open.exit], ['short', 3, { time: 4, price: 110 }, undefined]);
  near(open.pnl, 2 * 3 - 0.33);
  near(b.equity, 10_000 + 19.58 + 5.67);
  near(b.cash, 10_000 - 200 - 0.2 + 550 - 0.55);
  near(b.realized, 20);
  near(b.unrealized, 6);
  near(b.costs, 0.75);
});

test('broker: round trips are matched first in, first out, one record per lot', () => {
  const b = new Broker();
  let t = 0;
  for (const [qty, price] of [[1, 100], [2, 102], [3, 104]]) {
    b.onPrice(++t, price);
    b.submit({ side: 'buy', qty, tag: `in ${price}` });
    b.onPrice(++t, price);
  }
  assert.deepEqual(b.position, { qty: 6, avgPrice: (100 + 204 + 312) / 6, side: 'long' });
  b.submit({ side: 'sell', qty: 4, tag: 'out' });
  b.onPrice(++t, 110);
  const records = b.trades;
  assert.deepEqual(records.map((r) => [r.qty, r.entry.price, r.exit?.price, r.pnl, r.tag]), [
    [1, 100, 110, 10, 'in 100'],
    [2, 102, 110, 16, 'in 102'],
    [1, 104, 110, 6, 'in 104'],
    [2, 104, undefined, 12, 'in 104'],
  ]);
  b.submit({ side: 'sell', qty: 2 });
  b.onPrice(++t, 101);
  assert.deepEqual(b.trades.map((r) => r.pnl), [10, 16, 6, -6]);
  assert.equal(b.position.side, 'flat');
  assert.ok(Number.isNaN(b.position.avgPrice));
  assert.equal(b.equity, 10_000 + 26);

  // the shape the chart takes: round trips, the open ones without an exit
  const c = new Broker();
  c.onPrice(1, 10);
  c.submit({ side: 'buy', qty: 2 });
  c.onPrice(2, 10);
  c.submit({ side: 'sell', qty: 1 });
  c.onPrice(3, 12);
  const { trades, fills } = normalizeTrades(c.trades);
  assert.equal(trades.length, 2);
  assert.deepEqual(trades.map((tr) => [tr.long, tr.qty, !!tr.exit]), [[true, 1, true], [true, 1, false]]);
  assert.equal(fills.length, 3);
  assert.equal(tradesBefore(c.trades, 3).length, 2, 'before its exit, a closed one is an open one');
});

test('broker: reduce-only orders never add to or reverse the position', () => {
  const b = new Broker();
  b.onPrice(1, 100);
  const flat = b.submit({ side: 'sell', qty: 1, reduceOnly: true });
  assert.deepEqual([flat.status, flat.reason], ['rejected', ORDER_REASONS.reduceFlat]);
  b.submit({ side: 'buy', qty: 2 });
  b.onPrice(2, 100);
  const adds = b.submit({ side: 'buy', qty: 1, reduceOnly: true });
  assert.deepEqual([adds.status, adds.reason], ['rejected', ORDER_REASONS.reduceAdds]);
  const cut = b.submit({ side: 'sell', qty: 5, reduceOnly: true });
  b.onPrice(3, 101);
  assert.deepEqual([cut.status, cut.filled.qty], ['filled', 2]);
  assert.equal(b.position.qty, 0);
  // nothing left to reduce by the time it triggers: cancelled
  b.submit({ side: 'buy', qty: 1 });
  b.onPrice(4, 100);
  b.submit({ side: 'sell', qty: 1 });
  const late = b.submit({ side: 'sell', qty: 1, reduceOnly: true });
  const statuses = [];
  b.on('order', (o) => statuses.push([o.id, o.status]));
  b.onPrice(5, 100);
  assert.deepEqual([late.status, late.reason], ['cancelled', ORDER_REASONS.reduceGone]);
  assert.equal(b.position.qty, 0);
  assert.deepEqual(statuses.map((s) => s[1]), ['filled', 'cancelled']);
});

test('broker: with allowShort false a sell is cut to what is held, and refused with nothing held', () => {
  const b = new Broker({ allowShort: false });
  b.onPrice(1, 100);
  const refused = b.submit({ side: 'sell', qty: 1 });
  assert.deepEqual([refused.status, refused.reason], ['rejected', ORDER_REASONS.noShort]);
  b.submit({ side: 'buy', qty: 2 });
  b.onPrice(2, 100);
  const sell = b.submit({ side: 'sell', qty: 5 });
  const after = b.submit({ side: 'sell', qty: 1, type: 'limit', price: 120 });
  b.onPrice(3, 101);
  assert.deepEqual([sell.status, sell.filled.qty], ['filled', 2]);
  assert.equal(b.position.qty, 0);
  b.onPrice(4, 121);
  assert.deepEqual([after.status, after.reason], ['cancelled', ORDER_REASONS.shortGone]);
  assert.equal(b.position.qty, 0);
  // bad input never throws
  const bad = [
    { side: 'hold', qty: 1 },
    { side: 'buy', qty: 0 },
    { side: 'buy', qty: NaN },
    { side: 'buy', qty: 1, type: 'limit' },
    { side: 'buy', qty: 1, type: 'iceberg' },
    undefined,
  ];
  for (const o of bad) assert.equal(b.submit(o).status, 'rejected');
  assert.equal(b.orders.length, 0);
});

test('broker: commission, fee and slippage add up', () => {
  const b = new Broker({ capital: 5000, commission: 0.001, fee: 1, slippage: 0.5 });
  b.onPrice(1, 100);
  b.submit({ side: 'buy', qty: 10 });
  b.onPrice(2, 100);
  b.submit({ side: 'sell', qty: 10 });
  b.onPrice(3, 110);
  assert.deepEqual(b.fills.map((f) => f.price), [100.5, 109.5]);
  near(b.fills[0].cost, 0.001 * 10 * 100.5 + 1);
  near(b.fills[1].cost, 0.001 * 10 * 109.5 + 1);
  const [tr] = b.trades;
  near(tr.pnl, 90 - 2.005 - 2.095);
  near(tr.cost, 4.1);
  near(tr.pnlPct, (85.9 / 1005) * 100);
  near(b.equity, 5000 + 85.9);
  near(b.cash, b.equity);
  // limits never pay slippage
  b.submit({ side: 'buy', qty: 1, type: 'limit', price: 100 });
  b.onPrice(4, 101);
  b.onPrice(5, 99);
  assert.equal(b.fills.at(-1).price, 100);
});

test('broker: fill prices are rounded to the tick size, stops against you', () => {
  const b = new Broker({ tickSize: 0.5, slippage: 0.3 });
  b.onPrice(1, 100);
  b.submit({ side: 'buy', qty: 1 });
  b.onPrice(2, 100);
  assert.equal(b.fills.at(-1).price, 100.5, 'market: 100.3 to the nearest tick');
  b.submit({ side: 'buy', qty: 1, type: 'stop', price: 101.2 });
  b.onPrice(3, 101.3);
  assert.equal(b.fills.at(-1).price, 102, 'stop buy: 101.6 rounded up');
  b.submit({ side: 'sell', qty: 1, type: 'stop', price: 99.4 });
  b.onPrice(4, 99.4);
  assert.equal(b.fills.at(-1).price, 99, 'stop sell: 99.1 rounded down');
  b.submit({ side: 'buy', qty: 1, type: 'limit', price: 98.2 });
  b.onPrice(5, 98.5);
  b.onPrice(6, 97);
  assert.equal(b.fills.at(-1).price, 98, 'limit buy: the tick at or below the limit');
  const fine = new Broker({ tickSize: 0.1 });
  fine.onPrice(1, 1);
  fine.submit({ side: 'buy', qty: 1 });
  fine.onPrice(2, 100.33);
  assert.equal(fine.fills[0].price, 100.3, 'no float noise');
});

test('broker: MAE and MFE are the worst and best move while a lot was open', () => {
  const b = new Broker();
  b.onPrice(1, 100);
  b.submit({ side: 'buy', qty: 1 });
  feed(b, [100, 102, 97, 105, 101]);
  b.submit({ side: 'sell', qty: 3 });
  feed(b, [103, 99, 104, 98]);
  const [long, short] = b.trades;
  assert.deepEqual([long.mae, long.mfe], [3, 5]);
  assert.deepEqual([short.entry.price, short.mae, short.mfe], [103, 1, 5]);
  // bar extremes count
  const c = new Broker();
  c.onBar(1, 100, 100, 100, 100);
  c.submit({ side: 'sell', qty: 1 });
  c.onBar(2, 100, 103, 99, 101);
  c.onBar(3, 101, 102, 94, 95);
  assert.deepEqual([c.trades[0].mae, c.trades[0].mfe], [3, 6]);
});

test('broker: snapshot and restore give back the state, and the run continues identically', () => {
  const opts = { commission: 0.0005, slippage: 0.1, tickSize: 0.1 };
  const next = (b) => (b.time === b.time ? b.time + 1 : 1);
  const drive = (b, n, seed) => {
    const rand = rng(seed);
    const p = () => 100 + Math.round((rand() - 0.5) * 400) / 10;
    for (let k = 0; k < n; k++) {
      const r = rand();
      if (r < 0.1) b.submit({ side: rand() < 0.5 ? 'buy' : 'sell', qty: 1 + Math.floor(rand() * 3), tag: `m${k}` });
      else if (r < 0.18) b.submit({ side: rand() < 0.5 ? 'buy' : 'sell', qty: 1, type: rand() < 0.5 ? 'limit' : 'stop', price: p() });
      else if (r < 0.22) b.setStop(b.position.qty > 0 ? b.last - 5 : b.last + 5);
      else if (r < 0.26) b.setTarget(b.position.qty > 0 ? b.last + 5 : b.last - 5);
      else if (r < 0.28) b.cancelAll();
      if (rand() < 0.5) b.onPrice(next(b), p(), 1);
      else {
        const o = p();
        const c = p();
        b.onBar(next(b), o, Math.max(o, c) + 3, Math.min(o, c) - 3, c);
      }
    }
    return structuredClone(state(b));
  };
  const state = (b) => ({
    trades: b.trades,
    fills: b.fills,
    orders: b.orders,
    count: b.orderCount,
    equity: b.equity,
    cash: b.cash,
    position: b.position,
    stop: b.stop,
    target: b.target,
    last: b.last,
    time: b.time,
  });
  const b = new Broker(opts);
  drive(b, 300, 77);
  assert.ok(b.fills.length > 20);
  const snap = b.snapshot();
  const at = structuredClone(state(b));
  const first = drive(b, 300, 78);
  assert.notDeepEqual(first, at);
  b.restore(snap);
  assert.deepEqual(structuredClone(state(b)), at, 'back where it was');
  assert.deepEqual(drive(b, 300, 78), first, 'and on again the same way');
  const fresh = new Broker(opts);
  fresh.restore(snap);
  assert.deepEqual(drive(fresh, 300, 78), first, 'a new broker restored from it too');
  // the snapshot is a copy both ways
  snap.fills.length = 0;
  snap.lots.length = 0;
  assert.equal(b.fills.length, first.fills.length);
  const again = new Broker(opts);
  again.restore(snap);
  assert.equal(again.fills.length, 0);
  b.reset();
  assert.deepEqual([b.fills.length, b.trades.length, b.orders.length, b.equity, b.position.side], [0, 0, 0, 10_000, 'flat']);
});

/* ───────────── Runner ───────────── */

/** A strategy that trades at random (seeded), and tells `notes` when it moves the stop and target. */
function randomStrategy(seed, notes = null) {
  return {
    id: 'random-test',
    name: 'Random',
    inputs: { seed: { type: 'int', label: 'Seed', default: seed } },
    init(ctx) {
      ctx.state.rand = rng(ctx.inputs.seed);
    },
    onBar(ctx) {
      const rand = ctx.state.rand;
      const c = ctx.close;
      const span = Math.max(1, ctx.high - ctx.low) * 2;
      const q = ctx.position.qty;
      const r = rand();
      if (r < 0.12) ctx.buy({ qty: 1 + Math.floor(rand() * 3), tag: 'b' });
      else if (r < 0.24) ctx.sell({ qty: 1 + Math.floor(rand() * 3), tag: 's' });
      else if (r < 0.32) ctx.buy({ limit: c - rand() * span });
      else if (r < 0.4) ctx.sell({ limit: c + rand() * span, qty: 1 });
      else if (r < 0.48) ctx.buy({ stop: c + rand() * span, qty: 2 });
      else if (r < 0.56) ctx.sell({ stop: c - rand() * span });
      else if (r < 0.68) {
        if (q) {
          notes?.level();
          ctx.setStop(q > 0 ? c - rand() * span : c + rand() * span);
          ctx.setTarget(q > 0 ? c + rand() * span : c - rand() * span);
        }
      } else if (r < 0.74) ctx.exit({ tag: 'x' });
      else if (r < 0.78) ctx.cancelAll();
    },
  };
}

/** Lowest low and highest high of source rows [p0, p1). */
function rowRange(sources, p0, p1) {
  let lo = Infinity;
  let hi = -Infinity;
  let base = 0;
  for (const s of sources) {
    for (let i = Math.max(0, p0 - base); i < Math.min(s.length, p1 - base); i++) {
      lo = Math.min(lo, s.low[i]);
      hi = Math.max(hi, s.high[i]);
    }
    base += s.length;
  }
  return [lo, hi];
}

/** The rows of every source at or before `time`. */
function cut(sources, time) {
  return sources.map((s) => s.slice(0, s.lowerBound(time + 1e-9))).filter((s) => s.length);
}

const CASES = [
  { name: 'ticks 1m', sources: () => [ticks(5000, 3)], timeframe: '1m' },
  { name: 'ticks 15m', sources: () => [ticks(5000, 4)], timeframe: '15m' },
  { name: 'ticks as they are', sources: () => [ticks(2500, 6)], timeframe: null },
  { name: 'ticks 100t', sources: () => [ticks(5000, 8)], timeframe: '100t' },
  { name: 'mixed 1h', sources: () => mixed(5), timeframe: '1h' },
  { name: 'mixed 15m', sources: () => mixed(9), timeframe: '15m' },
  { name: 'mixed 1D', sources: () => mixed(10), timeframe: '1D', utcOffset: 9 * HOUR },
  { name: 'mixed as they are', sources: () => mixed(11), timeframe: null },
];

test('feedRows: rows [p0, p1) reach the broker in order, ticks as prices and bars as bars, across sources', () => {
  const sources = mixed(3);
  const replay = { sources };
  const all = sources.flatMap((s) => rows(s).map((r) => (s.aliased ? ['price', r[0], r[4], r[5]] : ['bar', r[0], r[1], r[2], r[3], r[4]])));
  const calls = [];
  const stub = { onPrice: (...a) => calls.push(['price', ...a]), onBar: (...a) => calls.push(['bar', ...a]) };
  const rand = rng(4);
  for (let k = 0; k < 40; k++) {
    const p0 = Math.floor(rand() * all.length);
    const p1 = Math.min(all.length, p0 + Math.floor(rand() * 3000));
    calls.length = 0;
    feedRows(replay, stub, p0, p1);
    assert.deepEqual(calls, all.slice(p0, p1));
  }
});

test('backtest: every fill comes from rows after the bar its order was decided on, at a price that was there', () => {
  for (const c of CASES) {
    for (const seed of [1, 2, 3]) {
      let bt = null;
      // Count the rows the broker is fed, independently of the replay.
      let fed = 0;
      let level = { row: 0, time: -Infinity };
      const decided = new Map();
      const notes = { level: () => (level = { row: fed, time: bt.broker.time }) };
      bt = new Backtest({ sources: c.sources(), timeframe: c.timeframe, utcOffset: c.utcOffset, strategy: randomStrategy(seed, notes), capital: 1e6 });
      const { broker } = bt;
      const onPrice = broker.onPrice.bind(broker);
      const onBar = broker.onBar.bind(broker);
      broker.onPrice = (...a) => (fed++, onPrice(...a));
      broker.onBar = (...a) => (fed++, onBar(...a));
      broker.on('order', (o) => {
        if (decided.has(o.id)) return;
        assert.equal(fed, bt.replay.position, 'the strategy decides once every row of its bar was fed, and no more');
        decided.set(o.id, { row: fed, time: broker.time });
      });
      let checked = 0;
      broker.on('fill', (f) => {
        const row = fed - 1; // the row being fed
        const from = f.orderId === null ? level : decided.get(f.orderId);
        const where = `${c.name} seed ${seed} fill ${checked}`;
        assert.ok(row >= from.row, `${where}: row ${row} comes after the decision, made with ${from.row} rows`);
        if (c.timeframe && !timeframeById.get(c.timeframe).ticks) assert.ok(f.time > from.time, `${where}: strictly later`);
        else assert.ok(f.time >= from.time, where);
        // a price of this row, or between it and the row before (a resting limit fills at its own price)
        const [lo, hi] = rowRange(bt.replay.sources, Math.max(0, row - 1), row + 1);
        assert.ok(f.price >= lo - 1e-9 && f.price <= hi + 1e-9, `${where}: ${f.price} in [${lo}, ${hi}]`);
        checked++;
      });
      bt.run();
      assert.ok(checked > 10, `${c.name}: ${checked} fills`);
    }
  }
});

test('backtest: data after `to` cannot change anything before it', () => {
  const rand = rng(21);
  for (const c of CASES) {
    const sources = c.sources();
    const first = sources[0].time[0];
    const last = sources.at(-1).lastTime;
    for (const seed of [4, 5]) {
      const T = first + (0.3 + rand() * 0.6) * (last - first);
      const base = { timeframe: c.timeframe, utcOffset: c.utcOffset, commission: 0.0007, slippage: 0.5, capital: 1e6 };
      const a = runBacktest({ ...base, sources, strategy: randomStrategy(seed), to: T });
      const b = runBacktest({ ...base, sources: cut(sources, T), strategy: randomStrategy(seed) });
      assert.ok(a.to <= T, c.name);
      assert.ok(a.fills.length > 5, c.name);
      assert.deepEqual(a.fills, b.fills.slice(0, a.fills.length), `${c.name}: the same fills up to T`);
      for (const f of b.fills.slice(a.fills.length)) assert.ok(f.time >= a.to, `${c.name}: only the bar cut at T adds fills`);
      const closedBy = (r, t) => r.trades.filter((x) => x.exit && x.exit.time <= t);
      assert.deepEqual(closedBy(a, a.to), closedBy(b, a.to), c.name);
      assert.deepEqual(a.equity.value, b.equity.value.slice(0, a.equity.length), c.name);
    }
  }
});

test('backtest: the strategy sees the bars resample() makes, complete, and none later', () => {
  for (const c of CASES.filter((x) => x.timeframe && !timeframeById.get(x.timeframe).ticks)) {
    const sources = c.sources();
    const tf = timeframeById.get(c.timeframe);
    const expected = rows(resample(sources, tf, c.utcOffset ?? 0));
    for (const from of [undefined, sources[0].time[0] + (sources.at(-1).lastTime - sources[0].time[0]) / 2]) {
      const seen = [];
      let at = -1;
      const strategy = {
        id: 'watch',
        onBar(ctx) {
          assert.equal(ctx.i, ctx.data.length - 1);
          if (at < 0) at = ctx.i;
          seen.push([ctx.time, ctx.open, ctx.high, ctx.low, ctx.close, ctx.volume]);
          // and everything before it is untouched
          if (seen.length % 97 === 0) assert.deepEqual(rows(ctx.data), expected.slice(0, ctx.i + 1));
        },
      };
      const r = runBacktest({ sources, timeframe: c.timeframe, utcOffset: c.utcOffset, strategy, from });
      assert.equal(at + seen.length, expected.length, c.name);
      assert.deepEqual(seen, expected.slice(at), c.name);
      assert.equal(r.bars, seen.length);
      if (from === undefined) assert.equal(at, 0);
      else {
        assert.ok(at > 0, 'warm-up bars come first');
        // the time of each bar's last row: when it closed
        const closeOf = new Map();
        for (const s of sources) for (let i = 0; i < s.length; i++) closeOf.set(bucketStart(s.time[i], tf, c.utcOffset ?? 0), s.time[i]);
        assert.ok(closeOf.get(expected[at][0]) >= from, `${c.name}: bar ${at} closes at or after from`);
        assert.ok(closeOf.get(expected[at - 1][0]) < from, `${c.name}: bar ${at - 1} closes before from`);
      }
    }
  }
});

test('backtest: equity, trades, fills and the position agree', () => {
  for (const c of CASES) {
    for (const seed of [7, 8]) {
      const capital = 50_000;
      const costs = { commission: 0.001, fee: 0.5, slippage: 0.25, tickSize: 0.5 };
      const r = runBacktest({ sources: c.sources(), timeframe: c.timeframe, utcOffset: c.utcOffset, strategy: randomStrategy(seed), capital, ...costs });
      const closed = r.trades.filter((t) => t.exit).reduce((s, t) => s + t.pnl, 0);
      const open = r.trades.filter((t) => !t.exit).reduce((s, t) => s + t.pnl, 0);
      near(r.equity.value[r.equity.length - 1], capital + closed + open, 1e-9, c.name);
      near(r.final.equity, capital + closed + open, 1e-9, c.name);
      near(r.stats.openPnl, open, 1e-9);
      near(r.stats.netProfit, closed, 1e-9);
      const held = r.fills.reduce((s, f) => s + (f.side === 'buy' ? f.qty : -f.qty), 0);
      near(held, r.final.position.qty, 1e-9, c.name);
      near(r.stats.costs, r.fills.reduce((s, f) => s + f.cost, 0), 1e-9);
      assert.equal(r.equity.length, r.bars + 1, 'the starting point, then one per bar');
      assert.equal(r.equity.value[0], capital);
      for (let i = 1; i < r.equity.length; i++) assert.ok(r.equity.time[i] >= r.equity.time[i - 1]);
      for (const f of r.fills) assert.equal(Math.round(f.price * 2), f.price * 2, 'on the tick grid');
    }
  }
});

test('backtest: a strategy that never trades leaves the equity flat', () => {
  const r = runBacktest({ sources: mixed(2), timeframe: '1h', strategy: { id: 'idle', onBar() {} }, capital: 1234 });
  assert.ok(r.bars > 100);
  assert.ok(r.equity.value.every((v) => v === 1234));
  const { trades, netProfit, exposure, maxDrawdown } = r.stats;
  assert.deepEqual([r.trades.length, r.fills.length, r.orders, trades, netProfit, exposure, maxDrawdown], [0, 0, 0, 0, 0, 0, 0]);
  assert.equal(r.final.position.side, 'flat');
  assert.ok(Number.isNaN(r.stats.sharpe), 'no variance, no ratio');
});

test('backtest: stepping by hand is runBacktest', () => {
  for (const c of CASES.slice(0, 5)) {
    const options = { sources: c.sources(), timeframe: c.timeframe, utcOffset: c.utcOffset, strategy: randomStrategy(3), commission: 0.001, from: undefined };
    const bt = new Backtest(options);
    let n = 0;
    while (bt.step()) {
      n++;
      assert.equal(bt.ctx.i, bt.replay.data.length - 1);
    }
    assert.equal(bt.step(), false, 'stays at the end');
    assert.equal(n, bt.bars);
    assert.deepEqual(bt.result(), runBacktest(options), c.name);
  }
});

test('backtest: ctx sizes, reverses and shares indicators', () => {
  const sources = [ticks(4000, 12)];
  const log = [];
  const strategy = {
    id: 'sizes',
    init(ctx) {
      ctx.state.a = ctx.indicator('sma', { length: 5 });
      ctx.state.b = ctx.indicator('sma', { length: 5, source: 'close' });
    },
    onBar(ctx) {
      const { a, b } = ctx.state;
      if (ctx.i === 3) assert.equal(a, b, 'identical (id, inputs) share one instance');
      if (ctx.i === 10) {
        // lazily created: worked out over every bar so far
        const late = ctx.indicator('ema', { length: 3 });
        assert.ok(late.value[ctx.i] === late.value[ctx.i]);
        let s = 0;
        for (let j = ctx.i - 4; j <= ctx.i; j++) s += ctx.data.close[j];
        near(a.value[ctx.i], s / 5);
      }
      if (ctx.i > 300) {
        let s = 0;
        for (let j = ctx.i - 4; j <= ctx.i; j++) s += ctx.data.close[j];
        near(a.value[ctx.i], s / 5, 1e-9, 'read through the handle after the arrays grew');
      }
      const step = ctx.i - 20;
      if (step === 0) log.push(['buy', ctx.close, ctx.equity, ctx.buy()]);
      if (step === 2) log.push(['sell', ctx.close, ctx.equity, ctx.sell({ tag: 'reverse' })]);
      if (step === 4) log.push(['qty', ctx.close, ctx.equity, ctx.buy({ qty: 1 })]);
      if (step === 6) log.push(['cash', ctx.close, ctx.position.qty, ctx.buy({ cash: 1000 })]);
      if (step === 8) log.push(['exit', ctx.close, ctx.equity, ctx.exit({ tag: 'out' })]);
      if (step === 10) log.push(['flat exit', ctx.close, ctx.equity, ctx.exit()]);
    },
  };
  const r = runBacktest({ sources, timeframe: '1m', strategy, size: { type: 'percent', value: 50 }, lot: 0.5, capital: 100_000 });
  const [buy, sell, qty, cash, exit, flat] = log;
  const lot = (q) => Math.floor(q / 0.5 + 1e-9) * 0.5;
  assert.equal(buy[3].qty, lot((buy[2] * 0.5) / buy[1]), '50 % of equity at the close, down to the lot');
  const long = buy[3].qty;
  assert.equal(sell[3].qty, long + lot((sell[2] * 0.5) / sell[1]), 'sell while long: close it and go short in one order');
  assert.equal(qty[3].qty, 1, 'an explicit quantity is exactly that');
  assert.ok(cash[2] < 0);
  assert.equal(cash[3].qty, -cash[2] + lot(1000 / cash[1]), 'buy while short: cover, then the size');
  assert.deepEqual([exit[3].reduceOnly, exit[3].tag, exit[3].side], [true, 'out', 'sell']);
  assert.equal(flat[3], null, 'nothing to exit');
  assert.equal(r.final.position.side, 'flat');
  assert.equal(r.trades.filter((t) => t.side === 'short').length > 0, true);
  // limit and stop orders from the options
  const placed = [];
  runBacktest({
    sources,
    timeframe: '5m',
    strategy: {
      id: 'kinds',
      onBar(ctx) {
        if (ctx.i === 2) placed.push(ctx.buy({ limit: ctx.close - 1, qty: 1 }), ctx.sell({ stop: ctx.close - 50, qty: 1 }));
      },
    },
  });
  assert.deepEqual(placed.map((o) => [o.type, o.status !== 'rejected']), [['limit', true], ['stop', true]]);
  // allowShort false: a sell without a quantity sells what is held
  const noShort = runBacktest({
    sources,
    timeframe: '5m',
    allowShort: false,
    strategy: {
      id: 'long-only',
      onBar(ctx) {
        if (ctx.i === 2) ctx.buy({ qty: 3 });
        if (ctx.i === 4) ctx.state.o = ctx.sell();
        if (ctx.i === 6) ctx.state.refused = ctx.sell();
        if (ctx.i === 7) assert.deepEqual([ctx.state.o.qty, ctx.state.refused.status, ctx.state.refused.reason], [3, 'rejected', ORDER_REASONS.noShort]);
      },
    },
  });
  assert.equal(noShort.final.position.qty, 0);
});

/* ───────────── Statistics ───────────── */

test('stats: hand-computed on a small list of trades and an equity curve', () => {
  const H = HOUR;
  const tr = (pnl, pnlPct, entry, exit) => {
    const t = { side: 'long', qty: 1, entry: { time: entry, price: 100 }, pnl, pnlPct, cost: 1 };
    if (exit !== undefined) t.exit = { time: exit, price: 100 };
    return t;
  };
  // listed out of order on purpose: streaks follow the exits
  const trades = [tr(-4, -4, 5 * H, 6 * H), tr(10, 10, 0, 2 * H), tr(6, 3, 3 * H, 4 * H), tr(-2, -1, 7 * H, 10 * H), { ...tr(3, 3, 11 * H), cost: 0.5 }];
  const D = Date.UTC(2026, 2, 2);
  const equity = {
    time: Float64Array.from([0, 1, 2, 3, 4], (k) => D + k * DAY),
    value: Float64Array.from([1000, 1100, 990, 1045, 1012]),
    length: 5,
  };
  const data = BarData.from([50, 52, 55, 60].map((c, i) => ({ time: i, open: i ? c - 1 : 50, high: c + 1, low: c - 2, close: c })));
  const s = summarize({ trades, equity, capital: 1000, data, exposureBars: 3 });
  assert.equal(s.netProfit, 10);
  assert.equal(s.netProfitPct, 1);
  assert.deepEqual([s.grossProfit, s.grossLoss, s.trades, s.wins, s.losses, s.winRate], [16, -6, 4, 2, 2, 0.5]);
  near(s.profitFactor, 16 / 6);
  assert.deepEqual([s.avgTrade, s.avgTradePct, s.avgWin, s.avgLoss], [2.5, 2, 8, -3]);
  near(s.payoff, 8 / 3);
  near(s.expectancy, 2.5 / 3);
  assert.deepEqual([s.largestWin, s.largestLoss, s.maxWinStreak, s.maxLossStreak], [10, -4, 2, 2]);
  assert.equal(s.avgHoldMs, 1.75 * H);
  assert.deepEqual([s.maxDrawdown, s.maxDrawdownPct, s.maxDrawdownFrom, s.maxDrawdownTo], [110, 10, D + DAY, D + 2 * DAY]);
  assert.deepEqual([...drawdownSeries(equity)].map((v) => +v.toFixed(9)), [0, 0, -10, -5, -8]);
  const r = [0.1, -0.1, 1045 / 990 - 1, 1012 / 1045 - 1];
  const mean = r.reduce((a, b) => a + b) / 4;
  const sd = Math.sqrt(r.reduce((a, b) => a + (b - mean) ** 2, 0) / 3);
  const down = Math.sqrt(r.reduce((a, b) => a + Math.min(b, 0) ** 2, 0) / 4);
  near(s.sharpe, (mean / sd) * Math.sqrt(365.25), 1e-9, 'four returns over four days: 365.25 a year');
  near(s.sortino, (mean / down) * Math.sqrt(365.25));
  near(s.cagr, ((1012 / 1000) ** (365.25 / 4) - 1) * 100);
  assert.equal(s.exposure, 0.75);
  near(s.buyHoldPct, 20);
  assert.deepEqual([s.costs, s.open, s.openPnl], [4.5, 1, 3]);
});

test('stats: no trades, only wins, a single day', () => {
  const none = summarize();
  assert.deepEqual([none.trades, none.netProfit, none.grossProfit, none.maxWinStreak, none.open, none.costs], [0, 0, 0, 0, 0, 0]);
  const undefinedHere = ['winRate', 'avgTrade', 'profitFactor', 'payoff', 'expectancy', 'largestWin', 'maxDrawdown', 'sharpe', 'sortino', 'cagr'];
  for (const key of [...undefinedHere, 'exposure', 'buyHoldPct', 'avgHoldMs']) assert.ok(Number.isNaN(none[key]), key);
  assert.ok(Object.values(none).every((v) => typeof v === 'number'));
  assert.doesNotThrow(() => summarize({ trades: [null, 3, {}], equity: { time: [], value: [] } }));

  const win = (pnl, exit) => ({ pnl, pnlPct: 1, cost: 0, entry: { time: 0 }, exit: { time: exit } });
  const wins = summarize({ trades: [win(5, 1), win(1, 3)], capital: 100 });
  assert.deepEqual([wins.profitFactor, wins.winRate, wins.maxWinStreak, wins.maxLossStreak, wins.largestWin], [Infinity, 1, 2, 0, 5]);
  for (const key of ['avgLoss', 'payoff', 'expectancy', 'largestLoss']) assert.ok(Number.isNaN(wins[key]), key);

  const D = Date.UTC(2026, 2, 2, 1);
  const oneDay = { time: Float64Array.from([D, D + HOUR, D + 2 * HOUR, D + 3 * HOUR]), value: Float64Array.from([100, 101, 99, 102]), length: 4 };
  const day = summarize({ equity: oneDay, capital: 100 });
  assert.ok(Number.isNaN(day.sharpe) && Number.isNaN(day.sortino) && Number.isNaN(day.cagr));
  near(day.maxDrawdownPct, (2 / 101) * 100);
});

test('stats: Sharpe is annualised by the trading days a year actually has', () => {
  const rand = rng(3);
  const returns = Array.from({ length: 260 }, () => (rand() - 0.48) * 0.02);
  const curve = (weekdays) => {
    const time = [];
    const value = [];
    let v = 1000;
    let t = Date.UTC(2025, 0, 6, 12); // a Monday
    time.push(t - DAY);
    value.push(v);
    for (const r of returns) {
      v *= 1 + r;
      time.push(t);
      value.push(v);
      t += DAY;
      if (weekdays) while ([0, 6].includes(new Date(t).getUTCDay())) t += DAY;
    }
    return { time: Float64Array.from(time), value: Float64Array.from(value), length: time.length };
  };
  const all = summarize({ equity: curve(false) });
  const week = summarize({ equity: curve(true) });
  // 260 returns over 260 calendar days, against 260 returns over 52 weeks less two days
  near(all.sharpe / week.sharpe, Math.sqrt(365.25 / ((260 / 362) * 365.25)), 1e-9);
  near(week.sharpe / all.sharpe, Math.sqrt(261 / 365.25), 0.01, 'about 260 trading days a year against 365');
  assert.ok(Number.isFinite(all.sortino) && Math.sign(all.sortino) === Math.sign(all.sharpe));
});

/* ───────────── Built-in strategies ───────────── */

test('built-in strategies run on the demo feed, deterministically and sensibly', async () => {
  const feed = new DemoFeed({ ticks: 60_000 });
  for (const tf of ['5m', '1h', '1D']) {
    const sources = feed.replaySources('FABLE', tf);
    for (const id of ['ma-cross', 'breakout', 'rsi-reversion']) {
      const def = strategies.get(id);
      assert.ok(def.name && def.title && def.description && def.inputs, id);
      const o = { sources, timeframe: tf, utcOffset: feed.utcOffset, strategy: id, commission: 0.0005, lot: 1 };
      const r = runBacktest(o);
      assert.deepEqual(r, runBacktest(o), `${id} ${tf}: deterministic`);
      assert.equal(r.strategy.id, id);
      assert.ok(r.bars > 100, `${id} ${tf}: ${r.bars} bars`);
      assert.ok(r.stats.trades > 0, `${id} ${tf}: trades`);
      assert.ok(r.trades.every((t) => t.side === 'long'), 'long only by default');
      assert.ok(r.trades.filter((t) => !t.exit).length <= 1, 'one position at a time');
      assert.ok(r.fills.every((f) => Number.isInteger(f.qty) && f.qty > 0), 'whole lots');
      assert.ok(r.fills.every((f, k) => f.side === (k % 2 ? 'sell' : 'buy')), 'in, out, in, out');
      assert.ok(r.trades.every((t) => !t.exit || t.exit.time >= t.entry.time));
      assert.ok(Number.isFinite(r.stats.netProfit) && r.stats.maxDrawdownPct >= 0 && r.stats.maxDrawdownPct < 100);
      assert.ok(r.stats.exposure > 0 && r.stats.exposure <= 1);
      assert.equal(normalizeTrades(r.trades).trades.length, r.trades.length);
      if (id === 'rsi-reversion') {
        for (const t of r.trades.filter((x) => x.exitReason === 'protective stop')) assert.ok(t.exit.price <= t.entry.price, 'a stop below the entry');
      }
    }
  }
  const sources = feed.replaySources('FABLE', '1h');
  const both = runBacktest({ sources, timeframe: '1h', strategy: 'ma-cross', inputs: { shorts: true, average: 'ema', fast: 10, slow: 30 } });
  assert.ok(both.trades.some((t) => t.side === 'short') && both.trades.some((t) => t.side === 'long'));
  assert.deepEqual(both.strategy.inputs, { average: 'ema', fast: 10, slow: 30, shorts: true });
  assert.ok(both.stats.exposure > 0.9, 'always in the market once it starts');
  const stopped = runBacktest({ sources, timeframe: '1h', strategy: 'rsi-reversion', inputs: { stop: 1 } });
  const loose = runBacktest({ sources, timeframe: '1h', strategy: 'rsi-reversion', inputs: { stop: 0 } });
  assert.ok(stopped.trades.some((t) => t.exitReason === 'protective stop'));
  assert.ok(!loose.trades.some((t) => t.exitReason === 'protective stop'));
});
