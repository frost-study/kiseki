import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import '../src/indicators/builtins.js';
import { BarData } from '../src/core/BarData.js';
import { indicators } from '../src/core/Registry.js';
import { timeZone } from '../src/core/timezone.js';
import { FORMULA_FUNCTIONS, FORMULA_SERIES, FormulaError, compileFormula } from '../src/formula/Formula.js';
import { Indicator } from '../src/indicators/Indicator.js';

const HOUR = 3_600_000;
const NY = timeZone('America/New_York');

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A random walk of hourly bars, starting just before the New York switch to summer time (2026-03-08). */
function randomBars(n, seed = 7, { start = Date.UTC(2026, 2, 6), step = HOUR, capacity = 8 } = {}) {
  const rand = rng(seed);
  const d = new BarData(capacity);
  let p = 100;
  for (let i = 0; i < n; i++) {
    const o = p;
    p = Math.max(1, p + (rand() - 0.5) * 4);
    const hi = Math.max(o, p) + rand() * 2;
    const lo = Math.min(o, p) - rand() * 2;
    d.push(start + i * step, o, hi, lo, p, Math.round(rand() * 1000));
  }
  return d;
}

/** The same bars with the close unknown on a few short stretches. */
function withGaps(d, seed = 3) {
  const rand = rng(seed);
  for (let i = 0; i < d.length; i++) {
    if (rand() < 0.04) {
      const len = 1 + Math.floor(rand() * 4);
      for (let j = i; j < Math.min(d.length, i + len); j++) d.close[j] = NaN;
      i += len;
    }
  }
  return d;
}

/** Rows [0, n) of the first output of `src`, computed in one go. */
function compute(src, data, env = { zone: NY }, opts = undefined) {
  const run = compileFormula(src, opts).bind().update(data, 0, data.length, env);
  return Array.from(run.out.o0.subarray(0, data.length));
}

const known = (x) => x === x;
const exact = (a, b) => a === b || (a !== a && b !== b);
const near = (a, b, eps = 1e-9) => (a !== a && b !== b) || a === b || Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b));

function assertSeries(actual, expected, label, eq = near) {
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < expected.length; i++) assert.ok(eq(actual[i], expected[i]), `${label}[${i}]: ${actual[i]} vs ${expected[i]}`);
}

/* ───────────── Naive implementations, written from the definitions ───────────── */

const windowOf = (x, n, i) => x.slice(i - n + 1, i + 1);
const rolling = (f) => (x, n) => x.map((_, i) => (i < n - 1 ? NaN : f(windowOf(x, n, i))));
const total = (w) => w.reduce((s, v) => s + v, 0);
const nSum = rolling((w) => total(w));
const nSma = rolling((w) => total(w) / w.length);
const nWma = rolling((w) => total(w.map((v, k) => v * (k + 1))) / ((w.length * (w.length + 1)) / 2));
const nStdev = rolling((w) => {
  const m = total(w) / w.length;
  return Math.sqrt(total(w.map((v) => (v - m) ** 2)) / w.length);
});
const nHighest = rolling((w) => (w.some(known) ? Math.max(...w.filter(known)) : NaN));
const nLowest = rolling((w) => (w.some(known) ? Math.min(...w.filter(known)) : NaN));

function nEma(x, n, alpha = 2 / (n + 1)) {
  let prev = NaN;
  return x.map((v, i) => {
    if (known(prev)) {
      if (known(v)) prev += alpha * (v - prev);
    } else if (i >= n - 1 && windowOf(x, n, i).every(known)) {
      prev = total(windowOf(x, n, i)) / n;
    }
    return prev;
  });
}

const shifted = (x, k) => x.map((_, i) => (i >= k ? x[i - k] : NaN));
const cmp = (f) => (a, b) => (known(a) && known(b) ? (f(a, b) ? 1 : 0) : NaN);
const gt = cmp((a, b) => a > b);
const lt = cmp((a, b) => a < b);
const andK = (a, b) => (a === 0 || b === 0 ? 0 : known(a) && known(b) ? 1 : NaN);

function nRsi(x, n) {
  let G = NaN;
  let L = NaN;
  const value = (g, l) => (l === 0 ? 100 : 100 - 100 / (1 + g / l));
  return x.map((v, i) => {
    if (known(G)) {
      const ch = v - x[i - 1];
      if (!known(ch)) return NaN;
      G = (G * (n - 1) + Math.max(ch, 0)) / n;
      L = (L * (n - 1) + Math.max(-ch, 0)) / n;
      return value(G, L);
    }
    if (i < n) return NaN;
    const changes = [];
    for (let j = i - n + 1; j <= i; j++) changes.push(x[j] - x[j - 1]);
    if (!changes.every(known)) return NaN;
    G = total(changes.map((c) => Math.max(c, 0))) / n;
    L = total(changes.map((c) => Math.max(-c, 0))) / n;
    return value(G, L);
  });
}

function nTr({ h, l, x }) {
  return h.map((_, i) => (i === 0 ? h[i] - l[i] : Math.max(h[i] - l[i], Math.abs(h[i] - x[i - 1]), Math.abs(l[i] - x[i - 1]))));
}

function nCross(a, b, mode) {
  return a.map((_, i) => {
    if (i === 0 || ![a[i], a[i - 1], b[i], b[i - 1]].every(known)) return NaN;
    const over = a[i] > b[i] && a[i - 1] <= b[i - 1];
    const under = a[i] < b[i] && a[i - 1] >= b[i - 1];
    return (mode === 'over' ? over : mode === 'under' ? under : over || under) ? 1 : 0;
  });
}

function latestTrue(c, i) {
  for (let j = i; j >= 0; j--) if (c[j] === 1) return j;
  return -1;
}

function nMonotone(x, n, up) {
  return x.map((_, i) => {
    let result = 1;
    for (let j = 0; j < n; j++) {
      const k = i - j;
      const move = k >= 1 ? cmp(up ? (a, b) => a > b : (a, b) => a < b)(x[k], x[k - 1]) : NaN;
      result = andK(result, move);
    }
    return result;
  });
}

function columns(d) {
  const n = d.length;
  const col = (a) => Array.from(a.subarray(0, n));
  const x = col(d.close);
  const o = col(d.open);
  return { x, o, h: col(d.high), l: col(d.low), v: col(d.volume), up: x.map((c, i) => gt(c, o[i])) };
}

const map2 = (a, b, f) => a.map((v, i) => f(v, b[i]));

