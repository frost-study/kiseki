/**
 * Liquidity heatmap: how much was resting in the order book at each price, over time.
 *
 * Columns follow the chart's bars (`group` bars per column, pinned to the bar index grid so the picture does not
 * shimmer while scrolling); rows are `step` in price, centred on multiples of `step`. A column shows the book as it
 * stood across its bars: the average of a few evenly spaced moments, each the snapshot in effect then.
 */

/**
 * @param {import('./OrderBook.js').OrderBook} book
 * @param {{ time: Float64Array, length: number }} data the chart's bars (only their times are read)
 * @param {number} a first visible bar
 * @param {number} b last visible bar
 * @param {number} group bars per column
 * @param {number} step price per row
 * @param {object} [opts]
 * @param {number} [opts.lo] lowest price to cover (the rows are cut to [lo, hi] when both are given)
 * @param {number} [opts.hi] highest price to cover
 * @param {number} [opts.until] snapshots at or after this time do not exist yet (a replay's horizon)
 * @param {number} [opts.stale] a snapshot older than this (ms) no longer counts as the book (default: the book stands until the next one)
 * @param {number} [opts.samples] moments sampled per column at most (default 6; fewer when there are many columns)
 * @param {number} [opts.maxRows] at most this many rows: the step is doubled until they fit (default 600)
 * @returns {DepthGrid | null}
 *
 * @typedef {object} DepthGrid
 * @property {Float32Array} cells  resting size per cell, column after column (`cols × rows`)
 * @property {number} cols
 * @property {number} rows
 * @property {number} col0   index of the first column (column c holds bars (col0 + c)·group … + group − 1)
 * @property {number} row0   index of the lowest row (row r is centred on r·step)
 * @property {number} group
 * @property {number} step
 * @property {Float64Array} bid  best bid at the end of each column (NaN where there is no book)
 * @property {Float64Array} ask  best ask at the end of each column
 * @property {Int32Array} last   the snapshot in effect at the end of each column (−1 where there is none)
 * @property {number} max
 */
export function computeDepthGrid(book, data, a, b, group, step, { lo = NaN, hi = NaN, until = Infinity, stale = Infinity, samples = 6, maxRows = 600 } = {}) {
  const n = data.length;
  a = Math.max(0, a);
  b = Math.min(n - 1, b);
  if (!book || !book.length || b < a || !(step > 0) || group < 1) return null;
  const col0 = Math.floor(a / group);
  const cols = Math.floor(b / group) - col0 + 1;
  const time = data.time;
  const S = Math.max(1, Math.min(samples, Math.floor(3000 / cols)));

  // The moments each column samples, and the price range they cover (when not given).
  const picks = new Int32Array(cols * S).fill(-1);
  const last = new Int32Array(cols).fill(-1);
  let pmin = Infinity;
  let pmax = -Infinity;
  for (let c = 0; c < cols; c++) {
    const i0 = Math.max(0, (col0 + c) * group);
    const i1 = Math.min(n - 1, (col0 + c + 1) * group - 1);
    const t0 = time[i0];
    // A column runs until the next bar begins; the forming one, until the latest snapshot (or the horizon).
    let t1 = Math.min(i1 + 1 < n ? time[i1 + 1] : Infinity, until);
    if (t1 === Infinity) t1 = Math.max(t0, book.lastTime + 1);
    const span = t1 > t0 ? t1 - t0 : 0;
    for (let s = 0; s < S; s++) {
      const t = span ? t0 + ((s + 0.5) / S) * span : t0;
      const k = book.at(t);
      if (k < 0 || book.time[k] >= until || t - book.time[k] > stale) continue;
      picks[c * S + s] = k;
      last[c] = k;
      if (Number.isNaN(lo) || Number.isNaN(hi)) {
        const from = book.start[k];
        const to = from + book.bidCount[k] + book.askCount[k];
        for (let j = from; j < to; j++) {
          const p = book.price[j];
          if (p < pmin) pmin = p;
          if (p > pmax) pmax = p;
        }
      }
    }
  }
  if (!Number.isNaN(lo) && !Number.isNaN(hi)) {
    pmin = Math.min(lo, hi);
    pmax = Math.max(lo, hi);
  }
  if (!(pmax >= pmin)) return null;
  while ((pmax - pmin) / step > maxRows) step *= 2;
  const row0 = Math.floor(pmin / step + 0.5);
  const rows = Math.floor(pmax / step + 0.5) - row0 + 1;
  const cells = new Float32Array(cols * rows);
  const bid = new Float64Array(cols).fill(NaN);
  const ask = new Float64Array(cols).fill(NaN);
  let max = 0;
  for (let c = 0; c < cols; c++) {
    let used = 0;
    for (let s = 0; s < S; s++) if (picks[c * S + s] >= 0) used++;
    if (!used) continue;
    const w = 1 / used;
    const base = c * rows;
    for (let s = 0; s < S; s++) {
      const k = picks[c * S + s];
      if (k < 0) continue;
      const from = book.start[k];
      const to = from + book.bidCount[k] + book.askCount[k];
      for (let j = from; j < to; j++) {
        const r = Math.floor(book.price[j] / step + 0.5) - row0;
        if (r >= 0 && r < rows) cells[base + r] += book.size[j] * w;
      }
    }
    for (let r = 0; r < rows; r++) if (cells[base + r] > max) max = cells[base + r];
    const k = last[c];
    bid[c] = book.bestBid[k];
    ask[c] = book.bestAsk[k];
  }
  return { cells, cols, rows, col0, row0, group, step, bid, ask, last, max };
}

