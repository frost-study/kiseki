import { formatCompact } from '../core/format.js';
import { t } from '../core/i18n.js';
import { seriesTypes } from '../core/Registry.js';
import { strokeLine } from '../core/plots.js';
import { withAlpha } from '../core/theme.js';
import { BUY_IMBALANCE, SELL_IMBALANCE, findImbalances, niceTicks, rowSpan, stackedImbalances } from '../orderflow/footprint.js';
import { cellQuantile, computeDepthGrid, heatColors } from '../orderflow/heatmap.js';
import { CandlestickSeries } from './builtins.js';
import { Series } from './Series.js';

/**
 * Chart types drawn from the order flow (`chart.orderflow`): the trades with their aggressor side, and the book.
 * Without order flow for a bar they fall back to what the bars alone can show.
 */

/** Price per CSS pixel at the middle of the pane. */
function pricePerPx(v) {
  if (v.scale?.value) return Math.abs(v.scale.value(0) - v.scale.value(v.height)) / v.height;
  const d = Math.abs(v.y(1) - v.y(0));
  return d > 0 ? 1 / d : 1;
}

/** The price range on screen, low to high. */
function visiblePrices(v) {
  if (v.scale?.value) {
    const a = v.scale.value(v.height);
    const b = v.scale.value(0);
    return [Math.min(a, b), Math.max(a, b)];
  }
  return [NaN, NaN];
}

const signed = (x) => (x > 0 ? '+' : x < 0 ? '−' : '') + formatCompact(Math.abs(x));

/* ───────────── Footprint ───────────── */

const SHADES = 6;
/** Width a bar needs before its numbers are printed (two numbers for bid × ask, one otherwise). */
const TEXT_WIDTH = { bidask: 52, delta: 34, volume: 34 };

/**
 * Footprint (also called a cluster chart or numbers bars): each bar opened up into its prices, with the volume
 * that sold into the bid and bought from the ask at each one.
 *
 * Zoomed in, every row prints `bid × ask` (or the delta, or the volume); diagonal imbalances are printed in bold in
 * the color of the side that won, three or more in a row are marked at the bar's edge, the row with the most volume
 * (POC) is outlined, and the bar's delta and volume are written underneath. Zoomed out the rows become shaded cells,
 * and further out (or where there are no trades) the bars are candles.
 *
 * Options: `mode` 'bidask' | 'delta' | 'volume' · `cells` 'delta' (shaded by the side that traded more) | 'volume' | 'none'
 * · `ratio` diagonal imbalance ratio (3 = 300 %) · `minImbalance` least volume an imbalance needs · `stacked` rows in a
 * row that make a stack (3) · `rowTicks` ticks per row (0: chosen from the zoom) · `summary` delta and volume under bars
 * · `poc` outline the POC.
 */
export class FootprintSeries extends CandlestickSeries {
  static id = 'footprint';
  static label = 'Footprint';
  static icon = 'M6 3v18M4.5 7h3v9h-3zM10 5h10v14H10zM10 9.7h10M10 14.3h10M15 5v14';
  static orderflow = true;
  /** Bars may be up to 160 px wide, room for two numbers a row. */
  static maxSpacing = 160;
  static defaults = { hollow: false, mode: 'bidask', cells: 'delta', ratio: 3, minImbalance: 0, stacked: 3, rowTicks: 0, summary: true, poc: true };

  /** Ticks per row used in the last frame (0 when the bars were drawn as candles). */
  rowTicks = 0;

  draw(v) {
    this.rowTicks = 0;
    const flow = this.chart?.orderflow;
    const o = this.options;
    if (!flow?.hasTrades || v.b < v.a || v.bs < 5 || this.data.aliased) return super.draw(v);
    const textual = v.bs >= (TEXT_WIDTH[o.mode] ?? TEXT_WIDTH.bidask);
    const tick = flow.tickSize;
    const minRow = textual ? 15 : 3;
    const k = o.rowTicks > 0 ? Math.round(o.rowTicks) : niceTicks(Math.ceil((minRow * pricePerPx(v)) / tick - 1e-9));
    this.rowTicks = k;

    // Bars without trades are candles.
    const bars = [];
    let gap = -1;
    for (let i = v.a; i <= v.b; i++) {
      const fp = flow.footprint(i, k);
      if (fp) {
        if (gap >= 0) super.draw({ ...v, a: gap, b: i - 1 });
        gap = -1;
        bars.push([i, fp]);
      } else if (gap < 0) gap = i;
    }
    if (gap >= 0) super.draw({ ...v, a: gap, b: v.b });
    if (bars.length) this.#drawBars(v, bars, k, tick, textual);
  }

