import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runBacktest } from '../src/backtest/Backtest.js';
import { Broker } from '../src/backtest/Broker.js';
import { Practice } from '../src/backtest/Practice.js';
import { RuleError, normalizeDistance, ruleStrategy } from '../src/backtest/rules.js';
import { BarData } from '../src/core/BarData.js';
import { indicators } from '../src/core/Registry.js';
import { compileFormula } from '../src/formula/Formula.js';
import { Indicator } from '../src/indicators/Indicator.js';
import { formulaDefinition } from '../src/indicators/formula.js';
import '../src/indicators/equity.js';
import { resample, timeframeById } from '../src/data/timeframes.js';
import { Replay } from '../src/replay/Replay.js';
import { roundQuantity } from '../src/widgets/paper.js';
import { rulesFrom, testerConfig } from '../src/widgets/tester.js';

const MIN = 60_000;
const HOUR = 3_600_000;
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

/** Bars from closes: each opens at the previous close, with a small range around the two. */
function barsFrom(closes, step = HOUR, start = T0) {
  const d = new BarData();
  let prev = closes[0];
  closes.forEach((c, i) => {
    d.push(start + i * step, prev, Math.max(prev, c) + 0.5, Math.min(prev, c) - 0.5, c, 100);
    prev = c;
  });
  return d;
}

/** A random walk of minute bars. */
function walk(n, seed = 7, step = MIN) {
  const rand = rng(seed);
  const d = new BarData();
  let p = 500;
  for (let i = 0; i < n; i++) {
    const o = p;
    const c = Math.max(5, o + Math.round((rand() - 0.5) * 12));
    d.push(T0 + i * step, o, Math.max(o, c) + Math.round(rand() * 4), Math.min(o, c) - Math.round(rand() * 4), c, 1 + Math.floor(rand() * 9));
    p = c;
  }
  return d;
}

/** Ticks: one price per row, a few a minute. */
function ticks(n, seed = 3) {
  const rand = rng(seed);
  const d = BarData.ticks();
  let t = T0;
  let p = 500;
  for (let i = 0; i < n; i++) {
    t += 1 + Math.floor(rand() * 20_000);
    p = Math.max(5, p + Math.round((rand() - 0.5) * 6));
    d.push(t, p, p, p, p, 1);
  }
  return d;
}

/* ───────────── Attached stops and targets ───────────── */

test('broker: an attached stop stands from the fill on, in the very bar the entry filled in', () => {
  const b = new Broker({ capital: 10_000 });
  b.onBar(0, 100, 101, 99, 100);
  b.submit({ side: 'buy', qty: 10, attach: { stop: { distance: 3 }, target: { percent: 10 } } });
  assert.equal(b.stop, null, 'nothing is set before the fill');
  // Opens at 102 (the fill), rises to 103 first, then falls to 97: through the stop at 99.
  b.onBar(1, 102, 103, 97, 98);
  assert.deepEqual(b.fills.map((f) => [f.reason, f.price]), [['market', 102], ['protective stop', 99]]);
  assert.equal(b.position.side, 'flat');
  assert.equal(b.stop, null);
  assert.equal(b.target, null);
  assert.equal(b.equity, 10_000 - 30);
});

test('broker: attached levels are measured from the real fill price, percent or distance, on either side', () => {
  const b = new Broker({ slippage: 1 });
  b.onPrice(0, 200);
  b.submit({ side: 'sell', qty: 2, attach: { stop: { percent: 5 }, target: { distance: 20 } } });
  b.onPrice(1, 200); // fills at 199 (slippage against the seller)
  assert.equal(b.position.avgPrice, 199);
  assert.ok(Math.abs(b.stop - 199 * 1.05) < 1e-9);
  assert.equal(b.target, 179);
  b.onPrice(2, 185);
  assert.equal(b.position.side, 'short', 'not yet at the target');
  b.onPrice(3, 178);
  assert.deepEqual([b.fills.at(-1).reason, b.fills.at(-1).price], ['target', 179]);
});

