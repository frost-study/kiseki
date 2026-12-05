import { BarData } from '../core/BarData.js';
import { bucketStart, nextBucket, timeframeById } from '../data/timeframes.js';

/**
 * Replay: the bars of a timeframe as they were at any moment of the past, built from finer data.
 *
 * The finest data there is (ticks, or fine bars) is the source. A cursor says how many source rows have
 * happened so far; `data` holds the bars of the timeframe as they stood at that moment, so the last bar is
 * the one that was still forming, with the open, high, low, close and volume it had then.
 *
 *   const replay = new Replay({ sources: [minuteBars, ticks], timeframe: '15m', utcOffset });
 *   replay.seek(time);           // the past up to and including `time`
 *   replay.stepBar();            // on to the end of the bar that is forming
 *   replay.advanceTo(later, {    // every row up to `later`, reported bar by bar
 *     append: (bar) => …,        //   a new bar began
 *     update: (bar) => …,        //   the forming bar changed
 *   });
 *
 * `sources` is a list of BarData in time order that do not overlap (coarse old data first, fine recent data
 * last), the same shape `resample()` takes. `timeframe` is an entry of TIMEFRAMES or its id; without one
 * every source row is shown as a bar of its own.
 *
 * Three things always hold, and the tests check them:
 *   no look-ahead   `data` depends only on the rows before the cursor
 *   path-free       seeking to a row gives the same bars as stepping there, from either side
 *   exact at the end   with every row applied, `data` equals `resample(sources, timeframe)`
 *
 * A row counts as known from its own time on. With bars as a source the cursor is therefore exact to one
 * source bar; give ticks (or the finest bars there are) for the part that matters.
 *
 * The engine has no clock and touches no DOM; ReplayPlayer drives a Chart with it.
 */
