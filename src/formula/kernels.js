import { offsetAt } from '../core/timezone.js';
import { ema, highest, lowest, rma, sma, stdev, trueRange, wma } from '../indicators/math.js';

/**
 * The loops that compute a compiled formula, one per kind of node.
 *
 * A compiled formula is a list of steps in dependency order. A step owns one Float64Array and fills its rows
 * [from, n) from the arrays of earlier steps, so a live tick (from = n - 1) costs one row per step however long
 * the data is. The kind of step is decided once per call, outside the loop; inside, a loop reads its inputs'
 * arrays and, for a constant operand, a plain number. Nothing is allocated per row and nothing recurses.
 *
 *   step = { op, o, a, b, c, ka, kb, kc, p, h }
 *     o        the slot of the step's own array
 *     a, b, c  slots of the inputs' arrays, or -1 where that input is the constant ka, kb or kc
 *     p        the step's parameter: a length, a number of bars back, a column or calendar field, digits
 *     h        slots of hidden arrays (rsi keeps its average gain and loss in them, vwap its running sums)
 *
 * Steps that carry something from bar to bar (ema, cum, barssince, valuewhen, rsi, vwap, …) read it back from
 * their own earlier rows or their hidden arrays, never from anything kept outside the arrays. That is what makes
 * them resumable: recomputing the last row after it changed gives the same numbers as recomputing everything.
 *
 * Values are numbers; true and false are 1 and 0, and NaN is unknown for both. Arithmetic and comparisons with
 * an unknown operand are unknown, division by zero is unknown, and logic is three-valued (false and unknown is
 * false, true or unknown is true). `fold` is the same arithmetic on single values, for folding constants at
 * compile time; the loops and `fold` must agree, and the tests check that they do.
 *
 * No loop reads a row after the one it writes, so a formula cannot see a bar that has not happened yet.
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;

/** How many hidden arrays a kind of step needs. */
export const HIDDEN = { rsi: 2, rising: 2, falling: 2, vwap: 3 };

/** Ops that work row by row on one input, with `p` as an optional parameter. */
const UNARY = new Set(['neg', 'not', 'abs', 'sqrt', 'log', 'exp', 'floor', 'ceil', 'sign', 'isna', 'round']);

const power = (x, y) => (x !== x || y !== y ? NaN : x ** y);
const roundTo = (x, digits) => (digits === 0 ? Math.round(x) : Math.round(x * 10 ** digits) / 10 ** digits);

/**
 * One row-by-row op on single values (x, y, z are its operands in order; p its parameter). Used to fold
 * constants; the loops below compute exactly this.
 */
export function fold(op, x, y, z, p) {
  switch (op) {
    case 'neg': return -x;
    case 'not': return x !== x ? NaN : 1 - x;
    case 'abs': return Math.abs(x);
    case 'sqrt': return Math.sqrt(x);
    case 'log': return x > 0 ? Math.log(x) : NaN;
    case 'exp': return Math.exp(x);
    case 'floor': return Math.floor(x);
    case 'ceil': return Math.ceil(x);
    case 'sign': return Math.sign(x);
    case 'isna': return x !== x ? 1 : 0;
    case 'round': return roundTo(x, p);
    case 'add': return x + y;
    case 'sub': return x - y;
    case 'mul': return x * y;
    case 'div': return y === 0 ? NaN : x / y;
    case 'mod': return x % y;
    case 'pow': return power(x, y);
    case 'lt': return x !== x || y !== y ? NaN : x < y ? 1 : 0;
    case 'le': return x !== x || y !== y ? NaN : x <= y ? 1 : 0;
    case 'gt': return x !== x || y !== y ? NaN : x > y ? 1 : 0;
    case 'ge': return x !== x || y !== y ? NaN : x >= y ? 1 : 0;
    case 'eq': return x !== x || y !== y ? NaN : x === y ? 1 : 0;
    case 'ne': return x !== x || y !== y ? NaN : x !== y ? 1 : 0;
    case 'and': return x === 0 || y === 0 ? 0 : x !== x || y !== y ? NaN : 1;
    case 'or': return x === 1 || y === 1 ? 1 : x !== x || y !== y ? NaN : 0;
    case 'min': return Math.min(x, y);
    case 'max': return Math.max(x, y);
    case 'nz': return x === x ? x : y;
    case 'sel': return x !== x ? NaN : x ? y : z;
    default: throw new Error(`fold: ${op} is not a row-by-row op`);
  }
}