test('broker: attached levels follow a reversal, and an order that only adds leaves them alone', () => {
  const b = new Broker();
  b.onPrice(0, 100);
  b.submit({ side: 'buy', qty: 1, attach: { stop: { distance: 5 } } });
  b.onPrice(1, 100);
  assert.equal(b.stop, 95);
  b.submit({ side: 'buy', qty: 1, attach: { stop: { distance: 1 } } });
  b.onPrice(2, 110);
  assert.equal(b.stop, 95, 'adding does not move the stop');
  b.submit({ side: 'sell', qty: 3, attach: { stop: { distance: 4 }, target: { distance: 0 } } });
  b.onPrice(3, 110);
  assert.equal(b.position.qty, -1);
  assert.equal(b.stop, 114);
  assert.equal(b.target, null, 'a distance of zero is no level');
  // A closing order's levels are not applied to nothing.
  b.submit({ side: 'buy', qty: 1, attach: { stop: { distance: 2 } } });
  b.onPrice(4, 110);
  assert.equal(b.position.side, 'flat');
  assert.equal(b.stop, null);
});

/* ───────────── Rules ───────────── */

test('rules: a rule that does not compile, has the wrong type, or no entry at all is a RuleError that says which', () => {
  assert.throws(() => ruleStrategy({}), (e) => e instanceof RuleError && e.rule === 'long');
  assert.throws(() => ruleStrategy({ long: 'close >' }), (e) => e instanceof RuleError && e.rule === 'long' && e.line === 1 && typeof e.template === 'string');
  assert.throws(() => ruleStrategy({ long: 'close > 1', exit: 'sma(close, 5)' }), (e) => e.rule === 'exit' && /condition/.test(e.template));
  assert.throws(() => ruleStrategy({ long: 'close > 1', stop: 'close > 1' }), (e) => e.rule === 'stop' && /number/.test(e.template));
  assert.throws(() => ruleStrategy({ short: 'close < 1', target: { formula: 'nonsense(' } }), (e) => e.rule === 'target');
  const s = ruleStrategy({ long: ' close > 10 ', stop: { atr: 2 }, target: 5 });
  assert.deepEqual(s.rules, { long: 'close > 10', stop: { formula: '2 * atr(14)' }, target: { percent: 5 } });
});

test('rules: normalizeDistance takes the shapes a stop or a target can be written in', () => {
  assert.equal(normalizeDistance(null), null);
  assert.equal(normalizeDistance(''), null);
  assert.equal(normalizeDistance(0), null);
  assert.deepEqual(normalizeDistance(3), { percent: 3 });
  assert.deepEqual(normalizeDistance({ percent: '2.5' }), { percent: 2.5 });
  assert.deepEqual(normalizeDistance({ atr: 1.5, length: 20 }), { formula: '1.5 * atr(20)' });
  assert.deepEqual(normalizeDistance('high - low'), { formula: 'high - low' });
  assert.equal(normalizeDistance({ formula: '  ' }), null);
});

test('rules: a bar is decided once it has closed, and the order fills at the next open', () => {
  //            0   1   2   3   4   5   6   7
  const data = barsFrom([10, 10, 12, 13, 14, 9, 8, 8]);
  const result = runBacktest({ sources: [data], strategy: ruleStrategy({ long: 'close > 11', exit: 'close < 10' }), capital: 1000, size: { type: 'units', value: 1 } });
  assert.equal(result.trades.length, 1);
  const [trade] = result.trades;
  // close > 11 first on bar 2: the entry fills at bar 3's open (= bar 2's close, 12). close < 10 on bar 5: out at bar 6's open (9).
  assert.deepEqual([trade.entry.time, trade.entry.price, trade.exit.time, trade.exit.price], [data.time[3], 12, data.time[6], 9]);
  assert.equal(trade.tag, 'Long rule');
  assert.equal(result.final.equity, 1000 - 3);
});

test('rules: short and cover mirror long and exit, a long signal reverses a short, and shorts can be switched off', () => {
  const data = barsFrom([10, 10, 8, 7, 7, 12, 13, 13, 8, 8]);
  const rules = { long: 'close > 11', short: 'close < 9' };
  const both = runBacktest({ sources: [data], strategy: ruleStrategy(rules), size: { type: 'units', value: 1 } });
  // short at bar 3's open (8), reversed at bar 6's open (12), reversed again at bar 9's open (8)
  assert.deepEqual(both.fills.map((f) => [f.side, f.qty, f.price]), [['sell', 1, 8], ['buy', 2, 12], ['sell', 2, 8]]);
  assert.equal(both.final.position.side, 'short');
  const longOnly = runBacktest({ sources: [data], strategy: ruleStrategy(rules), size: { type: 'units', value: 1 }, allowShort: false });
  // No short entry at all; the short signal only closes the long.
  assert.deepEqual(longOnly.fills.map((f) => [f.side, f.qty, f.price]), [['buy', 1, 12], ['sell', 1, 8]]);
  assert.equal(longOnly.orders, 2, 'nothing was submitted that the account would refuse');
});

