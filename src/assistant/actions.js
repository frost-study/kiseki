/**
 * Runs Claude's tools (schema.js) on a full chart widget, through its public API (createChartWidget's return value).
 *
 *   const actions = createActions(widget);
 *   actions.snapshot()                       // the <chart_state> sent with each message
 *   await actions.run('set_timeframe', { timeframe: '4h' })
 *     // → { content: [{ type: 'text', text }] }   or an image block, or isError: true with the reason
 *
 * Results use the MCP content shape ({ type: 'text', text } / { type: 'image', data, mimeType }), which is what the
 * bridge hands back to Claude Code.
 */
import { drawingTools, indicators as indicatorDefs, seriesTypes, strategies } from '../core/Registry.js';
import { offsetAt, wallToUtc } from '../core/timezone.js';
import { TIMEFRAMES, timeframeById } from '../data/timeframes.js';
import { FORMULA_FUNCTIONS, FORMULA_SERIES } from '../formula/Formula.js';
import { BUY_IMBALANCE, SELL_IMBALANCE, findImbalances, niceTicks, rowPrice, stackedImbalances } from '../orderflow/footprint.js';
import { OrderFlow } from '../orderflow/OrderFlow.js';
import { TOOLS } from './schema.js';

const MAX_ROWS = 500;
const CAPTURE_WIDTH = 1280;
const byName = new Map(TOOLS.map((tool) => [tool.name, tool]));

/* ───────────── Times ───────────── */

