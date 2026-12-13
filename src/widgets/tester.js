import { runBacktest } from '../backtest/Backtest.js';
import '../backtest/builtins.js';
import { RULE_SIDES, RuleError, ruleStrategy } from '../backtest/rules.js';
import { getLocale, t } from '../core/i18n.js';
import { strategies } from '../core/Registry.js';
import { timeframeById } from '../data/timeframes.js';
import { ICON, h, menuItem, svg } from './dom.js';
import { formulaField } from './formula-field.js';
import { renderReport } from './report.js';

/**
 * The strategy tester of the full chart widget: a panel under the chart that runs a strategy over the past
 * and shows how it would have done, with every trade marked on the chart and the account's equity in a pane
 * of its own.
 *
 * It only builds controls and calls the public API (`runBacktest`, `chart.trades`, `chart.addIndicator`).
 * A run uses the finest data the feed has (`feed.replaySources`), the same data a replay plays, so orders
 * fill tick by tick where there are ticks; a strategy sees only bars that have closed.
 *
 * What is tested is either a registered strategy (`strategies.register`, listed here like indicators are in
 * their dialog) with its inputs, or rules typed as formulas (see src/backtest/rules.js).
 *
 * The panel is also where a replay's trading practice shows its report (`show`).
 */

const RULE_LABELS = { long: 'Go long when', exit: 'Leave the long when', short: 'Go short when', cover: 'Leave the short when', stop: 'Protective stop', target: 'Profit target' };
const KINDS = [['none', 'None'], ['percent', 'Percent of the entry price'], ['atr', 'Multiple of the ATR (14)'], ['formula', 'A formula (price distance)']];
/** Above this many bars a change of symbol or timeframe waits for the Run button instead of running by itself. */
const AUTO_RUN_BARS = 250_000;

const DEFAULTS = {
  strategy: 'ma-cross',
  inputs: {},
  rules: {
    long: 'crossover(ema(close, 20), ema(close, 50))',
    exit: 'crossunder(ema(close, 20), ema(close, 50))',
    short: '',
    cover: '',
    stop: { kind: 'none', value: 2, formula: '2 * atr(14)' },
    target: { kind: 'none', value: 4, formula: '4 * atr(14)' },
  },
  range: 'all',
  capital: 100_000,
  sizeType: 'percent',
  sizeValue: 100,
  commission: 0,
  slippage: 0,
  shorts: true,
};

const plain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * The tester's settings from what was saved. They come back from storage, a link or a host, so anything of the
 * wrong shape gives way to the default instead of breaking the panel later.
 */
export function testerConfig(saved) {
  if (!plain(saved)) saved = {};
  const config = { ...DEFAULTS, ...saved, rules: { ...DEFAULTS.rules, ...(plain(saved.rules) ? saved.rules : {}) } };
  for (const key of ['stop', 'target']) {
    const d = (config.rules[key] = { ...DEFAULTS.rules[key], ...(plain(config.rules[key]) ? config.rules[key] : {}) });
    if (!KINDS.some(([kind]) => kind === d.kind)) d.kind = 'none';
  }
  if (config.strategy !== 'rules' && !strategies.has(config.strategy)) config.strategy = DEFAULTS.strategy;
  config.inputs = plain(config.inputs) ? Object.fromEntries(Object.entries(config.inputs).filter(([, values]) => plain(values))) : {};
  return config;
}

/** The rules as `ruleStrategy` takes them, from how the settings hold them. */
export function rulesFrom(rules) {
  const distance = (d) => (!d || d.kind === 'none' ? null : d.kind === 'percent' ? { percent: Number(d.value) } : d.kind === 'atr' ? { atr: Number(d.value) } : { formula: String(d.formula ?? '') });
  return { long: rules.long, exit: rules.exit, short: rules.short, cover: rules.cover, stop: distance(rules.stop), target: distance(rules.target) };
}