test('rules: the stop and the target hang on the entry fill, and can end the trade in the entry bar', () => {
  const data = new BarData();
  const bar = (i, o, hi, lo, c) => data.push(T0 + i * HOUR, o, hi, lo, c, 1);
  bar(0, 100, 101, 99, 100);
  bar(1, 100, 106, 100, 105); // close > 104: buy
  bar(2, 105, 106, 95, 96); // filled at 105; the fall to 95 crosses the 5 % stop at 99.75
  bar(3, 96, 97, 95, 96);
  const stopped = runBacktest({ sources: [data], strategy: ruleStrategy({ long: 'close > 104', stop: { percent: 5 }, target: { percent: 50 } }), size: { type: 'units', value: 1 } });
  assert.equal(stopped.trades.length, 1);
  assert.deepEqual([stopped.trades[0].exitReason, stopped.trades[0].exit.price, stopped.trades[0].exit.time], ['protective stop', 99.75, data.time[2]]);
  // A distance given as a formula is read on the bar the entry was decided on (bar 1: high − low = 6).
  const byFormula = runBacktest({ sources: [data], strategy: ruleStrategy({ long: 'close > 104 and close[1] <= 104', stop: 'high - low' }), size: { type: 'units', value: 1 } });
  assert.deepEqual([byFormula.trades[0].exitReason, byFormula.trades[0].exit.price], ['protective stop', 99]);
});

test('rules: what happened up to a moment does not depend on the bars after it, with or without a warm-up', () => {
  const full = walk(6000, 11);
  const rules = { long: 'crossover(ema(close, 5), ema(close, 21))', short: 'crossunder(ema(close, 5), ema(close, 21))', exit: 'rsi(close, 7) > 80', cover: 'rsi(close, 7) < 20', stop: { atr: 1.5 }, target: { percent: 3 } };
  const run = (data, extra = {}) => runBacktest({ sources: [data], timeframe: '5m', strategy: ruleStrategy(rules), capital: 10_000, ...extra });
  const whole = run(full);
  assert.ok(whole.trades.length > 10, 'the rules trade');
  assert.ok(new Set(whole.trades.map((t) => t.exitReason)).size >= 3, 'stops, targets and rules all close trades');
  for (const cut of [1400, 2900, 4333]) {
    const part = run(full.slice(0, cut));
    const until = part.to;
    const fillsBefore = whole.fills.filter((f) => f.time <= until);
    // The cut run's last order may still be waiting; everything it did fill matches the full run exactly.
    assert.deepEqual(part.fills, fillsBefore.slice(0, part.fills.length), `the fills up to row ${cut}`);
    assert.ok(fillsBefore.length - part.fills.length <= 1);
  }
  // With a warm-up the indicators are already running when trading begins: the signals from there on are the full run's.
  const from = full.time[2600];
  const late = run(full, { from });
  assert.ok(late.fills.length > 3);
  assert.ok(late.fills.every((f) => f.time >= from));
  const decided = new Set(whole.fills.filter((f) => f.reason === 'market').map((f) => f.time));
  const first = late.fills[0];
  assert.ok(decided.has(first.time), 'the first entry after the warm-up is at a moment the full run also traded');
});

/* ───────────── Trading practice on a replay ───────────── */

test('practice: an order fills on the first row after it was given, never on one already seen', () => {
  const data = ticks(600);
  const replay = new Replay({ sources: [data], timeframe: '1m' });
  const practice = new Practice(replay, { capital: 10_000 });
  replay.seekTo(200);
  practice.sync();
  practice.buy(2);
  assert.equal(practice.broker.fills.length, 0, 'nothing fills at the moment the order is given');
  assert.equal(practice.broker.orders.length, 1);
  replay.step(1);
  practice.sync();
  const [fill] = practice.broker.fills;
  assert.deepEqual([fill.time, fill.price, fill.qty], [data.time[200], data.close[200], 2]);
  assert.equal(practice.close(), true);
  replay.step(5);
  practice.sync();
  assert.equal(practice.broker.position.side, 'flat');
  assert.equal(practice.broker.fills[1].price, data.close[201]);
  assert.equal(practice.close(), false, 'nothing to close');
  assert.equal(practice.report().trades.length, 1);
});

