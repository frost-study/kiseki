import { EventEmitter } from '../core/EventEmitter.js';
import { Replay } from './Replay.js';

/**
 * Plays a Replay on a Chart.
 *
 *   const player = new ReplayPlayer(chart, { sources: [minuteBars, ticks], timeframe: '15m' });
 *   player.seek(time);        // the chart now ends at `time`; the last bar is as it stood then
 *   player.play();            // `speed` bars a second, tick by tick; closed hours are not waited for
 *   player.stepBar();         // or by hand: step(rows), stepBar(), stepBarBack()
 *   player.stop();            // the chart gets back what it showed before
 *
 * While it plays, the chart is fed exactly the way a live feed feeds it (`append` for a new bar, `update` for
 * the forming one), so indicators are calculated incrementally and everything drawn on the chart keeps
 * working. `chart.trades` and `chart.markers` are cut at the replay's horizon: a fill appears when its time
 * comes, and a round trip stays an open position until its exit happens. So is `chart.orderflow`: the footprint of
 * the forming bar holds only the trades that had happened, and the book is the one that stood at the moment.
 *
 * Events: 'time' ({ time, position, length }) after every move · 'state' (playing) · 'end'
 */
export class ReplayPlayer extends EventEmitter {
  /**
   * @param {import('../core/Chart.js').Chart} chart
   * @param {object} opts
   * @param {import('../core/BarData.js').BarData[]} opts.sources finest data, in time order (see Replay)
   * @param {object|string|null} [opts.timeframe] bars to build; null replays the rows as they are
   * @param {number|object} [opts.utcOffset] time zone daily and longer bars are cut by; defaults to the chart's
   * @param {number} [opts.speed=1] bars per second while playing
   * @param {boolean} [opts.markers=true] cut chart.trades, chart.markers and chart.orderflow at the horizon
   */
  constructor(chart, { sources, timeframe = null, utcOffset = chart.zone ?? chart.utcOffset ?? 0, speed = 1, markers = true } = {}) {
    super();
    this.chart = chart;
    this.replay = new Replay({ sources, timeframe, utcOffset });
    /** Bars per second while playing. Can be changed at any time. */
    this.speed = speed;
    this.cutMarkers = markers;
    this.playing = false;
  }

  #before = null;
  #attached = false;
  #clock = NaN;
  #raf = 0;
  #last = 0;

  get time() {
    return this.replay.time;
  }

  get horizon() {
    return this.replay.horizon;
  }

  get position() {
    return this.replay.position;
  }

  get length() {
    return this.replay.length;
  }

  get done() {
    return this.replay.done;
  }

  /** Whether the chart is showing the replay. */
  get active() {
    return this.#attached;
  }

  /* ───────────── Moving ───────────── */

  /** Show the past up to and including `time`. */
  seek(time) {
    return this.seekTo(time !== time ? 0 : this.replay.positionAt(time));
  }

  /** Show the past up to `position` source rows. */
  seekTo(position) {
    const replay = this.replay;
    const p = Math.max(0, Math.min(replay.length, Math.round(position) || 0));
    if (this.#attached && this.chart.data === replay.data && p >= replay.position) {
      // Forward: the same path as playing, so nothing is recalculated from the start.
      this.#forward(() => replay.step(p - replay.position, this.chart));
      return this;
    }
    replay.seekTo(p);
    this.#attach();
    this.#moved();
    return this;
  }

  /** `rows` more source rows (ticks, when the source is ticks). */
  step(rows = 1) {
    this.#ensure();
    this.#forward(() => this.replay.step(rows, this.chart));
    return this;
  }

  /** On to the end of the forming bar, or the whole next bar when it is complete. */
  stepBar() {
    this.#ensure();
    this.#forward(() => this.replay.stepBar(this.chart));
    return this;
  }

  /** Back to the end of the previous bar. */
  stepBarBack() {
    return this.seekTo(this.replay.barStart());
  }

  #ensure() {
    if (!this.#attached || this.chart.data !== this.replay.data) this.seekTo(this.replay.position);
  }

