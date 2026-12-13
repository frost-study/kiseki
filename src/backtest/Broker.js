import { EventEmitter } from '../core/EventEmitter.js';

/**
 * Broker: a simulated account that fills orders on prices that really traded, and never on one it saw before.
 *
 *   const broker = new Broker({ capital: 10_000, commission: 0.001, slippage: 0.5, tickSize: 0.5 });
 *   broker.submit({ side: 'buy', qty: 10 });                 // a market order: fills at the next price
 *   broker.submit({ side: 'sell', qty: 10, type: 'limit', price: 105 });
 *   broker.setStop(95);                                      // protective stop for the whole position
 *   broker.onPrice(time, price, size);                       // feed it trade prints (ticks) …
 *   broker.onBar(time, open, high, low, close);              // … or bars of the finest data there is
 *   broker.equity; broker.trades;                            // the account, and its round trips
 *
 * It is the part of a backtest that decides what an order would have got. The rules, which the tests check:
 *
 *   No look-ahead    An order submitted, or a stop or target set or moved, takes part from the next onPrice /
 *                    onBar call on: nothing fills at a price the broker had seen before the order existed.
 *                    (That holds for a change made in a listener during a call too: it waits for the next one.)
 *   Ticks            A market order fills at the next price, plus slippage against you. A resting limit buy at L
 *                    fills when a price at or below L prints, at L; when it is marketable on the first price it
 *                    sees, at that price. A stop buy at S fills when a price at or above S prints, at that price
 *                    plus slippage (it becomes a market order). Sells mirror.
 *   Bars             A bar is walked open → the extreme nearer the open → the other extreme → close (on a tie,
 *                    the extreme against the bar's direction first). Orders fill along that path as above. The
 *                    open is a jump, so gaps count: a stop gapped through fills at the open (worse), a limit at
 *                    the open (better). Market orders fill at the open. The legs between the points are
 *                    continuous, so an order inside a leg fills at its own price (a stop plus slippage).
 *   Stop and target  setStop / setTarget are a stop order and a limit order for the whole position, whatever
 *                    its size and side. They are cleared when the position becomes flat or reverses, and left in
 *                    place when a position opens, so they can be set together with the entry. When both lie
 *                    within the rest of a bar and the path cannot tell which came first, the stop is assumed to
 *                    have been hit first (the conservative reading), whatever the path says; an order that the
 *                    path reaches before either of them still fills first. A level the position opened beyond
 *                    (the entry gapped past it) triggers at once, at the price there is.
 *   Attached levels  An order can carry its own stop and target (`attach`), as distances from the price it fills
 *                    at (or as fixed prices). They are set the moment the order opens or reverses a position, and stand from that
 *                    fill on: the rest of the bar the entry filled in can already hit them. That is not a look
 *                    ahead, since the distances were fixed before the entry and the prices come after it; it is
 *                    what a bracket order does. (An order that only adds to a position leaves the levels alone.)
 *   One position     Buys and sells net against each other. A fill larger than the position reverses it.
 *                    Round trips are matched first in, first out: every closing fill closes the oldest lots,
 *                    with one trade record per lot (partly) closed. Open lots are listed without an exit.
 *   Costs            commission × notional + fee, per fill; pnl is net of the costs of both legs (the entry's
 *                    prorated by quantity), so equity = capital + Σ pnl of every trade, open ones included.
 *   Tick size        Fill prices are rounded to `tickSize`: market orders to the nearest tick, limits and the
 *                    target to the tick at or better than the limit, stops against you.
 *
 * There is no margin and no buying-power check: an order is never refused for want of cash.
 *
 * Rejections never throw. An order that cannot be accepted comes back with status 'rejected' and a `reason`
 * (an English sentence, translated by whoever shows it); one that can no longer be filled when it triggers
 * (a reduce-only order with nothing left to reduce) is 'cancelled' with a reason.
 *
 * Events: 'order' (order) on every change of status, 'trade' (trade record) for every round trip that closes,
 * 'fill' (fill), after the position, the trades and the protective levels have been updated.
 *
 * onPrice is meant to be called millions of times: with nothing working it does a few comparisons and
 * allocates nothing, and with an open position it only updates the lots' price extremes in place.
 */