test('practice: stepping back takes back what was done after that moment', () => {
  const data = ticks(600, 9);
  const replay = new Replay({ sources: [data], timeframe: '1m' });
  const practice = new Practice(replay);
  replay.seekTo(100);
  practice.sync();
  practice.buy(1);
  replay.seekTo(150);
  practice.sync();
  const held = practice.broker.snapshot();
  practice.setStop(1);
  practice.sell(5);
  replay.seekTo(300);
  assert.equal(practice.sync(), false);
  assert.equal(practice.broker.position.qty, -4);
  assert.equal(practice.actions.length, 3);
  // Back a little: nothing is undone, the account is simply the one of that moment.
  replay.seekTo(200);
  assert.equal(practice.sync(), true, 'the account was rebuilt');
  assert.equal(practice.actions.length, 3);
  assert.equal(practice.broker.position.qty, -4);
  // Back to the moment of the stop and the sell: they are taken back, and going on from there is as if they never were.
  replay.seekTo(150);
  assert.equal(practice.sync(), true, 'the account was rebuilt');
  assert.deepEqual(practice.broker.snapshot(), held);
  assert.equal(practice.actions.length, 1);
  replay.seekTo(300);
  practice.sync();
  assert.equal(practice.broker.position.qty, 1);
  assert.equal(practice.broker.stop, null);
  // Back before everything: a new account.
  replay.seekTo(50);
  practice.sync();
  assert.equal(practice.broker.fills.length, 0);
  assert.equal(practice.broker.equity, practice.broker.capital);
  assert.equal(practice.actions.length, 0);
});

test('practice: the account at a moment is the same by any path there (played, sought, stepped back and forth)', () => {
  const rand = rng(21);
  const coarse = walk(300, 5);
  const fine = ticks(900, 6);
  // The ticks come after the bars, as a feed's replay sources do.
  const shift = coarse.time[coarse.length - 1] + MIN - fine.time[0];
  const later = BarData.ticks();
  for (let i = 0; i < fine.length; i++) later.push(fine.time[i] + shift, fine.close[i], fine.close[i], fine.close[i], fine.close[i], 1);
  const sources = [coarse, later];
  const total = coarse.length + later.length;
  const options = { capital: 50_000, commission: 0.001, slippage: 0.5, tickSize: 0.5 };

  // The plan: actions at increasing rows.
  const plan = [];
  for (let pos = 40; pos < total - 20; pos += 15 + Math.floor(rand() * 60)) {
    const r = rand();
    plan.push({ pos, kind: r < 0.35 ? 'buy' : r < 0.7 ? 'sell' : r < 0.8 ? 'close' : r < 0.9 ? 'stop' : 'target', qty: 1 + Math.floor(rand() * 4), offset: 2 + rand() * 10 });
  }
  const perform = (practice, step) => {
    const b = practice.broker;
    if (step.kind === 'buy') practice.buy(step.qty);
    else if (step.kind === 'sell') practice.sell(step.qty);
    else if (step.kind === 'close') practice.close();
    else if (b.position.qty && step.kind === 'stop') practice.setStop(b.last - Math.sign(b.position.qty) * step.offset);
    else if (b.position.qty) practice.setTarget(b.last + Math.sign(b.position.qty) * step.offset);
  };

  // Straight through.
  const straight = new Practice(new Replay({ sources, timeframe: '5m' }), options);
  straight.replay.seekTo(20);
  straight.sync();
  for (const step of plan) {
    straight.replay.seekTo(step.pos);
    straight.sync();
    perform(straight, step);
  }
  straight.replay.seekTo(total);
  straight.sync();
  assert.ok(straight.broker.fills.length > 8, 'the plan trades');

  // The same plan with detours: bar steps, jumps ahead and back (never back past an action already taken, which would undo it).
  const wandering = new Practice(new Replay({ sources, timeframe: '5m' }), options);
  wandering.replay.seekTo(20);
  wandering.sync();
  let done = 20;
  for (const step of plan) {
    const r = wandering.replay;
    for (let k = 0; k < 3; k++) {
      const a = done + 1 + Math.floor(rand() * (step.pos - done));
      r.seekTo(a);
      wandering.sync();
      if (rand() < 0.5 && r.position < step.pos) {
        r.stepBar();
        if (r.position > step.pos) r.seekTo(step.pos);
        wandering.sync();
      }
    }
    r.seekTo(step.pos);
    wandering.sync();
    perform(wandering, step);
    done = step.pos;
  }
  wandering.replay.seekTo(total);
  wandering.sync();
  assert.deepEqual(wandering.broker.snapshot(), straight.broker.snapshot());
  assert.deepEqual(wandering.report().stats, straight.report().stats);

  // Another timeframe for the same market: the actions keep their times, and the fills are the same fills.
  const other = new Replay({ sources, timeframe: '1h' });
  other.seekTo(total);
  wandering.attach(other);
  assert.equal(wandering.sync(), true);
  assert.deepEqual(wandering.broker.fills, straight.broker.fills);
});

