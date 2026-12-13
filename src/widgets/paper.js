import { Practice } from '../backtest/Practice.js';
import { formatPercent } from '../core/format.js';
import { t } from '../core/i18n.js';
import { ICON, h, svg } from './dom.js';
import { money } from './report.js';

/**
 * The practice bar of the full chart widget: buy, sell and place a stop or a target while a replay plays the
 * past forward, against a simulated account.
 *
 * The account and its rules live in src/backtest/Practice.js: an order fills on the first price after it was
 * given, and stepping the replay back takes back what was done after that moment. This module is the part
 * with a DOM: it fills `bar` with the controls, keeps the stop, the target and the average cost as price
 * lines on the chart (the first two can be dragged), and hands the trades to `showTrades` for the markers.
 */

/** A round quantity worth about `share` of the capital at this price (1, 2, 5 × a power of ten). */
export function roundQuantity(capital, price, share = 0.5) {
  const raw = (capital * share) / price;
  if (!(raw > 0) || !Number.isFinite(raw)) return 1;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const lead = raw / pow;
  return +((lead >= 5 ? 5 : lead >= 2 ? 2 : 1) * pow).toPrecision(1);
}

/**
 * @param {object} env
 * @param {import('../core/Chart.js').Chart} env.chart
 * @param {HTMLElement} env.bar the row of controls under the replay bar
 * @param {() => { capital: number, commission: number, slippage: number, tickSize: number }} env.account
 * @param {(list: object[] | null) => void} env.showTrades put these trades on the chart, or take them off again
 * @param {(report: object) => void} env.onChange called after anything about the account changed (fills, a step back)
 * @param {() => void} env.onReport the Report button
 */
