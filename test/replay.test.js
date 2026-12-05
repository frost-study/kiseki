import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BarData } from '../src/core/BarData.js';
import { DemoFeed } from '../src/data/feed.js';
import { aggregateTicks, resample, timeframeById } from '../src/data/timeframes.js';
import { Replay, tradesBefore } from '../src/replay/Replay.js';
import { ReplayPlayer } from '../src/replay/ReplayPlayer.js';
import { TradeMarkers } from '../src/trades/TradeMarkers.js';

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

/** Ticks with uneven gaps, shared timestamps and a closed stretch every so often. */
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

const rows = (d, n = d.length) => Array.from({ length: n }, (_, i) => [d.time[i], d.open[i], d.high[i], d.low[i], d.close[i], d.volume[i]]);

/** What the bars must be after `position` rows, built from nothing but those rows. */
function expected(sources, tf, position, offset = 0) {
  const cut = [];
  let left = position;
  for (const s of sources) {
    cut.push(s.slice(0, Math.min(s.length, left)));
    left = Math.max(0, left - s.length);
  }
  if (!tf) return cut.flatMap((s) => rows(s));
  if (tf.ticks) return rows(aggregateTicks(cut[0], tf.ticks));
  return rows(resample(cut, tf, offset));
}

test('BarData.truncate: the bars before the cut and their min / max index are kept', () => {
  const d = new BarData();
  for (let i = 0; i < 1000; i++) d.push(i, i, i + (i === 900 ? 5000 : 2), i - 1, i, 1);
  assert.equal(d.range(0, 999).max, 5900);
  d.truncate(700);
  assert.equal(d.length, 700);
  assert.deepEqual(d.range(0, 999), { min: -1, max: 701 });
  d.push(700, 700, 9000, 1, 700, 1);
  assert.deepEqual(d.range(0, 999), { min: -1, max: 9000 });
  d.truncate(5000); // longer than the data: nothing happens
  assert.equal(d.length, 701);
  const s = d.slice(10, 13);
  assert.deepEqual(rows(s).map((r) => r[0]), [10, 11, 12]);
});

test('replay: with every row applied, the bars equal a plain aggregation', () => {
  const src = ticks(6000);
  for (const id of ['tick', '10t', '100t', '1s', '15s', '1m', '15m', '1h', '1D', '1W', '1M']) {
    const tf = timeframeById.get(id);
    const replay = new Replay({ sources: [src], timeframe: id, utcOffset: 9 * HOUR });
    replay.seekTo(replay.length);
    assert.ok(replay.done);
    assert.deepEqual(rows(replay.data), expected([src], tf, src.length, 9 * HOUR), id);
    assert.equal(replay.data.aliased, id === 'tick');
  }
});

test('replay: any path to a row gives the bars built from the rows before it, and nothing later', () => {
  const src = ticks(3000, 7);
  for (const id of ['tick', '10t', '5s', '1m', '1h', '1D', null]) {
    const tf = id ? timeframeById.get(id) : null;
    const replay = new Replay({ sources: [src], timeframe: id });
    const rand = rng(42);
    for (let k = 0; k < 120; k++) {
      const r = rand();
      if (r < 0.3) replay.seekTo(Math.floor(rand() * (src.length + 1)));
      else if (r < 0.45) replay.seek(src.time[Math.floor(rand() * src.length)]);
      else if (r < 0.65) replay.step(Math.floor(rand() * 40));
      else if (r < 0.85) replay.stepBar();
      else replay.stepBarBack();
      assert.deepEqual(rows(replay.data), expected([src], tf, replay.position), `${id} step ${k} at ${replay.position}`);
    }
  }
});

test('replay: seek takes every row at or before the time; time and horizon bracket the cursor', () => {
  const src = BarData.ticks();
  for (const [t, p] of [[0, 1], [10, 2], [10, 3], [10, 4], [25, 5]]) src.push(t, p, p, p, p, 1);
  const replay = new Replay({ sources: [src], timeframe: 'tick' });
  assert.ok(Number.isNaN(replay.time));
  assert.equal(replay.horizon, 0);
  replay.seek(10);
  assert.deepEqual([replay.position, replay.time, replay.horizon], [4, 10, 25]);
  replay.seek(9);
  assert.deepEqual([replay.position, replay.time, replay.horizon], [1, 0, 10]);
  replay.seek(1e9);
  assert.deepEqual([replay.position, replay.horizon, replay.done], [5, Infinity, true]);
  replay.seek(-5);
  assert.deepEqual([replay.position, replay.data.length], [0, 0]);
});

