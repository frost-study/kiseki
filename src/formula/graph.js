import { FormulaError } from './errors.js';
import { fold } from './kernels.js';

/**
 * The graph a formula compiles to: one node per distinct computation, each built after its inputs, so the order
 * of creation is an order to compute them in.
 *
 * Nodes are hash-consed: a node is looked up by its structure (op, parameter, type and the identity of its
 * inputs) before one is made, so `ema(close, 20)` written twice, or reached through a variable, is one node and
 * is computed once. Inputs of symmetric ops are put in a fixed order first, so `a + b` and `b + a` meet too.
 *
 * Constants are nodes of op 'k' that stay out of the table and never get an array. A row-by-row op whose inputs
 * are all constants is folded to a constant; the loops read a constant operand as a number. Where a computation
 * needs a whole series of a constant (`cum(1)`, `5[2]`, an output that is constant), `arr` makes a 'bcast' node
 * that fills an array with it.
 *
 * Every node also carries two estimates:
 *   lb   lookback: how many bars pass before it stops being unknown (best effort)
 *   w    if the value is an affine combination of price levels, what its weights add up to, else null.
 *        A moving average of the close has w = 1, a difference of two prices (or stdev, tr) w = 0, a sum of two
 *        prices w = 2. A formula whose output has w = 1 is a price and can be drawn over the bars.
 */

const COMMUTATIVE = new Set(['add', 'mul', 'eq', 'ne', 'and', 'or', 'min', 'max']);
const FLIPPED = { lt: 'gt', gt: 'lt', le: 'ge', ge: 'le' };
const BOOLEAN = new Set(['lt', 'le', 'gt', 'ge', 'eq', 'ne', 'and', 'or', 'not', 'isna']);
/** Ops whose value is a weighted mean (or a shift) of their input's: they keep its w. */
const KEEPS_W = new Set(['shift', 'sma', 'ema', 'wma', 'rma', 'highest', 'lowest', 'copy']);
/** Ops whose window length adds length - 1 bars of warm-up. */
const WINDOWED = new Set(['sma', 'ema', 'wma', 'rma', 'sum', 'stdev', 'highest', 'lowest', 'count']);

export const isConst = (node) => node.op === 'k';

/** The type two values share: 'any' (the literal na) goes with either; null when they do not fit. */
export function unify(a, b) {
  return a === 'any' ? b : b === 'any' || a === b ? a : null;
}

export class Graph {
  /** @param {number} maxNodes how many non-constant nodes may be made */
  constructor(maxNodes) {
    this.maxNodes = maxNodes;
    /** Non-constant nodes, in the order they were made (inputs first). */
    this.nodes = [];
    /** Where the expression being built sits in the source, for the error when there are too many nodes. */
    this.span = [0, 0];
  }

  #table = new Map();

  /** A constant: 'number', 'bool', or 'any' for the literal na. */
  konst(value, type = 'number') {
    return { op: 'k', k: value, type, ins: [], p: 0, w: null, lb: 0, id: -1 };
  }

  /** The node of an op, made once per structure. `type` 'any' becomes 'number' (a series has a definite type). */
  make(op, ins, p = 0, type = 'number') {
    if (type === 'any') type = 'number';
    const key = `${op}|${p}|${type}|${ins.map((x) => (isConst(x) ? `k${x.k}` : x.id)).join(',')}`;
    let node = this.#table.get(key);
    if (node) return node;
    if (this.nodes.length >= this.maxNodes) {
      throw new FormulaError('This formula is too complex: it needs more than {max} steps to compute', { max: this.maxNodes }, ...this.span);
    }
    node = { op, ins, p, type, id: this.nodes.length, w: affinity(op, ins, p), lb: lookback(op, ins, p) };
    this.nodes.push(node);
    this.#table.set(key, node);
    return node;
  }

  /** A whole series of a value: the node itself, or a constant broadcast to every bar. */
  arr(node) {
    return isConst(node) ? this.make('bcast', [], node.k, node.type) : node;
  }

  /** A built-in series. */
  series(name, op, p = 0) {
    const node = this.make(op, [], p, 'number');
    node.series = name;
    return node;
  }

