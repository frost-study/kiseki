/**
 * The Claude panel: a chat beside a full chart widget, where the person tells Claude what to do and watches the chart
 * change as Claude works.
 *
 *   const panel = await attachAssistant(widget, { container: asideElement });
 *   // null when no bridge answers (a static host): the page then simply shows the chart alone
 *
 * Messages go to the local bridge (tools/claude-bridge.mjs) with a snapshot of the chart; Claude's tool calls come back
 * and run here, on the widget, through its public API (actions.js).
 */
import { ICON, dragEdge, h, menuItem, openMenu, svg } from '../widgets/dom.js';
import { mountWidget, onLocaleChange } from '../widgets/shared.js';
import { createActions } from './actions.js';
import { createBridgeClient } from './client.js';
import { READ_ONLY } from './schema.js';
import { panelCss } from './styles.js';

const OPEN_WIDTH = 380;
const FOLDED_WIDTH = 40;
/** The open panel's width can be dragged between these, as long as the chart keeps MIN_CHART. */
const MIN_WIDTH = 300;
const MAX_WIDTH = 960;
const MIN_CHART = 360;

const PATH = {
  spark: 'M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9',
  send: 'M12 19V5M6 11l6-6 6 6',
  stop: 'M7.5 7.5h9v9h-9z',
  plus: 'M12 5v14M5 12h14',
  fold: 'M9 6l6 6-6 6',
  check: ICON.check,
  cross: ICON.close,
  eye: 'M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12zM12 14.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z',
};

/* ───────────── Words ───────────── */

const WORDS = {
  ja: {
    title: 'Claude',
    subscription: 'サブスク',
    api: '従量課金',
    billing: '支払い',
    subscriptionSub: (plan) => `Claude Code のログイン${plan ? `（${plan}）` : ''}`,
    apiSub: 'API キー（ANTHROPIC_API_KEY）',
    model: 'モデル',
    effort: '考える深さ',
    efforts: { low: '浅い（速い）', medium: 'ふつう', high: '深い' },
    newChat: '新しい会話',
    fold: 'たたむ',
    resize: 'ドラッグして Claude パネルの幅を変える',
    open: 'Claude に指示する',
    placeholder: 'チャートへの指示… （Enter で送信、Shift+Enter で改行）',
    send: '送信',
    stop: '止める',
    emptyTitle: 'チャートを Claude に任せる',
    emptyText: '銘柄や時間足の切り替え、インジケーター、線を引く、分析、リプレイ、売買ルールの検証まで、言葉で頼めます。',
    chips: ['このチャートをざっと分析して', '直近の目立つ高値と安値に水平線を引いて', '直近20本の高値を抜けたら買い、10本の安値を割ったら手仕舞い、を検証して', '1週間前からリプレイして、再生して'],
    stopped: '止めました',
    restarted: '設定を変えたので、新しい会話を始めました',
    cleared: '新しい会話',
    setupTitle: 'Claude を使う準備',
    setupCli: 'Claude Code（claude コマンド）をこの Mac に入れる: https://code.claude.com',
    setupLogin: 'サブスクで使うなら、ターミナルで claude を起動して /login',
    setupKey: '従量課金なら、ANTHROPIC_API_KEY を設定するか、リポジトリ直下の .env.local に書く',
    unavailable: (what, why) => `${what}は使えません: ${why}`,
    limits: (pct) => `5時間枠 ${pct}%`,
    cost: (turn, total) => `$${turn} · 計 $${total}`,
  },
  en: {
    title: 'Claude',
    subscription: 'Subscription',
    api: 'Pay as you go',
    billing: 'Billing',
    subscriptionSub: (plan) => `Claude Code login${plan ? ` (${plan})` : ''}`,
    apiSub: 'API key (ANTHROPIC_API_KEY)',
    model: 'Model',
    effort: 'Effort',
    efforts: { low: 'Low (fast)', medium: 'Medium', high: 'High' },
    newChat: 'New conversation',
    fold: 'Fold',
    resize: 'Drag to resize the Claude panel',
    open: 'Ask Claude',
    placeholder: 'Tell Claude what to do with the chart… (Enter sends, Shift+Enter for a new line)',
    send: 'Send',
    stop: 'Stop',
    emptyTitle: 'Let Claude work the chart',
    emptyText: 'Switch symbols and timeframes, add indicators, draw lines, analyse, replay, test a trading rule: just ask.',
    chips: ['Give me a quick read of this chart', 'Draw horizontal lines at the recent swing high and low', 'Test buying a break of the 20-bar high and exiting below the 10-bar low', 'Replay from a week ago and play it'],
    stopped: 'Stopped',
    restarted: 'Settings changed, so a new conversation has started',
    cleared: 'New conversation',
    setupTitle: 'Getting Claude ready',
    setupCli: 'Install Claude Code (the claude command) on this machine: https://code.claude.com',
    setupLogin: 'For a subscription, start claude in a terminal and run /login',
    setupKey: 'To pay as you go, set ANTHROPIC_API_KEY, or put it in .env.local at the repository root',
    unavailable: (what, why) => `${what} is not available: ${why}`,
    limits: (pct) => `5h window ${pct}%`,
    cost: (turn, total) => `$${turn} · total $${total}`,
  },
};

