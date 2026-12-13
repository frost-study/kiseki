import { t } from '../core/i18n.js';
import { indicators } from '../core/Registry.js';
import { withAlpha } from '../core/theme.js';
import { compileFormula } from '../formula/Formula.js';

/**
 * An indicator written as a formula: `ema(close, 20) - ema(close, 50)`, typed into the chart instead of
 * registered as a plugin (the language is described in src/formula/Formula.js).
 *
 *   chart.addIndicator('formula', { expr: 'sma(close, 20) + 2 * stdev(close, 20)' });
 *   chart.updateIndicator(ind, { expr: 'rsi(close, 14) < 30' });   // throws a FormulaError when it does not compile
 *
 * What it draws follows from the formula, so the registered definition is only a factory (`specialize`): every
 * instance runs on a definition of its own, made from its text.
 *   - a number is a line; a condition (true / false) tints the background of the bars where it holds
 *   - `pane: 'auto'` puts it on the price when every number in it is a price (a moving average, a band) and
 *     in a pane of its own otherwise; `'price'` and `'own'` decide by hand
 *   - several statements give several outputs, each with its own color
 *
 * The arrays belong to the formula's own buffers (`external` plots), so a result is held once, not copied.
 */

const MAX_TITLE = 40;

/** Legend text of a condition: unknown while its inputs are still warming up. */
const mark = (value) => (value === 1 ? '●' : value === 0 ? '○' : '—');

/**
 * Tint the bars where a condition holds. Runs of bars are merged into one rectangle; when several bars share a
 * pixel the LOD index answers "was it true anywhere in this column", so a frame costs the width of the screen.
 */
function drawCondition(v, ctx, self, color) {
  const arr = self.array;
  const n = ctx.n;
  const a = Math.max(0, v.a);
  const b = Math.min(n - 1, v.b);
  if (!arr || b < a) return;
  const { bs, x0, height } = v;
  const c = v.ctx;
  c.fillStyle = withAlpha(self.color(self.style.color ?? color), 0.14);
  const left = (i) => x0 + (i - 0.5) * bs;
  if (bs >= 0.75) {
    let start = -1;
    for (let i = a; i <= b + 1; i++) {
      const on = i <= b && arr[i] === 1;
      if (on && start < 0) start = i;
      else if (!on && start >= 0) {
        c.fillRect(left(start), 0, (i - start) * bs, height);
        start = -1;
      }
    }
    return;
  }
  // Several bars to a pixel: a column holds the bars whose centre falls in it.
  const x1 = Math.max(0, Math.floor(x0 + a * bs));
  const x2 = Math.min(Math.ceil(v.width), Math.floor(x0 + b * bs) + 1);
  let start = -1;
  for (let x = x1; x <= x2; x++) {
    let on = false;
    if (x < x2) {
      const i0 = Math.max(a, Math.ceil((x - x0) / bs));
      const i1 = Math.min(b, Math.ceil((x + 1 - x0) / bs) - 1);
      on = i1 >= i0 && (self.index.query(arr, arr, i0, i1)?.max ?? 0) >= 1;
    }
    if (on && start < 0) start = x;
    else if (!on && start >= 0) {
      c.fillRect(start, 0, x - start, height);
      start = -1;
    }
  }
}

/**
 * The definition a formula's text makes. Throws the compiler's FormulaError when the text is not a formula.
 * @param {{ expr: string, pane?: 'auto' | 'price' | 'own' }} inputs
 */
export function formulaDefinition(inputs) {
  const formula = compileFormula(String(inputs.expr ?? ''));
  const run = formula.bind();
  const outputs = formula.outputs;
  const numbers = outputs.filter((o) => o.type === 'number');
  const priced = numbers.every((o) => o.scale === 'price');
  const overlay = inputs.pane === 'price' || (inputs.pane !== 'own' && priced);
  const single = outputs.length === 1;
  const plots = outputs.map((o, k) => {
    const label = single ? undefined : o.name;
    if (o.type === 'bool') {
      const color = (k + 2) % 8;
      return { key: o.key, type: 'custom', external: true, back: true, legend: true, colorable: true, color, label, format: mark, draw: (v, ctx, self) => drawCondition(v, ctx, self, color) };
    }
    return { key: o.key, type: 'line', external: true, color: k % 8, label };
  });
  // One output is named by its own text; several are named one by one in the legend, under a plain heading.
  const name = single ? outputs[0].name : '';
  const title = name.length > MAX_TITLE ? `${name.slice(0, MAX_TITLE - 1)}…` : name;
  return {
    ...BASE,
    overlay,
    // On the price pane the numbers are prices; elsewhere their size is anyone's guess.
    precision: overlay && priced && numbers.length ? 'inherit' : 'auto',
    plots,
    formula,
    caption: () => title || t('Formula'),
    calc({ data, from, n, out, zone }) {
      run.update(data, from, n, { zone });
      for (const o of outputs) out[o.key] = run.out[o.key];
    },
  };
}

const BASE = {
  id: 'formula',
  name: 'Formula',
  title: 'Formula',
  description: 'Write your own: ema(close, 20) - ema(close, 50)',
  category: 'Custom',
  overlay: true,
  editOnAdd: true,
  inputs: {
    expr: { type: 'formula', label: 'Formula', default: 'ema(close, 20)', inTitle: false },
    pane: { type: 'select', label: 'Shown', default: 'auto', options: [['auto', 'Where it fits'], ['price', 'On the price'], ['own', 'In a pane of its own']], inTitle: false },
  },
  plots: [],
  calc() {},
  specialize: (inputs) => formulaDefinition(inputs),
};

indicators.register(BASE);
