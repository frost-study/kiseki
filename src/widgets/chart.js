/**
 * Full chart (an embeddable component).
 *
 * It only builds toolbars, menus and dialogs and calls the public Chart API; it never touches chart internals.
 * Menus list the registries (seriesTypes / indicators / drawingTools) directly,
 * so types and tools added by plugins show up automatically.
 *
 *   <kiseki-chart symbol="FABLE" timeframe="1h" theme="dark"></kiseki-chart>
 *   createChartWidget(element, { symbol: 'FABLE', timeframe: '1h' })
 *
 * Options (attributes of the same name on the custom element; multi-word ones are kebab-case):
 *   symbol, timeframe, type        initial symbol, timeframe and chart type
 *   theme ('light'|'dark'|'auto'), scheme ('wa'|'intl'|'sumi'), lang ('ja'|'en')
 *   time-zone                      IANA name of the zone times are shown in ('America/New_York'); the device's by default
 *   indicators                     ids of the initial indicators ('sma,rsi'; empty for none)
 *   live ('false' to stop), speed  live playback speed
 *   hide                           parts to hide: mast (header) / strip (controls) / dock (drawing tools) / brand
 *   symbol-change ('false' forbids switching symbols)
 *   persist                        localStorage key for saving settings (nothing is saved when omitted)
 *   sample-trades ('true' shows synthetic trade markers, for demos; your own go through `api.chart.trades.set()`)
 *   replay ('false' hides the replay button)
 *   tester ('false' hides the strategy tester and the trading practice of a replay)
 *   feed                           data feed (only when created from JavaScript; the shared one by default)
 */
import { Chart } from '../core/Chart.js';
import { indicators, drawingTools, seriesTypes } from '../core/Registry.js';
import * as format from '../core/format.js';
import { getLocale, t } from '../core/i18n.js';
import { candleSchemes, themes } from '../core/theme.js';
import { resolveZone, startOfDay } from '../core/timezone.js';
import { decodeText, parseCsv } from '../data/csv.js';
import { sampleTrades } from '../data/sample-trades.js';
import { TIMEFRAMES, timeframeById } from '../data/timeframes.js';
import { ReplayPlayer } from '../replay/ReplayPlayer.js';
import { barIndexAt } from '../trades/TradeMarkers.js';
import * as ui from './dom.js';
import { formulaField } from './formula-field.js';
import { createPaperTrading } from './paper.js';
import { money } from './report.js';
import { ICON, dragEdge, h, menuItem, svg } from './dom.js';
import { flag, getFeed, list, mountWidget, onLocaleChange, setWidgetLocale, typeSettings } from './shared.js';
import { createTester } from './tester.js';

const DAY = 86_400_000;