/** One line saying what a tool call does, in the panel's language. */
export function describeTool(name, input = {}, lang = 'ja') {
  const ja = lang === 'ja';
  const list = (o) => Object.entries(o ?? {}).map(([k, v]) => `${k} ${v}`).join(', ');
  switch (name) {
    case 'get_chart_state':
      return ja ? 'チャートの状態を確認' : 'Reading the chart state';
    case 'get_bars':
      return ja ? `ローソク足を読む${input.last ? `（直近 ${input.last} 本）` : input.visible ? '（表示中）' : ''}` : `Reading bars${input.last ? ` (last ${input.last})` : input.visible ? ' (on screen)' : ''}`;
    case 'get_indicator_values':
      return ja ? `${input.ref ?? ''} の値を読む` : `Reading ${input.ref ?? ''} values`;
    case 'get_order_flow': {
      const what = { bars: ja ? '足ごとの売買' : 'buying and selling per bar', footprint: ja ? 'フットプリント' : 'the footprint', book: ja ? '板' : 'the book' }[input.view] ?? '';
      return ja ? `オーダーフローを読む（${what}）` : `Reading order flow (${what})`;
    }
    case 'analyze': {
      const count = Object.keys(input.values ?? {}).length;
      const by = { weekday: ja ? '曜日別' : 'by weekday', month: ja ? '月別' : 'by month', year: ja ? '年別' : 'by year', hour: ja ? '時間帯別' : 'by hour', day: ja ? '日別' : 'by day' }[input.by];
      const parts = [count ? (ja ? `${count} 項目` : `${count} value${count > 1 ? 's' : ''}`) : '', by ?? '', input.versus ? (ja ? `${input.versus} と比較` : `vs ${input.versus}`) : ''].filter(Boolean).join(', ');
      return ja ? `統計を計算${parts ? `（${parts}）` : ''}` : `Computing statistics${parts ? ` (${parts})` : ''}`;
    }
    case 'capture_chart':
      return ja ? 'チャートを見る' : 'Looking at the chart';
    case 'set_symbol':
      return ja ? `銘柄を ${input.symbol ?? ''} に` : `Symbol → ${input.symbol ?? ''}`;
    case 'set_timeframe':
      return ja ? `時間足を ${input.timeframe ?? ''} に` : `Timeframe → ${input.timeframe ?? ''}`;
    case 'set_chart_type': {
      const args = input.options ? list(input.options) : input.options === null ? (ja ? '設定を既定に' : 'default settings') : '';
      return ja ? `表示を ${input.type ?? ''} に${args ? `（${args}）` : ''}` : `Chart type → ${input.type ?? ''}${args ? ` (${args})` : ''}`;
    }
    case 'add_indicator': {
      const args = list(input.inputs);
      return ja ? `${String(input.id ?? '').toUpperCase()} を追加${args ? `（${args}）` : ''}` : `Adding ${String(input.id ?? '').toUpperCase()}${args ? ` (${args})` : ''}`;
    }
    case 'update_indicator':
      return ja ? `${input.ref ?? ''} を変更` : `Changing ${input.ref ?? ''}`;
    case 'remove_indicator':
      return input.ref === 'all' ? (ja ? 'インジケーターを全部外す' : 'Removing all indicators') : ja ? `${input.ref ?? ''} を外す` : `Removing ${input.ref ?? ''}`;
    case 'add_drawing':
      return ja ? `${input.tool ?? ''} を描く` : `Drawing ${input.tool ?? ''}`;
    case 'update_drawing':
      return ja ? `${input.ref ?? '描画'} を${input.points ? '動かす' : '変更'}` : `${input.points ? 'Moving' : 'Changing'} ${input.ref ?? 'a drawing'}`;
    case 'remove_drawing':
      return input.ref === 'all' ? (ja ? '描画を全部消す' : 'Clearing drawings') : ja ? `${input.ref ?? ''} を消す` : `Removing ${input.ref ?? ''}`;
    case 'add_price_line':
      return ja ? `${input.price ?? ''} に水平線${input.title ? `「${input.title}」` : ''}` : `Price line at ${input.price ?? ''}${input.title ? ` "${input.title}"` : ''}`;
    case 'remove_price_line':
      return ja ? '水平線を外す' : 'Removing a price line';
    case 'set_view':
      return input.fit === 'all' ? (ja ? '全体を表示' : 'Showing all') : input.fit === 'latest' ? (ja ? '最新へ移動' : 'To the latest') : input.last ? (ja ? `直近 ${input.last} 本を表示` : `Showing the last ${input.last}`) : ja ? '表示範囲を変更' : 'Moving the view';
    case 'set_price_scale':
      return ja ? `価格軸${input.mode ? `を ${input.mode} に` : 'を変更'}` : `Price scale${input.mode ? ` → ${input.mode}` : ''}`;
    case 'set_display':
      return ja ? `表示設定（${list(input)}）` : `Display (${list(input)})`;
    case 'compare':
      return input.on === false ? (ja ? `${input.symbol} の比較をやめる` : `Uncomparing ${input.symbol}`) : ja ? `${input.symbol} と比較` : `Comparing with ${input.symbol}`;
    case 'replay': {
      const action = { start: ja ? '開始' : 'start', play: ja ? '再生' : 'play', pause: ja ? '一時停止' : 'pause', step: ja ? '進める' : 'step', back: ja ? '戻す' : 'back', seek: ja ? '移動' : 'seek', stop: ja ? '終了' : 'stop' }[input.action] ?? input.action;
      if (input.until === 'fill') return ja ? 'リプレイ: 約定まで進める' : 'Replay: step until a fill';
      return ja ? `リプレイ: ${action}${input.bars > 1 ? ` ${input.bars} 本` : ''}` : `Replay: ${action}${input.bars > 1 ? ` ${input.bars} bars` : ''}`;
    }
    case 'backtest': {
      if (input.action === 'close') return ja ? 'バックテストを閉じる' : 'Closing the backtest';
      const what = input.rules ? (ja ? 'ルール' : 'rules') : (input.strategy ?? '');
      return ja ? `バックテスト${what ? `（${what}）` : ''}` : `Backtesting${what ? ` (${what})` : ''}`;
    }
    case 'practice': {
      const action = { buy: ja ? '買い' : 'buy', sell: ja ? '売り' : 'sell', close: ja ? '決済' : 'close', stop: ja ? '損切りを置く' : 'stop', target: ja ? '利確を置く' : 'target', status: ja ? '口座を確認' : 'status', report: ja ? '成績を確認' : 'report', end: ja ? '終了' : 'end' }[input.action] ?? input.action ?? '';
      const amount = input.qty ? ` ${input.qty}` : input.price ? ` ${input.price}` : '';
      const bracket = input.stop || input.target ? (ja ? '（損切り・利確つき）' : ' with a stop and target') : '';
      return ja ? `売買の練習: ${action}${amount}${bracket}` : `Practice: ${action}${amount}${bracket}`;
    }
    default:
      return name;
  }
}

