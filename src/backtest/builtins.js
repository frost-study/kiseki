import { strategies } from '../core/Registry.js';
import '../indicators/builtins.js';

/**
 * Built-in strategies. They are registered through the same API as any strategy of your own (see Backtest.js),
 * and are kept small on purpose: each reads as an example of how a strategy is written.
 *
 * Things they all rely on:
 *   - onBar runs once a bar has closed; ctx.i is that bar, and nothing after it exists yet.
 *   - An order fills on the prices after that bar, so a market order decided at the close fills at the next
 *     price, not at the close the decision was made on.
 *   - An indicator's arrays are read through the object ctx.indicator returned (`ma.value[i]`), every time.
 */

strategies.register({
  id: 'ma-cross',
  name: 'MA cross',
  title: 'Moving average crossover',
  description: 'Buys when the fast average crosses above the slow one and sells when it crosses back',
  inputs: {
    average: { type: 'select', label: 'Average', default: 'sma', options: [['sma', 'Simple'], ['ema', 'Exponential']] },
    fast: { type: 'int', label: 'Fast length', default: 20, min: 1, max: 2000 },
    slow: { type: 'int', label: 'Slow length', default: 50, min: 1, max: 2000 },
    shorts: { type: 'bool', label: 'Also sell short', default: false },
  },
  init(ctx) {
    const { average, fast, slow } = ctx.inputs;
    ctx.state.fast = ctx.indicator(average, { length: fast });
    ctx.state.slow = ctx.indicator(average, { length: slow });
  },
  onBar(ctx) {
    const { fast, slow } = ctx.state;
    const i = ctx.i;
    if (i < 1) return;
    const f = fast.value[i];
    const s = slow.value[i];
    const fp = fast.value[i - 1];
    const sp = slow.value[i - 1];
    if (!(f === f && s === s && fp === fp && sp === sp)) return; // still warming up
    const qty = ctx.position.qty;
    if (fp <= sp && f > s) {
      // buy() while short covers the short and goes long in one order.
      if (qty <= 0) ctx.buy({ tag: 'Cross up' });
    } else if (fp >= sp && f < s) {
      if (ctx.inputs.shorts) {
        if (qty >= 0) ctx.sell({ tag: 'Cross down' });
      } else if (qty > 0) ctx.exit({ tag: 'Cross down' });
    }
  },
});

strategies.register({
  id: 'breakout',
  name: 'Breakout',
  title: 'Channel breakout',
  description: 'Buys a close above the highest high of the previous bars and exits on a close below the lowest low',
  inputs: {
    entry: { type: 'int', label: 'Entry channel', default: 20, min: 1, max: 2000 },
    exit: { type: 'int', label: 'Exit channel', default: 10, min: 1, max: 2000 },
  },
  onBar(ctx) {
    const { entry, exit } = ctx.inputs;
    const { high, low } = ctx.data;
    const i = ctx.i;
    // The channels are made of the bars before this one (i − n … i − 1): a channel that included bar i could
    // never be closed above, and would be a peek at the bar being judged.
    if (ctx.position.qty <= 0) {
      if (i < entry) return;
      let top = -Infinity;
      for (let j = i - entry; j < i; j++) if (high[j] > top) top = high[j];
      if (ctx.close > top) ctx.buy({ tag: 'Breakout' });
    } else {
      if (i < exit) return;
      let bottom = Infinity;
      for (let j = i - exit; j < i; j++) if (low[j] < bottom) bottom = low[j];
      if (ctx.close < bottom) ctx.exit({ tag: 'Breakdown' });
    }
  },
});

strategies.register({
  id: 'rsi-reversion',
  name: 'RSI reversion',
  title: 'RSI mean reversion',
  description: 'Buys when the RSI climbs back above a low level and sells when it rises above a high one, with an optional ATR stop',
  inputs: {
    length: { type: 'int', label: 'RSI length', default: 14, min: 1, max: 2000 },
    lower: { type: 'float', label: 'Buy level', default: 30, min: 0, max: 100 },
    upper: { type: 'float', label: 'Sell level', default: 70, min: 0, max: 100 },
    stop: { type: 'float', label: 'Stop (× ATR, 0: none)', default: 2, min: 0, max: 100 },
    atrLength: { type: 'int', label: 'ATR length', default: 14, min: 1, max: 2000 },
  },
  init(ctx) {
    ctx.state.rsi = ctx.indicator('rsi', { length: ctx.inputs.length });
    ctx.state.atr = ctx.indicator('atr', { length: ctx.inputs.atrLength });
  },
  onBar(ctx) {
    const { rsi, atr } = ctx.state;
    const { lower, upper, stop } = ctx.inputs;
    const i = ctx.i;
    if (i < 1) return;
    const r = rsi.value[i];
    const rp = rsi.value[i - 1];
    if (ctx.position.qty > 0) {
      if (r > upper) ctx.exit({ tag: 'RSI high' });
      return;
    }
    if (rp < lower && r >= lower) {
      // The stop travels with the entry: a distance fixed now, measured from the price the entry really fills at,
      // and guarding the position from that fill on.
      const risk = stop * atr.value[i];
      ctx.buy({ tag: 'RSI up', attach: { stop: risk > 0 ? { distance: risk } : null } });
    }
  },
});