test('replay: stepBar completes the forming bar, then takes whole bars; stepBarBack drops the last one', () => {
  const src = ticks(2000, 3);
  const full = resample([src], timeframeById.get('1m'));
  const replay = new Replay({ sources: [src], timeframe: '1m' });
  replay.seek(full.time[5] + 20_000); // somewhere inside bar 5 (or in the lull before bar 6)
  const inside = replay.data.length;
  replay.stepBar();
  assert.deepEqual(rows(replay.data), rows(full, replay.data.length), 'every bar shown is complete');
  assert.ok(replay.data.length === inside || replay.data.length === inside + 1);
  const n = replay.data.length;
  replay.stepBar();
  assert.equal(replay.data.length, n + 1);
  assert.deepEqual(rows(replay.data), rows(full, n + 1));
  replay.stepBarBack();
  assert.deepEqual(rows(replay.data), rows(full, n));
  replay.stepBarBack();
  assert.deepEqual(rows(replay.data), rows(full, n - 1));
  // tick bars: always a multiple of the bar size after a bar step
  const tb = new Replay({ sources: [src], timeframe: '100t' });
  tb.seekTo(250);
  tb.stepBar();
  assert.equal(tb.position, 300);
  tb.stepBar();
  assert.equal(tb.position, 400);
  tb.stepBarBack();
  assert.equal(tb.position, 300);
  assert.equal(tb.data.length, 3);
});

test('replay: a sink that applies the reported bars ends up with the same data', () => {
  const src = ticks(4000, 11);
  for (const id of ['tick', '100t', '1m', '1h']) {
    const replay = new Replay({ sources: [src], timeframe: id });
    replay.seekTo(500);
    const mirror = replay.data.clone();
    let appended = 0;
    const sink = {
      append: (b) => (appended++, mirror.push(b.time, b.open, b.high, b.low, b.close, b.volume)),
      update: (b) => {
        assert.equal(b.time, mirror.lastTime, 'an update is always for the last bar');
        mirror.setLast(b.open, b.high, b.low, b.close, b.volume);
      },
    };
    const at = replay.data.length;
    while (!replay.done) replay.advanceTo(replay.horizon + 30_000, sink);
    assert.equal(replay.data.length, at, 'with a sink the engine leaves the writing to it');
    assert.deepEqual(rows(mirror), expected([src], timeframeById.get(id), src.length), id);
    assert.equal(appended, mirror.length - at);
  }
});

test('replay: sources of different resolution are chained (hourly, then minutes, then ticks)', () => {
  const tk = ticks(3000, 5, T0 + 40 * DAY);
  const minutes = new BarData();
  for (let t = T0 + 30 * DAY; t < tk.time[0] - MIN; t += MIN) minutes.push(t, 10, 12, 9, 11, 3);
  const hours = new BarData();
  for (let t = T0; t < T0 + 30 * DAY; t += HOUR) hours.push(t, 20, 25, 15, 21, 100);
  const sources = [hours, minutes, tk];
  const tf = timeframeById.get('1D');
  const full = resample(sources, tf);
  const replay = new Replay({ sources, timeframe: '1D' });
  assert.equal(replay.length, hours.length + minutes.length + tk.length);
  const rand = rng(9);
  for (let k = 0; k < 60; k++) {
    replay.seekTo(Math.floor(rand() * (replay.length + 1)));
    assert.deepEqual(rows(replay.data), expected(sources, tf, replay.position));
  }
  replay.seek(Infinity);
  assert.deepEqual(rows(replay.data), rows(full));
  // the cut can fall in any source
  replay.seek(hours.time[100]);
  assert.equal(replay.position, 101);
  replay.seek(tk.time[10]);
  assert.equal(replay.time, tk.time[10]);
});

test('replay: the demo feed replays to the history it serves', async () => {
  const feed = new DemoFeed({ ticks: 20_000, fineDays: 4 });
  for (const id of ['100t', '5s', '5m', '1h', '1D']) {
    const history = await feed.history('FABLE', id);
    const replay = new Replay({ sources: feed.replaySources('FABLE', id), timeframe: id, utcOffset: feed.utcOffset });
    replay.seek(Infinity);
    assert.equal(replay.data.length, history.length, id);
    for (let i = 0; i < history.length; i++) {
      assert.deepEqual(
        [replay.data.time[i], replay.data.open[i], replay.data.high[i], replay.data.low[i], replay.data.close[i]],
        [history.time[i], history.open[i], history.high[i], history.low[i], history.close[i]],
        `${id} bar ${i}`,
      );
    }
  }
});

test('tradesBefore: later fills are left out and an exit still to come leaves an open position', () => {
  const list = [
    { time: 100, price: 1, side: 'buy' },
    { time: 300, price: 2, side: 'sell' },
    { id: 'a', side: 'long', entry: { time: 150, price: 1 }, exit: { time: 250, price: 3 } },
    { id: 'b', side: 'short', entry: { time: 400, price: 1 } },
  ];
  assert.deepEqual(tradesBefore(list, 200), [list[0], { id: 'a', side: 'long', entry: { time: 150, price: 1 } }]);
  assert.deepEqual(tradesBefore(list, 251), [list[0], list[2]]);
  assert.deepEqual(tradesBefore(list, Infinity), list);
  assert.deepEqual(tradesBefore(list, 100), []);
});

