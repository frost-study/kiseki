/**
 * Footprint: what traded at each price inside one bar, split by the side that took the other's order.
 *
 * Prices are counted in ticks (`level = round(price / tickSize)`) and grouped into rows of `k` ticks. Rows are
 * pinned to the tick grid, centred on a multiple of k ticks (row r holds the levels r·k − ⌊k/2⌋ … r·k − ⌊k/2⌋ + k − 1),
 * so the same price always lands in the same row whichever bars are on screen.
 *
 * In each row, `bid` is the volume of sells (they hit the bid) and `ask` the volume of buys (they took the ask).
 */

/**
 * Footprint of the trades [from, to) of a tape.
 * @param {import('./TradeTape.js').TradeTape} tape
 * @param {number} from first trade
 * @param {number} to end (exclusive)
 * @param {number} tickSize
 * @param {number} [k] ticks per row
 * @param {{ maxRows?: number }} [opts] more rows than `maxRows` (4000) gives null: the caller should use larger rows
 * @returns {Footprint | null} null when there is no trade (or too many rows)
 *
 * @typedef {object} Footprint
 * @property {number} k          ticks per row
 * @property {number} tickSize
 * @property {number} row0       index of the lowest row (row r is centred on r·k ticks)
 * @property {number} rows       number of rows, from the bar's low to its high
 * @property {Float64Array} bid  sell volume per row (row0 first)
 * @property {Float64Array} ask  buy volume per row
 * @property {number} buy        total buy volume
 * @property {number} sell       total sell volume
 * @property {number} volume
 * @property {number} delta      buy − sell
 * @property {number} trades     number of trades
 * @property {number} vwap       volume-weighted average price
 * @property {number} poc        the row with the most volume (the lowest of equal ones), as an offset from row0
 * @property {boolean} unfinishedHigh  both sides traded in the top row (an auction that did not finish there)
 * @property {boolean} unfinishedLow   both sides traded in the bottom row
 */
export function computeFootprint(tape, from, to, tickSize, k = 1, { maxRows = 4000 } = {}) {
  from = Math.max(0, from);
  to = Math.min(tape.length, to);
  if (!(to > from) || !(tickSize > 0)) return null;
  k = Math.max(1, Math.round(k));
  const half = k >> 1;
  const { price, size, side } = tape;
  let lo = Infinity;
  let hi = -Infinity;
  for (let j = from; j < to; j++) {
    const r = Math.floor((Math.round(price[j] / tickSize) + half) / k);
    if (r < lo) lo = r;
    if (r > hi) hi = r;
  }
  const rows = hi - lo + 1;
  if (!(rows <= maxRows)) return null;
  const bid = new Float64Array(rows);
  const ask = new Float64Array(rows);
  let buy = 0;
  let sell = 0;
  let notional = 0;
  for (let j = from; j < to; j++) {
    const r = Math.floor((Math.round(price[j] / tickSize) + half) / k) - lo;
    const q = size[j];
    notional += price[j] * q;
    if (side[j] > 0) {
      ask[r] += q;
      buy += q;
    } else {
      bid[r] += q;
      sell += q;
    }
  }
  let poc = 0;
  let max = -1;
  for (let r = 0; r < rows; r++) {
    const v = bid[r] + ask[r];
    if (v > max) {
      max = v;
      poc = r;
    }
  }
  const volume = buy + sell;
  return {
    k,
    tickSize,
    row0: lo,
    rows,
    bid,
    ask,
    buy,
    sell,
    volume,
    delta: buy - sell,
    trades: to - from,
    vwap: volume > 0 ? notional / volume : price[to - 1],
    poc,
    unfinishedHigh: bid[rows - 1] > 0 && ask[rows - 1] > 0,
    unfinishedLow: bid[0] > 0 && ask[0] > 0,
  };
}

/**
 * The price range a row covers, edge to edge: [low, high] (each level is a tick tall, centred on its price).
 * @param {number} row a row index (row0 + offset)
 */
export function rowSpan(row, k, tickSize) {
  const first = row * k - (k >> 1);
  return [(first - 0.5) * tickSize, (first + k - 0.5) * tickSize];
}

/** The price in the middle of a row. */
export function rowPrice(row, k, tickSize) {
  const [lo, hi] = rowSpan(row, k, tickSize);
  return (lo + hi) / 2;
}

export const BUY_IMBALANCE = 1;
export const SELL_IMBALANCE = 2;

/**
 * Diagonal imbalances. A market buy lifts the ask at a price while a market sell at that moment would hit the
 * bid one row below, so buying is compared with the selling one row lower, and selling with the buying one row higher:
 *   buy imbalance at row r   ask[r] ≥ ratio × bid[r − 1]
 *   sell imbalance at row r  bid[r] ≥ ratio × ask[r + 1]
 * The volume itself must be at least `min` (and more than zero). A row with nothing on the other side of the
 * diagonal counts (any multiple of zero), but the bar's own edges do not: the top row has no row above it to
 * compare its selling with, and the bottom row no row below for its buying.
 * @param {ArrayLike<number>} bid
 * @param {ArrayLike<number>} ask
 * @param {{ ratio?: number, min?: number }} [opts] ratio defaults to 3 (300 %)
 * @returns {Uint8Array} per row: BUY_IMBALANCE | SELL_IMBALANCE bits
 */