test('practice: on another replay with other rows, an order waits for the first row after everything it had seen', () => {
  const DAY = 24 * HOUR;
  const D0 = Date.UTC(2026, 0, 1);
  // Hourly bars that climb through each day, and the daily bars made of them: two replays with different rows.
  const hours = new BarData();
  for (let d = 0; d < 10; d++) {
    for (let h = 0; h < 24; h++) {
      const price = 100 + h + d * 30;
      hours.push(D0 + d * DAY + h * HOUR, price, price + 0.5, price - 0.5, price + 0.4, 1);
    }
  }
  const days = resample([hours], timeframeById.get('1D'), 0);
  const begin = () => {
    const daily = new Replay({ sources: [days] });
    daily.seekTo(5); // days 0 to 4 have happened, day 4 to its close
    const practice = new Practice(daily, { capital: 100_000 });
    practice.sync();
    practice.buy(1);
    return { daily, practice };
  };

  // The hourly replay stands where the daily one did: before the daily replay's next row, so after all of day 4.
  const { daily, practice } = begin();
  const hourly = new Replay({ sources: [hours] });
  hourly.seekTo(hourly.lowerBound(daily.horizon));
  assert.equal(hourly.position, 5 * 24);
  practice.attach(hourly);
  practice.sync();
  assert.equal(practice.actions.length, 1, 'the order is still there');
  assert.equal(practice.broker.fills.length, 0, 'and has not filled inside the day that had been seen');
  hourly.step(1);
  practice.sync();
  const [fill] = practice.broker.fills;
  assert.equal(fill.time, D0 + 5 * DAY, "it fills on the next day's first hour");
  assert.equal(fill.price, 250);
  // The report begins where the session began, not at the first row of the new replay.
  const { equity } = practice.report();
  assert.ok(equity.time[0] >= D0 + 4 * DAY, new Date(equity.time[0]).toISOString());

  // A replay put at an earlier moment (the start of day 4) is a step back: what was done after it is taken back.
  const again = begin();
  const early = new Replay({ sources: [hours] });
  early.seek(again.daily.time);
  assert.equal(early.position, 4 * 24 + 1);
  again.practice.attach(early);
  again.practice.sync();
  assert.equal(again.practice.actions.length, 0);
  early.seekTo(early.length);
  again.practice.sync();
  assert.equal(again.practice.broker.fills.length, 0);
});

test('practice: copies of the same rows are the same rows, and a replay moved after attach never runs the account ahead', () => {
  const data = walk(400, 21);
  const first = new Practice(new Replay({ sources: [data], timeframe: '5m' }), { capital: 50_000 });
  first.replay.seekTo(100);
  first.sync();
  first.replay.seekTo(150);
  first.sync();
  first.buy(2);
  first.replay.seekTo(200);
  first.sync();
  first.setStop(1);
  first.replay.seekTo(260);
  first.sync();
  const fills = first.broker.fills.map((f) => ({ ...f }));
  const curve = first.report().equity;
  assert.equal(fills.length, 1);
  assert.equal(fills[0].time, data.time[150]);

  // A feed hands out new arrays on every call: the same rows in other objects.
  const copy = new Replay({ sources: [data.slice(0, data.length)], timeframe: '15m' });
  copy.seekTo(260);
  first.attach(copy);
  first.sync();
  assert.deepEqual(first.broker.fills, fills);
  assert.equal(first.actions.length, 2);
  assert.equal(first.report().equity.time[0], curve.time[0], 'the session still begins where it began');

  // Attached, then moved back before the account was brought in step: the broker sees no row past the replay,
  // and what was done after that moment is gone (the buy at row 150 does not fill at row 120).
  const other = new Replay({ sources: [data.slice(0, data.length)], timeframe: '1h' });
  other.seekTo(260);
  first.attach(other);
  other.seekTo(120);
  first.sync();
  assert.ok(first.broker.time <= other.time);
  assert.equal(first.actions.length, 0);
  other.seekTo(300);
  first.sync();
  assert.equal(first.broker.fills.length, 0);
});

