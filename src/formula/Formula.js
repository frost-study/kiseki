import { FormulaError, locate, suggest } from './errors.js';
import { FUNCTION_MAP, MAX_LENGTH, SERIES_MAP, seriesNode } from './functions.js';
import { Graph, isConst, unify } from './graph.js';
import { HIDDEN, runStep } from './kernels.js';

export { FormulaError } from './errors.js';
export { FORMULA_FUNCTIONS, FORMULA_SERIES } from './functions.js';

/**
 * Kiseki Formula: a small expression language for indicators and trading rules, computed over a chart's bars.
 *
 *   const f = compileFormula('crossover(close, highest(high, 20)[1]) and volume > 2 * sma(volume, 20)');
 *   const run = f.bind();
 *   run.update(data, 0, data.length, { zone });   // everything
 *   run.update(data, data.length - 1);            // a live tick: constant time
 *   run.out[f.outputs[0].key];                    // Float64Array, 1 / 0 / NaN per bar
 *
 * The text comes from people and from an AI, so it is treated as untrusted: it is parsed by hand (never eval or
 * new Function), its size is limited (length, nodes, outputs, nesting), and nothing in it can reach a later bar.
 * `x[n]` with a constant n >= 0 is the only way to reach another bar, and every computation reads rows up to its
 * own; the tests check that appending bars never changes earlier results.
 *
 * The language
 *   statements    separated by new lines or ";". `name = expression` defines a variable; a bare expression is an
 *                 output. With no bare expression, the last variable is the output. # and // start comments.
 *   values        numbers, true, false, na (unknown); the built-in series (FORMULA_SERIES); variables
 *   operators     lowest to highest: c ? a : b · or || · and && · not ! · < <= > >= == != (not chained) ·
 *                 + - · * / % · unary - · ^ (right to left) · x[n] and calls f(…)
 *   types         number and true/false. Both are stored in Float64Arrays (true = 1, false = 0) with NaN for
 *                 unknown. Unknown in, unknown out, except logic, which is three-valued: false and na is false.
 *   functions     FORMULA_FUNCTIONS. Lengths are constant whole numbers.
 *
 * How it runs
 *   tokens → recursive-descent parser → a typed graph (graph.js) in which equal subexpressions are one node and
 *   constants are folded → the nodes the outputs need, in dependency order, as steps (kernels.js). A bound
 *   formula (`bind`) owns one Float64Array per step, sized to the data's capacity and grown with it, and
 *   `update(data, from, n)` runs each step's loop over rows [from, n). Like the helpers in indicators/math.js it
 *   trusts rows before `from` as its own earlier results, so after `data.truncate(k)` → `update(data, k)`, after
 *   a prepend → `update(data, 0)`, and after the zone changes → `update(data, 0)`.
 */

const MAX_DEPTH = 64;
/**
 * Steps that look over a window of `p` bars, and how many passes over it a bar can take. highest and lowest are
 * not among them: over many bars they keep a queue, so their cost does not grow with the window (indicators/math.js).
 */
const WINDOW_WORK = { sma: 1, ema: 1, rma: 1, wma: 1, sum: 1, count: 1, stdev: 2 };
/** A Map, not an object: a name such as `constructor` must not find anything inherited. */
const LITERALS = new Map([['true', [1, 'bool']], ['false', [0, 'bool']], ['na', [NaN, 'any']]]);
const WORDS = new Set(['and', 'or', 'not']);
const RESERVED = new Set(['and', 'or', 'not', 'true', 'false', 'na']);
const PUNCTUATION = ['==', '!=', '<=', '>=', '&&', '||', '+', '-', '*', '/', '%', '^', '(', ')', '[', ']', ',', '?', ':', '<', '>', '!', '=', ';'];
const OPS = { '+': 'add', '-': 'sub', '*': 'mul', '/': 'div', '%': 'mod', '^': 'pow', '<': 'lt', '<=': 'le', '>': 'gt', '>=': 'ge', '==': 'eq', '!=': 'ne' };
const COMPARISONS = new Set(['<', '<=', '>', '>=', '==', '!=']);
const NUMBER = /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
const WORD = /[A-Za-z_][A-Za-z0-9_]*/y;
const TAIL = /[A-Za-z0-9_.]*/y;