  #forward(move) {
    move();
    this.#moved();
  }

  /** Hand the replay's bars to the chart, remembering what it showed. */
  #attach() {
    const chart = this.chart;
    if (!this.#attached) {
      this.#before = { data: chart.data, tradesUntil: chart.trades?.until, markersUntil: chart.markers?.until, flowUntil: chart.orderflow?.until };
      this.#attached = true;
    }
    chart.setData(this.replay.data, { keepZoom: true });
  }

  #moved() {
    const replay = this.replay;
    this.#clock = replay.time;
    this.#cut();
    this.emit('time', { time: replay.time, position: replay.position, length: replay.length });
    if (replay.done) this.#finish();
  }

  #cut() {
    if (!this.cutMarkers) return;
    const horizon = this.replay.horizon;
    if (this.chart.trades) this.chart.trades.until = horizon;
    if (this.chart.markers) this.chart.markers.until = horizon;
    if (this.chart.orderflow) this.chart.orderflow.until = horizon;
  }

  #finish() {
    if (this.playing) this.pause();
    this.emit('end');
  }

  /* ───────────── Playing ───────────── */

  play() {
    if (this.playing) return this;
    this.#ensure();
    if (this.replay.done) return this;
    this.playing = true;
    this.#clock = this.replay.time;
    this.#last = 0;
    this.#raf = requestAnimationFrame(this.#frame);
    this.emit('state', true);
    return this;
  }

  pause() {
    if (!this.playing) return this;
    this.playing = false;
    cancelAnimationFrame(this.#raf);
    this.#raf = 0;
    this.emit('state', false);
    return this;
  }

  toggle() {
    return this.playing ? this.pause() : this.play();
  }

  #frame = (now) => {
    if (!this.playing) return;
    // A hidden tab or a long task must not turn into one huge jump.
    const dt = this.#last ? Math.min(100, now - this.#last) : 0;
    this.#last = now;
    this.tick(dt);
    if (this.playing) this.#raf = requestAnimationFrame(this.#frame);
  };

  /**
   * Advance by `dt` ms of real time: `speed` bars' worth of source time per second. A lull longer than a bar
   * (a closed market, a weekend) takes one bar's time instead of being waited for.
   * Called from the animation frame while playing; public so a host (or a test) can drive the clock itself.
   * @returns {number} rows applied
   */
  tick(dt) {
    const replay = this.replay;
    this.#ensure();
    if (replay.done) return 0;
    const barMs = replay.barMs;
    let clock = this.#clock === this.#clock ? this.#clock : replay.startTime - barMs;
    clock += (Math.max(0, dt) * this.speed * barMs) / 1000;
    let applied = 0;
    for (;;) {
      const next = replay.horizon;
      if (next === Infinity) break;
      if (next <= clock) {
        applied += replay.advanceTo(clock, this.chart);
        continue;
      }
      const last = replay.position ? replay.time : replay.startTime - barMs;
      if (next - last > barMs && clock >= last + barMs) {
        clock = next + (clock - (last + barMs)); // skip the lull, keep what is left of this frame
        continue;
      }
      break;
    }
    if (applied) {
      this.#cut();
      this.emit('time', { time: replay.time, position: replay.position, length: replay.length });
    }
    this.#clock = clock;
    if (replay.done) this.#finish();
    return applied;
  }

  /* ───────────── Leaving ───────────── */

  /**
   * Leave the replay: markers are shown in full again and the chart gets back the data it showed before
   * (pass `restore: false` when the host is about to set data itself).
   */
  stop({ restore = true } = {}) {
    this.pause();
    if (!this.#attached) return;
    const chart = this.chart;
    const before = this.#before;
    this.#attached = false;
    this.#before = null;
    if (this.cutMarkers) {
      if (chart.trades) chart.trades.until = before.tradesUntil ?? Infinity;
      if (chart.markers) chart.markers.until = before.markersUntil ?? Infinity;
      if (chart.orderflow) chart.orderflow.until = before.flowUntil ?? Infinity;
    }
    if (restore && before.data) {
      // Keep looking at the moment the replay had reached.
      const ts = chart.timeScale;
      const at = chart.data.length ? ts.indexToTime(ts.rightIndex) : null;
      chart.setData(before.data, { keepZoom: true });
      if (at !== null) {
        ts.rightIndex = ts.timeToIndex(at);
        chart.invalidate();
      }
    }
    this.emit('stop');
  }
}
