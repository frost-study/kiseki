// Single-file builds (no dependencies): every module an entry point reaches, in one ES module.
//
//   node tools/bundle.mjs [outDir]     writes dist/kiseki-chart.js (the engine, from src/index.js)
//                                      and    dist/kiseki-embed.js (the widgets, from embed.js)
//
// The source needs no build: it runs as it is. A single file is for hosts that want one request instead of
// one per module, or that copy the library into their own project. Nothing is minified or rewritten, so the
// output reads like the source and a stack trace points at recognisable code; compress it in transit.
//
// How it works: each module becomes a function scope that returns its exports, and the scopes are written in
// the order the modules would be evaluated. That is only right for a graph without cycles whose exported
// bindings are never reassigned, so both are checked, and so is every import / export statement: one this
// tool does not understand is an error, never a guess.
//
// What it understands (the forms the source uses; each statement on one line, starting in column 0):
//   import './x.js';   import { a, b as c } from './x.js';   import * as ns from './x.js';
//   export function / async function / class / const …
//   export { a, b as c };   export { a, b as c } from './x.js';   export * from './x.js';   export * as ns from './x.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const NAME = '[A-Za-z_$][\\w$]*';
const FROM = "\\s+from\\s+'([^']+)';?\\s*$";

const PATTERNS = [
  ['side', new RegExp(`^import\\s+'([^']+)';?\\s*$`)],
  ['named', new RegExp(`^import\\s+\\{([^}]*)\\}${FROM}`)],
  ['namespace', new RegExp(`^import\\s+\\*\\s+as\\s+(${NAME})${FROM}`)],
  ['reexport', new RegExp(`^export\\s+\\{([^}]*)\\}${FROM}`)],
  ['star-as', new RegExp(`^export\\s+\\*\\s+as\\s+(${NAME})${FROM}`)],
  ['star', new RegExp(`^export\\s+\\*${FROM}`)],
  ['list', /^export\s+\{([^}]*)\};?\s*$/],
  ['declaration', new RegExp(`^export\\s+((?:async\\s+)?function\\*?|class|const)\\s+(${NAME})\\b`)],
];

/** `a, b as c` → [['a', 'a'], ['b', 'c']] */
function pairs(text, file) {
  const out = [];
  for (const part of text.split(',')) {
    const item = part.trim();
    if (!item) continue;
    const m = new RegExp(`^(${NAME})(?:\\s+as\\s+(${NAME}))?$`).exec(item);
    if (!m) throw new Error(`${file}: cannot read "${item}" in an import or export list`);
    out.push([m[1], m[2] ?? m[1]]);
  }
  return out;
}

/** Read one module: its lines with the module syntax taken out, what it imports and what it exports. */
function parse(source, file) {
  const lines = source.split('\n');
  const deps = []; // specifiers, in the order they are first mentioned (the order of evaluation)
  const dep = (spec) => {
    if (!spec.startsWith('.')) throw new Error(`${file}: only relative imports can be bundled, not '${spec}'`);
    if (!deps.includes(spec)) deps.push(spec);
    return spec;
  };
  const exports = []; // { name, local } | { name, from, imported } | { name, namespace: from }
  const stars = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/^(import|export)\b/.test(line)) continue;
    let kind = null;
    let m = null;
    for (const [k, re] of PATTERNS) {
      m = re.exec(line);
      if (m) {
        kind = k;
        break;
      }
    }
    if (!kind) throw new Error(`${file}:${i + 1}: unsupported import or export: ${line.trim()}`);
    if (kind === 'side') {
      lines[i] = `/* ${dep(m[1])} */`;
    } else if (kind === 'named') {
      const from = dep(m[2]);
      const list = pairs(m[1], file).map(([a, b]) => (a === b ? a : `${a}: ${b}`));
      lines[i] = { from, text: (id) => `const { ${list.join(', ')} } = ${id};` };
    } else if (kind === 'namespace') {
      lines[i] = { from: dep(m[2]), text: (id) => `const ${m[1]} = ${id};` };
    } else if (kind === 'reexport') {
      const from = dep(m[2]);
      for (const [imported, name] of pairs(m[1], file)) exports.push({ name, from, imported });
      lines[i] = `/* re-exported from ${from} */`;
    } else if (kind === 'star-as') {
      exports.push({ name: m[1], namespace: dep(m[2]) });
      lines[i] = `/* ${m[1]}: ${m[2]} */`;
    } else if (kind === 'star') {
      stars.push(dep(m[1]));
      lines[i] = `/* everything from ${m[1]} */`;
    } else if (kind === 'list') {
      for (const [local, name] of pairs(m[1], file)) exports.push({ name, local });
      lines[i] = `/* exported: ${m[1].trim()} */`;
    } else {
      exports.push({ name: m[2], local: m[2] });
      lines[i] = line.replace(/^export\s+/, '');
    }
  }
  for (const e of exports) if (e.name === 'default') throw new Error(`${file}: default exports are not supported`);
  return { lines, deps, exports, stars };
}

/**
 * Bundle the module graph of `entry` (a path relative to the repository root) into one ES module.
 * @returns {Promise<{ code: string, modules: string[], exports: string[] }>}
 */
