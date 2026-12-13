/**
 * What Kiseki Formula says when a text is not a formula it can run.
 *
 * Every problem is a FormulaError that points at the characters it is about ([pos, end) into the source, and the
 * 1-based line and column of pos) and carries its message twice: filled in (`message`) and as the template it
 * came from with the values that went into it (`template`, `params`), so a user interface can translate the
 * template and fill it in itself. Templates are plain sentences a person who does not program can act on.
 *
 *   new FormulaError('Unknown name “{name}”', { name: 'clsoe' }, 4, 9);
 *
 * `suggest` finds the known name a misspelt one was probably meant to be.
 */
export class FormulaError extends Error {
  /**
   * @param {string} template the message with {placeholders}, the same for every error of its kind
   * @param {Record<string, string | number>} [params] the values of the placeholders
   * @param {number} [pos] first character the error is about
   * @param {number} [end] one past the last character it is about
   * @param {string} [source] the formula, to work out `line` and `col` (the compiler fills them in otherwise)
   */
  constructor(template, params = {}, pos = 0, end = pos, source = undefined) {
    super(fillTemplate(template, params));
    this.name = 'FormulaError';
    this.template = template;
    this.params = params;
    this.pos = pos;
    this.end = end;
    this.line = 1;
    this.col = pos + 1;
    if (typeof source === 'string') locate(this, source);
  }
}

/** A template with its {placeholders} replaced by the values in `params` (unknown placeholders stay as they are). */
export function fillTemplate(template, params) {
  return template.replace(/\{(\w+)\}/g, (whole, key) => (params && key in params ? String(params[key]) : whole));
}

/** Set an error's `line` and `col` (1-based) from the source its `pos` points into. */
export function locate(error, source) {
  let line = 1;
  let start = 0;
  const stop = Math.min(error.pos, source.length);
  for (let i = 0; i < stop; i++) {
    if (source.charCodeAt(i) === 10) {
      line++;
      start = i + 1;
    }
  }
  error.line = line;
  error.col = error.pos - start + 1;
  return error;
}

/**
 * The candidate closest to `name` when it is at most 2 edits away (a transposition counts as one edit), else
 * null. A short name only gets a suggestion at most half its length away, so `foo` is not "corrected" to `low`
 * nor `x` to `tr`; a difference in case alone always counts as close. Ties go to the earlier candidate.
 * @param {string} name
 * @param {Iterable<string>} candidates
 */
export function suggest(name, candidates) {
  let best = null;
  let bestDistance = 3;
  const lower = name.toLowerCase();
  for (const c of candidates) {
    if (c === name) continue;
    const d = c.toLowerCase() === lower ? 0.5 : distance(name, c, bestDistance);
    if (d < bestDistance && d <= name.length / 2) {
      best = c;
      bestDistance = d;
    }
  }
  return best;
}

/** Optimal string alignment distance, giving up (returning `limit`) once it cannot come in under `limit`. */
function distance(a, b, limit) {
  if (Math.abs(a.length - b.length) >= limit) return limit;
  const m = a.length;
  const n = b.length;
  let prev2 = new Array(n + 1).fill(0);
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let cur = new Array(n + 1).fill(0);
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    let rowMin = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let d = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, prev2[j - 2] + 1);
      cur[j] = d;
      if (d < rowMin) rowMin = d;
    }
    if (rowMin >= limit) return limit;
    [prev2, prev, cur] = [prev, cur, prev2];
  }
  return Math.min(prev[n], limit);
}
