import { indicators, strategies } from '../core/Registry.js';
import { Indicator } from '../indicators/Indicator.js';
import { Replay } from '../replay/Replay.js';
import { Broker } from './Broker.js';
import { summarize } from './stats.js';

/**
 * Backtest: a strategy played over the past, bar by bar, with no way to see what came next.
 *
 *   const result = runBacktest({ sources, timeframe: '1h', strategy: 'ma-cross', inputs: { fast: 10 } });
 *   chart.trades.set(result.trades);
 *
 * A Replay (src/replay/Replay.js) rebuilds the bars of the timeframe from the finest data there is, and a Broker
 * (./Broker.js) fills the orders. Each step takes the source rows of the next bar and
 *   1. feeds them to the broker first, so the orders decided at the previous close fill inside this bar, on the
 *      fine data (tick by tick when the source is ticks);
 *   2. then lets the replay apply them, so `ctx.data` holds the bar, complete, and nothing after it;
 *   3. updates the indicators, records the equity and calls `strategy.onBar(ctx)`.
 * The strategy therefore sees a bar only once it is complete, and whatever it submits can only fill on rows
 * after that bar's. Bars that close before `from` only warm the indicators up; the run stops before the first
 * bar that closes after `to`, or when the data ends. Open positions stay open (they show as open trades), and
 * the final equity marks them at the last price.
 *
 * A strategy is a definition, registered with `strategies.register(def)` like an indicator (or passed as it is):
 *
 *   {
 *     id, name, title, description,
 *     inputs: { fast: { type: 'int', label, default, min, max }, … },   // int | float | bool | select (options: [[value, label], …])
 *     init(ctx) { … },     // optional, once, before the first bar (the warm-up bars are already in ctx.data)
 *     onBar(ctx) { … },    // after every bar that closes in [from, to]
 *   }
 *
 * `ctx` is one object for the whole run:
 *   data, i, time, open, high, low, close, volume    the completed bars; bar i has just closed (time is its start)
 *   inputs, state, zone                              the inputs, an object for the strategy's own use, the time zone
 *   indicator(id, inputs)                            a registered indicator over ctx.data (see below)
 *   position, equity, cash, broker                   the account (broker: the Broker itself)
 *   buy(opts), sell(opts), exit(opts)                orders (see Context below)
 *   cancelAll(), setStop(price), setTarget(price)
 *
 * `ctx.indicator(id, inputs)` runs a registered indicator headlessly over the bars and keeps it up to date bar by
 * bar. It returns an object with one property per array of the indicator (`value`, or `upper` and `lower`, …);
 * each property always reads the current array, so `ma.value[ctx.i]` is right on every bar even after the
 * arrays have grown. Indices up to ctx.i are valid, nothing later exists. Identical (id, inputs) share one
 * instance. Call it in `init`; called later, it is worked out over every bar so far.
 */

/**
 * Feed the source rows [p0, p1) of a replay to a broker: a row of a tick source (an aliased BarData) is one
 * price, a row of a bar source is one bar. The replay itself is not moved. Shared with an interactive replay.
 */
export function feedRows(replay, broker, p0, p1) {
  const sources = replay.sources;
  let base = 0;
  for (let s = 0; s < sources.length && base < p1; s++) {
    const src = sources[s];
    const n = src.length;
    const a = Math.max(p0, base) - base;
    const b = Math.min(p1, base + n) - base;
    base += n;
    if (!(b > a)) continue;
    const { time, open, high, low, close, volume } = src;
    if (src.aliased) for (let i = a; i < b; i++) broker.onPrice(time[i], close[i], volume[i]);
    else for (let i = a; i < b; i++) broker.onBar(time[i], open[i], high[i], low[i], close[i]);
  }
}

/** Every input of a definition: the value given, or the default. */
function withDefaults(specs, given) {
  const out = {};
  for (const [key, spec] of Object.entries(specs ?? {})) out[key] = given?.[key] ?? spec.default;
  return out;
}