export async function bundle(entry, { root = ROOT, banner = '' } = {}) {
  const modules = new Map(); // absolute path → { file, id, parsed, deps: Map<spec, path> }
  const order = [];
  const visiting = [];

  async function visit(path) {
    if (modules.has(path)) {
      const at = visiting.indexOf(path);
      if (at >= 0) {
        const cycle = [...visiting.slice(at), path].map((p) => relative(root, p)).join(' → ');
        throw new Error(`import cycle (cannot be bundled this way): ${cycle}`);
      }
      return;
    }
    const file = relative(root, path).split('\\').join('/');
    const parsed = parse(await readFile(path, 'utf8'), file);
    const mod = { file, id: '', parsed, deps: new Map() };
    modules.set(path, mod);
    visiting.push(path);
    for (const spec of parsed.deps) {
      const target = resolve(dirname(path), spec);
      mod.deps.set(spec, target);
      await visit(target);
    }
    visiting.pop();
    mod.id = `$${order.length}`;
    order.push(mod);
  }

  const entryPath = resolve(root, entry);
  await visit(entryPath);

  const idOf = (mod, spec) => modules.get(mod.deps.get(spec)).id;
  /** Every name a module exports, `export *` included (own names win, as in the language). */
  const namesOf = (mod, seen = new Set()) => {
    if (seen.has(mod)) return [];
    seen.add(mod);
    const names = new Set(mod.parsed.exports.map((e) => e.name));
    for (const spec of mod.parsed.stars) for (const n of namesOf(modules.get(mod.deps.get(spec)), seen)) names.add(n);
    return [...names];
  };

  const out = [];
  if (banner) out.push(banner);
  out.push(
    '// Built by tools/bundle.mjs from the modules named below. Do not edit: change the source and build again.',
    'const $exports = (getters, stars = []) => {',
    '  const out = Object.create(null);',
    '  for (const from of stars) for (const key of Object.keys(from)) Object.defineProperty(out, key, { enumerable: true, get: () => from[key] });',
    '  for (const key of Object.keys(getters)) Object.defineProperty(out, key, { enumerable: true, get: getters[key] });',
    '  return Object.freeze(out);',
    '};',
    '',
  );
  for (const mod of order) {
    const { lines, exports, stars } = mod.parsed;
    const body = lines.map((l) => (typeof l === 'string' ? l : l.text(idOf(mod, l.from))));
    const getters = exports.map((e) => {
      const value = e.local ?? (e.namespace ? idOf(mod, e.namespace) : `${idOf(mod, e.from)}.${e.imported}`);
      return `${e.name}: () => ${value}`;
    });
    const starIds = stars.map((spec) => idOf(mod, spec));
    out.push(
      `// ─── ${mod.file}`,
      `const ${mod.id} = (() => {`,
      ...body,
      `return $exports({ ${getters.join(', ')} }${starIds.length ? `, [${starIds.join(', ')}]` : ''});`,
      '})();',
      '',
    );
  }
  const entryMod = modules.get(entryPath);
  const names = namesOf(entryMod).sort();
  out.push(`const { ${names.join(', ')} } = ${entryMod.id};`, `export { ${names.join(', ')} };`, '');
  const code = out.join('\n');

  // An exported binding that is assigned again would not reach its importers (they hold the first value).
  for (const mod of order) {
    for (const e of mod.parsed.exports) {
      if (!e.local) continue;
      const text = mod.parsed.lines.filter((l) => typeof l === 'string').join('\n');
      if (new RegExp(`^(?:let|var)\\s+${e.local.replace(/\$/g, '\\$')}\\b`, 'm').test(text)) {
        throw new Error(`${mod.file}: exported binding "${e.local}" is declared with let / var; export a function that returns it instead`);
      }
    }
  }
  return { code, modules: order.map((m) => m.file), exports: names };
}

export const TARGETS = [
  { entry: 'src/index.js', file: 'kiseki-chart.js', what: 'the charting engine' },
  { entry: 'embed.js', file: 'kiseki-embed.js', what: 'the embeddable widgets (loading it registers the <kiseki-…> tags)' },
];

async function main(outDir) {
  const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
  const dir = resolve(ROOT, outDir);
  await mkdir(dir, { recursive: true });
  for (const target of TARGETS) {
    const banner = `/*! Kiseki Chart ${pkg.version}: ${target.what}. ${pkg.license} License (see LICENSE). */`;
    const { code, modules } = await bundle(target.entry, { banner });
    const path = join(dir, target.file);
    await writeFile(path, code);
    // The surest check there is: the file must load, and export what its entry point exports.
    const built = await import(`${pathToFileURL(path).href}?t=${Date.now()}`);
    const source = await import(pathToFileURL(join(ROOT, target.entry)).href);
    const want = Object.keys(source).sort().join(' ');
    const got = Object.keys(built).sort().join(' ');
    if (want !== got) throw new Error(`${target.file}: exports differ from ${target.entry}`);
    console.log(`${relative(ROOT, path)}  ${(code.length / 1024).toFixed(0)} kB, ${modules.length} modules, ${Object.keys(built).length} exports`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv[2] || 'dist').catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
