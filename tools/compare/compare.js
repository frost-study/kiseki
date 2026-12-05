/**
 * Comparison benchmark (tools/compare/index.html): Kiseki and other open-source chart libraries, given the same
 * data, the same box and the same steps.
 *
 * This is the one place in the project where third-party code runs. The other libraries are fetched from a CDN
 * when Run is pressed, at pinned versions and checked against a hash; nothing of them is in the repository, and
 * this folder is not part of the published site.
 *
 * What is measured, for every library alike: the main-thread time one step costs. A step is called once per
 * display frame; its cost is the time of the call itself, the microtasks it leaves behind, and every
 * animation-frame callback that runs before the next step (requestAnimationFrame is wrapped before any library
 * loads, so their drawing is on the clock whoever schedules it). GPU rasterization is not on this clock.
 *
 * Each library is used the way its documentation shows for a large series, with animation and interaction off
 * and nothing but the series itself (no volume, no indicators). Where a library cannot do what a step asks
 * (show a million candles at once, say), the cell is left empty rather than timing something else.
 *
 * tools/compare.mjs drives this page in headless Chrome and prints the tables as Markdown.
 */
import { BarData, Chart } from '../../src/index.js';
import { applyThemeVars } from '../../src/core/styles.js';
import { resolveTheme } from '../../src/core/theme.js';

/* ───────────── The clock ───────────── */

const nativeRaf = window.requestAnimationFrame.bind(window);
let busy = 0;

/** Time `fn` and what it leaves in the microtask queue. */
function timed(fn) {
  const start = performance.now();
  try {
    return fn();
  } finally {
    const end = performance.now();
    busy += end - start;
    queueMicrotask(() => (busy += performance.now() - end));
  }
}

// Every animation-frame callback of every library is timed (ours go through nativeRaf and are not).
window.requestAnimationFrame = (callback) => nativeRaf((time) => timed(() => callback(time)));

const takeBusy = () => {
  const b = busy;
  busy = 0;
  return b;
};
const frame = () => new Promise((r) => nativeRaf(r));
const pause = () => new Promise((r) => nativeRaf(() => setTimeout(r, 0)));

function percentile(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

/**
 * Call `step(i)` once per frame and return the cost of a step (median and 95th percentile).
 * A slow library gets fewer frames rather than minutes: the run stops once `budget` ms have passed.
 */
async function frames(step, { warmup = 10, count = 60, budget = 6000 } = {}) {
  const out = [];
  const started = performance.now();
  let warm = warmup;
  await frame();
  takeBusy();
  for (let i = 0; out.length < count; i++) {
    timed(() => step(i));
    // A callback the step queued runs before this one in the next frame (callbacks run in the order they were asked for).
    await frame();
    const cost = takeBusy();
    const elapsed = performance.now() - started;
    if (warm > 0 && elapsed < budget / 4) warm--;
    else {
      warm = 0;
      out.push(cost);
    }
    if (elapsed > budget && out.length >= 5) break;
  }
  const sorted = [...out].sort((a, b) => a - b);
  return { median: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), frames: out.length };
}

/* ───────────── The data ───────────── */

function random(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

/** One-minute candles (kind 'candles') or one value a second (kind 'line'), as plain columns. */
function makeData(kind, n) {
  const rnd = random(kind === 'line' ? 11 : 7);
  const time = new Float64Array(n);
  const open = new Float64Array(n);
  const high = new Float64Array(n);
  const low = new Float64Array(n);
  const close = new Float64Array(n);
  const stepMs = kind === 'line' ? 1000 : 60_000;
  let t = Date.UTC(2000, 0, 1);
  let price = 100;
  for (let i = 0; i < n; i++) {
    const o = price;
    const c = Math.max(1, o * (1 + (rnd() - 0.5) * (kind === 'line' ? 0.0004 : 0.004)));
    time[i] = t;
    open[i] = o;
    close[i] = c;
    high[i] = kind === 'line' ? Math.max(o, c) : Math.max(o, c) * (1 + rnd() * 0.0015);
    low[i] = kind === 'line' ? Math.min(o, c) : Math.min(o, c) * (1 - rnd() * 0.0015);
    price = c;
    t += stepMs;
  }
  return { kind, n, time, open, high, low, close };
}

/** The last bar as step i of the live test leaves it. */
function liveBar(d, i) {
  const last = d.n - 1;
  const close = d.close[last] * (1 + Math.sin(i + 1) * 0.001);
  return { time: d.time[last], open: d.open[last], high: Math.max(d.high[last], close), low: Math.min(d.low[last], close), close };
}

/* ───────────── The libraries ───────────── */

const CDN = 'https://cdn.jsdelivr.net/npm/';

function loadScript(src, integrity) {
  return new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = src;
    el.integrity = integrity;
    el.crossOrigin = 'anonymous';
    el.onload = resolve;
    el.onerror = () => reject(new Error(`could not load ${src}`));
    document.head.append(el);
  });
}