/** [name, formula, expected from the columns]: every function, on data with unknown closes. */
const FUNCTION_CASES = [
  ['sma', 'sma(close, 7)', ({ x }) => nSma(x, 7)],
  ['ema', 'ema(close, 7)', ({ x }) => nEma(x, 7)],
  ['wma', 'wma(close, 5)', ({ x }) => nWma(x, 5)],
  ['rma', 'rma(close, 6)', ({ x }) => nEma(x, 6, 1 / 6)],
  ['sum', 'sum(volume, 4) + sum(close, 3)', ({ x, v }) => map2(nSum(v, 4), nSum(x, 3), (a, b) => a + b)],
  ['stdev', 'stdev(close, 9)', ({ x }) => nStdev(x, 9)],
  ['highest', 'highest(close, 6)', ({ x }) => nHighest(x, 6)],
  ['lowest', 'lowest(close, 6)', ({ x }) => nLowest(x, 6)],
  ['count', 'count(close > open, 5)', ({ up }) => up.map((_, i) => (i < 4 ? NaN : windowOf(up, 5, i).filter((c) => c === 1).length))],
  [
    'cum',
    'cum(close)',
    ({ x }) => {
      let s = NaN;
      return x.map((v) => (s = known(s) ? s + (known(v) ? v : 0) : v));
    },
  ],
  ['change', 'change(close, 3) - change(close)', ({ x }) => x.map((c, i) => c - shifted(x, 3)[i] - (c - shifted(x, 1)[i]))],
  ['roc', 'roc(close, 2)', ({ x }) => map2(x, shifted(x, 2), (a, b) => (b === 0 ? NaN : 100 * (a / b - 1)))],
  ['rsi', 'rsi(close, 9)', ({ x }) => nRsi(x, 9)],
  ['atr', 'atr(5)', (c) => nEma(nTr(c), 5, 1 / 5)],
  [
    'stoch',
    'stoch(8)',
    ({ x, h, l }) => {
      const hi = nHighest(h, 8);
      const lo = nLowest(l, 8);
      return x.map((c, i) => (hi[i] === lo[i] ? NaN : (100 * (c - lo[i])) / (hi[i] - lo[i])));
    },
  ],
  ['macd', 'macd(close, 5, 9)', ({ x }) => map2(nEma(x, 5), nEma(x, 9), (a, b) => a - b)],
  ['crossover', 'crossover(close, sma(close, 5))', ({ x }) => nCross(x, nSma(x, 5), 'over')],
  ['crossunder', 'crossunder(close, 100)', ({ x }) => nCross(x, x.map(() => 100), 'under')],
  ['cross', 'cross(open, close)', ({ x, o }) => nCross(o, x, 'both')],
  [
    'barssince',
    'barssince(close > open)',
    ({ up }) =>
      up.map((_, i) => {
        const j = latestTrue(up, i);
        return j < 0 ? NaN : i - j;
      }),
  ],
  [
    'valuewhen',
    'valuewhen(close > open, high)',
    ({ up, h }) =>
      up.map((_, i) => {
        const j = latestTrue(up, i);
        return j < 0 ? NaN : h[j];
      }),
  ],
  ['rising', 'rising(close, 3)', ({ x }) => nMonotone(x, 3, true)],
  ['falling', 'falling(close, 2)', ({ x }) => nMonotone(x, 2, false)],
  ['abs', 'abs(close - open)', ({ x, o }) => map2(x, o, (a, b) => Math.abs(a - b))],
  ['sqrt', 'sqrt(close - 100)', ({ x }) => x.map((c) => Math.sqrt(c - 100))],
  ['log', 'log(close - 100)', ({ x }) => x.map((c) => (c - 100 > 0 ? Math.log(c - 100) : NaN))],
  ['exp', 'exp((close - open) / 10)', ({ x, o }) => map2(x, o, (a, b) => Math.exp((a - b) / 10))],
  ['floor', 'floor(close)', ({ x }) => x.map(Math.floor)],
  ['ceil', 'ceil(close)', ({ x }) => x.map(Math.ceil)],
  ['sign', 'sign(close - open)', ({ x, o }) => map2(x, o, (a, b) => Math.sign(a - b))],
  ['round', 'round(close, 2) + round(open)', ({ x, o }) => map2(x, o, (a, b) => Math.round(a * 100) / 100 + Math.round(b))],
  ['pow', 'pow(close - open, 2)', ({ x, o }) => map2(x, o, (a, b) => (a - b) ** 2)],
  ['min', 'min(open, close, low + 1)', ({ x, o, l }) => x.map((c, i) => Math.min(o[i], c, l[i] + 1))],
  ['max', 'max(open, close, 101)', ({ x, o }) => map2(o, x, (a, b) => Math.max(a, b, 101))],
  ['clamp', 'clamp(close, 99, 101)', ({ x }) => x.map((c) => Math.min(Math.max(c, 99), 101))],
  ['nz', 'nz(close, open) + nz(close)', ({ x, o }) => map2(x, o, (a, b) => (known(a) ? a : b) + (known(a) ? a : 0))],
  ['isna', 'isna(close)', ({ x }) => x.map((c) => (known(c) ? 0 : 1))],
  ['if', 'if(close > open, high, low)', ({ up, h, l }) => up.map((c, i) => (!known(c) ? NaN : c ? h[i] : l[i]))],
];

/* ───────────── Tests ───────────── */

test('formula: precedence and associativity', () => {
  const d = new BarData();
  d.push(0, 2, 5, 1, 3, 10);
  const value = (src) => compute(src, d)[0];
  assert.equal(value('1 + 2 * 3'), 7);
  assert.equal(value('(1 + 2) * 3'), 9);
  assert.equal(value('10 - 4 - 3'), 3); // left to right
  assert.equal(value('100 / 10 / 5'), 2);
  assert.equal(value('2 ^ 3 ^ 2'), 512); // right to left
  assert.equal(value('-2 ^ 2'), -4); // ^ binds tighter than unary minus
  assert.equal(value('2 ^ -1'), 0.5);
  assert.equal(value('7 % 4 * 2'), 6);
  assert.equal(value('close - -open'), 5);
  assert.equal(value('high - low * close'), 2);
  assert.equal(value('close * 2 > open + 3'), 1); // 6 > 5
  assert.equal(value('(1 < 2) == true'), 1);
  assert.equal(value('not close > open'), 0); // not (3 > 2)
  assert.equal(value('true or false and false'), 1); // and before or
  assert.equal(value('(true or false) and false'), 0);
  assert.equal(value('false ? 1 : true ? 2 : 3'), 2); // right to left
  assert.equal(value('close > open ? high : low'), 5);
  assert.equal(value('close > open and volume > 5 ? 1 : 0'), 1); // ?: is the lowest
  assert.equal(value('! false && true'), 1);
  assert.equal(value('false || ! true'), 0);
  assert.equal(value('close[0] + (high - low)[0]'), 7);
  assert.equal(value('-close ^ 2'), -9);
  assert.equal(value('.5 + 1e1 + 1.5e-1'), 10.65);
});

