import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BarData } from '../src/core/BarData.js';
import { dateParts, formatDateTime } from '../src/core/format.js';
import { markWeight } from '../src/core/TimeMarks.js';
import { TimeZone, offsetAt, resolveZone, startOfDay, timeZone, wallToUtc } from '../src/core/timezone.js';
import { bucketStart, nextBucket, resample, timeframeById } from '../src/data/timeframes.js';
import { timeTicks } from '../src/figures/scales.js';
import { Replay } from '../src/replay/Replay.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NY = timeZone('America/New_York');
const iso = (t) => new Date(t).toISOString();

test('timeZone: the offset follows summer time, to the second of the change', () => {
  assert.equal(offsetAt(NY, Date.UTC(2026, 0, 15)), -5 * HOUR);
  assert.equal(offsetAt(NY, Date.UTC(2026, 6, 15)), -4 * HOUR);
  // 2026-03-08 02:00 EST → 03:00 EDT, and 2026-11-01 02:00 EDT → 01:00 EST
  assert.equal(offsetAt(NY, Date.UTC(2026, 2, 8, 6, 59, 59)), -5 * HOUR);
  assert.equal(offsetAt(NY, Date.UTC(2026, 2, 8, 7)), -4 * HOUR);
  assert.equal(offsetAt(NY, Date.UTC(2026, 10, 1, 5, 59, 59)), -4 * HOUR);
  assert.equal(offsetAt(NY, Date.UTC(2026, 10, 1, 6)), -5 * HOUR);
  assert.equal(offsetAt(timeZone('Asia/Tokyo'), Date.UTC(2026, 6, 1)), 9 * HOUR);
  assert.equal(offsetAt(timeZone('Asia/Kolkata'), 0), 5.5 * HOUR);
  assert.equal(offsetAt(timeZone('UTC'), 1e12), 0);
  // a plain number is a fixed offset; nothing is UTC
  assert.equal(offsetAt(9 * HOUR, 123), 9 * HOUR);
  assert.equal(offsetAt(null, 123), 0);
  assert.equal(timeZone('America/New_York'), NY, 'one object per name');
  assert.throws(() => new TimeZone('Mars/Olympus'), RangeError);
});

test('resolveZone: numbers, names and zones are taken as they are; anything else is the device zone', () => {
  assert.equal(resolveZone(-3 * HOUR), -3 * HOUR);
  assert.equal(resolveZone(0), 0);
  assert.equal(resolveZone('America/New_York'), NY);
  assert.equal(resolveZone(NY), NY);
  for (const odd of [undefined, null, '', 'Mars/Olympus', NaN]) {
    const z = resolveZone(odd);
    assert.ok(typeof z === 'number' || typeof z.offsetAt === 'function');
  }
});

test('wallToUtc and startOfDay: midnight is found on the days the clock changes', () => {
  assert.equal(iso(wallToUtc(NY, Date.UTC(2026, 2, 8))), '2026-03-08T05:00:00.000Z');
  assert.equal(iso(wallToUtc(NY, Date.UTC(2026, 2, 9))), '2026-03-09T04:00:00.000Z');
  assert.equal(iso(wallToUtc(NY, Date.UTC(2026, 10, 1, 1, 30))), '2026-11-01T05:30:00.000Z', 'a time shown twice: the first');
  assert.equal(wallToUtc(9 * HOUR, Date.UTC(2026, 0, 1)), Date.UTC(2025, 11, 31, 15));
  // every instant of the 23-hour day and of the 25-hour day belongs to that day
  for (const [y, m, d, hours] of [[2026, 2, 8, 23], [2026, 10, 1, 25], [2026, 5, 10, 24]]) {
    const start = wallToUtc(NY, Date.UTC(y, m, d));
    for (let h = 0; h < hours; h++) assert.equal(startOfDay(NY, start + h * HOUR + 59 * 60_000), start, `${m + 1}/${d} hour ${h}`);
    assert.equal(startOfDay(NY, start + hours * HOUR), start + hours * HOUR);
  }
});