  #drawBars(v, bars, k, tick, textual) {
    const { ctx, theme, x0, bs, y } = v;
    const o = this.options;
    const W = Math.max(3, Math.floor(bs * (textual ? 0.94 : 0.86)));
    const strip = textual ? 5 : Math.max(1, Math.round(W * 0.16));
    const shade = o.cells === 'volume' ? [theme.heat] : [theme.up, theme.down];
    const fills = shade.map(() => Array.from({ length: SHADES }, () => new Path2D()));
    const candle = [new Path2D(), new Path2D()];
    const layout = [];

    for (const [i, fp] of bars) {
      const X = x0 + i * bs;
      const L = Math.round(X - W / 2);
      const cx = L + strip + 1;
      const cw = L + W - cx;
      // The candle, thin, along the left edge of the bar.
      const d = this.data;
      const up = d.close[i] >= d.open[i] ? 0 : 1;
      const sx = L + Math.floor(strip / 2);
      const yo = Math.round(y(d.open[i]));
      const yc = Math.round(y(d.close[i]));
      candle[up].rect(sx, Math.round(y(d.high[i])), 1, Math.max(1, Math.round(y(d.low[i])) - Math.round(y(d.high[i]))));
      candle[up].rect(L, Math.min(yo, yc), strip, Math.max(1, Math.abs(yc - yo)));

      let max = 0;
      for (let r = 0; r < fp.rows; r++) max = Math.max(max, fp.bid[r] + fp.ask[r]);
      const rows = [];
      for (let r = 0; r < fp.rows; r++) {
        const [plo, phi] = rowSpan(fp.row0 + r, k, tick);
        const top = Math.round(y(phi));
        const bottom = Math.round(y(plo));
        const h = Math.max(1, bottom - top - (textual && bottom - top > 4 ? 1 : 0));
        rows.push([top, h]);
        const vol = fp.bid[r] + fp.ask[r];
        if (o.cells === 'none' || !(vol > 0) || !(max > 0)) continue;
        const level = Math.min(SHADES - 1, Math.floor(Math.sqrt(vol / max) * SHADES));
        const side = shade.length > 1 && fp.bid[r] > fp.ask[r] ? 1 : 0;
        fills[side][level].rect(cx, top, cw, h);
      }
      layout.push({ i, fp, X, L, cx, cw, rows });
    }

    for (let s = 0; s < fills.length; s++) {
      for (let level = 0; level < SHADES; level++) {
        ctx.fillStyle = withAlpha(shade[s], 0.07 + (0.4 * (level + 1)) / SHADES);
        ctx.fill(fills[s][level]);
      }
    }
    ctx.fillStyle = theme.up;
    ctx.fill(candle[0]);
    ctx.fillStyle = theme.down;
    ctx.fill(candle[1]);