test('formula: every function against a naive implementation, with unknown values', () => {
  const data = withGaps(randomBars(400, 11));
  const cols = columns(data);
  for (const [, src, expected] of FUNCTION_CASES) assertSeries(compute(src, data), expected(cols), src);
  const covered = new Set(FUNCTION_CASES.map(([name]) => name));
  assert.deepEqual(FORMULA_FUNCTIONS.map((f) => f.name).filter((name) => !covered.has(name)), []);
});

test('formula: functions of a constant work on a broadcast series', () => {
  const data = randomBars(30);
  assertSeries(compute('cum(1)', data), Array.from({ length: 30 }, (_, i) => i + 1), 'cum(1)', exact);
  const s = compute('sma(5, 3)', data);
  assert.ok(Number.isNaN(s[1]) && s[2] === 5 && s[29] === 5);
  const k = compute('5[2]', data);
  assert.ok(Number.isNaN(k[1]) && k[2] === 5);
  assert.deepEqual(compute('crossover(1, 2)', data).slice(0, 3), [NaN, 0, 0]);
});

test('formula: the built-in series', () => {
  const data = randomBars(50, 5);
  const { x, o, h, l, v } = columns(data);
  assertSeries(compute('open', data), o, 'open', exact);
  assertSeries(compute('volume', data), v, 'volume', exact);
  assertSeries(compute('hl2', data), map2(h, l, (a, b) => (a + b) / 2), 'hl2');
  assertSeries(compute('hlc3', data), h.map((a, i) => (a + l[i] + x[i]) / 3), 'hlc3');
  assertSeries(compute('ohlc4', data), h.map((a, i) => (o[i] + a + l[i] + x[i]) / 4), 'ohlc4');
  assertSeries(compute('tr', data), nTr({ h, l, x }), 'tr');
  assertSeries(compute('index', data), x.map((_, i) => i), 'index', exact);
  assertSeries(compute('time', data), Array.from(data.time.subarray(0, 50)), 'time', exact);
});

test('formula: computing bar by bar, a forming bar changing several times, equals computing everything', () => {
  // Every node that carries state from bar to bar, and the ones that read the zone.
  const formulas = [
    'ema(close, 10)', 'rma(close, 7)', 'sma(close, 5)', 'wma(close, 4)', 'sum(volume, 6)', 'stdev(close, 8)',
    'highest(high, 9) - lowest(low, 9)', 'count(close > open, 6)', 'cum(volume)', 'barssince(crossover(close, ema(close, 10)))',
    'valuewhen(close > open, high)', 'rsi(close, 14)', 'rsi(ema(close, 5), 7)', 'atr(14)', 'stoch(14)', 'macd(close)', 'vwap',
    'hour + minute / 60', 'year * 10000 + month * 100 + day + weekday / 10', 'rising(close, 3) or falling(close, 2)',
    'crossunder(close, sma(close, 7)) or cross(close, 100)', 'change(close, 2) + roc(close, 3)', 'tr', 'index', 'close[3] - open[1]',
    'cum(1)', 'if(close > open, high, low)', 'nz(close[1], open)', 'valuewhen(rising(close, 2), close > open)',
  ];
  const full = withGaps(randomBars(300, 21, { step: 37 * 60_000 }));
  for (const src of formulas) {
    const f = compileFormula(src);
    const live = new BarData(8);
    const run = f.bind();
    const env = { zone: NY };
    for (let i = 0; i < full.length; i++) {
      const b = full.bar(i);
      live.push(b.time, b.open, b.open, b.open, b.open, 0);
      run.update(live, live.length - 1, live.length, env);
      live.setLast(b.open, Math.max(b.open, b.high - 1), Math.min(b.open, b.low + 1), (b.open + b.close) / 2, b.volume / 2);
      run.update(live, live.length - 1, live.length, env);
      live.setLast(b.open, b.high, b.low, b.close, b.volume);
      run.update(live, live.length - 1, live.length, env);
    }
    const expected = compute(src, full, env);
    // Exactly equal: each row is computed by the same arithmetic in the same order either way.
    assertSeries(Array.from(run.out.o0.subarray(0, full.length)), expected, src, exact);
    assert.ok(run.out.o0.length >= live.capacity, `${src}: buffers grow with the data`);
  }
});

/** A random formula of the given type, over the whole grammar. */
function generator(rand) {
  const pick = (a) => a[Math.floor(rand() * a.length)];
  const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
  const NUMBERS = ['open', 'high', 'low', 'close', 'volume', 'hl2', 'hlc3', 'ohlc4', 'index', 'hour', 'weekday', 'tr', 'vwap', '1', '2.5', '0', 'na', 'time'];
  const BOOLS = ['true', 'false', 'close > open', 'na'];
  const num = (d) => {
    if (d <= 0 || rand() < 0.15) return pick(NUMBERS);
    const n = () => num(d - 1);
    const b = () => bool(d - 1);
    switch (int(0, 18)) {
      case 0: return `(${n()} ${pick(['+', '-', '*', '/', '%'])} ${n()})`;
      case 1: return `-${n()}`;
      case 2: return `(${n()})[${int(0, 5)}]`;
      case 3: return `${pick(['sma', 'ema', 'wma', 'rma', 'sum', 'stdev', 'highest', 'lowest'])}(${n()}, ${int(1, 12)})`;
      case 4: return `${pick(['change', 'roc', 'rsi'])}(${n()}, ${int(1, 10)})`;
      case 5: return pick([`atr(${int(1, 10)})`, `stoch(${int(1, 10)})`, `macd(${n()}, ${int(1, 5)}, ${int(6, 12)})`, 'atr()', 'rsi(close)']);
      case 6: return `count(${b()}, ${int(1, 8)})`;
      case 7: return `cum(${n()})`;
      case 8: return `barssince(${b()})`;
      case 9: return `valuewhen(${b()}, ${n()})`;
      case 10: return `${pick(['abs', 'sqrt', 'log', 'exp', 'floor', 'ceil', 'sign'])}(${n()})`;
      case 11: return `round(${n()}, ${int(0, 3)})`;
      case 12: return `${pick(['min', 'max'])}(${n()}, ${n()}${rand() < 0.5 ? `, ${n()}` : ''})`;
      case 13: return `clamp(${n()}, ${n()}, ${n()})`;
      case 14: return `nz(${n()}, ${n()})`;
      case 15: return `if(${b()}, ${n()}, ${n()})`;
      case 16: return `(${b()} ? ${n()} : ${n()})`;
      case 17: return `(${n()} ^ ${pick(['2', '0.5', '-1', n()])})`;
      default: return `pow(${n()}, ${int(0, 3)})`;
    }
  };
  const bool = (d) => {
    if (d <= 0 || rand() < 0.15) return pick(BOOLS);
    const n = () => num(d - 1);
    const b = () => bool(d - 1);
    switch (int(0, 8)) {
      case 0: return `(${n()} ${pick(['<', '<=', '>', '>=', '==', '!='])} ${n()})`;
      case 1: return `(${b()} ${pick(['and', 'or', '&&', '||'])} ${b()})`;
      case 2: return `${pick(['not ', '!'])}${b()}`;
      case 3: return `${pick(['crossover', 'crossunder', 'cross'])}(${n()}, ${n()})`;
      case 4: return `${pick(['rising', 'falling'])}(${n()}, ${int(1, 5)})`;
      case 5: return `isna(${n()})`;
      case 6: return `(${b()})[${int(0, 4)}]`;
      case 7: return `valuewhen(${b()}, ${b()})`;
      default: return `if(${b()}, ${b()}, nz(${b()}, false))`;
    }
  };
  return () => {
    const depth = int(2, 4);
    if (rand() < 0.3) return `v = ${num(depth - 1)}\nw = ${num(depth - 1)}\n${rand() < 0.5 ? 'v - w' : `${bool(depth - 1)} and v > w`}`;
    return rand() < 0.5 ? num(depth) : bool(depth);
  };
}

