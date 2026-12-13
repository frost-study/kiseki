import { feedRows } from './Backtest.js';
import { Broker } from './Broker.js';
import { summarize } from './stats.js';

/**
 * Trading by hand on a replay: a simulated account (a Broker) that sees exactly the rows a Replay has let
 * happen, and takes orders at the moment the replay stands at.
 *
 *   const replay = new Replay({ sources: [ticks], timeframe: '5m' });
 *   const practice = new Practice(replay, { capital: 100_000 });
 *   replay.seek(time);  practice.sync();          // after every move of the replay, in either direction
 *   practice.submit({ side: 'buy', qty: 10 });     // fills on the first row after this moment
 *   replay.stepBar();   practice.sync();           // … which has now happened
 *   practice.setStop(98.5);
 *   practice.broker.position;  practice.report();
 *
 * Two things always hold, and the tests check them:
 *   no look-ahead   an order fills on a row that came after it was given, never on one already seen
 *   path-free       the account at a moment depends only on what was done before that moment. Stepping the
 *                   replay back takes back what was done from that moment on (going back to the very moment an
 *                   order was given takes the order back too: that is how a slip is undone), and moving to a
 *                   moment by any path (playing, seeking, stepping back and forth) leaves the same account
 *
 * The second is kept the simple way: what was done is a list of actions, each with the number of source rows
 * that had happened when it was taken. Moving forward feeds the new rows to the broker. Moving back drops the
 * later actions and rebuilds the broker from where the session began, which costs the rows in between.
 *
 * The equity curve of the report is path-free too: one point at the end of every stretch of `grid` ms (the
 * length of a bar when the session began) that has rows, whatever steps the replay took to get past it.
 *
 * It has no clock and touches no DOM; the chart widget's practice bar drives one (src/widgets/paper.js).
 */
export class Practice {
  /**
   * @param {import('../replay/Replay.js').Replay} replay
   * @param {object} [options] the Broker's options: capital, commission, fee, slippage, tickSize, allowShort
   */
  constructor(replay, options = {}) {
    this.broker = new Broker(options);
    this.#replay = replay;
    this.#grid = replay.barMs > 0 && Number.isFinite(replay.barMs) ? replay.barMs : 60_000;
  }

  #replay;
  /** What was done: { time, pos, kind: 'order' | 'stop' | 'target' | 'cancel', value }, oldest first. */
  #log = [];
  /** Source rows the broker has seen (-1: not in step with the replay yet). */
  #fed = -1;
  /** Where the session began: the broker has seen the rows from just before it. */
  #origin = -1;
  /** The equity at the end of every stretch of #grid ms, and the stretch the broker is in. */
  #grid;
  #curve = { time: [], value: [] };
  #bucket = NaN;

  get replay() {
    return this.#replay;
  }

  /** The actions taken so far (copies). */
  get actions() {
    return this.#log.map((a) => ({ ...a }));
  }

  /**
   * Carry on with another replay of the same market (the timeframe changed, so the rows may be other rows):
   * the actions keep their times and the account is rebuilt on the new rows at the next `sync()`. Move the
   * new replay to the moment first: what was done is taken to have been done by then.
   */
  attach(replay) {
    const before = this.#replay.sources;
    this.#replay = replay;
    const now = replay.position;
    // The same rows (only the bars are cut differently): every action stays on its row. Other rows: each action
    // goes after the rows up to its time. Either way, everything in the log was done before now.
    const same = before.length === replay.sources.length && before.every((source, k) => source === replay.sources[k]);
    for (const action of this.#log) action.pos = Math.min(same ? action.pos : replay.positionAt(action.time), now);
    if (this.#origin >= 0) this.#origin = Math.min(this.#origin, now, this.#log.length ? this.#log[0].pos : now);
    this.#fed = -1;
  }

  /** Let the broker see the rows [p0, p1), noting the equity whenever a stretch of the grid ends. */
  #feed(p0, p1) {
    const replay = this.#replay;
    const broker = this.broker;
    const grid = this.#grid;
    const curve = this.#curve;
    let a = p0;
    while (a < p1) {
      const bucket = Math.floor(replay.timeAt(a) / grid);
      if (bucket !== this.#bucket) {
        if (this.#bucket === this.#bucket) {
          curve.time.push(broker.time);
          curve.value.push(broker.equity);
        }
        this.#bucket = bucket;
      }
      const b = Math.max(a + 1, Math.min(p1, replay.lowerBound((bucket + 1) * grid)));
      feedRows(replay, broker, a, b);
      a = b;
    }
  }

  #apply(action) {
    const broker = this.broker;
    if (action.kind === 'order') broker.submit(action.value);
    else if (action.kind === 'stop') broker.setStop(action.value);
    else if (action.kind === 'target') broker.setTarget(action.value);
    else if (action.kind === 'cancel') broker.cancelAll();
  }

