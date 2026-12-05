import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BarData } from '../src/core/BarData.js';
import { indicators } from '../src/core/Registry.js';
import { Indicator } from '../src/indicators/Indicator.js';
import { alignCloses, rebase } from '../src/indicators/compare.js';

const HOUR = 3_600_000;

function series(times, closeOf) {
  const d = new BarData();
  for (const t of times) d.push(t * HOUR, closeOf(t), closeOf(t) + 1, closeOf(t) - 1, closeOf(t), 1);
  return d;
}

test('alignCloses: the other close at or before each bar, carried over its closed hours, NaN before it begins', () => {
  const main = series([0, 1, 2, 3, 4, 5, 6, 7], (t) => 100 + t);
  const other = series([2, 3, 6], (t) => 10 * t); // begins later, closed at 4 and 5, ends early
  const out = new Float64Array(8);
  alignCloses(main, other, out);
  assert.deepEqual(Array.from(out), [NaN, NaN, 20, 30, 30, 30, 60, 60]);
  // from the middle gives the same values (what a live update recalculates)
  for (let from = 0; from <= 8; from++) {
    const part = Float64Array.from(out);
    part.fill(-1, from);
    alignCloses(main, other, part, from);
    assert.deepEqual(Array.from(part), Array.from(out), `from ${from}`);
  }
  // a finer series: the last close inside each bar's start
  const fine = series([0, 0.5, 1, 1.5, 2.5], (t) => t);
  alignCloses(main, fine, out);
  assert.deepEqual(Array.from(out.subarray(0, 4)), [0, 1, 1.5, 2.5]);
  assert.ok(Array.from(alignCloses(main, null, out)).every(Number.isNaN));
});

test('rebase: the comparison meets the main series at the first visible bar where both have a value', () => {
  const close = Float64Array.from([100, 110, 120, 130]);
  const values = Float64Array.from([NaN, NaN, 30, 33]);
  assert.deepEqual(rebase(close, values, 0, 3), { k: 2, f: 4 });
  assert.deepEqual(rebase(close, values, 3, 3), { k: 3, f: 130 / 33 });
  assert.equal(rebase(close, values, 0, 1).k, -1);
});

test('compare indicator: follows the bars, takes part in the range rebased, and keeps its data out of the saved layout', () => {
  const main = series([0, 1, 2, 3, 4, 5], (t) => 100 + 10 * t);
  const other = series([0, 1, 2, 3, 4, 5], (t) => 5 * (1 + t));
  const def = indicators.get('compare');
  const ind = new Indicator(def, { source: other, label: 'NOVA', precision: 1 }, { value: { color: '#336699' } });
  ind.setData(main);
  assert.equal(ind.title, 'NOVA');
  assert.deepEqual(Array.from(ind.out.value.subarray(0, 6)), [5, 10, 15, 20, 25, 30]);
  // visible bars 2..5: rebased at bar 2 (120 / 15 = 8), so 15..30 reads as 120..240
  assert.deepEqual(ind.range(2, 5, 2, 5), { min: 120, max: 240 });
  assert.deepEqual(ind.lastValues({ palette: [] }).map((l) => l.value), [240]);
  const legend = ind.legend(5, { palette: [] });
  assert.deepEqual(legend.map((l) => l.v), ['30.0', '+100.00%']);
  // a new bar of the main series picks up the other's latest close
  other.push(6 * HOUR, 70, 71, 69, 70, 1);
  main.push(6 * HOUR, 160, 161, 159, 160, 1);
  ind.update(6);
  assert.equal(ind.out.value[6], 70);
  assert.deepEqual(ind.serialize().inputs, {});
  assert.equal(def.hidden && def.transient, true);
});
