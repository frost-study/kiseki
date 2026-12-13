import { compileFormula } from '../formula/Formula.js';

/**
 * A strategy written as rules instead of code: each rule is a formula (src/formula/Formula.js) that is true
 * or false on every bar.
 *
 *   const strategy = ruleStrategy({
 *     long: 'crossover(ema(close, 20), ema(close, 50))',    // go long when this turns true
 *     exit: 'crossunder(ema(close, 20), ema(close, 50))',   // leave the long
 *     short: '', cover: '',                                 // the same for the short side (optional)
 *     stop: { atr: 2 },                                     // protective stop: { percent } of the entry price,
 *     target: { percent: 6 },                               //   { atr, length = 14 } multiples, or a formula for the distance
 *   });
 *   runBacktest({ sources, timeframe: '1h', strategy });
 *
 * Because the rules are formulas they cannot look ahead, and because they are text they can be saved, shared
 * in a link, typed by a person or written by an assistant, without any of it being run as code.
 *
 * How a bar is decided, once it has closed:
 *   - in a long:  `exit` or `short` being true leaves it (`short` reverses when shorts are allowed)
 *   - in a short: `cover` or `long` being true leaves it (`long` reverses)
 *   - flat:       `long` enters long, otherwise `short` enters short
 * A rule that is unknown (its averages are still warming up) counts as false. The order goes to the market,
 * so it fills on the first price after the bar.
 *
 * The stop and the target travel with the entry order: a distance worked out on the bar the entry was decided
 * on, measured from the price the entry really fills at, and standing from that fill on (so a stop can be hit
 * later in the very bar the entry filled in, when the data is fine enough to say so).
 */

export const RULE_SIDES = ['long', 'exit', 'short', 'cover'];

/** An error in one of the rules: `rule` says which ('long', 'stop', …); the rest is the FormulaError's. */
export class RuleError extends Error {
  constructor(rule, cause) {
    super(`${rule}: ${cause.message}`);
    this.name = 'RuleError';
    this.rule = rule;
    this.template = cause.template ?? cause.message;
    this.params = cause.params ?? {};
    this.pos = cause.pos;
    this.end = cause.end;
    this.line = cause.line;
    this.col = cause.col;
  }
}

function compile(rule, text, type) {
  let formula;
  try {
    formula = compileFormula(text);
  } catch (e) {
    throw new RuleError(rule, e);
  }
  if (formula.outputs[0].type !== type) {
    const template = type === 'bool' ? 'This needs a condition (true or false), such as close > sma(close, 20)' : 'This needs a number, such as 2 * atr(14)';
    throw new RuleError(rule, { message: template, template, params: {} });
  }
  return formula;
}

/**
 * A distance for a stop or a target, in one shape: `{ percent }` (of the entry price), or `{ formula }` (price
 * units). `{ atr, length }` and a bare string are other ways to write the second. Null when there is none.
 */
export function normalizeDistance(value) {
  if (value == null || value === '' || value === false) return null;
  if (typeof value === 'string') return value.trim() ? { formula: value } : null;
  if (typeof value === 'number') return value > 0 ? { percent: value } : null;
  if (Number(value.percent) > 0) return { percent: Number(value.percent) };
  if (Number(value.atr) > 0) return { formula: `${Number(value.atr)} * atr(${Math.max(1, Math.round(Number(value.length) || 14))})` };
  if (typeof value.formula === 'string' && value.formula.trim()) return { formula: value.formula };
  return null;
}

/**
 * @param {object} rules
 * @param {string} [rules.long]  condition to go long
 * @param {string} [rules.exit]  condition to leave a long
 * @param {string} [rules.short] condition to go short
 * @param {string} [rules.cover] condition to leave a short
 * @param {object|string|number} [rules.stop]   see normalizeDistance
 * @param {object|string|number} [rules.target]
 * @param {string} [rules.name]
 * @returns a strategy definition (it need not be registered: `runBacktest({ strategy })` takes it as it is)
 * @throws {RuleError} when a rule does not compile, is of the wrong type, or there is no entry rule at all
 */
export function ruleStrategy(rules = {}) {
  const formulas = {};
  for (const side of RULE_SIDES) {
    const text = String(rules[side] ?? '').trim();
    if (text) formulas[side] = compile(side, text, 'bool');
  }
  if (!formulas.long && !formulas.short) {
    const template = 'Give a rule to enter: when to go long, when to go short, or both';
    throw new RuleError('long', { message: template, template, params: {} });
  }
  const distances = { stop: normalizeDistance(rules.stop), target: normalizeDistance(rules.target) };
  for (const key of ['stop', 'target']) {
    if (distances[key]?.formula) formulas[key] = compile(key, distances[key].formula, 'number');
  }
  const text = Object.fromEntries(Object.entries(formulas).map(([key, f]) => [key, f.source]));

  return {
    id: 'rules',
    name: rules.name || 'Rules',
    title: rules.name || 'Rules',
    description: 'Entries and exits written as formulas',
    inputs: {},
    rules: { ...text, stop: distances.stop, target: distances.target },
    init(ctx) {
      const s = ctx.state;
      s.runs = Object.fromEntries(Object.entries(formulas).map(([key, f]) => [key, f.bind()]));
      s.env = { zone: ctx.zone };
      // The bars that only warm up are already there: work them out once, then one bar at a time.
      for (const run of Object.values(s.runs)) run.update(ctx.data, 0, ctx.data.length, s.env);
    },
    onBar(ctx) {
      const s = ctx.state;
      const { data, i } = ctx;
      const read = (key) => {
        const run = s.runs[key];
        if (!run) return NaN;
        run.update(data, i, i + 1, s.env);
        return run.out[run.outputs[0].key][i];
      };
      const long = read('long') === 1;
      const exit = read('exit') === 1;
      const short = read('short') === 1;
      const cover = read('cover') === 1;
      // The stop and the target travel with the entry order (Broker: `attach`), so they stand from the fill on.
      const level = (key) => {
        const d = distances[key];
        if (!d) return undefined;
        if (d.percent) return { percent: d.percent };
        const distance = read(key);
        return distance > 0 ? { distance } : undefined;
      };
      const entry = (tag) => ({ tag, attach: { stop: level('stop'), target: level('target') } });
      const shorts = ctx.broker.options.allowShort;
      const qty = ctx.position.qty;
      if (qty > 0) {
        if (short && shorts) ctx.sell(entry('Short rule'));
        else if (exit || short) ctx.exit({ tag: 'Exit rule' });
      } else if (qty < 0) {
        if (long) ctx.buy(entry('Long rule'));
        else if (cover) ctx.exit({ tag: 'Cover rule' });
      } else if (long) ctx.buy(entry('Long rule'));
      else if (short && shorts) ctx.sell(entry('Short rule'));
    },
  };
}
