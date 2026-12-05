/**
 * Heatmap: every symbol as a tile, sized by how much of it trades and shaded by how far it moved today.
 *
 *   <kiseki-heatmap symbols="MYTH/USD,FABLE,AUR/JPY,NOVA" target=".follow"></kiseki-heatmap>
 *
 * The tiles are one treemap figure on a canvas; over each lies a real button, so they can be reached with the
 * keyboard (Tab, then the arrow keys move to the neighbouring tile) and are read out by screen readers.
 * Direction is shown with ▲▼ as well as color, and the shade has one hue per direction, deeper for larger moves.
 *
 * Options:
 *   symbols  symbols to show (all when omitted)
 *   size     'turnover' (default; price × volume of the last complete day) or 'equal'
 *   scale    the daily change, in percent, at which the shade is deepest (default 3)
 *   target   CSS selector of elements whose symbol attribute is set when a tile is chosen (links other widgets)
 *   theme, scheme, lang
 */
import { formatPercent, formatPrice } from '../core/format.js';
import { t } from '../core/i18n.js';
import { withAlpha } from '../core/theme.js';
import { nextInDirection } from '../figures/layout.js';
import { TreemapFigure } from '../figures/treemap.js';
import { h } from './dom.js';
import { quotesFor } from './quotes.js';
import { getFeed, list, mountWidget, onLocaleChange, setWidgetLocale } from './shared.js';

/** How deep a tile is shaded: 0 for no move, 1 at `scale` percent or more. */
export function heat(pct, scale = 3) {
  const s = scale > 0 ? scale : 3;
  return Math.max(0, Math.min(1, Math.abs(pct) / s));
}

/**
 * The tiles of a heatmap, largest first.
 * @param {{symbol:string, last:number, pct:number, turnover?:number}[]} quotes
 * @param {{ size?: 'turnover'|'equal', scale?: number, precision?: (symbol:string) => number, colors: {up:string, down:string} }} opts
 */
export function heatmapTiles(quotes, { size = 'turnover', scale = 3, precision = () => 2, colors }) {
  const rows = quotes.filter((q) => q && Number.isFinite(q.last));
  const weight = (q) => (size === 'equal' || !(q.turnover > 0) ? 1 : q.turnover);
  // Turnover differs by orders of magnitude between instruments; the square root keeps small ones readable.
  const value = (q) => (size === 'equal' ? 1 : Math.sqrt(weight(q)));
  return rows
    .map((q) => {
      const up = q.pct >= 0;
      const pct = `${up ? '▲' : '▼'} ${formatPercent(Math.abs(q.pct)).replace('+', '')}`;
      return {
        id: q.symbol,
        value: value(q),
        fill: withAlpha(up ? colors.up : colors.down, 0.1 + 0.5 * heat(q.pct, scale)),
        lines: [
          { text: q.symbol, size: 13, weight: 700, minW: 44, minH: 22 },
          { text: pct, size: 12, minW: 60, minH: 40 },
          { text: formatPrice(q.last, precision(q.symbol)), size: 11, color: 'muted', minW: 70, minH: 58 },
        ],
        datum: { ...q, up, text: pct },
      };
    })
    .sort((p, q) => q.value - p.value);
}

export function createHeatmapWidget(container, options = {}) {
  const feed = options.feed ?? getFeed();
  if (options.lang) setWidgetLocale(options.lang);
  const mount = mountWidget(container, 'kw-card kw-heatmap', options);
  const wanted = list(options.symbols).filter((id) => feed.symbol(id));
  const symbols = wanted.length ? wanted : feed.symbols.filter((s) => !s.static).map((s) => s.id);
  const quotes = quotesFor(feed);
  const plot = h('div', { class: 'plot' });
  const hits = h('div', { class: 'hits', role: 'group' });
  mount.root.append(plot);
  let theme = mount.theme;
  const fig = new TreemapFigure(plot, { theme, gap: 2, padding: 7 });
  plot.append(hits);
  const latest = new Map();
  const buttons = new Map();
  let queued = false;
  let dead = false;

  function choose(id) {
    // Announce it so other widgets and the host page can follow.
    if (options.target) for (const el of document.querySelectorAll(options.target)) el.setAttribute('symbol', id);
    container.dispatchEvent(new CustomEvent('kiseki:symbol', { detail: { symbol: id }, bubbles: true, composed: true }));
  }

  function render() {
    queued = false;
    if (dead) return;
    hits.setAttribute('aria-label', t('Daily change by symbol'));
    const palette = fig.theme ?? theme;
    fig.setData(heatmapTiles(symbols.map((id) => latest.get(id)), { size: options.size, scale: Number(options.scale) || 3, precision: (id) => feed.symbol(id).precision, colors: { up: palette.up, down: palette.down } }));
  }

  function schedule() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(render);
  }

  // A button over each tile: focus, hover and click are the DOM's own.
  fig.on('layout', (marks) => {
    const seen = new Set();
    for (const m of marks) {
      seen.add(m.id);
      let b = buttons.get(m.id);
      if (!b) {
        b = h('button', { class: 'hit', type: 'button' });
        b.addEventListener('click', () => choose(m.id));
        b.addEventListener('focus', () => fig.setActive(m.id));
        b.addEventListener('blur', () => fig.setActive(null));
        b.addEventListener('keydown', (e) => {
          const dir = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' }[e.key];
          if (!dir) return;
          const next = nextInDirection(fig.marks, m.id, dir);
          if (next !== null) buttons.get(next)?.focus();
          e.preventDefault();
        });
        buttons.set(m.id, b);
        hits.append(b);
      }
      b.style.cssText = `left:${m.x}px;top:${m.y}px;width:${m.w}px;height:${m.h}px`;
      const q = m.datum;
      const text = `${m.id} ${q.text} · ${formatPrice(q.last, feed.symbol(m.id).precision)}`;
      b.setAttribute('aria-label', `${text} (${t(q.up ? 'Up from the previous close' : 'Down from the previous close')})`);
      b.title = text;
    }
    for (const [id, b] of buttons) {
      if (seen.has(id)) continue;
      b.remove();
      buttons.delete(id);
    }
  });

  const offs = symbols.map((id) =>
    quotes.watch(id, (q) => {
      latest.set(id, q);
      schedule();
    }),
  );
  mount.onAuto((next) => {
    theme = next;
    fig.setTheme(next);
    schedule();
  });
  const offLocale = onLocaleChange(schedule);
  schedule();

  return {
    figure: fig,
    destroy() {
      dead = true;
      for (const off of offs) off();
      offLocale();
      fig.destroy();
      mount.destroy();
    },
  };
}