/** The little of a chart that a player and TradeMarkers need when nothing is drawn. */
function stubChart(data = new BarData()) {
  const chart = {
    data,
    utcOffset: 0,
    sets: 0,
    events: [],
    emit: (type, payload) => chart.events.push([type, payload]),
    invalidate() {},
    setData(d) {
      chart.data = d;
      chart.sets++;
    },
    append: (b) => chart.data.push(b.time, b.open, b.high, b.low, b.close, b.volume),
    update: (b) => chart.data.setLast(b.open, b.high, b.low, b.close, b.volume),
    markers: { until: Infinity },
    timeScale: { rightIndex: 0, indexToTime: () => 0, timeToIndex: () => 0 },
  };
  chart.trades = new TradeMarkers(chart);
  return chart;
}

test('chart.trades.until: fills appear when their time comes, and the position is the one held then', () => {
  const chart = stubChart();
  chart.data.push(0, 10, 10, 10, 10, 1);
  const list = [
    { time: 100, price: 10, side: 'buy', qty: 2 },
    { side: 'long', qty: 1, entry: { time: 150, price: 12 }, exit: { time: 250, price: 15 } },
    { time: 300, price: 20, side: 'sell', qty: 3 },
  ];
  chart.trades.set(list);
  assert.equal(chart.trades.count, 4);
  chart.trades.until = 200;
  assert.equal(chart.trades.count, 2);
  assert.equal(chart.trades.position().qty, 3);
  assert.deepEqual(chart.trades.items, list, 'the list itself is whole');
  chart.trades.until = 260;
  assert.equal(chart.trades.count, 3);
  assert.equal(chart.trades.position().qty, 2);
  // adding while cut keeps the hidden entries
  chart.trades.add({ time: 50, price: 9, side: 'buy', qty: 1 });
  assert.equal(chart.trades.items.length, 4);
  assert.equal(chart.trades.count, 4);
  chart.trades.until = Infinity;
  assert.equal(chart.trades.count, 5);
  assert.equal(chart.trades.position().qty, 0);
});

test('player: seeks set the data, playing feeds the chart like a live feed, stop gives the data back', () => {
  const src = ticks(3000, 13);
  const full = resample([src], timeframeById.get('1m'));
  const chart = stubChart(full);
  const player = new ReplayPlayer(chart, { sources: [src], timeframe: '1m', speed: 1 });
  const seen = [];
  player.on('time', (e) => seen.push(e.position));
  player.seek(full.time[10] - 1);
  assert.equal(chart.data, player.replay.data);
  assert.equal(chart.sets, 1);
  assert.deepEqual(rows(chart.data), rows(full, 10));
  assert.equal(chart.trades.until, player.horizon);
  assert.equal(chart.markers.until, player.horizon);

  // forward moves never set the data again
  player.stepBar();
  player.step(3);
  player.seek(full.time[14]);
  assert.equal(chart.sets, 1);
  assert.deepEqual(rows(chart.data), expected([src], timeframeById.get('1m'), player.position));
  // a move back does
  player.stepBarBack();
  assert.equal(chart.sets, 2);
  assert.deepEqual(rows(chart.data), expected([src], timeframeById.get('1m'), player.position));

  // one second at 1 bar/s moves the clock by one bar's time
  const before = player.time;
  let applied = 0;
  for (let i = 0; i < 10; i++) applied += player.tick(100);
  assert.ok(applied > 0);
  assert.ok(player.time > before && player.time <= before + MIN, 'no further than one bar of source time');
  assert.equal(chart.sets, 2);
  assert.deepEqual(rows(chart.data), expected([src], timeframeById.get('1m'), player.position));
  assert.equal(seen.at(-1), player.position);

  let ended = 0;
  player.on('end', () => ended++);
  player.speed = 1e6;
  for (let i = 0; i < 1000 && !player.done; i++) player.tick(100);
  assert.ok(player.done);
  assert.equal(ended, 1);
  assert.deepEqual(rows(chart.data), rows(full));
  assert.equal(chart.trades.until, Infinity);

  player.stop();
  assert.equal(chart.data, full);
  assert.equal(player.active, false);
});

test('player: a closed market is not waited for (it costs one bar)', () => {
  // daily bars with weekends missing, replayed as they are
  const daily = new BarData();
  for (let d = 0; d < 21; d++) if (d % 7 < 5) daily.push(T0 + d * DAY, 1, 2, 0, 1, 1);
  const chart = stubChart(daily);
  const player = new ReplayPlayer(chart, { sources: [daily], speed: 2 });
  assert.equal(player.replay.barMs, DAY);
  player.seekTo(1);
  const counts = [];
  for (let s = 0; s < 6; s++) {
    for (let i = 0; i < 10; i++) player.tick(100); // one second
    counts.push(chart.data.length);
  }
  assert.deepEqual(counts, [3, 5, 7, 9, 11, 13], 'two bars every second, weekends included');
});
