import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { TARGETS, bundle } from '../tools/bundle.mjs';

// The single-file builds are made by a small tool of our own, so they are checked against the modules they
// were made from: the same names, and the same results.

async function load(code) {
  const dir = await mkdtemp(join(tmpdir(), 'kiseki-bundle-'));
  const file = join(dir, 'bundle.mjs');
  await writeFile(file, code);
  try {
    return await import(pathToFileURL(file).href);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

for (const target of TARGETS) {
  test(`bundle: ${target.file} is one module that exports what ${target.entry} exports`, async () => {
    const { code, modules, exports } = await bundle(target.entry);
    assert.ok(modules.length > 10 && modules.at(-1) === target.entry, 'the entry point comes last');
    assert.doesNotMatch(code, /^import\b/m, 'no imports are left');
    assert.equal(code.match(/^export\b/gm).length, 1, 'one export statement, at the end');
    const built = await load(code);
    const source = await import(`../${target.entry}`);
    assert.deepEqual(Object.keys(built).sort(), Object.keys(source).sort());
    assert.deepEqual(exports, Object.keys(source).sort());
  });
}

test('bundle: the built engine computes what the modules compute', async () => {
  const built = await load((await bundle('src/index.js')).code);
  const source = await import('../src/index.js');
  const run = (api) => {
    const data = new api.BarData();
    let p = 100;
    for (let i = 0; i < 5000; i++) {
      p += Math.sin(i * 0.37) + Math.cos(i * 0.011) * 0.4;
      data.push(1_764_000_000_000 + i * 60_000, p, p + 1, p - 1, p + Math.sin(i), 10 + (i % 7));
    }
    const zone = api.timeZone('America/New_York');
    const daily = api.resample([data], api.timeframeById.get('1D'), zone);
    const replay = new api.Replay({ sources: [data], timeframe: '15m' });
    replay.seekTo(3210);
    const out = new Float64Array(data.length);
    api.math.ema(data.close, 20, out, 0, data.length);
    return {
      daily: [...daily.time.subarray(0, daily.length)],
      closes: [...daily.close.subarray(0, daily.length)],
      replay: [replay.data.length, replay.time, replay.data.bar(replay.data.length - 1)],
      ema: out[data.length - 1],
      text: [api.format.formatPrice(1234.5, 1), api.format.formatDuration(7_200_000), api.t('Replay')],
      registered: [api.seriesTypes.list().length, api.indicators.list().length, api.drawingTools.list().length, api.figureTypes.list().length],
    };
  };
  assert.deepEqual(run(built), run(source));
  // The two copies are separate programs: a class of one is not a class of the other.
  assert.notEqual(built.BarData, source.BarData);
});

test('bundle: what cannot be bundled faithfully is refused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kiseki-bundle-src-'));
  const write = (name, text) => writeFile(join(dir, name), text);
  try {
    await write('a.js', "import { b } from './b.js';\nexport const a = () => b;\n");
    await write('b.js', "import { a } from './a.js';\nexport const b = () => a;\n");
    await assert.rejects(bundle('a.js', { root: dir }), /import cycle.*a\.js → b\.js → a\.js/);

    await write('c.js', "import x from './d.js';\nexport const c = x;\n");
    await assert.rejects(bundle('c.js', { root: dir }), /c\.js:1: unsupported import or export/);

    await write('e.js', "import { readFile } from 'node:fs';\nexport const e = readFile;\n");
    await assert.rejects(bundle('e.js', { root: dir }), /only relative imports/);

    await write('f.js', 'let count = 0;\nexport { count };\n');
    await assert.rejects(bundle('f.js', { root: dir }), /declared with let/);

    // The forms it does understand, together.
    await write('g.js', 'export const one = 1;\nexport function two() {\n  return 2;\n}\n');
    await write('h.js', "import * as g from './g.js';\nimport { one as uno } from './g.js';\nexport * from './g.js';\nexport * as all from './g.js';\nexport { two as deux } from './g.js';\nconst three = uno + g.two();\nexport { three, three as trois };\n");
    const built = await load((await bundle('h.js', { root: dir })).code);
    assert.deepEqual(Object.keys(built).sort(), ['all', 'deux', 'one', 'three', 'trois', 'two']);
    assert.deepEqual([built.one, built.two(), built.deux(), built.three, built.trois, built.all.one], [1, 2, 2, 3, 3, 1]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