    for (const bar of layout) this.#marks(v, bar, textual);
    if (textual) for (const bar of layout) this.#numbers(v, bar);
  }

  /** POC outline, stacked imbalances along the right edge, unfinished auctions. */
  #marks(v, { fp, cx, cw, rows }, textual) {
    const { ctx, theme } = v;
    const o = this.options;
    if (o.poc && fp.rows > 1) {
      const [top, h] = rows[fp.poc];
      ctx.strokeStyle = withAlpha(theme.text, 0.85);
      ctx.lineWidth = 1;
      ctx.strokeRect(cx + 0.5, top + 0.5, cw - 1, Math.max(1, h - 1));
    }
    const flags = findImbalances(fp.bid, fp.ask, { ratio: o.ratio, min: o.minImbalance });
    for (const run of stackedImbalances(flags, Math.max(2, o.stacked))) {
      const top = rows[run.to][0];
      const bottom = rows[run.from][0] + rows[run.from][1];
      ctx.fillStyle = run.side === 'buy' ? theme.up : theme.down;
      ctx.fillRect(cx + cw + 1, top, 2, bottom - top);
    }
    if (!textual) return;
    ctx.strokeStyle = theme.textMuted;
    ctx.setLineDash([2, 2]);
    ctx.beginPath();
    if (fp.unfinishedHigh) {
      const Y = rows[fp.rows - 1][0] - 1.5;
      ctx.moveTo(cx, Y);
      ctx.lineTo(cx + cw, Y);
    }
    if (fp.unfinishedLow) {
      const Y = rows[0][0] + rows[0][1] + 1.5;
      ctx.moveTo(cx, Y);
      ctx.lineTo(cx + cw, Y);
    }
    ctx.stroke();
    ctx.setLineDash([]);
  }

  #numbers(v, { fp, X, cx, cw, rows }) {
    const { ctx, theme } = v;
    const o = this.options;
    const rowPx = rows.length ? Math.min(...rows.map((r) => r[1])) + 1 : 0;
    const flags = findImbalances(fp.bid, fp.ask, { ratio: o.ratio, min: o.minImbalance });
    const mid = cx + cw / 2;
    const texts = [];
    for (let r = 0; r < fp.rows; r++) {
      texts.push(o.mode === 'bidask' ? [formatCompact(fp.bid[r]), formatCompact(fp.ask[r])] : [o.mode === 'delta' ? signed(fp.ask[r] - fp.bid[r]) : formatCompact(fp.bid[r] + fp.ask[r])]);
    }
    // The largest size (11 px down to 8 px) at which every number fits; none fits: the bar stays as shaded cells.
    let fs = 0;
    for (let size = Math.min(11, rowPx - 4); size >= 8 && !fs; size--) {
      ctx.font = `600 ${size}px ${theme.mono}`;
      const room = o.mode === 'bidask' ? cw / 2 - 5 : cw - 6;
      if (texts.every((parts) => parts.every((s) => ctx.measureText(s).width <= room))) fs = size;
    }
    ctx.textBaseline = 'middle';
    const regular = `${fs}px ${theme.mono}`;
    const bold = `600 ${fs}px ${theme.mono}`;
    for (let r = 0; fs && r < fp.rows; r++) {
      const [top, h] = rows[r];
      const Y = top + h / 2 + 0.5;
      if (o.mode === 'bidask') {
        const sellWins = (flags[r] & SELL_IMBALANCE) !== 0;
        const buyWins = (flags[r] & BUY_IMBALANCE) !== 0;
        ctx.textAlign = 'right';
        ctx.font = sellWins ? bold : regular;
        ctx.fillStyle = sellWins ? theme.down : fp.bid[r] > 0 ? theme.text : theme.textFaint;
        ctx.fillText(texts[r][0], mid - 4, Y);
        ctx.textAlign = 'left';
        ctx.font = buyWins ? bold : regular;
        ctx.fillStyle = buyWins ? theme.up : fp.ask[r] > 0 ? theme.text : theme.textFaint;
        ctx.fillText(texts[r][1], mid + 4, Y);
        ctx.textAlign = 'center';
        ctx.font = regular;
        ctx.fillStyle = theme.textFaint;
        ctx.fillText('×', mid, Y);
      } else {
        const d = fp.ask[r] - fp.bid[r];
        ctx.textAlign = 'center';
        ctx.font = regular;
        ctx.fillStyle = o.mode === 'delta' ? (d > 0 ? theme.up : d < 0 ? theme.down : theme.textMuted) : theme.text;
        ctx.fillText(texts[r][0], mid, Y);
      }
    }
    if (!o.summary) return;
    const bottom = rows[0][0] + rows[0][1];
    if (bottom + 26 > v.height) return;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.font = `10px ${theme.mono}`;
    ctx.fillStyle = fp.delta > 0 ? theme.up : fp.delta < 0 ? theme.down : theme.textMuted;
    ctx.fillText(`Δ ${signed(fp.delta)}`, X, bottom + 5);
    ctx.fillStyle = theme.textMuted;
    ctx.fillText(formatCompact(fp.volume), X, bottom + 17);
  }

  legend(i, theme) {
    const out = super.legend(i, theme);
    const s = this.chart?.orderflow?.hasTrades && !this.data.aliased ? this.chart.orderflow.summary(i) : null;
    if (s) out.push({ k: 'Δ', v: signed(s.delta), color: s.delta >= 0 ? theme.up : theme.down }, { k: t('Vol'), v: formatCompact(s.volume), color: theme.textMuted });
    return out;
  }
}