const BOTH_TYPES = 'one is a number and the other a true/false condition';

/**
 * Compile a formula. Throws a FormulaError when the text is not a formula that can run.
 * @param {string} source
 * @param {{ maxLength?: number, maxNodes?: number, maxOutputs?: number, maxArrays?: number, maxWork?: number }} [limits]
 *   maxArrays: how many arrays of the data's length a bound formula may hold (its memory); maxWork: how many
 *   bars its windows may add up to, which is what one bar can cost to compute (its time)
 */
export function compileFormula(source, { maxLength = 4000, maxNodes = 400, maxOutputs = 16, maxArrays = 64, maxWork = 10_000 } = {}) {
  const text = String(source ?? '');
  try {
    if (text.length > maxLength) {
      const params = { length: text.length, max: maxLength };
      throw new FormulaError('This formula is too long: it has {length} characters, and at most {max} are allowed', params, maxLength, text.length);
    }
    const graph = new Graph(maxNodes);
    const { outputs, last } = new Parser(text, tokenize(text), graph, maxOutputs).parse();
    const results = outputs.map((v) => ({ v, name: v.name ?? nameOf(text, v.pos, v.end) }));
    if (!results.length) {
      if (!last) throw new FormulaError('The formula is empty: write an expression such as ema(close, 20)', {}, 0, text.length);
      results.push({ v: last, name: last.name });
    }
    return new Formula(text, graph, results, { maxArrays, maxWork });
  } catch (error) {
    if (error instanceof FormulaError) locate(error, text);
    throw error;
  }
}

/** An output's name made from its source text: comments out, white space collapsed, at most 32 characters. */
function nameOf(text, pos, end) {
  const s = text.slice(pos, end).replace(/(#|\/\/)[^\n]*/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > 32 ? `${s.slice(0, 31)}…` : s;
}

/* ───────────── Tokens ───────────── */

/**
 * Split the source into tokens { t, v, pos, end } (t: 'num' with the value in `n`, 'id', 'op', 'nl', 'eof').
 * A new line inside brackets does not end a statement, so a long call can be spread over several lines.
 */
function tokenize(src) {
  const tokens = [];
  let depth = 0;
  let i = 0;
  const push = (t, v, pos, end, n = 0) => tokens.push({ t, v, pos, end, n });
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\n') {
      if (depth === 0) push('nl', '\n', i, i + 1);
      i++;
    } else if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
    } else if (ch === '#' || (ch === '/' && src[i + 1] === '/')) {
      while (i < src.length && src[i] !== '\n') i++;
    } else if ((ch >= '0' && ch <= '9') || (ch === '.' && src[i + 1] >= '0' && src[i + 1] <= '9')) {
      NUMBER.lastIndex = i;
      NUMBER.exec(src);
      let end = NUMBER.lastIndex;
      TAIL.lastIndex = end;
      TAIL.exec(src);
      if (TAIL.lastIndex > end) {
        end = TAIL.lastIndex;
        throw new FormulaError('“{text}” is not a number', { text: src.slice(i, end) }, i, end);
      }
      const value = Number(src.slice(i, end));
      if (!Number.isFinite(value)) throw new FormulaError('The number {text} is too large', { text: src.slice(i, end) }, i, end);
      push('num', src.slice(i, end), i, end, value);
      i = end;
    } else if (/[A-Za-z_]/.test(ch)) {
      WORD.lastIndex = i;
      WORD.exec(src);
      const word = src.slice(i, WORD.lastIndex);
      push(WORDS.has(word) ? 'op' : 'id', word, i, WORD.lastIndex);
      i = WORD.lastIndex;
    } else {
      const p = PUNCTUATION.find((s) => src.startsWith(s, i));
      if (!p) {
        const char = String.fromCodePoint(src.codePointAt(i));
        throw new FormulaError('Unexpected character “{char}”', { char }, i, i + char.length);
      }
      if (p === '(' || p === '[') depth++;
      else if ((p === ')' || p === ']') && depth > 0) depth--;
      push(p === ';' ? 'nl' : 'op', p, i, i + p.length);
      i += p.length;
    }
  }
  push('eof', '', src.length, src.length);
  return tokens;
}

