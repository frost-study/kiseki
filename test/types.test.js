import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// The type definitions are written by hand, so they are checked against what the modules really export:
// a name added to the API without a declaration (or a declaration left behind) fails here.

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

/** Names declared at the top level of a .d.ts (`export class X`, `export function x`, `export const x`, `export namespace x`). */
function declared(source) {
  const values = new Set();
  for (const m of source.matchAll(/^export (?:declare )?(?:abstract )?(class|function|const|namespace) ([A-Za-z_$][\w$]*)/gm)) values.add(m[2]);
  return values;
}

/** Names declared inside `export namespace <name> { … }`. */
function namespaceMembers(source, name) {
  const start = source.indexOf(`export namespace ${name} {`);
  assert.ok(start >= 0, `namespace ${name} is declared`);
  const body = source.slice(start, source.indexOf('\n}', start));
  return new Set([...body.matchAll(/^\s+function ([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]));
}

const sameNames = (actual, expected, what) => {
  const missing = [...expected].filter((n) => !actual.has(n)).sort();
  const extra = [...actual].filter((n) => !expected.has(n)).sort();
  assert.deepEqual({ missing, extra }, { missing: [], extra: [] }, `${what}: declarations and exports differ`);
};

test('types: src/index.d.ts declares exactly what src/index.js exports', async () => {
  const api = await import('../src/index.js');
  const dts = read('../src/index.d.ts');
  const names = declared(dts);
  sameNames(names, new Set(Object.keys(api)), 'src/index');
  for (const ns of ['format', 'plots', 'math']) {
    sameNames(namespaceMembers(dts, ns), new Set(Object.keys(api[ns])), `namespace ${ns}`);
  }
});

test('types: src/widgets/index.d.ts declares exactly what the widgets export', async () => {
  const api = await import('../src/widgets/index.js');
  const dts = read('../src/widgets/index.d.ts');
  sameNames(declared(dts), new Set(Object.keys(api)), 'src/widgets/index');
  // Every custom element has an entry in HTMLElementTagNameMap, and every attribute is a documented option.
  for (const w of api.WIDGETS) assert.ok(dts.includes(`'${w.tag}': HTMLElement`), `${w.tag} is in HTMLElementTagNameMap`);
  const camel = (s) => s.replace(/-(\w)/g, (_, c) => c.toUpperCase());
  for (const w of api.WIDGETS) {
    for (const attr of w.attributes) assert.match(dts, new RegExp(`\\b${camel(attr)}\\??:`), `${w.tag}: option ${camel(attr)} is declared`);
  }
});

test('types: embed.d.ts re-exports the widgets, as embed.js does', () => {
  assert.match(read('../embed.js'), /export \* from '\.\/src\/widgets\/index\.js'/);
  assert.match(read('../embed.d.ts'), /export \* from '\.\/src\/widgets\/index\.js'/);
});