  /** x[k]: a shift of a shift adds up, and x[0] and na[k] are themselves. */
  shift(node, k) {
    if (k === 0 || (isConst(node) && node.k !== node.k)) return node;
    if (node.op === 'shift') return this.make('shift', node.ins, node.p + k, node.type);
    return this.make('shift', [this.arr(node)], k, node.type);
  }

  /**
   * A row-by-row op (see `fold` for the list). Folds it when every input is a constant, simplifies what logic
   * allows with one constant, and puts the inputs of symmetric ops (and comparisons, by flipping them) in a
   * fixed order with a constant on the right.
   */
  op(op, ins, p = 0) {
    let [x, y, z] = ins;
    const type = op === 'sel' ? unify(y.type, z.type) : op === 'nz' ? unify(x.type, y.type) : BOOLEAN.has(op) ? 'bool' : 'number';
    if (ins.every(isConst)) return this.konst(fold(op, x.k, y?.k, z?.k, p), type);
    switch (op) {
      case 'sel': {
        if (isConst(y) && isConst(z) && y.k !== y.k && z.k !== z.k) return this.konst(NaN, type);
        if (!isConst(x)) break;
        const pick = x.k !== x.k ? this.konst(NaN, type) : x.k ? y : z;
        return isConst(pick) && pick.type !== type ? this.konst(pick.k, type) : pick;
      }
      case 'nz':
        if (isConst(x)) return x.k === x.k ? x : y;
        break;
      case 'and':
      case 'or': {
        if (isConst(x)) [x, y] = [y, x];
        // false and x = false, true and x = x; true or x = true, false or x = x (for every x, unknown too).
        const absorbing = op === 'and' ? 0 : 1;
        if (isConst(y) && y.k === absorbing) return y;
        if (isConst(y) && y.k === 1 - absorbing) return x;
        break;
      }
    }
    if (y && (COMMUTATIVE.has(op) || op in FLIPPED)) {
      const swap = isConst(x) ? !isConst(y) : !isConst(y) && x.id > y.id;
      if (swap) {
        [x, y] = [y, x];
        if (op in FLIPPED) op = FLIPPED[op];
      }
    }
    return this.make(op, z ? [x, y, z] : y ? [x, y] : [x], p, type);
  }
}

/** w of a node's value (see the file comment), or null when it is not an affine combination of prices. */
function affinity(op, ins, p) {
  const [x, y, z] = ins;
  const w = (node) => (node && !isConst(node) ? node.w : null);
  const same = (a, b) => (a !== null && b !== null && Math.abs(a - b) < 1e-9 ? a : null);
  switch (op) {
    case 'col':
      return p === 'volume' || p === 'time' ? null : 1;
    case 'hl2':
    case 'hlc3':
    case 'ohlc4':
    case 'vwap':
      return 1;
    case 'tr':
      return 0;
    case 'neg':
      return w(x) === null ? null : -w(x);
    case 'add':
      return w(x) === null || w(y) === null ? null : w(x) + w(y);
    case 'sub':
      return w(x) === null || w(y) === null ? null : w(x) - w(y);
    case 'mul': // a constant factor is always on the right
      return w(x) !== null && isConst(y) ? w(x) * y.k : null;
    case 'div':
      return w(x) !== null && isConst(y) ? w(x) / y.k : null;
    case 'sum':
      return w(x) === null ? null : w(x) * p;
    case 'stdev':
      return w(x) === null ? null : 0;
    case 'valuewhen':
      return w(y);
    case 'nz':
      return isConst(y) ? w(x) : same(w(x), w(y));
    case 'min':
    case 'max':
      return same(w(x), w(y));
    case 'sel':
      return same(w(y), w(z));
    default:
      return KEEPS_W.has(op) ? w(x) : null;
  }
}

/** Bars of warm-up before the node's value is known, at a guess that errs long. */
function lookback(op, ins, p) {
  let lb = 0;
  for (const x of ins) if (x.lb > lb) lb = x.lb;
  if (op === 'shift') return lb + p;
  if (WINDOWED.has(op)) return lb + p - 1;
  if (op === 'rsi' || op === 'rising' || op === 'falling') return lb + p;
  if (op === 'xover' || op === 'xunder' || op === 'cross') return lb + 1;
  return lb;
}