/* ───────────── A little Markdown (escaped first, so nothing in a reply becomes markup) ───────────── */

const escape = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const inline = (s) =>
  escape(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\s][^*]*)\*(?=[\s).,!?]|$)/g, '$1<em>$2</em>');

export function renderMarkdown(text) {
  const out = [];
  const lines = String(text).replace(/\r/g, '').split('\n');
  let para = [];
  let list = null;
  const flush = () => {
    if (para.length) out.push(`<p>${para.map(inline).join('<br>')}</p>`);
    para = [];
    if (list) out.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join('')}</${list.tag}>`);
    list = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^```/.test(line)) {
      flush();
      const code = [];
      while (++i < lines.length && !/^```/.test(lines[i])) code.push(lines[i]);
      out.push(`<pre><code>${escape(code.join('\n'))}</code></pre>`);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1] ?? '')) {
      flush();
      const cells = (row) => row.trim().replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim()));
      const head = cells(line);
      i++;
      const rows = [];
      while (i + 1 < lines.length && /^\s*\|.*\|\s*$/.test(lines[i + 1])) rows.push(cells(lines[++i]));
      out.push(`<table><tr>${head.map((c) => `<th>${c}</th>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</table>`);
      continue;
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    const bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      out.push(`<h4>${inline(heading[1])}</h4>`);
    } else if (bullet || numbered) {
      const tag = bullet ? 'ul' : 'ol';
      if (para.length || (list && list.tag !== tag)) flush();
      list ??= { tag, items: [] };
      list.items.push((bullet ?? numbered)[1]);
    } else if (!line.trim()) flush();
    else {
      if (list) flush();
      para.push(line);
    }
  }
  flush();
  return out.join('');
}