/* ───────────── Liquidity heatmap ───────────── */

const HEAT_LEVELS = 32;

/**
 * Liquidity heatmap: the order book over time behind the price. Each cell is how much rested at that price then,
 * from faint (little) to bright (a lot); the best bid and ask run through it as steps, the trades sit on top as
 * bubbles (area by volume, the buying share in the up color and the selling share in the down color), and the book
 * as it stands at the right edge of the view is drawn as a profile against the right edge.
 * Where there is no book, the price is a line of the trades.
 *
 * Options: `palette` 'thermal' | 'ink' · `ceiling` the percentile of the visible cells that gets the brightest color (98;
 * larger orders saturate) · `curve` 'linear' (walls stand out) | 'sqrt' (thin liquidity shows too) · `cell` least row height in px (3) · `column` least column width
 * in px (3) · `price` 'bbo' (best bid and ask; the trades where there is no book) | 'trades' | 'both' · `bubbles` ·
 * `bubbleSize` largest radius in px · `bubbleMin` smallest bubble shown, in % of the largest · `profile` ·
 * `profileWidth` its widest bar in % of the pane.
 */
export class LiquiditySeries extends Series {
  static id = 'liquidity';
  static label = 'Liquidity heatmap';
  static icon = 'M3 5h7M14 5h7M3 9h4M11 9h10M3 13h10M17 13h4M3 17h5M12 17h9M4 15l5-5 4 3 7-7';
  static orderflow = true;
  static defaults = {
    palette: 'thermal',
    ceiling: 98,
    curve: 'linear',
    cell: 3,
    column: 3,
    price: 'bbo',
    bubbles: true,
    bubbleSize: 18,
    bubbleMin: 12,
    profile: true,
    profileWidth: 14,
    width: 1.5,
  };

  /** The grid drawn in the last frame (see computeDepthGrid), or null. */
  grid = null;
  #colors = null;
  #colorsFor = '';

  drawBack(v) {
    this.grid = null;
    const flow = this.chart?.orderflow;
    const book = flow?.book;
    if (!book?.length || v.b < v.a) return;
    const o = this.options;
    const group = Math.max(1, Math.ceil(o.column / v.bs));
    const unit = book.levelStep || flow.tickSize;
    const step = unit * niceTicks(Math.ceil((o.cell * pricePerPx(v)) / unit - 1e-9));
    const [lo, hi] = visiblePrices(v);
    const grid = computeDepthGrid(book, this.data, v.a, v.b, group, step, { lo, hi, until: flow.until });
    if (!grid || !(grid.max > 0)) return;
    this.grid = grid;

    const key = `${v.theme.name}|${v.theme.bg}|${v.theme.heat}|${o.palette}`;
    if (key !== this.#colorsFor) {
      this.#colors = heatColors(v.theme, o.palette, HEAT_LEVELS);
      this.#colorsFor = key;
    }
    const cap = cellQuantile(grid.cells, Math.min(1, Math.max(0.5, o.ceiling / 100))) || grid.max;
    const linear = o.curve === 'linear';
    const { ctx, dpr, x0, bs, y } = v;
    const paths = Array.from({ length: HEAT_LEVELS }, () => new Path2D());
    v.bitmap();
    const ys = new Int32Array(grid.rows + 1);
    for (let r = 0; r <= grid.rows; r++) ys[r] = Math.round(y((grid.row0 + r - 0.5) * grid.step) * dpr);
    for (let c = 0; c < grid.cols; c++) {
      const X0 = Math.round((x0 + ((grid.col0 + c) * group - 0.5) * bs) * dpr);
      const X1 = Math.round((x0 + ((grid.col0 + c + 1) * group - 0.5) * bs) * dpr);
      const base = c * grid.rows;
      for (let r = 0; r < grid.rows; r++) {
        const val = grid.cells[base + r];
        if (!(val > 0)) continue;
        const u = Math.min(1, val / cap);
        const level = Math.min(HEAT_LEVELS - 1, Math.floor((linear ? u : Math.sqrt(u)) * HEAT_LEVELS));
        paths[level].rect(X0, ys[r + 1], X1 - X0, ys[r] - ys[r + 1]);
      }
    }
    for (let level = 0; level < HEAT_LEVELS; level++) {
      ctx.fillStyle = this.#colors[level];
      ctx.fill(paths[level]);
    }
    ctx.restore();
  }