function loadStyle(href, integrity) {
  return new Promise((resolve, reject) => {
    const el = document.createElement('link');
    el.rel = 'stylesheet';
    el.href = href;
    el.integrity = integrity;
    el.crossOrigin = 'anonymous';
    el.onload = resolve;
    el.onerror = () => reject(new Error(`could not load ${href}`));
    document.head.append(el);
  });
}

/**
 * An adapter: `load()` fetches the library; `create(el, d)` builds an empty chart for data d and returns
 *   prepare()        the data in the shape the library takes (not timed: Kiseki's columns are not either)
 *   setData(rows)    show it (timed as Load, with the first frame)
 *   window(a, b)     show bars a … b (indices)
 *   visible()        how many bars are on screen (asked a frame after `window`; NaN when the library cannot tell)
 *   tick(bar)        change the last bar
 *   destroy()
 */
export const LIBRARIES = [
  {
    id: 'kiseki',
    name: 'Kiseki',
    version: 'this repository',
    kinds: ['candles', 'line'],
    load: async () => {},
    create(el, d) {
      const chart = new Chart(el, { type: d.kind === 'line' ? 'line' : 'candlestick', theme: 'light', interactive: false });
      chart.setSymbol({ name: 'BENCH', precision: 2 }, '');
      const ts = chart.timeScale;
      return {
        prepare() {
          const data = d.kind === 'line' ? BarData.ticks(d.n) : new BarData(d.n);
          for (let i = 0; i < d.n; i++) data.push(d.time[i], d.open[i], d.high[i], d.low[i], d.close[i], 0);
          return data;
        },
        setData: (data) => chart.setData(data),
        window(a, b) {
          ts.barSpacing = ts.width / (b - a + 1);
          ts.rightIndex = b + 0.5;
          chart.invalidate();
        },
        visible() {
          const [from, to] = ts.visibleRange();
          return to - from;
        },
        tick: (bar) => chart.update({ ...bar, volume: 0 }),
        destroy: () => chart.destroy(),
      };
    },
  },
  {
    id: 'lightweight-charts',
    name: 'Lightweight Charts',
    version: '5.3.0',
    kinds: ['candles', 'line'],
    load: () => loadScript(`${CDN}lightweight-charts@5.3.0/dist/lightweight-charts.standalone.production.js`, 'sha256-M4piXs5SxbhfsCbiItrV0PNl90UGCvv66WvakWNhQuk='),
    create(el, d) {
      const L = window.LightweightCharts;
      const chart = L.createChart(el, {
        width: el.clientWidth,
        height: el.clientHeight,
        handleScroll: false,
        handleScale: false,
        // The default stops zooming out at half a pixel per bar.
        // Conflation is the library's own switch for views with many bars to a pixel.
        timeScale: { minBarSpacing: 0.0001, rightOffset: 0, timeVisible: true, enableConflation: true },
      });
      const series = d.kind === 'line' ? chart.addSeries(L.LineSeries, {}) : chart.addSeries(L.CandlestickSeries, {});
      const row = (t, o, h, l, c) => (d.kind === 'line' ? { time: t / 1000, value: c } : { time: t / 1000, open: o, high: h, low: l, close: c });
      return {
        prepare() {
          const rows = new Array(d.n);
          for (let i = 0; i < d.n; i++) rows[i] = row(d.time[i], d.open[i], d.high[i], d.low[i], d.close[i]);
          return rows;
        },
        setData: (rows) => series.setData(rows),
        window(a, b) {
          chart.timeScale().setVisibleLogicalRange({ from: a - 0.5, to: b + 0.5 });
        },
        visible() {
          const r = chart.timeScale().getVisibleLogicalRange();
          return r ? r.to - r.from : NaN;
        },
        tick: (bar) => series.update(row(bar.time, bar.open, bar.high, bar.low, bar.close)),
        destroy: () => chart.remove(),
      };
    },
  },
  {
    id: 'klinecharts',
    name: 'KLineChart',
    version: '10.1.1',
    kinds: ['candles'],
    load: () => loadScript(`${CDN}klinecharts@10.1.1/dist/umd/klinecharts.min.js`, 'sha256-GPw2mqO6F6nhkFWeEsLItgJwCHgX07Bt94/X3HeXetM='),
    create(el, d) {
      const K = window.klinecharts;
      const chart = K.init(el);
      let push = null;
      let rows = null;
      let spaced = 0;
      return {
        prepare() {
          const list = new Array(d.n);
          for (let i = 0; i < d.n; i++) list[i] = { timestamp: d.time[i], open: d.open[i], high: d.high[i], low: d.low[i], close: d.close[i], volume: 0 };
          return list;
        },
        setData(list) {
          rows = list;
          chart.setSymbol({ ticker: 'BENCH', pricePrecision: 2, volumePrecision: 0 });
          chart.setPeriod({ span: 1, type: 'minute' });
          chart.setDataLoader({
            getBars: ({ callback }) => callback(rows, false),
            subscribeBar: ({ callback }) => (push = callback),
            unsubscribeBar: () => (push = null),
          });
        },
        window(a, b) {
          const wanted = b - a + 1;
          const visible = () => {
            chart.scrollToDataIndex(b, 0);
            return this.visible();
          };
          if (wanted !== spaced) {
            // A bar is at least one pixel wide, and the plot is narrower than the box by the price axis:
            // set the width from the box, then correct it by what is then on screen.
            spaced = wanted;
            chart.setOffsetRightDistance(0);
            const space = Math.max(1, el.clientWidth / wanted);
            chart.setBarSpace(space);
            const shown = visible();
            if (space > 1 && shown > 0) chart.setBarSpace(Math.max(1, (space * shown) / wanted));
          }
          chart.scrollToDataIndex(b, 0);
        },
        visible() {
          const r = chart.getVisibleRange();
          return r.realTo - r.realFrom;
        },
        tick: (bar) => push?.({ timestamp: bar.time, open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: 0 }),
        destroy: () => K.dispose(el),
      };
    },
  },
  {
    id: 'echarts',
    name: 'Apache ECharts',
    version: '6.1.0',
    kinds: ['candles', 'line'],
    load: () => loadScript(`${CDN}echarts@6.1.0/dist/echarts.min.js`, 'sha256-tmslrrTfhOMxmdwhaUAU0zbSIsvZ3rDlp8FL1qoND9A='),
    create(el, d) {
      const chart = window.echarts.init(el, null, { renderer: 'canvas' });
      let values = null;
      return {
        prepare() {
          const labels = new Array(d.n);
          const data = new Array(d.n);
          for (let i = 0; i < d.n; i++) {
            labels[i] = String(i);
            // ECharts takes a candle as [open, close, low, high].
            data[i] = d.kind === 'line' ? d.close[i] : [d.open[i], d.close[i], d.low[i], d.high[i]];
          }
          return { labels, data };
        },
        setData({ labels, data }) {
          values = data;
          chart.setOption({
            animation: false,
            grid: { left: 50, right: 10, top: 10, bottom: 30 },
            xAxis: { type: 'category', data: labels },
            yAxis: { scale: true },
            dataZoom: [{ type: 'inside', startValue: 0, endValue: d.n - 1, disabled: true }],
            series: [d.kind === 'line' ? { type: 'line', showSymbol: false, sampling: 'lttb', data } : { type: 'candlestick', data }],
          });
        },
        window(a, b) {
          chart.dispatchAction({ type: 'dataZoom', startValue: a, endValue: b });
        },
        visible() {
          const zoom = chart.getOption().dataZoom[0];
          return zoom.endValue - zoom.startValue + 1;
        },
        tick(bar) {
          // There is no call for one changed value: the series' data is set again.
          values[d.n - 1] = d.kind === 'line' ? bar.close : [bar.open, bar.close, bar.low, bar.high];
          chart.setOption({ series: [{ data: values }] });
        },
        destroy: () => chart.dispose(),
      };
    },
  },
  {
    id: 'uplot',
    name: 'uPlot',
    version: '1.6.32',
    kinds: ['line'],
    load: () =>
      Promise.all([
        loadScript(`${CDN}uplot@1.6.32/dist/uPlot.iife.min.js`, 'sha256-GcjUxq2Ikpp59K5J1vcWFWbf0Lo9FcxJXpdPeH63jx8='),
        loadStyle(`${CDN}uplot@1.6.32/dist/uPlot.min.css`, 'sha256-32MMao1vjur/JktQ9zzlsRT2Rv/ZoLt08EmwoAE1+gQ='),
      ]),
    create(el, d) {
      let plot = null;
      let cols = null;
      return {
        prepare() {
          const xs = new Float64Array(d.n);
          for (let i = 0; i < d.n; i++) xs[i] = d.time[i] / 1000;
          return [xs, Float64Array.from(d.close)];
        },
        setData(data) {
          cols = data;
          plot = new window.uPlot(
            { width: el.clientWidth, height: el.clientHeight, legend: { show: false }, cursor: { show: false }, series: [{}, { stroke: '#345', width: 1 }] },
            data,
            el,
          );
        },
        window(a, b) {
          plot.setScale('x', { min: cols[0][a], max: cols[0][b] });
        },
        // The x scale is in seconds and the line has one value a second.
        visible: () => plot.scales.x.max - plot.scales.x.min + 1,
        tick(bar) {
          cols[1][d.n - 1] = bar.close;
          plot.setData(cols, false);
          plot.redraw(true, false);
        },
        destroy: () => plot?.destroy(),
      };
    },
  },
];

