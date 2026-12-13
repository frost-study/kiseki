import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import '../src/drawings/tools.js';
import '../src/indicators/builtins.js';
import '../src/indicators/formula.js';
import '../src/series/builtins.js';
import '../src/series/orderflow.js';
import { createActions, checkInput, isoTime, parseTime } from '../src/assistant/actions.js';
import { sseParser } from '../src/assistant/client.js';
import { describeTool, renderMarkdown } from '../src/assistant/panel.js';
import { READ_ONLY, TOOLS, TOOL_NAMES, toolName } from '../src/assistant/schema.js';
import '../src/backtest/builtins.js';
import { runBacktest } from '../src/backtest/Backtest.js';
import { Practice } from '../src/backtest/Practice.js';
import { ruleStrategy } from '../src/backtest/rules.js';
import { BarData } from '../src/core/BarData.js';
import { indicators, strategies } from '../src/core/Registry.js';
import { timeZone } from '../src/core/timezone.js';
import { DemoFeed } from '../src/data/feed.js';
import { DrawingManager } from '../src/drawings/DrawingManager.js';
import { OrderBook } from '../src/orderflow/OrderBook.js';
import { TradeTape } from '../src/orderflow/TradeTape.js';
import { Indicator } from '../src/indicators/Indicator.js';
import { Replay } from '../src/replay/Replay.js';
import { rulesFrom } from '../src/widgets/tester.js';
import { createClaudeBridge, lineReader, normalizeResult, parseEnvFile } from '../tools/claude-bridge.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 10, 2, 0, 0); // 2 Nov 2026, 09:00 in Tokyo

/* ───────────── A widget made of real data, indicators and drawings, without a DOM ───────────── */

function fakeWidget(bars = 300) {
  const data = new BarData();
  for (let i = 0; i < bars; i++) {
    const base = 100 + Math.sin(i / 10) * 10 + i * 0.05;
    data.push(T0 + i * HOUR, base, base + 1 + (i % 7) * 0.1, base - 1 - (i % 5) * 0.1, base + 0.5, 1000 + i);
  }
  let lineId = 0;
  const calls = [];
  const chart = {
    data,
    zone: timeZone('Asia/Tokyo'),
    main: { precision: 2 },
    type: 'candlestick',
    scaleMode: 'linear',
    panes: [{ scale: { auto: true } }],
    indicators: [],
    priceLines: [],
    symbol: { name: 'FABLE' },
    revision: 0,
    emit() {},
    invalidate() {},
    visibleBars: () => [bars - 100, bars - 1],
    addIndicator(id, inputs, styles) {
      // As the chart does: a definition whose plots follow from its inputs (a formula) is made for them.
      const base = indicators.get(id);
      const filled = { ...Object.fromEntries(Object.entries(base.inputs ?? {}).map(([key, spec]) => [key, spec.default])), ...inputs };
      const ind = new Indicator(base.specialize ? base.specialize(filled) : base, inputs, styles ?? {});
      ind.setData(data);
      this.indicators.push(ind);
      return ind;
    },
    removeIndicator(ind) {
      this.indicators = this.indicators.filter((i) => i !== ind);
    },
    updateIndicator(ind, inputs) {
      if (inputs) ind.setInputs(inputs);
    },
    setIndicatorVisible(ind, visible) {
      ind.visible = visible;
    },
    addPriceLine(options) {
      const line = { id: `p${++lineId}`, ...options };
      this.priceLines.push(line);
      return line;
    },
    removePriceLine(line = null) {
      this.priceLines = line === null ? [] : this.priceLines.filter((l) => l.id !== line && l !== line);
    },
    setVisibleTimeRange: (a, b) => calls.push(['range', a, b]),
    showLastBars: (n) => calls.push(['last', n]),
    scrollToTime: (t) => calls.push(['center', t]),
    fitContent: () => calls.push(['fit']),
    scrollToRealtime: () => calls.push(['latest']),
    setScaleMode(mode) {
      this.scaleMode = mode;
    },
    setType(type) {
      this.type = type;
    },
  };
  chart.drawings = new DrawingManager(chart);
  const feed = new DemoFeed({ ticks: 4000, fineDays: 2 });
  const state = { symbol: 'FABLE', tf: '1h', compare: [], live: true, theme: 'auto', scheme: 'wa', lang: 'ja', speed: 20, typeOptions: {} };
  const widget = {
    chart,
    feed,
    state,
    setType: (t) => chart.setType(t),
    setTypeOptions(values, id = chart.type) {
      const kept = { ...state.typeOptions };
      if (values === null) delete kept[id];
      else kept[id] = { ...kept[id], ...values };
      state.typeOptions = kept;
    },
    setTheme(theme, scheme) {
      state.theme = theme;
      state.scheme = scheme;
    },
    setLanguage: (lang) => (state.lang = lang),
    setTimeZone: (zone) => calls.push(['zone', zone]),
    setLive: (on) => (state.live = on),
    setSampleTrades: (on) => calls.push(['trades', on]),
    setScale: (mode) => (mode === 'auto' ? (chart.panes[0].scale.auto = !chart.panes[0].scale.auto) : chart.setScaleMode(mode)),
    replay: () => null,
  };
  return { widget, chart, calls, actions: createActions(widget) };
}

const textOf = (result) => result.content.map((c) => c.text ?? '').join('');

/* ───────────── Schema ───────────── */

test('assistant schema: every tool is well formed and has a runner', async () => {
  assert.equal(new Set(TOOL_NAMES).size, TOOLS.length, 'names are unique');
  for (const tool of TOOLS) {
    assert.match(tool.name, /^[a-z_]{3,40}$/);
    assert.ok(tool.description.length > 20, `${tool.name} explains itself`);
    assert.equal(tool.input_schema.type, 'object');
    assert.equal(tool.input_schema.additionalProperties, false, `${tool.name} rejects unknown keys`);
    for (const key of tool.input_schema.required ?? []) assert.ok(tool.input_schema.properties[key], `${tool.name}.${key} is described`);
  }
  assert.ok(READ_ONLY.has('get_bars') && !READ_ONLY.has('set_symbol'));
  assert.equal(toolName('mcp__kiseki__set_symbol'), 'set_symbol');
  // Every tool reaches a handler: an input that fails the schema check would say so, an unknown handler says "unknown tool".
  const { actions } = fakeWidget();
  for (const name of TOOL_NAMES) assert.doesNotMatch(textOf(await actions.run(name, { nonsense: 1 })), /unknown tool/);
  assert.match(textOf(await actions.run('rm_rf', {})), /unknown tool/);
});

test('assistant checkInput: types, required keys, enums, ranges and unknown keys', () => {
  const schema = TOOLS.find((t) => t.name === 'replay').input_schema;
  assert.equal(checkInput(schema, { action: 'play' }), null);
  assert.match(checkInput(schema, {}), /action is required/);
  assert.match(checkInput(schema, { action: 'rewind' }), /one of/);
  assert.match(checkInput(schema, { action: 'step', bars: 0 }), /at least 1/);
  assert.match(checkInput(schema, { action: 'step', bars: 1.5 }), /integer/);
  assert.match(checkInput(schema, { action: 'play', loud: true }), /no "loud"/);
  const drawing = TOOLS.find((t) => t.name === 'add_drawing').input_schema;
  assert.match(checkInput(drawing, { tool: 'trend', points: [{ time: 1, price: 'x' }] }), /points\[0\]\.price should be number/);
  assert.equal(checkInput(drawing, { tool: 'trend', points: [{ time: '2026-11-02', price: 1 }] }), null);
});

/* ───────────── Times ───────────── */

test('assistant times: ISO in the chart zone, and back, across a change of summer time', () => {
  const tokyo = timeZone('Asia/Tokyo');
  assert.equal(isoTime(T0, tokyo), '2026-11-02T09:00:00+09:00');
  assert.equal(isoTime(T0, 0), '2026-11-02T00:00:00Z');
  assert.equal(isoTime(T0 + 250, tokyo), '2026-11-02T09:00:00.250+09:00');
  assert.equal(parseTime('2026-11-02T09:00', tokyo), T0, 'without an offset, the chart zone clock');
  assert.equal(parseTime('2026-11-02 09:00:00', tokyo), T0);
  assert.equal(parseTime('2026-11-02T00:00:00Z', tokyo), T0, 'an explicit Z wins');
  assert.equal(parseTime('2026-11-02T01:00:00+01:00', tokyo), T0);
  assert.equal(parseTime('2026-11-02', tokyo), T0 - 9 * HOUR, 'a date alone is midnight on that clock');
  assert.equal(parseTime(T0, tokyo), T0);
  assert.throws(() => parseTime('next tuesday', tokyo), /ISO 8601/);
  // New York left summer time at 2:00 on 1 Nov 2026: noon on the 2nd is UTC-5, noon on 31 Oct is UTC-4.
  const ny = timeZone('America/New_York');
  assert.equal(isoTime(Date.UTC(2026, 10, 2, 17), ny), '2026-11-02T12:00:00-05:00');
  assert.equal(parseTime('2026-10-31T12:00', ny), Date.UTC(2026, 9, 31, 16));
  for (const t of [T0, Date.UTC(2026, 2, 8, 7, 30), Date.UTC(2026, 10, 1, 5, 30)]) assert.equal(parseTime(isoTime(t, ny), ny), t, 'round trip');
});