test('formula: no look-ahead, and bar by bar equals all at once, for random formulas over the whole grammar', () => {
  const next = generator(rng(2026));
  const data = withGaps(randomBars(240, 9, { step: 53 * 60_000 }), 8);
  const env = { zone: NY };
  const limits = { maxLength: 1e6, maxNodes: 1e6 };
  for (let k = 0; k < 120; k++) {
    const src = next();
    const f = compileFormula(src, limits);
    const full = compute(src, data, env, limits);
    // Prefix invariance: the first m rows do not depend on the bars after them.
    for (const m of [1, 2, 17, 100, 239]) {
      const prefix = compute(src, data.slice(0, m), env, limits);
      assertSeries(prefix, full.slice(0, m), `${src} on ${m} bars`, exact);
    }
    // Appending one bar at a time, each a single-row update.
    const live = new BarData(16);
    const run = f.bind();
    for (let i = 0; i < data.length; i++) {
      const b = data.bar(i);
      live.push(b.time, b.open, b.high, b.low, b.close, b.volume);
      run.update(live, i, live.length, env);
    }
    assertSeries(Array.from(run.out.o0.subarray(0, data.length)), full, `${src} bar by bar`, exact);
  }
});

test('formula: rsi and atr equal the registered indicators', () => {
  const data = randomBars(500, 17);
  for (const [id, src, length] of [['rsi', 'rsi(close, 14)', 14], ['rsi', 'rsi(close, 5)', 5], ['atr', 'atr(14)', 14], ['atr', 'atr(3)', 3]]) {
    const ind = new Indicator(indicators.get(id), { length });
    ind.setData(data);
    assertSeries(compute(src, data), Array.from(ind.out.value.subarray(0, data.length)), src, exact);
  }
  assertSeries(compute('rsi(close)', data), compute('rsi(close, 14)', data), 'rsi default', exact);
  assertSeries(compute('atr()', data), compute('atr(14)', data), 'atr default', exact);
});

/** [source, template, params it must include, pos, end] */
const SAME_TYPE = 'one is a number and the other a true/false condition';
const WHOLE = 'In {name}(), “{arg}” must be a constant whole number, such as {example}. Use it as {signature}';
const ERRORS = [
  ['clsoe + 1', 'Unknown name “{name}”. Did you mean “{suggestion}”?', { name: 'clsoe', suggestion: 'close' }, 0, 5],
  ['hgih', 'Unknown name “{name}”. Did you mean “{suggestion}”?', { suggestion: 'high' }, 0, 4],
  ['Close', 'Unknown name “{name}”. Did you mean “{suggestion}”?', { suggestion: 'close' }, 0, 5],
  ['fast = 1\nfsat', 'Unknown name “{name}”. Did you mean “{suggestion}”?', { suggestion: 'fast' }, 9, 13],
  ['foo', 'Unknown name “{name}”', { name: 'foo' }, 0, 3],
  ['x', 'Unknown name “{name}”', { name: 'x' }, 0, 1],
  ['vwp', 'Unknown name “{name}”. Did you mean “{suggestion}”?', { suggestion: 'vwap' }, 0, 3],
  ['1 + emaa(close, 3)', 'Unknown function “{name}”. Did you mean “{suggestion}”?', { name: 'emaa', suggestion: 'ema' }, 4, 8],
  ['frobnicate(close)', 'Unknown function “{name}”', { name: 'frobnicate' }, 0, 10],
  ['close(1)', '“{name}” is not a function, so it cannot be followed by “(”', { name: 'close' }, 0, 5],
  ['sma + 1', '“{name}” is a function: call it with parentheses, as in {signature}', { signature: 'sma(x, length)' }, 0, 3],
  ['close[-1]', 'A formula cannot look ahead: [{n}] would read a bar that has not happened yet', { n: -1 }, 5, 9],
  ['close[2 * -3]', 'A formula cannot look ahead: [{n}] would read a bar that has not happened yet', { n: -6 }, 5, 13],
  ['close[1.5]', 'The number of bars back in “[ ]” must be a constant whole number, as in close[1]', {}, 5, 10],
  ['close[volume]', 'The number of bars back in “[ ]” must be a constant whole number, as in close[1]', {}, 5, 13],
  ['close[5001]', 'A formula can look back at most {max} bars, but [{n}] asks for more', { max: 5000, n: 5001 }, 5, 11],
  ['1 < close < 2', 'Comparisons cannot be chained: write “a < b and b < c” instead of “a < b < c”', {}, 10, 11],
  ['close == open != true', 'Comparisons cannot be chained: write “a < b and b < c” instead of “a < b < c”', {}, 14, 16],
  ['sma(close)', 'Wrong number of arguments for {name}(): expected {min}, got {count}. Use it as {signature}', { name: 'sma', min: 2, count: 1 }, 0, 10],
  ['atr(1, 2)', 'Wrong number of arguments for {name}(): expected {min} to {max}, got {count}. Use it as {signature}', { min: 0, max: 1, count: 2 }, 0, 9],
  ['min(close)', 'Wrong number of arguments for {name}(): expected at least {min}, got {count}. Use it as {signature}', { min: 2, count: 1 }, 0, 10],
  ['sma(close, volume)', WHOLE, { name: 'sma', arg: 'length' }, 11, 17],
  ['sma(close, 2.5)', WHOLE, { arg: 'length' }, 11, 14],
  ['macd(close, 12, na)', WHOLE, { arg: 'slow' }, 16, 18],
  ['sma(close, 0)', 'In {name}(), “{arg}” must be from {min} to {max}, but it is {value}', { min: 1, max: 5000, value: 0 }, 11, 12],
  ['round(close, 13)', 'In {name}(), “{arg}” must be from {min} to {max}, but it is {value}', { arg: 'digits', max: 12 }, 13, 15],
  ['close > open and 5', '“{op}” needs a true/false condition here, but this is a number', { op: 'and' }, 17, 18],
  ['not volume', '“{op}” needs a true/false condition here, but this is a number', { op: 'not' }, 4, 10],
  ['-(close > open)', '“{op}” needs a number here, but this is a true/false condition', { op: '-' }, 1, 15],
  ['close > 1 + true', '“{op}” needs a number here, but this is a true/false condition', { op: '+' }, 12, 16],
  ['close ? 1 : 2', '“{op}” needs a true/false condition here, but this is a number', { op: '?' }, 0, 5],
  ['close > open ? 1 : true', `Both results of “? :” must be of the same type, but ${SAME_TYPE}`, {}, 15, 23],
  ['if(close > open, 1, true)', `{name}() needs “{a}” and “{b}” of the same type, but ${SAME_TYPE}`, { a: 'a', b: 'b' }, 0, 25],
  ['sma(close > open, 3)', '{name}() needs a number for “{arg}”, but this is a true/false condition', { name: 'sma', arg: 'x' }, 4, 16],
  ['barssince(close)', '{name}() needs a true/false condition for “{arg}”, but this is a number', { arg: 'cond' }, 10, 15],
  ['(close > open) == 1', `“{op}” compares two values of the same type, but ${SAME_TYPE}`, { op: '==' }, 0, 19],
  ['', 'The formula is empty: write an expression such as ema(close, 20)', {}, 0, 0],
  ['  # only a comment\n\n', 'The formula is empty: write an expression such as ema(close, 20)', {}, 0, 20],
  ['x = 1\nx = 2', 'The variable “{name}” is already defined: choose another name', { name: 'x' }, 6, 7],
  ['close = 1', '“{name}” is a built-in series and cannot be given a new value. To compare two values, use “==”', { name: 'close' }, 0, 5],
  ['sma = 1', '“{name}” is the name of a function: choose another name for the variable', { name: 'sma' }, 0, 3],
  ['and = 1', '“{name}” is a reserved word: choose another name for the variable', { name: 'and' }, 0, 3],
  ['y = x + 1\nx = 2', 'The variable “{name}” is used before it is defined', { name: 'x' }, 4, 5],
  ['x = x[1] + 1', 'The variable “{name}” cannot be used in its own definition', { name: 'x' }, 4, 5],
  ['close open', 'Unexpected “{found}”. Is an operator missing? Separate statements with a new line or “;”', { found: 'open' }, 6, 10],
  ['close > open = 1', 'Unexpected “=”. To compare two values, use “==”', {}, 13, 14],
  ['close)', 'This “{found}” has no matching opening bracket', { found: ')' }, 5, 6],
  ['sma(close, 3', 'Expected “{expected}” before the end of the formula', { expected: ')' }, 12, 12],
  ['sma(close 3)', 'Expected “{expected}”, but found “{found}”', { expected: ')', found: '3' }, 10, 11],
  ['close > 1 ? open\n: high', 'Expected “{expected}” before the end of the line', { expected: ':' }, 16, 17],
  ['close +', 'Expected a value before the end of the formula', {}, 7, 7],
  ['close +\n1', 'Expected a value before the end of the line', {}, 7, 8],
  ['close + )', 'Expected a value, but found “{found}”', { found: ')' }, 8, 9],
  ['close @ open', 'Unexpected character “{char}”', { char: '@' }, 6, 7],
  ['close & open', 'Unexpected character “{char}”', { char: '&' }, 6, 7],
  ['3x + 1', '“{text}” is not a number', { text: '3x' }, 0, 2],
  ['1.2.3', '“{text}” is not a number', { text: '1.2.3' }, 0, 5],
  ['close * 1e999', 'The number {text} is too large', { text: '1e999' }, 8, 13],
];