/** Compute rows [from, n) of one step. */
export function runStep(s, bufs, data, zone, from, n) {
  if (from >= n) return;
  const o = bufs[s.o];
  const A = s.a < 0 ? null : bufs[s.a];
  const B = s.b < 0 ? null : bufs[s.b];
  const p = s.p;
  switch (s.op) {
    case 'bcast':
      o.fill(p, from, n);
      return;
    case 'copy':
      o.set(A.subarray(from, n), from);
      return;
    case 'index':
      for (let i = from; i < n; i++) o[i] = i;
      return;
    case 'hl2': {
      const { high, low } = data;
      for (let i = from; i < n; i++) o[i] = (high[i] + low[i]) / 2;
      return;
    }
    case 'hlc3': {
      const { high, low, close } = data;
      for (let i = from; i < n; i++) o[i] = (high[i] + low[i] + close[i]) / 3;
      return;
    }
    case 'ohlc4': {
      const { open, high, low, close } = data;
      for (let i = from; i < n; i++) o[i] = (open[i] + high[i] + low[i] + close[i]) / 4;
      return;
    }
    case 'tr':
      trueRange(data, o, from, n);
      return;
    case 'cal':
      calendar(data.time, p, zone, o, from, n);
      return;
    case 'vwap':
      vwap(data, zone, o, bufs[s.h[0]], bufs[s.h[1]], bufs[s.h[2]], from, n);
      return;
    case 'shift':
      for (let i = from; i < n; i++) o[i] = i >= p ? A[i - p] : NaN;
      return;
    case 'sma':
      sma(A, p, o, from, n);
      return;
    case 'ema':
      ema(A, p, o, from, n);
      return;
    case 'rma':
      rma(A, p, o, from, n);
      return;
    case 'wma':
      wma(A, p, o, from, n);
      return;
    case 'stdev':
      stdev(A, p, o, from, n);
      return;
    case 'highest':
      highest(A, p, o, from, n);
      unknownIfInfinite(o, from, n);
      return;
    case 'lowest':
      lowest(A, p, o, from, n);
      unknownIfInfinite(o, from, n);
      return;
    case 'sum':
      sum(A, p, o, from, n);
      return;
    case 'count':
      count(A, p, o, from, n);
      return;
    case 'cum':
      for (let i = from; i < n; i++) {
        const x = A[i];
        const prev = i > 0 ? o[i - 1] : NaN;
        o[i] = prev === prev ? (x === x ? prev + x : prev) : x;
      }
      return;
    case 'barssince':
      for (let i = from; i < n; i++) {
        const prev = i > 0 ? o[i - 1] : NaN;
        o[i] = A[i] === 1 ? 0 : prev === prev ? prev + 1 : NaN;
      }
      return;
    case 'valuewhen': {
      const kb = s.kb;
      for (let i = from; i < n; i++) o[i] = A[i] === 1 ? (B ? B[i] : kb) : i > 0 ? o[i - 1] : NaN;
      return;
    }
    case 'rsi':
      rsi(A, p, o, bufs[s.h[0]], bufs[s.h[1]], from, n);
      return;
    case 'rising':
    case 'falling':
      monotone(A, p, o, bufs[s.h[0]], bufs[s.h[1]], from, n, s.op === 'rising');
      return;
    case 'xover':
    case 'xunder':
    case 'cross':
      crossing(A, B, s.ka, s.kb, o, from, n, s.op === 'xover' ? 1 : s.op === 'xunder' ? 2 : 3);
      return;
    case 'sel':
      select(A, B, s.c < 0 ? null : bufs[s.c], s.kb, s.kc, o, from, n);
      return;
    default:
      if (UNARY.has(s.op)) unary(s.op, A, p, o, from, n);
      else if (A && B) binaryArrays(s.op, A, B, o, from, n);
      else if (A) binaryConstRight(s.op, A, s.kb, o, from, n);
      else binaryConstLeft(s.op, s.ka, B, o, from, n);
  }
}

/** highest/lowest of a window with no known value come out of math.js as ∓Infinity: that is unknown here. */
function unknownIfInfinite(o, from, n) {
  for (let i = from; i < n; i++) if (o[i] === Infinity || o[i] === -Infinity) o[i] = NaN;
}

