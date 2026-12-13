import { OrderBook } from './OrderBook.js';
import { TradeTape } from './TradeTape.js';
import { computeFootprint } from './footprint.js';

const CACHE_ROWS = 1_500_000;

/**
 * What the chart knows about the order flow behind its bars: the trades with their aggressor side (a TradeTape)
 * and the order book over time (an OrderBook). Available as `chart.orderflow`; the footprint and liquidity heatmap
 * chart types draw from it. Both are independent of the timeframe: a trade belongs to the bar whose time span holds it.
 *
 *   chart.orderflow.set({ trades, book, tickSize });   // a TradeTape / OrderBook, or arrays of objects
 *   chart.orderflow.addTrade({ time, price, size, side: 'buy' });
 *   chart.orderflow.addSnapshot({ time, bids, asks });
 *
 * A host may also keep appending to the tape and book it passed in; the chart reads them on every frame.
 * `until` hides what had not happened yet (a replay sets it to its horizon).
 */
export class OrderFlow {
  /** @param {{ data: object, main?: { precision: number }, invalidate?: () => void, emit?: Function } | null} chart */
  constructor(chart = null) {
    this.chart = chart;
    /** @type {TradeTape | null} */
    this.trades = null;
    /** @type {OrderBook | null} */
    this.book = null;
  }

  #tickSize = null;
  #until = Infinity;
  #cache = new Map();
  #cachedRows = 0;

  /** Price increment the footprint counts in. Defaults to one unit of the symbol's last decimal. */
  get tickSize() {
    return this.#tickSize ?? 10 ** -(this.chart?.main?.precision ?? 2);
  }

  set tickSize(v) {
    this.#tickSize = v > 0 ? v : null;
    this.#changed();
  }

  /** Trades and snapshots at or after this time are left out (a replay's horizon). Infinity shows everything. */
  get until() {
    return this.#until;
  }

  set until(time) {
    const t = time === time && time !== null ? time : Infinity;
    if (t === this.#until) return;
    this.#until = t;
    this.chart?.invalidate?.();
  }

  get hasTrades() {
    return !!this.trades?.length;
  }

  get hasBook() {
    return !!this.book?.length;
  }

  /**
   * Replace the order flow. Omitted parts are cleared.
   * @param {{ trades?: TradeTape | object[] | null, book?: OrderBook | object[] | null, tickSize?: number | null }} [flow]
   */
  set({ trades = null, book = null, tickSize = null } = {}) {
    this.trades = trades instanceof TradeTape ? trades : Array.isArray(trades) ? TradeTape.from(trades) : null;
    this.book = book instanceof OrderBook ? book : Array.isArray(book) ? OrderBook.from(book) : null;
    this.#tickSize = tickSize > 0 ? tickSize : null;
    this.#changed();
  }

  clear() {
    this.set();
  }

  /** Add one trade: `{ time, price, size, side }` (side as in TradeTape.push). */
  addTrade({ time, price, size = 0, qty, volume, side }) {
    this.trades ??= new TradeTape();
    this.trades.push(time, price, size || qty || volume || 0, side);
    this.chart?.invalidate?.();
  }

  /** Add one book snapshot: `{ time, bids, asks }`, each side a list of [price, size]. */
  addSnapshot({ time, bids = [], asks = [] }) {
    this.book ??= new OrderBook();
    this.book.push(time, bids, asks);
    this.chart?.invalidate?.();
  }

  #changed() {
    this.#cache.clear();
    this.#sums.clear();
    this.#cachedRows = 0;
    this.chart?.invalidate?.();
    this.chart?.emit?.('orderflow', this);
  }

  /**
   * The trades of bar i: [from, to) in the tape. The bar runs from its own time to the next bar's; the forming
   * one to the latest trade. Only trades before `until` count.
   */
  barTrades(i) {
    const tape = this.trades;
    const data = this.chart?.data;
    if (!tape || !data || !(i >= 0 && i < data.length)) return [0, 0];
    const end = Math.min(i + 1 < data.length ? data.time[i + 1] : Infinity, this.#until);
    const from = tape.lowerBound(data.time[i]);
    const to = end === Infinity ? tape.length : tape.lowerBound(end);
    return [from, Math.max(from, to)];
  }

  /**
   * Footprint of bar i with rows of `k` ticks (see computeFootprint), or null when the bar has no trades.
   * Results are kept per bar and are worked out again only when the bar's trades change.
   */
  footprint(i, k = 1) {
    const [from, to] = this.barTrades(i);
    if (to <= from) return null;
    const time = this.chart.data.time[i];
    const key = `${time}|${k}`;
    const hit = this.#cache.get(key);
    if (hit && hit.from === from && hit.to === to && hit.tape === this.trades) {
      // Most recently used last, so the oldest go first.
      this.#cache.delete(key);
      this.#cache.set(key, hit);
      return hit.fp;
    }
    const fp = computeFootprint(this.trades, from, to, this.tickSize, k);
    if (hit) {
      this.#cache.delete(key);
      this.#cachedRows -= hit.rows;
    }
    const rows = fp ? fp.rows : 1;
    this.#cache.set(key, { from, to, tape: this.trades, fp, rows });
    this.#cachedRows += rows;
    for (const [old, entry] of this.#cache) {
      if (this.#cachedRows <= CACHE_ROWS || this.#cache.size <= 1) break;
      this.#cache.delete(old);
      this.#cachedRows -= entry.rows;
    }
    return fp;
  }

  /**
   * Totals of bar i: `{ buy, sell, volume, delta, vwap, trades }`, or null when it has no trades.
   * @param {number} i bar index
   */
  summary(i) {
    return this.summaryOf(i, i);
  }

  /**
   * Totals of the bars [i0, i1] together (null when they have no trades). Kept per range of trades, so a range that
   * comes back (the same columns while panning) costs nothing.
   */
  summaryOf(i0, i1) {
    const from = this.barTrades(i0)[0];
    const to = this.barTrades(i1)[1];
    if (to <= from) return null;
    const key = `${from}:${to}`;
    const hit = this.#sums.get(key);
    if (hit && hit.tape === this.trades) return hit.sum;
    const sum = this.#sum(from, to);
    this.#sums.set(key, { tape: this.trades, sum });
    if (this.#sums.size > 20_000) this.#sums.delete(this.#sums.keys().next().value);
    return sum;
  }

  #sums = new Map();

  #sum(from, to) {
    const { price, size, side } = this.trades;
    let buy = 0;
    let sell = 0;
    let notional = 0;
    for (let j = from; j < to; j++) {
      const q = size[j];
      notional += price[j] * q;
      if (side[j] > 0) buy += q;
      else sell += q;
    }
    const volume = buy + sell;
    return { buy, sell, volume, delta: buy - sell, vwap: volume > 0 ? notional / volume : price[to - 1], trades: to - from };
  }

  /** The book snapshot in effect at a time, never one from at or after `until` (−1 when there is none). */
  bookAt(time) {
    const book = this.book;
    if (!book) return -1;
    const k = book.at(time);
    return k >= 0 && book.time[k] >= this.#until ? book.lowerBound(this.#until) - 1 : k;
  }

  /** The book as bar i left it (the last snapshot before the next bar), as `{ time, bids, asks }` (see OrderBook.snapshot), or null. */
  bookOf(i) {
    const data = this.chart?.data;
    const book = this.book;
    if (!book || !data || !(i >= 0 && i < data.length)) return null;
    const end = Math.min(i + 1 < data.length ? data.time[i + 1] : Infinity, this.#until);
    return book.snapshot(end === Infinity ? book.length - 1 : book.lowerBound(end) - 1);
  }
}