test('formula: errors say what is wrong and where', () => {
  for (const [src, template, params, pos, end] of ERRORS) {
    assert.throws(
      () => compileFormula(src),
      (e) => {
        assert.ok(e instanceof FormulaError, `${src}: ${e}`);
        assert.equal(e.name, 'FormulaError');
        assert.equal(e.template, template, src);
        for (const [k, v] of Object.entries(params)) assert.equal(e.params[k], v, `${src}: ${k}`);
        assert.equal([e.pos, e.end].join(), [pos, end].join(), `${src}: span`);
        assert.equal(e.message, template.replace(/\{(\w+)\}/g, (_, k) => String(e.params[k])), src);
        assert.ok(!/\{\w+\}/.test(e.message), `${src}: every placeholder filled`);
        return true;
      },
    );
  }
  // line and col of an error on a later line
  const e = (() => {
    try {
      compileFormula('fast = ema(close, 12)\n  slow = ema(clsoe, 26)');
    } catch (err) {
      return err;
    }
  })();
  assert.equal([e.line, e.col, e.pos].join(), [2, 14, 35].join());
  // The constructor contract the UI relies on.
  const made = new FormulaError('Unknown name “{name}”', { name: 'q' }, 7, 8, 'a +\n b q');
  assert.equal([made.message, made.line, made.col].join('|'), 'Unknown name “q”|2|4');
});