const time = (v, d) => (v === null || v === undefined || v !== v ? d : +v);

/**
 * What a strategy sees and does. One object per run, updated in place: reading it allocates nothing.
 *
 * buy(opts) / sell(opts), opts = { qty | cash | percent, limit, stop, tag, reduceOnly, attach }:
 *   a market order, or a limit / stop order when `limit` / `stop` gives its price.
 *   - `qty` given: exactly that quantity, whatever the position.
 *   - otherwise the size (`cash`, `percent` of equity, or the run's `size`) valued at the close of bar i (the
 *     latest price the strategy knows), rounded down to the run's `lot`; and an order against the position
 *     reverses it: buy while short covers and goes long in one order (qty = |position| + size), sell while long
 *     likewise. With `allowShort: false` a sell without a quantity sells what is held and no more.
 *   `attach: { stop, target }` gives the position the order opens its stop and target (see Broker).
 * exit({ tag }): a market order for the whole position, reduce-only (null when flat). (It is not called
 *   `close`, because `ctx.close` is the close of bar i.)
 */
class Context {
  constructor(run, inputs, zone) {
    this.data = run.replay.data;
    this.i = this.data.length - 1;
    this.inputs = inputs;
    this.state = {};
    this.zone = zone;
    this.broker = run.broker;
    this.#run = run;
    this.#host = { zone };
  }

  #run;
  /** The only part of a chart an indicator's calculation reads. */
  #host;
  #handles = new Map();
  #list = [];

  get time() {
    return this.data.time[this.i];
  }

  get open() {
    return this.data.open[this.i];
  }

  get high() {
    return this.data.high[this.i];
  }

  get low() {
    return this.data.low[this.i];
  }

  get close() {
    return this.data.close[this.i];
  }

  get volume() {
    return this.data.volume[this.i];
  }

  get position() {
    return this.broker.position;
  }

  get equity() {
    return this.broker.equity;
  }

  get cash() {
    return this.broker.cash;
  }

  indicator(id, inputs = {}) {
    let def = indicators.get(id);
    const values = withDefaults(def.inputs, inputs);
    const key = `${id} ${JSON.stringify(values)}`;
    const known = this.#handles.get(key);
    if (known) return known;
    if (typeof def.specialize === 'function') def = def.specialize(values);
    const ind = new Indicator(def, values);
    ind.chart = this.#host;
    ind.setData(this.data);
    const handle = {};
    for (const k of Object.keys(ind.out)) Object.defineProperty(handle, k, { enumerable: true, get: () => ind.out[k] });
    Object.defineProperty(handle, 'indicator', { value: ind });
    this.#handles.set(key, handle);
    this.#list.push(ind);
    return handle;
  }

  /** The runner: bring every indicator up to the bar that was just added. */
  refresh() {
    const n = this.data.length;
    for (let k = 0; k < this.#list.length; k++) this.#list[k].update(n - 1);
  }

  buy(opts) {
    return this.#order('buy', opts ?? {});
  }

  sell(opts) {
    return this.#order('sell', opts ?? {});
  }

  exit(opts) {
    const held = this.broker.position.qty;
    if (!held) return null;
    return this.broker.submit({ side: held > 0 ? 'sell' : 'buy', qty: Math.abs(held), tag: opts?.tag ?? null, reduceOnly: true });
  }

  cancelAll() {
    this.broker.cancelAll();
  }

  setStop(price) {
    this.broker.setStop(price);
  }

  setTarget(price) {
    this.broker.setTarget(price);
  }

  #order(side, o) {
    const broker = this.broker;
    const held = broker.position.qty;
    let qty;
    if (o.qty !== undefined && o.qty !== null) qty = +o.qty;
    else if (side === 'sell' && !broker.options.allowShort) qty = held > 0 ? held : this.#size(o);
    else qty = (side === 'buy' ? held < 0 : held > 0) ? Math.abs(held) + this.#size(o) : this.#size(o);
    const type = o.limit !== undefined && o.limit !== null ? 'limit' : o.stop !== undefined && o.stop !== null ? 'stop' : 'market';
    const price = type === 'limit' ? o.limit : type === 'stop' ? o.stop : undefined;
    return broker.submit({ side, qty, type, price, tag: o.tag ?? null, reduceOnly: !!o.reduceOnly, attach: o.attach ?? null });
  }