/** Reasons an order is rejected or cancelled. English, for translation by the host. */
export const ORDER_REASONS = {
  side: 'The side must be buy or sell',
  type: 'The order type must be market, limit or stop',
  qty: 'The quantity must be a positive number',
  price: 'A limit or stop order needs a price',
  reduceFlat: 'Reduce-only, but there is no position to reduce',
  reduceAdds: 'Reduce-only, but this order would add to the position',
  noShort: 'Short selling is off and nothing is held to sell',
  reduceGone: 'Reduce-only, but no position was left to reduce',
  shortGone: 'Short selling is off and nothing was left to sell',
};

/** Where on the way from `cur` to `to` a working order triggers (NaN: this leg does not reach it). */
function triggerOn(order, cur, to, up) {
  const buy = order.side === 'buy';
  const L = order.price;
  if (order.type === 'market') return cur;
  if (order.type === 'limit') return (buy ? !up && L >= to : up && L <= to) ? (buy ? Math.min(cur, L) : Math.max(cur, L)) : NaN;
  return (buy ? up && L <= to : !up && L >= to) ? (buy ? Math.max(cur, L) : Math.min(cur, L)) : NaN;
}

/** Quantities closer than this fraction are the same (float sums of fractional lots). */
const QTY_EPS = 1e-9;

/** An order's attached stop and target as plain data: `{ stop, target }`, each `{ distance }`, `{ percent }`, `{ price }` or null. */
function attached(attach) {
  if (!attach || typeof attach !== 'object') return null;
  const level = (v) => {
    if (!v || typeof v !== 'object') return null;
    if (Number(v.percent) > 0) return { percent: Number(v.percent) };
    if (Number(v.distance) > 0 && Number.isFinite(Number(v.distance))) return { distance: Number(v.distance) };
    // A price fixed in advance (a bracket at a level on the chart), not measured from the fill.
    return v.price !== null && v.price !== undefined && v.price !== '' && Number.isFinite(Number(v.price)) ? { price: Number(v.price) } : null;
  };
  const stop = level(attach.stop);
  const target = level(attach.target);
  return stop || target ? { stop, target } : null;
}

export class Broker extends EventEmitter {
  /**
   * @param {object} [opts]
   * @param {number} [opts.capital=10000] starting cash
   * @param {number} [opts.commission=0] fraction of each fill's notional (0.001 = 0.1 %)
   * @param {number} [opts.fee=0] fixed cost per fill
   * @param {number} [opts.slippage=0] price units against you on market and stop fills (never on limit fills)
   * @param {number} [opts.tickSize=0] fill prices are rounded to this (0: not rounded)
   * @param {boolean} [opts.allowShort=true] false: a sell never takes the position below zero
   */
  constructor({ capital = 10_000, commission = 0, fee = 0, slippage = 0, tickSize = 0, allowShort = true } = {}) {
    super();
    const nonNegative = (v, d) => (Number.isFinite(+v) && +v >= 0 ? +v : d);
    /** The settings, as plain data. */
    this.options = Object.freeze({
      capital: Number.isFinite(+capital) ? +capital : 10_000,
      commission: nonNegative(commission, 0),
      fee: nonNegative(fee, 0),
      slippage: nonNegative(slippage, 0),
      tickSize: nonNegative(tickSize, 0),
      allowShort: allowShort !== false,
    });
    const tick = this.options.tickSize;
    this.#decimals = tick > 0 ? Math.min(12, Math.max(0, Math.ceil(-Math.log10(tick)) + 2)) : 0;
    this.reset();
  }

  #decimals;
  /** Number of price events (onPrice / onBar calls) so far. An order is eligible on events after the one it was made in. */
  #clock = 0;
  #time = NaN;
  #last = NaN;
  #nextId = 0;
  #count = 0;
  /** Working orders, oldest first: { order, since } (since: the clock when it was submitted). */
  #working = [];
  #stop = null;
  #stopSince = 0;
  #target = null;
  #targetSince = 0;
  /** The price event in which the position was opened (or reversed). */
  #openedAt = 0;
  /** Open lots, oldest first, all on the side of the position: { side: 1 | -1, qty, price, time, cost, tag, lo, hi }. */
  #lots = [];
  /** Closed trade records, in the order they closed. */
  #closed = [];
  #fills = [];
  #cash = 0;
  #realized = 0;
  #costs = 0;
  /** Signed quantity held and Σ signed quantity × entry price of the lots. */
  #qty = 0;
  #basis = 0;
  #position = null;