export function createChartWidget(container, options = {}) {
  /* ───────────── State ───────────── */

  const storeKey = options.persist || null;

  function loadSaved() {
    if (!storeKey) return {};
    try {
      return JSON.parse(localStorage.getItem(storeKey) ?? 'null') ?? {};
    } catch {
      return {};
    }
  }

  const saved = loadSaved();
  const state = {
    symbol: 'MYTH/USD',
    tf: '1h',
    type: 'candlestick',
    tickType: 'line',
    theme: 'auto',
    scheme: 'wa',
    live: true,
    speed: 20,
    sampleTrades: false,
    practice: false,
    testerHeight: null,
    typeOptions: {},
    compare: [],
    layout: null,
    drawings: {},
    ...saved,
  };
  // Options from the caller take priority over saved settings.
  for (const [key, option] of [['symbol', 'symbol'], ['tf', 'timeframe'], ['type', 'type'], ['theme', 'theme'], ['scheme', 'scheme'], ['speed', 'speed']]) {
    if (options[option] !== undefined && options[option] !== null) state[key] = key === 'speed' ? Number(options[option]) || 20 : options[option];
  }
  if (options.live !== undefined) state.live = flag(options.live);
  if (options.sampleTrades !== undefined) state.sampleTrades = flag(options.sampleTrades);
  // The UI language is page-wide. Without a storage key (plain embeds) keep whatever the page already uses;
  // otherwise follow the browser language on a first visit.
  const fallbackLang = !storeKey ? getLocale() : navigator.language?.startsWith('ja') ? 'ja' : 'en';
  state.lang = setWidgetLocale(options.lang ?? state.lang ?? fallbackLang);

  let zoneOption = options.timeZone;
  const feed = options.feed ?? getFeed();
  feed.speed = state.speed;
  if (!feed.symbol(state.symbol)) state.symbol = feed.symbols[0].id;
  if (!timeframeById.has(state.tf)) state.tf = '1h';

  /* ───────────── Layout ───────────── */

  const hidden = new Set(list(options.hide));
  const mount = mountWidget(container, 'kw-workspace' + ['mast', 'strip', 'dock'].filter((part) => hidden.has(part)).map((part) => ` no-${part}`).join(''), { theme: state.theme, scheme: state.scheme });
  const root = mount.root;
  const mast = h('header', { class: 'mast' });
  const strip = h('nav', { class: 'strip', 'aria-label': t('View controls') });
  const stage = h('main', { class: 'stage' });
  const dock = h('footer', { class: 'dock' });
  const replayBar = h('nav', { class: 'replay', hidden: true });
  const practiceBar = h('nav', { class: 'replay practice', hidden: true });
  const testerPanel = h('section', { class: 'tester', hidden: true, 'aria-label': t('Strategy tester') });
  const floatbar = h('div', { class: 'floatbar' });
  root.append(mast, strip, replayBar, practiceBar, stage, testerPanel, dock);
  root.lang = state.lang;

  // Menus, dialogs and toasts are mounted inside this widget's root.
  const openMenu = (anchor, build) => ui.openMenu(root, anchor, build);
  const openDialog = (title, parts) => ui.openDialog(root, title, parts);
  const toast = (text) => ui.toast(root, text);

  const chart = new Chart(stage, { theme: mount.theme, scheme: state.scheme, type: state.type, timeZone: resolveZone(zoneOption) });
  stage.append(floatbar);
  stage.dataset.drop = t('Drop a CSV here to import it');
  mount.onAuto((theme) => {
    chart.setTheme(theme, state.scheme);
    renderTop();
    renderFloatbar();
  });

  // Older history on demand, when the feed can serve it (not during a replay, whose data is the replay's own).
  if (typeof feed.older === 'function') chart.setHistoryLoader(({ before, count }) => (player ? null : feed.older(state.symbol, state.tf, before, count)));

  if (state.layout) {
    chart.restore({ scaleMode: state.layout.scaleMode, indicators: state.layout.indicators });
  } else {
    // Initial indicators. Can be set like indicators="sma,rsi" (empty shows none).
    for (const id of options.indicators !== undefined ? list(options.indicators) : ['volume', 'sma', 'ema', 'rsi']) {
      if (indicators.has(id)) chart.addIndicator(id);
    }
  }

  let saveTimer = 0;
  let savingPaused = false;

  function saveNow() {
    clearTimeout(saveTimer);
    if (savingPaused || !storeKey) return;
    const { scaleMode, indicators: inds } = chart.serialize();
    state.layout = { scaleMode, indicators: inds };
    state.drawings[state.symbol] = chart.drawings.serialize();
    try {
      localStorage.setItem(storeKey, JSON.stringify(state));
    } catch {
      /* keep working even if saving fails */
    }
  }

  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 300);
  }

  /* ───────────── Loading data and the live feed ───────────── */

  let unsubscribe = null;
  let loadToken = 0;

  const isRawTicks = () => timeframeById.get(state.tf).ticks === 1;

  // Synthetic trade markers for the demo. Markers set by the host (api.chart.trades.set) are left alone.
  let samplesShown = false;

  /** Who put the trade markers there, when it was not the host: the strategy tester or the trading practice. */
  let tradesOwner = null;

  function applySampleTrades(data = replayFull ?? chart.data) {
    if (tradesOwner) return;
    if (state.sampleTrades) chart.trades.set(sampleTrades(data, { precision: chart.main.precision }));
    else if (samplesShown) chart.trades.clear();
    samplesShown = state.sampleTrades;
  }

  /** The trades of a test or of a practice session take the place of the sample trades while they are shown. */
  function showTrades(owner, trades) {
    if (trades) {
      tradesOwner = owner;
      samplesShown = false;
      chart.trades.set(trades);
    } else if (tradesOwner === owner) {
      tradesOwner = null;
      chart.trades.clear();
      applySampleTrades();
    }
  }

  /** Show times in another zone: an IANA name, an offset in ms, a TimeZone, or nothing for the device's zone. */
  function setTimeZone(zone) {
    zoneOption = zone;
    chart.setTimeZone(resolveZone(zone));
    if (player) renderReplayPosition();
  }

  function setSampleTrades(on) {
    state.sampleTrades = !!on;
    applySampleTrades();
    save();
  }

  async function load({ keepView = false, keepZoom = false } = {}) {
    const token = ++loadToken;
    unsubscribe?.();
    unsubscribe = null;
    const sym = feed.symbol(state.symbol);
    const available = feed.timeframes(sym.id);
    if (!available.includes(state.tf)) state.tf = available.includes('1D') ? '1D' : available[0];
    const tf = timeframeById.get(state.tf);
    const data = await feed.history(sym.id, tf.id);
    if (token !== loadToken) return;
    // Raw ticks have no OHLC, so show them with a line-style type.
    chart.setType(isRawTicks() ? state.tickType : state.type);
    applyTypeOptions();
    chart.setSymbol({ name: sym.id, description: t(sym.description), precision: sym.precision }, tf.label);
    syncOrderFlow();
    if (player) {
      // A timeframe switch during a replay: the same moment, on the new bars.
      const at = player.time;
      const horizon = player.replay.horizon;
      const playing = player.playing;
      player.stop({ restore: false });
      replayFull = data;
      applySampleTrades(data);
      player = createPlayer();
      // Everything before the old replay's next row had happened, so the new rows before it have too: a daily bar
      // that was complete is all of its hours. (At the end, or between rows of one time, the time itself decides.)
      if (horizon > at && horizon < Infinity) player.seekTo(Math.max(1, player.replay.lowerBound(horizon)));
      else seekReplay(at);
      // Once the new replay stands at the moment: the practice account is rebuilt on its rows up to there.
      if (paper.active) paper.attach(player);
      if (playing) player.play();
      syncCompares();
      renderTop();
      renderReplay();
      save();
      return;
    }
    chart.setData(data, { keepView, keepZoom });
    applySampleTrades();
    tester.refresh();
    syncCompares();
    if (state.live && !sym.static) {
      unsubscribe = feed.subscribe(sym.id, tf.id, (bar, isNew) => (isNew ? chart.append(bar) : chart.update(bar)), data);
    }
    renderTop();
    save();
  }

  function setSymbol(id) {
    if (id === state.symbol || !feed.symbol(id)) return;
    dropReplay();
    state.drawings[state.symbol] = chart.drawings.serialize();
    state.symbol = id;
    chart.drawings.restore(state.drawings[id] ?? []);
    load();
    // Announce it so other widgets and the host page can follow.
    container.dispatchEvent(new CustomEvent('kiseki:symbol', { detail: { symbol: id }, bubbles: true, composed: true }));
  }

  function setTimeframe(id) {
    if (id === state.tf || !timeframeById.has(id)) return;
    state.tf = id;
    load({ keepView: true });
  }

  /* ───────────── Settings of the chart type ───────────── */

  // What a chart type can be set to is declared by its class (`static settings`), and kept per type: a footprint's
  // unit is still there after an hour of candles.
  function applyTypeOptions() {
    const Type = seriesTypes.get(chart.type);
    if (Type.settings) chart.setSeriesOptions({ ...Object.fromEntries(Object.keys(Type.settings).map((key) => [key, Type.defaults[key]])), ...typeSettings(Type, state.typeOptions?.[Type.id]) });
  }

  /** Change settings of a chart type (the one shown, unless another is named); null puts its defaults back. */
  function setTypeOptions(values, id = chart.type) {
    if (!seriesTypes.has(id)) return;
    const Type = seriesTypes.get(id);
    const kept = state.typeOptions && typeof state.typeOptions === 'object' && !Array.isArray(state.typeOptions) ? { ...state.typeOptions } : {};
    if (values === null) delete kept[id];
    else kept[id] = { ...typeSettings(Type, kept[id]), ...typeSettings(Type, values) };
    state.typeOptions = kept;
    if (id === chart.type) applyTypeOptions();
    save();
  }

  function typeSettingsDialog() {
    const Type = seriesTypes.get(chart.type);
    const params = h('div', { class: 'form' });
    const build = () => {
      params.replaceChildren();
      for (const [key, spec] of Object.entries(Type.settings)) {
        const value = chart.main.options[key];
        let control;
        if (spec.type === 'int' || spec.type === 'float') {
          control = h('input', { type: 'number', min: spec.min, max: spec.max, step: spec.step ?? (spec.type === 'int' ? 1 : 'any'), value });
          control.addEventListener('input', () => {
            const picked = typeSettings(Type, { [key]: control.value });
            if (key in picked) setTypeOptions(picked);
          });
        } else if (spec.type === 'bool') {
          control = h('input', { type: 'checkbox', checked: value });
          control.addEventListener('change', () => setTypeOptions({ [key]: control.checked }));
        } else {
          control = h('select', null, spec.options.map(([id, label]) => h('option', { value: id, selected: String(value) === id }, t(label))));
          control.addEventListener('change', () => setTypeOptions({ [key]: control.value }));
        }
        control.id = `type-${key}`;
        params.append(h('label', { for: control.id }, t(spec.label)), h('div', { class: 'field' }, control));
      }
    };
    build();
    const dlg = openDialog(t('{name} settings', { name: t(Type.label) }), {
      body: h('div', { class: 'body' }, params),
      footer: [h('button', { class: 'btn outline', onclick: () => (setTypeOptions(null), build()) }, t('Reset')), h('button', { class: 'btn primary', onclick: () => dlg.close() }, t('Close'))],
    });
  }

  function setType(id) {
    if (isRawTicks()) state.tickType = id;
    else state.type = id;
    const before = chart.type;
    chart.setType(id);
    applyTypeOptions();
    syncOrderFlow();
    // A footprint prints numbers inside each bar, so it needs wide bars: zoom in on the latest ones when they are narrower.
    if (id === 'footprint' && before !== id && chart.timeScale.barSpacing < 60 && chart.data.length) {
      chart.animateView({ barSpacing: Math.min(chart.timeScale.maxSpacing, 100), rightIndex: chart.data.length + 0.5 });
    }
    renderTop();
    save();
  }

  /* ───────────── Order flow ───────────── */

  // The trades with their side and the book, for the chart types that draw from them (footprint, liquidity
  // heatmap). Loaded from the feed when such a type is shown; order flow the host set itself is left alone
  // when the feed has none to offer.
  let flowSymbol = null;

  function syncOrderFlow() {
    if (typeof feed.orderFlow !== 'function') return;
    const wanted = !!seriesTypes.get(chart.type).orderflow;
    if (wanted && flowSymbol !== state.symbol) {
      chart.orderflow.set(feed.orderFlow(state.symbol) ?? {});
      flowSymbol = state.symbol;
    } else if (!wanted && flowSymbol !== null && flowSymbol !== state.symbol) {
      chart.orderflow.clear();
      flowSymbol = null;
    }
  }

  function setLive(on) {
    state.live = on;
    dropReplay();
    load({ keepView: true });
  }

  /* ───────────── Comparison with other symbols ───────────── */

  /** Symbol id → { ind (the comparison on the chart), data, off (its live subscription) }. */
  const compares = new Map();
  if (!Array.isArray(state.compare)) state.compare = [];
  let compareFrame = 0;

  function dropCompare(id) {
    const c = compares.get(id);
    if (!c) return;
    c.off?.();
    compares.delete(id);
    chart.removeIndicator(c.ind);
  }

  /** Bring the comparisons in line with `state.compare`, the symbol and the timeframe. */
  async function syncCompares() {
    const token = loadToken;
    const tf = state.tf;
    for (const id of [...compares.keys()]) {
      const c = compares.get(id);
      c.off?.();
      c.off = null;
      if (id === state.symbol || !state.compare.includes(id)) dropCompare(id);
    }
    for (const id of state.compare) {
      const sym = feed.symbol(id);
      if (!sym || id === state.symbol || !feed.timeframes(id).includes(tf)) {
        dropCompare(id);
        continue;
      }
      const data = await feed.history(id, tf);
      if (token !== loadToken || tf !== state.tf || !state.compare.includes(id)) return;
      let c = compares.get(id);
      if (c) {
        c.off?.();
        c.data = data;
        chart.updateComparison(c.ind, data);
      } else {
        c = { ind: chart.addComparison(data, { name: id, precision: sym.precision }), data, off: null };
        compares.set(id, c);
      }
      // Its own ticks keep its data current; the line follows on the next frame.
      if (state.live && !player && !sym.static) {
        c.off = feed.subscribe(id, tf, (bar, isNew) => {
          if (isNew) data.push(bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume);
          else data.setLast(bar.open, bar.high, bar.low, bar.close, bar.volume);
          compareFrame ||= requestAnimationFrame(() => {
            compareFrame = 0;
            for (const other of compares.values()) chart.refreshIndicator(other.ind);
          });
        }, data);
      }
    }
  }

  function toggleCompare(id) {
    const on = !state.compare.includes(id);
    state.compare = on ? [...state.compare, id] : state.compare.filter((other) => other !== id);
    // Two instruments are compared by how far each has moved, so the first comparison switches to percent.
    if (on && state.compare.length === 1 && chart.scaleMode !== 'percent') chart.setScaleMode('percent');
    syncCompares().then(renderTop);
    updateStatus();
    save();
  }

  function compareMenu(menu, close) {
    menu.append(h('h6', null, t('Compare with')));
    const tf = state.tf;
    for (const s of feed.symbols) {
      if (s.id === state.symbol) continue;
      menu.append(menuItem({ label: s.id, sub: t(s.description), on: state.compare.includes(s.id), disabled: !feed.timeframes(s.id).includes(tf), onclick: () => (close(), toggleCompare(s.id)) }));
    }
  }

  /* ───────────── Replay ───────────── */

  /** The player while a replay is on, and what the chart showed before it (every bar of the timeframe). */
  let player = null;
  let replayFull = null;
  let picking = false;
  /** Bars per second, or 'real' for the pace of the market itself. */
  let replaySpeed = 2;
  const scrub = h('input', { class: 'scrub', type: 'range', min: 0, max: 0, step: 1, value: 0 });
  const clock = h('span', { class: 'clock' });

  const speedOf = () => (replaySpeed === 'real' ? 1000 / player.replay.barMs : replaySpeed);

  function createPlayer() {
    const tf = timeframeById.get(state.tf);
    // The finest data the feed has, so the forming bar moves tick by tick; without it, one bar at a time.
    const sources = feed.replaySources?.(state.symbol, tf.id);
    const next = new ReplayPlayer(chart, sources?.length ? { sources, timeframe: tf, utcOffset: feed.utcOffset ?? chart.zone } : { sources: [replayFull] });
    next.speed = replaySpeed === 'real' ? 1000 / next.replay.barMs : replaySpeed;
    next.on('time', renderReplayPosition);
    next.on('time', () => paper.sync());
    next.on('state', renderReplay);
    next.on('end', renderReplay);
    return next;
  }

  /** Move the replay to a time, keeping at least one bar on the chart. */
  function seekReplay(time) {
    player.seek(time);
    if (!player.position) player.seekTo(1);
  }

  /** Make bar i of the full data the last complete one. */
  function seekReplayBar(i) {
    const n = replayFull.length;
    seekReplay(i + 1 < n ? replayFull.time[i + 1] - 1 : Infinity);
  }

  function setPicking(on) {
    picking = on;
    stage.classList.toggle('picking', on);
  }

  /** Start replaying with bar `index` of the chart as the first one to come. */
  function startReplay(index) {
    setPicking(false);
    if (player || !chart.data.length) return;
    unsubscribe?.();
    unsubscribe = null;
    for (const c of compares.values()) {
      c.off?.();
      c.off = null;
    }
    loadToken++;
    // A test's trades and equity belong to the whole past; a replay shows only part of it.
    tester.clear();
    replayFull = chart.data;
    player = createPlayer();
    seekReplayBar(Math.max(0, Math.min(replayFull.length - 1, index - 1)));
    if (state.practice && testing) paper.attach(player);
    renderTop();
    renderReplay();
  }

  /** Trading practice on the replay: the row of Buy and Sell under the replay bar. */
  function setPractice(on) {
    state.practice = !!on && testing;
    if (player) {
      if (state.practice && !paper.active) {
        paper.attach(player);
        paper.sync();
      } else if (!state.practice && paper.active) endPractice();
    }
    renderReplay();
    save();
  }

  function endPractice() {
    if (!paper.active) return;
    const report = paper.report();
    paper.detach();
    if (tester.reporting) tester.close();
    if (report?.trades.length) toast(t('Practice session: {pnl} · trades: {n}', { pnl: money(report.stats.netProfit + (report.stats.openPnl || 0), true), n: report.trades.length }));
  }

  /** Forget the replay without touching the chart (the caller is about to load data). */
  function dropReplay() {
    setPicking(false);
    if (player) {
      endPractice();
      player.stop({ restore: false });
      player = null;
      replayFull = null;
    }
    renderReplay();
  }

  /** Leave the replay: the chart shows everything again, still looking at the moment the replay had reached. */
  function stopReplay() {
    if (!player) {
      setPicking(false);
      renderTop();
      renderReplay();
      return;
    }
    const at = player.time;
    const full = replayFull;
    dropReplay();
    chart.setData(full, { keepZoom: true });
    if (at === at) chart.scrollToTime(at, false);
    if (state.live && !feed.symbol(state.symbol).static) load({ keepView: true, keepZoom: true });
    else renderTop();
  }

  function toggleReplay() {
    if (player || picking) return stopReplay();
    setPicking(true);
    renderTop();
    renderReplay();
  }

  function setReplaySpeed(speed) {
    replaySpeed = speed;
    if (player) player.speed = speedOf();
    renderReplay();
  }

  function replaySpeedMenu(menu, close) {
    menu.append(h('h6', null, t('Playback speed')));
    const tf = timeframeById.get(state.tf);
    const choices = [[1], [2], [5], [10], [30], [100]].map(([n]) => [n, t('{n} bars/s', { n })]);
    if (tf.ms) choices.unshift(['real', t('Real time')]);
    for (const [speed, label] of choices) menu.append(menuItem({ label, on: replaySpeed === speed, onclick: () => (close(), setReplaySpeed(speed)) }));
  }

  function renderReplayPosition() {
    if (!player) return;
    const n = replayFull.length;
    scrub.max = Math.max(0, n - 1);
    scrub.value = Math.max(0, Math.min(n - 1, barIndexAt(replayFull, player.time)));
    clock.textContent = format.formatDateTime(player.time, chart.zone, Math.min(replayFull.interval, 1000));
  }

  function renderReplay() {
    ui.closeMenus();
    replayBar.hidden = !player && !picking;
    replayBar.setAttribute('aria-label', t('Replay controls'));
    practiceBar.hidden = !player || !paper.active;
    practiceBar.setAttribute('aria-label', t('Trading practice'));
    paper.render();
    tester.render();
    if (replayBar.hidden) return;
    const exit = h('button', { class: 'btn', title: t('Exit replay'), html: `${svg(ICON.close)}<span class="hide-narrow">${t('Exit')}</span>`, onclick: stopReplay });
    if (!player) {
      replayBar.replaceChildren(h('span', { class: 'hint' }, t('Click the bar to start from')), h('div', { class: 'spacer' }), exit);
      return;
    }
    const done = player.done;
    const caret = svg(ICON.caret, 'caret');
    const speedBtn = h('button', { class: 'btn num', title: t('Playback speed'), html: `${replaySpeed === 'real' ? t('Real time') : t('{n} bars/s', { n: replaySpeed })}${caret}`, onclick: () => openMenu(speedBtn, replaySpeedMenu) });
    scrub.setAttribute('aria-label', t('Replay position'));
    replayBar.replaceChildren(
      h('button', {
        class: 'btn icon',
        title: t('Choose another start'),
        html: svg(ICON.reset),
        onclick: () => {
          stopReplay();
          toggleReplay();
        },
      }),
      h('div', { class: 'sep' }),
      h('button', { class: 'btn icon', title: t('Previous bar (,)'), html: svg(ICON.stepBack), onclick: () => player.pause().stepBarBack() }),
      h('button', { class: 'btn icon' + (player.playing ? ' on' : ''), title: t('Play / pause (Space)'), 'aria-pressed': player.playing, disabled: done, html: svg(player.playing ? ICON.pause : ICON.play), onclick: () => player.toggle() }),
      h('button', { class: 'btn icon', title: t('Next bar (.)'), disabled: done, html: svg(ICON.stepFwd), onclick: () => player.pause().stepBar() }),
      h('button', { class: 'btn num', title: t('One step of the finest data'), disabled: done, onclick: () => player.pause().step(1) }, '+1'),
      speedBtn,
      scrub,
      clock,
      testing
        ? h('button', { class: 'btn' + (paper.active ? ' on' : ''), title: t('Practise trading on the replay: buy and sell against a simulated account'), 'aria-pressed': paper.active, html: `${svg(ICON.trades)}<span class="hide-narrow">${t('Practice')}</span>`, onclick: () => setPractice(!paper.active) })
        : null,
      exit,
    );
    renderReplayPosition();
  }

  scrub.addEventListener('input', () => {
    if (!player) return;
    player.pause();
    seekReplayBar(Number(scrub.value));
  });

  // Picking the start: a click (not a drag) on the plot.
  let pickDown = null;
  stage.addEventListener('pointerdown', (e) => (pickDown = { x: e.clientX, y: e.clientY }), true);
  stage.addEventListener('click', (e) => {
    if (!picking || !pickDown || Math.hypot(e.clientX - pickDown.x, e.clientY - pickDown.y) > 5) return;
    const rect = chart.root.getBoundingClientRect();
    const x = e.clientX - rect.left;
    if (x < 0 || x > chart.plotWidth || !chart.root.contains(e.target)) return;
    startReplay(Math.round(chart.timeScale.indexAt(x)));
  });

  root.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && picking) return stopReplay();
    if (!player || e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|SELECT|TEXTAREA|BUTTON)$/.test(e.composedPath()[0]?.tagName ?? '')) return;
    if (e.key === ' ') player.toggle();
    else if (e.key === '.') player.pause().stepBar();
    else if (e.key === ',') player.pause().stepBarBack();
    else return;
    e.preventDefault();
  });

  function setTheme(theme, scheme = state.scheme) {
    state.theme = theme;
    state.scheme = scheme;
    chart.setTheme(mount.setTheme(theme, scheme), scheme);
    renderTop();
    renderFloatbar();
    save();
  }

  /* ───────────── Header (symbol and quote) and control strip ───────────── */

  const QUICK_TF = ['tick', '1s', '1m', '5m', '15m', '1h', '4h', '1D', '1W'];
  const quote = { last: h('span', { class: 'last' }), chg: h('span', { class: 'chg' }), note: h('span', { class: 'note' }) };
  const scaleButtons = {};

  function renderTop() {
    ui.closeMenus();
    const sym = feed.symbol(state.symbol);
    const available = new Set(feed.timeframes(sym.id));
    const tf = timeframeById.get(state.tf);
    const Type = seriesTypes.get(chart.type);
    const caret = svg(ICON.caret, 'caret');
    const replaying = !!player || picking;
    const live = state.live && !sym.static && !replaying;

    const symbolBtn = h(
      'button',
      { class: 'symbol', title: t('Switch symbol'), disabled: !flag(options.symbolChange), onclick: () => openMenu(symbolBtn, symbolMenu) },
      h('span', { class: 'sym' }, sym.id),
      h('span', { class: 'desc hide-narrow' }, `${t(sym.description)} · ${t(sym.kind)}`),
      h('span', { html: caret, style: 'display:contents' }),
    );
    const speedBtn = h('button', { class: 'btn num hide-narrow', title: t('Live playback speed'), html: `×${state.speed}${caret}`, disabled: sym.static || replaying, onclick: () => openMenu(speedBtn, speedMenu) });
    const settingsBtn = h('button', { class: 'btn icon', title: t('Settings'), html: svg(ICON.sliders), onclick: () => openMenu(settingsBtn, settingsMenu) });
    const mastParts = [
      h('div', { class: 'brand hide-narrow', hidden: hidden.has('brand') }, 'Kiseki'),
      symbolBtn,
      h('div', { class: 'quote' }, quote.last, quote.chg, quote.note),
      h('div', { class: 'spacer' }),
      flag(options.replay ?? true)
        ? h('button', { class: 'btn' + (replaying ? ' on' : ''), title: t('Go back in time and play the market forward again'), 'aria-pressed': replaying, html: `${svg(ICON.replay)}<span class="hide-narrow">${t('Replay')}</span>`, onclick: toggleReplay })
        : null,
      h('button', { class: 'btn live' + (live ? ' on' : ''), title: t('Start / stop the (synthetic) live feed'), 'aria-pressed': live, disabled: sym.static || replaying, onclick: () => setLive(!state.live) }, h('span', { class: 'dot' }), t('Live')),
      speedBtn,
      h('div', { class: 'sep hide-narrow' }),
      h('button', { class: 'btn icon hide-narrow', title: t('Save as image'), html: svg(ICON.camera), onclick: screenshot }),
      h('button', { class: 'btn icon hide-narrow', title: t('Switch theme (now: {name})', { name: t(chart.theme.label) }), html: svg(chart.theme.name === 'dark' ? ICON.sun : ICON.moon), onclick: () => setTheme(chart.theme.name === 'dark' ? 'light' : 'dark') }),
      settingsBtn,
    ];
    mast.replaceChildren(...mastParts.filter(Boolean));

    const quick = QUICK_TF.includes(tf.id);
    const tfMore = h('button', {
      class: 'tab' + (quick ? '' : ' on'),
      title: t('All timeframes'),
      // When narrow, the quick tabs are hidden, so show the current timeframe here.
      html: `<span${quick ? ' class="show-narrow"' : ''}>${t(tf.short)}</span>${caret}`,
      onclick: () => openMenu(tfMore, timeframeMenu),
    });
    const typeBtn = h('button', { class: 'btn', title: t('Chart type'), html: `${svg(Type.icon)}<span class="hide-narrow">${t(Type.label)}</span>${caret}`, onclick: () => openMenu(typeBtn, typeMenu) });
    const compareBtn = h('button', { class: 'btn' + (state.compare.length ? ' marked' : ''), title: t('Compare with another symbol'), html: `${svg(ICON.compare)}<span class="hide-narrow">${t('Compare')}</span>${caret}`, onclick: () => openMenu(compareBtn, compareMenu) });
    const rangeBtn = h('button', { class: 'btn', title: t('Visible range'), html: `<span>${t('Range')}</span>${caret}`, onclick: () => openMenu(rangeBtn, rangeMenu) });
    const mode = (id, label, title) => (scaleButtons[id] = h('button', { class: 'btn', title, onclick: () => setScale(id) }, label));
    strip.replaceChildren(
      ...QUICK_TF.map((id) => {
        const q = timeframeById.get(id);
        return h('button', { class: 'tab hide-narrow' + (id === tf.id ? ' on' : ''), title: t(q.label), disabled: !available.has(id), onclick: () => setTimeframe(id) }, t(q.short));
      }),
      tfMore,
      h('div', { class: 'sep' }),
      typeBtn,
      h('button', { class: 'btn', title: t('Add an indicator'), html: `${svg(ICON.wave)}<span>${t('Indicators')}</span>`, onclick: indicatorDialog }),
      compareBtn,
      rangeBtn,
      testing
        ? h('button', { class: 'btn' + (tester.isOpen ? ' on' : ''), title: t('Test a strategy on the past'), 'aria-pressed': tester.isOpen, html: `${svg(ICON.flask)}<span class="hide-narrow">${t('Strategy')}</span>`, onclick: () => tester.toggle() })
        : null,
      h('div', { class: 'spacer' }),
      h('span', { class: 'label hide-narrow' }, t('Scale')),
      h('div', { class: 'seg' }, mode('linear', t('Linear'), t('Plain values')), mode('log', t('Log'), t('Logarithmic scale')), mode('percent', '%', t('Change since the start of the visible range'))),
      h('div', { class: 'seg', style: 'margin-left:6px' }, mode('auto', t('Auto'), t('Fit the scale to the visible range'))),
    );
    updateQuote();
    updateStatus();
  }

  /** Last price and change in the header (vs the previous close for intraday, vs the previous bar for daily and up). */
  function updateQuote() {
    const d = chart.data;
    const n = d.length;
    const sym = feed.symbol(state.symbol);
    if (!n) {
      quote.last.textContent = '—';
      quote.chg.textContent = '';
      return;
    }
    const precision = chart.main.precision;
    const daily = (timeframeById.get(state.tf).ms ?? 0) >= DAY;
    let ref;
    if (daily) {
      ref = n > 1 ? d.close[n - 2] : d.open[0];
    } else {
      const dayStart = startOfDay(chart.zone, d.lastTime);
      const i = d.lowerBound(dayStart);
      ref = i > 0 ? d.close[i - 1] : d.open[0];
    }
    const last = d.close[n - 1];
    const chg = last - ref;
    quote.last.textContent = format.formatPrice(last, precision);
    // when narrow, show only the percentage
    quote.chg.replaceChildren(h('span', { class: 'hide-narrow' }, `${format.formatSigned(chg, precision)} `), `(${format.formatPercent(ref ? (chg / ref) * 100 : 0)})`);
    quote.chg.className = `chg ${chg >= 0 ? 'up' : 'down'}`;
    quote.note.textContent = `${daily ? t('vs previous bar') : t('vs previous close')} · ${sym.static ? t('imported data') : t('synthetic data')}`;
  }

  function symbolMenu(menu, close) {
    for (const s of feed.symbols) {
      menu.append(menuItem({ label: s.id, sub: `${t(s.description)} · ${t(s.kind)}`, on: s.id === state.symbol, onclick: () => (close(), setSymbol(s.id)) }));
    }
    menu.append(h('hr'), menuItem({ label: t('Import CSV…'), icon: ICON.upload, onclick: () => (close(), pickCsv()) }));
  }

  function timeframeMenu(menu, close) {
    const available = new Set(feed.timeframes(state.symbol));
    const groups = new Map();
    for (const tf of TIMEFRAMES) groups.set(tf.group, [...(groups.get(tf.group) ?? []), tf]);
    for (const [group, list] of groups) {
      menu.append(
        h('h6', null, t(group)),
        h('div', { class: 'row' }, list.map((tf) => h('button', { class: 'btn' + (tf.id === state.tf ? ' on' : ''), disabled: !available.has(tf.id), onclick: () => (close(), setTimeframe(tf.id)) }, t(tf.label)))),
      );
    }
  }

  function typeMenu(menu, close) {
    for (const Type of seriesTypes.list()) {
      menu.append(menuItem({ label: t(Type.label), icon: Type.icon, on: Type.id === chart.type, onclick: () => (close(), setType(Type.id)) }));
    }
    const shown = seriesTypes.get(chart.type);
    if (shown.settings) menu.append(h('hr'), menuItem({ label: t('{name} settings…', { name: t(shown.label) }), icon: ICON.sliders, onclick: () => (close(), typeSettingsDialog()) }));
  }

  const ranges = () => [[t('Last day'), DAY], [t('Last 5 days'), 5 * DAY], [t('Last month'), 30 * DAY], [t('Last 3 months'), 91 * DAY], [t('Last year'), 365 * DAY]];

  function rangeMenu(menu, close) {
    const show = (span) => {
      const d = chart.data;
      if (d.length) chart.showLastBars(Math.max(10, d.length - d.lowerBound(d.lastTime - span)));
    };
    for (const [label, span] of ranges()) menu.append(menuItem({ label, onclick: () => (close(), show(span)) }));
    menu.append(h('hr'), menuItem({ label: t('All data'), icon: ICON.fit, onclick: () => (close(), chart.fitContent()) }));
  }

  function speedMenu(menu, close) {
    menu.append(h('h6', null, t('Live playback speed')));
    for (const [speed, sub] of [[1, t('Real time')], [20, t('A 1-minute bar takes about 3 s')], [120, t('A 1-hour bar takes about 30 s')], [600, t('For stress testing')]]) {
      menu.append(
        menuItem({
          label: `×${speed}`,
          sub,
          on: state.speed === speed,
          onclick: () => {
            close();
            state.speed = feed.speed = speed;
            renderTop();
            save();
          },
        }),
      );
    }
  }

  function setLanguage(lang) {
    if (lang === state.lang) return;
    setWidgetLocale(lang); // reaches every widget on the page; onLocaleChange below re-renders
  }

  const offLocale = onLocaleChange((lang) => {
    state.lang = lang;
    root.lang = lang;
    strip.setAttribute('aria-label', t('View controls'));
    testerGrip.title = t('Drag to resize the strategy tester');
    testerGrip.setAttribute('aria-label', testerGrip.title);
    stage.dataset.drop = t('Drop a CSV here to import it');
    chart.refreshLocale();
    renderTop();
    renderTools();
    renderFloatbar();
    renderReplay();
    tester.render();
    save();
  });

  function settingsMenu(menu, close) {
    menu.append(h('h6', null, '言語 / Language'));
    for (const [id, label] of [['ja', '日本語'], ['en', 'English']]) {
      menu.append(menuItem({ label, on: state.lang === id, onclick: () => (close(), setLanguage(id)) }));
    }
    menu.append(h('h6', null, t('Theme')));
    for (const [id, theme] of Object.entries(themes)) {
      menu.append(menuItem({ label: t(theme.label), on: state.theme === id, onclick: () => (close(), setTheme(id)) }));
    }
    menu.append(h('h6', null, t('Candle colors')));
    for (const [id, s] of Object.entries(candleSchemes)) {
      menu.append(menuItem({ label: t(s.label), on: state.scheme === id, onclick: () => (close(), setTheme(state.theme, id)) }));
    }
    menu.append(
      h('h6', null, t('Demo')),
      menuItem({ label: t('Sample trades'), sub: t('Synthetic entries and exits'), on: state.sampleTrades, onclick: () => (close(), setSampleTrades(!state.sampleTrades)) }),
      h('hr'),
      menuItem({ label: t('Save as image'), icon: ICON.camera, onclick: () => (close(), screenshot()) }),
      menuItem({ label: t('Import CSV…'), icon: ICON.upload, onclick: () => (close(), pickCsv()) }),
      menuItem({ label: t('Controls guide'), icon: ICON.help, onclick: () => (close(), guideDialog()) }),
      menuItem({
        label: t('Reset settings'),
        icon: ICON.reset,
        disabled: !storeKey,
        onclick: () => {
          clearTimeout(saveTimer);
          savingPaused = true;
          localStorage.removeItem(storeKey);
          location.reload();
        },
      }),
    );
  }

  /* ───────────── Indicators ───────────── */

  function indicatorDialog() {
    const list = h('div', { class: 'body' });
    const search = h('input', { class: 'search', type: 'search', placeholder: t('Search by name (e.g. moving average, RSI)'), 'aria-label': t('Search indicators') });
    const render = () => {
      const q = search.value.trim().toLowerCase();
      // Search both the source text and its translation, so it works in either language.
      const haystack = (d) => [d.id, d.name, d.title, d.category, t(d.name), t(d.title), t(d.category)].join(' ').toLowerCase();
      const defs = indicators.list().filter((d) => !d.hidden && (!q || haystack(d).includes(q)));
      const groups = new Map();
      for (const d of defs) groups.set(d.category ?? t('Other'), [...(groups.get(d.category ?? t('Other')) ?? []), d]);
      list.replaceChildren();
      for (const [category, items] of groups) {
        list.append(h('h6', null, t(category)));
        for (const def of items) {
          const active = chart.indicators.filter((i) => i.def.id === def.id).length;
          list.append(
            h(
              'button',
              {
                class: 'item',
                onclick: () => {
                  const ind = chart.addIndicator(def.id);
                  // Something that is nothing until it is written (a formula) goes straight to its settings.
                  if (def.editOnAdd) return dlg.close(), indicatorSettings(ind);
                  toast(t('Added {name}', { name: t(def.title) }));
                  render();
                },
              },
              h('span', { class: 'grow' }, t(def.title), h('small', null, def.description ? t(def.description) : `${t(def.name)} · ${def.overlay ? t('overlay') : t('separate pane')}`)),
              active ? h('span', { class: 'badge' }, t('{n} active', { n: active })) : null,
            ),
          );
        }
      }
      if (!defs.length) list.append(h('div', { class: 'muted', style: 'padding:18px 12px' }, t('No matching indicators')));
    };
    search.addEventListener('input', render);
    render();
    const dlg = openDialog(t('Indicators'), { body: h('div', { style: 'display:contents' }, search, list) });
    search.focus();
  }

  const sources = () => [['close', t({ en: 'Close', ja: '終値' })], ['open', t('Open')], ['high', t('High')], ['low', t('Low')], ['hl2', t('(H+L)/2')], ['hlc3', t('(H+L+C)/3')], ['ohlc4', t('(O+H+L+C)/4')]];

  function indicatorSettings(ind) {
    const def = ind.def;
    const params = h('div', { class: 'form' });
    const colors = h('div', { class: 'form' });
    const editable = ['int', 'float', 'bool', 'source', 'select', 'formula'];
    // Inputs that hold the host's own values (type 'data') are not settings.
    const inputs = Object.entries(def.inputs ?? {}).filter(([, spec]) => editable.includes(spec.type));
    const buildColors = () => {
      colors.replaceChildren();
      const slots = ind.colorSlots(chart.theme);
      if (slots.length) colors.append(h('h6', null, t('Colors')));
      for (const slot of slots) {
        const control = h('input', { type: 'color', value: slot.color, id: `c-${slot.key}` });
        control.addEventListener('input', () => chart.updateIndicator(ind, null, { [slot.key]: { color: control.value } }));
        colors.append(h('label', { for: control.id }, slots.length > 1 ? slot.label : t('Line')), h('div', { class: 'field' }, control));
      }
      if (!inputs.length && !slots.length) colors.append(h('div', { class: 'muted', style: 'grid-column:1/3;padding:6px 0' }, t('Nothing to configure')));
    };
    const build = () => {
      params.replaceChildren();
      if (inputs.length) params.append(h('h6', null, t('Parameters')));
      for (const [key, spec] of inputs) {
        if (spec.type === 'formula') {
          // What a formula plots follows from its text, so the colors below are listed again after each change.
          const field = formulaField({
            value: ind.inputs[key],
            label: spec.label ? t(spec.label) : key,
            rows: 4,
            onChange: (text) => {
              if (text === ind.inputs[key]) return;
              chart.updateIndicator(ind, { [key]: text });
              buildColors();
            },
          });
          field.el.style.gridColumn = '1 / 3';
          params.append(field.el);
          continue;
        }
        let control;
        if (spec.type === 'int' || spec.type === 'float') {
          control = h('input', { type: 'number', min: spec.min, max: spec.max, step: spec.step ?? (spec.type === 'int' ? 1 : 'any'), value: ind.inputs[key] });
          control.addEventListener('input', () => {
            const v = spec.type === 'int' ? Math.round(Number(control.value)) : Number(control.value);
            if (!Number.isFinite(v) || v < (spec.min ?? -Infinity) || v > (spec.max ?? Infinity)) return;
            chart.updateIndicator(ind, { [key]: v });
          });
        } else if (spec.type === 'bool') {
          control = h('input', { type: 'checkbox', checked: ind.inputs[key] });
          control.addEventListener('change', () => chart.updateIndicator(ind, { [key]: control.checked }));
        } else {
          const choices = spec.type === 'source' ? sources() : spec.options;
          control = h('select', null, choices.map(([value, label]) => h('option', { value, selected: ind.inputs[key] === value }, t(label))));
          control.addEventListener('change', () => chart.updateIndicator(ind, { [key]: control.value }));
        }
        const id = `in-${key}`;
        control.id = id;
        params.append(h('label', { for: id }, spec.label ? t(spec.label) : key), h('div', { class: 'field' }, control));
      }
      buildColors();
    };
    build();
    const dlg = openDialog(t('{name} settings', { name: t(def.title) }), {
      body: h('div', { class: 'body' }, params, colors),
      footer: [
        h(
          'button',
          {
            class: 'btn outline',
            onclick: () => {
              ind.styles = {};
              // Values the host handed in (an equity curve, a benchmark) are not settings: they stay.
              chart.updateIndicator(ind, Object.fromEntries(Object.entries(def.inputs ?? {}).filter(([, s]) => s.type !== 'data').map(([k, s]) => [k, s.default])));
              build();
            },
          },
          t('Reset'),
        ),
        h('button', { class: 'btn outline', onclick: () => (dlg.close(), chart.removeIndicator(ind)) }, t('Remove')),
        h('button', { class: 'btn primary', onclick: () => dlg.close() }, t('Close')),
      ],
    });
    params.querySelector('textarea')?.focus();
  }

  /* ───────────── Drawing tools (bottom dock) ───────────── */

  const info = h('span', { class: 'info hide-narrow' });

  function renderTools() {
    const d = chart.drawings;
    // replaceChildren would turn a null into the text "null", so the optional button is filtered out
    const children = [
      h('button', { class: 'btn icon' + (d.tool ? '' : ' on'), title: t('Cursor (Esc)'), html: svg(ICON.cursor), onclick: () => d.setTool(null) }),
      ...drawingTools.list().map((def) => h('button', { class: 'btn icon' + (d.tool === def.id ? ' on' : ''), title: t(def.label), html: svg(def.icon), onclick: () => d.setTool(d.tool === def.id ? null : def.id) })),
      h('div', { class: 'sep' }),
      h('button', {
        class: 'btn icon' + (d.magnet ? ' on' : ''),
        title: t('Magnet (snap to OHLC)'),
        'aria-pressed': d.magnet,
        html: svg(ICON.magnet),
        onclick: () => {
          d.magnet = !d.magnet;
          renderTools();
        },
      }),
      h('button', {
        class: 'btn icon',
        title: t('Remove all drawings'),
        html: svg(ICON.trash),
        disabled: !d.items.length,
        onclick: () => {
          const n = d.items.length;
          d.clear();
          toast(t('{n} drawings removed', { n }));
        },
      }),
      h('button', { class: 'btn icon', title: t('Undo (Ctrl+Z)'), html: svg(ICON.undo), disabled: !d.canUndo, onclick: () => d.undo() }),
      h('button', { class: 'btn icon', title: t('Redo (Ctrl+Shift+Z)'), html: svg(ICON.redo), disabled: !d.canRedo, onclick: () => d.redo() }),
      // Only when there is something to show or hide.
      chart.trades.items.length
        ? h('button', {
            class: 'btn icon' + (chart.trades.visible ? ' on' : ''),
            title: t('Trade markers (show / hide)'),
            'aria-pressed': chart.trades.visible,
            html: svg(ICON.trades),
            onclick: () => (chart.trades.visible = !chart.trades.visible),
          })
        : null,
      h('div', { class: 'spacer' }),
      info,
    ];
    dock.replaceChildren(...children.filter(Boolean));
  }

  function renderFloatbar() {
    const d = chart.drawings;
    const item = d.selected;
    floatbar.classList.toggle('show', !!item);
    if (!item) return;
    // The first swatch is the default color. Storing null lets it follow theme changes.
    const colors = [null, ...chart.theme.palette.slice(0, 6)];
    floatbar.replaceChildren(
      ...colors.map((c) =>
        h('button', {
          class: 'swatch' + (c === (item.color ?? null) ? ' on' : ''),
          style: `background:${c ?? chart.theme.annotation}`,
          title: c ? t('Change color') : t('Default color'),
          'aria-label': c ? t('Color {c}', { c }) : t('Default color'),
          onclick: () => {
            d.setColor(item, c);
            renderFloatbar();
          },
        }),
      ),
      h('div', { class: 'sep' }),
      h('button', { class: 'btn icon', title: t('Remove (Delete)'), html: svg(ICON.trash), onclick: () => d.remove(item) }),
    );
  }

  /* ───────────── Price scale switches and status ───────────── */

  function setScale(id) {
    const scale = chart.panes[0].scale;
    if (id === 'auto') scale.auto = !scale.auto;
    else chart.setScaleMode(id);
    chart.invalidate();
    updateStatus();
    save();
  }

  const count = new Intl.NumberFormat('ja-JP');
  let lastStatus = 0;

  function updateStatus() {
    const scale = chart.panes[0].scale;
    for (const id of ['linear', 'log', 'percent']) scaleButtons[id]?.classList.toggle('on', scale.mode === id);
    scaleButtons.auto?.classList.toggle('on', scale.auto);
    const [a, b] = chart.visibleBars();
    const unit = isRawTicks() ? t('ticks') : t('bars');
    info.textContent = t('{n} {unit} · {v} visible · draw {ms} ms', { n: count.format(chart.data.length), unit, v: count.format(Math.max(0, b - a + 1)), ms: chart.stats.drawMs.toFixed(1) });
  }

  /* ───────────── Misc ───────────── */

  function screenshot() {
    chart.toCanvas().toBlob((blob) => {
      const a = h('a', { href: URL.createObjectURL(blob), download: `kiseki-${state.symbol.replace(/\W+/g, '')}-${state.tf}.png` });
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });
  }

  function guideDialog() {
    const rows = [
      [[t('Drag')], t('Pan left and right (keeps gliding when released)')],
      [[t('Wheel'), t('Pinch')], t('Zoom around the cursor')],
      [[t('Drag the price axis')], t('Rescale prices (double-click to return to auto)')],
      [[t('Drag the time axis')], t('Rescale time (double-click to reset)')],
      [[t('Drag a pane border')], t('Resize panes (double-click to make them even again)')],
      [[t('Drag a panel edge')], t('Resize the strategy tester, the Claude panel, a volume profile or the order book (double-click to reset)')],
      [[t('Drag a dialog title')], t('Move the dialog aside and watch the chart change (double-click to put it back)')],
      [['←', '→'], t('Pan (hold Shift for bigger steps)')],
      [['↑', '↓'], t('Zoom in / out')],
      [['Home', 'End'], t('Oldest / latest bar')],
      [['Esc'], t('Cancel drawing / deselect')],
      [['Delete'], t('Remove the selected drawing')],
      [['Ctrl+Z', 'Ctrl+Shift+Z'], t('Undo / redo a change to the drawings')],
      [['Space'], t('Replay: play / pause')],
      [[',', '.'], t('Replay: previous / next bar')],
      [[t('Point at a trade marker')], t('Exact price, time and result of the trade')],
      [[t('Drop a CSV')], t('Import your own data (time, open, high, low, close, volume)')],
    ];
    openDialog(t('Controls guide'), {
      body: h('div', { class: 'body' }, h('div', { class: 'guide' }, rows.map(([keys, text]) => [h('span', null, keys.map((k) => h('kbd', null, k))), h('span', null, text)]))),
    });
  }

  async function importCsv(file) {
    try {
      const { data, precision } = parseCsv(decodeText(await file.arrayBuffer()));
      const id = file.name.replace(/\.[^.]+$/, '').slice(0, 24) || 'CSV';
      dropReplay();
      state.drawings[state.symbol] = chart.drawings.serialize();
      feed.addStatic(id, data, { description: file.name, precision });
      state.symbol = id;
      chart.drawings.restore([]);
      await load();
      toast(t('Imported {name} ({n} rows)', { name: file.name, n: count.format(data.length) }));
    } catch (e) {
      toast(t('Could not import: {msg}', { msg: e.message }));
    }
  }

  function pickCsv() {
    const input = h('input', { type: 'file', accept: '.csv,.tsv,.txt,text/csv' });
    input.addEventListener('change', () => input.files[0] && importCsv(input.files[0]));
    input.click();
  }

  stage.addEventListener('dragover', (e) => {
    e.preventDefault();
    stage.classList.add('drop');
  });
  stage.addEventListener('dragleave', () => stage.classList.remove('drop'));
  stage.addEventListener('drop', (e) => {
    e.preventDefault();
    stage.classList.remove('drop');
    const file = e.dataTransfer.files[0];
    if (file) importCsv(file);
  });

  /* ───────────── Strategy tester and trading practice ───────────── */

  const testing = flag(options.tester ?? true);
  const tester = createTester({
    chart,
    feed,
    state,
    panel: testerPanel,
    fullData: () => replayFull ?? chart.data,
    showTrades: (trades) => showTrades('tester', trades),
    blocked: () => (player || picking ? t('Leave the replay to run a test: a test covers the whole past') : null),
    openMenu,
    openDialog,
    toast,
    save,
    onToggle: () => renderTop(),
  });
  // The tester's top edge is dragged to give it more or less of the height; the chart has the rest.
  const sizeTester = (px) => {
    const shared = stage.clientHeight + testerPanel.offsetHeight;
    state.testerHeight = Math.round(Math.max(96, Math.min(shared - 140, px)));
    testerPanel.style.height = `${state.testerHeight}px`;
  };
  if (Number.isFinite(state.testerHeight) && state.testerHeight >= 96) testerPanel.style.height = `${Math.round(state.testerHeight)}px`;
  else state.testerHeight = null;
  const testerGrip = dragEdge({
    edge: 'top',
    label: t('Drag to resize the strategy tester'),
    get: () => testerPanel.offsetHeight,
    set: sizeTester,
    done: save,
    reset: () => {
      state.testerHeight = null;
      testerPanel.style.height = '';
    },
  });
  testerPanel.append(testerGrip);

  const paper = createPaperTrading({
    chart,
    bar: practiceBar,
    account: () => {
      const tick = 10 ** -chart.main.precision;
      const c = tester.config;
      return { capital: Math.max(1, Number(c.capital) || 100_000), commission: Math.max(0, Number(c.commission) || 0) / 100, slippage: Math.max(0, Number(c.slippage) || 0) * tick, tickSize: tick };
    },
    showTrades: (trades) => showTrades('practice', trades),
    onChange: () => tester.reporting && tester.show(paper.report()),
    onReport: () => (tester.reporting ? tester.close() : tester.show(paper.report())),
    toast,
  });

  /* ───────────── Event wiring ───────────── */

  chart.on('tool', renderTools);
  chart.on('drawings', () => {
    renderTools();
    save();
  });
  chart.on('drawing:select', renderFloatbar);
  chart.on('trades', renderTools);
  chart.on('indicators', () => {
    // A comparison removed from the legend is no longer wanted.
    for (const [id, c] of compares) {
      if (chart.indicators.includes(c.ind)) continue;
      c.off?.();
      compares.delete(id);
      state.compare = state.compare.filter((other) => other !== id);
    }
    save();
  });
  chart.on('indicator:settings', indicatorSettings);
  // Heights of the panes and what was dragged on the chart itself (the width of a heatmap's book) are kept like any setting.
  chart.on('panes', save);
  chart.on('series:options', (values) => setTypeOptions(values));
  chart.on('frame', () => {
    const now = performance.now();
    if (now - lastStatus < 250) return;
    lastStatus = now;
    updateStatus();
    updateQuote();
  });

  renderTools();
  chart.drawings.restore(state.drawings[state.symbol] ?? []);
  load();

  return {
    chart,
    feed,
    state,
    root,
    setSymbol,
    setTimeframe,
    setType,
    /** Settings of a chart type that has some (a footprint's `unit`, `mode`, …): of the one shown, or of the type named. Null puts the defaults back. */
    setTypeOptions,
    setTheme,
    setLanguage,
    setLive,
    setSampleTrades,
    setTimeZone,
    /** Overlay another symbol (or take it off again), as the Compare menu does. */
    toggleCompare,
    /** The main price scale: 'linear' | 'log' | 'percent', or 'auto' to switch autoscaling on or off. */
    setScale,
    /** Replay speed in bars per second, or 'real' for the market's own pace. */
    setReplaySpeed,
    /** Replay: `startReplay(barIndex)` cuts the chart before that bar; `replay()` is the ReplayPlayer while one is on. */
    startReplay,
    stopReplay,
    replay: () => player,
    /** The strategy tester (see src/widgets/tester.js): `tester.run()` runs the chosen strategy and returns the result. Null with `tester: false`. */
    tester: testing ? tester : null,
    /** Trading practice on a replay: `setPractice(true)` shows its controls; `practice` is the session (`buy()`, `sell()`, `close()`, `broker`). */
    setPractice,
    practice: paper,
    /** Apply changed attributes (options) without recreating the widget. */
    update(next) {
      if (next.symbol && next.symbol !== state.symbol) setSymbol(next.symbol);
      if (next.timeframe && next.timeframe !== state.tf) setTimeframe(next.timeframe);
      if (next.type && next.type !== chart.type) setType(next.type);
      if ((next.theme && next.theme !== state.theme) || (next.scheme && next.scheme !== state.scheme)) setTheme(next.theme ?? state.theme, next.scheme ?? state.scheme);
      if (next.lang && next.lang !== state.lang) setLanguage(next.lang);
      if (next.live !== undefined && flag(next.live) !== state.live) setLive(flag(next.live));
      if (next.sampleTrades !== undefined && flag(next.sampleTrades) !== state.sampleTrades) setSampleTrades(flag(next.sampleTrades));
      if (next.timeZone !== zoneOption) setTimeZone(next.timeZone);
    },
    /** Pause / resume auto-saving (so tests that scramble the chart do not overwrite saved settings). */
    pauseSaving(on = true) {
      savingPaused = on;
      if (on) clearTimeout(saveTimer);
    },
    destroy() {
      clearTimeout(saveTimer);
      player?.stop({ restore: false });
      paper.destroy();
      cancelAnimationFrame(compareFrame);
      for (const c of compares.values()) c.off?.();
      unsubscribe?.();
      offLocale();
      ui.closeMenus();
      chart.destroy();
      mount.destroy();
    },
  };
}