/* ───────────── The formula indicator ───────────── */

test('formula indicator: the plots, the pane and the legend follow the text', () => {
  const price = formulaDefinition({ expr: 'ema(close, 10)\nsma(close, 30)' });
  assert.equal(price.overlay, true, 'averages of prices belong on the price scale');
  assert.deepEqual(price.plots.map((p) => p.type), ['line', 'line']);
  assert.ok(price.plots.every((p) => p.external));
  const own = formulaDefinition({ expr: 'rsi(close, 14)' });
  assert.equal(own.overlay, false);
  assert.equal(formulaDefinition({ expr: 'rsi(close, 14)', pane: 'price' }).overlay, true);
  assert.equal(formulaDefinition({ expr: 'ema(close, 10)', pane: 'own' }).overlay, false);
  const cond = formulaDefinition({ expr: 'close > sma(close, 20)' });
  assert.equal(cond.overlay, true, 'a condition marks the bars it holds on');
  assert.deepEqual(cond.plots.map((p) => p.type), ['custom']);
  assert.throws(() => formulaDefinition({ expr: 'close +' }), (e) => e.name === 'FormulaError');
  assert.ok(indicators.get('formula').specialize, 'the registered definition specializes itself');
});

test('formula indicator: values match the formula, live updates included, and redefine swaps the text in place', () => {
  const data = walk(400, 2, HOUR);
  const ind = new Indicator(formulaDefinition({ expr: 'ema(close, 10)' }), { expr: 'ema(close, 10)' });
  ind.chart = { zone: 0 };
  const short = data.slice(0, 300);
  ind.setData(short);
  const direct = (expr, d) => {
    const f = compileFormula(expr);
    const run = f.bind();
    run.update(d, 0, d.length, { zone: 0 });
    return run.out[f.outputs[0].key];
  };
  const key = ind.def.plots[0].key;
  assert.deepEqual(Array.from(ind.out[key].subarray(0, 300)), Array.from(direct('ema(close, 10)', short).subarray(0, 300)));
  // New bars arrive one at a time.
  for (let i = 300; i < 400; i++) {
    short.push(data.time[i], data.open[i], data.high[i], data.low[i], data.close[i], data.volume[i]);
    ind.update(i);
  }
  assert.deepEqual(Array.from(ind.out[key].subarray(0, 400)), Array.from(direct('ema(close, 10)', data).subarray(0, 400)));
  // Another text: same indicator (id and styles), other plots.
  const id = ind.id;
  ind.setStyle(key, { width: 3 });
  const inputs = { expr: 'highest(high, 20)\nlowest(low, 20)' };
  ind.redefine(formulaDefinition(inputs), inputs);
  ind.setData(short);
  assert.equal(ind.id, id);
  assert.equal(ind.def.plots.length, 2);
  assert.equal(ind.styles[key].width, 3);
  assert.deepEqual(Array.from(ind.out[ind.def.plots[1].key].subarray(0, 400)), Array.from(direct('lowest(low, 20)', data).subarray(0, 400)));
  assert.equal(ind.serialize().id, 'formula');
  assert.deepEqual(ind.serialize().inputs.expr, inputs.expr);
});

test('indicator: precision "auto" picks digits from the size of the value', () => {
  const ind = new Indicator({ id: 'x', name: 'X', precision: 'auto', plots: [{ key: 'value', type: 'line' }], calc() {} });
  assert.equal(ind.format(12345.678), '12,346');
  assert.equal(ind.format(12.3456), '12.35');
  assert.equal(ind.format(0.012345), '0.01235');
  assert.equal(ind.format(-0.5), '-0.5000');
  assert.equal(ind.format(0), '0.00');
});

/* ───────────── Equity pane ───────────── */