/* ───────────── The panel ───────────── */

/**
 * @param {ReturnType<import('../widgets/chart.js').createChartWidget>} widget
 * @param {{ container: HTMLElement, endpoint?: string, storageKey?: string }} options
 */
export async function attachAssistant(widget, { container, endpoint = '/api/claude', storageKey = 'kiseki:assistant' }) {
  const bridge = createBridgeClient(endpoint);
  const status = await bridge.status();
  if (!status) return null;

  const actions = createActions(widget);
  const lang = () => (widget.state.lang === 'en' ? 'en' : 'ja');
  const w = () => WORDS[lang()];

  /* ───── Settings and conversation, kept between visits ───── */

  const saved = (() => {
    try {
      return JSON.parse(localStorage.getItem(storageKey) ?? 'null') ?? {};
    } catch {
      return {};
    }
  })();
  const settings = {
    backend: saved.backend ?? (status.subscription?.available || !status.api?.available ? 'subscription' : 'api'),
    model: saved.model ?? status.defaults?.model ?? 'opus',
    effort: saved.effort ?? status.defaults?.effort ?? 'medium',
    folded: saved.folded ?? false,
    /** Width of the open panel in px (null: the default), set by dragging its edge. */
    width: Number.isFinite(saved.width) && saved.width >= MIN_WIDTH ? Math.round(saved.width) : null,
  };
  const saveSettings = () => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(settings));
    } catch {
      /* fine without */
    }
  };

  const newId = () => (crypto.randomUUID?.() ?? `c${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`);
  const sessionKey = `${storageKey}:conversation`;
  /** The conversation: its id at the bridge and what the panel shows of it. */
  let convo = (() => {
    try {
      const c = JSON.parse(sessionStorage.getItem(sessionKey) ?? 'null');
      if (c?.id && Array.isArray(c.entries)) return c;
    } catch {
      /* start afresh */
    }
    return { id: newId(), entries: [], catalogSent: false, costUsd: 0 };
  })();
  const saveConvo = () => {
    try {
      const entries = convo.entries.map((e) => (e.kind === 'tools' ? { ...e, items: e.items.map(({ image, ...rest }) => rest) } : e));
      sessionStorage.setItem(sessionKey, JSON.stringify({ ...convo, entries }));
    } catch {
      /* fine without */
    }
  };

  let busy = false;
  let actualModel = '';
  let limits = null;
  let lastCost = null;

  /* ───── Layout ───── */

  const mount = mountWidget(container, 'kw-assistant', { theme: widget.state.theme, scheme: widget.state.scheme });
  const style = document.createElement('style');
  style.textContent = panelCss;
  mount.root.before(style);
  const root = mount.root;

  const markEl = h('span', { class: 'mark' });
  const titleEl = h('span', { class: 'title' });
  const planBtn = h('button', { class: 'btn plan', 'aria-haspopup': 'menu' });
  const newBtn = h('button', { class: 'btn icon', html: svg(PATH.plus) });
  const foldBtn = h('button', { class: 'btn icon', html: svg(PATH.fold) });
  const head = h('header', { class: 'head' }, markEl, titleEl, planBtn, h('span', { class: 'spacer' }), newBtn, foldBtn);

  const log = h('div', { class: 'log', role: 'log', 'aria-live': 'polite' });
  const metaLeft = h('span', { class: 'grow' });
  const metaRight = h('span');
  const meta = h('div', { class: 'meta' }, metaLeft, metaRight);
  const input = h('textarea', { rows: 1 });
  const sendBtn = h('button', { class: 'btn send', type: 'submit', html: svg(PATH.send) });
  const form = h('form', { class: 'form' }, input, sendBtn);
  const foot = h('footer', { class: 'foot' }, meta, form);

  const railBtn = h('button', { class: 'btn icon', html: svg(PATH.spark) });
  const railName = h('span', { class: 'name' });
  const rail = h('div', { class: 'rail' }, railBtn, railName, h('span', { class: 'kbd' }, /Mac|iP/.test(navigator.platform) ? '⌘K' : 'Ctrl K'));

  // The edge towards the chart is dragged to make the panel wider or narrower; the chart keeps a width worth looking at.
  const widest = () => Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, (container.parentElement?.clientWidth ?? window.innerWidth) - MIN_CHART));
  const edge = dragEdge({
    edge: 'left',
    label: w().resize,
    get: () => container.offsetWidth,
    set: (px) => {
      settings.width = Math.round(Math.max(MIN_WIDTH, Math.min(widest(), px)));
      applyFold();
    },
    done: () => saveSettings(),
    reset: () => {
      settings.width = null;
      applyFold();
    },
  });

  root.append(rail, head, log, foot, edge);

  function applyFold() {
    root.classList.toggle('folded', settings.folded);
    container.style.width = `${settings.folded ? FOLDED_WIDTH : Math.min(settings.width ?? OPEN_WIDTH, widest())}px`;
  }

  function setFolded(folded, focus = !folded) {
    settings.folded = folded;
    saveSettings();
    applyFold();
    if (focus) requestAnimationFrame(() => input.focus());
  }

  /* ───── Static labels (again on a language change) ───── */

  function available(backend) {
    return status[backend]?.available;
  }

  function renderHead() {
    const words = w();
    titleEl.textContent = words.title;
    markEl.classList.toggle('busy', busy);
    const model = status.models?.find((m) => m.id === settings.model)?.label ?? settings.model;
    planBtn.replaceChildren(`${settings.backend === 'api' ? words.api : words.subscription} · ${model}`, h('span', { html: svg(ICON.caret, 'caret'), style: 'display:contents' }));
    newBtn.title = words.newChat;
    newBtn.setAttribute('aria-label', words.newChat);
    foldBtn.title = words.fold;
    foldBtn.setAttribute('aria-label', words.fold);
    edge.title = words.resize;
    edge.setAttribute('aria-label', words.resize);
    railBtn.title = words.open;
    railBtn.setAttribute('aria-label', words.open);
    railName.textContent = words.open;
    input.placeholder = words.placeholder;
    renderSend();
  }

  function renderSend() {
    const words = w();
    sendBtn.innerHTML = svg(busy ? PATH.stop : PATH.send);
    sendBtn.className = `btn ${busy ? 'stop' : 'send'}`;
    sendBtn.title = busy ? words.stop : words.send;
    sendBtn.setAttribute('aria-label', sendBtn.title);
    sendBtn.disabled = !busy && (!input.value.trim() || !available(settings.backend));
  }

  function renderMeta() {
    const words = w();
    metaLeft.textContent = actualModel;
    if (settings.backend === 'api' && lastCost) metaRight.textContent = words.cost(lastCost.turn.toFixed(4), convo.costUsd.toFixed(4));
    else if (settings.backend === 'subscription' && limits?.five_hour) metaRight.textContent = words.limits(Math.round(limits.five_hour.utilization * 100));
    else metaRight.textContent = '';
  }

  /* ───── The log ───── */

  function entryEl(entry) {
    switch (entry.kind) {
      case 'user':
        return h('div', { class: 'msg user' }, entry.text);
      case 'claude': {
        const el = h('div', { class: 'msg claude', html: renderMarkdown(entry.text) });
        if (entry.streaming) el.append(h('span', { class: 'cursor' }));
        return el;
      }
      case 'tools':
        return h(
          'div',
          { class: 'tools' },
          entry.items.map((item) => {
            const read = READ_ONLY.has(item.name);
            const icon = item.state === 'run' ? h('span', { class: 'dot' }) : h('span', { html: svg(item.state === 'fail' ? PATH.cross : read ? PATH.eye : PATH.check), style: 'display:contents' });
            const row = h('div', { class: `tool ${item.state}${read ? ' read' : ''}`, title: item.error ?? '' }, icon, h('span', { class: 'what' }, describeTool(item.name, item.input, lang()), item.error ? ` — ${item.error}` : ''));
            return item.image ? h('div', null, row, h('img', { src: `data:image/png;base64,${item.image}`, alt: '' })) : row;
          }),
        );
      case 'error':
        return h('div', { class: 'msg error' }, entry.text);
      case 'notice':
        return h('div', { class: 'msg notice' }, entry.text);
      default:
        return null;
    }
  }

  function emptyEl() {
    const words = w();
    const none = !available('subscription') && !available('api');
    if (none) {
      const steps = [];
      if (!status.cli?.installed) steps.push(words.setupCli);
      if (status.cli?.installed) steps.push(words.setupLogin);
      steps.push(words.setupKey);
      return h('div', { class: 'empty setup' }, h('h3', null, words.setupTitle), h('ul', null, steps.map((s) => h('li', null, s))));
    }
    return h(
      'div',
      { class: 'empty' },
      h('h3', null, words.emptyTitle),
      h('p', null, words.emptyText),
      h('div', { class: 'chips' }, words.chips.map((text) => h('button', { class: 'chip', type: 'button', onclick: () => send(text) }, text))),
    );
  }

  let lastEl = null;
  function renderLog() {
    log.replaceChildren(...(convo.entries.length ? convo.entries.map(entryEl).filter(Boolean) : [emptyEl()]));
    lastEl = log.lastElementChild;
    log.scrollTop = log.scrollHeight;
  }

  /** Re-render only the newest entry (streaming text, a tool that finished). */
  let frame = 0;
  function renderLast() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const entry = convo.entries[convo.entries.length - 1];
      const el = entry && entryEl(entry);
      if (!el) return;
      const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
      if (lastEl && lastEl.parentNode === log && log.children.length === convo.entries.length) lastEl.replaceWith(el);
      else {
        renderLog();
        return;
      }
      lastEl = el;
      if (stick) log.scrollTop = log.scrollHeight;
    });
  }

  function push(entry) {
    convo.entries.push(entry);
    renderLog();
    return entry;
  }

  /* ───── A turn ───── */

  async function runTool(event) {
    let tools = convo.entries[convo.entries.length - 1];
    if (tools?.kind !== 'tools') tools = push({ kind: 'tools', items: [] });
    let item = tools.items.find((it) => it.state === 'run' && !it.id && it.name === event.name);
    if (!item) tools.items.push((item = { name: event.name, state: 'run' }));
    item.id = event.id;
    item.input = event.input;
    renderLast();
    const result = await actions.run(event.name, event.input);
    item.state = result.isError ? 'fail' : 'ok';
    if (result.isError) item.error = result.content?.[0]?.text;
    const image = result.content?.find((c) => c.type === 'image');
    if (image) item.image = image.data;
    renderLast();
    await bridge.toolResult(convo.id, event.id, result);
  }

  function onEvent(event) {
    const last = convo.entries[convo.entries.length - 1];
    switch (event.type) {
      case 'model':
        actualModel = event.model ?? '';
        renderMeta();
        break;
      case 'text_start':
      case 'text': {
        let entry = last;
        if (entry?.kind !== 'claude' || !entry.streaming) entry = push({ kind: 'claude', text: '', streaming: true });
        if (event.text) entry.text += event.text;
        renderLast();
        break;
      }
      case 'tool_start': {
        if (last?.kind === 'claude') last.streaming = false;
        const tools = last?.kind === 'tools' ? last : push({ kind: 'tools', items: [] });
        tools.items.push({ name: event.name, state: 'run' });
        renderLast();
        break;
      }
      case 'tool':
        runTool(event);
        break;
      case 'limits':
        limits = event.windows;
        renderMeta();
        break;
      case 'notice':
        push({ kind: 'notice', text: event.text });
        break;
      case 'done':
        if (event.costUsd !== null && event.costUsd !== undefined) {
          convo.costUsd += event.costUsd;
          lastCost = { turn: event.costUsd };
        }
        if (event.stopped) push({ kind: 'notice', text: w().stopped });
        else if (!event.ok && event.error) push({ kind: 'error', text: event.error });
        renderMeta();
        break;
      case 'error':
        push({ kind: 'error', text: event.error });
        break;
      default:
    }
  }

  async function send(text) {
    text = String(text ?? '').trim();
    if (busy || !text) return;
    if (!available(settings.backend)) {
      push({ kind: 'error', text: w().unavailable(settings.backend === 'api' ? w().api : w().subscription, status[settings.backend]?.reason ?? '') });
      return;
    }
    input.value = '';
    busy = true;
    renderHead();
    push({ kind: 'user', text });
    const context = actions.snapshot({ catalog: !convo.catalogSent });
    convo.catalogSent = true;
    await bridge.chat({ conversation: convo.id, text, context, backend: settings.backend, model: settings.model, effort: settings.effort }, onEvent);
    for (const entry of convo.entries) {
      if (entry.kind === 'claude') entry.streaming = false;
      if (entry.kind === 'tools') for (const item of entry.items) if (item.state === 'run') item.state = 'fail';
    }
    busy = false;
    renderHead();
    renderLog();
    saveConvo();
  }

  function stop() {
    if (busy) bridge.stop(convo.id);
  }

  function newConversation(notice = null) {
    if (busy) return;
    bridge.reset(convo.id);
    convo = { id: newId(), entries: notice ? [{ kind: 'notice', text: notice }] : [], catalogSent: false, costUsd: 0 };
    lastCost = null;
    saveConvo();
    renderLog();
    renderMeta();
    input.focus();
  }

  /* ───── Settings menu ───── */

  function change(key, value) {
    if (settings[key] === value) return;
    settings[key] = value;
    saveSettings();
    renderHead();
    if (convo.entries.length) newConversation(w().restarted);
  }

  planBtn.addEventListener('click', () =>
    openMenu(root, planBtn, (menu, close) => {
      const words = w();
      const pick = (key, value) => () => (close(), change(key, value));
      menu.append(h('h6', null, words.billing));
      menu.append(menuItem({ label: words.subscription, sub: available('subscription') ? words.subscriptionSub(status.subscription.plan) : status.subscription?.reason, on: settings.backend === 'subscription', disabled: !available('subscription') || busy, onclick: pick('backend', 'subscription') }));
      menu.append(menuItem({ label: words.api, sub: available('api') ? words.apiSub : status.api?.reason, on: settings.backend === 'api', disabled: !available('api') || busy, onclick: pick('backend', 'api') }));
      menu.append(h('h6', null, words.model));
      for (const m of status.models ?? []) menu.append(menuItem({ label: m.label, on: settings.model === m.id, disabled: busy, onclick: pick('model', m.id) }));
      menu.append(h('h6', null, words.effort));
      for (const e of status.efforts ?? []) menu.append(menuItem({ label: words.efforts[e] ?? e, on: settings.effort === e, disabled: busy, onclick: pick('effort', e) }));
    }),
  );

  /* ───── Wiring ───── */

  newBtn.addEventListener('click', () => newConversation(null));
  foldBtn.addEventListener('click', () => setFolded(true));
  railBtn.addEventListener('click', () => setFolded(false));
  railName.addEventListener('click', () => setFolded(false));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (busy) stop();
    else send(input.value);
  });
  input.addEventListener('input', renderSend);
  input.addEventListener('keydown', (e) => {
    // Enter sends, but not while an IME is composing (Japanese input confirms with Enter).
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      if (!busy) send(input.value);
    } else if (e.key === 'Escape' && busy) {
      e.preventDefault();
      stop();
    }
  });
  const onKey = (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (settings.folded) setFolded(false);
      else if (container.shadowRoot.activeElement === input) setFolded(true, false);
      else input.focus();
    }
  };
  document.addEventListener('keydown', onKey);

  // Follow the chart's theme and language.
  const observer = new MutationObserver(() => {
    mount.setTheme(widget.state.theme, widget.state.scheme);
  });
  observer.observe(widget.root, { attributes: true, attributeFilter: ['data-theme', 'style'] });
  mount.onAuto(() => renderHead());
  const offLocale = onLocaleChange(() => {
    renderHead();
    renderLog();
  });

  applyFold();
  renderHead();
  renderLog();
  renderMeta();

  return {
    send,
    stop,
    newConversation: () => newConversation(null),
    open: () => setFolded(false),
    fold: () => setFolded(true),
    get busy() {
      return busy;
    },
    settings,
    destroy() {
      stop();
      document.removeEventListener('keydown', onKey);
      observer.disconnect();
      offLocale();
      mount.destroy();
    },
  };
}
