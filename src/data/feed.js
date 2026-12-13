import { BarData } from '../core/BarData.js';
import { t } from '../core/i18n.js';
import { TradeTape } from '../orderflow/TradeTape.js';
import { BookSim, SideRule, activeStart, levelStepFor, synthesizeBook } from './orderflow-sim.js';
import { MarketSim, expandBars, generateHistory, synthesizeTicks } from './simulator.js';
import { Aggregator, TIMEFRAMES, aggregateTicks, resample, timeframeById } from './timeframes.js';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
/** Start of the synthetic history (a Monday). Keeping it fixed keeps the past stable. */
const EPOCH = Date.UTC(2022, 0, 3);

/** Fictional demo symbols. All prices are synthetic and unrelated to any real market. */
export const DEMO_SYMBOLS = [
  { id: 'MYTH/USD', description: { ja: 'ミス・コイン / 米ドル', en: 'Myth Coin / US Dollar' }, kind: { ja: '暗号資産型 · 24時間', en: 'crypto-style · 24/7' }, calendar: '24x7', price: 64_250, precision: 1, vol: 0.52, volume: 42, seed: 20261125 },
  { id: 'FABLE', description: { ja: 'フェイブル・ホールディングス', en: 'Fable Holdings' }, kind: { ja: '株式型 · 9:00–15:30', en: 'equity-style · 9:00–15:30' }, calendar: 'tse', price: 3_184, precision: 0, vol: 0.34, volume: 18_000, seed: 52 },
  { id: 'AUR/JPY', description: { ja: 'オーラム / 円', en: 'Aurum / Yen' }, kind: { ja: '為替型 · 平日24時間', en: 'FX-style · 24h on weekdays' }, calendar: '24x5', price: 152.4, precision: 3, vol: 0.1, volume: 900, seed: 7 },
  { id: 'NOVA', description: { ja: 'ノヴァ・ロボティクス', en: 'Nova Robotics' }, kind: { ja: '株式型 · 9:00–15:30', en: 'equity-style · 9:00–15:30' }, calendar: 'tse', price: 842.5, precision: 1, vol: 0.62, volume: 64_000, seed: 314 },
];

/**
 * A sample data feed (synthetic data). The chart itself knows nothing about this class.
 * To use real data, provide an object of the same shape:
 *
 *   symbols                          list of symbols [{ id, description, precision }]
 *   timeframes(symbolId)             timeframe ids available for that symbol
 *   async history(symbolId, tfId)    returns a BarData
 *   subscribe(symbolId, tfId, onBar) live updates via onBar(bar, isNew); returns an unsubscribe function
 *
 * Three more are optional:
 *   async older(symbolId, tfId, before, count)   bars older than `before`, loaded as the user scrolls back
 *   replaySources(symbolId, tfId)                the finest data there is, for replaying tick by tick
 *   orderFlow(symbolId)                          trades with their aggressor side and the order book over time,
 *                                                for the footprint and liquidity heatmap ({ trades, book, tickSize })
 */
export class DemoFeed {
  /**
   * @param {object} [opts]
   * @param {number|object} [opts.utcOffset] time zone used to cut daily and longer bars: a fixed offset (ms) or a TimeZone
   * @param {number} [opts.ticks]     approximate number of ticks to synthesize
   * @param {number} [opts.fineDays]  how many recent days are kept as 1-minute bars
   * @param {number} [opts.page]      serve the history in pages: `history()` returns only the latest `page` bars and
   *   `older()` the ones before (0, the default, returns everything at once)
   * @param {number} [opts.flowHours] how many of the last hours of trading `orderFlow()` serves with the trades' side
   * @param {number} [opts.bookHours] how many of the last hours of trading it synthesizes a book for
   * @param {number} [opts.bookInterval] ms between book snapshots
   */
  constructor({ utcOffset = 0, ticks = 1_200_000, fineDays = 60, page = 0, flowHours = 8, bookHours = 2, bookInterval = 1000 } = {}) {
    this.utcOffset = utcOffset;
    this.flowHours = flowHours;
    this.bookHours = bookHours;
    this.bookInterval = bookInterval;
    this.page = Math.max(0, Math.floor(page) || 0);
    this.tickTarget = ticks;
    this.fineDays = fineDays;
    this.speed = 20;
    this.symbols = DEMO_SYMBOLS.map((s) => ({ ...s }));
    this.#states = new Map();
  }

  #states;

  symbol(id) {
    return this.symbols.find((s) => s.id === id);
  }

  /** Add static data (e.g. loaded from a CSV) as a symbol. */
  addStatic(id, data, { description = 'imported data', precision = 2 } = {}) {
    this.symbols = this.symbols.filter((s) => s.id !== id);
    this.symbols.push({ id, description, kind: 'CSV', precision, static: true });
    this.#states.set(id, { static: true, base: data });
    return this.symbol(id);
  }