  /** The quantity a size stands for at the close of bar i, rounded down to the lot. */
  #size(o) {
    const price = this.close;
    const size = this.#run.size;
    let q;
    if (o.cash !== undefined && o.cash !== null) q = o.cash / price;
    else if (o.percent !== undefined && o.percent !== null) q = (this.equity * o.percent) / 100 / price;
    else if (size.type === 'units') q = size.value;
    else if (size.type === 'cash') q = size.value / price;
    else q = (this.equity * size.value) / 100 / price;
    const lot = this.#run.lot;
    if (!(lot > 0) || !(q > 0)) return q;
    return +(Math.floor(q / lot + 1e-9) * lot).toFixed(12);
  }
}

/**
 * The engine, for callers who step it themselves:
 *   const bt = new Backtest(options);
 *   while (bt.step()) { … bt.ctx, bt.broker, bt.replay … }
 *   bt.result();
 * Options as runBacktest.
 */
export class Backtest {
  constructor(options = {}) {
    const {
      sources,
      timeframe = null,
      utcOffset = 0,
      strategy,
      inputs = {},
      from,
      to,
      capital,
      commission,
      fee,
      slippage,
      tickSize,
      allowShort,
      size = { type: 'percent', value: 100 },
      lot = 0,
      zone = utcOffset,
    } = options;
    const def = typeof strategy === 'string' ? strategies.get(strategy) : strategy;
    if (!def || typeof def.onBar !== 'function') throw new Error('A strategy needs an onBar function');
    this.def = def;
    this.inputs = withDefaults(def.inputs, inputs);
    this.from = time(from, -Infinity);
    this.to = time(to, Infinity);
    this.size = { type: size?.type ?? 'percent', value: Number(size?.value ?? 100) };
    this.lot = Number(lot) > 0 ? Number(lot) : 0;
    this.replay = new Replay({ sources, timeframe, utcOffset });
    this.broker = new Broker({ capital, commission, fee, slippage, tickSize, allowShort });
    this.#warmUp();
    this.ctx = new Context(this, this.inputs, zone);
    this.#first = this.replay.data.length;
    this.#options = { ...this.broker.options, size: { ...this.size }, lot: this.lot, utcOffset, zone };
    def.init?.(this.ctx);
  }

  #done = false;
  /** Index of the first traded bar in replay.data. */
  #first = 0;
  #bars = 0;
  #exposed = 0;
  #eqTime = new Float64Array(256);
  #eqValue = new Float64Array(256);
  #eqLength = 0;
  #options;