/**
 * The value at the `q` quantile (0 to 1) of the cells that are not empty, from a sample of at most `limit` of them.
 * Shading against a high quantile instead of the maximum keeps one huge order from washing out everything else.
 */
export function cellQuantile(cells, q = 0.98, limit = 8192) {
  let count = 0;
  for (let j = 0; j < cells.length; j++) if (cells[j] > 0) count++;
  if (!count) return 0;
  const stride = Math.max(1, Math.floor(count / limit));
  const sample = [];
  let seen = 0;
  for (let j = 0; j < cells.length; j++) {
    if (!(cells[j] > 0)) continue;
    if (seen++ % stride === 0) sample.push(cells[j]);
  }
  sample.sort((p, q2) => p - q2);
  const at = Math.min(sample.length - 1, Math.max(0, Math.round(q * (sample.length - 1))));
  return sample[at];
}

/*
 * Shading. The design keeps one hue for heatmaps because a rainbow hides which end is more. A book has far more
 * range than a volume heatmap, so 'thermal' spreads it over several hues, but every step is brighter than the one
 * before on Ink (and darker on Paper): the order still reads from lightness alone. 'ink' is the single-hue scale.
 */
const THERMAL = {
  dark: ['#22272b', '#1d3550', '#245e86', '#2f8f9a', '#c9a24a', '#f2e6c4'],
  light: ['#e9e5da', '#c6d6e3', '#8db0cf', '#5b86b3', '#9c6420', '#5a2418'],
};

const hex = (c) => {
  const n = parseInt(c.slice(1), 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
};
const toHex = (rgb) => '#' + rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');

/** Colors at `count` even steps along a list of stops (in sRGB). */
function ramp(stops, count) {
  const rgb = stops.map(hex);
  return Array.from({ length: count }, (_, i) => {
    const u = count > 1 ? (i / (count - 1)) * (rgb.length - 1) : 0;
    const j = Math.min(rgb.length - 2, Math.floor(u));
    const f = u - j;
    return toHex(rgb[j].map((v, ch) => v + (rgb[j + 1][ch] - v) * f));
  });
}

/**
 * The colors of a heatmap, from the least to the most, all opaque.
 * @param {{ name: string, bg: string, heat: string }} theme
 * @param {'thermal' | 'ink'} [palette]
 * @param {number} [count]
 */
export function heatColors(theme, palette = 'thermal', count = 32) {
  if (palette === 'ink') {
    const bg = /^#[0-9a-f]{6}$/i.test(theme.bg) ? theme.bg : '#ffffff';
    const heat = /^#[0-9a-f]{6}$/i.test(theme.heat) ? theme.heat : '#a57f2a';
    // From a faint tint of the background up to the full heat color.
    const faint = toHex(hex(bg).map((v, ch) => v + (hex(heat)[ch] - v) * 0.12));
    return ramp([faint, heat], count);
  }
  return ramp(THERMAL[theme.name === 'dark' ? 'dark' : 'light'], count);
}

/** Relative luminance of #rrggbb (WCAG). */
export function luminance(color) {
  const [r, g, b] = hex(color).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
