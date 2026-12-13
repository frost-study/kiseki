/**
 * The built-in series and functions of Kiseki Formula.
 *
 * Each function has a public face (name, signature, description, category: what FORMULA_FUNCTIONS lists for a help
 * panel and for an AI's tool description) and, for the compiler, its arguments and a `build(graph, args)` that
 * turns checked arguments into graph nodes. Argument kinds:
 *   number   a number (a series or a constant)
 *   bool     a true/false condition
 *   any      either type; `same` lists arguments whose types must match (the two results of if())
 *   length   a constant whole number from 1 to MAX_LENGTH (a window); `build` gets the number itself
 *   digits   a constant whole number from 0 to 12
 * An argument with a `def` may be left out. A `variadic` function repeats its last argument.
 *
 * Several functions are written in terms of others (`macd` is two `ema` nodes, `atr` is `rma` of `tr`), so they
 * share nodes with whatever else the formula computes.
 */

/** Longest window and furthest history a formula may ask for. */
export const MAX_LENGTH = 5000;

const num = (name) => ({ name, kind: 'number' });
const bool = (name = 'cond') => ({ name, kind: 'bool' });
const any = (name, def = undefined) => ({ name, kind: 'any', def });
const len = (name = 'length', def = undefined) => ({ name, kind: 'length', def });

/** A window function of one series: op(x, length). */
const rolling = (op) => (g, [x, n]) => g.make(op, [g.arr(x)], n, 'number');
const math = (op) => (g, [x]) => g.op(op, [x]);
const crossing = (op) => (g, [a, b]) => g.make(op, a.op === 'k' && b.op === 'k' ? [g.arr(a), b] : [a, b], 0, 'bool');
const hundred = (g) => g.konst(100);

/** A function's entry; its name is what comes before the "(" of its signature. */
const def = (category, signature, description, args, build, more = {}) => ({
  name: signature.slice(0, signature.indexOf('(')),
  signature,
  description,
  category,
  args,
  build,
  ...more,
});

const X_LENGTH = [num('x'), len()];

const FUNCTIONS = [
  def('Averages', 'sma(x, length)', 'Simple moving average', X_LENGTH, rolling('sma')),
  def('Averages', 'ema(x, length)', 'Exponential moving average', X_LENGTH, rolling('ema')),
  def('Averages', 'wma(x, length)', 'Weighted moving average (newer bars weigh more)', X_LENGTH, rolling('wma')),
  def('Averages', 'rma(x, length)', 'Wilder’s moving average, as used by RSI and ATR', X_LENGTH, rolling('rma')),

  def('Windows', 'sum(x, length)', 'Sum of the last length bars', X_LENGTH, rolling('sum')),
  def('Windows', 'stdev(x, length)', 'Standard deviation of the last length bars', X_LENGTH, rolling('stdev')),
  def('Windows', 'highest(x, length)', 'Highest value of the last length bars', X_LENGTH, rolling('highest')),
  def('Windows', 'lowest(x, length)', 'Lowest value of the last length bars', X_LENGTH, rolling('lowest')),
  def('Windows', 'count(cond, length)', 'On how many of the last length bars the condition was true', [bool(), len()], (g, [c, n]) =>
    g.make('count', [g.arr(c)], n, 'number'),
  ),
  def('Windows', 'cum(x)', 'Running total from the first bar on (unknown values add nothing)', [num('x')], (g, [x]) =>
    g.make('cum', [g.arr(x)], 0, 'number'),
  ),

  def('Change', 'change(x, length = 1)', 'Difference from length bars ago', [num('x'), len('length', 1)], (g, [x, n]) =>
    g.op('sub', [x, g.shift(x, n)]),
  ),
  def('Change', 'roc(x, length = 1)', 'Rate of change from length bars ago, in percent', [num('x'), len('length', 1)], (g, [x, n]) =>
    g.op('mul', [hundred(g), g.op('sub', [g.op('div', [x, g.shift(x, n)]), g.konst(1)])]),
  ),

  def('Oscillators', 'rsi(x, length = 14)', 'Relative strength index (Wilder), 0 to 100', [num('x'), len('length', 14)], rolling('rsi')),
  def('Oscillators', 'atr(length = 14)', 'Average true range (Wilder)', [len('length', 14)], (g, [n]) =>
    g.make('rma', [seriesNode(g, 'tr')], n, 'number'),
  ),
  def('Oscillators', 'stoch(length = 14)', 'Stochastic %K: where the close sits in the recent range, 0 to 100', [len('length', 14)], (g, [n]) => {
    const lo = g.make('lowest', [seriesNode(g, 'low')], n);
    const hi = g.make('highest', [seriesNode(g, 'high')], n);
    return g.op('mul', [hundred(g), g.op('div', [g.op('sub', [seriesNode(g, 'close'), lo]), g.op('sub', [hi, lo])])]);
  }),
  def('Oscillators', 'macd(x, fast = 12, slow = 26)', 'MACD line: fast EMA minus slow EMA', [num('x'), len('fast', 12), len('slow', 26)],
    (g, [x, fast, slow]) => g.op('sub', [g.make('ema', [g.arr(x)], fast), g.make('ema', [g.arr(x)], slow)]),
  ),

  def('Crossings', 'crossover(a, b)', 'True on the bar where a moves above b', [num('a'), num('b')], crossing('xover')),
  def('Crossings', 'crossunder(a, b)', 'True on the bar where a moves below b', [num('a'), num('b')], crossing('xunder')),
  def('Crossings', 'cross(a, b)', 'True on the bar where a crosses b in either direction', [num('a'), num('b')], crossing('cross')),

  def('State', 'barssince(cond)', 'Bars since the condition was last true (0 on that bar)', [bool()], (g, [c]) =>
    g.make('barssince', [g.arr(c)], 0, 'number'),
  ),
  // valuewhen(c, na) is na whatever c does, and keeps the type 'any' that way.
  def('State', 'valuewhen(cond, x)', 'Value of x on the latest bar where the condition was true', [bool(), any('x')], (g, [c, x]) =>
    x.op === 'k' && x.k !== x.k ? x : g.make('valuewhen', [g.arr(c), x], 0, x.type),
  ),
  def('State', 'rising(x, length)', 'True when x rose on each of the last length bars', X_LENGTH, (g, [x, n]) => g.make('rising', [g.arr(x)], n, 'bool')),
  def('State', 'falling(x, length)', 'True when x fell on each of the last length bars', X_LENGTH, (g, [x, n]) => g.make('falling', [g.arr(x)], n, 'bool')),

  def('Math', 'abs(x)', 'Absolute value', [num('x')], math('abs')),
  def('Math', 'sqrt(x)', 'Square root', [num('x')], math('sqrt')),
  def('Math', 'log(x)', 'Natural logarithm (unknown for zero and below)', [num('x')], math('log')),
  def('Math', 'exp(x)', 'Exponential function: e to the power of x', [num('x')], math('exp')),
  def('Math', 'floor(x)', 'Round down to a whole number', [num('x')], math('floor')),
  def('Math', 'ceil(x)', 'Round up to a whole number', [num('x')], math('ceil')),
  def('Math', 'sign(x)', '1 when positive, -1 when negative, 0 at zero', [num('x')], math('sign')),
  def('Math', 'round(x, digits = 0)', 'Round to a number of decimal places', [num('x'), { name: 'digits', kind: 'digits', def: 0 }], (g, [x, d]) =>
    g.op('round', [x], d),
  ),
  def('Math', 'pow(a, b)', 'Power: a raised to the power of b', [num('a'), num('b')], (g, [a, b]) => g.op('pow', [a, b])),
  def('Math', 'min(a, b, …)', 'Smallest of the values', [num('a'), num('b')], (g, xs) => xs.reduce((a, b) => g.op('min', [a, b])), { variadic: true }),
  def('Math', 'max(a, b, …)', 'Largest of the values', [num('a'), num('b')], (g, xs) => xs.reduce((a, b) => g.op('max', [a, b])), { variadic: true }),
  def('Math', 'clamp(x, lo, hi)', 'The value of x, kept between lo and hi', [num('x'), num('lo'), num('hi')], (g, [x, lo, hi]) =>
    g.op('min', [g.op('max', [x, lo]), hi]),
  ),

  def('Logic', 'nz(x, y = 0)', 'The value of x, or y where x is unknown', [any('x'), any('y', null)], (g, [x, y]) =>
    g.op('nz', [x, y ?? g.konst(0, x.type)]), { same: [0, 1] },
  ),
  def('Logic', 'isna(x)', 'True where x is unknown', [any('x')], (g, [x]) => g.op('isna', [x])),
  def('Logic', 'if(cond, a, b)', 'Value a where the condition is true, b where it is false', [bool(), any('a'), any('b')], (g, [c, a, b]) =>
    g.op('sel', [c, a, b]), { same: [1, 2] },
  ),
];

