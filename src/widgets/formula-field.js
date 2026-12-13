import { t } from '../core/i18n.js';
import { FORMULA_FUNCTIONS, FORMULA_SERIES, compileFormula } from '../formula/Formula.js';
import { h } from './dom.js';

/**
 * A text box for a formula (src/formula/Formula.js), used wherever the chart widget asks for one: the Formula
 * indicator's settings and the rules of the strategy tester.
 *
 *   const field = formulaField({ value: 'ema(close, 20)', onChange: (text) => chart.updateIndicator(ind, { expr: text }) });
 *   form.append(field.el);
 *
 * The text is checked as it is typed. A formula that compiles is handed to `onChange`; one that does not is
 * explained under the box, with the place marked, and the last good formula stays in effect. Under the box a
 * list of the series and functions opens on request; choosing one inserts it at the cursor.
 *
 * @param {object} opts
 * @param {string} [opts.value]
 * @param {(text: string) => void} opts.onChange called with a formula that compiles (it may still throw to refuse it)
 * @param {'number' | 'bool' | null} [opts.expect] the type its (first) output must have: 'bool' for a rule
 * @param {boolean} [opts.optional] an empty box is fine (onChange gets '')
 * @param {number} [opts.rows=3]
 * @param {string} [opts.label] accessible name
 * @param {string} [opts.placeholder]
 */
export function formulaField({ value = '', onChange, expect = null, optional = false, rows = 3, label, placeholder }) {
  const input = h('textarea', { class: 'formula', rows, spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', 'aria-label': label ?? t('Formula'), placeholder });
  input.value = value;
  const problem = h('div', { class: 'formula-error', role: 'alert', hidden: true });
  const help = h('details', { class: 'formula-help' }, h('summary', null, t('Series and functions')));
  let timer = 0;

  /** What is wrong with the text, in the UI's language, or null. */
  function check(text) {
    if (optional && !text.trim()) return null;
    let formula;
    try {
      formula = compileFormula(text);
    } catch (e) {
      return e;
    }
    const first = formula.outputs[0];
    if (expect === 'bool' && first.type !== 'bool') return { template: 'This needs a condition (true or false), such as close > sma(close, 20)', params: {} };
    if (expect === 'number' && first.type !== 'number') return { template: 'This needs a number, such as 2 * atr(14)', params: {} };
    return null;
  }

  function show(error) {
    problem.hidden = !error;
    input.classList.toggle('bad', !!error);
    if (!error) return;
    const where = error.line ? `${t('Line {line}, column {col}', { line: error.line, col: error.col })}: ` : '';
    problem.textContent = where + (error.template ? t(error.template, error.params ?? {}) : String(error.message ?? error));
  }

  function apply() {
    clearTimeout(timer);
    const text = input.value;
    let error = check(text);
    if (!error) {
      try {
        onChange(optional && !text.trim() ? '' : text);
      } catch (e) {
        error = e;
      }
    }
    show(error);
    return !error;
  }

  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(apply, 180);
  });
  input.addEventListener('blur', apply);
  // Tab moves on, as everywhere else in a dialog; a formula has no use for a tab character.

  function insert(text, caretBack = 0) {
    const a = input.selectionStart ?? input.value.length;
    const b = input.selectionEnd ?? a;
    input.setRangeText(text, a, b, 'end');
    if (caretBack) input.selectionStart = input.selectionEnd = input.selectionEnd - caretBack;
    input.focus();
    apply();
  }

  let built = false;
  help.addEventListener('toggle', () => {
    if (!help.open || built) return;
    built = true;
    const groups = new Map();
    for (const fn of FORMULA_FUNCTIONS) groups.set(fn.category, [...(groups.get(fn.category) ?? []), fn]);
    help.append(
      h('h6', null, t('Series')),
      h('div', { class: 'chips' }, FORMULA_SERIES.map((s) => h('button', { type: 'button', class: 'chip', title: t(s.description), onclick: () => insert(s.name) }, s.name))),
    );
    for (const [category, list] of groups) {
      help.append(
        h('h6', null, t(category)),
        h('div', { class: 'chips' }, list.map((fn) => h('button', { type: 'button', class: 'chip', title: `${fn.signature}: ${t(fn.description)}`, onclick: () => insert(`${fn.name}()`, 1) }, fn.name))),
      );
    }
    help.append(h('p', { class: 'muted' }, t('x[1] is the value one bar ago. A formula only ever sees bars that have closed or are forming: it cannot look ahead.')));
  });

  return {
    el: h('div', { class: 'formula-field' }, input, problem, help),
    input,
    /** Check and apply what is in the box now. @returns {boolean} whether it was accepted */
    apply,
    get value() {
      return input.value;
    },
    set value(text) {
      input.value = text;
      show(null);
    },
  };
}