export class Replay {
  /**
   * @param {object} opts
   * @param {BarData[]} opts.sources finest data, in time order, not overlapping
   * @param {object|string|null} [opts.timeframe] bars to build (an entry of TIMEFRAMES or its id); null shows the rows as they are
   * @param {number|object} [opts.utcOffset=0] time zone that daily and longer bars are cut by: a fixed offset (ms) or a TimeZone
   */
  constructor({ sources, timeframe = null, utcOffset = 0 }) {
    this.sources = (Array.isArray(sources) ? sources : [sources]).filter((s) => s && s.length);
    this.tf = typeof timeframe === 'string' ? (timeframeById.get(timeframe) ?? null) : timeframe;
    this.utcOffset = utcOffset;
    this.#offsets = [];
    let total = 0;
    for (const s of this.sources) {
      this.#offsets.push(total);
      total += s.length;
    }
    /** Number of source rows. */
    this.length = total;
    this.#ticks = this.tf?.ticks ?? 0;
    const aliased = this.#ticks === 1 || (!this.tf && this.sources.length > 0 && this.sources.every((s) => s.aliased));
    /** The bars as they stood at the cursor. One object for the life of the replay. */
    this.data = new BarData(256, { aliased });
    this.#own = {
      append: (b) => this.data.push(b.time, b.open, b.high, b.low, b.close, b.volume),
      update: (b) => this.data.setLast(b.open, b.high, b.low, b.close, b.volume),
    };
    /** Nominal length of one bar in ms (what a clock paces the playback by). */
    this.barMs = this.#nominal();
  }

  #offsets;
  #ticks;
  #own;
  #pos = 0;
  /** The bar that is forming (null before the first row and right after stepping back). */
  #bar = null;
  /** End of the forming bar's time bucket (time-based timeframes). */
  #bucketEnd = -Infinity;

  #nominal() {
    const tf = this.tf;
    if (tf?.ms) return tf.ms;
    const last = this.sources[this.sources.length - 1];
    const step = last ? last.interval : 60_000;
    return Math.max(1, step * (this.#ticks || 1));
  }

  /* ───────────── The cursor ───────────── */

  /** Source rows that have happened. */
  get position() {
    return this.#pos;
  }

  get done() {
    return this.#pos >= this.length;
  }

  /** Time of the last row that happened (NaN before the first). */
  get time() {
    return this.#pos > 0 ? this.timeAt(this.#pos - 1) : NaN;
  }

  /** Time of the next row (Infinity at the end): everything before it is known, nothing from it on. */
  get horizon() {
    return this.#pos < this.length ? this.timeAt(this.#pos) : Infinity;
  }

  get startTime() {
    return this.length ? this.timeAt(0) : NaN;
  }

  get endTime() {
    return this.length ? this.timeAt(this.length - 1) : NaN;
  }

  /** Time of source row g. */
  timeAt(g) {
    const { sources } = this;
    for (let s = sources.length - 1; s >= 0; s--) {
      if (g >= this.#offsets[s]) return sources[s].time[g - this.#offsets[s]];
    }
    return NaN;
  }

  /** Number of rows with a time before `time` (the position at which `time` is still to come). */
  lowerBound(time) {
    let lo = 0;
    let hi = this.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.timeAt(mid) < time) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Number of rows with a time at or before `time`. */
  positionAt(time) {
    let lo = 0;
    let hi = this.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.timeAt(mid) <= time) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /* ───────────── Moving ───────────── */

  /** Put the cursor after every row at or before `time`, in either direction. Writes into `data`. */
  seek(time) {
    return this.seekTo(time !== time ? 0 : this.positionAt(time));
  }

  /** Put the cursor after `position` rows, in either direction. Writes into `data`. */
  seekTo(position) {
    const p = Math.max(0, Math.min(this.length, Math.round(position) || 0));
    if (p < this.#pos) this.#rewind(p);
    this.#apply(p, this.#own);
    return this;
  }

  /**
   * Let every row at or before `time` happen (forward only). Each bar that changed is reported once:
   * `sink.append(bar)` for a new one, `sink.update(bar)` for the one that was already forming. Without a
   * sink the bars are written into `data`; a sink is expected to do the same (a Chart whose data is `data`
   * does, through its own `append` / `update`).
   * @returns {number} rows applied
   */
  advanceTo(time, sink = this.#own) {
    return this.#apply(this.positionAt(time), sink);
  }

  /** Let `rows` more rows happen (forward only). */
  step(rows = 1, sink = this.#own) {
    return this.#apply(Math.min(this.length, this.#pos + Math.max(0, Math.floor(rows))), sink);
  }

  /**
   * On to the end of the forming bar; when that bar is already complete, the whole next bar.
   * @returns {number} rows applied
   */
  stepBar(sink = this.#own) {
    return this.#apply(this.barEnd(), sink);
  }

  /** Back to the end of the previous bar: the forming bar is dropped (when it is complete, the last bar is). */
  stepBarBack() {
    return this.seekTo(this.barStart());
  }

  /** The position at which the forming bar (or, when it is complete, the next bar) ends. */
  barEnd() {
    const p = this.#pos;
    if (p >= this.length) return this.length;
    const N = this.#ticks;
    if (N) return Math.min(this.length, (Math.floor(p / N) + 1) * N);
    if (!this.tf) return p + 1;
    const next = this.timeAt(p);
    const end = p > 0 && next < this.#bucketEnd ? this.#bucketEnd : this.#nextBucket(bucketStart(next, this.tf, this.utcOffset));
    return Math.max(p + 1, this.lowerBound(end));
  }

  /** The position at which the bar holding the last row began (the end of the bar before it). */
  barStart() {
    const p = this.#pos;
    if (p <= 0) return 0;
    const N = this.#ticks;
    if (N) return (Math.ceil(p / N) - 1) * N;
    if (!this.tf) return p - 1;
    return Math.min(p - 1, this.lowerBound(bucketStart(this.timeAt(p - 1), this.tf, this.utcOffset)));
  }

  #nextBucket(start) {
    return nextBucket(start, this.tf, this.utcOffset);
  }

  /** Step back: keep the bars that were complete before row p and forget the rest. */
  #rewind(p) {
    const N = this.#ticks;
    let keep;
    let start;
    if (p <= 0) {
      keep = 0;
      start = 0;
    } else if (N) {
      keep = Math.floor((p - 1) / N);
      start = keep * N;
    } else if (!this.tf) {
      keep = p;
      start = p;
    } else {
      const bucket = bucketStart(this.timeAt(p - 1), this.tf, this.utcOffset);
      start = Math.min(p - 1, this.lowerBound(bucket));
      keep = this.data.lowerBound(bucket);
    }
    this.data.truncate(keep);
    this.#pos = start;
    this.#bar = null;
    this.#bucketEnd = -Infinity;
  }

  /** Apply rows [pos, to). The one place bars are formed, so every path gives the same bars. */
  #apply(to, sink) {
    let g = this.#pos;
    if (!(to > g)) return 0;
    const tf = this.tf;
    const N = this.#ticks;
    const timed = !!tf && !N;
    const offset = this.utcOffset;
    let bar = this.#bar;
    let fresh = false;
    let dirty = false;
    const flush = () => {
      if (dirty) (fresh ? sink.append : sink.update).call(sink, { ...bar });
    };
    for (let s = 0; s < this.sources.length && g < to; s++) {
      const src = this.sources[s];
      const base = this.#offsets[s];
      if (g >= base + src.length) continue;
      const { time, open, high, low, close, volume } = src;
      const end = Math.min(src.length, to - base);
      for (let i = g - base; i < end; i++, g++) {
        const t = time[i];
        if (!bar || (N ? g % N === 0 : timed ? !(t < this.#bucketEnd) : true)) {
          flush();
          let start = t;
          if (timed) {
            start = bucketStart(t, tf, offset);
            this.#bucketEnd = this.#nextBucket(start);
          }
          bar = { time: start, open: open[i], high: high[i], low: low[i], close: close[i], volume: volume[i] };
          fresh = true;
        } else {
          if (high[i] > bar.high) bar.high = high[i];
          if (low[i] < bar.low) bar.low = low[i];
          bar.close = close[i];
          bar.volume += volume[i];
        }
        dirty = true;
      }
    }
    flush();
    this.#bar = bar;
    const applied = to - this.#pos;
    this.#pos = to;
    return applied;
  }
}

/**
 * What of a list of trades (see normalizeTrades) had happened before `horizon`: later fills are left out and
 * a round trip whose exit is still to come is returned as an open one. For hosts that keep their own list;
 * `chart.trades.until` does the same for the markers.
 */
export function tradesBefore(list, horizon) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || typeof item !== 'object') continue;
    if (item.entry) {
      if (!(item.entry.time < horizon)) continue;
      if (item.exit && !(item.exit.time < horizon)) {
        const { exit: _later, ...open } = item;
        out.push(open);
      } else out.push(item);
    } else if (item.time < horizon) out.push(item);
  }
  return out;
}