export function createPaperTrading({ chart, bar, account, showTrades, onChange, onReport, toast }) {
  let player = null;
  /** The session: a Practice on the player's replay (null while there is none). */
  let session = null;
  let broker = null;
  let fills = -1;
  let qty = 1;
  const lines = { avg: null, stop: null, target: null };
  let dragging = null;
  const els = {};

  const active = () => !!player && !!session;
  const format = (v) => chart.main.format(v);

  /** The replay moved: let the account see the rows that happened (or have it rebuilt after a move back). */
  function sync() {
    if (!active()) return;
    if (session.sync()) fills = -1;
    reflect();
  }

  function act(kind, value) {
    if (!active()) return;
    if (kind === 'order') session.submit(value);
    else if (kind === 'stop') session.setStop(value);
    else if (kind === 'target') session.setTarget(value);
    reflect();
  }

  /* ───────────── On the chart and in the bar ───────────── */

  function setLine(key, price, options) {
    const line = lines[key];
    if (!(price === price) || price === null) {
      if (line) chart.removePriceLine(line);
      lines[key] = null;
      return;
    }
    if (!line) lines[key] = chart.addPriceLine({ price, box: true, autoscale: 'near', ...options });
    else if (dragging !== line) chart.updatePriceLine(line, { price, title: options.title });
  }

  /** Bring the markers, the lines and the figures in line with the account. */
  function reflect() {
    if (!active()) return;
    const { qty: held, avgPrice, side } = broker.position;
    if (broker.fills.length !== fills) {
      fills = broker.fills.length;
      showTrades(broker.trades);
      onChange();
    }
    const flat = side === 'flat';
    const open = broker.unrealized;
    setLine('avg', flat ? NaN : avgPrice, { title: flat ? '' : `${side === 'long' ? t('Long') : t('Short')} ${Math.abs(held)} · ${money(open, true)}`, color: 'accent', dash: [2, 3] });
    setLine('stop', broker.stop ?? NaN, { title: t('Stop'), color: 'down', draggable: true });
    setLine('target', broker.target ?? NaN, { title: t('Target'), color: 'up', draggable: true });
    if (!els.position) return;
    const total = broker.equity - broker.capital;
    const waiting = broker.orders.length;
    els.position.textContent = flat ? t('Flat') : `${side === 'long' ? t('Long') : t('Short')} ${Math.abs(held)} @ ${format(avgPrice)}`;
    els.pnl.textContent = `${money(total, true)} (${formatPercent((total / broker.capital) * 100)})`;
    els.pnl.className = `pnl ${total > 0 ? 'up' : total < 0 ? 'down' : ''}`;
    els.note.textContent = waiting ? t('{n} waiting for the next price', { n: waiting }) : '';
    els.close.disabled = flat;
    els.stop.disabled = els.target.disabled = flat;
    for (const key of ['stop', 'target']) {
      const on = broker[key] != null;
      els[key].classList.toggle('on', on);
      els[key].setAttribute('aria-pressed', String(on));
    }
  }

  /** A first distance for a stop or a target: twice the average range of the last bars. */
  function reach() {
    const d = chart.data;
    const n = d.length;
    let sum = 0;
    let k = 0;
    for (let i = Math.max(0, n - 14); i < n; i++, k++) sum += d.high[i] - d.low[i];
    const last = n ? d.close[n - 1] : 0;
    const tick = 10 ** -chart.main.precision;
    return Math.max(tick, k && sum > 0 ? (2 * sum) / k : last * 0.01);
  }

  function toggleLevel(key) {
    if (!active() || broker.position.side === 'flat') return;
    if (broker[key] != null) return act(key, null);
    const dir = broker.position.qty > 0 ? 1 : -1;
    const price = broker.last + (key === 'stop' ? -dir : dir) * reach();
    act(key, +price.toFixed(chart.main.precision));
  }

  function order(side) {
    if (!(qty > 0)) return toast(t('Enter a quantity above zero'));
    act('order', { side, qty, type: 'market' });
  }

  function render() {
    if (!active()) {
      bar.replaceChildren();
      for (const key of Object.keys(els)) delete els[key];
      return;
    }
    const input = h('input', { class: 'qty', type: 'number', min: 0, step: 'any', value: qty, 'aria-label': t('Quantity') });
    input.addEventListener('input', () => (qty = Number(input.value) || 0));
    els.position = h('span', { class: 'position' });
    els.pnl = h('span', { class: 'pnl' });
    els.note = h('span', { class: 'note hide-narrow' });
    els.close = h('button', { class: 'btn', title: t('Close the whole position at the next price'), onclick: () => act('order', { side: broker.position.qty > 0 ? 'sell' : 'buy', qty: Math.abs(broker.position.qty), type: 'market', reduceOnly: true }) }, t('Close position'));
    els.stop = h('button', { class: 'btn', 'aria-pressed': 'false', title: t('A stop on the position: drag its line on the chart'), onclick: () => toggleLevel('stop') }, t('Stop'));
    els.target = h('button', { class: 'btn', 'aria-pressed': 'false', title: t('A target for the position: drag its line on the chart'), onclick: () => toggleLevel('target') }, t('Target'));
    bar.replaceChildren(
      h('span', { class: 'label' }, t('Practice')),
      h('label', { class: 'hide-narrow' }, t('Qty')),
      input,
      h('button', { class: 'btn buy', title: t('Buy at the next price'), onclick: () => order('buy') }, t('Buy')),
      h('button', { class: 'btn sell', title: t('Sell at the next price'), onclick: () => order('sell') }, t('Sell')),
      els.close,
      h('div', { class: 'sep' }),
      els.stop,
      els.target,
      h('div', { class: 'sep' }),
      els.position,
      els.pnl,
      els.note,
      h('div', { class: 'spacer' }),
      h('button', { class: 'btn', title: t('The trades of this session and how they turned out'), html: `${svg(ICON.trades)}<span class="hide-narrow">${t('Report')}</span>`, onclick: onReport }),
    );
    reflect();
  }

  /* ───────────── Dragging the stop and the target ───────────── */

  // While a line is held it follows the hand, not the account. It is let go on any release, also one that ends
  // where it began (which changes nothing, so the chart reports no change).
  const release = () =>
    setTimeout(() => {
      if (!dragging) return;
      dragging = null;
      reflect();
    });
  const offDrag = chart.on('priceline:drag', ({ line }) => {
    if (line !== lines.stop && line !== lines.target) return;
    if (!dragging) for (const type of ['pointerup', 'pointercancel']) addEventListener(type, release, { once: true });
    dragging = line;
  });
  const offChange = chart.on('priceline:change', ({ line, price }) => {
    dragging = null;
    if (line === lines.stop) act('stop', price);
    else if (line === lines.target) act('target', price);
  });

  function clearChart() {
    for (const key of Object.keys(lines)) setLine(key, NaN, {});
    showTrades(null);
  }

  return {
    get active() {
      return active();
    },
    /** The simulated account while a session is on. */
    get broker() {
      return broker;
    },
    /**
     * Start trading on this player's replay, or carry the session over to a new player for the same moment
     * (the timeframe changed).
     */
    attach(next) {
      player = next;
      if (!session) {
        const a = account();
        session = new Practice(next.replay, { capital: a.capital, commission: a.commission, slippage: a.slippage, tickSize: a.tickSize });
        broker = session.broker;
        const d = chart.data;
        qty = roundQuantity(a.capital, d.length ? d.close[d.length - 1] : 1);
      } else session.attach(next.replay);
      session.sync();
      fills = -1;
      render();
    },
    /** End the session: the account is gone and the chart is as it was. */
    detach() {
      if (!session) return;
      clearChart();
      player = null;
      session = null;
      broker = null;
      render();
    },
    sync,
    render,
    // `attach`: a stop and a target set from the fill ({ stop, target }, see Broker.submit), so the position is never bare.
    buy: (amount = qty, attach = null) => act('order', { side: 'buy', qty: amount, type: 'market', ...(attach ? { attach } : {}) }),
    sell: (amount = qty, attach = null) => act('order', { side: 'sell', qty: amount, type: 'market', ...(attach ? { attach } : {}) }),
    close: () => active() && broker.position.side !== 'flat' && act('order', { side: broker.position.qty > 0 ? 'sell' : 'buy', qty: Math.abs(broker.position.qty), type: 'market', reduceOnly: true }),
    setStop: (price) => act('stop', price),
    setTarget: (price) => act('target', price),
    /** The session so far, in the shape the report panel shows: { title, stats, trades, equity }. */
    report() {
      return active() ? { title: t('Practice session'), ...session.report() } : null;
    },
    destroy() {
      offDrag();
      offChange();
    },
  };
}