/* ───────────── Actions on the chart ───────────── */

test('assistant actions: the snapshot says what is on the chart, in the chart zone', async () => {
  const { actions, chart } = fakeWidget();
  chart.addIndicator('rsi', { length: 9 });
  const snap = actions.snapshot();
  assert.equal(snap.symbol, 'FABLE');
  assert.equal(snap.timeframe, '1h');
  assert.equal(snap.bars, 300);
  assert.equal(snap.last.time, isoTime(T0 + 299 * HOUR, chart.zone));
  assert.match(snap.last.time, /\+09:00$/);
  assert.equal(snap.visible.bars, 100);
  assert.deepEqual(snap.indicators.map((i) => [i.id, i.inputs?.length]), [['rsi', 9]]);
  assert.match(snap.timeZone, /Asia\/Tokyo \(UTC\+09:00\)/);
  assert.equal(snap.catalog, undefined, 'the catalog only when asked');
  const { catalog } = actions.snapshot({ catalog: true });
  assert.ok(catalog.symbols.some((s) => s.id === 'FABLE'));
  assert.ok(catalog.indicators.some((i) => i.id === 'bb' && i.inputs.length === 20));
  assert.deepEqual(catalog.drawingTools.find((t) => t.id === 'hline'), { id: 'hline', points: 1 });
  assert.ok(catalog.timeframes.includes('1h'));
  const state = JSON.parse(textOf(await actions.run('get_chart_state', { catalog: true })));
  assert.ok(state.catalog.indicators.length > 10);
});

test('assistant actions: bars as CSV, merged when there are too many', async () => {
  const { actions } = fakeWidget(1200);
  const last = textOf(await actions.run('get_bars', { last: 3 })).split('\n');
  assert.equal(last[0], 'time,open,high,low,close,volume');
  assert.equal(last.length, 4);
  assert.match(last[3], /^2026-12-22T08:00:00\+09:00,/);
  const range = textOf(await actions.run('get_bars', { from: '2026-11-02T09:00', to: '2026-11-02T12:00' })).split('\n');
  assert.equal(range.length, 5, 'from and to are both inclusive');
  const all = textOf(await actions.run('get_bars', { from: 0, to: Date.UTC(2030, 0) })).split('\n');
  assert.match(all[0], /1200 bars, merged 3 at a time into 400 rows/);
  assert.equal(all.length, 402);
  // a merged row spans bars 0..2: highest high and lowest low of the three, the close of the last
  const [, o, hi, lo] = all[2].split(',').map(Number);
  assert.equal(o, 100);
  assert.ok(hi >= 101 && lo <= 99);
  assert.equal(textOf(await actions.run('get_bars', { visible: true })).split('\n').length, 101);
  assert.match(textOf(await actions.run('get_bars', { from: '2031-01-01' })), /no bars/);
});

test('assistant actions: indicators are added with inputs, read and removed by ref', async () => {
  const { actions, chart } = fakeWidget();
  const added = JSON.parse(textOf(await actions.run('add_indicator', { id: 'sma', inputs: { length: 5 }, colors: { value: '2' } })));
  assert.equal(added.inputs.length, 5);
  const ind = chart.indicators[0];
  assert.equal(added.ref, ind.id);
  assert.equal(ind.styles.value.color, 2, 'a palette index stays a number');
  const bad = await actions.run('add_indicator', { id: 'sma', inputs: { period: 5 } });
  assert.ok(bad.isError);
  assert.match(textOf(bad), /no input period; it takes length/);
  assert.ok((await actions.run('add_indicator', { id: 'astrology' })).isError);

  const values = textOf(await actions.run('get_indicator_values', { ref: added.ref, last: 3 })).split('\n');
  assert.equal(values[0], 'time,value');
  assert.equal(values.length, 4);
  const closes = [297, 298, 299].map((i) => chart.data.close[i]);
  const sma = chart.data.close.slice(295, 300).reduce((a, b) => a + b) / 5;
  assert.ok(Math.abs(Number(values[3].split(',')[1]) - sma) < 0.006, `${values[3]} vs ${sma} (${closes}), at the symbol's precision`);
  // a unique indicator can be named by its id too
  assert.equal(textOf(await actions.run('get_indicator_values', { ref: 'sma', last: 1 })).split('\n').length, 2);

  await actions.run('update_indicator', { ref: added.ref, inputs: { length: 8 }, visible: false });
  assert.equal(ind.inputs.length, 8);
  assert.equal(ind.visible, false);
  await actions.run('add_indicator', { id: 'rsi' });
  assert.match(textOf(await actions.run('remove_indicator', { ref: 'all' })), /sma .*rsi/);
  assert.equal(chart.indicators.length, 0);
});

test('assistant actions: drawings at times and prices, one undo step each', async () => {
  const { actions, chart } = fakeWidget();
  const res = JSON.parse(textOf(await actions.run('add_drawing', { tool: 'trend', points: [{ time: '2026-11-02T09:00', price: 100 }, { time: T0 + 10 * HOUR, price: 105.5 }], color: '#c33' })));
  assert.equal(chart.drawings.items.length, 1);
  assert.deepEqual(chart.drawings.items[0].points, [{ t: T0, p: 100 }, { t: T0 + 10 * HOUR, p: 105.5 }]);
  assert.equal(chart.drawings.items[0].color, '#c33');
  assert.equal(res.points[0].time, '2026-11-02T09:00:00+09:00');
  assert.match(textOf(await actions.run('add_drawing', { tool: 'hline', points: [{ time: T0, price: 1 }, { time: T0, price: 2 }] })), /hline takes 1 point, not 2/);
  assert.match(textOf(await actions.run('add_drawing', { tool: 'spiral', points: [{ time: T0, price: 1 }] })), /no drawing tool spiral/);
  await actions.run('add_drawing', { tool: 'hline', points: [{ time: T0, price: 101 }] });
  assert.equal(actions.snapshot().drawings.length, 2);
  assert.ok(chart.drawings.canUndo, 'the person can take it back');
  chart.drawings.undo();
  assert.equal(chart.drawings.items.length, 1);
  assert.match(textOf(await actions.run('remove_drawing', { ref: 'all' })), /removed 1 drawing$/);
  assert.ok((await actions.run('remove_drawing', { ref: 'd999' })).isError);
  const none = await actions.run('remove_drawing', { ref: 'all' });
  assert.ok(!none.isError, 'nothing to remove is not a mistake');
  assert.match(textOf(none), /there were no drawings/);
  assert.ok(!(await actions.run('remove_indicator', { ref: 'all' })).isError);
});

