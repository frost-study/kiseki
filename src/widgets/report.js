import * as format from '../core/format.js';
import { t } from '../core/i18n.js';
import { h } from './dom.js';

/**
 * How a list of round trips turned out, as the chart widget shows it under the chart: a row of figures and the
 * trades themselves. The strategy tester and the trading practice of a replay both end in one.
 *
 *   renderReport(element, { stats, trades }, { price: (v) => chart.main.format(v), zone: chart.zone, onPick: (trade) => … });
 *
 * `stats` is what `summarize()` returns and `trades` what a Broker keeps (src/backtest). Nothing here knows about
 * the chart: prices are formatted by `price`, and `onPick` is told which trade's row was chosen.
 */

/** The most rows the table builds; a longer list shows its latest ones and says so. */
export const MAX_ROWS = 400;
/** How a trade was closed, in words for the table (a market order shows the tag of the order instead, when it has one). */
const REASONS = { market: 'Market', limit: 'Limit', stop: 'Stop order', 'protective stop': 'Stop', target: 'Target' };

/** An amount of the account's money: no decimals once it is large enough not to need them. */
export function money(v, signed = false) {
  if (!Number.isFinite(v)) return '—';
  const digits = Math.abs(v) >= 1000 ? 0 : 2;
  return signed ? format.formatSigned(v, digits) : format.formatPrice(v, digits);
}

const ratio = (v) => (v === Infinity ? '∞' : Number.isFinite(v) ? v.toFixed(2) : '—');
const tone = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : '');

/** The figures of a result: [label, text, tone, hint]. */
export function reportTiles(stats) {
  const s = stats ?? {};
  const closed = s.trades || 0;
  return [
    [t('Net profit'), `${money(s.netProfit, true)}`, tone(s.netProfit), format.formatPercent(s.netProfitPct)],
    [t('Trades'), String(closed), '', closed ? t('{w} won · {l} lost', { w: s.wins, l: s.losses }) : s.open ? t('{n} open', { n: s.open }) : ''],
    [t('Win rate'), closed ? `${(s.winRate * 100).toFixed(1)}%` : '—', '', closed ? t('payoff {x}', { x: ratio(s.payoff) }) : ''],
    [t('Profit factor'), closed ? ratio(s.profitFactor) : '—', '', closed ? t('avg {x}', { x: money(s.avgTrade, true) }) : ''],
    [t('Max drawdown'), s.maxDrawdownPct === s.maxDrawdownPct ? `−${Math.abs(s.maxDrawdownPct).toFixed(2)}%` : '—', '', s.maxDrawdown === s.maxDrawdown ? money(-Math.abs(s.maxDrawdown), true) : ''],
    [t('Sharpe'), ratio(s.sharpe), '', s.sortino === s.sortino ? t('Sortino {x}', { x: ratio(s.sortino) }) : ''],
    [t('Buy & hold'), format.formatPercent(s.buyHoldPct), tone(s.buyHoldPct), s.exposure === s.exposure ? t('in the market {x}%', { x: (s.exposure * 100).toFixed(0) }) : ''],
  ];
}

/**
 * Fill `el` with the report. Returns nothing; call it again with a new result.
 * @param {HTMLElement} el
 * @param {{ stats: object, trades: object[] } | null} result
 * @param {{ price?: (v: number) => string, zone?: number | object, interval?: number, onPick?: (trade: object) => void, empty?: string }} [opts]
 */
export function renderReport(el, result, { price = (v) => format.formatPrice(v, 2), zone = 0, interval = 60_000, onPick = null, empty = '' } = {}) {
  if (!result) {
    el.replaceChildren(h('div', { class: 'kw-empty' }, empty));
    return;
  }
  const tiles = h(
    'dl',
    { class: 'tiles' },
    reportTiles(result.stats).map(([label, text, cls, hint]) => h('div', null, h('dt', null, label), h('dd', { class: cls }, text), h('small', null, hint || ' '))),
  );
  const trades = result.trades ?? [];
  const shown = trades.slice(-MAX_ROWS).reverse();
  const when = (time) => format.formatDateTime(time, zone, interval);
  const head = ['#', t('Direction'), t('Entry'), t('Price'), t('Closed'), t('Price'), t('Qty'), t('Result'), '%', t('Held'), t('Closed by')];
  const rows = shown.map((trade, k) => {
    const n = trades.length - k;
    const open = !trade.exit;
    const cells = [
      String(n),
      trade.side === 'short' ? t('Short') : t('Long'),
      when(trade.entry.time),
      price(trade.entry.price),
      open ? t('open') : when(trade.exit.time),
      open ? '—' : price(trade.exit.price),
      format.formatCompact(trade.qty),
      open ? '—' : money(trade.pnl, true),
      open ? '—' : format.formatPercent(trade.pnlPct),
      open ? '—' : format.formatDuration(trade.exit.time - trade.entry.time),
      open ? '' : t((trade.exitReason === 'market' && trade.exitTag) || REASONS[trade.exitReason] || trade.exitReason || ''),
    ];
    const row = h('tr', { tabindex: onPick ? 0 : null, class: open ? 'open' : '' }, cells.map((text, c) => h('td', { class: c === 7 || c === 8 ? tone(trade.pnl) : '' }, text)));
    if (onPick) {
      row.addEventListener('click', () => onPick(trade));
      row.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        onPick(trade);
      });
    }
    return row;
  });
  const table = trades.length
    ? h('table', { class: 'trades' }, h('thead', null, h('tr', null, head.map((text) => h('th', { scope: 'col' }, text)))), h('tbody', null, rows))
    : h('div', { class: 'kw-empty' }, t('No trades'));
  const more = trades.length > MAX_ROWS ? h('div', { class: 'more muted' }, t('The latest {n} of {total} trades', { n: MAX_ROWS, total: trades.length })) : null;
  el.replaceChildren(tiles, h('div', { class: 'scroll' }, table, more));
}