/** An instant as ISO 8601 in a zone ('2026-12-13T10:00:00+09:00'); milliseconds only when there are some. */
export function isoTime(time, zone) {
  if (!Number.isFinite(time)) return null;
  const off = offsetAt(zone, time);
  const wall = new Date(time + off).toISOString();
  const body = time % 1000 ? wall.slice(0, 23) : wall.slice(0, 19);
  if (!off) return `${body}Z`;
  const abs = Math.abs(off) / 60_000;
  return `${body}${off < 0 ? '-' : '+'}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

/** A time from Claude: epoch ms, ISO with an offset, or ISO without one (read on the chart zone's clock). */
export function parseTime(value, zone) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`not a time: ${value}`);
    return value;
  }
  let text = String(value ?? '').trim().replace(' ', 'T');
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) text += 'T00:00:00';
  if (/^\d+$/.test(text)) return Number(text);
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    const t = Date.parse(text);
    if (Number.isNaN(t)) throw new Error(`not a time: ${value}`);
    return t;
  }
  const wall = Date.parse(`${text}Z`);
  if (Number.isNaN(wall)) throw new Error(`not a time: ${value} (use ISO 8601, such as 2026-12-01T09:00)`);
  return wallToUtc(zone, wall);
}

/* ───────────── Input checks ───────────── */

/**
 * A light check of a tool input against its JSON Schema (types, required keys, enums, ranges, unknown keys), so a
 * mistaken call gets a clear message back instead of doing something odd.
 * @returns {string|null} what is wrong, or null
 */
export function checkInput(schema, value, path = 'input') {
  const types = [].concat(schema.type ?? []);
  const kind = Array.isArray(value) ? 'array' : value === null ? 'null' : Number.isInteger(value) ? 'integer' : typeof value;
  if (types.length && !types.some((t) => t === kind || (t === 'number' && kind === 'integer'))) return `${path} should be ${types.join(' or ')}, not ${kind}`;
  if (schema.enum && !schema.enum.includes(value)) return `${path} should be one of ${schema.enum.join(', ')}`;
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) return `${path} should be at least ${schema.minimum}`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${path} should be at most ${schema.maximum}`;
  }
  if (kind === 'array') {
    if (schema.minItems !== undefined && value.length < schema.minItems) return `${path} needs at least ${schema.minItems} items`;
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${path} takes at most ${schema.maxItems} items`;
    for (let i = 0; i < value.length && schema.items; i++) {
      const problem = checkInput(schema.items, value[i], `${path}[${i}]`);
      if (problem) return problem;
    }
  }
  if (kind === 'object') {
    for (const key of schema.required ?? []) if (value[key] === undefined) return `${path}.${key} is required`;
    for (const [key, v] of Object.entries(value)) {
      const sub = schema.properties?.[key];
      if (sub) {
        const problem = checkInput(sub, v, `${path}.${key}`);
        if (problem) return problem;
      } else if (schema.additionalProperties === false) {
        return `${path} has no "${key}" (it takes ${Object.keys(schema.properties ?? {}).join(', ') || 'nothing'})`;
      } else if (typeof schema.additionalProperties === 'object') {
        const problem = checkInput(schema.additionalProperties, v, `${path}.${key}`);
        if (problem) return problem;
      }
    }
  }
  return null;
}

/* ───────────── Helpers ───────────── */

const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] });
const fail = (message) => ({ content: [{ type: 'text', text: message }], isError: true });

/** What went wrong, and for a formula where: the place is what lets the text be corrected. */
const where = (e) => {
  let message = e?.message || String(e);
  if (e?.rule && message.startsWith(`${e.rule}: `)) message = message.slice(e.rule.length + 2); // a RuleError names its rule first
  return Number.isFinite(e?.line) ? `${message} (line ${e.line}, column ${e.col})` : message;
};

/** A color for the chart: palette indices stay numbers, anything else is a CSS color string. */
const colorOf = (value) => (/^\d+$/.test(String(value)) ? Number(value) : String(value));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition, timeout = 6000) {
  const end = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > end) return false;
    await sleep(40);
  }
  return true;
}

/** Text of a value with a fixed number of decimals, without trailing noise. */
function num(value, digits) {
  if (!Number.isFinite(value)) return '';
  return digits === undefined ? String(+value.toPrecision(10)) : value.toFixed(digits);
}

/** The values an indicator holds for bar i, by plot key. */
function plotKeys(ind) {
  return ind.def.plots.filter((p) => p.key && (p.type !== 'custom' || p.key)).map((p) => ({ key: p.key, column: p.column }));
}

/* ───────────── The actions ───────────── */

/**
 * @param {ReturnType<import('../widgets/chart.js').createChartWidget>} widget
 */
export function createActions(widget) {
  const { chart, feed, state } = widget;
  const zone = () => chart.zone;
  const iso = (t) => isoTime(t, zone());
  const time = (v) => parseTime(v, zone());
  const precision = () => chart.main?.precision ?? 2;
  const price = (v) => num(v, precision());

  const findIndicator = (ref) => chart.indicators.find((i) => i.id === ref) ?? (chart.indicators.filter((i) => i.def.id === ref).length === 1 ? chart.indicators.find((i) => i.def.id === ref) : null);

  function zoneName() {
    const z = zone();
    const off = offsetAt(z, Date.now()) / 60_000;
    const sign = off < 0 ? '-' : '+';
    const label = `UTC${sign}${String(Math.floor(Math.abs(off) / 60)).padStart(2, '0')}:${String(Math.abs(off) % 60).padStart(2, '0')}`;
    return typeof z === 'number' ? label : `${z.id ?? z.name ?? 'local'} (${label})`;
  }

  function lastBar() {
    const d = chart.data;
    const n = d.length;
    if (!n) return null;
    const i = n - 1;
    return { time: iso(d.time[i]), open: +price(d.open[i]), high: +price(d.high[i]), low: +price(d.low[i]), close: +price(d.close[i]), volume: d.volume[i] };
  }

  function visible() {
    const d = chart.data;
    if (!d.length) return null;
    const [a, b] = chart.visibleBars();
    if (b < a) return null;
    let hi = -Infinity;
    let lo = Infinity;
    for (let i = a; i <= b; i++) {
      if (d.high[i] > hi) hi = d.high[i];
      if (d.low[i] < lo) lo = d.low[i];
    }
    return { from: iso(d.time[a]), to: iso(d.time[b]), bars: b - a + 1, high: +price(hi), low: +price(lo) };
  }

  function catalog() {
    return {
      symbols: feed.symbols.map((s) => ({ id: s.id, description: s.description, ...(s.static ? { imported: true } : {}) })),
      timeframes: feed.timeframes(state.symbol),
      chartTypes: seriesTypes.list().filter((s) => !s.hidden).map((s) => s.id),
      indicators: indicatorDefs
        .list()
        .filter((def) => !def.hidden)
        .map((def) => ({
          id: def.id,
          name: def.name ?? def.title ?? def.id,
          pane: def.overlay ? 'price' : 'own',
          inputs: Object.fromEntries(
            Object.entries(def.inputs ?? {})
              .filter(([, spec]) => spec.type !== 'data')
              .map(([key, spec]) => [key, spec.options ? { default: spec.default, options: spec.options.map((o) => o.value ?? o) } : spec.default]),
          ),
          plots: def.plots.filter((p) => p.key && p.type !== 'custom').map((p) => p.key),
        })),
      drawingTools: drawingTools.list().map((tool) => ({ id: tool.id, points: tool.points })),
      // What a formula (the 'formula' indicator's expr, and the rules of a backtest) can be written with.
      formula: {
        series: FORMULA_SERIES.map((item) => item.name),
        functions: FORMULA_FUNCTIONS.map((fn) => fn.signature),
        syntax: 'x[n] is x n bars ago (n >= 0: a formula cannot look ahead) · + - * / % ^ · < <= > >= == != · and or not · c ? a : b · one statement per line; `name = expr` defines a variable, a bare expression is an output',
      },
      strategies: strategies
        .list()
        .filter((def) => !def.hidden)
        .map((def) => ({
          id: def.id,
          description: def.description ?? def.title ?? def.name,
          inputs: Object.fromEntries(Object.entries(def.inputs ?? {}).map(([key, spec]) => [key, spec.options ? { default: spec.default, options: spec.options.map((o) => o[0] ?? o) } : spec.default])),
        })),
    };
  }

  /** The practice account in a few numbers (null when no practice is on). */
  function account() {
    const practice = widget.practice;
    const broker = practice?.active ? practice.broker : null;
    if (!broker) return null;
    const { qty, avgPrice, side } = broker.position;
    return {
      position: side === 'flat' ? 'flat' : { side, qty: Math.abs(qty), avgPrice: +price(avgPrice) },
      ...(broker.stop != null ? { stop: +price(broker.stop) } : {}),
      ...(broker.target != null ? { target: +price(broker.target) } : {}),
      equity: +num(broker.equity, 2),
      profit: +num(broker.equity - broker.capital, 2),
      openProfit: +num(broker.unrealized, 2),
      waitingOrders: broker.orders.length,
      fills: broker.fills.length,
    };
  }

  /** What the chart shows: sent ahead of each message and returned by get_chart_state. */
  function snapshot({ catalog: withCatalog = false } = {}) {
    const player = widget.replay?.();
    const tf = timeframeById.get(state.tf);
    const sym = feed.symbol(state.symbol);
    const out = {
      symbol: state.symbol,
      description: sym?.description,
      timeframe: state.tf,
      chartType: chart.type,
      timeZone: zoneName(),
      bars: chart.data.length,
      last: lastBar(),
      visible: visible(),
      priceScale: { mode: chart.scaleMode, auto: chart.panes[0].scale.auto },
      indicators: chart.indicators
        .filter((i) => !i.def.hidden || i.def.id === 'compare')
        .map((i) => {
          const inputs = Object.fromEntries(Object.entries(i.inputs).filter(([key]) => i.def.inputs?.[key]?.type !== 'data' && key !== 'source'));
          return { ref: i.id, id: i.def.id, ...(Object.keys(inputs).length ? { inputs } : {}), ...(i.visible ? {} : { hidden: true }) };
        }),
      drawings: chart.drawings.items.map((it) => ({ ref: it.id, tool: it.tool, points: it.points.map((p) => ({ time: iso(p.t), price: +price(p.p) })), ...(it.color ? { color: it.color } : {}) })),
      priceLines: chart.priceLines.map((l) => ({ ref: l.id, price: +price(l.price), ...(l.title ? { title: l.title } : {}) })),
      compare: state.compare ?? [],
      live: state.live,
      replay: player ? { at: iso(player.time), playing: !!player.playing, done: !!player.done } : null,
      display: { theme: state.theme, scheme: state.scheme, language: state.lang },
    };
    const tested = widget.tester?.result;
    if (tested) out.backtest = { strategy: tested.title, netProfitPct: +num(tested.stats.netProfitPct, 2), trades: tested.stats.trades };
    const practising = account();
    if (practising) out.practice = practising;
    // Whether get_order_flow has anything to read, without building it (the feed makes it on first use).
    if ((typeof feed.orderFlow === 'function' && !sym?.static) || chart.orderflow?.hasTrades || chart.orderflow?.hasBook) out.orderFlow = 'recent hours: get_order_flow';
    if (tf?.ticks === 1) out.note = 'raw ticks: open = high = low = close';
    if (withCatalog) out.catalog = catalog();
    return out;
  }

  /* ───── Reading ───── */

  function barsCsv({ from, to, last, visible: onScreen }) {
    const d = chart.data;
    const n = d.length;
    if (!n) return 'no bars';
    let a;
    let b;
    if (onScreen) [a, b] = chart.visibleBars();
    else if (from !== undefined || to !== undefined) {
      a = from === undefined ? 0 : d.lowerBound(time(from));
      b = to === undefined ? n - 1 : d.lowerBound(time(to) + 1) - 1;
    } else {
      b = n - 1;
      a = Math.max(0, n - (last ?? 100));
    }
    a = Math.max(0, a);
    b = Math.min(n - 1, b);
    if (b < a) return 'no bars in that range';
    const count = b - a + 1;
    const group = Math.ceil(count / MAX_ROWS);
    const lines = [];
    if (group > 1) lines.push(`# ${count} bars, merged ${group} at a time into ${Math.ceil(count / group)} rows (time of the first, its open, highest high, lowest low, last close, total volume)`);
    lines.push('time,open,high,low,close,volume');
    for (let i = a; i <= b; i += group) {
      const j = Math.min(b, i + group - 1);
      let hi = -Infinity;
      let lo = Infinity;
      let vol = 0;
      for (let k = i; k <= j; k++) {
        if (d.high[k] > hi) hi = d.high[k];
        if (d.low[k] < lo) lo = d.low[k];
        vol += d.volume[k];
      }
      lines.push(`${iso(d.time[i])},${price(d.open[i])},${price(hi)},${price(lo)},${price(d.close[j])},${num(vol)}`);
    }
    return lines.join('\n');
  }

  function indicatorCsv({ ref, last = 50 }) {
    const ind = findIndicator(ref);
    if (!ind) return fail(`no indicator ${ref} on the chart`);
    const d = chart.data;
    const keys = plotKeys(ind);
    const columns = keys.map(({ key, column }) => (column ? d[column] : ind.out[key])).filter(Boolean);
    if (!columns.length) return fail(`${ind.def.id} has no values to read`);
    const digits = ind.def.precision === 'inherit' ? precision() : Number.isInteger(ind.def.precision) ? ind.def.precision : undefined;
    const n = d.length;
    const lines = [`time,${keys.map((k) => k.key).join(',')}`];
    for (let i = Math.max(0, n - last); i < n; i++) lines.push(`${iso(d.time[i])},${columns.map((c) => num(c[i], digits)).join(',')}`);
    return text(lines.join('\n'));
  }

  async function capture() {
    const canvas = chart.toCanvas();
    let out = canvas;
    if (canvas.width > CAPTURE_WIDTH) {
      out = document.createElement('canvas');
      out.width = CAPTURE_WIDTH;
      out.height = Math.round((canvas.height * CAPTURE_WIDTH) / canvas.width);
      out.getContext('2d').drawImage(canvas, 0, 0, out.width, out.height);
    }
    const data = out.toDataURL('image/png').split(',')[1];
    return { content: [{ type: 'image', data, mimeType: 'image/png' }] };
  }

  /* ───── Changing ───── */

  async function setSymbol({ symbol }) {
    const sym = feed.symbol(symbol) ?? feed.symbols.find((s) => s.id.toLowerCase() === String(symbol).toLowerCase());
    if (!sym) return fail(`no symbol ${symbol}; there are ${feed.symbols.map((s) => s.id).join(', ')}`);
    if (sym.id !== state.symbol) {
      widget.setSymbol(sym.id);
      await waitFor(() => chart.symbol?.name === sym.id && chart.data.length > 0);
    }
    return text({ symbol: sym.id, timeframe: state.tf, last: lastBar() });
  }

  async function setTimeframe({ timeframe }) {
    const tf = timeframeById.get(timeframe) ?? TIMEFRAMES.find((t) => t.id.toLowerCase() === String(timeframe).toLowerCase());
    const available = feed.timeframes(state.symbol);
    if (!tf || !available.includes(tf.id)) return fail(`${timeframe} is not available for ${state.symbol}; choose one of ${available.join(', ')}`);
    if (tf.id !== state.tf) {
      const before = chart.revision;
      widget.setTimeframe(tf.id);
      await waitFor(() => chart.revision !== before && chart.data.length > 0);
    }
    return text({ timeframe: state.tf, bars: chart.data.length, visible: visible() });
  }

  function setChartType({ type }) {
    if (!seriesTypes.has(type)) return fail(`no chart type ${type}; there are ${seriesTypes.list().map((s) => s.id).join(', ')}`);
    widget.setType(type);
    return text({ chartType: chart.type });
  }

  function styles(colors) {
    if (!colors) return null;
    return Object.fromEntries(Object.entries(colors).map(([key, c]) => [key, { color: colorOf(c) }]));
  }

  function addIndicator({ id, inputs = {}, colors }) {
    if (!indicatorDefs.has(id)) return fail(`no indicator ${id}; get_chart_state with catalog: true lists them`);
    const def = indicatorDefs.get(id);
    const unknown = Object.keys(inputs).filter((key) => !def.inputs?.[key]);
    if (unknown.length) return fail(`${id} has no input ${unknown.join(', ')}; it takes ${Object.keys(def.inputs ?? {}).join(', ') || 'none'}`);
    const ind = chart.addIndicator(id, inputs, styles(colors));
    return text({ ref: ind.id, id, inputs: ind.inputs });
  }

  function updateIndicator({ ref, inputs, colors, visible: shown }) {
    const ind = findIndicator(ref);
    if (!ind) return fail(`no indicator ${ref} on the chart`);
    const unknown = Object.keys(inputs ?? {}).filter((key) => !ind.def.inputs?.[key]);
    if (unknown.length) return fail(`${ind.def.id} has no input ${unknown.join(', ')}`);
    if (inputs || colors) chart.updateIndicator(ind, inputs ?? null, styles(colors));
    if (shown !== undefined) chart.setIndicatorVisible(ind, shown);
    return text({ ref: ind.id, id: ind.def.id, inputs: ind.inputs, visible: ind.visible });
  }

  function removeIndicator({ ref }) {
    const list = ref === 'all' ? chart.indicators.filter((i) => i.def.id !== 'compare') : [findIndicator(ref)].filter(Boolean);
    if (!list.length) return fail(ref === 'all' ? 'there are no indicators' : `no indicator ${ref} on the chart`);
    for (const ind of list) chart.removeIndicator(ind);
    return text(`removed ${list.map((i) => `${i.def.id} (${i.id})`).join(', ')}`);
  }

  function addDrawing({ tool, points, color }) {
    if (!drawingTools.has(tool)) return fail(`no drawing tool ${tool}; there are ${drawingTools.list().map((t) => t.id).join(', ')}`);
    const def = drawingTools.get(tool);
    const need = def.points ?? 2;
    if (points.length !== need) return fail(`${tool} takes ${need} point${need > 1 ? 's' : ''}, not ${points.length}`);
    const item = chart.drawings.add({ tool, points: points.map((p) => ({ t: time(p.time), p: p.price })), color: color ?? null });
    return text({ ref: item.id, tool, points: item.points.map((p) => ({ time: iso(p.t), price: +price(p.p) })) });
  }

  function removeDrawing({ ref }) {
    const drawings = chart.drawings;
    if (ref === 'all') {
      if (!drawings.items.length) return fail('there are no drawings');
      const count = drawings.items.length;
      drawings.clear();
      return text(`removed ${count} drawing${count > 1 ? 's' : ''}`);
    }
    const item = drawings.items.find((it) => it.id === ref);
    if (!item) return fail(`no drawing ${ref}`);
    drawings.remove(item);
    return text(`removed ${item.tool} (${ref})`);
  }

  function addPriceLine({ price: p, title = '', color, dashed = true, draggable = false }) {
    const line = chart.addPriceLine({ price: p, title, color: color === undefined ? null : colorOf(color), dash: dashed ? [5, 4] : [], draggable });
    return text({ ref: line.id, price: +price(line.price), title });
  }

  function removePriceLine({ ref }) {
    if (ref === 'all') {
      const count = chart.priceLines.length;
      if (!count) return fail('there are no price lines');
      chart.removePriceLine();
      return text(`removed ${count} price line${count > 1 ? 's' : ''}`);
    }
    if (!chart.priceLines.some((l) => l.id === ref)) return fail(`no price line ${ref}`);
    chart.removePriceLine(ref);
    return text(`removed ${ref}`);
  }

  async function setView({ from, to, last, center, fit }) {
    if (from !== undefined || to !== undefined) {
      const d = chart.data;
      const a = from === undefined ? d.time[0] : time(from);
      const b = to === undefined ? d.time[d.length - 1] : time(to);
      if (!(b > a)) return fail('`to` must come after `from`');
      chart.setVisibleTimeRange(a, b, false);
    } else if (last) chart.showLastBars(last, false);
    else if (center !== undefined) chart.scrollToTime(time(center), false);
    else if (fit === 'all') chart.fitContent();
    else if (fit === 'latest') chart.scrollToRealtime();
    else return fail('give from/to, last, center or fit');
    await sleep(320); // the animated moves end within 280 ms
    return text({ visible: visible() });
  }

  function setPriceScale({ mode, auto }) {
    if (mode) {
      if (widget.setScale) {
        if (chart.scaleMode !== mode) widget.setScale(mode);
      } else chart.setScaleMode(mode);
    }
    if (auto !== undefined && chart.panes[0].scale.auto !== auto) {
      if (widget.setScale) widget.setScale('auto');
      else chart.panes[0].scale.auto = auto;
    }
    chart.invalidate();
    return text({ mode: chart.scaleMode, auto: chart.panes[0].scale.auto });
  }

  async function setDisplay(input) {
    const done = [];
    if (input.theme || input.scheme) {
      widget.setTheme(input.theme ?? state.theme, input.scheme ?? state.scheme);
      done.push(`theme ${state.theme}, candles ${state.scheme}`);
    }
    if (input.language) {
      widget.setLanguage(input.language);
      done.push(`language ${input.language}`);
    }
    if (input.time_zone) {
      const name = input.time_zone === 'local' ? undefined : input.time_zone;
      if (name) {
        try {
          new Intl.DateTimeFormat('en', { timeZone: name });
        } catch {
          return fail(`unknown time zone ${input.time_zone}; use an IANA name such as Asia/Tokyo`);
        }
      }
      widget.setTimeZone(name);
      done.push(`time zone ${zoneName()}`);
    }
    if (input.speed !== undefined) {
      state.speed = input.speed;
      feed.speed = input.speed;
      done.push(`live speed ×${input.speed}`);
    }
    if (input.live !== undefined && input.live !== state.live) {
      widget.setLive(input.live);
      done.push(input.live ? 'live on' : 'live off');
    }
    if (input.sample_trades !== undefined) {
      widget.setSampleTrades(input.sample_trades);
      done.push(input.sample_trades ? 'sample trades shown' : 'sample trades hidden');
    }
    if (!done.length) return fail('nothing to change');
    return text(done.join('; '));
  }

  async function compare({ symbol, on = true }) {
    if (!widget.toggleCompare) return fail('this chart cannot add comparisons');
    const sym = feed.symbol(symbol);
    if (!sym) return fail(`no symbol ${symbol}`);
    if (sym.id === state.symbol) return fail(`${symbol} is the chart's own symbol`);
    const now = (state.compare ?? []).includes(sym.id);
    if (now !== on) {
      widget.toggleCompare(sym.id);
      await waitFor(() => !on || chart.indicators.some((i) => i.def.id === 'compare' && i.inputs.label === sym.id), 4000);
    }
    return text({ compare: state.compare, priceScale: chart.scaleMode });
  }

  async function replay({ action, time: at, bars = 1, speed }) {
    let player = widget.replay();
    if (speed !== undefined) {
      if (widget.setReplaySpeed) widget.setReplaySpeed(speed);
      else if (player) player.speed = speed;
    }
    switch (action) {
      case 'start': {
        if (player) widget.stopReplay();
        if (at === undefined) return fail("'start' needs the time to replay from");
        const t = time(at);
        const d = chart.data;
        const index = d.lowerBound(t);
        if (index <= 0 || index >= d.length) return fail(`${at} is outside the data (${iso(d.time[0])} to ${iso(d.time[d.length - 1])})`);
        widget.startReplay(index);
        break;
      }
      case 'stop':
        if (!player) return fail('no replay is on');
        widget.stopReplay();
        return text('replay stopped; the chart shows all the data again');
      default: {
        if (!player) return fail("no replay is on; start one with action 'start'");
        if (action === 'play') player.play();
        else if (action === 'pause') player.pause();
        else if (action === 'step') for (let i = 0; i < bars; i++) player.stepBar();
        else if (action === 'back') for (let i = 0; i < bars; i++) player.stepBarBack();
        else if (action === 'seek') {
          if (at === undefined) return fail("'seek' needs a time");
          player.seek(time(at));
          if (!player.position) player.seekTo(1);
        }
      }
    }
    player = widget.replay();
    return text({ replay: player ? { at: iso(player.time), playing: !!player.playing } : null, last: lastBar() });
  }

  /* ───── Testing a strategy, and trading practice ───── */

  /** How the tester's settings hold a stop or a target, from the forms the tool takes. */
  function distance(value, fallback) {
    if (!value) return { ...fallback, kind: 'none' };
    if (Number(value.percent) > 0) return { ...fallback, kind: 'percent', value: Number(value.percent) };
    if (Number(value.atr) > 0) {
      const length = Math.round(Number(value.length) || 14);
      return length === 14 ? { ...fallback, kind: 'atr', value: Number(value.atr) } : { ...fallback, kind: 'formula', formula: `${Number(value.atr)} * atr(${length})` };
    }
    if (typeof value.formula === 'string' && value.formula.trim()) return { ...fallback, kind: 'formula', formula: value.formula };
    throw new Error('a stop or target is { "percent": n }, { "atr": n } or { "formula": "…" }');
  }

  /** Why a value cannot be an input of this kind (it would be saved in the tester's settings), or null. */
  function inputProblem(spec, value) {
    if (spec.type === 'int' || spec.type === 'float') {
      if (typeof value !== 'number' || !Number.isFinite(value)) return 'must be a number';
      if (spec.type === 'int' && !Number.isInteger(value)) return 'must be a whole number';
      if (value < (spec.min ?? -Infinity) || value > (spec.max ?? Infinity)) return `must be from ${spec.min ?? 'any'} to ${spec.max ?? 'any'}`;
    } else if (spec.type === 'bool') {
      if (typeof value !== 'boolean') return 'must be true or false';
    } else if (spec.options) {
      const ids = spec.options.map((o) => o[0] ?? o);
      if (!ids.includes(value)) return `must be one of ${ids.join(', ')}`;
    }
    return null;
  }

  const rounded = (v) => (typeof v === 'number' && Number.isFinite(v) ? +v.toPrecision(6) : v === Infinity ? 'infinite' : null);

  function backtest({ action = 'run', rules, strategy, inputs, from, to, capital, size, commission, slippage, shorts, trades: listed = 20 }) {
    const tester = widget.tester;
    if (!tester) return fail('this chart has no strategy tester');
    if (action === 'close') {
      tester.close();
      return text('the test was taken off the chart');
    }
    if (!rules === !strategy) return fail('give either `rules` or a `strategy`');
    const config = tester.config;
    // The panel is set to what is run, so the person can change a number and run it again; a run that fails leaves it as it was.
    const before = JSON.stringify(config);
    try {
      if (strategy) {
        if (!strategies.has(strategy)) return fail(`no strategy ${strategy}; there are ${strategies.list().map((def) => def.id).join(', ')}`);
        const def = strategies.get(strategy);
        const unknown = Object.keys(inputs ?? {}).filter((key) => !def.inputs?.[key]);
        if (unknown.length) return fail(`${strategy} has no input ${unknown.join(', ')}; it takes ${Object.keys(def.inputs ?? {}).join(', ') || 'none'}`);
        for (const [key, value] of Object.entries(inputs ?? {})) {
          const problem = inputProblem(def.inputs[key], value);
          if (problem) return fail(`${strategy}.${key} ${problem}`);
        }
        config.strategy = strategy;
        config.inputs[strategy] = { ...inputs };
      } else {
        config.strategy = 'rules';
        config.rules = { long: rules.long ?? '', exit: rules.exit ?? '', short: rules.short ?? '', cover: rules.cover ?? '', stop: distance(rules.stop, config.rules.stop), target: distance(rules.target, config.rules.target) };
      }
      if (capital !== undefined) config.capital = capital;
      if (size) Object.assign(config, { sizeType: size.type, sizeValue: size.value });
      if (commission !== undefined) config.commission = commission;
      if (slippage !== undefined) config.slippage = slippage;
      if (shorts !== undefined) config.shorts = shorts;
      config.range = 'all';
      const span = {};
      if (from !== undefined) span.from = time(from);
      if (to !== undefined) span.to = time(to);
      const result = tester.test(Object.keys(span).length ? span : null);
      const stats = {};
      for (const [key, value] of Object.entries(result.stats)) stats[key] = /From$|To$/.test(key) ? iso(value) : rounded(value);
      const head = {
        strategy: strategy ?? 'rules',
        ...(strategy ? { inputs: result.strategy?.inputs } : { rules }),
        symbol: state.symbol,
        timeframe: state.tf,
        from: iso(result.from),
        to: iso(result.to),
        bars: result.bars,
        capital: config.capital,
        costs: { commissionPercent: config.commission, slippageTicks: config.slippage },
        stats,
        final: { equity: rounded(result.final?.equity), position: result.final?.position?.side ?? 'flat' },
      };
      const all = result.trades;
      const lines = [JSON.stringify(head)];
      if (listed > 0 && all.length) {
        lines.push(`# the latest ${Math.min(listed, all.length)} of ${all.length} trades`, 'n,side,entry_time,entry_price,exit_time,exit_price,qty,pnl,pnl_pct,left_by');
        for (let k = Math.max(0, all.length - listed); k < all.length; k++) {
          const tr = all[k];
          lines.push([k + 1, tr.side, iso(tr.entry.time), price(tr.entry.price), tr.exit ? iso(tr.exit.time) : 'open', tr.exit ? price(tr.exit.price) : '', num(tr.qty), tr.exit ? num(tr.pnl, 2) : '', tr.exit ? num(tr.pnlPct, 2) : '', tr.exitReason ?? ''].join(','));
        }
      }
      return text(lines.join('\n'));
    } catch (e) {
      Object.assign(config, JSON.parse(before));
      tester.render();
      return fail(e?.rule ? `rules.${e.rule}: ${where(e)}` : where(e));
    }
  }

  function practice({ action, qty, price: level }) {
    if (!widget.replay()) return fail("no replay is on; start one with the replay tool (action 'start'), then trade on it");
    if (!widget.practice || !widget.setPractice) return fail('this chart has no trading practice');
    if (action === 'end') {
      widget.setPractice(false);
      return text('practice ended; the replay is still on');
    }
    const session = widget.practice;
    // Only an order starts a session: asking how things stand, or for a level, leaves the chart as it is.
    if (!session.active) {
      if (action === 'status') return text({ at: iso(widget.replay().time), practice: 'off', note: "nothing has been traded: 'buy' or 'sell' starts a session" });
      if (action !== 'buy' && action !== 'sell') return fail(`a ${action} belongs to a position, and no practice session is on`);
      widget.setPractice(true);
      if (!session.active) return fail('trading practice is switched off on this chart');
    }
    if ((action === 'buy' || action === 'sell') && qty !== undefined && !(qty > 0)) return fail('the quantity must be above zero');
    if (action === 'buy') session.buy(qty);
    else if (action === 'sell') session.sell(qty);
    else if (action === 'close') {
      if (session.broker.position.side === 'flat') return fail('there is no position to close');
      session.close();
    } else if (action === 'stop' || action === 'target') {
      if (session.broker.position.side === 'flat') return fail(`a ${action} belongs to a position, and the account is flat`);
      if (action === 'stop') session.setStop(level ?? null);
      else session.setTarget(level ?? null);
    }
    const note = action === 'buy' || action === 'sell' || action === 'close' ? { note: 'the order fills on the next price: step or play the replay' } : {};
    return text({ at: iso(widget.replay().time), ...account(), ...note });
  }

  const handlers = {
    get_chart_state: (input) => text(snapshot(input)),
    get_bars: (input) => text(barsCsv(input)),
    get_indicator_values: indicatorCsv,
    get_order_flow: getOrderFlow,
    capture_chart: capture,
    set_symbol: setSymbol,
    set_timeframe: setTimeframe,
    set_chart_type: setChartType,
    add_indicator: addIndicator,
    update_indicator: updateIndicator,
    remove_indicator: removeIndicator,
    add_drawing: addDrawing,
    remove_drawing: removeDrawing,
    add_price_line: addPriceLine,
    remove_price_line: removePriceLine,
    set_view: setView,
    set_price_scale: setPriceScale,
    set_display: setDisplay,
    compare,
    replay,
    backtest,
    practice,
  };

  /** Run one tool. Never throws: a failure comes back as isError with the reason, for Claude to read. */
  /* ───── Order flow ───── */

  // The widget loads the feed's order flow into chart.orderflow only while a footprint or liquidity chart is shown,
  // so for the feed's symbols the tool reads it through an OrderFlow of its own: the same tape and book, the chart's
  // bars, and the replay's horizon. Order flow a host set on the chart itself is read from there.
  let own = null;
  const chartView = {
    get data() {
      return chart.data;
    },
    get main() {
      return chart.main;
    },
  };

  function orderFlow() {
    const fed = typeof feed.orderFlow === 'function' ? feed.orderFlow(state.symbol) : null;
    if (fed?.trades?.length || fed?.book?.length) {
      if (!own || own.trades !== fed.trades || own.book !== fed.book) {
        own = new OrderFlow(chartView);
        own.set(fed);
      }
      own.until = chart.orderflow?.until ?? Infinity;
      return own;
    }
    const shown = chart.orderflow;
    return shown?.hasTrades || shown?.hasBook ? shown : null;
  }

  /** What the order flow covers, as far as the replay has got: '# trades from … to …; book from … to …'. */
  function coverage(flow) {
    const span = (times, length, lowerBound) => {
      const end = flow.until === Infinity ? length : lowerBound(flow.until);
      return end > 0 ? `from ${iso(times[0])} to ${iso(times[end - 1])}` : 'none yet at this point of the replay';
    };
    const parts = [];
    if (flow.hasTrades) parts.push(`trades ${span(flow.trades.time, flow.trades.length, (t) => flow.trades.lowerBound(t))}`);
    if (flow.hasBook) parts.push(`book ${span(flow.book.time, flow.book.length, (t) => flow.book.lowerBound(t))}`);
    return `# order flow: ${parts.join('; ')}`;
  }

  /** The bar that holds a time (the last bar by default). */
  function barAt(at) {
    const d = chart.data;
    if (at === undefined) return d.length - 1;
    return Math.max(0, d.lowerBound(time(at) + 1) - 1);
  }

  const noFlow = () => fail(`${state.symbol} has no order flow (data imported from a file has none)`);

  function flowBars({ from, to, last = 20 }) {
    const flow = orderFlow();
    if (!flow) return noFlow();
    if (!flow.hasTrades) return fail(`${state.symbol} has an order book but no trades with their side; use view "book"`);
    const d = chart.data;
    const n = d.length;
    let a = from === undefined ? (to === undefined ? n - last : 0) : d.lowerBound(time(from));
    let b = to === undefined ? n - 1 : d.lowerBound(time(to) + 1) - 1;
    // Bars before the first trade cannot hold any.
    a = Math.max(a, 0, barAt(flow.trades.time[0]));
    b = Math.min(b, n - 1);
    const head = coverage(flow);
    const total = b >= a ? flow.summaryOf(a, b) : null;
    if (!total) return text(`${head}\nno trades in those bars`);
    const group = Math.ceil((b - a + 1) / 300);
    const vol = (v) => num(v);
    const lines = [head, `# total: buy ${vol(total.buy)}, sell ${vol(total.sell)}, delta ${vol(total.delta)}, volume ${vol(total.volume)}, VWAP ${price(total.vwap)}, trades ${total.trades}`];
    if (group > 1) lines.push(`# ${b - a + 1} bars, merged ${group} at a time (time of the first)`);
    lines.push('time,buy,sell,delta,volume,vwap,trades');
    for (let i = a; i <= b; i += group) {
      const sum = flow.summaryOf(i, Math.min(b, i + group - 1));
      if (sum) lines.push(`${iso(d.time[i])},${vol(sum.buy)},${vol(sum.sell)},${vol(sum.delta)},${vol(sum.volume)},${price(sum.vwap)},${sum.trades}`);
    }
    return text(lines.join('\n'));
  }

  function flowFootprint({ time: at, ticks }) {
    const flow = orderFlow();
    if (!flow) return noFlow();
    if (!flow.hasTrades) return fail(`${state.symbol} has an order book but no trades with their side; use view "book"`);
    const d = chart.data;
    if (!d.length) return fail('no bars');
    const i = barAt(at);
    let fp = flow.footprint(i, ticks ?? 1);
    if (!fp) return fail(`no trades in the bar at ${iso(d.time[i])}\n${coverage(flow)}`);
    if (ticks === undefined && fp.rows > 40) fp = flow.footprint(i, niceTicks(Math.ceil(fp.rows / 40))) ?? fp;
    const rowAt = (r) => price(rowPrice(fp.row0 + r, fp.k, fp.tickSize));
    const flags = findImbalances(fp.bid, fp.ask, { ratio: 3 });
    const stacks = stackedImbalances(flags, 3).map((run) => `${run.side} ${rowAt(run.from)}–${rowAt(run.to)}`);
    const ends = [fp.unfinishedHigh && 'high', fp.unfinishedLow && 'low'].filter(Boolean);
    const lines = [
      coverage(flow),
      `# footprint of the bar at ${iso(d.time[i])}: ${fp.rows} rows of ${fp.k} tick${fp.k > 1 ? 's' : ''} (${num(fp.k * fp.tickSize)} each)`,
      `# buy ${num(fp.buy)}, sell ${num(fp.sell)}, delta ${num(fp.delta)}, volume ${num(fp.volume)}, VWAP ${price(fp.vwap)}, trades ${fp.trades}, point of control ${rowAt(fp.poc)}`,
      `# stacked imbalances: ${stacks.length ? stacks.join('; ') : 'none'}${ends.length ? `; unfinished auction at the ${ends.join(' and the ')}` : ''}`,
      'price,bid,ask,delta,imbalance',
    ];
    for (let r = fp.rows - 1; r >= 0; r--) {
      const mark = [flags[r] & BUY_IMBALANCE && 'buy', flags[r] & SELL_IMBALANCE && 'sell'].filter(Boolean).join('+');
      lines.push(`${rowAt(r)},${num(fp.bid[r])},${num(fp.ask[r])},${num(fp.ask[r] - fp.bid[r])},${mark}`);
    }
    return text(lines.join('\n'));
  }

  function flowBook({ time: at, depth = 10 }) {
    const flow = orderFlow();
    if (!flow) return noFlow();
    if (!flow.hasBook) return fail(`${state.symbol} has no order book, only trades; use view "bars" or "footprint"`);
    const d = chart.data;
    if (!d.length) return fail('no bars');
    const i = barAt(at);
    const snap = flow.bookOf(i);
    if (!snap) return fail(`no book by the end of the bar at ${iso(d.time[i])}\n${coverage(flow)}`);
    const side = (levels) => levels.slice(0, depth).map(([p, size]) => [+price(p), +num(size)]);
    const bids = side(snap.bids);
    const asks = side(snap.asks);
    const sum = (levels) => +num(levels.reduce((acc, [, size]) => acc + size, 0));
    return text({
      bar: iso(d.time[i]),
      snapshot: iso(snap.time),
      bestBid: bids[0]?.[0] ?? null,
      bestAsk: asks[0]?.[0] ?? null,
      spread: bids.length && asks.length ? +price(asks[0][0] - bids[0][0]) : null,
      sizeShown: { bids: sum(bids), asks: sum(asks) },
      bids,
      asks,
    });
  }

  function getOrderFlow(input) {
    if (input.view === 'footprint') return flowFootprint(input);
    if (input.view === 'book') return flowBook(input);
    return flowBars(input);
  }

  async function run(name, input = {}) {
    const tool = byName.get(name);
    const handler = handlers[name];
    if (!tool || !handler) return fail(`unknown tool ${name}`);
    const problem = checkInput(tool.input_schema, input ?? {});
    if (problem) return fail(problem);
    try {
      return await handler(input ?? {});
    } catch (e) {
      return fail(where(e));
    }
  }

  return { snapshot, run, catalog };
}