test('assistant actions: price lines, view, scale, display', async () => {
  const { actions, chart, widget, calls } = fakeWidget();
  const line = JSON.parse(textOf(await actions.run('add_price_line', { price: 104.25, title: 'target' })));
  assert.equal(chart.priceLines[0].price, 104.25);
  assert.deepEqual(chart.priceLines[0].dash, [5, 4]);
  assert.equal(actions.snapshot().priceLines[0].title, 'target');
  await actions.run('remove_price_line', { ref: line.ref });
  assert.equal(chart.priceLines.length, 0);
  const none = await actions.run('remove_price_line', { ref: 'all' });
  assert.ok(!none.isError);
  assert.match(textOf(none), /there were no price lines/);

  await actions.run('set_view', { from: '2026-11-03', to: '2026-11-05' });
  assert.deepEqual(calls.at(-1), ['range', Date.UTC(2026, 10, 2, 15), Date.UTC(2026, 10, 4, 15)]);
  assert.ok((await actions.run('set_view', { from: '2026-11-05', to: '2026-11-03' })).isError);
  await actions.run('set_view', { last: 50 });
  assert.deepEqual(calls.at(-1), ['last', 50]);
  assert.ok((await actions.run('set_view', {})).isError);

  await actions.run('set_price_scale', { mode: 'log', auto: false });
  assert.equal(chart.scaleMode, 'log');
  assert.equal(chart.panes[0].scale.auto, false);

  await actions.run('set_display', { theme: 'dark', language: 'en', time_zone: 'Europe/London', sample_trades: true });
  assert.deepEqual([widget.state.theme, widget.state.scheme, widget.state.lang], ['dark', 'wa', 'en']);
  assert.ok(calls.some((c) => c[0] === 'zone' && c[1] === 'Europe/London'));
  assert.match(textOf(await actions.run('set_display', { time_zone: 'Mars/Olympus' })), /unknown time zone/);
  assert.ok((await actions.run('set_display', {})).isError);

  assert.equal(textOf(await actions.run('set_chart_type', { type: 'line' })), '{"chartType":"line"}');
  assert.match(textOf(await actions.run('set_chart_type', { type: 'pie' })), /no chart type pie/);
  assert.match(textOf(await actions.run('set_timeframe', { timeframe: '7m' })), /not available/);
  assert.match(textOf(await actions.run('set_symbol', { symbol: 'NOPE' })), /no symbol NOPE/);
  assert.match(textOf(await actions.run('replay', { action: 'play' })), /no replay is on/);
  assert.match(textOf(await actions.run('compare', { symbol: 'FABLE' })), /cannot add comparisons/);
});