test('formula: limits', () => {
  const fails = (src, opts, template) =>
    assert.throws(() => compileFormula(src, opts), (e) => e instanceof FormulaError && e.template.startsWith(template));
  fails('close + open', { maxLength: 5 }, 'This formula is too long');
  assert.throws(() => compileFormula('close + open', { maxLength: 5 }), (e) => e.pos === 5 && e.end === 12 && e.params.max === 5);
  fails('sma(close, 2) + sma(close, 3) + sma(close, 4)', { maxNodes: 4 }, 'This formula is too complex');
  const many = Array.from({ length: 450 }, (_, i) => `close[${i + 1}]`).join(' + ');
  fails(many, { maxLength: 1e5 }, 'This formula is too complex');
  // Under the node limit it is still too many arrays to hold: memory has a limit of its own.
  fails(many, { maxLength: 1e5, maxNodes: 1000 }, 'This formula is too complex: it needs {n} series in memory');
  assert.equal(compileFormula(many, { maxLength: 1e5, maxNodes: 1000, maxArrays: 1000 }).outputs.length, 1);
  // 60 different RSIs are 60 results and 120 arrays of hidden state: within every other limit, but not this one.
  const hungry = `c = close\n${Array.from({ length: 60 }, (_, i) => `rsi(c, ${i + 2})`).join(' + ')}`;
  assert.throws(() => compileFormula(hungry), (e) => e instanceof FormulaError && e.params.max === 64 && e.params.n > 64 && e.line === 1);
  // Time: the windows of a formula may add up to 10,000 bars, since a bar can cost that many operations.
  assert.equal(compileFormula('highest(high, 5000) - lowest(low, 5000)').outputs.length, 1);
  fails('sma(high, 5000) - sma(low, 5000) + sma(close, 1)', undefined, 'This formula is too heavy');
  // the highest and lowest of long windows cost no more than of short ones, so they are not counted
  compileFormula('highest(high, 4000) - lowest(low, 4000) + stdev(close, 3000) + wma(close, 2000)');
  fails('stdev(close, 5000) + sma(close, 2)', undefined, 'This formula is too heavy'); // stdev passes over its window twice
  assert.equal(compileFormula('sma(close, 5000) + sma(close, 5000) + ema(close, 5000)').outputs.length, 1, 'equal windows are computed once');
  assert.throws(() => compileFormula(Array.from({ length: 199 }, (_, i) => `sma(c,${5000 - i})`).join('+').replace(/^/, 'c=close\n'), { maxArrays: 1000 }), (e) => e.template.startsWith('This formula is too heavy') && e.params.n > 900_000);
  assert.equal(compileFormula('ema(close, 20) - ema(close, 50)', { maxWork: 70 }).outputs.length, 1);
  fails('ema(close, 20) - ema(close, 50)', { maxWork: 69 }, 'This formula is too heavy');
  // A shift of a shift is one shift, and the limit is on the whole of it.
  assert.equal(compileFormula('close[2500][2500]').lookback, 5000);
  fails('close[2500][2501]', undefined, 'A formula can look back at most');
  assert.throws(() => compileFormula('x = close[5000]\nx[1]'), (e) => e.params.n === 5001 && e.line === 2);
  fails(Array(17).fill('close').join('\n'), undefined, 'A formula can have at most');
  assert.equal(compileFormula(Array(16).fill('close').join('\n')).outputs.length, 16);
  fails(`${'('.repeat(70)}close${')'.repeat(70)}`, undefined, 'This formula is nested too deeply');
  fails(`${'-'.repeat(70)}close`, undefined, 'This formula is nested too deeply');
  fails(`${'not '.repeat(70)}true`, undefined, 'This formula is nested too deeply');
  fails(`${'abs('.repeat(70)}close${')'.repeat(70)}`, undefined, 'This formula is nested too deeply');
  assert.equal(compileFormula(`${'('.repeat(30)}close${')'.repeat(30)}`).nodeCount, 2);
  fails('1e400', undefined, 'The number');
  // A long chain is not deep: it is parsed in a loop.
  assert.equal(compileFormula(Array(1500).fill('1').join('+')).nodeCount, 1);
});

test('formula: one node per distinct subexpression', () => {
  const count = (src) => compileFormula(src).nodeCount;
  assert.equal(count('ema(close, 20)'), 2); // close and the ema
  assert.equal(count('ema(close, 20) + ema(close, 20)'), 3);
  assert.equal(count('a = ema(close, 20)\nb = ema(close, 20)\na - b + a'), 4);
  assert.equal(count('(close + open) - (open + close)'), 4); // a + b and b + a are one node
  assert.equal(count('(close < open) or (open > close)'), 4); // so are a < b and b > a
  assert.equal(count('macd(close, 12, 26) + ema(close, 12)'), 5); // macd shares the ema
  assert.equal(count('atr(14) - rma(tr, 14)'), 3); // atr is rma of tr: tr, rma, sub
  assert.equal(count('sma(close, 2 * 5)'), count('sma(close, 10)'));
  assert.equal(count('close[1][2]'), count('close[3]'));
  // unused variables are not computed
  assert.equal(count('unused = sma(close, 50)\nclose + 1'), 2);
});

test('formula: constants are folded and never get a buffer', () => {
  const data = randomBars(5);
  const f = compileFormula('1 + 2 * 3');
  assert.equal(f.nodeCount, 1); // the output's own array, filled with 7
  assert.deepEqual(compute('1 + 2 * 3', data), [7, 7, 7, 7, 7]);
  assert.equal(compileFormula('true and close > open').nodeCount, 3); // and true disappears
  assert.equal(compileFormula('false and close > open').nodeCount, 1); // false
  assert.equal(compileFormula('close > open or true').nodeCount, 1); // true
  assert.equal(compileFormula('na ? close : open').nodeCount, 1); // unknown
  assert.equal(compileFormula('k = 2 * 10\nsma(close, k)').nodeCount, 2);
  assert.equal(compileFormula('close * (4 / 2)').nodeCount, 2);
  assert.deepEqual(compute('1 / 0', data), [NaN, NaN, NaN, NaN, NaN]);
  assert.equal(compileFormula('na').outputs[0].type, 'number');
  assert.equal(compileFormula('true').outputs[0].type, 'bool');

  // Folding and the loops compute the same thing: every op on constant pairs, with the constant on either side.
  const values = ['0', '1', '-2.5', '3', 'na', '7'];
  const series = (k) => `(close * 0 + ${k})`;
  for (const op of ['+', '-', '*', '/', '%', '^', '<', '<=', '>', '>=', '==', '!=']) {
    for (const a of values) {
      for (const b of values) {
        const folded = compute(`(${a}) ${op} (${b})`, data)[0];
        for (const src of [`${series(a)} ${op} (${b})`, `(${a}) ${op} ${series(b)}`, `${series(a)} ${op} ${series(b)}`]) {
          assert.ok(exact(compute(src, data)[0], folded), `${src}: ${compute(src, data)[0]} vs ${folded}`);
        }
      }
    }
  }
  for (const fn of ['abs', 'sqrt', 'log', 'exp', 'floor', 'ceil', 'sign', 'isna']) {
    for (const a of [...values, '0.5', '-0.5', '1.5']) {
      assert.ok(exact(compute(`${fn}(${series(a)})`, data)[0], compute(`${fn}(${a})`, data)[0]), `${fn}(${a})`);
    }
  }
  for (const [x, y] of [['1.005', '2'], ['-2.5', '0'], ['na', '1']]) {
    assert.ok(exact(compute(`round(${series(x)}, ${y})`, data)[0], compute(`round(${x}, ${y})`, data)[0]));
  }
});