  /** Every bar that closes before `from` is applied, and none that closes at or after it. */
  #warmUp() {
    const r = this.replay;
    if (!(this.from > -Infinity)) return;
    const p = r.lowerBound(this.from);
    r.seekTo(p);
    if (p > 0 && p < r.length) {
      // The bar holding row p - 1 may go on past `from`: then it is a traded bar, and is left out whole.
      r.seekTo(r.barStart());
      if (r.barEnd() <= p) r.seekTo(p);
    }
  }

  get done() {
    return this.#done;
  }

  /** Number of bars traded so far. */
  get bars() {
    return this.#bars;
  }

  /** One bar. @returns {boolean} false at the end (no bar left, or the next one closes after `to`) */
  step() {
    if (this.#done) return false;
    const r = this.replay;
    const broker = this.broker;
    const p0 = r.position;
    if (p0 >= r.length) return this.#finish();
    const p1 = r.barEnd();
    if (r.timeAt(p1 - 1) > this.to) return this.#finish();
    if (!this.#bars) this.#record(r.timeAt(p0), broker.equity);
    const held = broker.position.qty !== 0;
    const fills = broker.fills.length;
    feedRows(r, broker, p0, p1);
    r.step(p1 - p0);
    const ctx = this.ctx;
    ctx.i = ctx.data.length - 1;
    ctx.refresh();
    if (held || broker.fills.length !== fills || broker.position.qty !== 0) this.#exposed++;
    this.#bars++;
    this.#record(r.time, broker.equity);
    this.def.onBar(ctx);
    return true;
  }

  /** Every bar to the end. */
  run() {
    while (this.step());
    return this;
  }

  #finish() {
    this.#done = true;
    return false;
  }

  #record(t, v) {
    const n = this.#eqLength;
    if (n === this.#eqTime.length) {
      const grow = (a) => {
        const b = new Float64Array(a.length * 2);
        b.set(a);
        return b;
      };
      this.#eqTime = grow(this.#eqTime);
      this.#eqValue = grow(this.#eqValue);
    }
    this.#eqTime[n] = t;
    this.#eqValue[n] = v;
    this.#eqLength = n + 1;
  }

  /** The result so far (see runBacktest). */
  result() {
    const broker = this.broker;
    const n = this.#eqLength;
    const equity = { time: this.#eqTime.slice(0, n), value: this.#eqValue.slice(0, n), length: n };
    const data = this.replay.data.slice(this.#first, this.#first + this.#bars);
    const trades = broker.trades;
    const def = this.def;
    return {
      strategy: { id: def.id ?? null, name: def.name ?? def.id ?? '', inputs: { ...this.inputs } },
      timeframe: this.replay.tf?.id ?? null,
      from: this.#bars ? data.time[0] : NaN,
      to: this.#bars ? equity.time[n - 1] : NaN,
      bars: this.#bars,
      trades,
      fills: broker.fills.slice(),
      orders: broker.orderCount,
      equity,
      stats: summarize({ trades, equity, capital: broker.capital, data, exposureBars: this.#exposed }),
      final: { equity: broker.equity, cash: broker.cash, position: broker.position },
      options: { ...this.#options, size: { ...this.#options.size } },
    };
  }
}

/**
 * Run a strategy over the past.
 *
 * @param {object} o
 * @param {import('../core/BarData.js').BarData[]} o.sources the finest data, oldest first, not overlapping (as Replay takes)
 * @param {object|string|null} [o.timeframe] an entry of TIMEFRAMES or its id; null: every source row is a bar
 * @param {number|object} [o.utcOffset=0] as Replay
 * @param {string|object} o.strategy an id in the `strategies` registry, or a definition
 * @param {object} [o.inputs] the strategy's inputs (defaults from its definition)
 * @param {number} [o.from] trade only the bars that close at or after this time (earlier ones warm up)
 * @param {number} [o.to] … and at or before this one
 * @param {number} [o.capital] @param {number} [o.commission] @param {number} [o.fee] @param {number} [o.slippage]
 * @param {number} [o.tickSize] @param {boolean} [o.allowShort]   passed to the Broker
 * @param {{type: 'percent'|'cash'|'units', value: number}} [o.size] what buy() / sell() trade without a quantity
 * @param {number} [o.lot=0] sized quantities are rounded down to a multiple of this (0: fractional)
 * @param {number|object} [o.zone] time zone handed to indicators (defaults to utcOffset)
 * @returns {object} { strategy: { id, name, inputs }, timeframe, from, to (start of the first traded bar, time of
 *   the last traded row), bars, trades, fills, orders (number submitted), equity: { time, value, length } (the
 *   starting point, then one point per traded bar at its last row), stats (see stats.js), final: { equity, cash,
 *   position }, options }
 */
export function runBacktest(o) {
  return new Backtest(o).run().result();
}