/* ───────────── The run ───────────── */

export const PRESETS = {
  quick: [
    { kind: 'candles', n: 10_000 },
    { kind: 'candles', n: 100_000 },
    { kind: 'line', n: 100_000 },
  ],
  full: [
    { kind: 'candles', n: 10_000 },
    { kind: 'candles', n: 100_000 },
    { kind: 'candles', n: 1_000_000 },
    { kind: 'line', n: 1_000_000 },
  ],
};

const VIEW = 150;

/** A step that changes the view, unless the library cannot show that many bars (then the reason, as text). */
async function windowed(inst, range, wanted) {
  inst.window(...range(0));
  await pause();
  await pause();
  const shown = inst.visible();
  if (shown === shown && shown < wanted * 0.9) return { skipped: `shows at most ${Math.round(shown).toLocaleString('en-US')} bars` };
  return frames((i) => inst.window(...range(i)));
}

async function measure(stage, lib, d) {
  stage.replaceChildren();
  const el = document.createElement('div');
  el.style.cssText = 'width:100%;height:100%;position:relative';
  stage.append(el);
  const inst = lib.create(el, d);
  try {
    const rows = inst.prepare();
    await pause();
    await pause();
    takeBusy();
    timed(() => inst.setData(rows));
    await frame();
    await frame();
    const load = takeBusy();
    await pause();

    const n = d.n;
    const zoomedOut = await windowed(inst, (i) => [i % 2, n - 1], n);
    const right = (i) => n - 1 - (i % 50) * 3;
    const panning = await windowed(inst, (i) => [right(i) - VIEW + 1, right(i)], VIEW);
    inst.window(n - VIEW, n - 1);
    await pause();
    const live = await frames((i) => inst.tick(liveBar(d, i)));
    return { id: lib.id, name: lib.name, version: lib.version, load, zoomedOut, panning, live };
  } finally {
    inst.destroy();
    stage.replaceChildren();
  }
}