/* ───────────── Parser ───────────── */

/**
 * Parses and builds the graph in one pass. Every expression comes back as a value { n: node, type, pos, end },
 * plus `name` when it is just a variable (which names an output). Types are 'number', 'bool', or 'any' for na.
 */
class Parser {
  constructor(src, tokens, graph, maxOutputs) {
    this.#src = src;
    this.#tokens = tokens;
    this.#g = graph;
    this.#maxOutputs = maxOutputs;
    // Names that some statement defines, to tell "used before it is defined" from "unknown".
    for (let k = 0; k + 1 < tokens.length; k++) {
      if (tokens[k].t === 'id' && tokens[k + 1].v === '=' && (k === 0 || tokens[k - 1].t === 'nl')) this.#assigned.add(tokens[k].v);
    }
  }

  #src;
  #tokens;
  #g;
  #maxOutputs;
  #i = 0;
  #depth = 0;
  #vars = new Map();
  #assigned = new Set();
  #defining = null;

  /** @returns {{ outputs: object[], last: object | null }} the bare expressions, and the last variable defined */
  parse() {
    const outputs = [];
    let last = null;
    for (;;) {
      while (this.#peek().t === 'nl') this.#i++;
      const t = this.#peek();
      if (t.t === 'eof') break;
      if (this.#peek(1).v === '=' && (t.t === 'id' || RESERVED.has(t.v))) {
        last = this.#assignment();
      } else {
        const v = this.#ternary();
        if (outputs.length >= this.#maxOutputs) {
          throw new FormulaError('A formula can have at most {max} outputs', { max: this.#maxOutputs }, v.pos, v.end);
        }
        outputs.push(v);
      }
      this.#endOfStatement();
    }
    return { outputs, last };
  }

  #peek(k = 0) {
    return this.#tokens[Math.min(this.#i + k, this.#tokens.length - 1)];
  }

  #next() {
    return this.#tokens[this.#i++];
  }

  #is(v) {
    const t = this.#peek();
    return t.t === 'op' && t.v === v;
  }