  timeframes(symbolId) {
    const st = this.#states.get(symbolId);
    if (st?.static) {
      const step = st.base.interval;
      return TIMEFRAMES.filter((tf) => tf.ms && tf.ms >= step * 0.99).map((tf) => tf.id);
    }
    return TIMEFRAMES.map((tf) => tf.id);
  }

  #state(symbolId) {
    let st = this.#states.get(symbolId);
    if (st) return st;
    const sym = this.symbol(symbolId);
    if (!sym) throw new Error(t('Unknown symbol: {id}', { id: symbolId }));
    const sim = new MarketSim(sym);
    const cal = sim.cal;
    const end = Math.floor(Date.now() / 1000) * 1000;
    // Build hourly bars from the fixed start, then split only the recent part into 1-minute bars. The older part is identical on every load.
    const coarse = generateHistory(sim, { start: EPOCH, end });
    const from = Math.max(0, coarse.lowerBound(end - this.fineDays * DAY));
    const n = coarse.length;
    const lastStart = coarse.lastTime;
    const simTime = Math.min(end, cal.session(lastStart)[1], lastStart + HOUR);
    const spanOf = (i) => (i === n - 1 ? simTime : Math.min(coarse.time[i] + HOUR, cal.session(coarse.time[i])[1])) - coarse.time[i];
    const fine = expandBars(sim, sym.seed, coarse, from, spanOf);
    st = { sym, sim, coarse, fine, fineFrom: from, ticks: null, tickFrom: 0, simTime, carry: 0 };
    this.#states.set(symbolId, st);
    return st;
  }

  #ticks(st) {
    if (!st.ticks) {
      const perBar = 600;
      const from = Math.max(0, st.fine.length - Math.ceil(this.tickTarget / perBar));
      st.tickFrom = from;
      st.ticks = synthesizeTicks(st.sim, st.sym.seed, st.fine, from, st.simTime, perBar);
    }
    return st.ticks;
  }

  /** Return the history (with `page` set, its latest page; `older()` has the rest). */
  async history(symbolId, tfId) {
    const all = this.#history(symbolId, tfId);
    if (!this.page || all.length <= this.page) return all;
    this.#paged = { symbolId, tfId, all };
    return all.slice(all.length - this.page);
  }

  /**
   * Bars older than `before`, at most `count` of them (optional for a feed: the chart asks for them as the
   * user scrolls back, see `chart.setHistoryLoader`). An empty result means there are no more.
   */
  async older(symbolId, tfId, before, count) {
    if (!this.page) return new BarData(16);
    const p = this.#paged;
    const all = p && p.symbolId === symbolId && p.tfId === tfId ? p.all : (this.#paged = { symbolId, tfId, all: this.#history(symbolId, tfId) }).all;
    const end = all.lowerBound(before);
    return all.slice(Math.max(0, end - Math.max(1, count)), end);
  }

  #paged = null;

  #history(symbolId, tfId) {
    const tf = timeframeById.get(tfId);
    const st = this.#state(symbolId);
    if (st.static) return resample([st.base], tf, this.utcOffset);
    if (tf.ticks === 1) return this.#ticks(st).clone();
    if (tf.ticks) return aggregateTicks(this.#ticks(st), tf.ticks);
    if (tf.ms < MIN) return resample([this.#ticks(st)], tf, this.utcOffset);
    if (tf.ms < HOUR) return resample([st.fine], tf, this.utcOffset);
    return resample([st.coarse], tf, this.utcOffset);
  }

  /**
   * The finest data there is for replaying a timeframe, in time order and without overlap: hourly bars for the
   * old part, 1-minute bars after that, ticks for the most recent part (see Replay). Optional for a feed:
   * without it a replay shows the bars of `history()` one at a time.
   * @returns {BarData[]}
   */
  replaySources(symbolId, tfId) {
    const tf = timeframeById.get(tfId);
    const st = this.#state(symbolId);
    if (st.static) return [st.base];
    const ticks = this.#ticks(st);
    if (tf.ticks || tf.ms < MIN) return [ticks];
    const fine = st.fine.slice(0, st.tickFrom);
    if (tf.ms < HOUR) return [fine, ticks];
    return [st.coarse.slice(0, st.fineFrom), fine, ticks];
  }

  /**
   * Order flow (optional for a feed): the recent trades with the side that took the other's order, and the order
   * book over the last hours, for the footprint and liquidity heatmap. The live feed keeps appending to the same
   * tape and book, one snapshot a second of market time. Null for imported data.
   * @returns {{ trades: TradeTape, book: import('../orderflow/OrderBook.js').OrderBook, tickSize: number } | null}
   */
  orderFlow(symbolId) {
    const st = this.#state(symbolId);
    if (st.static) return null;
    if (!st.flow) {
      const ticks = this.#ticks(st);
      const sym = st.sym;
      // The last hours of trading (a market that is closed now still has its last session).
      const from = activeStart(ticks.time, ticks.length, this.flowHours * HOUR);
      const rule = new SideRule(sym.seed ^ 0x5eed, from > 0 ? ticks.close[from - 1] : NaN);
      const trades = new TradeTape(ticks.length - from + 4096);
      let total = 0;
      for (let i = from; i < ticks.length; i++) {
        trades.push(ticks.time[i], ticks.close[i], ticks.volume[i], rule.next(ticks.close[i], ticks.time[i]));
        total += ticks.volume[i];
      }
      const tickSize = 10 ** -sym.precision;
      const last = trades.length ? trades.price[trades.length - 1] : sym.price;
      const avg = trades.length ? total / trades.length : 1;
      const sim = new BookSim({ seed: sym.seed, step: levelStepFor(last, tickSize), depth: 40, size: avg * 6, precision: sym.precision });
      const book = synthesizeBook(sim, trades, activeStart(trades.time, trades.length, this.bookHours * HOUR), this.bookInterval, st.sim.cal);
      const nextBook = book.length ? book.lastTime + this.bookInterval : Math.ceil(st.simTime / this.bookInterval) * this.bookInterval;
      st.flow = { trades, book, tickSize, rule, sim, nextBook };
    }
    const { trades, book, tickSize } = st.flow;
    return { trades, book, tickSize };
  }

  /** Number of ticks held (0 if none have been synthesized yet). */
  tickCount(symbolId) {
    return this.#states.get(symbolId)?.ticks?.length ?? 0;
  }

  /**
   * Start the live feed: simulated trades are aggregated into the requested timeframe and delivered.
   * Simulation time runs `speed` times faster than real time (closed hours are skipped to the next open).
   *
   * Prices are advanced by a single timer per symbol, shared by all subscribers
   * (several widgets watching one symbol never double its speed or see different prices).
   * @param {(bar: object, isNew: boolean) => void} onBar
   * @param {BarData} history the history currently shown (used to continue the aggregation)
   * @returns {() => void} unsubscribe function
   */
  subscribe(symbolId, tfId, onBar, history) {
    const st = this.#state(symbolId);
    if (st.static) return () => {};
    const tf = timeframeById.get(tfId);
    const n = history.length;
    const filled = tf.ticks ? (this.#ticks(st).length % tf.ticks || (n ? tf.ticks : 0)) : 0;
    const sub = { agg: new Aggregator(tf, this.utcOffset, n ? history.bar(n - 1) : null, filled), onBar };
    st.subs ??= new Set();
    st.subs.add(sub);
    if (!st.timer) {
      let last = performance.now();
      st.timer = setInterval(() => {
        const now = performance.now();
        const real = Math.min(250, now - last);
        last = now;
        this.#pump(st, real * this.speed);
      }, 50);
    }
    return () => {
      st.subs.delete(sub);
      if (!st.subs.size && st.timer) {
        clearInterval(st.timer);
        st.timer = null;
      }
    };
  }

  /** Advance simulation time by simDt and emit the ticks in between. */
  #pump(st, simDt) {
    const { sim, fine } = st;
    const rate = 7 / 1000; // average ticks per millisecond of simulation time
    const expected = (st.carry + simDt) * rate;
    let count = Math.floor(expected);
    if (sim.rand() < expected - count) count++;
    if (count === 0) {
      st.carry += simDt;
      return;
    }
    count = Math.min(count, 12);
    const span = st.carry + simDt;
    st.carry = 0;
    const dt = span / count;
    for (let k = 0; k < count; k++) {
      // If the market has closed, jump to the next open.
      const t = st.simTime + dt;
      const [open] = sim.cal.session(t);
      const opening = t < open;
      st.simTime = opening ? open : t;
      if (opening) sim.gap();
      const r = sim.step(st.simTime, dt);
      const price = sim.price;
      const size = sim.roundSize(sim.size(st.simTime, dt, Math.abs(r)) * (0.4 + 1.2 * sim.rand()));
      const time = Math.floor(st.simTime);

      if (st.ticks) st.ticks.push(time, price, price, price, price, size);
      const flow = st.flow;
      if (flow) {
        // The book as it stood before this trade, once a second; after a closed market, from the open on.
        const iv = this.bookInterval;
        if (time - flow.nextBook > 60_000) flow.nextBook = Math.ceil(time / iv) * iv;
        const n = flow.trades.length;
        while (flow.nextBook <= time && n) {
          flow.sim.record(flow.book, flow.nextBook, flow.trades.price[n - 1], flow.trades.side[n - 1]);
          flow.nextBook += iv;
        }
        flow.trades.push(time, price, size, flow.rule.next(price, time));
      }
      // Apply to both the 1-minute and the hourly bars (so the live part is still there after a timeframe switch).
      for (const [store, step] of [[fine, MIN], [st.coarse, HOUR]]) {
        const bucket = Math.floor(time / step) * step;
        const i = store.length - 1;
        if (i < 0 || bucket > store.time[i]) store.push(bucket, price, price, price, price, size);
        else store.setLast(store.open[i], Math.max(store.high[i], price), Math.min(store.low[i], price), price, store.volume[i] + size);
      }

      for (const sub of [...st.subs]) {
        const { bar, isNew } = sub.agg.add(time, price, size);
        sub.onBar(bar, isNew);
      }
    }
  }
}