test('equity indicator: each bar shows the account as it stood when the bar ended', () => {
  const data = barsFrom([10, 11, 12, 13, 14, 15]);
  // Points as a backtest stamps them: the start, then the last row of bars 1, 2 and 4 (finer than the bars).
  const points = { time: Float64Array.from([data.time[1], data.time[1] + 59 * MIN, data.time[2] + 59 * MIN, data.time[4] + 30 * MIN]), value: Float64Array.from([1000, 1010, 990, 1040]), length: 4 };
  const ind = new Indicator(indicators.get('equity'), { points });
  ind.chart = { zone: 0 };
  ind.setData(data);
  const value = Array.from(ind.out.value.subarray(0, 6));
  assert.ok(Number.isNaN(value[0]), 'nothing before the test began');
  assert.deepEqual(value.slice(1, 5), [1010, 990, 990, 1040]);
  assert.ok(Number.isNaN(value[5]), 'and nothing after it ended');
  assert.deepEqual(Array.from(ind.out.peak.subarray(1, 5)), [1010, 1010, 1010, 1040]);
  assert.equal(indicators.get('equity').hidden, true);
  assert.equal(indicators.get('equity').transient, true);
});

/* ───────────── Widget helpers ───────────── */

test('tester: the settings turn into the rules ruleStrategy takes', () => {
  const rules = { long: 'close > 1', exit: '', short: '', cover: '', stop: { kind: 'atr', value: 2, formula: 'x' }, target: { kind: 'none', value: 4, formula: '4 * atr(14)' } };
  assert.deepEqual(rulesFrom(rules), { long: 'close > 1', exit: '', short: '', cover: '', stop: { atr: 2 }, target: null });
  assert.deepEqual(rulesFrom({ ...rules, stop: { kind: 'percent', value: '1.5' }, target: { kind: 'formula', formula: 'high - low' } }).stop, { percent: 1.5 });
  assert.deepEqual(rulesFrom({ ...rules, target: { kind: 'formula', formula: 'high - low' } }).target, { formula: 'high - low' });
  assert.doesNotThrow(() => ruleStrategy(rulesFrom(rules)));
});

test('practice bar: the first quantity is a round number worth about half the capital', () => {
  assert.equal(roundQuantity(100_000, 100), 500);
  assert.equal(roundQuantity(100_000, 64_000), 0.5);
  assert.equal(roundQuantity(100_000, 7.3), 5000);
  assert.equal(roundQuantity(100_000, 0), 1);
  assert.equal(roundQuantity(1000, 185), 2);
});

test('tester settings: whatever was saved, the settings come back in a shape the panel can use', () => {
  const fresh = testerConfig(undefined);
  assert.equal(fresh.strategy, 'ma-cross');
  assert.deepEqual(fresh.inputs, {});
  assert.equal(fresh.rules.stop.kind, 'none');
  // What was saved properly is kept.
  const kept = testerConfig({ strategy: 'rules', capital: 5000, inputs: { breakout: { length: 30 } }, rules: { long: 'close > open', stop: { kind: 'atr', value: 3 } } });
  assert.equal(kept.strategy, 'rules');
  assert.equal(kept.capital, 5000);
  assert.deepEqual(kept.inputs, { breakout: { length: 30 } });
  assert.equal(kept.rules.long, 'close > open');
  assert.deepEqual(kept.rules.stop, { ...fresh.rules.stop, kind: 'atr', value: 3 });
  assert.equal(kept.rules.exit, fresh.rules.exit);
  // What was not gives way: a string, an array, inputs that are not objects, a kind that does not exist, a strategy that is gone.
  for (const saved of ['nope', [], 7, null]) assert.deepEqual(testerConfig(saved), fresh);
  assert.deepEqual(testerConfig({ inputs: [] }).inputs, {});
  assert.deepEqual(testerConfig({ inputs: { 'ma-cross': 'abc', breakout: { length: 5 }, x: [1] } }).inputs, { breakout: { length: 5 } });
  assert.equal(testerConfig({ strategy: 'gone' }).strategy, 'ma-cross');
  const odd = testerConfig({ rules: { stop: { kind: 'bogus', formula: 'zzz(' }, target: 5 } });
  assert.equal(odd.rules.stop.kind, 'none', 'an unknown kind is no stop, not a formula');
  assert.deepEqual(odd.rules.target, fresh.rules.target);
  assert.deepEqual(testerConfig({ rules: 'x' }).rules, fresh.rules);
  // Two widgets never share one settings object.
  assert.notEqual(testerConfig({}).rules.stop, testerConfig({}).rules.stop);
});
