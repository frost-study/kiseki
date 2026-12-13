import { indicators } from '../core/Registry.js';

/**
 * The equity of an account over time, in a pane of its own: the curve a backtest (or a session of trading
 * practice) leaves behind, lined up with the chart's bars by time. The gap between the curve and its running
 * peak is shaded, so every drawdown shows as the stretch it took to recover from it.
 *
 *   const pane = chart.addIndicator('equity', { points: result.equity });   // { time, value, length }, oldest first
 *   chart.updateIndicator(pane, { points: next.equity });
 *
 * A bar takes the latest point taken before the next bar began. Bars before the first point and after the last
 * one have no value: the curve covers what was tested and nothing else. It is not saved with the layout, because
 * the points belong to the host.
 */
indicators.register({
  id: 'equity',
  name: 'Equity',
  title: 'Equity',
  category: 'Strategy',
  hidden: true,
  transient: true,
  overlay: false,
  precision: 'auto',
  inputs: { points: { type: 'data', default: null, inTitle: false } },
  buffers: ['peak'],
  plots: [
    { type: 'band', a: 'peak', b: 'value', color: 'down', opacity: 0.16 },
    { key: 'value', type: 'line', color: 2 },
  ],
  calc({ data, inputs, out, from, n }) {
    const points = inputs.points;
    const m = points?.length ?? 0;
    const { value, peak } = out;
    if (!m) {
      value.fill(NaN, from, n);
      peak.fill(NaN, from, n);
      return;
    }
    const time = data.time;
    const pt = points.time;
    const pv = points.value;
    const last = pt[m - 1];
    const step = data.interval;
    // A point is stamped with the moment it was taken, inside its bar: a bar owns the points before the next bar begins.
    const end = (i) => (i + 1 < n ? time[i + 1] : time[i] + step);
    let j = 0;
    if (from > 0) {
      const before = end(from - 1);
      let hi = m;
      while (j < hi) {
        const mid = (j + hi) >>> 1;
        if (pt[mid] < before) j = mid + 1;
        else hi = mid;
      }
    }
    let top = from > 0 ? peak[from - 1] : NaN;
    for (let i = from; i < n; i++) {
      const stop = end(i);
      while (j < m && pt[j] < stop) j++;
      const v = j > 0 && time[i] <= last ? pv[j - 1] : NaN;
      value[i] = v;
      if (v === v && !(top >= v)) top = v;
      peak[i] = v === v ? top : NaN;
    }
  },
});