  draw(v) {
    if (v.b < v.a) return;
    const o = this.options;
    const grid = this.grid;
    const { theme } = v;
    const d = this.data;
    const lineColor = theme.series;
    if (o.price === 'trades' || o.price === 'both' || !grid) {
      strokeLine(v, d.close, d.length, { color: lineColor, width: o.width, index: this.closeIndex });
    } else {
      // The trades' line only where the book is missing.
      let start = -1;
      for (let c = 0; c <= grid.cols; c++) {
        const missing = c < grid.cols && !(grid.bid[c] === grid.bid[c] || grid.ask[c] === grid.ask[c]);
        if (missing && start < 0) start = c;
        if (!missing && start >= 0) {
          const ra = Math.max(v.a, (grid.col0 + start) * grid.group);
          const rb = Math.min(v.b, (grid.col0 + c) * grid.group - 1);
          strokeLine({ ...v, ra, rb }, d.close, d.length, { color: lineColor, width: o.width, index: this.closeIndex });
          start = -1;
        }
      }
    }
    if (grid && o.price !== 'trades') this.#bbo(v, grid);
    if (o.bubbles) this.#bubbles(v);
    if (o.profile && grid) this.#profile(v, grid);
  }

  /** Best bid and ask as steps, column by column. */
  #bbo(v, grid) {
    const { ctx, theme, x0, bs, y } = v;
    for (const [values, color] of [[grid.bid, theme.up], [grid.ask, theme.down]]) {
      ctx.beginPath();
      let pen = false;
      for (let c = 0; c < grid.cols; c++) {
        const p = values[c];
        if (p !== p) {
          pen = false;
          continue;
        }
        const xl = x0 + ((grid.col0 + c) * grid.group - 0.5) * bs;
        const xr = x0 + ((grid.col0 + c + 1) * grid.group - 0.5) * bs;
        const Y = Math.round(y(p)) + 0.5;
        if (pen) ctx.lineTo(xl, Y);
        else ctx.moveTo(xl, Y);
        ctx.lineTo(xr, Y);
        pen = true;
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.lineJoin = 'miter';
      ctx.stroke();
    }
  }