test('assistant actions: order flow per bar, as a footprint, and the book, never past the replay', async () => {
  const { actions, widget, chart } = fakeWidget();
  const last = T0 + 299 * HOUR;
  const MIN = 60_000;
  // Bar 298 has two trades; the last bar has 105.00 bought 10, 105.01 bought 30, 105.00 sold 2, 104.99 sold 8.
  const trades = TradeTape.from([
    { time: last - 30 * MIN, price: 104.5, size: 4, side: 'buy' },
    { time: last - 20 * MIN, price: 104.6, size: 1, side: 'sell' },
    { time: last + 1 * MIN, price: 105.0, size: 10, side: 'buy' },
    { time: last + 2 * MIN, price: 105.01, size: 30, side: 'buy' },
    { time: last + 3 * MIN, price: 105.0, size: 2, side: 'sell' },
    { time: last + 4 * MIN, price: 104.99, size: 8, side: 'sell' },
  ]);
  const book = OrderBook.from([{ time: last + 3 * MIN, bids: [[104.98, 7], [104.99, 5]], asks: [[105.02, 9], [105.01, 4]] }]);
  widget.feed.orderFlow = (id) => (id === 'FABLE' ? { trades, book, tickSize: 0.01 } : null);
  assert.equal(actions.snapshot().orderFlow, 'recent hours: get_order_flow');

  const bars = textOf(await actions.run('get_order_flow', { view: 'bars', last: 3 })).split('\n');
  assert.match(bars[0], /^# order flow: trades from 2026-11-14T19:30:00\+09:00 to 2026-11-14T20:04:00\+09:00; book from/);
  assert.equal(bars[1], '# total: buy 44, sell 11, delta 33, volume 55, VWAP 104.96, trades 6');
  assert.equal(bars[2], 'time,buy,sell,delta,volume,vwap,trades');
  assert.deepEqual(bars.slice(3), ['2026-11-14T19:00:00+09:00,4,1,3,5,104.52,2', '2026-11-14T20:00:00+09:00,40,10,30,50,105.00,4'], 'bars without trades are left out');

  const fp = textOf(await actions.run('get_order_flow', { view: 'footprint' })).split('\n');
  assert.equal(fp[1], '# footprint of the bar at 2026-11-14T20:00:00+09:00: 3 rows of 1 tick (0.01 each)');
  assert.equal(fp[2], '# buy 40, sell 10, delta 30, volume 50, VWAP 105.00, trades 4, point of control 105.01');
  assert.equal(fp[3], '# stacked imbalances: none');
  assert.match(fp[4], /^# imbalance \(diagonal, flagged at 3x or more\): buy = ask of the row \/ bid of the row below/);
  assert.deepEqual(fp.slice(5), ['price,bid,ask,delta,imbalance', '105.01,0,30,30,buy 15x', '105.00,2,10,8,', '104.99,8,0,-8,'], 'highest price first; 30 bought at 105.01 is 15 × the 2 sold one tick lower');
  const coarse = textOf(await actions.run('get_order_flow', { view: 'footprint', ticks: 5 })).split('\n');
  assert.match(coarse[1], /1 rows of 5 ticks \(0\.05 each\)/);
  assert.match(textOf(await actions.run('get_order_flow', { view: 'footprint', time: '2026-11-14T12:30' })), /no trades in the bar at 2026-11-14T12:00:00\+09:00/);

  const ob = JSON.parse(textOf(await actions.run('get_order_flow', { view: 'book', depth: 1 })));
  assert.deepEqual(ob, { bar: '2026-11-14T20:00:00+09:00', snapshot: '2026-11-14T20:03:00+09:00', bestBid: 104.99, bestAsk: 105.01, spread: 0.02, sizeShown: { bids: 5, asks: 4 }, bids: [[104.99, 5]], asks: [[105.01, 4]] });
  assert.match(textOf(await actions.run('get_order_flow', { view: 'book', time: '2026-11-14T19:10' })), /no book by the end of the bar at 2026-11-14T19:00/);

  // A replay standing at 20:02:30 has seen the first two trades of the last bar, and not the book of 20:03.
  chart.orderflow = { until: last + 2.5 * MIN };
  const early = textOf(await actions.run('get_order_flow', { view: 'footprint' })).split('\n');
  assert.match(early[0], /trades from .* to 2026-11-14T20:02:00\+09:00; book none yet at this point of the replay/);
  assert.equal(early[2], '# buy 40, sell 0, delta 40, volume 40, VWAP 105.01, trades 2, point of control 105.01');
  chart.orderflow = { until: Infinity };

  // Order flow a host put on the chart itself is read when the feed has none.
  widget.feed.orderFlow = undefined; // a feed without order flow
  assert.equal(actions.snapshot().orderFlow, undefined);
  assert.match(textOf(await actions.run('get_order_flow', { view: 'bars' })), /FABLE has no order flow/);
  chart.orderflow = { hasTrades: true, hasBook: false, until: Infinity, trades, summaryOf: () => ({ buy: 1, sell: 2, delta: -1, volume: 3, vwap: 100, trades: 2 }) };
  assert.match(textOf(await actions.run('get_order_flow', { view: 'bars', last: 1 })), /# total: buy 1, sell 2, delta -1/);
  assert.match(textOf(await actions.run('get_order_flow', { view: 'book' })), /no order book, only trades/);
  assert.ok((await actions.run('get_order_flow', { view: 'tape' })).isError);
});

/* ───────────── Panel helpers ───────────── */

/* ───── Testing a strategy and trading practice, with the engine behind a tester and a session without a DOM ───── */

/** What the widget's tester does, without its panel: the settings, and a run of the real engine over the feed. */
function fakeTester(widget) {
  const none = { kind: 'none', value: 2, formula: '' };
  const config = { strategy: 'ma-cross', rules: { long: '', exit: '', short: '', cover: '', stop: { ...none }, target: { ...none } }, inputs: {}, range: 'visible', capital: 100_000, sizeType: 'percent', sizeValue: 100, commission: 0, slippage: 0, shorts: true };
  const seen = { overrides: [], renders: 0, closed: 0 };
  let result = null;
  widget.tester = {
    config,
    get result() {
      return result;
    },
    test(override = null) {
      seen.overrides.push(override);
      const def = config.strategy === 'rules' ? null : strategies.get(config.strategy);
      const run = runBacktest({
        sources: widget.feed.replaySources(widget.state.symbol, widget.state.tf),
        timeframe: widget.state.tf,
        strategy: def ?? ruleStrategy(rulesFrom(config.rules)),
        inputs: def ? { ...config.inputs[def.id] } : {},
        capital: config.capital,
        size: { type: config.sizeType, value: config.sizeValue },
        commission: config.commission / 100,
        allowShort: config.shorts,
        ...override,
      });
      result = { ...run, title: def?.name ?? 'Rules' };
      return run;
    },
    close() {
      seen.closed++;
      result = null;
    },
    render() {
      seen.renders++;
    },
  };
  return seen;
}

test('assistant actions: a backtest of rules sets the tester, and returns the statistics and the trades', async () => {
  const { actions, widget } = fakeWidget();
  assert.match(textOf(await actions.run('backtest', { rules: { long: 'close > 1' } })), /no strategy tester/);
  const seen = fakeTester(widget);
  const rules = { long: 'crossover(close, highest(high, 20)[1])', exit: 'crossunder(close, lowest(low, 10)[1])', stop: { atr: 2 }, target: { percent: 5 } };
  const result = await actions.run('backtest', { rules, capital: 50_000, commission: 0.05, shorts: false, trades: 3 });
  assert.ok(!result.isError, textOf(result));
  const lines = textOf(result).split('\n');
  const head = JSON.parse(lines[0]);
  assert.equal(head.strategy, 'rules');
  assert.deepEqual(head.rules, rules);
  assert.equal(head.symbol, 'FABLE');
  assert.equal(head.capital, 50_000);
  assert.ok(head.bars > 100 && head.stats.trades > 3, 'the rules traded');
  assert.match(head.from, /^\d{4}-\d\d-\d\dT\d\d:\d\d/);
  assert.equal(head.stats.trades, widget.tester.result.stats.trades);
  for (const [key, value] of Object.entries(head.stats)) assert.ok(value === null || typeof value === 'number' || typeof value === 'string', `${key} is plain`);
  // The latest three trades, numbered as in the whole list, and how each was left.
  assert.match(lines[1], /the latest 3 of \d+ trades/);
  assert.equal(lines[2], 'n,side,entry_time,entry_price,exit_time,exit_price,qty,pnl,pnl_pct,left_by');
  assert.equal(lines.length, 6);
  assert.equal(Number(lines[5].split(',')[0]), head.stats.trades + head.stats.open);
  // The panel is left set to what was run.
  const config = widget.tester.config;
  assert.equal(config.strategy, 'rules');
  assert.equal(config.rules.long, rules.long);
  assert.deepEqual(config.rules.stop, { kind: 'atr', value: 2, formula: '' });
  assert.deepEqual(config.rules.target, { kind: 'percent', value: 5, formula: '' });
  assert.equal(config.range, 'all');
  assert.equal(config.shorts, false);
  assert.equal(seen.overrides[0], null);
  // The snapshot mentions the test that is on the chart.
  assert.equal(JSON.parse(textOf(await actions.run('get_chart_state', {}))).backtest.trades, head.stats.trades);

  // An ATR of another length is written as a formula, and a time range is passed on as times.
  const from = '2026-11-20T09:00';
  const ranged = await actions.run('backtest', { rules: { long: 'close > open', exit: 'close < open', stop: { atr: 3, length: 20 } }, from, trades: 0 });
  assert.ok(!ranged.isError, textOf(ranged));
  assert.equal(config.rules.stop.kind, 'formula');
  assert.equal(config.rules.stop.formula, '3 * atr(20)');
  assert.equal(seen.overrides[1].from, Date.UTC(2026, 10, 20, 0, 0));
  assert.equal(textOf(ranged).split('\n').length, 1, 'no trades were asked for');

  await actions.run('backtest', { action: 'close' });
  assert.equal(seen.closed, 1);
});

test('assistant actions: a backtest that cannot run says why and leaves the tester as it was', async () => {
  const { actions, widget } = fakeWidget();
  const seen = fakeTester(widget);
  const before = JSON.stringify(widget.tester.config);
  const fails = async (input, pattern) => {
    const result = await actions.run('backtest', input);
    assert.ok(result.isError, `${JSON.stringify(input)} is refused`);
    assert.match(textOf(result), pattern);
    assert.equal(JSON.stringify(widget.tester.config), before, 'the settings are untouched');
  };
  await fails({}, /either `rules` or a `strategy`/);
  await fails({ rules: { long: 'close > 1' }, strategy: 'ma-cross' }, /either `rules` or a `strategy`/);
  await fails({ strategy: 'nope' }, /no strategy nope; there are ma-cross/);
  await fails({ strategy: 'ma-cross', inputs: { speed: 3 } }, /ma-cross has no input speed; it takes average, fast, slow, shorts/);
  // A rule that does not compile: which rule, and where, without the engine's own prefix.
  await fails({ rules: { long: 'smaa(close, 20) > close' } }, /^rules\.long: Unknown function .smaa.*\(line 1, column 1\)$/);
  await fails({ strategy: 'ma-cross', inputs: { fast: 'abc' } }, /ma-cross\.fast must be a number/);
  await fails({ strategy: 'ma-cross', inputs: { fast: 2.5 } }, /ma-cross\.fast must be a whole number/);
  await fails({ strategy: 'ma-cross', inputs: { fast: 0 } }, /ma-cross\.fast must be from 1 to/);
  await fails({ strategy: 'ma-cross', inputs: { average: 'hull' } }, /ma-cross\.average must be one of/);
  await fails({ strategy: 'ma-cross', inputs: { shorts: 'yes' } }, /ma-cross\.shorts must be true or false/);
  await fails({ rules: { long: 'close > open', exit: 'close' } }, /^rules\.exit: /);
  await fails({ rules: { long: 'close > open', stop: { ticks: 4 } } }, /a stop or target is/);
  assert.ok(seen.renders >= 3, 'the panel is drawn again with the settings put back');

  // A registered strategy with inputs of its own.
  const result = await actions.run('backtest', { strategy: 'ma-cross', inputs: { fast: 5, slow: 30 }, trades: 0 });
  assert.ok(!result.isError, textOf(result));
  const head = JSON.parse(textOf(result));
  assert.equal(head.strategy, 'ma-cross');
  assert.deepEqual(widget.tester.config.inputs['ma-cross'], { fast: 5, slow: 30 });
});

/** A replay and a practice session behind the widget, as the chart's practice bar holds them (without a DOM). */
function practiseOn(widget, options = { capital: 100_000 }) {
  const replay = new Replay({ sources: widget.feed.replaySources('FABLE', '1h'), timeframe: '1h' });
  replay.seekTo(Math.floor(replay.length / 2));
  let session = null;
  widget.replay = () => replay;
  widget.setPractice = (on) => {
    session = on ? new Practice(replay, options) : null;
    if (session) session.sync();
  };
  widget.practice = {
    get active() {
      return !!session;
    },
    get broker() {
      return session.broker;
    },
    buy: (qty, attach) => session.buy(qty ?? 1, attach),
    sell: (qty, attach) => session.sell(qty ?? 1, attach),
    close: () => session.close(),
    setStop: (price) => session.setStop(price),
    setTarget: (price) => session.setTarget(price),
    report: () => session.report(),
    sync: () => session?.sync(),
  };
  const step = () => {
    replay.stepBar();
    session?.sync();
  };
  return { replay, step };
}

test('assistant actions: practice trades on the replay, fills only on later prices, and says what the account holds', async () => {
  const { actions, widget } = fakeWidget();
  assert.match(textOf(await actions.run('practice', { action: 'buy', qty: 1 })), /no replay is on/);

  const { replay, step } = practiseOn(widget);

  // Asking how things stand, or for a level, does not start a session; an order does, unless it is for nothing.
  assert.equal(JSON.parse(textOf(await actions.run('practice', { action: 'status' }))).practice, 'off');
  assert.match(textOf(await actions.run('practice', { action: 'stop', price: 1 })), /no practice session is on/);
  assert.ok(!widget.practice.active);
  const nothing = await actions.run('practice', { action: 'buy', qty: 0 });
  assert.ok(nothing.isError);
  assert.match(textOf(nothing), /above zero/);

  const ordered = JSON.parse(textOf(await actions.run('practice', { action: 'buy', qty: 3 })));
  assert.ok(widget.practice.active, 'an order switches practice on');
  assert.equal(ordered.position, 'flat', 'nothing fills on a price already seen');
  assert.equal(ordered.waitingOrders, 1);
  assert.match(ordered.note, /fills on the next price/);
  step();
  const state = JSON.parse(textOf(await actions.run('practice', { action: 'status' })));
  assert.equal(state.position.side, 'long');
  assert.equal(state.position.qty, 3);
  assert.equal(state.fills, 1);
  assert.equal(state.at.slice(0, 13), JSON.parse(textOf(await actions.run('get_chart_state', {}))).replay.at.slice(0, 13));

  const level = Math.floor(state.position.avgPrice * 0.5);
  const guarded = JSON.parse(textOf(await actions.run('practice', { action: 'stop', price: level })));
  assert.equal(guarded.stop, level);
  assert.equal(JSON.parse(textOf(await actions.run('get_chart_state', {}))).practice.stop, level);
  const lifted = JSON.parse(textOf(await actions.run('practice', { action: 'stop' })));
  assert.ok(!('stop' in lifted), 'a stop without a price is taken away');

  await actions.run('practice', { action: 'close' });
  step();
  const flat = JSON.parse(textOf(await actions.run('practice', { action: 'status' })));
  assert.equal(flat.position, 'flat');
  assert.equal(flat.fills, 2);
  assert.ok(Math.abs(flat.profit - (flat.equity - 100_000)) < 0.011);

  assert.match(textOf(await actions.run('practice', { action: 'end' })), /practice ended/);
  assert.ok(!widget.practice.active);
  assert.ok(!('practice' in JSON.parse(textOf(await actions.run('get_chart_state', {})))));
});

test('assistant actions: practice brackets, levels on the tick, stepping until a fill, the costs and a report', async () => {
  const { actions, widget } = fakeWidget();
  practiseOn(widget, { capital: 100_000, commission: 0.001, slippage: 0.02, tickSize: 0.01 });
  const run = async (input) => {
    const result = await actions.run('practice', input);
    return { result, body: textOf(result) };
  };
  assert.match((await run({ action: 'report' })).body, /"practice":"off"/, 'a report before anything was traded');
  assert.match(textOf(await actions.run('replay', { action: 'step', until: 'fill' })), /needs a practice session/);
  assert.match(textOf(await actions.run('replay', { action: 'play', until: 'fill' })), /goes with action 'step'/);

  // A bracket fixed in advance must lie on the right side of the price.
  let { result, body } = await run({ action: 'buy', qty: 2, stop: { price: 1e9 } });
  assert.ok(result.isError);
  assert.match(body, /stop\.price must be below the price/);
  ({ result, body } = await run({ action: 'buy', qty: 2, stop: { percent: 1, distance: 3 } }));
  assert.match(body, /stop is one of/);
  ({ result, body } = await run({ action: 'stop', price: 1, stop: { percent: 1 } }));
  assert.match(body, /go with 'buy' and 'sell'/);
  assert.ok(!widget.practice.active, 'none of that started a session');

  ({ result, body } = await run({ action: 'buy', qty: 2, stop: { percent: 5 }, target: { distance: 500 } }));
  assert.ok(!result.isError, body);
  assert.match(JSON.parse(body).note, /set from the fill price/);
  const stepped = JSON.parse(textOf(await actions.run('replay', { action: 'step', until: 'fill' })));
  assert.equal(stepped.stepped, 1, 'the order fills in the next bar');
  assert.equal(stepped.stoppedBy, 'a fill');
  assert.equal(stepped.fills[0].side, 'buy');
  const fill = stepped.fills[0].price;
  assert.equal(stepped.practice.stop, +(fill * 0.95).toFixed(2), 'the stop stands from the fill, on the tick');
  assert.equal(stepped.practice.target, +(fill + 500).toFixed(2));
  assert.ok(!/\.\d{11,}/.test(String(stepped.last.volume)), `${stepped.last.volume} is rounded`);

  // What the account costs, and how the figures add up.
  const status = JSON.parse((await run({ action: 'status' })).body);
  assert.deepEqual(status.costs, { commissionPercent: 0.1, slippageTicks: 2 });
  assert.ok(status.feesPaid > 0);
  assert.ok(Math.abs(status.profit - (status.closedProfit + status.openProfit - status.feesPaid)) < 0.03, JSON.stringify(status));

  // A level that is not on the tick is held, and reported, on it.
  const moved = JSON.parse((await run({ action: 'stop', price: fill - 10.123 })).body);
  assert.equal(moved.stop, +(fill - 10.12).toFixed(2));
  assert.equal(widget.practice.broker.stop, moved.stop, 'the broker holds the same price that is reported');

  // Stepping until the stop or the target fills (or the most bars it steps).
  const out = JSON.parse(textOf(await actions.run('replay', { action: 'step', until: 'fill', bars: 300 })));
  assert.match(out.stoppedBy, /^(a fill|no fill in 300 bars|the replay reached the end)/);
  if (out.stoppedBy === 'a fill') assert.match(out.fills[0].by, /protective stop|target/);
  else await run({ action: 'close' });
  if (widget.practice.broker.position.side !== 'flat') await actions.run('replay', { action: 'step' });
  assert.match(textOf(await actions.run('replay', { action: 'step', until: 'fill' })), /nothing can fill/);

  const lines = (await run({ action: 'report', trades: 5 })).body.split('\n');
  const head = JSON.parse(lines[0]);
  assert.equal(head.closedTrades, 1);
  assert.equal(head.wins + head.losses, 1);
  assert.ok(head.feesPaid > 0 && Math.abs(head.feesPaid - widget.practice.broker.costs) < 0.01);
  assert.equal(lines[1], '# the latest 1 of 1 trades');
  assert.match(lines[3], /^1,long,/);
  assert.ok(widget.practice.active, 'a report does not end the session');
});

test('assistant actions: a footprint of a bar wider than 4000 ticks picks its rows, or says what ticks to use', async () => {
  const { actions, widget } = fakeWidget();
  const last = T0 + 299 * HOUR;
  const trades = TradeTape.from([
    { time: last + 60_000, price: 100, size: 5, side: 'buy' },
    { time: last + 120_000, price: 150, size: 3, side: 'sell' },
  ]);
  widget.feed.orderFlow = () => ({ trades, book: null, tickSize: 0.01 });
  const fp = await actions.run('get_order_flow', { view: 'footprint' });
  assert.ok(!fp.isError, textOf(fp));
  assert.match(textOf(fp), /# footprint of the bar at .*: 26 rows of 200 ticks \(2 each\)/);
  assert.match(textOf(fp), /# buy 5, sell 3/);
  const fine = await actions.run('get_order_flow', { view: 'footprint', ticks: 1 });
  assert.ok(fine.isError);
  assert.match(textOf(fine), /spans 5001 ticks, which is 5001 rows at ticks = 1; .* use ticks of at least 2/);
  assert.ok(!(await actions.run('get_order_flow', { view: 'footprint', ticks: 2 })).isError);
  assert.match(textOf(await actions.run('get_order_flow', { view: 'bars', last: 1 })), /trades 2$/m, 'the bar has trades');
});

test('assistant actions: indicator columns carry the names a formula gives, and times keep every digit', async () => {
  const { actions } = fakeWidget();
  const added = JSON.parse(textOf(await actions.run('add_indicator', { id: 'formula', inputs: { expr: 'fast = sma(close, 3)\nslow = sma(close, 9)\nfast\nslow\ntime' } })));
  const rows = textOf(await actions.run('get_indicator_values', { ref: added.ref, last: 1 })).split('\n');
  assert.equal(rows[0], 'time,fast,slow,time');
  assert.equal(rows[1].split(',')[3], String(T0 + 299 * HOUR), 'an epoch-ms time is not cut to ten digits');
  const single = JSON.parse(textOf(await actions.run('add_indicator', { id: 'formula', inputs: { expr: 'k = sma(close, 3)' } })));
  assert.equal(textOf(await actions.run('get_indicator_values', { ref: single.ref, last: 1 })).split('\n')[0], 'time,k');
  const bare = JSON.parse(textOf(await actions.run('add_indicator', { id: 'formula', inputs: { expr: 'sma(close, 3) - sma(close, 9)' } })));
  assert.equal(textOf(await actions.run('get_indicator_values', { ref: bare.ref, last: 1 })).split('\n')[0], 'time,"sma(close, 3) - sma(close, 9)"');
});

test('assistant actions: chart type settings are checked, kept, listed in the catalog and shown when changed', async () => {
  const { actions, widget, chart } = fakeWidget();
  const { catalog } = actions.snapshot({ catalog: true });
  assert.deepEqual(catalog.chartTypeSettings.footprint.mode, { kind: 'choice', options: ['bidask', 'delta', 'volume'], default: 'bidask' });
  assert.deepEqual(catalog.chartTypeSettings.footprint.rowTicks, { kind: 'int', min: 0, max: 10000, default: 0 });
  assert.equal(catalog.chartTypeSettings.candlestick, undefined);
  const bad = await actions.run('set_chart_type', { type: 'footprint', options: { mode: 'heat', depth: 3 } });
  assert.ok(bad.isError);
  assert.match(textOf(bad), /mode must be one of bidask, delta, volume; there is no setting depth; .*footprint takes \{"mode"/);
  assert.equal(chart.type, 'candlestick', 'a refused call changes nothing');
  assert.match(textOf(await actions.run('set_chart_type', { type: 'line', options: { mode: 'delta' } })), /line has no settings; the types that have some are .*footprint/);
  const ok = JSON.parse(textOf(await actions.run('set_chart_type', { type: 'footprint', options: { mode: 'delta', rowTicks: 5, poc: true } })));
  assert.deepEqual(ok, { chartType: 'footprint', options: { mode: 'delta', rowTicks: 5 } }, 'a setting left at its default is not repeated');
  assert.deepEqual(widget.state.typeOptions.footprint, { mode: 'delta', rowTicks: 5, poc: true });
  assert.deepEqual(actions.snapshot().chartTypeOptions, { mode: 'delta', rowTicks: 5 });
  await actions.run('set_chart_type', { type: 'footprint', options: null });
  assert.equal(actions.snapshot().chartTypeOptions, undefined, 'null puts the defaults back');
});

test('assistant actions: update_drawing moves and recolors a drawing in one undo step', async () => {
  const { actions, chart } = fakeWidget();
  const { ref } = JSON.parse(textOf(await actions.run('add_drawing', { tool: 'trend', points: [{ time: T0, price: 100 }, { time: T0 + HOUR, price: 101 }] })));
  const moved = JSON.parse(textOf(await actions.run('update_drawing', { ref, points: [{ time: T0 + 2 * HOUR, price: 102 }, { time: T0 + 3 * HOUR, price: 103 }], color: '#c33' })));
  assert.deepEqual(chart.drawings.items[0].points, [{ t: T0 + 2 * HOUR, p: 102 }, { t: T0 + 3 * HOUR, p: 103 }]);
  assert.equal(moved.color, '#c33');
  assert.equal(moved.points[0].time, isoTime(T0 + 2 * HOUR, chart.zone));
  assert.match(textOf(await actions.run('update_drawing', { ref, points: [{ time: T0, price: 1 }] })), /trend has 2 points; give all 2, not 1/);
  assert.match(textOf(await actions.run('update_drawing', { ref })), /give the new points, a color, or both/);
  assert.match(textOf(await actions.run('update_drawing', { ref: 'd999', color: 'red' })), /no drawing d999/);
  chart.drawings.undo();
  assert.deepEqual(chart.drawings.items[0].points, [{ t: T0, p: 100 }, { t: T0 + HOUR, p: 101 }]);
  assert.equal(chart.drawings.items[0].color, null);
});

/* ───── analyze ───── */

/** analyze's answer as { notes, tables }: the # lines, and each CSV block as rows of fields keyed by its header. */
function analysis(body) {
  const notes = [];
  const tables = [];
  let current = null;
  for (const line of body.split('\n')) {
    if (line.startsWith('#')) {
      notes.push(line);
      current = null;
    } else if (!current) {
      current = { header: line.split(','), rows: [] };
      tables.push(current);
    } else current.rows.push(Object.fromEntries(line.split(',').map((v, k) => [current.header[k], v])));
  }
  return { notes, tables };
}

test('assistant analyze: statistics of formulas over a range, with where, by, top and correlate', async () => {
  const { actions, chart } = fakeWidget();
  const run = async (input) => {
    const result = await actions.run('analyze', input);
    assert.ok(!result.isError, textOf(result));
    return analysis(textOf(result));
  };
  // volume is 1000 + i: over the last ten bars 1290 … 1299.
  let { notes, tables } = await run({ values: { vol: 'volume', body: 'close - open', up: 'close > open' }, last: 10 });
  assert.match(notes[0], /^# FABLE 1h: 10 bars from 2026-11-14T11:00:00\+09:00 to 2026-11-14T20:00:00\+09:00$/);
  const [vol, body, up] = tables[0].rows;
  assert.deepEqual(
    { ...vol },
    { value: 'vol', count: '10', unknown: '0', mean: '1294.5', median: '1294.5', stdev: '3.02765', min: '1290', min_time: isoTime(T0 + 290 * HOUR, chart.zone), max: '1299', max_time: isoTime(T0 + 299 * HOUR, chart.zone), sum: '12945', first: '1290', last: '1299' },
  );
  assert.equal(body.mean, '0.5');
  assert.equal(body.stdev, '0');
  assert.equal(up.mean, '1', 'a condition counts as 1 or 0');

  // Unknown values (a window still filling) are left out and counted.
  ({ tables } = await run({ values: { avg: 'sma(volume, 5)' }, last: 300 }));
  assert.equal(tables[0].rows[0].unknown, '4');
  assert.equal(tables[0].rows[0].count, '296');

  ({ notes, tables } = await run({ values: { vol: 'volume' }, last: 10, where: 'volume % 2 == 0' }));
  assert.match(notes[0], /; 5 of them where volume % 2 == 0/);
  assert.equal(tables[0].rows[0].count, '5');
  assert.equal(tables[0].rows[0].min, '1290');

  // Groups on the chart's clock (Tokyo): the first bar is 09:00 on Monday 2 November.
  ({ notes, tables } = await run({ values: { vol: 'volume' }, by: 'weekday' }));
  const days = tables[1].rows;
  assert.deepEqual(days.map((r) => r.weekday), ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
  const monday = [...Array(300).keys()].filter((i) => new Date(T0 + i * HOUR + 9 * HOUR).getUTCDay() === 1);
  assert.equal(days[0].count, String(monday.length));
  assert.equal(days[0].min, '1000');
  assert.equal(days.reduce((acc, r) => acc + Number(r.count), 0), 300);
  ({ tables } = await run({ values: { vol: 'volume' }, by: 'hour', from: '2026-11-02T09:00', to: '2026-11-02T11:00' }));
  assert.deepEqual(tables[1].rows.map((r) => [r.hour, r.sum]), [['09:00', '1000'], ['10:00', '1001'], ['11:00', '1002']]);

  ({ notes, tables } = await run({ values: { vol: 'volume', neg: '-volume' }, top: 2, correlate: true }));
  assert.match(notes.at(-2), /the 2 bars with the largest vol, then the 2 with the smallest/);
  assert.deepEqual(tables[1].rows.map((r) => [r.kind, r.rank, r.vol]), [['largest', '1', '1299'], ['largest', '2', '1298'], ['smallest', '1', '1000'], ['smallest', '2', '1001']]);
  assert.equal(tables[1].rows[0].time, isoTime(T0 + 299 * HOUR, chart.zone));
  assert.deepEqual(tables[2].rows, [{ value: 'vol', vol: '1', neg: '-1.000' }, { value: 'neg', vol: '-1.000', neg: '1' }]);

  const none = textOf(await actions.run('analyze', { values: { vol: 'volume' }, where: 'volume < 0' }));
  assert.match(none, /no bar meets the condition/);
});

test('assistant analyze: formula errors say where, and bad requests say what is allowed', async () => {
  const { actions } = fakeWidget();
  const fails = async (input, pattern) => {
    const result = await actions.run('analyze', input);
    assert.ok(result.isError, JSON.stringify(input));
    assert.match(textOf(result), pattern);
  };
  await fails({ values: { x: 'smaa(close, 3)' } }, /^values\.x: Unknown function .smaa.*\(line 1, column 1\)$/);
  await fails({ values: { x: 'close' }, where: 'close >' }, /^where: .*\(line 1, column \d+\)$/);
  await fails({ values: { x: 'close' }, where: 'close' }, /where must be a condition/);
  await fails({ values: {} }, /at least one formula/);
  await fails({ values: Object.fromEntries([...Array(9).keys()].map((k) => [`v${k}`, 'close'])) }, /at most 8 values/);
  await fails({ values: { 'my value': 'close' } }, /a value's name is a word/);
  await fails({ values: { x: 3 } }, /values\.x should be string/);
  await fails({ values: { x: 'close' }, from: '2031-01-01' }, /no bars in that range/);
  await fails({ values: { x: 'close' }, versus: 'NOPE' }, /no symbol NOPE/);
  await fails({ values: { x: 'close' }, versus: 'FABLE' }, /the chart's own symbol/);
});

test('assistant analyze: versus another symbol pairs bars by time, and never past the replay', async () => {
  const { actions, widget } = fakeWidget();
  // The other symbol: volume 2 × ours + 5, close the mirror image of ours; one bar more than the chart at the end, one
  // bar missing in the middle.
  const other = new BarData();
  const d = widget.chart.data;
  for (let i = 0; i <= d.length; i++) {
    if (i === 100) continue;
    const t = T0 + i * HOUR;
    const close = i < d.length ? d.close[i] : 0;
    other.push(t, 1, 1, 1, -close, 2 * (1000 + i) + 5);
  }
  const asked = [];
  widget.feed = {
    symbols: [{ id: 'FABLE' }, { id: 'MIRROR' }, { id: 'DAILY' }],
    symbol(id) {
      return this.symbols.find((s) => s.id === id);
    },
    timeframes: (id) => (id === 'DAILY' ? ['1D'] : ['1h']),
    async history(id, tf) {
      asked.push([id, tf]);
      return other;
    },
  };
  const { actions: acts } = { actions: createActions(widget) };
  const res = await acts.run('analyze', { values: { vol: 'volume', close: 'close' }, versus: 'MIRROR' });
  assert.ok(!res.isError, textOf(res));
  const { notes, tables } = analysis(textOf(res));
  assert.deepEqual(asked, [['MIRROR', '1h']]);
  assert.match(notes.at(-1), /^# versus MIRROR: the same formulas on its 1h bars, paired with these bars by time$/);
  assert.deepEqual(tables.at(-1).rows.map((r) => [r.value, r.pairs, r.correlation]), [['vol', '299', '1.000'], ['close', '299', '-1.000']], 'one bar has no partner');
  assert.match(textOf(await acts.run('analyze', { values: { vol: 'volume' }, versus: 'DAILY' })), /DAILY has no 1h bars; it has 1D/);

  // During a replay the chart's last bar is where it stands: nothing of the other symbol from then on is used.
  widget.replay = () => ({ time: T0 + 299 * HOUR + 1, playing: false });
  const cut = analysis(textOf(await acts.run('analyze', { values: { vol: 'volume' }, versus: 'MIRROR' })));
  assert.match(cut.notes[0], /a replay is on: only the bars it has shown/);
  assert.match(cut.notes.at(-1), /none from 2026-11-14T20:00:00\+09:00 on, where the replay stands/);
  assert.equal(cut.tables.at(-1).rows[0].pairs, '298');
  void actions;
});

test('assistant panel: Markdown is escaped before it is formatted', () => {
  const html = renderMarkdown('**High** at `41,000` <script>alert(1)</script>\n\n- one\n- two\n\n| a | b |\n|---|---|\n| 1 | 2 |');
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('<strong>High</strong>') && html.includes('<code>41,000</code>'));
  assert.ok(html.includes('<ul><li>one</li><li>two</li></ul>'));
  assert.ok(html.includes('<table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr></table>'));
  assert.equal(renderMarkdown('```\n<b>x</b>\n```'), '<pre><code>&lt;b&gt;x&lt;/b&gt;</code></pre>');
  assert.equal(describeTool('set_timeframe', { timeframe: '4h' }, 'ja'), '時間足を 4h に');
  assert.equal(describeTool('add_indicator', { id: 'bb', inputs: { length: 30 } }, 'en'), 'Adding BB (length 30)');
  for (const name of TOOL_NAMES) assert.notEqual(describeTool(name, {}, 'ja'), name, `${name} has words`);
});

test('assistant client: an event stream is split into events whatever the chunk boundaries', () => {
  const events = [];
  const feed = sseParser((e) => events.push(e));
  const stream = ': open\n\ndata: {"type":"text","text":"a\\nb"}\n\ndata: {"type":"done"}\n\ndata: {broken\n\n';
  for (let i = 0; i < stream.length; i += 3) feed(stream.slice(i, i + 3));
  assert.deepEqual(events, [{ type: 'text', text: 'a\nb' }, { type: 'done' }]);
});

/* ───────────── Bridge ───────────── */

test('bridge helpers: .env files, lines, and what a page may hand back to Claude', () => {
  assert.deepEqual(parseEnvFile('# c\nexport A=1\nB = "two words"\nC=x # note\nD=\'q\'\nbad line\n'), { A: '1', B: 'two words', C: 'x', D: 'q' });
  const lines = [];
  const read = lineReader((l) => lines.push(l));
  read('{"a":1}\n{"b"');
  read(':2}\n\n');
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}']);
  assert.deepEqual(normalizeResult({ content: [{ type: 'text', text: 'ok' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }, { type: 'image', data: 'x', mimeType: 'image/svg+xml' }, { type: 'resource' }] }), {
    content: [{ type: 'text', text: 'ok' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }],
  });
  assert.deepEqual(normalizeResult(null), { content: [{ type: 'text', text: 'done' }] });
  assert.deepEqual(normalizeResult({ isError: true }), { content: [{ type: 'text', text: 'failed' }], isError: true });
});

/**
 * A stand-in for `claude -p` with stream-json: it starts the MCP server it is given (the real tools/kiseki-mcp.mjs), and
 * for each message calls one chart tool through it and answers with what the tool returned. It writes how it was started
 * (arguments, whether an API key was in its environment) to FAKE_CLAUDE_LOG.
 */
const FAKE_CLAUDE = `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('9.9.9 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max', email: 'someone@example.com' })); process.exit(0); }
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args, apiKey: process.env.ANTHROPIC_API_KEY ?? null }) + '\\n');
const config = JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers.kiseki;
const server = spawn(config.command, config.args, { env: { ...process.env, ...config.env }, stdio: ['pipe', 'pipe', 'inherit'] });
const waiting = new Map();
let next = 1;
createInterface({ input: server.stdout }).on('line', (line) => { const m = JSON.parse(line); waiting.get(m.id)?.(m); });
const rpc = (method, params) => new Promise((resolve) => { const id = next++; waiting.set(id, resolve); server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n'); });
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '1' } });
const { result: { tools } } = await rpc('tools/list', {});
out({ type: 'system', subtype: 'init', model: 'claude-fake-1', mcp_servers: [{ name: 'kiseki', status: 'connected' }], tools: tools.map((t) => 'mcp__kiseki__' + t.name) });
let stop = null;
createInterface({ input: process.stdin }).on('line', async (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') { stop?.(); return; }
  const text = msg.message.content[0].text;
  const ask = /SLOW/.test(text);
  out({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } });
  out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'On it. ' } } });
  out({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', name: 'mcp__kiseki__set_timeframe' } } });
  if (ask) { await new Promise((r) => (stop = r)); out({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['[internal] interrupted'] }); return; }
  const { result } = await rpc('tools/call', { name: 'set_timeframe', arguments: { timeframe: '4h' } });
  out({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.25, resetsAt: 1 } } } });
  out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Tool said: ' + result.content[0].text + (text.includes('<chart_state>') ? ' (with state)' : '') } } });
  out({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.0123, usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 7 }, duration_ms: 42 });
});
`;

let dir;
let fakeBin;
let logFile;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kiseki-bridge-test-'));
  fakeBin = join(dir, 'claude');
  logFile = join(dir, 'log.jsonl');
  await writeFile(fakeBin, FAKE_CLAUDE);
  await chmod(fakeBin, 0o755);
});
after(() => rm(dir, { recursive: true, force: true }));

/** A server with the bridge on a free port, the fake claude, and no Keychain item or key unless given. */
async function bridgeServer(extraEnv = {}) {
  let bridge;
  const server = createServer(async (req, res) => {
    if (!(await bridge.handle(req, res))) res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, KISEKI_CLAUDE_BIN: fakeBin, FAKE_CLAUDE_LOG: logFile, KISEKI_KEYCHAIN_SERVICE: `kiseki-test-none-${process.pid}`, ...extraEnv };
  bridge = createClaudeBridge({ root, port, env });
  const base = `http://127.0.0.1:${port}/api/claude`;
  const post = (path, body, headers = {}) => fetch(`${base}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-kiseki-bridge': '1', ...headers }, body: JSON.stringify(body) });
  return {
    base,
    post,
    bridge,
    async close() {
      bridge.close();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

/** Send a message and collect the turn's events, answering tool calls with `answer`. */
async function turn(srv, body, answer = (e) => ({ content: [{ type: 'text', text: `ran ${e.name} ${JSON.stringify(e.input)}` }] }), onOpen = null) {
  const res = await srv.post('chat', body);
  if (res.status !== 200) assert.fail(`chat answered ${res.status}: ${await res.text()}`);
  const events = [];
  const parse = sseParser((e) => {
    events.push(e);
    if (e.type === 'tool') srv.post('tool-result', { conversation: body.conversation, id: e.id, result: answer(e) });
  });
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  onOpen?.();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    parse(value);
  }
  return events;
}

const lastLog = async () => JSON.parse((await readFile(logFile, 'utf8')).trim().split('\n').at(-1));

test('bridge: a turn goes page → Claude Code → MCP server → page and back', async () => {
  const srv = await bridgeServer({ ANTHROPIC_API_KEY: 'sk-ant-should-not-leak' });
  try {
    const status = await (await fetch(`${srv.base}/status`)).json();
    assert.equal(status.cli.version, '9.9.9');
    assert.deepEqual(status.subscription, { available: true, plan: 'max' });
    assert.equal(status.api.source, 'env');
    assert.ok(!JSON.stringify(status).includes('example.com'), 'the account e-mail stays private');

    const events = await turn(srv, { conversation: 'conv-00000001', text: 'switch to 4h', context: { symbol: 'FABLE' }, backend: 'subscription', model: 'sonnet', effort: 'low' });
    const types = events.map((e) => e.type);
    assert.deepEqual(types.filter((t) => t !== 'text_start'), ['model', 'text', 'tool_start', 'tool', 'limits', 'text', 'done']);
    const tool = events.find((e) => e.type === 'tool');
    assert.deepEqual([tool.name, tool.input], ['set_timeframe', { timeframe: '4h' }]);
    assert.equal(events.find((e) => e.type === 'tool_start').name, 'set_timeframe');
    assert.equal(events.filter((e) => e.type === 'text').map((e) => e.text).join(''), 'On it. Tool said: ran set_timeframe {"timeframe":"4h"} (with state)');
    const done = events.at(-1);
    assert.equal(done.ok, true);
    assert.equal(done.costUsd, 0.0123);
    assert.deepEqual(done.usage, { input: 15, output: 7 });
    assert.equal(events.find((e) => e.type === 'limits').windows.five_hour.utilization, 0.25);

    const started = await lastLog();
    assert.equal(started.apiKey, null, 'on the subscription no API key reaches Claude Code');
    assert.ok(!started.args.includes('--bare'));
    const arg = (name) => started.args[started.args.indexOf(name) + 1];
    assert.equal(arg('--model'), 'sonnet');
    assert.equal(arg('--effort'), 'low');
    assert.equal(arg('--tools'), '', 'no built-in tools: only the chart');
    assert.equal(arg('--allowedTools'), 'mcp__kiseki');
    assert.equal(arg('--permission-mode'), 'dontAsk');
    assert.ok(started.args.includes('--strict-mcp-config') && started.args.includes('--no-session-persistence'));
    assert.deepEqual(JSON.parse(arg('--settings')), { crossSessionInbound: 'refuse' }, "other sessions' messages are turned away");

    // The same conversation keeps its process; a second message is a second turn in it.
    const again = await turn(srv, { conversation: 'conv-00000001', text: 'again', backend: 'subscription', model: 'sonnet', effort: 'low' });
    assert.equal(again.at(-1).type, 'done');
    assert.equal((await readFile(logFile, 'utf8')).trim().split('\n').length, 1, 'no second process');
    assert.equal(srv.bridge.conversations.size, 1);
    // Another model is another process.
    await turn(srv, { conversation: 'conv-00000001', text: 'x', backend: 'subscription', model: 'haiku', effort: 'low' });
    assert.equal((await readFile(logFile, 'utf8')).trim().split('\n').length, 2);
    // The old process ending must not take the new one off the list (it would be left running, out of reach).
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(srv.bridge.conversations.size, 1);
    assert.equal(srv.bridge.conversations.get('conv-00000001').model, 'haiku');
  } finally {
    await srv.close();
  }
});

test('bridge: pay as you go uses --bare with the key, or a helper command that keeps the key out of the bridge', async () => {
  let srv = await bridgeServer({ ANTHROPIC_API_KEY: 'sk-ant-test-key' });
  try {
    await turn(srv, { conversation: 'conv-api-0001', text: 'hi', backend: 'api' });
    const started = await lastLog();
    assert.equal(started.args[0], '--bare');
    assert.equal(started.apiKey, 'sk-ant-test-key');
    assert.deepEqual(JSON.parse(started.args[started.args.indexOf('--settings') + 1]), { crossSessionInbound: 'refuse' }, 'the key is not repeated in the arguments');
  } finally {
    await srv.close();
  }
  srv = await bridgeServer({ KISEKI_API_KEY_COMMAND: 'op read "op://Private/Anthropic/credential"' });
  try {
    const status = await (await fetch(`${srv.base}/status`)).json();
    assert.deepEqual(status.api, { available: true, source: 'command' });
    await turn(srv, { conversation: 'conv-api-0002', text: 'hi', backend: 'api' });
    const started = await lastLog();
    assert.equal(started.apiKey, null);
    assert.deepEqual(JSON.parse(started.args[started.args.indexOf('--settings') + 1]), { crossSessionInbound: 'refuse', apiKeyHelper: 'op read "op://Private/Anthropic/credential"' });
  } finally {
    await srv.close();
  }
  srv = await bridgeServer();
  try {
    const status = await (await fetch(`${srv.base}/status`)).json();
    assert.equal(status.api.available, false);
    const res = await srv.post('chat', { conversation: 'conv-api-0003', text: 'hi', backend: 'api' });
    assert.equal(res.status, 503);
    assert.match((await res.json()).error, /Keychain/);
  } finally {
    await srv.close();
  }
});

test('bridge: stopping a turn ends it as stopped, without the internal error text', async () => {
  const srv = await bridgeServer();
  try {
    const events = await turn(srv, { conversation: 'conv-stop-0001', text: 'SLOW', backend: 'subscription' }, undefined, () => setTimeout(() => srv.post('stop', { conversation: 'conv-stop-0001' }), 150));
    const done = events.at(-1);
    assert.equal(done.type, 'done');
    assert.equal(done.stopped, true);
    assert.equal(done.ok, false);
    assert.equal(done.error, null);
  } finally {
    await srv.close();
  }
});

test('bridge: only this machine and its own pages get in', async () => {
  const srv = await bridgeServer();
  try {
    const port = new URL(srv.base).port;
    const raw = (path, { method = 'GET', headers = {}, body } = {}) =>
      new Promise((resolve, reject) => {
        // fetch() will not let a page set Host, so speak HTTP directly
        import('node:http').then(({ request }) => {
          const req = request({ host: '127.0.0.1', port, path: `/api/claude/${path}`, method, headers }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          });
          req.on('error', reject);
          req.end(body);
        });
      });
    assert.equal(await raw('status', { headers: { host: `evil.example:${port}` } }), 403, 'DNS rebinding: a foreign Host');
    assert.equal(await raw('status', { headers: { host: `localhost:${port}`, origin: 'https://evil.example' } }), 403, 'another site');
    assert.equal(await raw('status', { headers: { host: `localhost:${port}` } }), 200);
    const json = { host: `localhost:${port}`, 'content-type': 'application/json' };
    assert.equal(await raw('reset', { method: 'POST', headers: json, body: '{}' }), 405, 'no custom header: a form post from anywhere');
    assert.equal(await raw('reset', { method: 'OPTIONS', headers: json }), 403, 'preflights are refused');
    assert.equal(await raw('reset', { method: 'POST', headers: { ...json, 'x-kiseki-bridge': '1' }, body: '{}' }), 200);
    assert.equal(await raw('mcp/call', { method: 'POST', headers: { ...json, 'x-kiseki-token': 'guess' }, body: '{}' }), 403, 'the MCP route needs the startup token');
    assert.equal((await srv.post('chat', { conversation: 'x', text: 'hi' })).status, 400, 'a malformed conversation id');
    assert.equal((await srv.post('chat', 'not an object')).status, 400);
  } finally {
    await srv.close();
  }
});

test('kiseki-mcp: lists the chart tools over stdio', async () => {
  const child = spawn(process.execPath, [join(root, 'tools/kiseki-mcp.mjs')], { env: { ...process.env, KISEKI_BRIDGE_URL: 'http://127.0.0.1:9/nowhere', KISEKI_TOKEN: 't', KISEKI_CONVERSATION: 'c' } });
  const replies = [];
  const done = new Promise((resolve) => {
    child.stdout.on('data', lineReader((line) => {
      replies.push(JSON.parse(line));
      if (replies.length === 4) resolve();
    }));
  });
  const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_bars', arguments: {} } });
  send({ jsonrpc: '2.0', id: 4, method: 'resources/list' });
  await done;
  child.kill();
  const byId = new Map(replies.map((r) => [r.id, r]));
  assert.equal(byId.get(1).result.serverInfo.name, 'kiseki');
  assert.equal(byId.get(2).result.tools.length, TOOLS.length);
  assert.equal(byId.get(2).result.tools.find((t) => t.name === 'capture_chart').annotations.readOnlyHint, true);
  assert.equal(byId.get(3).result.isError, true, 'no bridge: an error result, not a crash');
  assert.match(byId.get(3).result.content[0].text, /could not reach the chart/);
  assert.equal(byId.get(4).error.code, -32601);
});