test('bucketStart: days, weeks and months follow the zone; a bucket start is its own bucket, and buckets follow one another', () => {
  const day = timeframeById.get('1D');
  const week = timeframeById.get('1W');
  const month = timeframeById.get('1M');
  assert.equal(iso(bucketStart(Date.UTC(2026, 2, 8, 20), day, NY)), '2026-03-08T05:00:00.000Z');
  assert.equal(iso(bucketStart(Date.UTC(2026, 2, 9, 3), day, NY)), '2026-03-08T05:00:00.000Z', '23:00 the same local day');
  assert.equal(iso(bucketStart(Date.UTC(2026, 2, 12), week, NY)), '2026-03-09T04:00:00.000Z', 'Monday, in summer time');
  assert.equal(iso(bucketStart(Date.UTC(2026, 2, 20), month, NY)), '2026-03-01T05:00:00.000Z', 'the 1st, still in winter time');
  for (const tf of [day, week, month]) {
    let start = bucketStart(Date.UTC(2025, 9, 15, 12), tf, NY);
    for (let k = 0; k < 40; k++) {
      assert.equal(bucketStart(start, tf, NY), start);
      const next = nextBucket(start, tf, NY);
      assert.ok(next > start);
      assert.equal(bucketStart(next - 1, tf, NY), start, `${tf.id}: the instant before the next bucket is still in this one`);
      assert.equal(bucketStart(next, tf, NY), next);
      start = next;
    }
  }
  // a fixed offset gives what it always gave
  assert.equal(bucketStart(Date.UTC(2026, 0, 5, 20), day, 9 * HOUR), Date.UTC(2026, 0, 5, 15));
  assert.equal(nextBucket(Date.UTC(2026, 0, 5, 15), day, 9 * HOUR), Date.UTC(2026, 0, 6, 15));
  assert.equal(bucketStart(Date.UTC(2026, 0, 5, 20, 17), timeframeById.get('15m'), NY), Date.UTC(2026, 0, 5, 20, 15));
});

test('daily bars from hourly ones: one bar per local day across both clock changes, whichever way they are built', () => {
  const hourly = new BarData();
  for (let t = Date.UTC(2026, 2, 5); t < Date.UTC(2026, 2, 12); t += HOUR) hourly.push(t, 1, 2, 0, 1, 1);
  for (let t = Date.UTC(2026, 9, 29); t < Date.UTC(2026, 10, 4); t += HOUR) hourly.push(t, 1, 2, 0, 1, 1);
  const daily = resample([hourly], timeframeById.get('1D'), NY);
  const hours = Array.from({ length: daily.length }, (_, i) => daily.volume[i]);
  assert.ok(hours.includes(23) && hours.includes(25), `a 23-hour and a 25-hour day: ${hours}`);
  for (let i = 0; i < daily.length; i++) {
    const p = dateParts(daily.time[i], NY);
    assert.deepEqual([p.h, p.mi], [0, 0], `bar ${i} starts at local midnight`);
  }
  const replay = new Replay({ sources: [hourly], timeframe: '1D', utcOffset: NY });
  for (let p = 0; p <= hourly.length; p += 7) {
    replay.seekTo(p);
    const part = resample([hourly.slice(0, p)], timeframeById.get('1D'), NY);
    assert.deepEqual(Array.from(replay.data.time.subarray(0, replay.data.length)), Array.from(part.time.subarray(0, part.length)));
    assert.deepEqual(Array.from(replay.data.volume.subarray(0, replay.data.length)), Array.from(part.volume.subarray(0, part.length)));
  }
  replay.seekTo(30);
  replay.stepBar();
  replay.stepBar();
  assert.equal(replay.data.volume[replay.data.length - 1], hours[replay.data.length - 1], 'a bar step ends on the local day');
});

test('formatting and axis marks read the wall clock of the zone', () => {
  const t = Date.UTC(2026, 6, 4, 13, 30); // 09:30 in New York (summer)
  assert.deepEqual([dateParts(t, NY).h, dateParts(t, NY).mi], [9, 30]);
  assert.match(formatDateTime(t, NY, 60_000), /09:30/);
  assert.match(formatDateTime(Date.UTC(2026, 0, 5, 14, 30), NY, 60_000), /09:30/);
  // local midnight is a day boundary; UTC midnight is just an hour mark
  assert.equal(markWeight(Date.UTC(2026, 6, 4, 4), Date.UTC(2026, 6, 4, 3), NY), 50);
  assert.ok(markWeight(Date.UTC(2026, 6, 4, 0), Date.UTC(2026, 6, 3, 23), NY) < 50);
  // calendar ticks of a figure fall on local midnights
  const ticks = timeTicks(Date.UTC(2026, 1, 20), Date.UTC(2026, 2, 25), 6, NY);
  for (const tick of ticks) assert.deepEqual([dateParts(tick, NY).h, dateParts(tick, NY).mi], [0, 0], iso(tick));
  const months = timeTicks(Date.UTC(2026, 0, 10), Date.UTC(2026, 11, 20), 12, NY);
  for (const tick of months) assert.deepEqual([dateParts(tick, NY).d, dateParts(tick, NY).h], [1, 0], iso(tick));
});
