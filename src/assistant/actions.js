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
import { FORMULA_FUNCTIONS, FORMULA_SERIES, compileFormula } from '../formula/Formula.js';
import { BUY_IMBALANCE, SELL_IMBALANCE, findImbalances, niceTicks, rowPrice, stackedImbalances } from '../orderflow/footprint.js';
import { OrderFlow } from '../orderflow/OrderFlow.js';
import { typeSettings } from '../widgets/shared.js';
import { TOOLS } from './schema.js';

const MAX_ROWS = 500;
/** Rows a footprint can have (computeFootprint gives nothing above this). */
const FOOTPRINT_ROWS = 4000;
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

/**
 * Text of a value with a fixed number of decimals, without trailing noise. A whole number is written in full: ten
 * significant digits would cut an epoch-millisecond time.
 */
function num(value, digits) {
  if (!Number.isFinite(value)) return '';
  if (digits === undefined) return Number.isInteger(value) ? String(value) : String(+value.toPrecision(10));
  return value.toFixed(digits);
}

/** A statistic: six significant digits, and at least two decimals for large numbers (a price of 41,234.57). */
function stat(value) {
  if (!Number.isFinite(value)) return '';
  if (Number.isInteger(value)) return String(value);
  const magnitude = Math.floor(Math.log10(Math.abs(value)));
  return String(+value.toPrecision(Math.min(15, Math.max(6, magnitude + 3))));
}