test('formula: three-valued logic', () => {
  const data = randomBars(3);
  // Each truth value as a constant and as a series.
  const T = ['true', '(close > 0)'];
  const F = ['false', '(close < 0)'];
  const N = ['na', '(close > na)'];
  const values = [[1, T], [0, F], [NaN, N]];
  const and = (a, b) => (a === 0 || b === 0 ? 0 : a === 1 && b === 1 ? 1 : NaN);
  const or = (a, b) => (a === 1 || b === 1 ? 1 : a === 0 && b === 0 ? 0 : NaN);
  for (const [a, as] of values) {
    for (const x of as) {
      assert.ok(exact(compute(`not ${x}`, data)[1], a === a ? 1 - a : NaN), `not ${x}`);
      assert.ok(exact(compute(`isna(${x})`, data)[1], a === a ? 0 : 1), `isna(${x})`);
      for (const [b, bs] of values) {
        for (const y of bs) {
          assert.ok(exact(compute(`${x} and ${y}`, data)[1], and(a, b)), `${x} and ${y}`);
          assert.ok(exact(compute(`${x} or ${y}`, data)[1], or(a, b)), `${x} or ${y}`);
          assert.ok(exact(compute(`${x} && ${y}`, data)[1], and(a, b)), `${x} && ${y}`);
          assert.ok(exact(compute(`${x} || ${y}`, data)[1], or(a, b)), `${x} || ${y}`);
        }
      }
    }
  }
  // Arithmetic and comparisons with an unknown operand are unknown.
  assert.ok(Number.isNaN(compute('close + na', data)[1]));
  assert.ok(Number.isNaN(compute('close > na', data)[1]));
  assert.ok(Number.isNaN(compute('na ^ 0', data)[1]));
  assert.ok(Number.isNaN(compute('(close > na) ? 1 : 2', data)[1]));
  assert.ok(Number.isNaN(compute('if(close > na, 1, 2)', data)[1]));
});

test('formula: calendar series in a zone with summer time', () => {
  // Every 37 minutes across New York's switch to summer time on 2026-03-08 (02:00 → 03:00).
  const d = new BarData();
  const start = Date.UTC(2026, 2, 7, 0, 0);
  for (let i = 0; i < 200; i++) d.push(start + i * 37 * 60_000, 1, 1, 1, 1, 1);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short',
  });
  const WEEKDAYS = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
  const expected = { year: [], month: [], day: [], weekday: [], hour: [], minute: [] };
  for (let i = 0; i < d.length; i++) {
    const p = Object.fromEntries(parts.formatToParts(d.time[i]).map((x) => [x.type, x.value]));
    expected.year.push(+p.year);
    expected.month.push(+p.month);
    expected.day.push(+p.day);
    expected.weekday.push(WEEKDAYS[p.weekday]);
    expected.hour.push(+p.hour % 24);
    expected.minute.push(+p.minute);
  }
  for (const field of Object.keys(expected)) assertSeries(compute(field, d, { zone: NY }), expected[field], field, exact);
  const on8th = (h) => expected.hour.some((x, i) => expected.day[i] === 8 && x === h);
  assert.ok(on8th(1) && on8th(3) && !on8th(2), 'the data crosses the change, and 02:00 never happens');

  // A fixed offset, no zone at all (UTC), and dates far apart.
  const wide = new BarData();
  const rand = rng(4);
  for (let i = 0; i < 500; i++) wide.push(Date.UTC(1900, 0, 1) + Math.floor(rand() * 200 * 365.25 * 86_400_000), 1, 1, 1, 1, 1);
  const tokyo = 9 * HOUR;
  const fields = {
    year: (t) => t.getUTCFullYear(), month: (t) => t.getUTCMonth() + 1, day: (t) => t.getUTCDate(),
    weekday: (t) => ((t.getUTCDay() + 6) % 7) + 1, hour: (t) => t.getUTCHours(), minute: (t) => t.getUTCMinutes(),
  };
  for (const [field, get] of Object.entries(fields)) {
    const times = Array.from(wide.time.subarray(0, wide.length));
    assertSeries(compute(field, wide, {}), times.map((t) => get(new Date(t))), `${field} UTC`, exact);
    assertSeries(compute(field, wide, { zone: tokyo }), times.map((t) => get(new Date(t + tokyo))), `${field} +09:00`, exact);
  }
});

test('formula: vwap restarts each day of the zone', () => {
  const data = randomBars(200, 31, { start: Date.UTC(2026, 2, 6, 12), step: 30 * 60_000 });
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' });
  const { x, h, l, v } = columns(data);
  let pv = 0;
  let vv = 0;
  let last = '';
  const expected = x.map((c, i) => {
    const key = day.format(data.time[i]);
    if (key !== last) {
      pv = vv = 0;
      last = key;
    }
    pv += ((h[i] + l[i] + c) / 3) * v[i];
    vv += v[i];
    return vv > 0 ? pv / vv : NaN;
  });
  assertSeries(compute('vwap', data, { zone: NY }), expected, 'vwap');
  // In another zone the days, and so the restarts, fall elsewhere.
  assert.notDeepEqual(compute('vwap', data, { zone: 9 * HOUR }), compute('vwap', data, { zone: NY }));
  assert.equal(compileFormula('vwap').outputs[0].scale, 'price');
});

test('formula: output names', () => {
  const names = (src) => compileFormula(src).outputs.map((o) => `${o.key}:${o.name}`);
  assert.deepEqual(names('ema(close, 20)'), ['o0:ema(close, 20)']);
  assert.deepEqual(names('  ema(  close ,\n   20 )   # trailing comment'), ['o0:ema( close , 20 )']);
  assert.deepEqual(names('(close + // the close\n  open)'), ['o0:(close + open)']);
  assert.deepEqual(names('fast = ema(close, 12)\nslow = ema(close, 26)\nfast\n(slow)\nfast - slow'), ['o0:fast', 'o1:slow', 'o2:fast - slow']);
  assert.deepEqual(names('a = 1\nb = sma(close, 3)'), ['o0:b']);
  assert.deepEqual(names('x = close; x[1]'), ['o0:x[1]']);
  const long = names('sma(close, 20) + 2 * stdev(close, 20) + 0')[0].slice(3);
  assert.equal(long.length, 32);
  assert.equal(long, 'sma(close, 20) + 2 * stdev(clos…');
});

test('formula: price scale', () => {
  const PRICE = [
    'ema(close, 20)', '(high + low) / 2', 'sma(close, 20) + 2 * stdev(close, 20)', 'ema(close, 20) - 2.5 * atr(10)', 'max(high, close[1])',
    'close > open ? high : low', 'hl2[3]', 'vwap', 'valuewhen(cross(close, open), close)', 'nz(close[1], close)', 'sum(close, 3) / 3',
    '-(-close)', 'close', 'x = wma(hlc3, 5)\nx', 'lowest(low, 10) + tr', 'if(close > open, close, open)',
  ];
  const OTHER = [
    'close - ema(close, 20)', 'rsi(close, 14)', 'volume', 'close + 1', 'close * 2', 'close > open', 'macd(close)',
    'highest(high, 20) - lowest(low, 20)', 'close / open', 'atr(14)', 'sma(volume, 20)', 'roc(close)', 'close ^ 1', 'max(close, 100)',
    'cum(close)', 'stoch()', 'index',
  ];
  for (const src of PRICE) assert.equal(compileFormula(src).outputs[0].scale, 'price', src);
  for (const src of OTHER) assert.equal(compileFormula(src).outputs[0].scale, 'other', src);
});