export async function runCompare(preset = 'full', onResult = () => {}, onStatus = () => {}) {
  const stage = document.getElementById('stage');
  const list = Array.isArray(preset) ? preset : PRESETS[preset];
  onStatus('Fetching the libraries…');
  await Promise.all(LIBRARIES.map((lib) => lib.load()));
  const count = new Intl.NumberFormat('en-US');
  const results = [];
  for (const item of list) {
    const d = makeData(item.kind, item.n);
    const group = { kind: item.kind, n: item.n, rows: [] };
    results.push(group);
    for (const lib of LIBRARIES) {
      if (!lib.kinds.includes(item.kind)) continue;
      onStatus(`${item.kind} × ${count.format(item.n)}: ${lib.name}…`);
      await pause();
      let row;
      try {
        row = await measure(stage, lib, d);
      } catch (err) {
        row = { id: lib.id, name: lib.name, version: lib.version, error: String(err?.message ?? err) };
      }
      group.rows.push(row);
      onResult(group, row);
      await pause();
    }
  }
  onStatus('');
  return results;
}

export function environment() {
  const stage = document.getElementById('stage');
  return { userAgent: navigator.userAgent, devicePixelRatio: window.devicePixelRatio, cores: navigator.hardwareConcurrency ?? null, stage: [stage.clientWidth, stage.clientHeight] };
}