  /** Back to the starting cash, with no orders, fills or trades (the settings and listeners stay). */
  reset() {
    this.#clock = 0;
    this.#time = NaN;
    this.#last = NaN;
    this.#nextId = 0;
    this.#count = 0;
    this.#working = [];
    this.#stop = null;
    this.#stopSince = 0;
    this.#target = null;
    this.#targetSince = 0;
    this.#openedAt = 0;
    this.#lots = [];
    this.#closed = [];
    this.#fills = [];
    this.#cash = this.options.capital;
    this.#realized = 0;
    this.#costs = 0;
    this.#sync();
  }

  /* ───────────── The account ───────────── */

  get capital() {
    return this.options.capital;
  }

  /** Time of the last price seen (NaN before the first). */
  get time() {
    return this.#time;
  }

  /** The last price seen (NaN before the first). */
  get last() {
    return this.#last;
  }

  /**
   * { qty (signed: + long, − short), avgPrice (NaN when flat), side: 'long' | 'short' | 'flat' }. A new object
   * whenever the position changes, so one kept from earlier still describes the position as it was then.
   */
  get position() {
    return this.#position;
  }

  /** Cash: the starting capital, less what was paid for what is held and the costs, plus what was sold. */
  get cash() {
    return this.#cash;
  }

  /** Profit or loss of the closed quantities, before costs. */
  get realized() {
    return this.#realized;
  }

  /** Profit or loss of the position at the last price, before costs. */
  get unrealized() {
    return this.#qty ? this.#qty * this.#last - this.#basis : 0;
  }

  /** Commissions and fees paid so far. */
  get costs() {
    return this.#costs;
  }

  /** capital + realized + unrealized − costs, at the last price. */
  get equity() {
    return this.#qty ? this.#cash + this.#qty * this.#last : this.#cash;
  }

  /** Every fill, oldest first (the broker's own list: read it, do not change it). */
  get fills() {
    return this.#fills;
  }

  /** Working orders, oldest first. */
  get orders() {
    return this.#working.map((w) => w.order);
  }

  /** Number of orders submitted, rejected ones included. */
  get orderCount() {
    return this.#count;
  }

  /** Price of the protective stop (null when there is none). */
  get stop() {
    return this.#stop;
  }

  /** Price of the protective target (null when there is none). */
  get target() {
    return this.#target;
  }

  /**
   * Round trips, matched first in, first out: the closed ones in the order they closed, then the open lots
   * (without `exit`, valued at the last price). The shape `chart.trades.set()` takes:
   *   { side: 'long' | 'short', qty, entry: { time, price }, exit?: { time, price },
   *     pnl, pnlPct, cost, mae, mfe, tag, exitReason, exitTag }
   * tag is the tag of the order that opened the trade, exitTag that of the order that closed it (null for the
   * stop and the target), and exitReason how the closing fill came about ('market', 'limit', 'stop',
   * 'protective stop', 'target').
   * pnl is net of the costs of both legs; pnlPct is pnl over the entry notional, in percent; mae and mfe are the
   * worst and best move against and for the trade while it was open, per unit, as non-negative prices.
   */
  get trades() {
    const out = this.#closed.slice();
    for (const lot of this.#lots) {
      const pnl = (this.#last - lot.price) * lot.qty * lot.side - lot.cost;
      out.push({
        side: lot.side > 0 ? 'long' : 'short',
        qty: lot.qty,
        entry: { time: lot.time, price: lot.price },
        pnl,
        pnlPct: lot.price ? (pnl / Math.abs(lot.price * lot.qty)) * 100 : NaN,
        cost: lot.cost,
        mae: lot.side > 0 ? Math.max(0, lot.price - lot.lo) : Math.max(0, lot.hi - lot.price),
        mfe: lot.side > 0 ? Math.max(0, lot.hi - lot.price) : Math.max(0, lot.price - lot.lo),
        tag: lot.tag,
        exitReason: null,
        exitTag: null,
      });
    }
    return out;
  }

  /* ───────────── Orders ───────────── */

  /**
   * @param {object} o
   * @param {'buy'|'sell'} o.side
   * @param {number} o.qty
   * @param {'market'|'limit'|'stop'} [o.type='market']
   * @param {number} [o.price] the limit or the stop price
   * @param {string} [o.tag] carried to the fills and to the trades the order opens
   * @param {boolean} [o.reduceOnly=false] never increase or reverse the position (cut to what is held when it fills)
   * @param {{stop?: object, target?: object}} [o.attach] a stop and a target for the position this order opens,
   *   each `{ distance }` (price units) or `{ percent }` (of the fill price) away from the fill, or `{ price }` (a level)
   * @returns {object} the order: { id, side, qty, type, price, tag, reduceOnly, attach, status, submitted, filled?, reason? }
   */
  submit({ side, qty, type = 'market', price, tag = null, reduceOnly = false, attach = null } = {}) {
    const order = {
      id: ++this.#nextId,
      side,
      qty: +qty,
      type,
      price: type === 'market' || price === null || price === undefined ? null : +price,
      tag: tag ?? null,
      reduceOnly: !!reduceOnly,
      attach: attached(attach),
      status: 'working',
      submitted: this.#time,
    };
    this.#count++;
    const reason = this.#refuse(order);
    if (reason) {
      order.status = 'rejected';
      order.reason = reason;
    } else this.#working.push({ order, since: this.#clock });
    this.emit('order', order);
    return order;
  }

  #refuse(o) {
    if (o.side !== 'buy' && o.side !== 'sell') return ORDER_REASONS.side;
    if (o.type !== 'market' && o.type !== 'limit' && o.type !== 'stop') return ORDER_REASONS.type;
    if (!(o.qty > 0) || o.qty === Infinity) return ORDER_REASONS.qty;
    if (o.type !== 'market' && !Number.isFinite(o.price)) return ORDER_REASONS.price;
    const held = this.#qty;
    if (o.reduceOnly) {
      if (!held) return ORDER_REASONS.reduceFlat;
      if ((o.side === 'buy') === held > 0) return ORDER_REASONS.reduceAdds;
    }
    if (o.side === 'sell' && !this.options.allowShort && !(held > 0)) return ORDER_REASONS.noShort;
    return null;
  }