test('formula: uses and lookback', () => {
  assert.deepEqual([...compileFormula('atr(14) + volume').uses].sort(), ['close', 'high', 'low', 'tr', 'volume']);
  assert.deepEqual([...compileFormula('hour == 9 and close > open').uses].sort(), ['close', 'hour', 'open', 'time']);
  assert.deepEqual([...compileFormula('unused = volume\n1').uses], []);
  const data = randomBars(100);
  const cases = [['close', 0], ['sma(close, 20)[5]', 24], ['rsi(close, 14)', 14], ['ema(sma(close, 10), 5)', 13], ['change(close, 3)', 3]];
  for (const [src, lb] of [...cases, ['crossover(close, sma(close, 4))', 4]]) {
    const f = compileFormula(src);
    assert.equal(f.lookback, lb, src);
    const out = compute(src, data);
    assert.ok(Number.isFinite(out[lb]) && (lb === 0 || Number.isNaN(out[lb - 1])), `${src}: known from bar ${lb}`);
  }
});

test('formula: tick data, where the four prices are one array', () => {
  const ticks = BarData.ticks(16);
  const rand = rng(12);
  let p = 1000;
  for (let i = 0; i < 300; i++) {
    p += Math.round((rand() - 0.5) * 10);
    ticks.push(i * 1000, p, p, p, p, 1 + Math.floor(rand() * 5));
  }
  const n = ticks.length;
  assert.ok(compute('hl2 - close', ticks).every((v) => v === 0));
  assert.ok(compute('ohlc4 == open', ticks).every((v) => v === 1));
  const tr = compute('tr', ticks);
  assert.ok(tr[0] === 0 && tr.slice(1).every((v, i) => v === Math.abs(ticks.close[i + 1] - ticks.close[i])));
  // bar by bar on ticks equals everything at once
  const run = compileFormula('atr(5) + ema(close, 9) - high[2]').bind();
  const live = BarData.ticks(4);
  for (let i = 0; i < n; i++) {
    live.push(ticks.time[i], 0, 0, 0, ticks.close[i], ticks.volume[i]);
    run.update(live, i);
  }
  assertSeries(Array.from(run.out.o0.subarray(0, n)), compute('atr(5) + ema(close, 9) - high[2]', ticks), 'ticks', exact);
});

test('formula: buffers grow with the data and keep their contents', () => {
  const src = 'ema(close, 10) + count(close > open, 5) + vwap';
  const data = new BarData(16);
  const all = randomBars(2000, 41);
  const run = compileFormula(src).bind();
  const seen = [];
  for (let i = 0; i < all.length; i++) {
    const b = all.bar(i);
    data.push(b.time, b.open, b.high, b.low, b.close, b.volume);
    run.update(data, i, data.length, { zone: NY });
    if (!seen.includes(run.out.o0)) seen.push(run.out.o0);
    assert.ok(run.out.o0.length >= data.capacity);
  }
  assert.ok(seen.length > 4, 'the arrays were replaced as the data grew');
  assertSeries(Array.from(run.out.o0.subarray(0, all.length)), compute(src, all, { zone: NY }), 'grown', exact);
});

test('formula: truncate then continue, prepend, and a from beyond what was computed', () => {
  const src = 'rsi(close, 14) + barssince(close > open) + cum(volume) / 1000 + valuewhen(rising(close, 2), low)';
  const first = randomBars(300, 51);
  const other = randomBars(300, 52);
  const data = first.slice(0, 300);
  const run = compileFormula(src).bind();
  run.update(data, 0);
  data.truncate(200);
  run.update(data, 200); // nothing to do
  for (let i = 200; i < 300; i++) {
    const b = other.bar(i);
    data.push(b.time, b.open, b.high, b.low, b.close, b.volume);
  }
  run.update(data, 200);
  assertSeries(Array.from(run.out.o0.subarray(0, 300)), compute(src, data), 'truncated', exact);

  // History loaded later: prepend, then everything again.
  const later = first.slice(100, 300);
  const run2 = compileFormula(src).bind().update(later, 0);
  assert.equal(later.prepend(first.slice(0, 100)), 100);
  run2.update(later, 0);
  assertSeries(Array.from(run2.out.o0.subarray(0, 300)), compute(src, first), 'prepended', exact);

  // A from past what was computed starts where the last update stopped.
  const run3 = compileFormula(src).bind();
  run3.update(first, 0, 120);
  run3.update(first, 250);
  assertSeries(Array.from(run3.out.o0.subarray(0, 300)), compute(src, first), 'from beyond', exact);

  // One formula, bound twice: the instances do not share buffers.
  const f = compileFormula('sma(close, 3)');
  const a = f.bind().update(first, 0);
  const b = f.bind().update(other, 0);
  assert.notEqual(a.out.o0, b.out.o0);
  assert.ok(near(a.out.o0[10], (first.close[8] + first.close[9] + first.close[10]) / 3));
  assert.deepEqual(a.outputs, f.outputs);
});

test('formula: the function and series lists', () => {
  const names = new Set();
  for (const f of [...FORMULA_FUNCTIONS, ...FORMULA_SERIES]) {
    assert.ok(!names.has(f.name), `${f.name} is listed once`);
    names.add(f.name);
    assert.ok(f.description.length > 0 && f.description.length < 80, f.name);
    assert.ok(/^[A-Z0-9(]/.test(f.description) && !f.description.endsWith('.'), `${f.name}: sentence case, no period`);
  }
  for (const f of FORMULA_FUNCTIONS) {
    assert.deepEqual(Object.keys(f).sort(), ['category', 'description', 'name', 'signature']);
    assert.ok(f.signature.startsWith(`${f.name}(`), f.name);
  }
  for (const s of FORMULA_SERIES) {
    assert.deepEqual(Object.keys(s).sort(), ['description', 'name']);
    compileFormula(s.name); // every listed series compiles
  }
  assert.ok(Object.isFrozen(FORMULA_FUNCTIONS) && Object.isFrozen(FORMULA_FUNCTIONS[0]));
});

test('formula: the compiler never evaluates text as code', () => {
  const dir = new URL('../src/formula/', import.meta.url);
  for (const file of readdirSync(dir)) {
    const text = readFileSync(new URL(file, dir), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
    assert.ok(!/\beval\s*\(|new\s+Function\b|\bFunction\s*\(/.test(text), file);
  }
  // Text that would be code elsewhere is just an unknown name or character here.
  for (const src of ['constructor', '__proto__', 'toString()', 'hasOwnProperty', 'globalThis', 'process.exit(1)', 'close["length"]', '`x`']) {
    assert.throws(() => compileFormula(src), FormulaError, src);
  }
  // Variables live in a Map, so even this name is only a name.
  const f = compileFormula('__proto__ = 2\nconstructor = __proto__ * close');
  assert.deepEqual(f.outputs.map((o) => o.name), ['constructor']);
  assert.equal(compute('__proto__ = 2\nconstructor = __proto__ * close', randomBars(3))[2], 2 * randomBars(3).close[2]);
});