function unary(op, A, p, o, from, n) {
  let i = from;
  switch (op) {
    case 'neg': for (; i < n; i++) o[i] = -A[i]; return;
    case 'not': for (; i < n; i++) { const x = A[i]; o[i] = x !== x ? NaN : 1 - x; } return;
    case 'abs': for (; i < n; i++) o[i] = Math.abs(A[i]); return;
    case 'sqrt': for (; i < n; i++) o[i] = Math.sqrt(A[i]); return;
    case 'log': for (; i < n; i++) { const x = A[i]; o[i] = x > 0 ? Math.log(x) : NaN; } return;
    case 'exp': for (; i < n; i++) o[i] = Math.exp(A[i]); return;
    case 'floor': for (; i < n; i++) o[i] = Math.floor(A[i]); return;
    case 'ceil': for (; i < n; i++) o[i] = Math.ceil(A[i]); return;
    case 'sign': for (; i < n; i++) o[i] = Math.sign(A[i]); return;
    case 'isna': for (; i < n; i++) o[i] = A[i] !== A[i] ? 1 : 0; return;
    case 'round': for (; i < n; i++) o[i] = roundTo(A[i], p); return;
  }
}

function binaryArrays(op, A, B, o, from, n) {
  let i = from;
  switch (op) {
    case 'add': for (; i < n; i++) o[i] = A[i] + B[i]; return;
    case 'sub': for (; i < n; i++) o[i] = A[i] - B[i]; return;
    case 'mul': for (; i < n; i++) o[i] = A[i] * B[i]; return;
    case 'div': for (; i < n; i++) { const y = B[i]; o[i] = y === 0 ? NaN : A[i] / y; } return;
    case 'mod': for (; i < n; i++) o[i] = A[i] % B[i]; return;
    case 'pow': for (; i < n; i++) o[i] = power(A[i], B[i]); return;
    case 'lt': for (; i < n; i++) { const x = A[i], y = B[i]; o[i] = x !== x || y !== y ? NaN : x < y ? 1 : 0; } return;
    case 'le': for (; i < n; i++) { const x = A[i], y = B[i]; o[i] = x !== x || y !== y ? NaN : x <= y ? 1 : 0; } return;
    case 'gt': for (; i < n; i++) { const x = A[i], y = B[i]; o[i] = x !== x || y !== y ? NaN : x > y ? 1 : 0; } return;
    case 'ge': for (; i < n; i++) { const x = A[i], y = B[i]; o[i] = x !== x || y !== y ? NaN : x >= y ? 1 : 0; } return;
    case 'eq': for (; i < n; i++) { const x = A[i], y = B[i]; o[i] = x !== x || y !== y ? NaN : x === y ? 1 : 0; } return;
    case 'ne': for (; i < n; i++) { const x = A[i], y = B[i]; o[i] = x !== x || y !== y ? NaN : x !== y ? 1 : 0; } return;
    case 'and': for (; i < n; i++) { const x = A[i], y = B[i]; o[i] = x === 0 || y === 0 ? 0 : x !== x || y !== y ? NaN : 1; } return;
    case 'or': for (; i < n; i++) { const x = A[i], y = B[i]; o[i] = x === 1 || y === 1 ? 1 : x !== x || y !== y ? NaN : 0; } return;
    case 'min': for (; i < n; i++) o[i] = Math.min(A[i], B[i]); return;
    case 'max': for (; i < n; i++) o[i] = Math.max(A[i], B[i]); return;
    case 'nz': for (; i < n; i++) { const x = A[i]; o[i] = x === x ? x : B[i]; } return;
    default: throw new Error(`formula: no loop for ${op}`);
  }
}

