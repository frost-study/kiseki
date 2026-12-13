/**
 * The trades themselves, in time order: when, at what price, how much, and which side was the aggressor.
 *
 * Columnar like BarData (`time`, `price` and `size` are Float64Arrays, `side` an Int8Array), so millions of
 * trades cost no GC pressure and a bar's trades are one binary search away.
 *
 * `side` is +1 for a buy (the buyer took the ask) and −1 for a sell (the seller hit the bid). A trade pushed
 * without a side is classified by the tick rule: above the previous trade is a buy, below it a sell, and at the
 * same price it keeps the previous trade's side (the first trade of all counts as a buy).
 */
export class TradeTape {
  /** @param {number} [capacity] initial capacity */
  constructor(capacity = 1024) {
    this.length = 0;
    this.capacity = 0;
    this.#alloc(Math.max(16, capacity));
  }

  /**
   * Build from objects: `{ time, price, size, side }`. `size` may be spelled `qty` or `volume`; `side` is
   * `'buy'` / `'sell'`, `1` / `-1`, or `'ask'` / `'bid'` (where the trade went off). Without one, the tick rule decides.
   * The rows must be in time order.
   */
  static from(rows) {
    const tape = new TradeTape(rows.length);
    for (const r of rows) tape.push(r.time, r.price, r.size ?? r.qty ?? r.volume ?? 0, r.side);
    return tape;
  }

  /**
   * Build from ticks (a BarData made with `BarData.ticks()`, or any bars: the close is taken as the price).
   * @param {import('../core/BarData.js').BarData} ticks
   * @param {number} [from] first tick
   * @param {number} [to] end (exclusive)
   * @param {ArrayLike<number> | null} [sides] the side of each tick, indexed like `ticks` (the tick rule when omitted)
   */
  static fromTicks(ticks, from = 0, to = ticks.length, sides = null) {
    from = Math.max(0, Math.min(ticks.length, from));
    to = Math.max(from, Math.min(ticks.length, to));
    const tape = new TradeTape(to - from + 64);
    const { time, close, volume } = ticks;
    for (let i = from; i < to; i++) tape.push(time[i], close[i], volume[i], sides ? sides[i] : 0);
    return tape;
  }

  #alloc(cap) {
    const n = this.length;
    const grow = (Type, old) => {
      const a = new Type(cap);
      if (old) a.set(old.subarray(0, n));
      return a;
    };
    this.time = grow(Float64Array, this.time);
    this.price = grow(Float64Array, this.price);
    this.size = grow(Float64Array, this.size);
    this.side = grow(Int8Array, this.side);
    this.capacity = cap;
  }

  /**
   * Add a trade (newer than or as old as the last one).
   * @param {number} time UNIX ms
   * @param {number} price
   * @param {number} size
   * @param {number|string} [side] 1 / 'buy' / 'ask', −1 / 'sell' / 'bid'; anything else: the tick rule
   * @returns {number} the trade's index
   */
  push(time, price, size, side = 0) {
    const i = this.length;
    if (i === this.capacity) this.#alloc(this.capacity < 1 << 20 ? this.capacity * 2 : Math.ceil(this.capacity * 1.25));
    let s = sideOf(side);
    if (!s) {
      if (i === 0) s = 1;
      else {
        const prev = this.price[i - 1];
        s = price > prev ? 1 : price < prev ? -1 : this.side[i - 1];
      }
    }
    this.time[i] = time;
    this.price[i] = price;
    this.size[i] = size > 0 ? size : 0;
    this.side[i] = s;
    this.length = i + 1;
    return i;
  }

  /** Smallest i with time[i] >= t (length if there is none). */
  lowerBound(t) {
    let lo = 0;
    let hi = this.length;
    const time = this.time;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (time[mid] < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  get lastTime() {
    return this.length ? this.time[this.length - 1] : NaN;
  }

  /** Trade i as an object. */
  trade(i) {
    return { time: this.time[i], price: this.price[i], size: this.size[i], side: this.side[i] > 0 ? 'buy' : 'sell' };
  }

  /** A copy of the trades [from, to). */
  slice(from = 0, to = this.length) {
    from = Math.max(0, Math.min(this.length, from));
    to = Math.max(from, Math.min(this.length, to));
    const out = new TradeTape(to - from + 16);
    out.time.set(this.time.subarray(from, to));
    out.price.set(this.price.subarray(from, to));
    out.size.set(this.size.subarray(from, to));
    out.side.set(this.side.subarray(from, to));
    out.length = to - from;
    return out;
  }
}

/** 1 for a buy, −1 for a sell, 0 when unknown. */
export function sideOf(side) {
  if (side === 1 || side === 'buy' || side === 'ask' || side === 'b' || side === 'B') return 1;
  if (side === -1 || side === 'sell' || side === 'bid' || side === 's' || side === 'S') return -1;
  if (typeof side === 'number' && side) return side > 0 ? 1 : -1;
  return 0;
}