/**
 * @param {object} env
 * @param {import('../core/Chart.js').Chart} env.chart
 * @param {object} env.feed
 * @param {object} env.state the widget's saved state (`state.tester` holds the tester's settings)
 * @param {HTMLElement} env.panel the element under the chart that the tester fills
 * @param {() => import('../core/BarData.js').BarData} env.fullData every bar of the timeframe (not a replay's cut)
 * @param {(list: object[] | null) => void} env.showTrades put these trades on the chart, or take them off again
 * @param {() => string | null} env.blocked why a test cannot run now (a replay is on), or null
 * @param {(open: boolean) => void} [env.onToggle] the panel was opened or closed
 */
export function createTester({ chart, feed, state, panel, fullData, showTrades, blocked, openMenu, openDialog, toast, save, onToggle = () => {} }) {
  const config = (state.tester = testerConfig(state.tester));

  let open = false;
  /** What the panel shows: a test's result, or a report handed in from outside ({ title, stats, trades }). */
  let shown = null;
  let foreign = false;
  let status = '';
  let equity = null;
  const bar = h('div', { class: 'tester-bar' });
  const body = h('div', { class: 'tester-body' });
  panel.append(bar, body);

  const definition = () => (config.strategy === 'rules' ? null : strategies.get(config.strategy));
  const strategyName = () => (config.strategy === 'rules' ? t('Rules') : t(definition().name ?? definition().title));
  const count = () => new Intl.NumberFormat(getLocale() === 'ja' ? 'ja-JP' : 'en-US');

  function inputsOf(def) {
    const saved = config.inputs[def.id] ?? {};
    return Object.fromEntries(Object.entries(def.inputs ?? {}).map(([key, spec]) => [key, saved[key] ?? spec.default]));
  }

  /* ───────────── Running ───────────── */

  /**
   * Everything `runBacktest` needs for the chart as it is now; `override` replaces any of it (a strategy from
   * elsewhere, a time range). Throws a RuleError when the rules do not compile.
   */
  function options(override = null) {
    const tf = timeframeById.get(state.tf);
    const sources = feed.replaySources?.(state.symbol, tf.id);
    const tick = 10 ** -chart.main.precision;
    const def = override?.strategy ? null : definition();
    const opts = {
      ...(sources?.length ? { sources, timeframe: tf, utcOffset: feed.utcOffset ?? chart.zone } : { sources: [fullData()], timeframe: null, utcOffset: chart.zone }),
      zone: chart.zone,
      strategy: override?.strategy ?? def ?? ruleStrategy(rulesFrom(config.rules)),
      inputs: def ? inputsOf(def) : {},
      capital: Math.max(1, Number(config.capital) || DEFAULTS.capital),
      size: { type: config.sizeType, value: Math.max(0, Number(config.sizeValue) || 0) },
      commission: Math.max(0, Number(config.commission) || 0) / 100,
      slippage: Math.max(0, Number(config.slippage) || 0) * tick,
      tickSize: tick,
      allowShort: !!config.shorts,
    };
    if (config.range === 'visible') {
      const { from, to } = chart.visibleTimeRange();
      if (Number.isFinite(from)) opts.from = from;
      if (Number.isFinite(to)) opts.to = to;
    }
    return { ...opts, ...override };
  }

  /**
   * Run a test and show it. Throws when it cannot run: a replay is on (an Error), the rules do not compile
   * (a RuleError), the strategy itself threw.
   * @param {object} [override] options of `runBacktest` that replace the panel's own for this run
   * @returns the result of `runBacktest`
   */
  function test(override = null) {
    const why = blocked();
    if (why) throw new Error(why);
    const started = performance.now();
    const opts = options(override);
    const result = runBacktest(opts);
    const finest = opts.sources[opts.sources.length - 1];
    const ms = Math.round(performance.now() - started);
    status = t('{n} bars · {fills} · {ms} ms', { n: count().format(result.bars), fills: finest.aliased ? t('fills on ticks') : t('fills on bars'), ms });
    foreign = false;
    display(result, override?.strategy?.name);
    return result;
  }

  /** `test()` for the panel's own buttons: what went wrong is shown instead of thrown. Returns the result or null. */
  function run(override = null) {
    try {
      return test(override);
    } catch (e) {
      // What was on screen belonged to settings or data that are no longer the ones chosen.
      clear();
      if (e instanceof RuleError) {
        toast(`${t(RULE_LABELS[e.rule] ?? e.rule)}: ${t(e.template, e.params)}`);
        if (!override && !blocked()) settingsDialog();
      } else toast(blocked() ? e.message : t('The test could not run: {msg}', { msg: e.message }));
      render();
      return null;
    }
  }

  /** Put a result on the chart and in the panel. */
  function display(result, title = null) {
    shown = { ...result, title: title ?? strategyName() };
    openPanel();
    showTrades(result.trades);
    const points = result.equity;
    const inputs = { points, capital: result.options?.capital ?? config.capital };
    if (equity && chart.indicators.includes(equity)) chart.updateIndicator(equity, inputs);
    else equity = points?.length ? chart.addIndicator('equity', inputs) : null;
    render();
  }

  /** Take the result off the chart again. */
  function clear() {
    if (equity && chart.indicators.includes(equity)) chart.removeIndicator(equity);
    equity = null;
    if (shown) showTrades(null);
    shown = null;
    foreign = false;
    status = '';
    render();
  }

  /**
   * The chart now shows other data (another symbol or timeframe): a test that was on screen is run again, unless
   * the data is so long that it should wait to be asked.
   */
  function refresh() {
    if (!open || foreign || !shown) return;
    if (blocked() || fullData().length > AUTO_RUN_BARS) return clear();
    run();
  }

  /* ───────────── The panel ───────────── */

  function openPanel() {
    if (open) return;
    open = true;
    panel.hidden = false;
    render();
    onToggle(true);
  }

  function closePanel() {
    if (!open) return;
    clear();
    open = false;
    panel.hidden = true;
    onToggle(false);
  }

  function strategyMenu(menu, close) {
    menu.append(h('h6', null, t('Strategy')));
    const pick = (id) => {
      close();
      config.strategy = id;
      save();
      render();
      if (!blocked()) run();
    };
    menu.append(menuItem({ label: t('Rules'), sub: t('Entries and exits written as formulas'), on: config.strategy === 'rules', onclick: () => pick('rules') }));
    menu.append(h('hr'));
    for (const def of strategies.list()) {
      if (def.hidden) continue;
      menu.append(menuItem({ label: t(def.title ?? def.name), sub: def.description ? t(def.description) : undefined, on: config.strategy === def.id, onclick: () => pick(def.id) }));
    }
  }

  function rangeMenu(menu, close) {
    for (const [id, label, sub] of [['all', t('All data'), t('Everything the feed has')], ['visible', t('Bars on screen'), t('Only the bars on screen; earlier ones warm the indicators up')]]) {
      menu.append(
        menuItem({
          label,
          sub,
          on: config.range === id,
          onclick: () => {
            close();
            config.range = id;
            save();
            render();
          },
        }),
      );
    }
  }

  /** The bar of the tester itself: what to test, over which bars, and the button that runs it. */
  function ownBar(why) {
    const caret = svg(ICON.caret, 'caret');
    // A strategy's name is a host's text: it goes in as text, never as markup.
    const picker = (title, text, menu) => {
      const button = h('button', { class: 'btn', title, html: caret, onclick: () => openMenu(button, menu) });
      button.prepend(h('span', null, text));
      return button;
    };
    const strategyBtn = picker(t('Strategy'), strategyName(), strategyMenu);
    const rangeBtn = picker(t('The bars that are traded'), config.range === 'visible' ? t('Bars on screen') : t('All data'), rangeMenu);
    bar.replaceChildren(
      h('span', { class: 'label' }, t('Strategy tester')),
      strategyBtn,
      h('button', { class: 'btn icon', title: t('Strategy settings'), html: svg(ICON.sliders), onclick: settingsDialog }),
      rangeBtn,
      h('button', { class: 'btn primary', title: why ?? t('Run the strategy over the past'), disabled: !!why, html: `${svg(ICON.play)}<span>${t('Run')}</span>`, onclick: () => run() }),
      h('span', { class: 'status hide-narrow' }, status),
      h('div', { class: 'spacer' }),
      h('button', { class: 'btn icon', title: t('Close'), html: svg(ICON.close), onclick: closePanel }),
    );
  }

  function render() {
    if (!open) return;
    const why = blocked();
    if (foreign) {
      // A report from elsewhere (a practice session): nothing here to choose or to run.
      bar.replaceChildren(h('span', { class: 'label' }, t('Report')), h('span', { class: 'name' }, String(shown?.title ?? '')), h('div', { class: 'spacer' }), h('button', { class: 'btn icon', title: t('Close'), html: svg(ICON.close), onclick: closePanel }));
    } else ownBar(why);
    renderReport(body, shown, {
      price: (v) => chart.main.format(v),
      zone: chart.zone,
      interval: fullData().interval,
      onPick: (trade) => chart.trades.reveal(trade),
      empty: why ?? t('Choose a strategy and press Run: it is played over the past, bar by bar, and never sees a bar before it has closed'),
    });
  }

  /* ───────────── Settings ───────────── */

  /** A label that names its control, for a click and for a screen reader. */
  let fields = 0;
  function labelFor(control, text) {
    control.id = `tester-field-${++fields}`;
    return h('label', { for: control.id }, text);
  }

  function numberRow(form, label, value, { min = 0, max, step = 'any', onChange }) {
    const control = h('input', { type: 'number', min, max, step, value });
    control.addEventListener('input', () => {
      const v = Number(control.value);
      if (!Number.isFinite(v) || v < min || v > (max ?? Infinity)) return;
      onChange(v);
      save();
    });
    form.append(labelFor(control, label), h('div', { class: 'field' }, control));
    return control;
  }

  function selectRow(form, label, value, choices, onChange) {
    const control = h('select', null, choices.map(([id, text]) => h('option', { value: id, selected: id === value }, t(text))));
    control.addEventListener('change', () => {
      onChange(control.value);
      save();
    });
    form.append(labelFor(control, label), h('div', { class: 'field' }, control));
    return control;
  }

  function rulesForm(form) {
    const wide = (el) => ((el.style.gridColumn = '1 / 3'), el);
    for (const side of RULE_SIDES) {
      const field = formulaField({
        value: config.rules[side] ?? '',
        label: t(RULE_LABELS[side]),
        expect: 'bool',
        optional: true,
        rows: 2,
        onChange: (text) => {
          config.rules[side] = text;
          save();
        },
      });
      form.append(wide(h('label', { class: 'rule' }, t(RULE_LABELS[side]))), wide(field.el));
    }
    for (const [key, label] of [['stop', 'Protective stop'], ['target', 'Profit target']]) {
      const d = config.rules[key];
      const detail = h('div', { style: 'display:contents' });
      const build = () => {
        detail.replaceChildren();
        if (d.kind === 'percent' || d.kind === 'atr') numberRow(detail, d.kind === 'percent' ? t('Distance (%)') : t('Multiple'), d.value, { min: 0.01, onChange: (v) => (d.value = v) });
        else if (d.kind === 'formula') {
          const field = formulaField({ value: d.formula, label: t(label), expect: 'number', rows: 1, onChange: (text) => ((d.formula = text), save()) });
          detail.append(wide(field.el));
        }
      };
      selectRow(form, t(label), d.kind, KINDS, (kind) => {
        d.kind = kind;
        build();
      });
      form.append(detail);
      build();
    }
  }

  function inputsForm(form, def) {
    const values = (config.inputs[def.id] ??= {});
    const current = inputsOf(def);
    const set = (key, v) => {
      values[key] = v;
      save();
    };
    for (const [key, spec] of Object.entries(def.inputs ?? {})) {
      const label = spec.label ? t(spec.label) : key;
      if (spec.type === 'int' || spec.type === 'float') {
        const control = h('input', { type: 'number', min: spec.min, max: spec.max, step: spec.step ?? (spec.type === 'int' ? 1 : 'any'), value: current[key] });
        control.addEventListener('input', () => {
          const v = spec.type === 'int' ? Math.round(Number(control.value)) : Number(control.value);
          if (Number.isFinite(v) && v >= (spec.min ?? -Infinity) && v <= (spec.max ?? Infinity)) set(key, v);
        });
        form.append(labelFor(control, label), h('div', { class: 'field' }, control));
      } else if (spec.type === 'bool') {
        const control = h('input', { type: 'checkbox', checked: current[key] });
        control.addEventListener('change', () => set(key, control.checked));
        form.append(labelFor(control, label), h('div', { class: 'field' }, control));
      } else if (spec.type === 'select') {
        const control = h('select', null, spec.options.map(([value, text]) => h('option', { value, selected: current[key] === value }, t(text))));
        control.addEventListener('change', () => set(key, control.value));
        form.append(labelFor(control, label), h('div', { class: 'field' }, control));
      }
    }
    if (!Object.keys(def.inputs ?? {}).length) form.append(h('div', { class: 'muted', style: 'grid-column:1/3' }, t('Nothing to configure')));
  }

  function settingsDialog() {
    const def = definition();
    const strategy = h('div', { class: 'form' }, h('h6', null, def ? t(def.title ?? def.name) : t('Rules')));
    if (def) inputsForm(strategy, def);
    else rulesForm(strategy);
    const account = h('div', { class: 'form' }, h('h6', null, t('Account and costs')));
    numberRow(account, t('Starting capital'), config.capital, { min: 1, onChange: (v) => (config.capital = v) });
    selectRow(account, t('Each order trades'), config.sizeType, [['percent', 'A share of the equity (%)'], ['cash', 'A fixed amount of money'], ['units', 'A fixed quantity']], (v) => (config.sizeType = v));
    numberRow(account, t('That share, amount or quantity'), config.sizeValue, { min: 0, onChange: (v) => (config.sizeValue = v) });
    numberRow(account, t('Commission (% of each fill)'), config.commission, { min: 0, max: 100, onChange: (v) => (config.commission = v) });
    numberRow(account, t('Slippage (ticks)'), config.slippage, { min: 0, step: 1, onChange: (v) => (config.slippage = v) });
    const shorts = h('input', { type: 'checkbox', checked: !!config.shorts });
    shorts.addEventListener('change', () => {
      config.shorts = shorts.checked;
      save();
    });
    account.append(labelFor(shorts, t('Allow short positions')), h('div', { class: 'field' }, shorts));
    const dlg = openDialog(t('Strategy settings'), {
      body: h('div', { class: 'body' }, strategy, account),
      footer: [
        h('button', { class: 'btn outline', onclick: () => dlg.close() }, t('Close')),
        h(
          'button',
          {
            class: 'btn primary',
            onclick: () => {
              // A formula still being typed is applied before the run reads it.
              dlg.dialog.querySelector('textarea:focus')?.blur();
              dlg.close();
              run();
            },
          },
          t('Run'),
        ),
      ],
    });
  }

  panel.hidden = true;

  return {
    config,
    get isOpen() {
      return open;
    },
    /** The result on screen, if any. */
    get result() {
      return foreign ? null : shown;
    },
    /** Whether the panel is showing a report handed in with `show()`. */
    get reporting() {
      return open && foreign;
    },
    open: openPanel,
    close: closePanel,
    toggle: () => (open ? closePanel() : openPanel()),
    run,
    test,
    refresh,
    clear,
    render,
    /**
     * Show a report that was made elsewhere (the trading practice of a replay): `{ title, stats, trades }`.
     * The panel's own controls are disabled while it is shown; `release()` gives the panel back.
     */
    show(report) {
      if (equity && chart.indicators.includes(equity)) chart.removeIndicator(equity);
      equity = null;
      shown = report;
      foreign = true;
      status = '';
      openPanel();
      render();
    },
    release() {
      if (!foreign) return;
      foreign = false;
      shown = null;
      render();
    },
  };
}