  /** Cancel a working order (the order or its id). @returns {boolean} whether it was working */
  cancel(orderOrId) {
    const id = typeof orderOrId === 'object' && orderOrId !== null ? orderOrId.id : orderOrId;
    const k = this.#working.findIndex((w) => w.order.id === id);
    if (k < 0) return false;
    this.#drop(k, 'cancelled', null);
    return true;
  }

  /** Cancel every working order. */
  cancelAll() {
    while (this.#working.length) this.#drop(0, 'cancelled', null);
  }

  #drop(k, status, reason) {
    const { order } = this.#working[k];
    this.#working.splice(k, 1);
    order.status = status;
    if (reason) order.reason = reason;
    this.emit('order', order);
  }

  /**
   * Protective stop for the whole position (null removes it). Takes part from the next price on. The level is
   * held on the tick grid (the nearest tick), so what is shown and what triggers are the same price.
   */
  setStop(price) {
    this.#stop = price === null || price === undefined || !Number.isFinite(+price) ? null : this.#round(+price, 0);
    this.#stopSince = this.#clock;
  }

  /** Protective target for the whole position (null removes it), on the tick grid. Takes part from the next price on. */
  setTarget(price) {
    this.#target = price === null || price === undefined || !Number.isFinite(+price) ? null : this.#round(+price, 0);
    this.#targetSince = this.#clock;
  }

  /* ───────────── Prices ───────────── */

  /** One trade print. */
  onPrice(time, price, _size) {
    this.#clock++;
    this.#time = time;
    this.#last = price;
    const lots = this.#lots;
    for (let k = 0; k < lots.length; k++) {
      const lot = lots[k];
      if (price < lot.lo) lot.lo = price;
      if (price > lot.hi) lot.hi = price;
    }
    if (!this.#working.length && !(lots.length && (this.#stop !== null || this.#target !== null))) return;
    this.#jump(price, true);
  }

  /** One bar of the finest data (for a stretch without ticks). */
  onBar(time, open, high, low, close) {
    this.#clock++;
    this.#time = time;
    if (!this.#working.length && !(this.#lots.length && (this.#stop !== null || this.#target !== null))) {
      this.#mark(open);
      this.#mark(high);
      this.#mark(low);
      this.#last = close;
      return;
    }
    // open → the extreme nearer the open → the other one → close; on a tie, against the bar's direction first.
    const highFirst = high - open < open - low || (high - open === open - low && close < open);
    const p1 = highFirst ? high : low;
    const p2 = highFirst ? low : high;
    this.#last = open;
    this.#mark(open);
    this.#jump(open, false);
    this.#travel(open, p1, Math.min(p1, p2, close), Math.max(p1, p2, close));
    this.#travel(p1, p2, Math.min(p2, close), Math.max(p2, close));
    this.#travel(p2, close, close, close);
    this.#last = close;
  }

  /** Price extremes of the open lots (for MAE / MFE). */
  #mark(p) {
    const lots = this.#lots;
    for (let k = 0; k < lots.length; k++) {
      const lot = lots[k];
      if (p < lot.lo) lot.lo = p;
      if (p > lot.hi) lot.hi = p;
    }
  }