export function findImbalances(bid, ask, { ratio = 3, min = 0 } = {}) {
  const rows = Math.min(bid.length, ask.length);
  const out = new Uint8Array(rows);
  for (let r = 0; r < rows; r++) {
    const a = ask[r];
    if (r > 0 && a > 0 && a >= min && a >= ratio * bid[r - 1]) out[r] |= BUY_IMBALANCE;
    const b = bid[r];
    if (r < rows - 1 && b > 0 && b >= min && b >= ratio * ask[r + 1]) out[r] |= SELL_IMBALANCE;
  }
  return out;
}

/**
 * Runs of at least `count` neighbouring rows with an imbalance on the same side (stacked imbalances).
 * @param {Uint8Array} flags from findImbalances
 * @returns {{ side: 'buy' | 'sell', from: number, to: number }[]} row offsets, `to` included
 */
export function stackedImbalances(flags, count = 3) {
  const runs = [];
  for (const [bit, side] of [[BUY_IMBALANCE, 'buy'], [SELL_IMBALANCE, 'sell']]) {
    let start = -1;
    for (let r = 0; r <= flags.length; r++) {
      const on = r < flags.length && (flags[r] & bit) !== 0;
      if (on && start < 0) start = r;
      if (!on && start >= 0) {
        if (r - start >= count) runs.push({ side, from: start, to: r - 1 });
        start = -1;
      }
    }
  }
  return runs.sort((p, q) => p.from - q.from);
}

/** The smallest number of ticks per row, from 1, 2, 5, 10, 20, 25, 50, 100, …, that is at least n. */
export function niceTicks(n) {
  if (!(n > 1)) return 1;
  for (let pow = 1; ; pow *= 10) {
    for (const m of [1, 2, 2.5, 5]) {
      const k = m * pow;
      if (Number.isInteger(k) && k >= n) return k;
    }
  }
}

/* ───────────── Numbers in one unit ───────────── */

/** Units a footprint can print its numbers in: powers of ten from a thousandth to a million. */
export const UNIT_EXPONENTS = [-3, -2, -1, 0, 1, 2, 3, 4, 5, 6];

/**
 * The power of ten of a unit setting: 100 → 2, 0.01 → −2. Anything that is not a power of ten in range
 * (and 'auto', and 'compact') gives null.
 * @param {number | string} unit
 * @returns {number | null}
 */
export function unitExponent(unit) {
  const u = Number(unit);
  if (!(u > 0) || !Number.isFinite(u)) return null;
  const e = Math.round(Math.log10(u));
  return Math.abs(u - 10 ** e) <= 1e-9 * u && e >= UNIT_EXPONENTS[0] && e <= UNIT_EXPONENTS.at(-1) ? e : null;
}

/**
 * Decimals the sizes are quoted in (0 to 3): the fewest with which every value is whole.
 * @param {Iterable<number>} values
 */
export function sizeDecimals(values) {
  let d = 0;
  for (const v of values) {
    while (d < 3) {
      const scaled = Math.abs(v) * 10 ** d;
      if (Math.abs(scaled - Math.round(scaled)) <= 1e-7 * Math.max(1, scaled)) break;
      d++;
    }
    if (d === 3) break;
  }
  return d;
}

/**
 * The unit in which the largest number takes at most `digits` digits, and no finer than the sizes are quoted
 * (`decimals`): one unit for every number, so that they can be compared at a glance.
 * @param {number} max the largest number to print (its absolute value)
 * @param {number} [digits] digits the largest number may take (4)
 * @param {number} [decimals] decimals of the sizes (0: whole numbers)
 * @returns {number} the exponent of the unit (2: hundreds)
 */
export function autoUnitExponent(max, digits = 4, decimals = 0) {
  const finest = Math.max(UNIT_EXPONENTS[0], 0 - Math.max(0, Math.round(decimals)));
  if (!(max > 0) || !Number.isFinite(max)) return Math.min(0, finest);
  digits = Math.max(1, Math.round(digits));
  let e = Math.max(finest, Math.floor(Math.log10(max)) + 1 - digits);
  // 9,999.6 is 10,000 once rounded: one digit more than its logarithm says.
  while (Math.round(max / 10 ** e) >= 10 ** digits) e++;
  return Math.min(e, UNIT_EXPONENTS.at(-1));
}

/**
 * A number in a unit. Units above one count in the unit (4,086 in tens is 409: what the unit is has to be said
 * next to the numbers); units below one are decimals (0.01: 12.30). The sign is the caller's.
 * @param {number} v
 * @param {number} exponent the unit's power of ten
 */
export function formatInUnit(v, exponent) {
  if (v !== v) return '—';
  const a = Math.abs(v);
  return exponent >= 0 ? String(Math.round(a / 10 ** exponent)) : a.toFixed(-exponent);
}

/** A unit above one as a factor: ×10, ×1K, ×1M ('' for one and below, where the numbers say it themselves). */
export function unitLabel(exponent) {
  if (!(exponent > 0)) return '';
  const lead = 10 ** (exponent % 3);
  return `×${lead === 1 && exponent < 3 ? '' : lead}${['', 'K', 'M', 'B'][Math.floor(exponent / 3)] ?? ''}`;
}