/** Built-in series: `node(graph)` makes the node; `reads` are the raw columns it is computed from. */
const series = (name, description, reads, op = name, p = 0) => ({ name, description, reads, node: (g) => g.series(name, op, p) });
const column = (name, description) => series(name, description, [], 'col', name);
const calendar = (name, description) => series(name, description, ['time'], 'cal', name);

const SERIES = [
  column('open', 'Opening price of the bar'),
  column('high', 'Highest price of the bar'),
  column('low', 'Lowest price of the bar'),
  column('close', 'Closing (latest) price of the bar'),
  column('volume', 'Volume traded in the bar'),
  series('hl2', '(high + low) / 2', ['high', 'low']),
  series('hlc3', '(high + low + close) / 3, the typical price', ['high', 'low', 'close']),
  series('ohlc4', '(open + high + low + close) / 4', ['open', 'high', 'low', 'close']),
  series('tr', 'True range: the bar’s range including a gap from the previous close', ['high', 'low', 'close']),
  series('vwap', 'Volume-weighted average of hlc3 since the start of the day', ['high', 'low', 'close', 'volume', 'time']),
  series('index', 'Number of the bar, counting from 0 at the first bar', []),
  column('time', 'Start time of the bar, in milliseconds since 1970 (UTC)'),
  calendar('year', 'Year of the bar’s start, in the chart’s time zone'),
  calendar('month', 'Month of the bar’s start, 1 to 12'),
  calendar('day', 'Day of the month of the bar’s start, 1 to 31'),
  calendar('weekday', 'Day of the week of the bar’s start: 1 is Monday, 7 is Sunday'),
  calendar('hour', 'Hour of the bar’s start, 0 to 23'),
  calendar('minute', 'Minute of the bar’s start, 0 to 59'),
];

export const FUNCTION_MAP = new Map(FUNCTIONS.map((f) => [f.name, f]));
export const SERIES_MAP = new Map(SERIES.map((s) => [s.name, s]));

/** The node of a built-in series by name. */
export function seriesNode(g, name) {
  return SERIES_MAP.get(name).node(g);
}

/** Every function: { name, signature, description, category }, in the order of a help panel. */
export const FORMULA_FUNCTIONS = Object.freeze(
  FUNCTIONS.map(({ name, signature, description, category }) => Object.freeze({ name, signature, description, category })),
);

/** Every built-in series: { name, description }. */
export const FORMULA_SERIES = Object.freeze(SERIES.map(({ name, description }) => Object.freeze({ name, description })));