/* ───────────── The page ───────────── */

const dark = matchMedia('(prefers-color-scheme: dark)').matches;
applyThemeVars(document.documentElement, resolveTheme(dark ? 'dark' : 'light'));

const runButton = document.getElementById('run');
const presetSelect = document.getElementById('preset');
const status = document.getElementById('status');
const resultsEl = document.getElementById('results');
const env = document.getElementById('env');

export const ms = (v) => (v < 100 ? v.toFixed(1) : v.toFixed(0));
export const cell = (r) => (r.skipped ? '—' : `${ms(r.median)} / ${ms(r.p95)}`);
export const title = (g) => `${g.kind === 'line' ? 'Line' : 'Candles'}, ${new Intl.NumberFormat('en-US').format(g.n)} points`;
export const notes = (row) => [row.error, row.zoomedOut?.skipped && `zoomed out: ${row.zoomedOut.skipped}`, row.panning?.skipped && `panning: ${row.panning.skipped}`].filter(Boolean).join('; ');

const tables = new Map();

function show(group, row) {
  let body = tables.get(group);
  if (!body) {
    const heading = document.createElement('h2');
    heading.textContent = title(group);
    const wrap = document.createElement('div');
    wrap.className = 'scroll';
    const table = document.createElement('table');
    table.innerHTML = '<thead><tr><th scope="col">Library</th><th scope="col">Load</th><th scope="col">Zoomed out</th><th scope="col">Panning</th><th scope="col">Live tick</th><th scope="col"></th></tr></thead><tbody></tbody>';
    wrap.append(table);
    resultsEl.append(heading, wrap);
    body = table.querySelector('tbody');
    tables.set(group, body);
  }
  const tr = document.createElement('tr');
  const cells = row.error ? [`${row.name} ${row.version}`, '—', '—', '—', '—'] : [`${row.name} ${row.version}`, `${ms(row.load)} ms`, cell(row.zoomedOut), cell(row.panning), cell(row.live)];
  for (const text of [...cells, notes(row)]) {
    const td = document.createElement('td');
    td.textContent = text;
    tr.append(td);
  }
  tr.lastChild.className = 'note';
  body.append(tr);
}

async function start(preset) {
  runButton.disabled = true;
  resultsEl.replaceChildren();
  tables.clear();
  const e = environment();
  env.textContent = `${e.userAgent} · devicePixelRatio ${e.devicePixelRatio} · chart ${e.stage[0]}×${e.stage[1]} CSS px · ms per step, median / 95th percentile`;
  try {
    return await runCompare(preset, show, (s) => (status.textContent = s));
  } catch (err) {
    status.textContent = `Stopped: ${err.message}`;
    throw err;
  } finally {
    runButton.disabled = false;
  }
}

runButton.addEventListener('click', () => start(presetSelect.value));

// For tools/compare.mjs
window.runCompare = start;
window.compareEnvironment = environment;
