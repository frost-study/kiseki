import { OrderBook } from '../orderflow/OrderBook.js';

/**
 * Synthetic order flow for the demo: which side each trade came from, and an order book that moves with the price.
 * Everything is a deterministic function of the seed, the price level and the time, so the same history comes
 * back on every load. All of it is made up and unrelated to any real market.
 */

/** A number in [0, 1) from a seed and two integers (the same inputs always give the same number). */
export function hash01(seed, a, b = 0) {
  let h = Math.imul(seed | 0, 0x9e3779b1) ^ Math.imul(a | 0, 0x85ebca6b) ^ Math.imul(b | 0, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/**
 * The tick rule with some memory: a trade above the last one is a buy, below it a sell, and at the same price it is
 * usually on the same side as the last one (aggressive orders come in runs), sometimes the other. Whether it turns
 * is decided by the trade's own time, so a trade gets the same side wherever the run of trades it is in starts.
 */
export class SideRule {
  /** @param {number} seed */
  constructor(seed, prevPrice = NaN) {
    this.seed = seed;
    this.prev = prevPrice;
    this.side = 1;
    this.lastTime = NaN;
    this.same = 0;
  }

  next(price, time) {
    this.same = time === this.lastTime ? this.same + 1 : 0;
    this.lastTime = time;
    if (price > this.prev) this.side = 1;
    else if (price < this.prev) this.side = -1;
    else if (hash01(this.seed, time, (time / 4294967296) * 64 + this.same) > 0.72) this.side = -this.side;
    this.prev = price;
    return this.side;
  }
}

/** Spacing of the demo book's levels: about 0.005 % of the price, rounded to a nice multiple of the tick. */
export function levelStepFor(price, tick) {
  const raw = Math.abs(price) * 5e-5;
  if (!(raw > tick)) return tick;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const m = raw / pow;
  const nice = (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * pow;
  return Math.max(tick, Math.round(nice / tick) * tick);
}

/**
 * Index of the first of the last rows of `times` that span `ms` of trading: gaps longer than `maxGap` (a night,
 * a weekend) do not count, so a market that is closed now still gets its last hours of trading.
 */
export function activeStart(times, n, ms, maxGap = 600_000) {
  let covered = 0;
  for (let i = n - 1; i > 0; i--) {
    const d = times[i] - times[i - 1];
    if (d <= maxGap) covered += d;
    if (covered >= ms) return i - 1;
  }
  return 0;
}

const smooth = (f) => f * f * (3 - 2 * f);

/**
 * A book around a price. Each level's size is the product of
 *   - a shape: thinner next to the best price, thicker further out
 *   - a slow field over price and time, so liquidity forms bands that last minutes and drift in and out
 *   - a flicker from second to second
 *   - now and then a large resting order ("wall") at a round level, which stays until the price trades there
 */
export class BookSim {
  /**
   * @param {object} opts
   * @param {number} opts.seed
   * @param {number} opts.step   spacing of the levels
   * @param {number} [opts.depth] levels on each side
   * @param {number} [opts.size]  typical size of a level
   * @param {number} [opts.precision] decimals of the prices
   */
  constructor({ seed, step, depth = 40, size = 100, precision = 2 }) {
    this.seed = seed | 0;
    this.step = step;
    this.depth = depth;
    this.base = size;
    this.precision = precision;
    this.bids = Array.from({ length: depth }, () => [0, 0]);
    this.asks = Array.from({ length: depth }, () => [0, 0]);
    /** Walls that have traded, per 20-minute epoch: epoch → Set of level indices. */
    this.taken = new Map();
  }

  #price(j) {
    return +(j * this.step).toFixed(this.precision);
  }

  #size(j, d, t, price) {
    const s = this.seed;
    const shape = 0.3 + 0.7 * (1 - Math.exp(-(d + 1) / 6));
    const u = t / 75_000 + hash01(s, j, 7) * 13;
    const e = Math.floor(u);
    const n = hash01(s, j, e) + (hash01(s, j, e + 1) - hash01(s, j, e)) * smooth(u - e);
    const field = Math.exp(2.6 * (n - 0.5));
    const flicker = 0.8 + 0.4 * hash01(s ^ 0x3c3c, j, Math.floor(t / 1000));
    let wall = 1;
    if (j % 4 === 0) {
      const epoch = Math.floor(t / 1_200_000);
      if (hash01(s ^ 0x5a11, j, epoch) < 0.25) {
        let taken = this.taken.get(epoch);
        if (!taken) {
          taken = new Set();
          this.taken.set(epoch, taken);
          for (const old of this.taken.keys()) if (old < epoch - 1) this.taken.delete(old);
        }
        if (Math.abs(price - j * this.step) <= this.step * 0.75) taken.add(j);
        if (!taken.has(j)) wall = 3 + 7 * hash01(s ^ 0x77, j, epoch);
      }
    }
    const v = this.base * shape * field * flicker * wall;
    return this.base >= 50 ? Math.max(1, Math.round(v)) : Math.max(0.001, +v.toFixed(3));
  }

  /**
   * The book at time t, with the last trade at `price` on `side` (+1 a buy: it took the ask, so the price is the
   * ask; −1 a sell: the price is the bid).
   * @returns {{ bids: number[][], asks: number[][] }} lists that are reused by the next call
   */
  snapshot(t, price, side = 1) {
    const L = this.step;
    const j = price / L;
    const jr = Math.round(j);
    let bid;
    let ask;
    if (Math.abs(j - jr) < 1e-7) {
      ask = side > 0 ? jr : jr + 1;
      bid = ask - 1;
    } else {
      bid = Math.floor(j);
      ask = bid + 1;
    }
    for (let d = 0; d < this.depth; d++) {
      const bj = bid - d;
      const aj = ask + d;
      this.bids[d][0] = this.#price(bj);
      this.bids[d][1] = this.#size(bj, d, t, price);
      this.asks[d][0] = this.#price(aj);
      this.asks[d][1] = this.#size(aj, d, t, price);
    }
    return { bids: this.bids, asks: this.asks };
  }

  /** Push the book at time t onto an OrderBook. */
  record(book, t, price, side) {
    const { bids, asks } = this.snapshot(t, price, side);
    return book.push(t, bids, asks);
  }
}

/**
 * A book for the trades of a tape from index `from` on: one snapshot every `interval` ms while the market is open,
 * each made from the last trade before it.
 * @param {BookSim} sim
 * @param {import('../orderflow/TradeTape.js').TradeTape} tape
 * @param {number} from first trade
 * @param {number} interval ms between snapshots
 * @param {{ session(t: number): [number, number] } | null} [calendar] skip the hours the market is closed
 */
export function synthesizeBook(sim, tape, from, interval = 1000, calendar = null) {
  const n = tape.length;
  if (from >= n) return new OrderBook();
  const t0 = Math.ceil((tape.time[from] + 1) / interval) * interval;
  const t1 = tape.time[n - 1];
  const book = new OrderBook(Math.max(16, Math.ceil((t1 - t0) / interval) + 64));
  let j = from;
  let session = calendar ? calendar.session(t0) : [-Infinity, Infinity];
  for (let t = t0; t <= t1; t += interval) {
    if (t >= session[1]) session = calendar.session(t);
    if (t < session[0]) {
      t = Math.ceil(session[0] / interval) * interval - interval;
      continue;
    }
    while (j + 1 < n && tape.time[j + 1] < t) j++;
    sim.record(book, t, tape.price[j], tape.side[j]);
  }
  return book;
}