  /** The account from nothing, by the log. `undo`: the replay moved back, so what was done from `position` on is dropped. */
  #rebuild(position, undo) {
    const broker = this.broker;
    if (undo) this.#log = this.#log.filter((a) => a.pos < position);
    this.#origin = this.#origin < 0 ? position : Math.min(this.#origin, position);
    broker.reset();
    this.#curve = { time: [], value: [] };
    this.#bucket = NaN;
    // One row from before the session, so the account knows the price it starts at.
    let at = Math.max(0, this.#origin - 1);
    for (const action of this.#log) {
      this.#feed(at, action.pos);
      at = Math.max(at, action.pos);
      this.#apply(action);
    }
    this.#feed(at, position);
    this.#fed = position;
  }

  /**
   * Bring the account in step with the replay. Call it after every move of the replay.
   * @returns {boolean} whether the account was rebuilt (the replay had moved back)
   */
  sync() {
    const replay = this.#replay;
    const position = replay.position;
    let rebuilt = false;
    if (this.#fed < 0 || position < this.#fed) {
      this.#rebuild(position, this.#fed >= 0);
      rebuilt = true;
    } else if (position > this.#fed) {
      this.#feed(this.#fed, position);
      this.#fed = position;
    }
    return rebuilt;
  }

  #act(kind, value) {
    this.sync();
    const action = { time: this.#replay.time, pos: this.#replay.position, kind, value };
    this.#log.push(action);
    this.#apply(action);
  }

  /** Give an order now (see Broker.submit). It fills on a row that has not happened yet. */
  submit(order) {
    this.#act('order', { ...order });
  }

  /** Buy `qty` at the next price. */
  buy(qty) {
    this.submit({ side: 'buy', qty, type: 'market' });
  }

  /** Sell `qty` at the next price. */
  sell(qty) {
    this.submit({ side: 'sell', qty, type: 'market' });
  }

  /** Close the whole position at the next price. @returns {boolean} false when there is none */
  close() {
    this.sync();
    const { qty } = this.broker.position;
    if (!qty) return false;
    this.submit({ side: qty > 0 ? 'sell' : 'buy', qty: Math.abs(qty), type: 'market', reduceOnly: true });
    return true;
  }

  /** Put the position's protective stop at `price`, or remove it with null. */
  setStop(price) {
    this.#act('stop', price ?? null);
  }

  /** Put the position's target at `price`, or remove it with null. */
  setTarget(price) {
    this.#act('target', price ?? null);
  }

  /** Cancel the orders that are still waiting. */
  cancelAll() {
    this.#act('cancel', null);
  }

  /** The session so far: `{ trades, equity: { time, value, length }, stats }` (stats as `summarize()` gives them). */
  report() {
    this.sync();
    const broker = this.broker;
    const curve = this.#curve;
    // The stretches that have ended, then the account as it stands now.
    const now = broker.time === broker.time ? 1 : 0;
    const n = curve.time.length + now;
    const equity = { time: new Float64Array(n), value: new Float64Array(n), length: n };
    equity.time.set(curve.time);
    equity.value.set(curve.value);
    if (now) {
      equity.time[n - 1] = broker.time;
      equity.value[n - 1] = broker.equity;
    }
    const trades = broker.trades;
    return { trades, equity, stats: summarize({ trades, equity, capital: this.broker.capital }) };
  }
}