  #expect(v) {
    const t = this.#peek();
    if (t.t === 'op' && t.v === v) return this.#next();
    if (t.t === 'eof') throw new FormulaError('Expected “{expected}” before the end of the formula', { expected: v }, t.pos, t.end);
    if (t.v === '\n') throw new FormulaError('Expected “{expected}” before the end of the line', { expected: v }, t.pos, t.end);
    throw new FormulaError('Expected “{expected}”, but found “{found}”', { expected: v, found: t.v }, t.pos, t.end);
  }

  /** One level deeper (brackets, a call, an operand of a prefix operator, …), with the limit on how deep. */
  #enter(t) {
    if (++this.#depth > MAX_DEPTH) {
      throw new FormulaError('This formula is nested too deeply: at most {max} levels are allowed', { max: MAX_DEPTH }, t.pos, t.end);
    }
  }

  #leave() {
    this.#depth--;
  }

  /** A value for a node, covering [pos, end) of the source. */
  #value(node, pos, end) {
    return { n: node, type: node.type, pos, end };
  }

  /** Set the span the graph reports when it runs out of nodes. */
  #at(pos, end) {
    this.#g.span = [pos, end];
  }

  #assignment() {
    const t = this.#next();
    this.#next(); // =
    const name = t.v;
    if (RESERVED.has(name)) throw new FormulaError('“{name}” is a reserved word: choose another name for the variable', { name }, t.pos, t.end);
    if (SERIES_MAP.has(name)) {
      throw new FormulaError('“{name}” is a built-in series and cannot be given a new value. To compare two values, use “==”', { name }, t.pos, t.end);
    }
    if (FUNCTION_MAP.has(name)) throw new FormulaError('“{name}” is the name of a function: choose another name for the variable', { name }, t.pos, t.end);
    if (this.#vars.has(name)) throw new FormulaError('The variable “{name}” is already defined: choose another name', { name }, t.pos, t.end);
    this.#defining = name;
    const v = this.#ternary();
    this.#defining = null;
    const named = { ...v, name };
    this.#vars.set(name, named);
    return named;
  }

  #endOfStatement() {
    const t = this.#peek();
    if (t.t === 'nl' || t.t === 'eof') return;
    if (t.v === '=') throw new FormulaError('Unexpected “=”. To compare two values, use “==”', {}, t.pos, t.end);
    if (t.v === ')' || t.v === ']') throw new FormulaError('This “{found}” has no matching opening bracket', { found: t.v }, t.pos, t.end);
    throw new FormulaError('Unexpected “{found}”. Is an operator missing? Separate statements with a new line or “;”', { found: t.v }, t.pos, t.end);
  }

  /* Type checks. `what` is the operator as written. */

  #number(v, what) {
    if (v.type === 'bool') throw new FormulaError('“{op}” needs a number here, but this is a true/false condition', { op: what }, v.pos, v.end);
    return v;
  }

  #condition(v, what) {
    if (v.type === 'number') throw new FormulaError('“{op}” needs a true/false condition here, but this is a number', { op: what }, v.pos, v.end);
    return v;
  }

  /* Expressions, from the lowest precedence to the highest. */

  #ternary() {
    const cond = this.#or();
    if (!this.#is('?')) return cond;
    const q = this.#next();
    this.#condition(cond, '?');
    this.#enter(q);
    const a = this.#ternary();
    this.#expect(':');
    const b = this.#ternary();
    this.#leave();
    if (!unify(a.type, b.type)) {
      throw new FormulaError(`Both results of “? :” must be of the same type, but ${BOTH_TYPES}`, {}, a.pos, b.end);
    }
    this.#at(cond.pos, b.end);
    return this.#value(this.#g.op('sel', [cond.n, a.n, b.n]), cond.pos, b.end);
  }

  #logic(op, words, next) {
    let left = next();
    while (words.includes(this.#peek().v) && this.#peek().t === 'op') {
      const t = this.#next();
      const right = next();
      this.#condition(left, t.v);
      this.#condition(right, t.v);
      this.#at(left.pos, right.end);
      left = this.#value(this.#g.op(op, [left.n, right.n]), left.pos, right.end);
    }
    return left;
  }

  #or() {
    return this.#logic('or', ['or', '||'], () => this.#and());
  }

  #and() {
    return this.#logic('and', ['and', '&&'], () => this.#not());
  }

  #not() {
    if (!this.#is('not') && !this.#is('!')) return this.#comparison();
    const t = this.#next();
    this.#enter(t);
    const x = this.#condition(this.#not(), t.v);
    this.#leave();
    this.#at(t.pos, x.end);
    return this.#value(this.#g.op('not', [x.n]), t.pos, x.end);
  }

  #comparison() {
    const left = this.#additive();
    const t = this.#peek();
    if (t.t !== 'op' || !COMPARISONS.has(t.v)) return left;
    this.#next();
    const right = this.#additive();
    const again = this.#peek();
    if (again.t === 'op' && COMPARISONS.has(again.v)) {
      throw new FormulaError('Comparisons cannot be chained: write “a < b and b < c” instead of “a < b < c”', {}, again.pos, again.end);
    }
    if (t.v === '==' || t.v === '!=') {
      if (!unify(left.type, right.type)) {
        throw new FormulaError(`“{op}” compares two values of the same type, but ${BOTH_TYPES}`, { op: t.v }, left.pos, right.end);
      }
    } else {
      this.#number(left, t.v);
      this.#number(right, t.v);
    }
    this.#at(left.pos, right.end);
    return this.#value(this.#g.op(OPS[t.v], [left.n, right.n]), left.pos, right.end);
  }

  #arithmetic(ops, next) {
    let left = next();
    while (this.#peek().t === 'op' && ops.includes(this.#peek().v)) {
      const t = this.#next();
      const right = next();
      left = this.#binary(t, left, right);
    }
    return left;
  }

  #binary(t, left, right) {
    this.#number(left, t.v);
    this.#number(right, t.v);
    this.#at(left.pos, right.end);
    return this.#value(this.#g.op(OPS[t.v], [left.n, right.n]), left.pos, right.end);
  }

  #additive() {
    return this.#arithmetic(['+', '-'], () => this.#multiplicative());
  }

  #multiplicative() {
    return this.#arithmetic(['*', '/', '%'], () => this.#unary());
  }

  #unary() {
    if (!this.#is('-')) return this.#power();
    const t = this.#next();
    this.#enter(t);
    const x = this.#number(this.#unary(), '-');
    this.#leave();
    this.#at(t.pos, x.end);
    return this.#value(this.#g.op('neg', [x.n]), t.pos, x.end);
  }

  #power() {
    const base = this.#postfix();
    if (!this.#is('^')) return base;
    const t = this.#next();
    this.#enter(t);
    const exponent = this.#unary(); // right to left: 2^3^2 is 2^9, and 2^-1 is allowed
    this.#leave();
    return this.#binary(t, base, exponent);
  }

  #postfix() {
    let v = this.#primary();
    while (this.#is('[')) {
      const open = this.#next();
      this.#enter(open);
      const k = this.#ternary();
      const close = this.#expect(']');
      this.#leave();
      const bars = isConst(k.n) && k.type !== 'bool' ? k.n.k : NaN;
      if (!Number.isInteger(bars)) {
        throw new FormulaError('The number of bars back in “[ ]” must be a constant whole number, as in close[1]', {}, open.pos, close.end);
      }
      if (bars < 0) throw new FormulaError('A formula cannot look ahead: [{n}] would read a bar that has not happened yet', { n: bars }, open.pos, close.end);
      if (bars > MAX_LENGTH) {
        throw new FormulaError('A formula can look back at most {max} bars, but [{n}] asks for more', { max: MAX_LENGTH, n: bars }, open.pos, close.end);
      }
      this.#at(v.pos, close.end);
      const shifted = this.#g.shift(v.n, bars);
      // x[a][b] is x[a + b]: the limit is on how far back the whole of it reaches.
      if (shifted.op === 'shift' && shifted.p > MAX_LENGTH) {
        throw new FormulaError('A formula can look back at most {max} bars, but [{n}] asks for more', { max: MAX_LENGTH, n: shifted.p }, v.pos, close.end);
      }
      v = this.#value(shifted, v.pos, close.end);
    }
    return v;
  }

  #primary() {
    const t = this.#peek();
    if (t.t === 'num') {
      this.#next();
      return this.#value(this.#g.konst(t.n, 'number'), t.pos, t.end);
    }
    if (t.t === 'id') {
      this.#next();
      return this.#is('(') ? this.#call(t) : this.#name(t);
    }
    if (this.#is('(')) {
      const open = this.#next();
      this.#enter(open);
      const v = this.#ternary();
      const close = this.#expect(')');
      this.#leave();
      return { ...v, pos: open.pos, end: close.end };
    }
    if (t.t === 'eof') throw new FormulaError('Expected a value before the end of the formula', {}, t.pos, t.end);
    if (t.v === '\n') throw new FormulaError('Expected a value before the end of the line', {}, t.pos, t.end);
    throw new FormulaError('Expected a value, but found “{found}”', { found: t.v }, t.pos, t.end);
  }

  /** A name that is not called: a literal, a variable or a built-in series. */
  #name(t) {
    const name = t.v;
    const literal = LITERALS.get(name);
    if (literal) {
      const [k, type] = literal;
      return this.#value(this.#g.konst(k, type), t.pos, t.end);
    }
    const v = this.#vars.get(name);
    if (v) return { ...v, pos: t.pos, end: t.end };
    if (SERIES_MAP.has(name)) {
      this.#at(t.pos, t.end);
      return this.#value(seriesNode(this.#g, name), t.pos, t.end);
    }
    const fn = FUNCTION_MAP.get(name);
    if (fn) throw new FormulaError('“{name}” is a function: call it with parentheses, as in {signature}', { name, signature: fn.signature }, t.pos, t.end);
    if (name === this.#defining) {
      throw new FormulaError('The variable “{name}” cannot be used in its own definition', { name }, t.pos, t.end);
    }
    if (this.#assigned.has(name)) throw new FormulaError('The variable “{name}” is used before it is defined', { name }, t.pos, t.end);
    const suggestion = suggest(name, [...SERIES_MAP.keys(), ...this.#vars.keys(), ...LITERALS.keys()]);
    if (suggestion) throw new FormulaError('Unknown name “{name}”. Did you mean “{suggestion}”?', { name, suggestion }, t.pos, t.end);
    throw new FormulaError('Unknown name “{name}”', { name }, t.pos, t.end);
  }

  #call(t) {
    const name = t.v;
    const fn = FUNCTION_MAP.get(name);
    if (!fn) {
      if (SERIES_MAP.has(name) || this.#vars.has(name) || LITERALS.has(name)) {
        throw new FormulaError('“{name}” is not a function, so it cannot be followed by “(”', { name }, t.pos, t.end);
      }
      const suggestion = suggest(name, FUNCTION_MAP.keys());
      if (suggestion) throw new FormulaError('Unknown function “{name}”. Did you mean “{suggestion}”?', { name, suggestion }, t.pos, t.end);
      throw new FormulaError('Unknown function “{name}”', { name }, t.pos, t.end);
    }
    const open = this.#next();
    this.#enter(open);
    const args = [];
    if (!this.#is(')')) {
      args.push(this.#ternary());
      while (this.#is(',')) {
        this.#next();
        args.push(this.#ternary());
      }
    }
    const close = this.#expect(')');
    this.#leave();
    const pos = t.pos;
    const end = close.end;
    const specs = fn.args;
    const min = specs.filter((a) => a.def === undefined).length;
    const max = fn.variadic ? Infinity : specs.length;
    if (args.length < min || args.length > max) {
      const params = { name, min, max, count: args.length, signature: fn.signature };
      const template =
        fn.variadic ? 'Wrong number of arguments for {name}(): expected at least {min}, got {count}. Use it as {signature}' :
        min === max ? 'Wrong number of arguments for {name}(): expected {min}, got {count}. Use it as {signature}' :
        'Wrong number of arguments for {name}(): expected {min} to {max}, got {count}. Use it as {signature}';
      throw new FormulaError(template, params, pos, end);
    }
    const resolved = [];
    for (let j = 0; j < Math.max(specs.length, args.length); j++) {
      const spec = specs[Math.min(j, specs.length - 1)];
      resolved.push(this.#argument(fn, spec, args[j]));
    }
    for (let j = 0; fn.same && j + 1 < fn.same.length; j++) {
      const a = resolved[fn.same[j]];
      const b = resolved[fn.same[j + 1]];
      if (a && b && !unify(a.type, b.type)) {
        const params = { name, a: specs[fn.same[j]].name, b: specs[fn.same[j + 1]].name };
        throw new FormulaError(`{name}() needs “{a}” and “{b}” of the same type, but ${BOTH_TYPES}`, params, pos, end);
      }
    }
    this.#at(pos, end);
    return this.#value(fn.build(this.#g, resolved), pos, end);
  }

  /** Check one argument against its spec; a left-out argument becomes its default. */
  #argument(fn, spec, v) {
    if (!v) {
      if (spec.kind === 'length' || spec.kind === 'digits') return spec.def;
      return spec.def === null ? null : this.#g.konst(spec.def);
    }
    const params = { name: fn.name, arg: spec.name, signature: fn.signature };
    switch (spec.kind) {
      case 'number':
        if (v.type === 'bool') throw new FormulaError('{name}() needs a number for “{arg}”, but this is a true/false condition', params, v.pos, v.end);
        return v.n;
      case 'bool':
        if (v.type === 'number') throw new FormulaError('{name}() needs a true/false condition for “{arg}”, but this is a number', params, v.pos, v.end);
        return v.n;
      case 'any':
        return v.n;
      default: {
        const [lo, hi] = spec.kind === 'length' ? [1, MAX_LENGTH] : [0, 12];
        const k = isConst(v.n) && v.type !== 'bool' ? v.n.k : NaN;
        if (!Number.isInteger(k)) {
          const template = 'In {name}(), “{arg}” must be a constant whole number, such as {example}. Use it as {signature}';
          throw new FormulaError(template, { ...params, example: spec.kind === 'length' ? 14 : 2 }, v.pos, v.end);
        }
        if (k < lo || k > hi) {
          const range = { ...params, min: lo, max: hi, value: k };
          throw new FormulaError('In {name}(), “{arg}” must be from {min} to {max}, but it is {value}', range, v.pos, v.end);
        }
        return k;
      }
    }
  }
}

/* ───────────── Compiled formula ───────────── */

/** A compiled formula: what it computes, and `bind()` for an instance with buffers of its own. */
class Formula {
  constructor(source, graph, results, limits) {
    this.source = source;
    // Outputs get arrays of their own: a constant is broadcast, and a raw column is copied rather than handed out.
    const roots = results.map(({ v }) => {
      graph.span = [v.pos, v.end];
      const node = v.n;
      if (isConst(node)) return graph.make('bcast', [], node.k, v.type === 'bool' ? 'bool' : 'number');
      return node.op === 'col' ? graph.make('copy', [node], 0, node.type) : node;
    });
    // Keep only what the outputs need. Nodes come inputs first, so one pass from the end finds them all.
    const nodes = graph.nodes;
    const keep = new Uint8Array(nodes.length);
    for (const r of roots) keep[r.id] = 1;
    for (let i = nodes.length - 1; i >= 0; i--) {
      if (keep[i]) for (const x of nodes[i].ins) if (!isConst(x)) keep[x.id] = 1;
    }
    const slot = new Map();
    const steps = [];
    const columns = [];
    const uses = new Set();
    let slots = 0;
    for (const node of nodes) {
      if (!keep[node.id]) continue;
      slot.set(node, slots++);
      if (node.series) {
        uses.add(node.series);
        for (const r of SERIES_MAP.get(node.series).reads) uses.add(r);
      }
      if (node.op === 'col') {
        columns.push([slot.get(node), node.p]);
        continue;
      }
      const s = { op: node.op, o: slot.get(node), a: -1, b: -1, c: -1, ka: NaN, kb: NaN, kc: NaN, p: node.p, h: [] };
      node.ins.forEach((x, j) => {
        if (isConst(x)) s[['ka', 'kb', 'kc'][j]] = x.k;
        else s['abc'[j]] = slot.get(x);
      });
      steps.push(s);
    }
    for (const s of steps) for (let k = 0; k < (HIDDEN[s.op] ?? 0); k++) s.h.push(slots++);
    // What it will cost to run, known before it runs. Memory: every step (and hidden state) is an array as long
    // as the data. Time: a window of n bars can cost n operations on every bar (always for highest, lowest, wma
    // and stdev, and for the running sums wherever a value in the window is unknown).
    const arrays = slots - columns.length;
    if (arrays > limits.maxArrays) {
      throw new FormulaError('This formula is too complex: it needs {n} series in memory, and at most {max} are allowed', { n: arrays, max: limits.maxArrays }, 0, source.length);
    }
    let work = 0;
    for (const s of steps) if (WINDOW_WORK[s.op]) work += WINDOW_WORK[s.op] * s.p;
    if (work > limits.maxWork) {
      throw new FormulaError('This formula is too heavy: its windows add up to {n} bars, and at most {max} are allowed', { n: work, max: limits.maxWork }, 0, source.length);
    }

    this.outputs = Object.freeze(
      results.map(({ v, name }, k) => {
        const type = v.type === 'bool' ? 'bool' : 'number';
        const w = roots[k].w;
        const scale = type === 'number' && w !== null && Math.abs(w - 1) < 1e-9 ? 'price' : 'other';
        return Object.freeze({ key: `o${k}`, name, type, scale });
      }),
    );
    this.uses = uses;
    this.lookback = Math.max(0, ...roots.map((r) => (Number.isFinite(r.lb) ? r.lb : 0)));
    /** Non-constant nodes computed (the outputs' own copies and broadcasts included): equal subexpressions count once. */
    this.nodeCount = slot.size;
    this.#program = { steps, columns, slots, outputSlots: roots.map((r) => slot.get(r)) };
  }

  #program;

  /** An instance with its own buffers. One formula can be bound any number of times. */
  bind() {
    return new FormulaRun(this.#program, this.outputs);
  }
}

const EMPTY = new Float64Array(0);

/** A bound formula: its buffers, and `update` to fill them. */
class FormulaRun {
  constructor(program, outputs) {
    this.#program = program;
    this.#bufs = new Array(program.slots).fill(null);
    this.outputs = outputs;
    /** One array per output, by key; valid for the rows computed so far. Replaced by a larger one when the data grows. */
    this.out = {};
    for (const o of outputs) this.out[o.key] = EMPTY;
  }

  #program;
  #bufs;
  #cap = 0;
  #done = 0;

  /**
   * Compute rows [from, n). Rows before `from` are trusted as this instance's earlier results; when `from` is past
   * what was computed so far, the computation starts where it left off.
   * @param {import('../core/BarData.js').BarData} data
   * @param {number} [from]
   * @param {number} [n]
   * @param {{ zone?: number | object }} [env] zone: the chart's time zone (a fixed offset in ms or a TimeZone)
   */
  update(data, from = 0, n = data.length, env = {}) {
    n = Math.max(0, Math.min(n, data.length));
    from = Math.max(0, Math.min(from, this.#done, n));
    const program = this.#program;
    const bufs = this.#bufs;
    if (data.capacity > this.#cap) this.#grow(data.capacity);
    for (const [s, column] of program.columns) bufs[s] = data[column];
    const zone = env?.zone ?? 0;
    for (const step of program.steps) runStep(step, bufs, data, zone, from, n);
    this.#done = n;
    return this;
  }

  #grow(cap) {
    const bufs = this.#bufs;
    const columns = new Set(this.#program.columns.map(([s]) => s));
    for (let s = 0; s < bufs.length; s++) {
      if (columns.has(s)) continue;
      const next = new Float64Array(cap).fill(NaN);
      if (bufs[s]) next.set(bufs[s]);
      bufs[s] = next;
    }
    this.#cap = cap;
    this.outputs.forEach((o, k) => (this.out[o.key] = bufs[this.#program.outputSlots[k]]));
  }
}
