/**
 * The order book over time: a list of depth snapshots, each the resting size at a set of prices on both sides.
 *
 * A snapshot holds whatever levels the host has (they need not be contiguous); a level is a bid or an ask by the
 * list it came in. The book stands as a snapshot left it until the next one, so snapshots can be taken at any
 * pace: every change, every 100 ms or every second. Storage is columnar: per snapshot its time, best bid, best
 * ask and where its levels start; the levels of all snapshots share one price array and one size array.
 *
 *   const book = new OrderBook();
 *   book.push(time, [[100.0, 120], [99.5, 340]], [[100.5, 80], [101.0, 410]]);   // bids, asks: [price, size]
 *   book.at(time)          // the snapshot in effect at a time (−1 before the first)
 */
export class OrderBook {
  /** @param {number} [capacity] initial number of snapshots */
  constructor(capacity = 256) {
    this.length = 0;
    this.capacity = 0;
    this.levels = 0;
    this.levelCapacity = 0;
    this.#allocSnapshots(Math.max(16, capacity));
    this.#allocLevels(Math.max(256, capacity * 32));
  }

  #step = 0;
  #stepAt = -1;

  /**
   * Build from objects `{ time, bids, asks }` (each side a list of `[price, size]` or `{ price, size }`), in time order.
   */
  static from(snapshots) {
    const book = new OrderBook(snapshots.length);
    for (const s of snapshots) book.push(s.time, s.bids ?? [], s.asks ?? []);
    return book;
  }

  #allocSnapshots(cap) {
    const n = this.length;
    const grow = (Type, old) => {
      const a = new Type(cap);
      if (old) a.set(old.subarray(0, n));
      return a;
    };
    this.time = grow(Float64Array, this.time);
    this.bestBid = grow(Float64Array, this.bestBid);
    this.bestAsk = grow(Float64Array, this.bestAsk);
    this.start = grow(Uint32Array, this.start);
    this.bidCount = grow(Uint32Array, this.bidCount);
    this.askCount = grow(Uint32Array, this.askCount);
    this.capacity = cap;
  }

  #allocLevels(cap) {
    const n = this.levels;
    const price = new Float64Array(cap);
    const size = new Float32Array(cap);
    if (this.price) {
      price.set(this.price.subarray(0, n));
      size.set(this.size.subarray(0, n));
    }
    this.price = price;
    this.size = size;
    this.levelCapacity = cap;
  }

  /**
   * Add a snapshot. A snapshot at the same time as the last one replaces it; an older one is ignored.
   * Levels with no size are left out; the best bid is the highest bid, the best ask the lowest ask.
   * @param {number} time UNIX ms
   * @param {Array<[number, number] | {price:number, size:number}>} bids
   * @param {Array<[number, number] | {price:number, size:number}>} asks
   * @returns {number} the snapshot's index, or −1 when it was older than the last one
   */
  push(time, bids, asks) {
    let k = this.length;
    if (k && time < this.time[k - 1]) return -1;
    if (k && time === this.time[k - 1]) {
      k--;
      this.levels = this.start[k];
    } else if (k === this.capacity) this.#allocSnapshots(this.capacity * 2);
    const need = this.levels + bids.length + asks.length;
    if (need > this.levelCapacity) this.#allocLevels(Math.max(need, Math.ceil(this.levelCapacity * 1.5)));
    this.time[k] = time;
    this.start[k] = this.levels;
    let bb = -Infinity;
    let ba = Infinity;
    const add = (level) => {
      const p = Array.isArray(level) ? level[0] : level.price;
      const s = Array.isArray(level) ? level[1] : level.size;
      if (!(s > 0) || p !== p) return false;
      this.price[this.levels] = p;
      this.size[this.levels] = s;
      this.levels++;
      return p;
    };
    let nb = 0;
    for (const level of bids) {
      const p = add(level);
      if (p === false) continue;
      nb++;
      if (p > bb) bb = p;
    }
    let na = 0;
    for (const level of asks) {
      const p = add(level);
      if (p === false) continue;
      na++;
      if (p < ba) ba = p;
    }
    this.bidCount[k] = nb;
    this.askCount[k] = na;
    this.bestBid[k] = nb ? bb : NaN;
    this.bestAsk[k] = na ? ba : NaN;
    this.length = k + 1;
    return k;
  }

  /** Smallest k with time[k] >= t (length if there is none). */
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

  /** The snapshot in effect at time t (the last one at or before it), or −1 before the first. */
  at(t) {
    let lo = 0;
    let hi = this.length;
    const time = this.time;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (time[mid] <= t) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }

  get lastTime() {
    return this.length ? this.time[this.length - 1] : NaN;
  }

  /** Snapshot k as objects: bids from the best down, asks from the best up. */
  snapshot(k) {
    if (!(k >= 0 && k < this.length)) return null;
    const s = this.start[k];
    const nb = this.bidCount[k];
    const na = this.askCount[k];
    const pick = (from, count) => Array.from({ length: count }, (_, j) => [this.price[from + j], this.size[from + j]]);
    return {
      time: this.time[k],
      bids: pick(s, nb).sort((p, q) => q[0] - p[0]),
      asks: pick(s + nb, na).sort((p, q) => p[0] - q[0]),
    };
  }

  /** Typical spacing between neighbouring levels (from the latest snapshot that has two levels on one side). */
  get levelStep() {
    if (this.#stepAt === this.length) return this.#step;
    this.#stepAt = this.length;
    for (let k = this.length - 1, stop = Math.max(0, this.length - 64); k >= stop; k--) {
      let best = Infinity;
      for (const [from, count] of [[this.start[k], this.bidCount[k]], [this.start[k] + this.bidCount[k], this.askCount[k]]]) {
        const prices = Array.from(this.price.subarray(from, from + count)).sort((p, q) => p - q);
        for (let j = 1; j < prices.length; j++) {
          const d = prices[j] - prices[j - 1];
          if (d > 0 && d < best) best = d;
        }
      }
      if (best < Infinity) return (this.#step = +best.toPrecision(10));
    }
    return (this.#step = 0);
  }
}