/** A binary op whose right operand is the constant y (the compiler moves constants of symmetric ops here). */
function binaryConstRight(op, A, y, o, from, n) {
  let i = from;
  const yKnown = y === y;
  switch (op) {
    case 'add': for (; i < n; i++) o[i] = A[i] + y; return;
    case 'sub': for (; i < n; i++) o[i] = A[i] - y; return;
    case 'mul': for (; i < n; i++) o[i] = A[i] * y; return;
    case 'div': if (y === 0) o.fill(NaN, i, n); else for (; i < n; i++) o[i] = A[i] / y; return;
    case 'mod': for (; i < n; i++) o[i] = A[i] % y; return;
    case 'pow': for (; i < n; i++) o[i] = power(A[i], y); return;
    case 'lt': for (; i < n; i++) { const x = A[i]; o[i] = x !== x || !yKnown ? NaN : x < y ? 1 : 0; } return;
    case 'le': for (; i < n; i++) { const x = A[i]; o[i] = x !== x || !yKnown ? NaN : x <= y ? 1 : 0; } return;
    case 'gt': for (; i < n; i++) { const x = A[i]; o[i] = x !== x || !yKnown ? NaN : x > y ? 1 : 0; } return;
    case 'ge': for (; i < n; i++) { const x = A[i]; o[i] = x !== x || !yKnown ? NaN : x >= y ? 1 : 0; } return;
    case 'eq': for (; i < n; i++) { const x = A[i]; o[i] = x !== x || !yKnown ? NaN : x === y ? 1 : 0; } return;
    case 'ne': for (; i < n; i++) { const x = A[i]; o[i] = x !== x || !yKnown ? NaN : x !== y ? 1 : 0; } return;
    case 'and': for (; i < n; i++) { const x = A[i]; o[i] = x === 0 || y === 0 ? 0 : x !== x || !yKnown ? NaN : 1; } return;
    case 'or': for (; i < n; i++) { const x = A[i]; o[i] = x === 1 || y === 1 ? 1 : x !== x || !yKnown ? NaN : 0; } return;
    case 'min': for (; i < n; i++) o[i] = Math.min(A[i], y); return;
    case 'max': for (; i < n; i++) o[i] = Math.max(A[i], y); return;
    case 'nz': for (; i < n; i++) { const x = A[i]; o[i] = x === x ? x : y; } return;
    default: throw new Error(`formula: no loop for ${op}`);
  }
}

/** The ops that are not symmetric, with the constant x on the left. */
function binaryConstLeft(op, x, B, o, from, n) {
  let i = from;
  switch (op) {
    case 'sub': for (; i < n; i++) o[i] = x - B[i]; return;
    case 'div': for (; i < n; i++) { const y = B[i]; o[i] = y === 0 ? NaN : x / y; } return;
    case 'mod': for (; i < n; i++) o[i] = x % B[i]; return;
    case 'pow': for (; i < n; i++) o[i] = power(x, B[i]); return;
    default: throw new Error(`formula: no loop for a constant on the left of ${op}`);
  }
}

/** cond ? a : b, where a and b are arrays or constants. An unknown condition gives an unknown value. */
function select(C, A, B, ka, kb, o, from, n) {
  for (let i = from; i < n; i++) {
    const c = C[i];
    o[i] = c !== c ? NaN : c ? (A ? A[i] : ka) : B ? B[i] : kb;
  }
}

/** Rolling sum, like math.js's sma: one add and one subtract per row, a full sum where the previous one is unknown. */
function sum(src, len, out, from, n) {
  for (let i = from; i < n; i++) {
    if (i < len - 1) {
      out[i] = NaN;
      continue;
    }
    const prev = i > 0 ? out[i - 1] : NaN;
    const cur = src[i];
    const drop = i >= len ? src[i - len] : NaN;
    if (prev === prev && drop === drop && cur === cur) {
      out[i] = prev + cur - drop;
    } else {
      let s = 0;
      for (let j = i - len + 1; j <= i; j++) s += src[j];
      out[i] = s;
    }
  }
}

/** How many of the last `len` rows are true (exactly 1). Counts are whole numbers, so the rolling update is exact. */
function count(src, len, out, from, n) {
  for (let i = from; i < n; i++) {
    if (i < len - 1) {
      out[i] = NaN;
      continue;
    }
    const prev = i > 0 ? out[i - 1] : NaN;
    if (prev === prev && i >= len) {
      out[i] = prev + (src[i] === 1 ? 1 : 0) - (src[i - len] === 1 ? 1 : 0);
    } else {
      let c = 0;
      for (let j = i - len + 1; j <= i; j++) if (src[j] === 1) c++;
      out[i] = c;
    }
  }
}

/**
 * Wilder's RSI, the same arithmetic as the registered `rsi` indicator: the average gain G and loss L are seeded
 * with the plain average of the first `len` changes and then smoothed. Seeding waits for `len` known changes in a
 * row (for a source that has its own warm-up); a change that is unknown later keeps G and L as they were and
 * makes that bar's value unknown.
 */
