import assert from 'node:assert/strict';
import { test } from 'node:test';
import '../src/drawings/tools.js';
import { DrawingManager } from '../src/drawings/DrawingManager.js';

function manager() {
  const events = [];
  const chart = { emit: (type) => events.push(type), invalidate() {} };
  return { d: new DrawingManager(chart), events };
}

const line = (t, p) => ({ tool: 'hline', points: [{ t, p }], color: null });
const prices = (d) => d.items.map((it) => it.points[0].p);

test('drawings: every change is one step of undo, and what was undone can be redone', () => {
  const { d, events } = manager();
  d.restore([line(1, 10), line(2, 20), line(3, 30)]);
  assert.equal(d.canUndo, false, 'a loaded set of drawings is where the history starts');

  d.remove(d.items[1]);
  d.setColor(d.items[0], '#c00');
  d.clear();
  assert.deepEqual(prices(d), []);
  assert.ok(d.canUndo && !d.canRedo);

  assert.equal(d.undo(), true);
  assert.deepEqual(prices(d), [10, 30], 'the "remove all" came back as one step');
  assert.equal(d.items[0].color, '#c00');
  d.undo();
  assert.equal(d.items[0].color, null);
  d.undo();
  assert.deepEqual(prices(d), [10, 20, 30]);
  assert.equal(d.undo(), false, 'nothing before the loaded state');

  d.redo();
  assert.deepEqual(prices(d), [10, 30]);
  d.redo();
  d.redo();
  assert.deepEqual(prices(d), []);
  assert.equal(d.redo(), false);

  // a new change after an undo drops what could have been redone
  d.undo();
  d.remove(d.items[0]);
  assert.equal(d.canRedo, false);
  assert.deepEqual(prices(d), [30]);
  d.undo();
  assert.deepEqual(prices(d), [10, 30]);
  assert.ok(events.filter((e) => e === 'drawings').length >= 10, 'hosts hear of every state, undone ones included');

  // loading another set starts over
  d.restore([line(9, 90)]);
  assert.ok(!d.canUndo && !d.canRedo);
});

test('drawings: undo does not share points with the live drawings', () => {
  const { d } = manager();
  d.restore([line(1, 10)]);
  d.setColor(d.items[0], '#00c');
  d.items[0].points[0].p = 555; // as a drag does, in place
  d.undo();
  assert.deepEqual(prices(d), [10]);
  d.redo();
  assert.deepEqual(prices(d), [10], 'the redone state is the one that was recorded, not the mutated object');
});

test('drawings: update moves and recolors a drawing from code, as one step of undo', () => {
  const { d } = manager();
  d.restore([line(1, 10), { tool: 'trend', points: [{ t: 1, p: 10 }, { t: 2, p: 20 }], color: null }]);
  const trend = d.items[1];
  assert.equal(d.update(trend, { points: [{ t: 3, p: 30 }, { t: 4, p: 40 }], color: '#0a0' }), true);
  assert.deepEqual(trend.points, [{ t: 3, p: 30 }, { t: 4, p: 40 }]);
  assert.equal(trend.color, '#0a0');
  assert.equal(d.update(trend, { points: [{ t: 5, p: 50 }] }), false, 'a trend line has two points');
  assert.equal(d.update(trend, { points: [{ t: 5, p: NaN }, { t: 6, p: 60 }] }), false);
  assert.equal(d.update({ tool: 'hline', points: [] }, { color: '#000' }), false, 'not one of its drawings');
  assert.deepEqual(trend.points, [{ t: 3, p: 30 }, { t: 4, p: 40 }], 'a refused update changes nothing');
  d.undo();
  assert.deepEqual(d.items[1].points, [{ t: 1, p: 10 }, { t: 2, p: 20 }], 'points and color came back in one step');
  assert.equal(d.items[1].color, null);
  assert.equal(d.canUndo, false);
});