  /**
   * The price is at p, having jumped there (a tick, or a bar's open). Everything that p satisfies fills.
   * `tick`: a resting limit (one that saw an earlier price) fills at its own price; at a bar's open it fills at p.
   */
  #jump(p, tick) {
    const clock = this.#clock;
    const slip = this.options.slippage;
    for (let k = 0; k < this.#working.length; ) {
      const w = this.#working[k];
      const o = w.order;
      if (w.since >= clock) {
        k++;
        continue;
      }
      const buy = o.side === 'buy';
      let price = NaN;
      if (o.type === 'market') price = this.#round(buy ? p + slip : p - slip, 0);
      else if (o.type === 'limit') {
        if (buy ? p <= o.price : p >= o.price) price = this.#round(tick && w.since < clock - 1 ? o.price : p, buy ? -1 : 1);
      } else if (buy ? p >= o.price : p <= o.price) price = this.#round(buy ? p + slip : p - slip, buy ? 1 : -1);
      if (price !== price) {
        k++;
        continue;
      }
      this.#execute(k, price, o.type);
      // Listeners may have added or cancelled orders: look again from the start (what did not fill still does not).
      k = 0;
    }
    const q = this.#qty;
    if (!q) return;
    const long = q > 0;
    if (this.#stop !== null && this.#stopSince < clock && (long ? p <= this.#stop : p >= this.#stop)) {
      this.#protect('protective stop', this.#round(long ? p - slip : p + slip, long ? -1 : 1));
    } else if (this.#target !== null && this.#targetSince < clock && (long ? p >= this.#target : p <= this.#target)) {
      // A target that rested while the position was open fills at its own price. One the position opened beyond
      // (the entry gapped past it in this very event) gets the price there is, like a limit placed through the market.
      const resting = tick && this.#targetSince < clock - 1 && this.#openedAt < clock;
      this.#protect('target', this.#round(resting ? this.#target : p, long ? 1 : -1));
    }
  }

  /**
   * The price moves continuously from `from` to `to`, and after that reaches at least `lo` and at most `hi` before
   * the bar ends. Whatever lies on the way fills at its own price, nearest first.
   */
  #travel(from, to, lo, hi) {
    const clock = this.#clock;
    const slip = this.options.slippage;
    const up = to > from;
    let cur = from;
    for (;;) {
      const q = this.#qty;
      const stopOn = q !== 0 && this.#stop !== null && this.#stopSince < clock;
      const targetOn = q !== 0 && this.#target !== null && this.#targetSince < clock;
      if (stopOn && targetOn) {
        // Both in reach on the rest of the bar and neither gapped through: the stop is taken to come first.
        const s = this.#stop;
        const t = this.#target;
        const low = Math.min(cur, to, lo);
        const high = Math.max(cur, to, hi);
        const both = q > 0 ? s < cur && t > cur && low <= s && high >= t : s > cur && t < cur && high >= s && low <= t;
        // An order that this leg reaches before either level is not part of the question: it fills first, below.
        const edge = up ? Math.min(q > 0 ? t : s, to) : Math.max(q > 0 ? s : t, to);
        if (both && !this.#orderBefore(cur, to, up, edge)) {
          this.#last = s;
          this.#mark(s);
          this.#protect('protective stop', this.#round(q > 0 ? s - slip : s + slip, q > 0 ? -1 : 1));
          continue;
        }
      }
      // The nearest thing on the way; on a tie the stop, then the target, then orders oldest first.
      let best = 0; // 0: nothing, 1: stop, 2: target, 3: an order
      let bestK = -1;
      let bestX = NaN;
      let bestD = Infinity;
      const consider = (kind, k, x) => {
        const d = Math.abs(x - cur);
        if (d < bestD) {
          best = kind;
          bestK = k;
          bestX = x;
          bestD = d;
        }
      };
      if (stopOn) {
        const s = this.#stop;
        // On a leg towards it, or already through the price (the entry filled beyond it): then it triggers where the price is.
        if (q > 0 ? s >= cur || (!up && s >= to) : s <= cur || (up && s <= to)) consider(1, -1, q > 0 ? Math.min(cur, s) : Math.max(cur, s));
      }
      if (targetOn) {
        const t = this.#target;
        if (q > 0 ? t <= cur || (up && t <= to) : t >= cur || (!up && t >= to)) consider(2, -1, q > 0 ? Math.max(cur, t) : Math.min(cur, t));
      }
      const working = this.#working;
      for (let k = 0; k < working.length; k++) {
        const w = working[k];
        if (w.since >= clock) continue;
        const x = triggerOn(w.order, cur, to, up);
        if (x === x) consider(3, k, x);
      }
      if (!best) {
        this.#last = to;
        this.#mark(to);
        return;
      }
      cur = bestX;
      this.#last = cur;
      this.#mark(cur);
      if (best === 1) this.#protect('protective stop', this.#round(q > 0 ? cur - slip : cur + slip, q > 0 ? -1 : 1));
      else if (best === 2) this.#protect('target', this.#round(cur, q > 0 ? 1 : -1));
      else {
        const o = working[bestK].order;
        const buy = o.side === 'buy';
        const price =
          o.type === 'limit' ? this.#round(cur, buy ? -1 : 1) :
          o.type === 'stop' ? this.#round(buy ? cur + slip : cur - slip, buy ? 1 : -1) :
          this.#round(buy ? cur + slip : cur - slip, 0);
        this.#execute(bestK, price, o.type);
      }
    }
  }

  /** Whether a working order triggers on the way from `cur` towards `to` before the price gets to `edge`. */
  #orderBefore(cur, to, up, edge) {
    const clock = this.#clock;
    const reach = Math.abs(edge - cur);
    for (const w of this.#working) {
      if (w.since >= clock) continue;
      const x = triggerOn(w.order, cur, to, up);
      if (x === x && Math.abs(x - cur) < reach) return true;
    }
    return false;
  }

  /** Round a fill price to the tick size: 0 to the nearest, 1 up, −1 down. */
  #round(x, mode) {
    const tick = this.options.tickSize;
    if (!(tick > 0)) return x;
    const k = x / tick;
    const n = mode > 0 ? Math.ceil(k - 1e-9) : mode < 0 ? Math.floor(k + 1e-9) : Math.round(k);
    return +(n * tick).toFixed(this.#decimals);
  }

  /** The working order at index k triggered at `price`. */
  #execute(k, price, reason) {
    const { order } = this.#working[k];
    const buy = order.side === 'buy';
    const held = this.#qty;
    let qty = order.qty;
    if (order.reduceOnly) {
      if (!held || buy === held > 0) return this.#drop(k, 'cancelled', ORDER_REASONS.reduceGone);
      qty = Math.min(qty, Math.abs(held));
    }
    if (!buy && !this.options.allowShort) {
      if (!(held > 0)) return this.#drop(k, 'cancelled', ORDER_REASONS.shortGone);
      qty = Math.min(qty, held);
    }
    this.#working.splice(k, 1);
    order.status = 'filled';
    order.filled = { time: this.#time, price, qty };
    this.#fill(buy ? 1 : -1, qty, price, reason, order);
  }

  /** The stop or the target closes the whole position. */
  #protect(reason, price) {
    const q = this.#qty;
    this.#fill(q > 0 ? -1 : 1, Math.abs(q), price, reason, null);
  }

  /** Book a fill: cash, costs, lots (first in, first out), trade records, the position, then the events. */
  #fill(dir, qty, price, reason, order) {
    const time = this.#time;
    const cost = this.options.commission * qty * Math.abs(price) + this.options.fee;
    const tag = order ? order.tag : null;
    const fill = { time, price, side: dir > 0 ? 'buy' : 'sell', qty, tag, orderId: order ? order.id : null, cost, reason };
    this.#fills.push(fill);
    this.#cash -= dir * qty * price + cost;
    this.#costs += cost;
    const before = Math.sign(this.#qty);
    const lots = this.#lots;
    const closed = [];
    let left = qty;
    while (left > qty * QTY_EPS && lots.length && lots[0].side !== dir) {
      const lot = lots[0];
      const whole = left >= lot.qty * (1 - QTY_EPS);
      const q = whole ? lot.qty : left;
      const entryCost = whole ? lot.cost : (lot.cost * q) / lot.qty;
      const exitCost = (cost * q) / qty;
      const gross = (price - lot.price) * q * lot.side;
      const pnl = gross - entryCost - exitCost;
      this.#realized += gross;
      closed.push({
        side: lot.side > 0 ? 'long' : 'short',
        qty: q,
        entry: { time: lot.time, price: lot.price },
        exit: { time, price },
        pnl,
        pnlPct: lot.price ? (pnl / Math.abs(lot.price * q)) * 100 : NaN,
        cost: entryCost + exitCost,
        mae: lot.side > 0 ? Math.max(0, lot.price - lot.lo) : Math.max(0, lot.hi - lot.price),
        mfe: lot.side > 0 ? Math.max(0, lot.hi - lot.price) : Math.max(0, lot.price - lot.lo),
        tag: lot.tag,
        exitReason: reason,
        exitTag: tag,
      });
      if (whole) {
        lots.shift();
        left = Math.max(0, left - q);
      } else {
        lot.qty -= q;
        lot.cost -= entryCost;
        left = 0;
      }
    }
    if (left > qty * QTY_EPS) lots.push({ side: dir, qty: left, price, time, cost: (cost * left) / qty, tag, lo: price, hi: price });
    this.#sync();
    const after = Math.sign(this.#qty);
    if (after === 0 || (before !== 0 && after !== before)) {
      this.#stop = null;
      this.#target = null;
    }
    if (after !== 0 && after !== before) this.#openedAt = this.#clock;
    // The order's own stop and target, when it opened this position: they stand for the rest of this price event.
    if (order?.attach && after === dir && before !== after) {
      const base = this.#position.avgPrice;
      const { stop, target } = order.attach;
      const at = (spec, sign) => (spec.price !== undefined ? spec.price : base + sign * (spec.percent ? (Math.abs(base) * spec.percent) / 100 : spec.distance));
      if (stop) {
        this.#stop = this.#round(at(stop, -dir), 0);
        this.#stopSince = this.#clock - 1;
      }
      if (target) {
        this.#target = this.#round(at(target, dir), 0);
        this.#targetSince = this.#clock - 1;
      }
    }
    for (const trade of closed) {
      this.#closed.push(trade);
      this.emit('trade', trade);
    }
    if (order) this.emit('order', order);
    this.emit('fill', fill);
  }

  /** Recompute the position from the lots. */
  #sync() {
    let qty = 0;
    let basis = 0;
    for (const lot of this.#lots) {
      qty += lot.side * lot.qty;
      basis += lot.side * lot.qty * lot.price;
    }
    this.#qty = qty;
    this.#basis = basis;
    this.#position = Object.freeze({ qty, avgPrice: qty ? basis / qty : NaN, side: qty > 0 ? 'long' : qty < 0 ? 'short' : 'flat' });
  }

  /* ───────────── State ───────────── */

  /** The whole state as plain data (deep copies), for stepping an interactive replay back with restore(). */
  snapshot() {
    return structuredClone({
      clock: this.#clock,
      time: this.#time,
      last: this.#last,
      nextId: this.#nextId,
      count: this.#count,
      working: this.#working,
      stop: this.#stop,
      stopSince: this.#stopSince,
      target: this.#target,
      targetSince: this.#targetSince,
      openedAt: this.#openedAt,
      lots: this.#lots,
      closed: this.#closed,
      fills: this.#fills,
      cash: this.#cash,
      realized: this.#realized,
      costs: this.#costs,
    });
  }

  /**
   * Go back to a snapshot. The broker then continues exactly as it did from there. Order objects handed out
   * before are not the broker's any more: refer to working orders by id, or read `orders` again.
   */
  restore(snapshot) {
    const s = structuredClone(snapshot);
    this.#clock = s.clock;
    this.#time = s.time;
    this.#last = s.last;
    this.#nextId = s.nextId;
    this.#count = s.count;
    this.#working = s.working;
    this.#stop = s.stop;
    this.#stopSince = s.stopSince;
    this.#target = s.target;
    this.#targetSince = s.targetSince;
    this.#openedAt = s.openedAt ?? 0;
    this.#lots = s.lots;
    this.#closed = s.closed;
    this.#fills = s.fills;
    this.#cash = s.cash;
    this.#realized = s.realized;
    this.#costs = s.costs;
    this.#sync();
  }
}