function rsi(src, len, out, G, L, from, n) {
  for (let i = from; i < n; i++) {
    const pg = i > 0 ? G[i - 1] : NaN;
    if (pg === pg) {
      const ch = src[i] - src[i - 1];
      if (ch === ch) {
        const g = (pg * (len - 1) + (ch > 0 ? ch : 0)) / len;
        const l = (L[i - 1] * (len - 1) + (ch < 0 ? -ch : 0)) / len;
        G[i] = g;
        L[i] = l;
        out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
      } else {
        G[i] = pg;
        L[i] = L[i - 1];
        out[i] = NaN;
      }
      continue;
    }
    let g = NaN;
    let l = NaN;
    if (i >= len) {
      g = 0;
      l = 0;
      for (let j = i - len + 1; j <= i; j++) {
        const ch = src[j] - src[j - 1];
        if (ch > 0) g += ch;
        else l -= ch;
      }
    }
    if (g === g && l === l) {
      G[i] = g / len;
      L[i] = l / len;
      out[i] = L[i] === 0 ? 100 : 100 - 100 / (1 + G[i] / L[i]);
    } else {
      G[i] = L[i] = out[i] = NaN;
    }
  }
}

/**
 * rising / falling: x moved the same way on each of the last `len` bars, as three-valued logic (false as soon as
 * one move in the window went the other way or sideways, unknown when none did but one is unknown). LF and LN hold
 * the latest row whose move was false or unknown, so each row is O(1). Row 0 has no previous bar: unknown.
 */
function monotone(A, len, o, LF, LN, from, n, up) {
  for (let i = from; i < n; i++) {
    const x = A[i];
    const y = i > 0 ? A[i - 1] : NaN;
    const c = x !== x || y !== y ? NaN : (up ? x > y : x < y) ? 1 : 0;
    const lf = c === 0 ? i : i > 0 ? LF[i - 1] : -Infinity;
    const ln = c !== c ? i : i > 0 ? LN[i - 1] : -Infinity;
    LF[i] = lf;
    LN[i] = ln;
    const start = i - len + 1;
    o[i] = lf >= start ? 0 : ln >= start ? NaN : 1;
  }
}

/** mode 1: a crosses above b, 2: below, 3: either. Unknown when any of the four values is unknown. */
function crossing(A, B, ka, kb, o, from, n, mode) {
  for (let i = from; i < n; i++) {
    if (i === 0) {
      o[i] = NaN;
      continue;
    }
    const a0 = A ? A[i] : ka;
    const a1 = A ? A[i - 1] : ka;
    const b0 = B ? B[i] : kb;
    const b1 = B ? B[i - 1] : kb;
    if (a0 !== a0 || a1 !== a1 || b0 !== b0 || b1 !== b1) o[i] = NaN;
    else o[i] = (mode & 1 && a0 > b0 && a1 <= b1) || (mode & 2 && a0 < b0 && a1 >= b1) ? 1 : 0;
  }
}

/** Year, month (1–12) or day (1–31) of a day number (days since 1970-01-01), without a Date (H. Hinnant's civil_from_days). */
function civil(days, part) {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  if (part === 'day') return doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  return part === 'month' ? m : yoe + era * 400 + (m <= 2 ? 1 : 0);
}

/** A calendar field of each bar's start time, on the clock of `zone`. */
function calendar(time, field, zone, o, from, n) {
  for (let i = from; i < n; i++) {
    const t = time[i];
    const local = t + offsetAt(zone, t);
    const days = Math.floor(local / DAY);
    const ms = local - days * DAY;
    switch (field) {
      case 'hour': o[i] = Math.floor(ms / HOUR); break;
      case 'minute': o[i] = Math.floor(ms / MINUTE) % 60; break;
      case 'weekday': o[i] = ((days % 7) + 10) % 7 + 1; break; // 1970-01-01 was a Thursday (4)
      default: o[i] = civil(days, field);
    }
  }
}

/** Volume-weighted average of hlc3 since the start of the bar's calendar day in `zone`. D: day number; PV, VV: running sums. */
function vwap(data, zone, o, D, PV, VV, from, n) {
  const { time, high, low, close, volume } = data;
  for (let i = from; i < n; i++) {
    const t = time[i];
    const day = Math.floor((t + offsetAt(zone, t)) / DAY);
    const v = volume[i];
    const pv = ((high[i] + low[i] + close[i]) / 3) * v;
    if (i > 0 && D[i - 1] === day) {
      PV[i] = PV[i - 1] + pv;
      VV[i] = VV[i - 1] + v;
    } else {
      PV[i] = pv;
      VV[i] = v;
    }
    D[i] = day;
    o[i] = VV[i] > 0 ? PV[i] / VV[i] : NaN;
  }
}
