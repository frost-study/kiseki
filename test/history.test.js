import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BarData } from '../src/core/BarData.js';
import { DemoFeed } from '../src/data/feed.js';

const rows = (d) => Array.from({ length: d.length }, (_, i) => [d.time[i], d.open[i], d.high[i], d.low[i], d.close[i], d.volume[i]]);

function bars(from, to) {
  const d = new BarData(4);
  for (let i = from; i < to; i++) d.push(i * 60_000, i, i + 2, i - 1, i + 1, 10 + i);
  return d;
}

test('BarData.prepend: older bars go in front, indices move up, and the min / max index follows', () => {
  const d = bars(100, 140);
  assert.deepEqual(d.range(0, 39), { min: 99, max: 141 });
  const added = d.prepend(bars(0, 100));
  assert.equal(added, 100);
  assert.equal(d.length, 140);
  assert.deepEqual(rows(d), rows(bars(0, 140)));
  assert.deepEqual(d.range(0, 139), { min: -1, max: 141 });
  assert.deepEqual(d.range(0, 9), { min: -1, max: 11 });
  assert.equal(d.lowerBound(50 * 60_000), 50);
  // only the first `count` bars of what is given
  const e = bars(10, 20);
  assert.equal(e.prepend(bars(0, 30), 10), 10);
  assert.deepEqual(rows(e), rows(bars(0, 20)));
  assert.equal(e.prepend(new BarData()), 0);
  // appending still works afterwards
  e.push(20 * 60_000, 20, 22, 19, 21, 30);
  assert.deepEqual(rows(e), rows(bars(0, 21)));
});

test('BarData.prepend: ticks share one price column on both sides', () => {
  const tick = (list) => {
    const d = BarData.ticks(2);
    for (const [t, p] of list) d.push(t, p, p, p, p, 1);
    return d;
  };
  const d = tick([[30, 3], [40, 4]]);
  d.prepend(tick([[10, 1], [20, 2]]));
  assert.deepEqual(Array.from(d.close.subarray(0, 4)), [1, 2, 3, 4]);
  assert.equal(d.open, d.close);
  assert.deepEqual(d.range(0, 3), { min: 1, max: 4 });
});

test('demo feed in pages: the latest page first, older pages on request, together the whole history', async () => {
  const whole = await new DemoFeed({ ticks: 5000, fineDays: 2 }).history('FABLE', '1D');
  const feed = new DemoFeed({ ticks: 5000, fineDays: 2, page: 100 });
  const data = await feed.history('FABLE', '1D');
  assert.equal(data.length, 100);
  let asked = 0;
  for (;;) {
    const older = await feed.older('FABLE', '1D', data.time[0], 250);
    asked++;
    assert.ok(older.length <= 250);
    if (!data.prepend(older)) break;
  }
  assert.ok(asked > 2);
  assert.equal(data.length, whole.length);
  assert.deepEqual(Array.from(data.time.subarray(0, data.length)), Array.from(whole.time.subarray(0, whole.length)));
  assert.deepEqual(Array.from(data.close.subarray(0, data.length - 1)), Array.from(whole.close.subarray(0, whole.length - 1)));
  // a feed that is not paged has nothing older
  assert.equal((await new DemoFeed({ ticks: 5000, fineDays: 2 }).older('FABLE', '1D', whole.time[0], 10)).length, 0);
});
