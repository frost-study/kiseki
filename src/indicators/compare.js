import { formatPercent, formatPrice } from '../core/format.js';
import { strokeLine } from '../core/plots.js';
import { indicators } from '../core/Registry.js';

/**
 * Line up another series with the chart's bars: for each bar, the other series' close at or before the
 * bar's time (carried forward while the other market is closed; NaN before the other series begins).
 * Fills out[from..n-1].
 * @param {import('../core/BarData.js').BarData} data the chart's bars
 * @param {import('../core/BarData.js').BarData | null} other
 * @param {Float64Array} out
 */
export function alignCloses(data, other, out, from = 0, n = data.length) {
  const m = other ? other.length : 0;
  if (!m) {
    out.fill(NaN, from, n);
    return out;
  }
  const time = data.time;
  const otime = other.time;
  const close = other.close;
  // First bar of `other` after the one in front of `from`, then walk both forward together.
  let j = from < n ? other.lowerBound(time[from]) : m;
  for (let i = from; i < n; i++) {
    const t = time[i];
    while (j < m && otime[j] <= t) j++;
    out[i] = j > 0 ? close[j - 1] : NaN;
  }
  return out;
}

/**
 * Where a comparison is measured from: the first visible bar at which both series have a value. The other
 * series is scaled so that it meets the main one there, which makes the two lines read as relative
 * performance on any scale (and as plain percentages on the percent scale).
 * @returns {{k:number, f:number}} k: that bar (-1 if none); f: the factor the other series is drawn with
 */
export function rebase(close, values, a, b) {
  for (let k = Math.max(0, a); k <= b; k++) {
    const v = values[k];
    if (v === v && v !== 0 && close[k] === close[k]) return { k, f: close[k] / v };
  }
  return { k: -1, f: NaN };
}

const base = (ctx, self, a, b) => (self.state.base = rebase(ctx.data.close, self.array, a, Math.min(b, ctx.n - 1)));

/**
 * Comparison with another series (another symbol, a benchmark): its closes as a line that starts where the
 * main series stands at the left edge of the view. Added with `chart.addComparison(data, { name })` rather
 * than from the indicator list; it is not saved with the layout, because its data belongs to the host.
 */
indicators.register({
  id: 'compare',
  name: 'Compare',
  title: 'Comparison',
  category: 'Compare',
  hidden: true,
  transient: true,
  overlay: true,
  precision: 'inherit',
  inputs: {
    source: { type: 'data', default: null, inTitle: false },
    label: { type: 'data', default: '', inTitle: false },
    precision: { type: 'data', default: 2, inTitle: false },
  },
  caption: (inputs) => String(inputs.label || 'Compare'),
  plots: [
    {
      key: 'value',
      type: 'custom',
      color: 3,
      colorable: true,
      label: 'Line',
      // The values are another instrument's prices: what takes part in the price range is the rebased line.
      range(ctx, self, r, a, b) {
        const { f } = base(ctx, self, a, b);
        return f === f ? { min: r.min * f, max: r.max * f } : null;
      },
      draw(v, ctx, self) {
        const { f } = base(ctx, self, v.a, v.b);
        if (f !== f) return;
        strokeLine({ ...v, y: (val) => v.y(val * f) }, self.array, ctx.n, { color: self.color(self.style.color ?? 3), width: self.style.width ?? 1.5, dash: self.style.dash ?? null, index: self.index });
      },
      last(ctx, self) {
        const f = self.state.base?.f;
        const val = ctx.n ? self.array[ctx.n - 1] : NaN;
        return f === f && val === val && self.style.axisLabel !== false ? { value: val * f, color: self.color(self.style.color ?? 3), line: false } : null;
      },
    },
  ],
  legend(ctx, i, _theme, self) {
    const arr = ctx.out.value;
    const val = i >= 0 && i < ctx.n ? arr[i] : NaN;
    if (val !== val) return [{ v: '—' }];
    const k = self.state.base?.k ?? -1;
    const from = k >= 0 ? arr[k] : NaN;
    const color = self.color(self.style.color ?? 3);
    const items = [{ v: formatPrice(val, Number(ctx.inputs.precision) || 0), color }];
    if (from === from && from !== 0) items.push({ v: formatPercent((val / from - 1) * 100), color });
    return items;
  },
  calc({ data, inputs, out, from, n }) {
    alignCloses(data, inputs.source, out.value, from, n);
  },
});