/** A CSV field: quoted when it holds a comma, a quote or a line break (a formula's text names its column). */
const csvField = (value) => (/[",\n]/.test(value) ? `"${String(value).replace(/"/g, '""')}"` : String(value));

/** Pearson correlation of paired values (NaN with fewer than three pairs or no spread). */
function correlation(xs, ys) {
  const n = xs.length;
  if (n < 3) return NaN;
  let mx = 0;
  let my = 0;
  for (let k = 0; k < n; k++) {
    mx += xs[k];
    my += ys[k];
  }
  mx /= n;
  my /= n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let k = 0; k < n; k++) {
    const dx = xs[k] - mx;
    const dy = ys[k] - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : NaN;
}

/** Count, mean, median, sample standard deviation, extremes (with the bar each was on), sum, first and last of values[at[k]]. */
function describe(values, at) {
  const list = [];
  let unknown = 0;
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  let minAt = -1;
  let maxAt = -1;
  let first = NaN;
  let last = NaN;
  for (const i of at) {
    const v = values[i];
    if (!Number.isFinite(v)) {
      unknown++;
      continue;
    }
    if (!list.length) first = v;
    last = v;
    list.push(v);
    sum += v;
    if (v < min) {
      min = v;
      minAt = i;
    }
    if (v > max) {
      max = v;
      maxAt = i;
    }
  }
  const n = list.length;
  const mean = n ? sum / n : NaN;
  let squares = 0;
  for (const v of list) squares += (v - mean) ** 2;
  list.sort((a, b) => a - b);
  const median = n ? (n % 2 ? list[n >> 1] : (list[n / 2 - 1] + list[n / 2]) / 2) : NaN;
  return { count: n, unknown, mean, median, stdev: n > 1 ? Math.sqrt(squares / (n - 1)) : NaN, min: n ? min : NaN, minAt, max: n ? max : NaN, maxAt, sum, first, last };
}

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MAX_VALUES = 8;
const MAX_GROUPS = 400;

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
    return { time: iso(d.time[i]), open: +price(d.open[i]), high: +price(d.high[i]), low: +price(d.low[i]), close: +price(d.close[i]), volume: +num(d.volume[i]) };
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
      // The types with settings of their own (set_chart_type's options): key → { kind, options or range, default }.
      chartTypeSettings: Object.fromEntries(seriesTypes.list().filter((s) => !s.hidden && s.settings).map((s) => [s.id, settingsOf(s)])),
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

  /**
   * The practice account in a few numbers (null when no practice is on). `full`: also what it costs to trade (the
   * tester's commission and slippage) and the fees paid, so that profit = closedProfit + openProfit − feesPaid.
   */
  function account(full = false) {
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
      ...(full ? costsOf(broker) : {}),
    };
  }

  function costsOf(broker) {
    const { commission, fee, slippage, tickSize } = broker.options;
    return {
      closedProfit: +num(broker.realized, 2),
      feesPaid: +num(broker.costs, 2),
      costs: { commissionPercent: +num(commission * 100, 6), slippageTicks: tickSize > 0 ? +num(slippage / tickSize, 4) : 0, ...(fee ? { feePerFill: fee } : {}) },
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
      ...(typeOptions(chart.type) ? { chartTypeOptions: typeOptions(chart.type) } : {}),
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
    // A formula's outputs carry the names it gave them (`k = stoch(14)`, or the text of a bare expression).
    const named = new Map((ind.def.formula?.outputs ?? []).map((o) => [o.key, o.name]));
    const lines = [`time,${keys.map((k) => csvField(named.get(k.key) || k.key)).join(',')}`];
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

  function setChartType({ type, options }) {
    if (!seriesTypes.has(type)) return fail(`no chart type ${type}; there are ${seriesTypes.list().map((s) => s.id).join(', ')}`);
    const Type = seriesTypes.get(type);
    let values;
    if (options !== undefined) {
      if (!Type.settings) return fail(`${type} has no settings; the types that have some are ${seriesTypes.list().filter((T) => T.settings && !T.hidden).map((T) => T.id).join(', ') || 'none'}`);
      if (!widget.setTypeOptions) return fail('this chart cannot change the settings of a chart type');
      const problems = [];
      values = options === null ? null : typeSettings(Type, options, problems);
      if (problems.length) return fail(`${problems.join('; ')}. ${type} takes ${JSON.stringify(settingsOf(Type))}`);
    }
    // The settings first: the type is then drawn once, with them.
    if (options !== undefined) widget.setTypeOptions(values, type);
    widget.setType(type);
    const changed = typeOptions(type);
    return text({ chartType: chart.type, ...(changed ? { options: changed } : {}) });
  }

  /** What a chart type can be set to: key → { kind, options or range, default }. */
  function settingsOf(Type) {
    return Object.fromEntries(
      Object.entries(Type.settings ?? {}).map(([key, spec]) => {
        const out = { kind: spec.type === 'select' ? 'choice' : spec.type };
        if (spec.type === 'select') out.options = spec.options.map(([id]) => id);
        if (spec.min !== undefined) out.min = spec.min;
        if (spec.max !== undefined) out.max = spec.max;
        out.default = Type.defaults?.[key];
        return [key, out];
      }),
    );
  }

  /** The settings of a chart type that differ from its defaults (null when none do). */
  function typeOptions(id) {
    const Type = seriesTypes.has(id) ? seriesTypes.get(id) : null;
    if (!Type?.settings) return null;
    const kept = typeSettings(Type, state.typeOptions?.[id]);
    const changed = Object.fromEntries(Object.entries(kept).filter(([key, value]) => value !== Type.defaults?.[key]));
    return Object.keys(changed).length ? changed : null;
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
    if (!list.length) return ref === 'all' ? text('there were no indicators to remove') : fail(`no indicator ${ref} on the chart`);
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

  function updateDrawing({ ref, points, color }) {
    const item = chart.drawings.items.find((it) => it.id === ref);
    if (!item) return fail(`no drawing ${ref}; get_chart_state lists the drawings with their refs`);
    if (points === undefined && color === undefined) return fail('give the new points, a color, or both');
    if (points && points.length !== item.points.length) return fail(`${item.tool} has ${item.points.length} point${item.points.length > 1 ? 's' : ''}; give all ${item.points.length}, not ${points.length}`);
    const moved = points?.map((p) => ({ t: time(p.time), p: p.price }));
    if (!chart.drawings.update(item, { ...(moved ? { points: moved } : {}), ...(color !== undefined ? { color } : {}) })) return fail(`${ref} could not be changed`);
    return text({ ref: item.id, tool: item.tool, points: item.points.map((p) => ({ time: iso(p.t), price: +price(p.p) })), ...(item.color != null ? { color: item.color } : {}) });
  }

  function removeDrawing({ ref }) {
    const drawings = chart.drawings;
    if (ref === 'all') {
      if (!drawings.items.length) return text('there were no drawings to remove');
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
      if (!count) return text('there were no price lines to remove');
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

  /** Step the replay bar by bar until the practice account gets a fill, at most `cap` bars. */
  function stepUntilFill(player, cap) {
    const paper = widget.practice;
    const broker = paper?.active ? paper.broker : null;
    if (!broker) return fail("until: 'fill' needs a practice session with something that can fill: place an order with the practice tool first");
    const flat = broker.position.side === 'flat';
    if (!broker.orders.length && (flat || (broker.stop == null && broker.target == null))) return fail(`nothing can fill: no order is waiting${flat ? ' and the account is flat' : ', and the position has no stop or target'}`);
    if (player.playing) player.pause();
    const start = broker.fills.length;
    let stepped = 0;
    let why = `no fill in ${cap} bar${cap > 1 ? 's' : ''} (the most it steps; raise it with \`bars\`)`;
    while (stepped < cap) {
      if (player.done) {
        why = 'the replay reached the end of the data';
        break;
      }
      player.stepBar();
      paper.sync?.();
      stepped++;
      if (paper.broker.fills.length > start) {
        why = 'a fill';
        break;
      }
    }
    const fills = paper.broker.fills.slice(start).map((f) => ({ time: iso(f.time), side: f.side, qty: +num(f.qty), price: +price(f.price), by: f.reason }));
    return { stepped, stoppedBy: why, ...(fills.length ? { fills } : {}) };
  }

  async function replay({ action, time: at, bars, until, speed }) {
    if (until && action !== 'step') return fail("until: 'fill' goes with action 'step'");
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
        else if (action === 'step' && until === 'fill') {
          const outcome = stepUntilFill(player, bars ?? 200);
          if (outcome.isError) return outcome;
          player = widget.replay();
          return text({ replay: player ? { at: iso(player.time), playing: !!player.playing } : null, ...outcome, last: lastBar(), practice: account(true) });
        } else if (action === 'step') for (let i = 0; i < (bars ?? 1); i++) player.stepBar();
        else if (action === 'back') for (let i = 0; i < (bars ?? 1); i++) player.stepBarBack();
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

  /** A stop or target given with an order, as the broker attaches it: { percent }, { distance } or { price }. */
  function bracket(value, key) {
    if (value === undefined) return null;
    const forms = ['percent', 'distance', 'price'].filter((k) => value[k] !== undefined);
    if (forms.length !== 1) throw new Error(`${key} is one of { "percent": n }, { "distance": n } (price units) or { "price": n }`);
    const n = value[forms[0]];
    if (forms[0] !== 'price' && !(n > 0)) throw new Error(`${key}.${forms[0]} must be above zero`);
    return { [forms[0]]: n };
  }

  /** The session's results so far, without ending it: the statistics, then the latest trades as CSV. */
  function practiceReport(session, listed) {
    const broker = session.broker;
    const { trades, stats: s } = session.report();
    const head = {
      at: iso(widget.replay().time),
      closedTrades: s.trades,
      wins: s.wins,
      losses: s.losses,
      winRatePct: s.trades ? +num(s.winRate * 100, 1) : null,
      netProfit: +num(s.netProfit, 2),
      largestWin: Number.isFinite(s.largestWin) ? +num(s.largestWin, 2) : null,
      largestLoss: Number.isFinite(s.largestLoss) ? +num(s.largestLoss, 2) : null,
      feesPaid: +num(broker.costs, 2),
      openTrades: s.open,
      openProfit: +num(s.openPnl, 2),
      equity: +num(broker.equity, 2),
      note: 'netProfit is of the closed trades, after fees; openProfit is after the entry fees',
    };
    const lines = [JSON.stringify(head)];
    if (listed > 0 && trades.length) {
      lines.push(`# the latest ${Math.min(listed, trades.length)} of ${trades.length} trades`, 'n,side,entry_time,entry_price,exit_time,exit_price,qty,pnl,pnl_pct,left_by');
      for (let k = Math.max(0, trades.length - listed); k < trades.length; k++) {
        const tr = trades[k];
        lines.push([k + 1, tr.side, iso(tr.entry.time), price(tr.entry.price), tr.exit ? iso(tr.exit.time) : 'open', tr.exit ? price(tr.exit.price) : '', num(tr.qty), num(tr.pnl, 2), num(tr.pnlPct, 2), tr.exitReason ?? ''].join(','));
      }
    }
    return text(lines.join('\n'));
  }

  function practice({ action, qty, price: level, stop, target, trades: listed = 20 }) {
    if (!widget.replay()) return fail("no replay is on; start one with the replay tool (action 'start'), then trade on it");
    if (!widget.practice || !widget.setPractice) return fail('this chart has no trading practice');
    if (action === 'end') {
      widget.setPractice(false);
      return text('practice ended; the replay is still on');
    }
    const session = widget.practice;
    const order = action === 'buy' || action === 'sell';
    if ((stop !== undefined || target !== undefined) && !order) return fail(`stop and target objects go with 'buy' and 'sell'; for a level on the position use action '${stop !== undefined ? 'stop' : 'target'}' with a price`);
    // Only an order starts a session: asking how things stand, or for a level, leaves the chart as it is.
    if (!session.active) {
      if (action === 'status' || action === 'report') return text({ at: iso(widget.replay().time), practice: 'off', note: "nothing has been traded: 'buy' or 'sell' starts a session" });
      if (!order) return fail(`a ${action} belongs to a position, and no practice session is on`);
    }
    if (order && qty !== undefined && !(qty > 0)) return fail('the quantity must be above zero');
    let attach = null;
    if (order) {
      const levels = { stop: bracket(stop, 'stop'), target: bracket(target, 'target') };
      if (levels.stop || levels.target) {
        // A level fixed in advance must lie on the side of the price it protects (the fill will be near the last price).
        const last = session.active ? session.broker.last : chart.data.close[chart.data.length - 1];
        const dir = action === 'buy' ? 1 : -1;
        if (levels.stop?.price !== undefined && Number.isFinite(last) && !((last - levels.stop.price) * dir > 0)) return fail(`a ${action}'s stop.price must be ${dir > 0 ? 'below' : 'above'} the price (${price(last)})`);
        if (levels.target?.price !== undefined && Number.isFinite(last) && !((levels.target.price - last) * dir > 0)) return fail(`a ${action}'s target.price must be ${dir > 0 ? 'above' : 'below'} the price (${price(last)})`);
        attach = levels;
      }
    }
    if (!session.active) {
      widget.setPractice(true);
      if (!session.active) return fail('trading practice is switched off on this chart');
    }
    if (action === 'report') return practiceReport(session, listed);
    const position = session.broker.position.side;
    if (action === 'buy') session.buy(qty, attach);
    else if (action === 'sell') session.sell(qty, attach);
    else if (action === 'close') {
      if (position === 'flat') return fail('there is no position to close');
      session.close();
    } else if (action === 'stop' || action === 'target') {
      if (position === 'flat') return fail(`a ${action} belongs to a position, and the account is flat`);
      if (action === 'stop') session.setStop(level ?? null);
      else session.setTarget(level ?? null);
    }
    let note = null;
    if (order) {
      note = 'the order fills on the next price: step the replay (until: \'fill\' steps until it does)';
      // The broker sets attached levels only when the order opens or reverses a position, not when it adds to one.
      if (attach) {
        if (position === 'flat') note += '; its stop and target are set from the fill price';
        else if ((position === 'long') === (action === 'buy')) note += '; it adds to the position, so the stop and target given with it are not used: move the position\'s own with the stop and target actions';
        else note += '; its stop and target are used only if it reverses the position (a fill larger than what is held)';
      }
    } else if (action === 'close') note = 'the position closes on the next price: step the replay';
    return text({ at: iso(widget.replay().time), ...account(action === 'status'), ...(note ? { note } : {}) });
  }

  /* ───── Statistics over many bars ───── */

  /** Each formula run over a BarData: name → its values (the last output of each formula), one per bar. */
  function evaluate(compiled, data) {
    const out = {};
    for (const [name, formula] of compiled) {
      const run = formula.bind();
      run.update(data, 0, data.length, { zone: zone() });
      out[name] = run.out[formula.outputs[formula.outputs.length - 1].key];
    }
    return out;
  }

  /** The calendar group of a time, on the chart zone's clock: [a key that sorts, a label]. */
  function groupOf(by, t) {
    const wall = new Date(t + offsetAt(zone(), t));
    if (by === 'weekday') {
      const day = (wall.getUTCDay() + 6) % 7;
      return [day, WEEKDAYS[day]];
    }
    if (by === 'month') return [wall.getUTCMonth(), MONTHS[wall.getUTCMonth()]];
    if (by === 'year') return [wall.getUTCFullYear(), String(wall.getUTCFullYear())];
    if (by === 'hour') return [wall.getUTCHours(), `${String(wall.getUTCHours()).padStart(2, '0')}:00`];
    return [Math.floor(wall.getTime() / 86_400_000), wall.toISOString().slice(0, 10)];
  }

  const statRow = (s) => [s.count, s.unknown, stat(s.mean), stat(s.median), stat(s.stdev)];

  async function analyze({ values, from, to, last, where: condition, by, top, versus, correlate = false }) {
    const names = Object.keys(values);
    if (!names.length) return fail('values needs at least one formula, such as { "range": "high - low" }');
    if (names.length > MAX_VALUES) return fail(`at most ${MAX_VALUES} values at a time, not ${names.length}`);
    const odd = names.find((name) => !/^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(name));
    if (odd !== undefined) return fail(`a value's name is a word of letters, digits and _ (it heads a CSV column), such as "range"; "${odd}" is not`);
    const d = chart.data;
    const n = d.length;
    if (!n) return fail('no bars');
    const compiled = [];
    for (const name of names) {
      try {
        compiled.push([name, compileFormula(values[name])]);
      } catch (e) {
        return fail(`values.${name}: ${where(e)}`);
      }
    }
    let test = null;
    if (condition !== undefined) {
      try {
        test = compileFormula(condition);
      } catch (e) {
        return fail(`where: ${where(e)}`);
      }
      if (test.outputs[test.outputs.length - 1].type !== 'bool') return fail('where must be a condition that is true or false on each bar, such as close > open');
    }
    let other = null;
    if (versus !== undefined) {
      const sym = feed.symbol(versus) ?? feed.symbols.find((s) => s.id.toLowerCase() === String(versus).toLowerCase());
      if (!sym) return fail(`no symbol ${versus}; there are ${feed.symbols.map((s) => s.id).join(', ')}`);
      if (sym.id === state.symbol) return fail(`${sym.id} is the chart's own symbol; versus takes another one`);
      if (!feed.timeframes(sym.id).includes(state.tf)) return fail(`${sym.id} has no ${state.tf} bars; it has ${feed.timeframes(sym.id).join(', ')}`);
      other = sym;
    }

    let a;
    let b;
    if (from !== undefined || to !== undefined) {
      a = from === undefined ? 0 : d.lowerBound(time(from));
      b = to === undefined ? n - 1 : d.lowerBound(time(to) + 1) - 1;
    } else {
      b = n - 1;
      a = last ? n - last : 0;
    }
    a = Math.max(0, a);
    b = Math.min(n - 1, b);
    if (b < a) return fail(`no bars in that range; the chart has ${iso(d.time[0])} to ${iso(d.time[n - 1])}`);

    // Every formula runs over all the bars, so a window that starts before the range is filled from the bars before it.
    const series = evaluate(compiled, d);
    const chosen = [];
    if (test) {
      const run = test.bind().update(d, 0, n, { zone: zone() });
      const mask = run.out[test.outputs[test.outputs.length - 1].key];
      for (let i = a; i <= b; i++) if (mask[i] === 1) chosen.push(i);
    } else for (let i = a; i <= b; i++) chosen.push(i);

    const replaying = !!widget.replay?.();
    const lines = [
      `# ${state.symbol} ${state.tf}: ${b - a + 1} bars from ${iso(d.time[a])} to ${iso(d.time[b])}${test ? `; ${chosen.length} of them where ${condition.replace(/\s+/g, ' ')}` : ''}${replaying ? ' (a replay is on: only the bars it has shown)' : ''}`,
      `# times in ${zoneName()}; unknown values (na, such as a window still filling) are left out and counted`,
    ];
    if (!chosen.length) {
      lines.push('no bar meets the condition');
      return text(lines.join('\n'));
    }
    const at = (i) => (i >= 0 ? iso(d.time[i]) : '');
    lines.push('value,count,unknown,mean,median,stdev,min,min_time,max,max_time,sum,first,last');
    for (const name of names) {
      const s = describe(series[name], chosen);
      lines.push([name, ...statRow(s), stat(s.min), at(s.minAt), stat(s.max), at(s.maxAt), stat(s.sum), stat(s.first), stat(s.last)].join(','));
    }

    if (by) {
      const groups = new Map();
      for (const i of chosen) {
        const [key, label] = groupOf(by, d.time[i]);
        let group = groups.get(key);
        if (!group) groups.set(key, (group = { label, at: [] }));
        group.at.push(i);
      }
      let keys = [...groups.keys()].sort((x, y) => x - y);
      const room = Math.max(1, Math.floor(MAX_GROUPS / names.length));
      lines.push(`# by ${by}: ${keys.length} group${keys.length > 1 ? 's' : ''}${keys.length > room ? `, the latest ${room} shown` : ''}`);
      if (keys.length > room) keys = keys.slice(-room);
      lines.push(`${by},value,count,unknown,mean,median,stdev,min,max,sum`);
      for (const key of keys) {
        const group = groups.get(key);
        for (const name of names) {
          const s = describe(series[name], group.at);
          lines.push([group.label, name, ...statRow(s), stat(s.min), stat(s.max), stat(s.sum)].join(','));
        }
      }
    }

    if (top) {
      const lead = names[0];
      const v = series[lead];
      const ranked = chosen.filter((i) => Number.isFinite(v[i])).sort((x, y) => v[y] - v[x] || x - y);
      const k = Math.min(top, Math.floor(ranked.length / 2) || ranked.length);
      lines.push(`# the ${k} bars with the largest ${lead}, then the ${k} with the smallest`, `kind,rank,time,${names.join(',')}`);
      const row = (kind, r, i) => [kind, r, iso(d.time[i]), ...names.map((name) => stat(series[name][i]))].join(',');
      ranked.slice(0, k).forEach((i, r) => lines.push(row('largest', r + 1, i)));
      ranked.slice(-k).reverse().forEach((i, r) => lines.push(row('smallest', r + 1, i)));
    }

    if (correlate && names.length > 1) {
      lines.push('# correlation (Pearson) of the values with each other, over the bars where both are known', `value,${names.join(',')}`);
      for (const x of names) {
        const cells = names.map((y) => {
          if (x === y) return '1';
          const xs = [];
          const ys = [];
          for (const i of chosen) {
            const p = series[x][i];
            const q = series[y][i];
            if (Number.isFinite(p) && Number.isFinite(q)) {
              xs.push(p);
              ys.push(q);
            }
          }
          const r = correlation(xs, ys);
          return Number.isFinite(r) ? r.toFixed(3) : '';
        });
        lines.push(`${x},${cells.join(',')}`);
      }
    }

    if (other) {
      const bars = await feed.history(other.id, state.tf);
      const there = evaluate(compiled, bars);
      // During a replay the chart stops at its last bar: the other symbol's bars from that time on had not happened yet
      // (or not finished), so they are not paired. The chart's own last bar is still forming, so it goes too.
      const horizon = replaying ? d.time[n - 1] : Infinity;
      lines.push(`# versus ${other.id}: the same formulas on its ${state.tf} bars, paired with these bars by time${replaying ? `; none from ${iso(horizon)} on, where the replay stands` : ''}`, 'value,pairs,correlation,mean_here,mean_there');
      for (const name of names) {
        const xs = [];
        const ys = [];
        for (const i of chosen) {
          const t = d.time[i];
          if (t >= horizon) continue;
          const j = bars.lowerBound(t);
          if (j >= bars.length || bars.time[j] !== t) continue;
          const p = series[name][i];
          const q = there[name][j];
          if (Number.isFinite(p) && Number.isFinite(q)) {
            xs.push(p);
            ys.push(q);
          }
        }
        const r = correlation(xs, ys);
        const mean = (list) => (list.length ? list.reduce((acc, v) => acc + v, 0) / list.length : NaN);
        lines.push([name, xs.length, Number.isFinite(r) ? r.toFixed(3) : '', stat(mean(xs)), stat(mean(ys))].join(','));
      }
    }
    return text(lines.join('\n'));
  }

  const handlers = {
    get_chart_state: (input) => text(snapshot(input)),
    get_bars: (input) => text(barsCsv(input)),
    get_indicator_values: indicatorCsv,
    get_order_flow: getOrderFlow,
    analyze,
    capture_chart: capture,
    set_symbol: setSymbol,
    set_timeframe: setTimeframe,
    set_chart_type: setChartType,
    add_indicator: addIndicator,
    update_indicator: updateIndicator,
    remove_indicator: removeIndicator,
    add_drawing: addDrawing,
    update_drawing: updateDrawing,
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
    const [from, to] = flow.barTrades(i);
    if (to <= from) return fail(`no trades in the bar at ${iso(d.time[i])}\n${coverage(flow)}`);
    // The row size is chosen from the bar's own range up front: at one tick a wide bar has more rows than a
    // footprint is made of (FOOTPRINT_ROWS), and would come back as nothing.
    const tick = flow.tickSize;
    let lo = Infinity;
    let hi = -Infinity;
    for (let j = from; j < to; j++) {
      const level = Math.round(flow.trades.price[j] / tick);
      if (level < lo) lo = level;
      if (level > hi) hi = level;
    }
    const rowsFor = (k) => Math.floor((hi + (k >> 1)) / k) - Math.floor((lo + (k >> 1)) / k) + 1;
    const span = hi - lo + 1;
    let k = ticks ?? niceTicks(Math.ceil(span / 40));
    if (rowsFor(k) > FOOTPRINT_ROWS) {
      let least = Math.max(1, Math.ceil(span / FOOTPRINT_ROWS));
      while (rowsFor(least) > FOOTPRINT_ROWS) least++;
      return fail(`the bar at ${iso(d.time[i])} spans ${span} ticks, which is ${rowsFor(k)} rows at ticks = ${k}; a footprint has at most ${FOOTPRINT_ROWS} rows: use ticks of at least ${least}, or leave ticks out`);
    }
    const fp = flow.footprint(i, k);
    if (!fp) return fail(`no trades in the bar at ${iso(d.time[i])}\n${coverage(flow)}`);
    k = fp.k;
    const rowAt = (r) => price(rowPrice(fp.row0 + r, fp.k, fp.tickSize));
    const RATIO = 3;
    const flags = findImbalances(fp.bid, fp.ask, { ratio: RATIO });
    const stacks = stackedImbalances(flags, 3).map((run) => `${run.side} ${rowAt(run.from)}–${rowAt(run.to)}`);
    const ends = [fp.unfinishedHigh && 'high', fp.unfinishedLow && 'low'].filter(Boolean);
    // The ratio itself, so that it need not be worked out from the rows (the comparison is diagonal, see findImbalances).
    const times = (a, b) => (b > 0 ? `${+(a / b).toFixed(1)}x` : 'vs 0');
    const lines = [
      coverage(flow),
      `# footprint of the bar at ${iso(d.time[i])}: ${fp.rows} rows of ${k} tick${k > 1 ? 's' : ''} (${num(k * fp.tickSize)} each)`,
      `# buy ${num(fp.buy)}, sell ${num(fp.sell)}, delta ${num(fp.delta)}, volume ${num(fp.volume)}, VWAP ${price(fp.vwap)}, trades ${fp.trades}, point of control ${rowAt(fp.poc)}`,
      `# stacked imbalances: ${stacks.length ? stacks.join('; ') : 'none'}${ends.length ? `; unfinished auction at the ${ends.join(' and the ')}` : ''}`,
      `# imbalance (diagonal, flagged at ${RATIO}x or more): buy = ask of the row / bid of the row below; sell = bid of the row / ask of the row above`,
      'price,bid,ask,delta,imbalance',
    ];
    for (let r = fp.rows - 1; r >= 0; r--) {
      const marks = [];
      if (flags[r] & BUY_IMBALANCE) marks.push(`buy ${times(fp.ask[r], fp.bid[r - 1])}`);
      if (flags[r] & SELL_IMBALANCE) marks.push(`sell ${times(fp.bid[r], fp.ask[r + 1])}`);
      lines.push(`${rowAt(r)},${num(fp.bid[r])},${num(fp.ask[r])},${num(fp.ask[r] - fp.bid[r])},${marks.join(' + ')}`);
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