  /** Trades as bubbles: one per few pixels of time, at the volume-weighted price, split by side. */
  #bubbles(v) {
    const { ctx, theme, x0, bs, y } = v;
    const o = this.options;
    const flow = this.chart?.orderflow;
    const d = this.data;
    const tape = flow?.hasTrades && !d.aliased;
    const group = Math.max(1, Math.ceil(5 / bs));
    const picks = [];
    let max = 0;
    for (let g = Math.floor(v.a / group); g <= Math.floor(v.b / group); g++) {
      const i0 = Math.max(v.a, g * group);
      const i1 = Math.min(v.b, (g + 1) * group - 1);
      let buy = 0;
      let sell = 0;
      let notional = 0;
      const s = tape ? flow.summaryOf(i0, i1) : null;
      if (s) {
        buy = s.buy;
        sell = s.sell;
        notional = s.vwap * s.volume;
      } else {
        // No trades with a side: the bars' own volume, on the side the price moved.
        for (let i = i0; i <= i1; i++) {
          const q = d.volume[i];
          if (!(q > 0)) continue;
          if (d.isUp(i)) buy += q;
          else sell += q;
          notional += d.close[i] * q;
        }
      }
      const vol = buy + sell;
      if (!(vol > 0)) continue;
      picks.push({ x: x0 + (g * group + (group - 1) / 2) * bs, p: notional / vol, vol, buy });
      if (vol > max) max = vol;
    }
    if (!(max > 0)) return;
    const limit = Math.max(40, Math.round(v.width / 4));
    let shown = picks.filter((b) => b.vol >= (max * o.bubbleMin) / 100);
    if (shown.length > limit) shown = shown.sort((p, q) => q.vol - p.vol).slice(0, limit);
    shown.sort((p, q) => q.vol - p.vol); // the largest first, so smaller ones stay visible on top
    const scale = o.bubbleSize / Math.sqrt(max);
    ctx.lineWidth = 1;
    for (const b of shown) {
      const r = Math.max(2, Math.sqrt(b.vol) * scale);
      const Y = y(b.p);
      const share = b.buy / b.vol;
      ctx.beginPath();
      ctx.arc(b.x, Y, r, 0, 6.2832);
      ctx.fillStyle = withAlpha(theme.down, 0.82);
      ctx.fill();
      if (share > 0) {
        ctx.beginPath();
        ctx.moveTo(b.x, Y);
        ctx.arc(b.x, Y, r, -Math.PI / 2, -Math.PI / 2 + share * 6.2832);
        ctx.closePath();
        ctx.fillStyle = withAlpha(theme.up, 0.88);
        ctx.fill();
      }
      ctx.beginPath();
      ctx.arc(b.x, Y, r, 0, 6.2832);
      ctx.strokeStyle = withAlpha(theme.bg, 0.7);
      ctx.stroke();
    }
  }

  /** The book in effect at the right edge of the view, as bars against the right edge. */
  #profile(v, grid) {
    let k = -1;
    for (let c = grid.cols - 1; c >= 0 && k < 0; c--) k = grid.last[c];
    const book = this.chart.orderflow.book;
    if (k < 0) return;
    const { ctx, theme, y } = v;
    const rows = grid.rows;
    const bids = new Float64Array(rows);
    const asks = new Float64Array(rows);
    const from = book.start[k];
    const nb = book.bidCount[k];
    const to = from + nb + book.askCount[k];
    let max = 0;
    for (let j = from; j < to; j++) {
      const r = Math.floor(book.price[j] / grid.step + 0.5) - grid.row0;
      if (r < 0 || r >= rows) continue;
      const side = j < from + nb ? bids : asks;
      side[r] += book.size[j];
      max = Math.max(max, bids[r] + asks[r]);
    }
    if (!(max > 0)) return;
    const full = (v.width * this.options.profileWidth) / 100;
    for (const [side, color] of [[bids, theme.up], [asks, theme.down]]) {
      ctx.beginPath();
      for (let r = 0; r < rows; r++) {
        if (!(side[r] > 0)) continue;
        const top = Math.round(y((grid.row0 + r + 0.5) * grid.step));
        const bottom = Math.round(y((grid.row0 + r - 0.5) * grid.step));
        const w = (side[r] / max) * full;
        ctx.rect(v.width - w, top, w, Math.max(1, bottom - top - (bottom - top > 3 ? 1 : 0)));
      }
      ctx.fillStyle = withAlpha(color, 0.55);
      ctx.fill();
    }
  }

  legend(i, theme) {
    const d = this.data;
    if (!d || i < 0 || i >= d.length) return [];
    const flow = this.chart?.orderflow;
    const c = d.close[i];
    const prev = i > 0 ? d.close[i - 1] : c;
    const out = [{ k: d.aliased ? t('Price') : t('C'), v: this.format(c), color: c >= prev ? theme.up : theme.down }];
    const snap = flow?.hasBook ? flow.bookOf(i) : null;
    if (snap?.bids.length) out.push({ k: t('Bid'), v: this.format(snap.bids[0][0]), color: theme.up });
    if (snap?.asks.length) out.push({ k: t('Ask'), v: this.format(snap.asks[0][0]), color: theme.down });
    const s = flow?.hasTrades && !d.aliased ? flow.summary(i) : null;
    if (s) out.push({ k: t('Buy'), v: formatCompact(s.buy), color: theme.up }, { k: t('Sell'), v: formatCompact(s.sell), color: theme.down });
    return out;
  }

  lastValues(theme) {
    const d = this.data;
    const n = d ? d.length : 0;
    return n ? [{ value: d.close[n - 1], color: theme.series, line: true }] : [];
  }
}

seriesTypes.register(FootprintSeries);
seriesTypes.register(LiquiditySeries);
