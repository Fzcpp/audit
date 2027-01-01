import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import {
  MODULE_ERROR_CODES,
  MODULE_RUNTIME_KEY,
  resolveModuleSpecifier,
  transformModuleSource,
} from '../../src/air-webhost/modules.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const BASE = 'https://example.com/app/index.html';

function setupHost(html, options = {}) {
  const doc = buildDocumentFromHtml(html);
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    baseUrl: Object.prototype.hasOwnProperty.call(options, 'baseUrl') ? options.baseUrl : BASE,
  });
  const context = vm.createContext(host.window);
  const calls = [];
  const evaluator = function evaluate(code, contextArg, meta) {
    calls.push({ code, meta: meta ? { ...meta } : null, thisIsWindow: this === host.window, context: contextArg });
    return vm.runInContext(code, context, { filename: meta && meta.moduleUrl ? meta.moduleUrl : undefined });
  };
  const loaded = [];
  const files = options.files || {};
  const syncLoader = options.syncLoader === true;
  function resolvePayload(url, meta) {
    if (Object.prototype.hasOwnProperty.call(files, url)) {
      const value = files[url];
      return typeof value === 'function' ? value(url, meta) : value;
    }
    if (typeof options.loadBytes === 'function') return options.loadBytes(url, meta);
    if (options.noLoader === true) return undefined;
    const err = new Error(`404 not found: ${url}`);
    err.status = 404;
    throw err;
  }
  function loadBytes(url, meta) {
    if (options.noLoader === true) {
      return Promise.reject(new Error('no loader configured'));
    }
    loaded.push({ url, meta: meta ? { ...meta } : null });
    if (syncLoader) return resolvePayload(url, meta);
    return Promise.resolve().then(() => resolvePayload(url, meta));
  }
  return { doc, host, win: host.window, calls, evaluator, loaded, files, loadBytes };
}

async function runHtml(html, options = {}) {
  const env = setupHost(html, options);
  const runOptions = {
    evaluator: env.evaluator,
    loadBytes: env.loadBytes,
  };
  if (options.stopOnError === true) runOptions.stopOnError = true;
  if (Object.prototype.hasOwnProperty.call(options, 'allowDynamicImport')) {
    runOptions.allowDynamicImport = options.allowDynamicImport;
  }
  const summary = await env.host.runScripts(runOptions);
  return { ...env, summary };
}

function scriptForModule(source) {
  return `<script type="module">${source}</script>`;
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function captureError(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error('expected function to throw');
}

function moduleError(fn, code, pattern) {
  const err = captureError(fn);
  assert.equal(err.code, code);
  if (pattern) assert.match(err.message, pattern);
  return err;
}

test('transformModuleSource passes through code with no module syntax unchanged', () => {
  const src = [
    "const text = \"import x from 'm'; export default 1;\";",
    '// import real from "./real.js";',
    '/* export const hidden = 1; */',
    'const tpl = `import.meta.url ${1 + 2}`;',
    'const re = /import\\s*\\(/;',
    'const obj = { import: 1, export: 2 };',
    'obj.import = obj.export;',
    'const dynamicWord = "import(\\"./x.js\\")";',
  ].join('\n');
  const out = transformModuleSource(src, { url: BASE });
  assert.equal(out.passthrough, true);
  assert.equal(out.code, src);
  assert.equal(out.url, BASE);
  assert.equal(out.usesImportMeta, false);
  assert.deepEqual(out.imports, []);
  assert.deepEqual(out.dependencies, []);
  assert.deepEqual(out.localExports, []);
  assert.deepEqual(out.namedReexports, []);
  assert.deepEqual(out.namespaceReexports, []);
  assert.deepEqual(out.starReexports, []);
  assert.deepEqual(out.exportSpecs, []);
  assert.deepEqual(out.exportNames, []);
  assert.deepEqual(out.staticExportNames, []);
});

test('transformModuleSource rewrites static import/export forms and reports metadata', () => {
  const url = 'https://example.com/app/mod.js';
  const src = [
    "import def, { a, b as c } from './dep.js';",
    "import * as ns from '../lib/ns.js';",
    "import './side.js';",
    'export const x = c + 1, y = 2;',
    'let counter = 0;',
    'export { counter as count };',
    'export default function f() { return x + def + ns.v; }',
    "export { a as renamed } from './dep.js';",
    "export * from './star.js';",
    "export * as bundle from './bundle.js';",
    'export const metaUrl = `${import.meta.url}/asset`;',
  ].join('\n');
  const out = transformModuleSource(src, { url });
  assert.equal(out.passthrough, false);
  assert.equal(out.url, url);
  assert.equal(out.usesImportMeta, true);
  assert.deepEqual(out.imports, [
    {
      specifier: './dep.js',
      url: 'https://example.com/app/dep.js',
      bindings: [
        { imported: 'default', local: 'def' },
        { imported: 'a', local: 'a' },
        { imported: 'b', local: 'c' },
      ],
    },
    {
      specifier: '../lib/ns.js',
      url: 'https://example.com/lib/ns.js',
      bindings: [{ imported: '*', local: 'ns' }],
    },
    {
      specifier: './side.js',
      url: 'https://example.com/app/side.js',
      bindings: [],
    },
  ]);
  assert.deepEqual(out.dependencies, [
    { specifier: './dep.js', url: 'https://example.com/app/dep.js' },
    { specifier: '../lib/ns.js', url: 'https://example.com/lib/ns.js' },
    { specifier: './side.js', url: 'https://example.com/app/side.js' },
    { specifier: './star.js', url: 'https://example.com/app/star.js' },
    { specifier: './bundle.js', url: 'https://example.com/app/bundle.js' },
  ]);
  assert.deepEqual(out.localExports, [
    { exported: 'x', local: 'x' },
    { exported: 'y', local: 'y' },
    { exported: 'count', local: 'counter' },
    { exported: 'default', local: 'f' },
    { exported: 'metaUrl', local: 'metaUrl' },
  ]);
  assert.deepEqual(out.namedReexports, [{
    specifier: './dep.js',
    url: 'https://example.com/app/dep.js',
    imported: 'a',
    exported: 'renamed',
  }]);
  assert.deepEqual(out.namespaceReexports, [{
    specifier: './bundle.js',
    url: 'https://example.com/app/bundle.js',
    exported: 'bundle',
  }]);
  assert.deepEqual(out.starReexports, [{ specifier: './star.js', url: 'https://example.com/app/star.js' }]);
  assert.deepEqual(out.exportNames, ['x', 'y', 'count', 'default', 'renamed', 'bundle', 'metaUrl']);
  assert.equal(out.code.includes('import def'), false);
  assert.equal(out.code.includes('export const'), false);
  assert.equal(out.code.includes('export default'), false);
  assert.equal(out.code.includes('export {'), false);
  assert.equal(out.code.includes('import.meta.url'), false);
  assert.equal(out.code.includes('import * as ns'), false);
  assert.match(out.code, /let def = __airImport_\d+\["default"\];/);
  assert.match(out.code, /let c = __airImport_\d+\["b"\];/);
  assert.match(out.code, /const ns = __airImport_\d+;/);
  assert.equal(out.usesDynamicImport, false);
  assert.match(out.code, /var __airImportMeta = Object\.freeze\(\{/);
  assert.match(out.code, /url: "https:\/\/example\.com\/app\/mod\.js",/);
  assert.match(out.code, /resolve: function \(specifier\) \{/);
  assert.match(out.code, /\$\{__airImportMeta\.url\}\/asset/);
  assert.match(out.code, /get "x"\(\) \{ return x; \},/);
  assert.match(out.code, /get "default"\(\) \{ return f; \},/);
  assert.match(out.code, /__airModule\.rawExports = \{/);
  assert.match(out.code, /__airModule\.refreshImports = function \(\) \{/);
});

test('transformModuleSource uses an injected resolveSpecifier callback with the module URL', () => {
  const calls = [];
  const src = "import { a } from './one.js'; export { a as b } from 'two';";
  const out = transformModuleSource(src, {
    url: 'https://example.com/app/mod.js',
    resolveSpecifier(specifier, importerUrl) {
      calls.push([specifier, importerUrl]);
      return `https://resolved.test/${specifier.replace(/[^a-z0-9]/gi, '_')}`;
    },
  });
  assert.deepEqual(calls, [
    ['./one.js', 'https://example.com/app/mod.js'],
    ['two', 'https://example.com/app/mod.js'],
  ]);
  assert.deepEqual(out.imports.map((i) => i.url), ['https://resolved.test/__one_js']);
  assert.deepEqual(out.dependencies.map((d) => d.url), [
    'https://resolved.test/__one_js',
    'https://resolved.test/two',
  ]);
});

test('resolveModuleSpecifier resolves relative, parent, root, protocol-relative and absolute URLs', () => {
  const importer = 'https://example.com/app/sub/mod.js';
  assert.equal(resolveModuleSpecifier('./dep.js', importer), 'https://example.com/app/sub/dep.js');
  assert.equal(resolveModuleSpecifier('./deep/../dep.js', importer), 'https://example.com/app/sub/dep.js');
  assert.equal(resolveModuleSpecifier('../lib/x.js', importer), 'https://example.com/app/lib/x.js');
  assert.equal(resolveModuleSpecifier('/root.js', importer), 'https://example.com/root.js');
  assert.equal(resolveModuleSpecifier('//cdn.example.com/a.js', importer), 'https://cdn.example.com/a.js');
  assert.equal(resolveModuleSpecifier('https://other.test/x.js', importer), 'https://other.test/x.js');
});

test('resolveModuleSpecifier rejects bare, hash-prefixed and empty specifiers', () => {
  const importer = 'https://example.com/app/sub/mod.js';
  for (const spec of ['', '   ', 'lodash', 'pkg/sub', '#internal']) {
    const err = captureError(() => resolveModuleSpecifier(spec, importer));
    assert.equal(err.code, MODULE_ERROR_CODES.RESOLVE);
    assert.equal(err.specifier, spec);
    assert.equal(err.importerUrl, importer);
    assert.equal(err.moduleUrl, importer);
    assert.equal(err.__airModuleError, true);
    if (spec.trim() !== '') assert.match(err.message, /Bare module specifier/);
    else assert.match(err.message, /Empty module specifier/);
  }
});

test('transformModuleSource rejects dynamic import syntax everywhere with MODULE_DYNAMIC_IMPORT_UNSUPPORTED only when allowDynamicImport is false', () => {
  const url = 'https://example.com/app/dyn.js';
  const cases = [
    "export function load(name) { return import('./' + name + '.js'); }",
    "const p = import('./lazy.js');\nexport const ready = p;",
    "export const t = `${import('./in-template.js')}`;",
  ];
  for (const src of cases) {
    const err = moduleError(
      () => transformModuleSource(src, { url, allowDynamicImport: false }),
      MODULE_ERROR_CODES.DYNAMIC_IMPORT,
      /dynamic import\(\)/,
    );
    assert.equal(err.moduleUrl, url);
    assert.equal(typeof err.line, 'number');
  }
});

test('transformModuleSource rewrites dynamic import occurrences to the runtime helper by default', () => {
  const url = 'https://example.com/app/dyn.js';
  const cases = [
    "export function load(name) { return import('./' + name + '.js'); }",
    "const p = import('./lazy.js');\nexport const ready = p;",
    "export const t = `${import('./in-template.js')}`;",
  ];
  for (const src of cases) {
    const out = transformModuleSource(src, { url });
    assert.equal(out.passthrough, false);
    assert.equal(out.usesDynamicImport, true);
    assert.equal(out.dynamicImportCount, 1);
    assert.match(out.code, /var __airDynamicImport = function \(specifier, options\) \{/);
    assert.equal(out.code.includes('import('), false);
  }
  const multi = transformModuleSource("import('./a.js'); import('./b.js');", { url });
  assert.equal(multi.dynamicImportCount, 2);
  const none = transformModuleSource('export const z = 1;', { url });
  assert.equal(none.usesDynamicImport, false);
  assert.equal(none.dynamicImportCount, 0);
});

test('transformModuleSource ignores import/export keywords inside strings, comments, templates and regexes', () => {
  const url = 'https://example.com/app/safe.js';
  const src = [
    '// import "./commented.js";',
    '/* export default 99; */',
    "const str = \"import.meta.url export const z = 1;\";",
    'const re = /import\\s*\\(|export\\s+default/;',
    'export const value = str + String(re);',
  ].join('\n');
  const out = transformModuleSource(src, { url });
  assert.equal(out.passthrough, false);
  assert.deepEqual(out.dependencies, []);
  assert.deepEqual(out.localExports, [{ exported: 'value', local: 'value' }]);
  assert.equal(out.usesImportMeta, false);
  assert.equal(out.code.includes('/import\\s*\\(|export\\s+default/'), true);
  assert.equal(out.code.includes('const str = "import.meta.url export const z = 1;";'), true);
});

test('transformModuleSource rejects malformed import/export syntax and duplicate names with MODULE_SYNTAX_ERROR', () => {
  const url = 'https://example.com/app/bad.js';
  const cases = [
    ['import { a from "./a.js";', /expected "," between import specifiers/],
    ['import x from "./x.js" with { type: "css" };', /import attributes are not supported/],
    ['export * from "./x.js" with { type: "css" };', /import attributes are not supported/],
    ['import { a } from "./a.js"; import { b as a } from "./b.js";', /duplicate import binding "a"/],
    ['export const a = 1; export { a };', /duplicate export name "a"/],
    ['export default 1; export default 2;', /duplicate export name "default"/],
    ['export default;', /export default requires a declaration or expression/],
    ['export const { a: } = obj;', /unsupported binding pattern/],
    ['export;', /unsupported export declaration/],
    ['import * as ns from "./x.js" assert { type: "css" };', /import attributes are not supported/],
  ];
  for (const [src, pattern] of cases) {
    const err = moduleError(() => transformModuleSource(src, { url }), MODULE_ERROR_CODES.SYNTAX, pattern);
    assert.equal(err.moduleUrl, url);
    assert.equal(typeof err.line, 'number');
    assert.match(err.message, /Module syntax error/);
  }
});

test('transformModuleSource reports bare specifier failures as MODULE_IMPORT_UNRESOLVED', () => {
  const url = 'https://example.com/app/bare.js';
  const err = moduleError(() => transformModuleSource('import x from "bare-pkg"; export const y = x;', { url }), MODULE_ERROR_CODES.RESOLVE, /Bare module specifier/);
  assert.equal(err.specifier, 'bare-pkg');
  assert.equal(err.importerUrl, url);
  assert.equal(err.moduleUrl, url);
});

test('default import, named import with alias, namespace import and side-effect import evaluate with a vm evaluator', async () => {
  const env = await runHtml(scriptForModule([
    "import def, { a, b as c } from './data.js';",
    "import * as ns from './ns.js';",
    "import './side.js';",
    'window.__res = {',
    '  def, a, c,',
    '  f: ns.f(),',
    '  x: ns.x,',
    '  keys: Object.keys(ns),',
    '  tag: Object.prototype.toString.call(ns),',
    '  side: window.__side,',
    '};',
  ].join('\n')), {
    files: {
      'https://example.com/app/data.js': 'export const a = 2;\nexport const b = 3;\nexport default 10;',
      'https://example.com/app/ns.js': 'export const x = 7;\nexport function f() { return 8; }',
      'https://example.com/app/side.js': 'window.__side = (window.__side || 0) + 1; export const ignored = 1;',
    },
  });
  assert.equal(env.summary.executed, 1);
  assert.equal(env.summary.failed, 0);
  assert.deepEqual(plain(env.win.__res), {
    def: 10,
    a: 2,
    c: 3,
    f: 8,
    x: 7,
    keys: ['x', 'f'],
    tag: '[object Module]',
    side: 1,
  });
  assert.deepEqual(env.loaded.map((l) => l.url), [
    'https://example.com/app/data.js',
    'https://example.com/app/ns.js',
    'https://example.com/app/side.js',
  ]);
  assert.deepEqual(env.calls.map((c) => c.meta.moduleUrl), [
    'https://example.com/app/data.js',
    'https://example.com/app/ns.js',
    'https://example.com/app/side.js',
    'https://example.com/app/index.html',
  ]);
  const entry = env.summary.entries[0];
  assert.equal(entry.status, 'executed');
  assert.equal(entry.moduleUrl, BASE);
  assert.deepEqual(entry.exports, []);
  assert.deepEqual(entry.dependencies, [
    'https://example.com/app/data.js',
    'https://example.com/app/ns.js',
    'https://example.com/app/side.js',
  ]);
  assert.deepEqual(entry.imports, [
    {
      specifier: './data.js',
      url: 'https://example.com/app/data.js',
      bindings: [
        { imported: 'default', local: 'def' },
        { imported: 'a', local: 'a' },
        { imported: 'b', local: 'c' },
      ],
    },
    {
      specifier: './ns.js',
      url: 'https://example.com/app/ns.js',
      bindings: [{ imported: '*', local: 'ns' }],
    },
    {
      specifier: './side.js',
      url: 'https://example.com/app/side.js',
      bindings: [],
    },
  ]);
  env.host.dispose();
});

test('export default forms evaluate: named/anonymous/async function, class, named class extends and expression', async () => {
  const env = await runHtml(scriptForModule([
    "import f1 from './d1.js';",
    "import f2 from './d2.js';",
    "import C3 from './d3.js';",
    "import C4 from './d4.js';",
    "import C5 from './d5.js';",
    "import n6 from './d6.js';",
    "import * as d1ns from './d1.js';",
    'window.__defs = {',
    '  f1: f1(), f1Name: f1.name, f2Type: typeof f2, f2: awaitLess(f2),',
    '  c3: new C3().m(), c4Name: C4.name, c4: new C4().v, c5: C5.name, n6,',
    '  d1Keys: Object.keys(d1ns), d1Default: d1ns.default === f1,',
    '};',
    'function awaitLess(fn) { return fn(); }',
  ].join('\n')), {
    files: {
      'https://example.com/app/d1.js': 'export default function named() { return 1; }',
      'https://example.com/app/d2.js': 'export default async function() { return 2; }',
      'https://example.com/app/d3.js': 'export default class { m() { return 3; } }',
      'https://example.com/app/d4.js': 'export default class extends Object { constructor() { super(); this.v = 4; } }',
      'https://example.com/app/d5.js': 'export default class Named extends Object {}',
      'https://example.com/app/d6.js': 'export default 4 + 5;',
    },
  });
  assert.equal(env.summary.failed, 0);
  const res = env.win.__defs;
  assert.equal(res.f1, 1);
  assert.equal(res.f1Name, 'named');
  assert.equal(res.f2Type, 'function');
  assert.equal(typeof res.f2.then, 'function');
  assert.equal(res.c3, 3);
  assert.equal(res.c4Name, '__airDefault');
  assert.equal(await res.f2, 2);
  assert.equal(res.c4, 4);
  assert.equal(res.c5, 'Named');
  assert.equal(res.n6, 9);
  assert.deepEqual(Array.from(res.d1Keys), ['default']);
  assert.equal(res.d1Default, true);
  env.host.dispose();
});

test('export const/let/var destructuring, function, async function, generator, class and export lists evaluate', async () => {
  const env = await runHtml(scriptForModule([
    "import * as dep from './dep.js';",
    'window.__exports = {',
    '  keys: Object.keys(dep),',
    '  base: dep.base, two: dep.two, counter: dep.counter, legacy: dep.legacy,',
    '  a: dep.a, c: dep.c, rest: { ...dep.rest }, x: dep.x, y: dep.y,',
    '  sum: dep.add(2, 3), asyncType: typeof dep.asyncFn, box: new dep.Box(4).v,',
    '  gen: [...dep.gen()], alias: dep.alias,',
    '};',
  ].join('\n')), {
    files: {
      'https://example.com/app/dep.js': [
        'export const base = 1, two = 2;',
        'export let counter = 10;',
        "export var legacy = 'v';",
        'export const { a, b: c = 5, ...rest } = { a: 1, b: 2, d: 3, e: 4 };',
        'export const [x, , y = 9] = [7];',
        'export function add(p, q) { return p + q; }',
        'export async function asyncFn() { return 6; }',
        'export class Box { constructor(v) { this.v = v; } }',
        'export function* gen() { yield 1; yield 2; }',
        'let hidden = 42;',
        'export { hidden as alias };',
      ].join('\n'),
    },
  });
  assert.equal(env.summary.failed, 0);
  const res = plain(env.win.__exports);
  assert.deepEqual(res.keys, [
    'base', 'two', 'counter', 'legacy', 'a', 'c', 'rest', 'x', 'y',
    'add', 'asyncFn', 'Box', 'gen', 'alias',
  ]);
  assert.equal(res.base, 1);
  assert.equal(res.two, 2);
  assert.equal(res.counter, 10);
  assert.equal(res.legacy, 'v');
  assert.equal(res.a, 1);
  assert.equal(res.c, 2);
  assert.deepEqual(res.rest, { d: 3, e: 4 });
  assert.equal(res.x, 7);
  assert.equal(res.y, 9);
  assert.equal(res.sum, 5);
  assert.equal(res.asyncType, 'function');
  assert.equal(res.box, 4);
  assert.deepEqual(res.gen, [1, 2]);
  assert.equal(res.alias, 42);
  env.host.dispose();
});

test('named, namespace and star re-exports forward bindings and star exports exclude default', async () => {
  const env = await runHtml(scriptForModule([
    "import * as mid from './mid.js';",
    'window.__mid = {',
    '  keys: Object.keys(mid),',
    '  renamed: mid.renamed,',
    '  defaultFromA: mid.defaultFromA,',
    '  s: mid.s,',
    '  shared: mid.shared,',
    '  inner: mid.bundle.inner,',
    '  hasDefault: Object.prototype.hasOwnProperty.call(mid, "default"),',
    '};',
  ].join('\n')), {
    files: {
      'https://example.com/app/a.js': 'export const a = 1;\nexport const b = 2;\nexport default 9;',
      'https://example.com/app/star.js': 'export const s = 3;\nexport default 99;\nexport const shared = "star";',
      'https://example.com/app/bundle.js': 'export const inner = 4;',
      'https://example.com/app/mid.js': [
        "export { a as renamed, default as defaultFromA } from './a.js';",
        "export * from './star.js';",
        "export * as bundle from './bundle.js';",
        "export const shared = 'explicit';",
      ].join('\n'),
    },
  });
  assert.equal(env.summary.failed, 0);
  assert.deepEqual(plain(env.win.__mid), {
    keys: ['renamed', 'defaultFromA', 'bundle', 'shared', 's'],
    renamed: 1,
    defaultFromA: 9,
    s: 3,
    shared: 'explicit',
    inner: 4,
    hasDefault: false,
  });
  const entryDeps = env.summary.entries[0].dependencies;
  assert.deepEqual(entryDeps, [
    'https://example.com/app/a.js',
    'https://example.com/app/star.js',
    'https://example.com/app/bundle.js',
    'https://example.com/app/mid.js',
  ]);
  env.host.dispose();
});

test('dependency graph fetches depth-first in source order and evaluates dependencies before importers', async () => {
  const env = await runHtml('<html><body><script type="module" src="main.js"></script></body></html>', {
    files: {
      'https://example.com/app/main.js': "import { one } from './one.js';\nimport { two } from './two.js';\nexport const total = one + two;\nwindow.__total = total;",
      'https://example.com/app/one.js': "import { leaf } from './leaf.js';\nexport const one = leaf + 1;",
      'https://example.com/app/leaf.js': 'export const leaf = 10;',
      'https://example.com/app/two.js': 'export const two = 20;',
    },
  });
  assert.equal(env.summary.failed, 0);
  assert.equal(env.win.__total, 31);
  assert.deepEqual(env.loaded.map((l) => l.url), [
    'https://example.com/app/main.js',
    'https://example.com/app/one.js',
    'https://example.com/app/leaf.js',
    'https://example.com/app/two.js',
  ]);
  assert.equal(env.loaded[0].meta.moduleRole, 'entry');
  assert.equal(env.loaded[0].meta.kind, 'module');
  assert.equal(env.loaded[0].meta.type, 'external');
  assert.equal(env.loaded[1].meta.moduleRole, 'dependency');
  assert.equal(env.loaded[1].meta.type, 'dependency');
  assert.equal(env.loaded[1].meta.importerUrl, 'https://example.com/app/main.js');
  assert.equal(env.loaded[1].meta.specifier, './one.js');
  assert.equal(env.loaded[1].meta.index, 0);
  assert.deepEqual(env.calls.map((c) => c.meta.moduleUrl), [
    'https://example.com/app/leaf.js',
    'https://example.com/app/one.js',
    'https://example.com/app/two.js',
    'https://example.com/app/main.js',
  ]);
  assert.deepEqual(env.calls.map((c) => c.meta.moduleRole), [
    'dependency', 'dependency', 'dependency', 'entry',
  ]);
  const entry = env.summary.entries[0];
  assert.equal(entry.moduleUrl, 'https://example.com/app/main.js');
  assert.deepEqual(entry.exports, ['total']);
  assert.deepEqual(entry.dependencies, [
    'https://example.com/app/leaf.js',
    'https://example.com/app/one.js',
    'https://example.com/app/two.js',
  ]);
  env.host.dispose();
});

test('shared dependency modules are fetched and evaluated once across inline module entries', async () => {
  const env = await runHtml([
    scriptForModule("import { sharedValue } from './shared.js'; window.__a = sharedValue;"),
    scriptForModule("import { sharedValue } from './shared.js'; window.__b = sharedValue;"),
  ].join(''), {
    files: {
      'https://example.com/app/shared.js': 'window.__sharedRuns = (window.__sharedRuns || 0) + 1;\nexport const sharedValue = 42;',
    },
  });
  assert.equal(env.summary.executed, 2);
  assert.equal(env.summary.failed, 0);
  assert.equal(env.win.__a, 42);
  assert.equal(env.win.__b, 42);
  assert.equal(env.win.__sharedRuns, 1);
  assert.deepEqual(env.loaded.map((l) => l.url), ['https://example.com/app/shared.js']);
  assert.deepEqual(env.calls.map((c) => c.meta.moduleRole), ['dependency', 'entry', 'entry']);
  assert.deepEqual(env.summary.entries.map((e) => e.exports), [[], []]);
  assert.deepEqual(env.summary.entries.map((e) => e.dependencies), [
    ['https://example.com/app/shared.js'],
    ['https://example.com/app/shared.js'],
  ]);
  env.host.dispose();
});

test('external module script entries with the same URL reuse the cached module record', async () => {
  const html = '<html><body><script type="module" src="main.js"></script><script type="module" src="main.js"></script></body></html>';
  const env = await runHtml(html, {
    files: {
      'https://example.com/app/main.js': 'window.__runs = (window.__runs || 0) + 1;\nexport const x = 1;',
    },
  });
  assert.equal(env.summary.executed, 2);
  assert.equal(env.summary.failed, 0);
  assert.equal(env.win.__runs, 1);
  assert.deepEqual(env.loaded.map((l) => l.url), ['https://example.com/app/main.js']);
  assert.equal(env.calls.length, 1);
  assert.deepEqual(env.summary.entries.map((e) => e.status), ['executed', 'executed']);
  assert.deepEqual(env.summary.entries.map((e) => e.exports), [['x'], ['x']]);
  assert.deepEqual(env.summary.entries.map((e) => e.moduleUrl), [
    'https://example.com/app/main.js',
    'https://example.com/app/main.js',
  ]);
  env.host.dispose();
});

test('inline module entries sharing the document base URL stay distinct while dependencies dedup', async () => {
  const env = await runHtml([
    scriptForModule("import { d } from './dep.js'; export const v = d + 1; window.__one = v;"),
    scriptForModule("import { d } from './dep.js'; export const v = d + 2; window.__two = v;"),
  ].join(''), {
    files: {
      'https://example.com/app/dep.js': 'window.__depRuns = (window.__depRuns || 0) + 1;\nexport const d = 5;',
    },
  });
  assert.equal(env.summary.executed, 2);
  assert.equal(env.summary.failed, 0);
  assert.equal(env.win.__one, 6);
  assert.equal(env.win.__two, 7);
  assert.equal(env.win.__depRuns, 1);
  assert.deepEqual(env.loaded.map((l) => l.url), ['https://example.com/app/dep.js']);
  assert.deepEqual(env.calls.map((c) => c.meta.moduleRole), ['dependency', 'entry', 'entry']);
  assert.deepEqual(env.summary.entries.map((e) => e.moduleUrl), [BASE, BASE]);
  assert.deepEqual(env.summary.entries.map((e) => e.exports), [['v'], ['v']]);
  env.host.dispose();
});

test('cyclic module graphs evaluate each module once with shared placeholder namespaces and refreshed snapshots', async () => {
  const env = await runHtml('<html><body><script type="module" src="a.js"></script></body></html>', {
    files: {
      'https://example.com/app/a.js': [
        "import { b, getAFromB, setAFromB } from './b.js';",
        'export let a = 1;',
        'export function setA(v) { a = v; }',
        'export function snapshot() { return { a, b, fromB: getAFromB() }; }',
        'window.__api = { snapshot, setA, setFromB: setAFromB };',
      ].join('\n'),
      'https://example.com/app/b.js': [
        "import { a, setA } from './a.js';",
        'export const b = 2;',
        'export const getAFromB = () => a;',
        'export const setAFromB = (v) => { setA(v); };',
        "window.__bSawA = typeof a === 'undefined' ? 'undefined' : a;",
      ].join('\n'),
    },
  });
  assert.equal(env.summary.failed, 0);
  assert.deepEqual(env.loaded.map((l) => l.url), [
    'https://example.com/app/a.js',
    'https://example.com/app/b.js',
  ]);
  assert.deepEqual(env.calls.map((c) => c.meta.moduleUrl), [
    'https://example.com/app/b.js',
    'https://example.com/app/a.js',
  ]);
  assert.equal(env.win.__bSawA, 'undefined');
  assert.deepEqual(plain(env.win.__api.snapshot()), { a: 1, b: 2, fromB: 1 });
  assert.equal(env.win.__api.setFromB(7), undefined);
  assert.deepEqual(plain(env.win.__api.snapshot()), { a: 7, b: 2, fromB: 1 });
  const entry = env.summary.entries[0];
  assert.deepEqual(entry.exports, ['a', 'setA', 'snapshot']);
  assert.deepEqual(entry.dependencies, ['https://example.com/app/b.js']);
  env.host.dispose();
});

test('cyclic namespace imports share the placeholder namespace object and observe later bindings', async () => {
  const env = await runHtml('<html><body><script type="module" src="a.js"></script></body></html>', {
    files: {
      'https://example.com/app/a.js': [
        "import { read, keys } from './b.js';",
        'export let count = 5;',
        'export function inc() { count += 1; }',
        'window.__cycleApi = { read, inc, keys, ns: null };',
      ].join('\n'),
      'https://example.com/app/b.js': [
        "import * as nsA from './a.js';",
        'export function read() { return nsA.count; }',
        'export function keys() { return Object.keys(nsA); }',
      ].join('\n'),
    },
  });
  assert.equal(env.summary.failed, 0);
  assert.deepEqual(env.calls.map((c) => c.meta.moduleUrl), [
    'https://example.com/app/b.js',
    'https://example.com/app/a.js',
  ]);
  assert.deepEqual(Array.from(env.win.__cycleApi.keys()), ['count', 'inc']);
  assert.equal(env.win.__cycleApi.read(), 5);
  env.win.__cycleApi.inc();
  assert.equal(env.win.__cycleApi.read(), 6);
  env.host.dispose();
});

test('local exported let bindings stay live through namespace getters', async () => {
  const env = await runHtml(scriptForModule([
    "import * as dep from './dep.js';",
    "import { add } from './dep.js';",
    'window.__live = { ns: dep, add, get: () => dep.total };',
  ].join('\n')), {
    files: {
      'https://example.com/app/dep.js': 'export let total = 1;\nexport function add(n) { total += n; return total; }',
    },
  });
  assert.equal(env.summary.failed, 0);
  assert.equal(env.win.__live.get(), 1);
  assert.equal(env.win.__live.add(4), 5);
  assert.equal(env.win.__live.get(), 5);
  assert.equal(env.win.__live.ns.total, 5);
  assert.deepEqual(Object.keys(env.win.__live.ns), ['total', 'add']);
  env.host.dispose();
});

test('named imports are snapshots refreshed after the graph while namespace imports stay live', async () => {
  const env = await runHtml(scriptForModule([
    "import { value, bump } from './dep.js';",
    "import * as ns from './dep.js';",
    'window.__snap = {',
    '  readNamed: () => value,',
    '  readNs: () => ns.value,',
    '  bump,',
    '};',
  ].join('\n')), {
    files: {
      'https://example.com/app/dep.js': 'export let value = 1;\nexport function bump() { value += 1; return value; }',
    },
  });
  assert.equal(env.summary.failed, 0);
  assert.equal(env.win.__snap.readNamed(), 1);
  assert.equal(env.win.__snap.readNs(), 1);
  assert.equal(env.win.__snap.bump(), 2);
  assert.equal(env.win.__snap.readNamed(), 1);
  assert.equal(env.win.__snap.readNs(), 2);
  env.host.dispose();
});

test('import.meta.url resolves inline modules against document base (with base href) and external modules against their URL', async () => {
  const html = [
    '<html><head><base href="/assets/sub/"></head><body>',
    "<script type=\"module\">import { d } from './dep.js'; window.__inlineMeta = { url: import.meta.url, tpl: `${import.meta.url}?x`, d };</script>",
    '<script type="module" src="js/mod.js"></script>',
    '</body></html>',
  ].join('');
  const env = await runHtml(html, {
    files: {
      'https://example.com/assets/sub/dep.js': 'export const d = 3;',
      'https://example.com/assets/sub/js/mod.js': 'window.__extMeta = import.meta.url;',
    },
  });
  assert.equal(env.summary.failed, 0);
  assert.deepEqual(plain(env.win.__inlineMeta), {
    url: 'https://example.com/assets/sub/',
    tpl: 'https://example.com/assets/sub/?x',
    d: 3,
  });
  assert.equal(env.win.__extMeta, 'https://example.com/assets/sub/js/mod.js');
  assert.deepEqual(env.loaded.map((l) => l.url), [
    'https://example.com/assets/sub/dep.js',
    'https://example.com/assets/sub/js/mod.js',
  ]);
  assert.deepEqual(env.summary.entries.map((e) => e.moduleUrl), [
    'https://example.com/assets/sub/',
    'https://example.com/assets/sub/js/mod.js',
  ]);
  env.host.dispose();
});

test('relative, parent, root and protocol-relative specifiers resolve against the importing module URL', async () => {
  const env = await runHtml('<html><body><script type="module" src="/app/main.js"></script></body></html>', {
    files: {
      'https://example.com/app/main.js': [
        "import { one } from './sub/one.js';",
        "import { two } from '../two.js';",
        "import { root } from '/root.js';",
        "import { cdn } from '//cdn.example.com/three.js';",
        'window.__sum = one + two + root + cdn;',
      ].join('\n'),
      'https://example.com/app/sub/one.js': "import { leaf } from './leaf.js';\nexport const one = leaf + 1;",
      'https://example.com/app/sub/leaf.js': 'export const leaf = 1;',
      'https://example.com/two.js': 'export const two = 2;',
      'https://example.com/root.js': 'export const root = 4;',
      'https://cdn.example.com/three.js': 'export const cdn = 8;',
    },
  });
  assert.equal(env.summary.failed, 0);
  assert.equal(env.win.__sum, 16);
  assert.deepEqual(env.loaded.map((l) => l.url), [
    'https://example.com/app/main.js',
    'https://example.com/app/sub/one.js',
    'https://example.com/app/sub/leaf.js',
    'https://example.com/two.js',
    'https://example.com/root.js',
    'https://cdn.example.com/three.js',
  ]);
  assert.deepEqual(env.summary.entries[0].dependencies, [
    'https://example.com/app/sub/leaf.js',
    'https://example.com/app/sub/one.js',
    'https://example.com/two.js',
    'https://example.com/root.js',
    'https://cdn.example.com/three.js',
  ]);
  env.host.dispose();
});

test('missing imported module reports structured MODULE_LOAD_ERROR, skips the entry and continues later scripts', async () => {
  const html = [
    '<html><body>',
    '<script>window.__classicBefore = 1;</script>',
    scriptForModule("import x from './missing.js'; window.__never = x;"),
    scriptForModule('window.__laterModule = true;'),
    '<script>window.__classicAfter = 2;</script>',
    '</body></html>',
  ].join('');
  const env = await runHtml(html, { files: {} });
  assert.equal(env.summary.executed, 3);
  assert.equal(env.summary.failed, 1);
  assert.equal(env.summary.errors.length, 1);
  assert.equal(env.summary.errors[0], env.host.errors[0]);
  const rec = env.summary.errors[0];
  assert.equal(rec.phase, 'module-load');
  assert.equal(rec.code, 'MODULE_LOAD_ERROR');
  assert.equal(rec.index, 1);
  assert.equal(rec.src, null);
  assert.equal(rec.filename, 'https://example.com/app/missing.js');
  assert.equal(rec.moduleUrl, 'https://example.com/app/missing.js');
  assert.equal(rec.dependencyUrl, 'https://example.com/app/missing.js');
  assert.equal(rec.importerUrl, BASE);
  assert.equal(rec.specifier, './missing.js');
  assert.equal(rec.error.code, 'MODULE_LOAD_ERROR');
  assert.match(rec.message, /^Module import "\.\/missing\.js"/);
  assert.match(rec.message, /imported by https:\/\/example\.com\/app\/index\.html/);
  assert.match(rec.message, /failed to load/);
  assert.match(rec.message, /404 not found/);
  assert.ok(rec.error.cause instanceof Error);
  assert.equal(env.win.__never, undefined);
  assert.equal(env.win.__laterModule, true);
  assert.equal(env.win.__classicBefore, 1);
  assert.equal(env.win.__classicAfter, 2);
  assert.deepEqual(env.calls.map((c) => c.meta.kind), ['classic', 'classic', 'module']);
  const failedEntry = env.summary.entries[1];
  assert.equal(failedEntry.status, 'failed');
  assert.equal(failedEntry.error.code, 'MODULE_LOAD_ERROR');
  assert.equal(failedEntry.error.phase, 'module-load');
  assert.deepEqual(failedEntry.exports, []);
  assert.deepEqual(failedEntry.dependencies, ['https://example.com/app/missing.js']);
  assert.equal(env.summary.entries[2].status, 'executed');
  env.host.dispose();
});

test('stopOnError marks later module scripts stopped while lifecycle still fires after a module failure', async () => {
  const html = [
    '<html><body>',
    '<script>window.__c1 = 1;</script>',
    scriptForModule("import './missing.js';"),
    '<script>window.__c2 = 2;</script>',
    scriptForModule('window.__m2 = true;'),
    '</body></html>',
  ].join('');
  const env = setupHost(html, { files: {} });
  const lifecycle = [];
  env.doc.addEventListener('DOMContentLoaded', () => lifecycle.push('dcl:' + env.doc.readyState));
  env.win.addEventListener('load', () => lifecycle.push('load:' + env.doc.readyState));
  const summary = await env.host.runScripts({
    evaluator: env.evaluator,
    loadBytes: env.loadBytes,
    stopOnError: true,
  });
  assert.equal(summary.stopped, true);
  assert.equal(summary.failed, 1);
  assert.equal(summary.executed, 2, 'only the two classic scripts run');
  assert.deepEqual(summary.entries.map((e) => e.status), ['executed', 'failed', 'executed', 'stopped']);
  assert.equal(env.win.__c1, 1);
  assert.equal(env.win.__c2, 2);
  assert.equal(env.win.__m2, undefined);
  assert.deepEqual(lifecycle, ['dcl:interactive', 'load:complete']);
  env.host.dispose();
});

test('missing loader for an imported dependency reports MODULE_LOAD_ERROR while external entry keeps SCRIPT_LOADER_MISSING', async () => {
  const html = '<html><body><script type="module">import { a } from "./dep.js"; window.__a = a;</script></body></html>';
  const doc = buildDocumentFromHtml(html);
  const host = createAirWebHost({ doc, viewport: VIEWPORT, baseUrl: BASE });
  const context = vm.createContext(host.window);
  const summary = await host.runScripts({
    evaluator: (code) => vm.runInContext(code, context),
  });
  assert.equal(summary.executed, 0);
  assert.equal(summary.failed, 1);
  const rec = summary.errors[0];
  assert.equal(rec.phase, 'module-load');
  assert.equal(rec.code, 'MODULE_LOAD_ERROR');
  assert.equal(rec.error.cause.code, 'SCRIPT_LOADER_MISSING');
  assert.match(rec.message, /no loader available for module https:\/\/example\.com\/app\/dep\.js/);
  host.dispose();

  const doc2 = buildDocumentFromHtml('<html><body><script type="module" src="main.js"></script></body></html>');
  const host2 = createAirWebHost({ doc: doc2, viewport: VIEWPORT, baseUrl: BASE });
  const recorder2 = [];
  const summary2 = await host2.runScripts({ evaluator: (code) => { recorder2.push(code); } });
  assert.equal(summary2.failed, 1);
  assert.equal(summary2.errors[0].phase, 'load');
  assert.equal(summary2.errors[0].code, 'SCRIPT_LOADER_MISSING');
  assert.equal(summary2.errors[0].src, 'https://example.com/app/main.js');
  assert.deepEqual(recorder2, []);
  host2.dispose();
});

test('dependency loader supports Response-like successes/failures and reports unsupported payloads', async () => {
  const failing = await runHtml(scriptForModule("import './dep.js';"), {
    files: {
      'https://example.com/app/dep.js': () => ({ ok: false, status: 404, text: async () => '' }),
    },
  });
  assert.equal(failing.summary.failed, 1);
  assert.equal(failing.summary.errors[0].phase, 'module-load');
  assert.equal(failing.summary.errors[0].code, 'MODULE_LOAD_ERROR');
  assert.match(failing.summary.errors[0].message, /fetch failed \(404\) for https:\/\/example\.com\/app\/dep\.js/);
  assert.equal(failing.calls.length, 0);
  failing.host.dispose();

  const bytes = Uint8Array.from(Buffer.from('export const v = 5;', 'utf8'));
  const ok = await runHtml(scriptForModule("import { v } from './dep.js'; window.__v = v;"), {
    files: {
      'https://example.com/app/dep.js': () => ({ ok: true, status: 200, arrayBuffer: async () => bytes.buffer }),
    },
  });
  assert.equal(ok.summary.failed, 0);
  assert.equal(ok.win.__v, 5);
  ok.host.dispose();

  const unsupported = await runHtml(scriptForModule("import './dep.js';"), {
    files: { 'https://example.com/app/dep.js': 12345 },
  });
  assert.equal(unsupported.summary.failed, 1);
  assert.equal(unsupported.summary.errors[0].code, 'MODULE_LOAD_ERROR');
  assert.match(unsupported.summary.errors[0].message, /loader returned unsupported data/);
  unsupported.host.dispose();
});

test('dependency transform errors propagate structured code and moduleUrl to the entry plan', async () => {
  const dyn = await runHtml(scriptForModule("import './bad-dyn.js'; window.__never = true;"), {
    files: {
      'https://example.com/app/bad-dyn.js': "export function load() { return import('./lazy.js'); }",
    },
    allowDynamicImport: false,
  });
  assert.equal(dyn.summary.failed, 1);
  assert.equal(dyn.summary.executed, 0);
  const dynRec = dyn.summary.errors[0];
  assert.equal(dynRec.phase, 'module-syntax');
  assert.equal(dynRec.code, 'MODULE_DYNAMIC_IMPORT_UNSUPPORTED');
  assert.equal(dynRec.moduleUrl, 'https://example.com/app/bad-dyn.js');
  assert.match(dynRec.message, /Unsupported dynamic import\(\) in module https:\/\/example\.com\/app\/bad-dyn\.js/);
  assert.deepEqual(dyn.calls, []);
  assert.equal(dyn.win.__never, undefined);
  dyn.host.dispose();

  const dynInline = await runHtml(scriptForModule("const p = import('./lazy.js'); window.__never2 = p;"), {
    files: {},
    allowDynamicImport: false,
  });
  assert.equal(dynInline.summary.failed, 1);
  assert.equal(dynInline.summary.errors[0].code, 'MODULE_DYNAMIC_IMPORT_UNSUPPORTED');
  assert.equal(dynInline.win.__never2, undefined);
  dynInline.host.dispose();

  const syntax = await runHtml(scriptForModule("import './bad-syntax.js';"), {
    files: {
      'https://example.com/app/bad-syntax.js': 'export const = 1;',
    },
  });
  assert.equal(syntax.summary.failed, 1);
  assert.equal(syntax.summary.errors[0].phase, 'module-syntax');
  assert.equal(syntax.summary.errors[0].code, 'MODULE_SYNTAX_ERROR');
  assert.equal(syntax.summary.errors[0].moduleUrl, 'https://example.com/app/bad-syntax.js');
  assert.match(syntax.summary.errors[0].message, /Module syntax error in https:\/\/example\.com\/app\/bad-syntax\.js/);
  assert.deepEqual(syntax.calls, []);
  syntax.host.dispose();
});

test('bare specifier in a module entry fails with MODULE_IMPORT_UNRESOLVED before any fetch or evaluation', async () => {
  const env = await runHtml(scriptForModule("import x from 'lodash'; window.__x = x;"), { files: {} });
  assert.equal(env.summary.executed, 0);
  assert.equal(env.summary.failed, 1);
  const rec = env.summary.errors[0];
  assert.equal(rec.phase, 'module-resolve');
  assert.equal(rec.code, 'MODULE_IMPORT_UNRESOLVED');
  assert.equal(rec.specifier, 'lodash');
  assert.equal(rec.importerUrl, BASE);
  assert.equal(rec.moduleUrl, BASE);
  assert.match(rec.message, /Bare module specifier "lodash" imported by https:\/\/example\.com\/app\/index\.html/);
  assert.deepEqual(env.loaded, []);
  assert.deepEqual(env.calls, []);
  const entry = env.summary.entries[0];
  assert.equal(entry.status, 'failed');
  assert.equal(entry.error.code, 'MODULE_IMPORT_UNRESOLVED');
  assert.deepEqual(entry.exports, []);
  assert.deepEqual(entry.imports, []);
  assert.deepEqual(entry.dependencies, []);
  env.host.dispose();
});

test('malformed inline module syntax fails before evaluation with MODULE_SYNTAX_ERROR', async () => {
  const env = await runHtml(scriptForModule("import { a from './dep.js';"), { files: {} });
  assert.equal(env.summary.failed, 1);
  assert.equal(env.summary.executed, 0);
  const rec = env.summary.errors[0];
  assert.equal(rec.phase, 'module-syntax');
  assert.equal(rec.code, 'MODULE_SYNTAX_ERROR');
  assert.equal(rec.moduleUrl, BASE);
  assert.equal(typeof rec.line, 'number');
  assert.match(rec.message, /Module syntax error in https:\/\/example\.com\/app\/index\.html at line 1/);
  assert.deepEqual(env.calls, []);
  assert.deepEqual(env.loaded, []);
  env.host.dispose();
});

test('module entry evaluation errors keep classic evaluate phase while dependency errors use MODULE_EVALUATE_ERROR', async () => {
  const own = await runHtml([
    scriptForModule('export const x = boomEntry();'),
    scriptForModule('window.__afterFail = true;'),
  ].join(''), { files: {} });
  assert.equal(own.summary.failed, 1);
  assert.equal(own.summary.executed, 1);
  const ownRec = own.summary.errors[0];
  assert.equal(ownRec.phase, 'evaluate');
  assert.equal(ownRec.code, 'SCRIPT_EVALUATION_ERROR');
  assert.equal(ownRec.index, 0);
  assert.equal(ownRec.src, null);
  assert.equal(ownRec.filename, BASE);
  assert.match(ownRec.message, /boomEntry is not defined/);
  assert.equal(own.win.__afterFail, true);
  own.host.dispose();

  const dep = await runHtml(scriptForModule("import { y } from './bad-eval.js'; window.__y = y;"), {
    files: {
      'https://example.com/app/bad-eval.js': 'export const y = missingDepFn();',
    },
  });
  assert.equal(dep.summary.failed, 1);
  assert.equal(dep.summary.executed, 0);
  assert.equal(dep.summary.errors.length, 1);
  const rec = dep.summary.errors[0];
  assert.equal(rec.phase, 'module-evaluate');
  assert.equal(rec.code, 'MODULE_EVALUATE_ERROR');
  assert.equal(rec.moduleUrl, 'https://example.com/app/bad-eval.js');
  assert.equal(rec.importerUrl, BASE);
  assert.match(rec.message, /Module https:\/\/example\.com\/app\/bad-eval\.js imported by https:\/\/example\.com\/app\/index\.html failed to evaluate: missingDepFn is not defined/);
  assert.ok(rec.error.cause);
  assert.match(rec.error.cause.message, /missingDepFn is not defined/);
  assert.deepEqual(dep.calls.map((c) => [c.meta.moduleRole, c.meta.moduleUrl]), [
    ['dependency', 'https://example.com/app/bad-eval.js'],
  ]);
  assert.equal(dep.win.__y, undefined);
  dep.host.dispose();
});

test('mixed classic and module scripts preserve classic order, deferred module order and lifecycle', async () => {
  const html = [
    '<html><body>',
    "<script>window.__log = ['classic-a']; window.__classicValue = 40;</script>",
    '<script type="module" src="mod.js"></script>',
    "<script>window.__log.push('classic-b');</script>",
    scriptForModule("import { shared } from './shared.js'; window.__log.push('module-inline:' + shared);"),
    scriptForModule("window.__log.push('module-raw');"),
    '</body></html>',
  ].join('');
  const env = setupHost(html, {
    files: {
      'https://example.com/app/mod.js': [
        "import { add } from './math.js';",
        "import { shared } from './shared.js';",
        "window.__log.push('module-external:' + add(window.__classicValue, shared));",
        'export const result = add(1, 2);',
      ].join('\n'),
      'https://example.com/app/math.js': 'window.__mathRuns = (window.__mathRuns || 0) + 1;\nexport function add(a, b) { return a + b; }',
      'https://example.com/app/shared.js': 'window.__sharedRuns = (window.__sharedRuns || 0) + 1;\nexport const shared = 2;',
    },
  });
  const lifecycle = [];
  env.doc.addEventListener('DOMContentLoaded', () => {
    lifecycle.push('dcl:' + env.doc.readyState + ':' + env.win.__log.join(','));
  });
  env.win.addEventListener('load', () => lifecycle.push('load:' + env.doc.readyState));
  const summary = await env.host.runScripts({ evaluator: env.evaluator, loadBytes: env.loadBytes });
  assert.equal(summary.executed, 5);
  assert.equal(summary.failed, 0);
  assert.deepEqual(Array.from(env.win.__log), [
    'classic-a',
    'classic-b',
    'module-external:42',
    'module-inline:2',
    'module-raw',
  ]);
  assert.equal(env.win.__mathRuns, 1);
  assert.equal(env.win.__sharedRuns, 1);
  assert.deepEqual(lifecycle, [
    'dcl:interactive:classic-a,classic-b,module-external:42,module-inline:2,module-raw',
    'load:complete',
  ]);
  assert.equal(env.doc.readyState, 'complete');
  assert.deepEqual(summary.entries.map((e) => [e.kind, e.type, e.status]), [
    ['inline', 'classic', 'executed'],
    ['external', 'module', 'executed'],
    ['inline', 'classic', 'executed'],
    ['inline', 'module', 'executed'],
    ['inline', 'module', 'executed'],
  ]);
  assert.equal(summary.entries[1].moduleUrl, 'https://example.com/app/mod.js');
  assert.deepEqual(summary.entries[1].exports, ['result']);
  env.host.dispose();
});

test('module entries expose exports/imports/dependencies while classic entries keep their shape', async () => {
  const html = [
    '<html><body>',
    '<script>window.__classic = 1;</script>',
    '<script type="module" src="mod.js"></script>',
    '</body></html>',
  ].join('');
  const env = await runHtml(html, {
    files: {
      'https://example.com/app/mod.js': [
        "import def from './dep.js';",
        "import * as ns from './other.js';",
        'export const a = def + ns.b;',
        'export function f() { return a; }',
      ].join('\n'),
      'https://example.com/app/dep.js': 'export default 1;',
      'https://example.com/app/other.js': 'export const b = 2;',
    },
  });
  assert.equal(env.summary.failed, 0);
  const classicEntry = env.summary.entries[0];
  for (const key of ['moduleUrl', 'exports', 'imports', 'dependencies']) {
    assert.equal(Object.prototype.hasOwnProperty.call(classicEntry, key), false, `classic entry must not expose ${key}`);
  }
  const entry = env.summary.entries[1];
  assert.equal(entry.moduleUrl, 'https://example.com/app/mod.js');
  assert.deepEqual(entry.exports, ['a', 'f']);
  assert.deepEqual(entry.imports, [
    {
      specifier: './dep.js',
      url: 'https://example.com/app/dep.js',
      bindings: [{ imported: 'default', local: 'def' }],
    },
    {
      specifier: './other.js',
      url: 'https://example.com/app/other.js',
      bindings: [{ imported: '*', local: 'ns' }],
    },
  ]);
  assert.deepEqual(entry.dependencies, [
    'https://example.com/app/dep.js',
    'https://example.com/app/other.js',
  ]);
  assert.equal(env.win.__classic, 1);
  env.host.dispose();
});

test('module runtime registry is installed non-enumerably only during module evaluation and restored afterwards', async () => {
  const classicDoc = buildDocumentFromHtml('<html><body><script>window.__classic = 1;</script></body></html>');
  const classicHost = createAirWebHost({ doc: classicDoc, viewport: VIEWPORT, baseUrl: BASE });
  const classicSummary = await classicHost.runScripts({ evaluator: (code) => vm.runInContext(code, vm.createContext(classicHost.window)) });
  assert.equal(classicSummary.executed, 1);
  assert.equal(MODULE_RUNTIME_KEY in classicHost.window, false);
  classicHost.dispose();

  const html = scriptForModule(
    `window.__sawRuntime = typeof globalThis[${JSON.stringify(MODULE_RUNTIME_KEY)}];
window.__runtimeEnumerable = Object.keys(globalThis).includes(${JSON.stringify(MODULE_RUNTIME_KEY)});
export const v = 1;`,
  );
  const env = setupHost(html, { files: {} });
  Object.defineProperty(env.win, MODULE_RUNTIME_KEY, { value: 'preexisting', configurable: true, writable: true, enumerable: false });
  const runOptions = { evaluator: env.evaluator, loadBytes: env.loadBytes };
  const summary = await env.host.runScripts(runOptions);
  assert.equal(summary.failed, 0);
  assert.equal(env.win.__sawRuntime, 'object');
  assert.equal(env.win.__runtimeEnumerable, false);
  assert.equal(env.win[MODULE_RUNTIME_KEY], 'preexisting');
  assert.equal(env.win.__sawRuntime === 'object', true);
  env.host.dispose();
});

test('synchronous loader payloads work and dependency loader metadata is deterministic', async () => {
  const files = {
    'https://example.com/app/main.js': "import { leaf } from './sub/leaf.js'; export const total = leaf + 1; window.__total = total;",
    'https://example.com/app/sub/leaf.js': 'export const leaf = 41;',
  };
  const loaded = [];
  const doc = buildDocumentFromHtml('<html><body><script type="module" src="main.js"></script></body></html>');
  const host = createAirWebHost({ doc, viewport: VIEWPORT, baseUrl: BASE });
  const context = vm.createContext(host.window);
  const summary = await host.runScripts({
    evaluator: (code, winRef, meta) => vm.runInContext(code, context, { filename: meta && meta.moduleUrl ? meta.moduleUrl : undefined }),
    loadBytes: (url, meta) => {
      loaded.push({ url, meta });
      if (!Object.prototype.hasOwnProperty.call(files, url)) throw new Error('missing ' + url);
      return files[url];
    },
  });
  assert.equal(summary.failed, 0);
  assert.equal(host.window.__total, 42);
  assert.deepEqual(loaded.map((l) => l.url), [
    'https://example.com/app/main.js',
    'https://example.com/app/sub/leaf.js',
  ]);
  const entryMeta = loaded[0].meta;
  assert.equal(entryMeta.kind, 'module');
  assert.equal(entryMeta.type, 'external');
  assert.equal(entryMeta.moduleRole, 'entry');
  assert.equal(entryMeta.url, 'https://example.com/app/main.js');
  assert.equal(entryMeta.moduleUrl, 'https://example.com/app/main.js');
  assert.equal(entryMeta.index, 0);
  const depMeta = loaded[1].meta;
  assert.equal(depMeta.kind, 'module');
  assert.equal(depMeta.type, 'dependency');
  assert.equal(depMeta.moduleRole, 'dependency');
  assert.equal(depMeta.src, 'https://example.com/app/sub/leaf.js');
  assert.equal(depMeta.url, 'https://example.com/app/sub/leaf.js');
  assert.equal(depMeta.importerUrl, 'https://example.com/app/main.js');
  assert.equal(depMeta.specifier, './sub/leaf.js');
  assert.equal(depMeta.index, 0);
  assert.equal(depMeta.deferred, true);
  host.dispose();
});

test('async evaluators returning promises are awaited in dependency order before the next module', async () => {
  const html = [
    '<html><body>',
    scriptForModule("import { a } from './a.js'; window.__order.push('entry1:' + a);"),
    scriptForModule("window.__order.push('entry2');"),
    '</body></html>',
  ].join('');
  const doc = buildDocumentFromHtml(html);
  const host = createAirWebHost({ doc, viewport: VIEWPORT, baseUrl: BASE });
  const context = vm.createContext(host.window);
  const files = {
    'https://example.com/app/a.js': 'export const a = 9; window.__order = window.__order || []; window.__order.push("dep");',
  };
  const evalOrder = [];
  const summary = await host.runScripts({
    loadBytes: async (url) => files[url],
    evaluator: async (code, winRef, meta) => {
      evalOrder.push(meta.moduleUrl);
      await Promise.resolve();
      return vm.runInContext(code, context);
    },
  });
  assert.equal(summary.failed, 0);
  assert.equal(summary.executed, 2);
  assert.deepEqual(evalOrder, [
    'https://example.com/app/a.js',
    BASE,
    BASE,
  ]);
  assert.deepEqual(Array.from(host.window.__order), ['dep', 'entry1:9', 'entry2']);
  host.dispose();
});

test('module scripts without module syntax execute raw code synchronously and generate no module metadata', async () => {
  const doc = buildDocumentFromHtml('<html><body><script type="module">window.__raw = (window.__raw || 0) + 1;</script></body></html>');
  const host = createAirWebHost({ doc, viewport: VIEWPORT, baseUrl: BASE });
  const calls = [];
  const events = [];
  doc.addEventListener('DOMContentLoaded', () => events.push('dcl:' + host.window.__raw));
  host.window.addEventListener('load', () => events.push('load'));
  const promise = host.runScripts({ evaluator: (code, winRef, meta) => { calls.push({ code, meta }); winRef.__raw = (winRef.__raw || 0) + 1; } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].code, 'window.__raw = (window.__raw || 0) + 1;');
  assert.equal(calls[0].meta.kind, 'module');
  assert.equal(calls[0].meta.deferred, true);
  assert.equal(calls[0].meta.moduleRole, 'entry');
  assert.deepEqual(events, ['dcl:1', 'load']);
  const summary = await promise;
  assert.equal(summary.executed, 1);
  assert.deepEqual(summary.entries[0].exports, []);
  assert.deepEqual(summary.entries[0].imports, []);
  assert.deepEqual(summary.entries[0].dependencies, []);
  assert.equal(summary.entries[0].moduleUrl, BASE);
  host.dispose();
});

test('import/export syntax mixed with strings, templates and regexes transforms without corrupting literals', async () => {
  const env = await runHtml(scriptForModule([
    "export const text = \"export const fake = 1; import './fake.js';\";",
    'export const tpl = `import.meta.url is ${import.meta.url}`;',
    'export const re = /import\\(|export default/;',
    'export const obj = { import: 1, export: 2 };',
    'window.__literals = { text, tpl, re: re.source, keys: Object.keys(obj) };',
  ].join('\n')), { files: {} });
  assert.equal(env.summary.failed, 0);
  assert.deepEqual(plain(env.win.__literals), {
    text: "export const fake = 1; import './fake.js';",
    tpl: 'import.meta.url is https://example.com/app/index.html',
    re: 'import\\(|export default',
    keys: ['import', 'export'],
  });
  env.host.dispose();
});

test('module code with leading hashbang and destructured export forms transforms cleanly', async () => {
  const env = await runHtml(scriptForModule([
    '#!/usr/bin/env node',
    'const base = 3;',
    'export const { a, b: c } = { a: base, b: base + 1 };',
    'export const { d = 4 } = {};',
    'export function* gen() { yield a; yield c; }',
    'window.__hashbang = { a, c, d, gen: [...gen()] };',
  ].join('\n')), { files: {} });
  assert.equal(env.summary.failed, 0);
  assert.deepEqual(env.summary.entries[0].exports, ['a', 'c', 'd', 'gen']);
  assert.deepEqual(plain(env.win.__hashbang), { a: 3, c: 4, d: 4, gen: [3, 4] });
  env.host.dispose();
});

test('failed dependency modules are cached and not refetched for later module entries', async () => {
  const env = await runHtml([
    scriptForModule("import { a } from './missing.js';"),
    scriptForModule("import { b } from './missing.js';"),
  ].join(''), { files: {} });
  assert.equal(env.summary.executed, 0);
  assert.equal(env.summary.failed, 2);
  assert.equal(env.summary.errors.length, 2);
  assert.deepEqual(env.loaded.map((l) => l.url), ['https://example.com/app/missing.js']);
  assert.deepEqual(env.summary.errors.map((e) => [e.phase, e.code, e.index, e.dependencyUrl]), [
    ['module-load', 'MODULE_LOAD_ERROR', 0, 'https://example.com/app/missing.js'],
    ['module-load', 'MODULE_LOAD_ERROR', 1, 'https://example.com/app/missing.js'],
  ]);
  assert.deepEqual(env.summary.entries.map((e) => e.dependencies), [
    ['https://example.com/app/missing.js'],
    ['https://example.com/app/missing.js'],
  ]);
  assert.deepEqual(env.calls, []);
  env.host.dispose();
});

test('anonymous export default function/class declarations terminate before following IIFE, array and template statements', async () => {
  const env = await runHtml(scriptForModule([
    "import fn from './fn.js';",
    "import asyncFn from './async-fn.js';",
    "import genFn from './gen-fn.js';",
    "import C from './cls.js';",
    "import C2 from './cls-iife.js';",
    'window.__defaults2 = {',
    '  fn: fn(), fnName: fn.name,',
    '  asyncType: typeof asyncFn,',
    '  gen: [...genFn()],',
    '  clsValue: new C().m(),',
    '  clsIife: new C2().v(),',
    '};',
  ].join('\n')), {
    files: {
      'https://example.com/app/fn.js': [
        'export default function () { window.__insideCalled = (window.__insideCalled || 0) + 1; return 42; }',
        '(function () { window.__iifeRan = (window.__iifeRan || 0) + 1; })();',
        'window.__bodyRan = (window.__bodyRan || 0) + 1;',
      ].join('\n'),
      'https://example.com/app/async-fn.js': [
        'export default async function () { return 7; }',
        '(function () { window.__asyncIife = (window.__asyncIife || 0) + 1; })();',
      ].join('\n'),
      'https://example.com/app/gen-fn.js': [
        'export default function* () { yield 1; yield 2; }',
        '[3, 4].forEach((x) => { window.__genArray = (window.__genArray || 0) + x; });',
      ].join('\n'),
      'https://example.com/app/cls.js': [
        'export default class { m() { return 5; } }',
        '[1, 2].forEach((x) => { window.__clsArray = (window.__clsArray || 0) + x; });',
        '`cls`.trim(); window.__clsTemplateRan = 1;',
      ].join('\n'),
      'https://example.com/app/cls-iife.js': [
        'export default class { v() { return 6; } }',
        '(function () { window.__clsIifeRan = 1; })();',
      ].join('\n'),
    },
  });
  assert.equal(env.summary.failed, 0);
  assert.equal(env.summary.executed, 1);
  assert.equal(env.win.__insideCalled, 1, 'default function body runs only when the importer calls it');
  assert.equal(env.win.__iifeRan, 1);
  assert.equal(env.win.__bodyRan, 1);
  assert.equal(env.win.__asyncIife, 1);
  assert.equal(env.win.__genArray, 7);
  assert.equal(env.win.__clsArray, 3);
  assert.equal(env.win.__clsTemplateRan, 1);
  assert.equal(env.win.__clsIifeRan, 1);
  assert.deepEqual(plain(env.win.__defaults2), {
    fn: 42,
    fnName: '__airDefault',
    asyncType: 'function',
    gen: [1, 2],
    clsValue: 5,
    clsIife: 6,
  });
  env.host.dispose();
});

test('transformModuleSource emits anonymous default declarations as named declarations and keeps expression defaults', () => {
  const fnOut = transformModuleSource('export default function () { return 1; }\n(function () {})();', { url: BASE });
  assert.match(fnOut.code, /\bfunction __airDefault \(\)/);
  assert.equal(fnOut.code.includes('const __airDefault = function'), false);
  assert.equal(fnOut.code.includes('export default'), false);
  assert.match(fnOut.code, /\(function \(\) \{\}\)\(\);/);

  const genOut = transformModuleSource('export default function* () { yield 1; }', { url: BASE });
  assert.match(genOut.code, /\bfunction\* __airDefault \(\)/);
  const asyncOut = transformModuleSource('export default async function () { return 1; }', { url: BASE });
  assert.match(asyncOut.code, /\basync function __airDefault \(\)/);
  const tightOut = transformModuleSource('export default function() { return 2; }', { url: BASE });
  assert.match(tightOut.code, /\bfunction __airDefault\(\)/);
  const clsOut = transformModuleSource('export default class extends Base {}', { url: BASE });
  assert.match(clsOut.code, /\bclass __airDefault extends Base \{\}/);

  const exprOut = transformModuleSource('export default 4 + 5;', { url: BASE });
  assert.match(exprOut.code, /const __airDefault = 4 \+ 5;/);
  const exprContinuation = transformModuleSource('export default 4 + 5\nconst marker = 1;', { url: BASE });
  assert.match(exprContinuation.code, /const __airDefault = 4 \+ 5\nconst marker = 1;/);
});

test('regex literals after control-flow headers and block braces are not misread as module syntax', async () => {
  const url = 'https://example.com/app/regex.js';
  const src = [
    'if (1) /export/.test("x");',
    'if (true) /import("not-dynamic")/.test("x");',
    "if (true) /don't/.test(\"don't\"); else /export const fake = 1;/.test(\"x\");",
    'while (false) /export const w = 1;/.test("x");',
    'for (let i = 0; i < 0; i += 1) /import\\("x"\\)/.test("x");',
    'if (true) { window.__blockRan = 1; } /export/.test("x");',
    'function helper() {} /import/.test("x");',
    'const ratio = 100 / 4 / 5;',
    'const arrow = () => /export/.test("x");',
    'let nested = false;',
    'if ((1)) { while (false) { nested = true; } }',
    'export const ok = ratio + (arrow() ? 1 : 0);',
    'window.__regexResult = { ok, block: window.__blockRan, nested };',
  ].join('\n');
  const out = transformModuleSource(src, { url });
  assert.deepEqual(out.dependencies, []);
  assert.equal(out.code.includes('/export/.test("x")'), true);
  assert.equal(out.code.includes('/import("not-dynamic")/.test("x")'), true);
  assert.equal(out.code.includes("don't"), true);

  const passthroughOut = transformModuleSource('while (true) /import("x")/.test(s);', { url });
  assert.equal(passthroughOut.passthrough, true);
  const passthroughExport = transformModuleSource('if (1) /export/.test("x"); const ok = 1;', { url });
  assert.equal(passthroughExport.passthrough, true);

  const env = await runHtml(scriptForModule(src), { files: {} });
  assert.equal(env.summary.failed, 0);
  assert.equal(env.summary.executed, 1);
  assert.deepEqual(plain(env.win.__regexResult), { ok: 5, block: 1, nested: false });
  env.host.dispose();
});

test('module namespaces are null-prototype objects that expose only own exports', async () => {
  const env = await runHtml(scriptForModule([
    "import * as ns from './m.js';",
    'window.__nsInfo = {',
    '  hasNullProto: Object.getPrototypeOf(ns) === null,',
    '  toStringIn: "toString" in ns,',
    '  constructorIn: "constructor" in ns,',
    '  valueOfIn: "valueOf" in ns,',
    '  hasOwnToString: Object.prototype.hasOwnProperty.call(ns, "toString"),',
    '  keys: Object.keys(ns),',
    '  tag: Object.prototype.toString.call(ns),',
    '  x: ns.x,',
    '  spread: { ...ns },',
    '};',
  ].join('\n')), {
    files: { 'https://example.com/app/m.js': 'export const x = 1;' },
  });
  assert.equal(env.summary.failed, 0);
  assert.equal(env.win.__nsInfo.hasNullProto, true);
  assert.equal(env.win.__nsInfo.toStringIn, false);
  assert.equal(env.win.__nsInfo.constructorIn, false);
  assert.equal(env.win.__nsInfo.valueOfIn, false);
  assert.equal(env.win.__nsInfo.hasOwnToString, false);
  assert.equal(env.win.__nsInfo.tag, '[object Module]');
  assert.equal(env.win.__nsInfo.x, 1);
  assert.deepEqual(plain(env.win.__nsInfo.keys), ['x']);
  assert.deepEqual(plain(env.win.__nsInfo.spread), { x: 1 });
  env.host.dispose();
});

test('imports and re-exports of names the dependency does not export fail as MODULE_SYNTAX_ERROR during link', async () => {
  const missing = await runHtml(scriptForModule("import { constructor, valueOf } from './m.js'; window.__leaked = [typeof constructor, typeof valueOf];"), {
    files: { 'https://example.com/app/m.js': 'export const x = 1;' },
  });
  assert.equal(missing.summary.failed, 1);
  assert.equal(missing.summary.executed, 0);
  assert.equal(missing.calls.length, 0);
  assert.equal(missing.win.__leaked, undefined);
  const rec = missing.summary.errors[0];
  assert.equal(rec.phase, 'module-syntax');
  assert.equal(rec.code, 'MODULE_SYNTAX_ERROR');
  assert.equal(rec.moduleUrl, BASE);
  assert.equal(rec.dependencyUrl, 'https://example.com/app/m.js');
  assert.equal(rec.importerUrl, BASE);
  assert.equal(rec.specifier, './m.js');
  assert.match(rec.message, /does not provide an export named 'constructor'/);
  assert.equal(missing.summary.entries[0].status, 'failed');
  assert.equal(missing.summary.entries[0].error.code, 'MODULE_SYNTAX_ERROR');
  missing.host.dispose();

  const missingDefault = await runHtml(scriptForModule("import value from './m.js'; window.__v = value;"), {
    files: { 'https://example.com/app/m.js': 'export const x = 1;' },
  });
  assert.equal(missingDefault.summary.failed, 1);
  assert.equal(missingDefault.calls.length, 0);
  assert.equal(missingDefault.summary.errors[0].code, 'MODULE_SYNTAX_ERROR');
  assert.match(missingDefault.summary.errors[0].message, /does not provide an export named 'default'/);
  missingDefault.host.dispose();

  const missingReexport = await runHtml(scriptForModule("export { nope } from './m.js';"), {
    files: { 'https://example.com/app/m.js': 'export const x = 1;' },
  });
  assert.equal(missingReexport.summary.failed, 1);
  assert.equal(missingReexport.calls.length, 0);
  assert.equal(missingReexport.summary.errors[0].phase, 'module-syntax');
  assert.equal(missingReexport.summary.errors[0].code, 'MODULE_SYNTAX_ERROR');
  assert.match(missingReexport.summary.errors[0].message, /does not provide an export named 'nope' \(re-exported by/);
  missingReexport.host.dispose();

  const starProvides = await runHtml(scriptForModule("import { fromStar } from './mid.js'; window.__fromStar = fromStar;"), {
    files: {
      'https://example.com/app/leaf.js': 'export const fromStar = 11;',
      'https://example.com/app/mid.js': "export * from './leaf.js';",
    },
  });
  assert.equal(starProvides.summary.failed, 0);
  assert.equal(starProvides.win.__fromStar, 11);
  starProvides.host.dispose();
});

test('export { name } must reference a declared or imported module binding', async () => {
  const err = moduleError(
    () => transformModuleSource('export { neverDeclared };', { url: 'https://example.com/app/bad.js' }),
    MODULE_ERROR_CODES.SYNTAX,
    /Export 'neverDeclared' is not defined in module/,
  );
  assert.equal(err.moduleUrl, 'https://example.com/app/bad.js');
  assert.equal(err.line, 1);
  for (const src of [
    'export { missing };',
    'const only = 1; export { missing };',
    'export { inner }; const f = function inner() {};',
    'export { cls }; const C = class cls {};',
  ]) {
    moduleError(() => transformModuleSource(src, { url: BASE }), MODULE_ERROR_CODES.SYNTAX, /is not defined in module/);
  }

  const env = await runHtml(scriptForModule('export { neverDeclared };\nwindow.__ran = true;'), { files: {} });
  assert.equal(env.summary.failed, 1);
  assert.equal(env.summary.executed, 0);
  assert.equal(env.summary.errors[0].phase, 'module-syntax');
  assert.equal(env.summary.errors[0].code, 'MODULE_SYNTAX_ERROR');
  assert.equal(env.win.__ran, undefined);
  assert.equal(env.calls.length, 0);
  env.host.dispose();

  const broken = await runHtml(scriptForModule("import { missingLocal } from './bad.js'; window.__ran = true;"), {
    files: { 'https://example.com/app/bad.js': 'export { missingLocal };' },
  });
  assert.equal(broken.summary.failed, 1);
  assert.equal(broken.summary.executed, 0);
  assert.equal(broken.calls.length, 0);
  const badRec = broken.summary.errors[0];
  assert.equal(badRec.code, 'MODULE_SYNTAX_ERROR');
  assert.equal(badRec.phase, 'module-syntax');
  assert.equal(badRec.moduleUrl, 'https://example.com/app/bad.js');
  assert.equal(badRec.filename, 'https://example.com/app/bad.js');
  assert.match(badRec.message, /Export 'missingLocal' is not defined in module/);
  broken.host.dispose();

  const valid = await runHtml(scriptForModule([
    "import { a as b } from './m.js';",
    'export { later, b, helper, p, r };',
    'const later = 1;',
    'function helper() { return 2; }',
    'const { p, q: r } = { p: 3, q: 4 };',
    'window.__validExports = { later, b, helper: helper(), p, r };',
  ].join('\n')), {
    files: { 'https://example.com/app/m.js': 'export const a = 9;' },
  });
  assert.equal(valid.summary.failed, 0);
  assert.deepEqual(plain(valid.win.__validExports), { later: 1, b: 9, helper: 2, p: 3, r: 4 });
  assert.deepEqual(valid.summary.entries[0].exports, ['later', 'b', 'helper', 'p', 'r']);
  valid.host.dispose();
});

test('duplicate top-level bindings and import/local conflicts fail as MODULE_SYNTAX_ERROR before evaluation', async () => {
  for (const [src, pattern] of [
    ["import { a } from './m.js'; const a = 2;", /duplicate declaration of "a" conflicts with an imported binding/],
    ["import { a } from './m.js'; let a = 2;", /duplicate declaration of "a"/],
    ["import { a } from './m.js'; var a = 2;", /duplicate declaration of "a"/],
    ["import { a } from './m.js'; function a() {}", /duplicate declaration of "a"/],
    ["import { a } from './m.js'; class a {}", /duplicate declaration of "a"/],
    ['const b = 1; const b = 2; export const marker = 0;', /duplicate declaration of "b"/],
    ['let b = 1; var b = 2; export const marker = 0;', /duplicate declaration of "b"/],
    ['var v = 1; function f() {} let f = 2; export const marker = 0;', /duplicate declaration of "f"/],
    ['var v = 1; function v() {} export const marker = 0;', /duplicate declaration of "v"/],
    ['function f() {} var f = 1; export const marker = 0;', /duplicate declaration of "f"/],
    ['function f() {} function f() {} export const marker = 0;', /duplicate declaration of "f"/],
    ['async function f() {} function f() {} export const marker = 0;', /duplicate declaration of "f"/],
    ['class C {} function C() {} export const marker = 0;', /duplicate declaration of "C"/],
    ['export function f() {} function f() {} export const marker = 0;', /duplicate declaration of "f"/],
    ['export function f() {} export function f() {}', /duplicate export name "f"/],
    ['function f() {} export default function f() {}', /duplicate declaration of "f"/],
    ['export default function f() {} var f = 1;', /duplicate declaration of "f"/],
    ['export default class C {} class C {}', /duplicate declaration of "C"/],
    ['const a = 1; export const a = 2;', /duplicate declaration of "a"/],
    ['export const a = 1; export const a = 2;', /duplicate export name "a"/],
  ]) {
    const err = moduleError(() => transformModuleSource(src, { url: BASE }), MODULE_ERROR_CODES.SYNTAX, pattern);
    assert.equal(err.moduleUrl, BASE);
  }
  for (const src of [
    'var v = 1; var v = 2; var v; export const marker = 0;',
    'function helper(a) { var a = 2; return a; } export { helper };',
    'const a = 1; function f(a) { const a = 2; return a; } export { a, f };',
    'const o = { const: 1, let: 2 }; const value = o.const + o.let; export { value };',
    'function helper() {} export { helper };',
    'var declared = 1; export { declared };',
  ]) {
    const out = transformModuleSource(src, { url: BASE });
    assert.equal(typeof out.code, 'string');
  }

  const env = await runHtml(scriptForModule("import { a } from './m.js'; const a = 2; window.__ran = true;"), {
    files: { 'https://example.com/app/m.js': 'export const a = 1;' },
  });
  assert.equal(env.summary.failed, 1);
  assert.equal(env.summary.executed, 0);
  assert.equal(env.summary.errors[0].phase, 'module-syntax');
  assert.equal(env.summary.errors[0].code, 'MODULE_SYNTAX_ERROR');
  assert.equal(env.calls.length, 0);
  assert.equal(env.win.__ran, undefined);
  env.host.dispose();
});

test('passthrough module entries are cached by URL across script tags and static imports', async () => {
  const twice = await runHtml('<html><body><script type="module" src="plain.js"></script><script type="module" src="plain.js"></script></body></html>', {
    files: { 'https://example.com/app/plain.js': 'window.__c = (window.__c || 0) + 1;' },
  });
  assert.equal(twice.summary.failed, 0);
  assert.equal(twice.summary.executed, 2);
  assert.equal(twice.win.__c, 1);
  assert.deepEqual(twice.loaded.map((l) => l.url), ['https://example.com/app/plain.js']);
  assert.equal(twice.calls.length, 1);
  assert.deepEqual(twice.summary.entries.map((e) => [e.status, e.exports, e.moduleUrl]), [
    ['executed', [], 'https://example.com/app/plain.js'],
    ['executed', [], 'https://example.com/app/plain.js'],
  ]);
  twice.host.dispose();

  const srcThenImport = await runHtml([
    '<html><body>',
    '<script type="module" src="plain.js"></script>',
    scriptForModule("import './plain.js'; window.__afterImport = window.__c;"),
    '</body></html>',
  ].join(''), {
    files: { 'https://example.com/app/plain.js': 'window.__c = (window.__c || 0) + 1;' },
  });
  assert.equal(srcThenImport.summary.failed, 0);
  assert.equal(srcThenImport.summary.executed, 2);
  assert.equal(srcThenImport.win.__c, 1);
  assert.equal(srcThenImport.win.__afterImport, 1);
  assert.deepEqual(srcThenImport.loaded.map((l) => l.url), ['https://example.com/app/plain.js']);
  srcThenImport.host.dispose();

  const importThenSrc = await runHtml([
    '<html><body>',
    scriptForModule("import './plain.js'; window.__afterImport = window.__c;"),
    '<script type="module" src="plain.js"></script>',
    '</body></html>',
  ].join(''), {
    files: { 'https://example.com/app/plain.js': 'window.__c = (window.__c || 0) + 1;' },
  });
  assert.equal(importThenSrc.summary.failed, 0);
  assert.equal(importThenSrc.summary.executed, 2);
  assert.equal(importThenSrc.win.__c, 1);
  assert.equal(importThenSrc.win.__afterImport, 1);
  assert.deepEqual(importThenSrc.loaded.map((l) => l.url), ['https://example.com/app/plain.js']);
  assert.deepEqual(importThenSrc.calls.map((c) => [c.meta.moduleRole, c.meta.moduleUrl]), [
    ['dependency', 'https://example.com/app/plain.js'],
    ['entry', BASE],
  ]);
  importThenSrc.host.dispose();

  const failing = await runHtml('<html><body><script type="module" src="boom.js"></script><script type="module" src="boom.js"></script></body></html>', {
    files: { 'https://example.com/app/boom.js': 'window.__boomRun = (window.__boomRun || 0) + 1; throw new Error("plain boom");' },
  });
  assert.equal(failing.summary.executed, 0);
  assert.equal(failing.summary.failed, 2);
  assert.equal(failing.win.__boomRun, 1);
  assert.deepEqual(failing.loaded.map((l) => l.url), ['https://example.com/app/boom.js']);
  assert.equal(failing.calls.length, 1);
  assert.deepEqual(failing.summary.errors.map((e) => [e.phase, e.code]), [
    ['evaluate', 'SCRIPT_EVALUATION_ERROR'],
    ['evaluate', 'SCRIPT_EVALUATION_ERROR'],
  ]);
  assert.match(failing.summary.errors[1].message, /plain boom/);
  failing.host.dispose();
});

test('export * excludes names shared by two star sources while explicit exports and single-source names win', async () => {
  const env = await runHtml(scriptForModule([
    "import * as mid from './mid.js';",
    "import * as explicitMid from './explicit.js';",
    "import * as twiceMid from './twice.js';",
    'window.__stars = {',
    '  midKeys: Object.keys(mid),',
    '  midSharedIn: "shared" in mid,',
    '  midSharedOwn: Object.prototype.hasOwnProperty.call(mid, "shared"),',
    '  midValues: [mid.a, mid.b],',
    '  explicitKeys: Object.keys(explicitMid),',
    '  explicitShared: explicitMid.shared,',
    '  twiceKeys: Object.keys(twiceMid),',
    '  twiceShared: twiceMid.shared,',
    '};',
  ].join('\n')), {
    files: {
      'https://example.com/app/a.js': 'export const shared = "A";\nexport const a = 1;',
      'https://example.com/app/b.js': 'export const shared = "B";\nexport const b = 2;',
      'https://example.com/app/mid.js': "export * from './a.js';\nexport * from './b.js';",
      'https://example.com/app/explicit.js': "export * from './a.js';\nexport * from './b.js';\nexport const shared = 'explicit';",
      'https://example.com/app/twice.js': "export * from './a.js';\nexport * from './a.js';",
    },
  });
  assert.equal(env.summary.failed, 0);
  const res = plain(env.win.__stars);
  assert.deepEqual(res.midKeys, ['a', 'b']);
  assert.equal(res.midSharedIn, false);
  assert.equal(res.midSharedOwn, false);
  assert.deepEqual(res.midValues, [1, 2]);
  assert.deepEqual(res.explicitKeys, ['shared', 'a', 'b']);
  assert.equal(res.explicitShared, 'explicit');
  assert.deepEqual(res.twiceKeys, ['shared', 'a']);
  assert.equal(res.twiceShared, 'A');
  env.host.dispose();

  const ambiguousImport = await runHtml(scriptForModule("import { shared } from './mid.js'; window.__used = shared;"), {
    files: {
      'https://example.com/app/a.js': 'export const shared = "A";',
      'https://example.com/app/b.js': 'export const shared = "B";',
      'https://example.com/app/mid.js': "export * from './a.js';\nexport * from './b.js';",
    },
  });
  assert.equal(ambiguousImport.summary.failed, 1);
  assert.equal(ambiguousImport.summary.errors[0].code, 'MODULE_SYNTAX_ERROR');
  assert.match(ambiguousImport.summary.errors[0].message, /does not provide an export named 'shared'/);
  assert.equal(ambiguousImport.calls.length, 0);
  assert.equal(ambiguousImport.win.__used, undefined);
  ambiguousImport.host.dispose();
});

test('cached dependency failures are re-attributed to each importing entry', async () => {
  const env = await runHtml([
    '<html><body>',
    '<script type="module" src="e1.js"></script>',
    '<script type="module" src="e2.js"></script>',
    '</body></html>',
  ].join(''), {
    files: {
      'https://example.com/app/e1.js': "import './bad-dep.js';",
      'https://example.com/app/e2.js': "import './bad-dep.js';",
      'https://example.com/app/bad-dep.js': 'window.__badDepRuns = (window.__badDepRuns || 0) + 1;\nthrow new Error("dep boom");',
    },
  });
  assert.equal(env.summary.failed, 2);
  assert.equal(env.summary.executed, 0);
  assert.equal(env.win.__badDepRuns, 1);
  assert.equal(env.loaded.filter((l) => l.url.endsWith('bad-dep.js')).length, 1);
  assert.equal(env.calls.length, 1);
  assert.equal(env.calls[0].meta.moduleUrl, 'https://example.com/app/bad-dep.js');
  assert.deepEqual(env.summary.errors.map((e) => [e.phase, e.code]), [
    ['module-evaluate', 'MODULE_EVALUATE_ERROR'],
    ['module-evaluate', 'MODULE_EVALUATE_ERROR'],
  ]);
  assert.equal(env.summary.errors[0].moduleUrl, 'https://example.com/app/bad-dep.js');
  assert.equal(env.summary.errors[0].importerUrl, 'https://example.com/app/e1.js');
  assert.equal(env.summary.errors[0].filename, 'https://example.com/app/bad-dep.js');
  assert.match(env.summary.errors[0].message, /imported by https:\/\/example\.com\/app\/e1\.js/);
  assert.equal(env.summary.errors[1].moduleUrl, 'https://example.com/app/bad-dep.js');
  assert.equal(env.summary.errors[1].importerUrl, 'https://example.com/app/e2.js');
  assert.equal(env.summary.errors[1].filename, 'https://example.com/app/bad-dep.js');
  assert.match(env.summary.errors[1].message, /imported by https:\/\/example\.com\/app\/e2\.js/);
  assert.equal(env.summary.errors[1].message.includes('e1.js'), false);
  assert.deepEqual(env.summary.entries.map((e) => e.status), ['failed', 'failed']);
  env.host.dispose();

  const loadFail = await runHtml([
    '<html><body>',
    '<script type="module" src="l1.js"></script>',
    '<script type="module" src="l2.js"></script>',
    '</body></html>',
  ].join(''), {
    files: {
      'https://example.com/app/l1.js': "import './missing-dep.js';",
      'https://example.com/app/l2.js': "import './missing-dep.js';",
    },
  });
  assert.equal(loadFail.summary.failed, 2);
  assert.equal(loadFail.loaded.filter((l) => l.url.endsWith('missing-dep.js')).length, 1);
  assert.deepEqual(loadFail.summary.errors.map((e) => [e.phase, e.code, e.importerUrl]), [
    ['module-load', 'MODULE_LOAD_ERROR', 'https://example.com/app/l1.js'],
    ['module-load', 'MODULE_LOAD_ERROR', 'https://example.com/app/l2.js'],
  ]);
  assert.match(loadFail.summary.errors[1].message, /imported by https:\/\/example\.com\/app\/l2\.js/);
  assert.equal(loadFail.summary.errors[1].message.includes('l1.js'), false);
  loadFail.host.dispose();
});

test('class bodies, labelled blocks and case blocks are tracked for following regex literals', async () => {
  const classDecl = transformModuleSource('class C {}\n/export/.test("export");\nexport const ok = 1;', { url: BASE });
  assert.equal(classDecl.passthrough, false);
  assert.equal(classDecl.code.includes('/export/.test("export")'), true);
  const labelDecl = transformModuleSource('lbl: { let a = 1; }\n/import("x")/.test("y");\nexport const ok = 1;', { url: BASE });
  assert.equal(labelDecl.code.includes('/import("x")/.test("y")'), true);
  const classExprDivision = transformModuleSource('const v = class {} / 2 / 3;\nexport { v };', { url: BASE });
  assert.equal(classExprDivision.code.includes('class {} / 2 / 3'), true);

  const env = await runHtml(scriptForModule([
    'class C {}',
    '/export/.test("export");',
    '/import("x")/.test("y");',
    "/don't/.test(\"don't\");",
    'let labelled = 0;',
    'lbl: { labelled = 1; }',
    '/import("x")/.test("y");',
    '/export/.test("export");',
    'switch (1) { case 1: { caseBlock: labelled += 1; } }',
    '/export/.test("export");',
    'export const ok = 1;',
    'window.__braceRegex = { ok, labelled, cls: typeof C };',
  ].join('\n')), { files: {} });
  assert.equal(env.summary.failed, 0);
  assert.equal(env.summary.executed, 1);
  assert.deepEqual(plain(env.win.__braceRegex), { ok: 1, labelled: 2, cls: 'function' });
  env.host.dispose();

  const defaults = await runHtml(scriptForModule([
    "import D1 from './def1.js';",
    "import D2 from './def2.js';",
    "import D3 from './def3.js';",
    'window.__defaultClassRegex = {',
    '  d1: new D1().constructor === D1,',
    '  d2: new D2().m(),',
    '  d3: new D3().v(),',
    '  after: [window.__d1After, window.__d2After, window.__d3After],',
    '};',
  ].join('\n')), {
    files: {
      'https://example.com/app/def1.js': 'export default class {}\n/export/.test("export");\nwindow.__d1After = 1;',
      'https://example.com/app/def2.js': 'export default class { m() { return 7; } }\n/export/.test("export");\nwindow.__d2After = 2;',
      'https://example.com/app/def3.js': 'export default class extends Object { v() { return 3; } }\n/export/.test("export");\nwindow.__d3After = 3;',
    },
  });
  assert.equal(defaults.summary.failed, 0);
  assert.equal(defaults.summary.executed, 1);
  assert.deepEqual(plain(defaults.win.__defaultClassRegex), { d1: true, d2: 7, d3: 3, after: [1, 2, 3] });
  defaults.host.dispose();
});

test('block-nested var declarations are module-hoisted bindings for export clauses', async () => {
  const env = await runHtml(scriptForModule([
    "import { hoisted } from './if.js';",
    "import { k } from './for.js';",
    "import { sv } from './switch.js';",
    "import { bv } from './block.js';",
    "import { tv } from './try.js';",
    "import { d1 } from './do.js';",
    "import { cv } from './catch.js';",
    "import { dp, dj } from './destr.js';",
    'window.__hoistedVars = { hoisted, k, sv, bv, tv, d1, cv, dp, dj };',
  ].join('\n')), {
    files: {
      'https://example.com/app/if.js': 'if (true) { var hoisted = 41; } export { hoisted };',
      'https://example.com/app/for.js': 'for (var k = 0; k < 3; k++) {} export { k };',
      'https://example.com/app/switch.js': 'switch (1) { case 1: var sv = 5; break; } export { sv };',
      'https://example.com/app/block.js': '{ var bv = 6; } export { bv };',
      'https://example.com/app/try.js': 'try { var tv = 7; } catch (e) {} export { tv };',
      'https://example.com/app/do.js': 'do { var d1 = 3; } while (false); export { d1 };',
      'https://example.com/app/catch.js': 'try { throw 1; } catch (e) { var cv = 8; } export { cv };',
      'https://example.com/app/destr.js': 'if (true) { var { dp, dq: dr } = { dp: 1, dq: 2 }; } export { dp, dr as dj };',
    },
  });
  assert.equal(env.summary.failed, 0);
  assert.equal(env.summary.executed, 1);
  assert.deepEqual(plain(env.win.__hoistedVars), {
    hoisted: 41, k: 3, sv: 5, bv: 6, tv: 7, d1: 3, cv: 8, dp: 1, dj: 2,
  });
  env.host.dispose();

  for (const [src, pattern] of [
    ['function f() { var inner = 1; } export { inner };', /Export 'inner' is not defined in module/],
    ['const fn = () => { var inner = 2; }; export { inner };', /Export 'inner' is not defined in module/],
    ['class Q { m() { var inner = 3; } } export { inner };', /Export 'inner' is not defined in module/],
    ['class Q { static { var inner = 4; } } export { inner };', /Export 'inner' is not defined in module/],
    ['{ function g() {} } export { g };', /Export 'g' is not defined in module/],
    ['if (true) { let bl = 1; } export { bl };', /Export 'bl' is not defined in module/],
    ['const A = class extends\nclass B {} {}; export { B };', /Export 'B' is not defined in module/],
    ['let lv = 1; { var lv = 2; } export const marker = 0;', /duplicate declaration of "lv"/],
    ['if (true) { var dv = 2; } let dv = 1; export const marker = 0;', /duplicate declaration of "dv"/],
  ]) {
    const err = moduleError(() => transformModuleSource(src, { url: BASE }), MODULE_ERROR_CODES.SYNTAX, pattern);
    assert.equal(err.moduleUrl, BASE);
  }

  const rejected = await runHtml(scriptForModule('function local() { var hidden = 1; } export { hidden }; window.__ran = true;'), { files: {} });
  assert.equal(rejected.summary.failed, 1);
  assert.equal(rejected.summary.errors[0].phase, 'module-syntax');
  assert.equal(rejected.summary.errors[0].code, 'MODULE_SYNTAX_ERROR');
  assert.equal(rejected.calls.length, 0);
  assert.equal(rejected.win.__ran, undefined);
  rejected.host.dispose();
});

test('cached failed passthrough modules keep dependency attribution when imported later', async () => {
  const inlineImport = await runHtml([
    '<html><body>',
    '<script type="module" src="plain-boom.js"></script>',
    scriptForModule("import './plain-boom.js'; window.__afterFail = true;"),
    '</body></html>',
  ].join(''), {
    files: {
      'https://example.com/app/plain-boom.js': 'window.__pb = (window.__pb || 0) + 1; throw new Error("plain boom");',
    },
  });
  assert.equal(inlineImport.summary.failed, 2);
  assert.equal(inlineImport.summary.executed, 0);
  assert.equal(inlineImport.win.__pb, 1);
  assert.equal(inlineImport.win.__afterFail, undefined);
  assert.equal(inlineImport.calls.length, 1);
  assert.equal(inlineImport.loaded.filter((l) => l.url.endsWith('plain-boom.js')).length, 1);
  assert.deepEqual(inlineImport.summary.errors.map((e) => [e.phase, e.code]), [
    ['evaluate', 'SCRIPT_EVALUATION_ERROR'],
    ['module-evaluate', 'MODULE_EVALUATE_ERROR'],
  ]);
  assert.equal(inlineImport.summary.errors[0].filename, 'https://example.com/app/plain-boom.js');
  const imported = inlineImport.summary.errors[1];
  assert.equal(imported.moduleUrl, 'https://example.com/app/plain-boom.js');
  assert.equal(imported.importerUrl, BASE);
  assert.equal(imported.filename, 'https://example.com/app/plain-boom.js');
  assert.equal(imported.message, 'Module https://example.com/app/plain-boom.js imported by https://example.com/app/index.html failed to evaluate: plain boom');
  inlineImport.host.dispose();

  const externalImporters = await runHtml([
    '<html><body>',
    '<script type="module" src="plain-boom.js"></script>',
    '<script type="module" src="e1.js"></script>',
    '<script type="module" src="e2.js"></script>',
    '</body></html>',
  ].join(''), {
    files: {
      'https://example.com/app/plain-boom.js': 'window.__pb = (window.__pb || 0) + 1; throw new Error("plain boom");',
      'https://example.com/app/e1.js': "import './plain-boom.js';",
      'https://example.com/app/e2.js': "import './plain-boom.js';",
    },
  });
  assert.equal(externalImporters.summary.failed, 3);
  assert.equal(externalImporters.win.__pb, 1);
  assert.equal(externalImporters.calls.length, 1);
  assert.equal(externalImporters.loaded.filter((l) => l.url.endsWith('plain-boom.js')).length, 1);
  assert.deepEqual(externalImporters.summary.errors.map((e) => [e.phase, e.code, e.moduleUrl, e.importerUrl, e.filename]), [
    ['evaluate', 'SCRIPT_EVALUATION_ERROR', undefined, undefined, 'https://example.com/app/plain-boom.js'],
    ['module-evaluate', 'MODULE_EVALUATE_ERROR', 'https://example.com/app/plain-boom.js', 'https://example.com/app/e1.js', 'https://example.com/app/plain-boom.js'],
    ['module-evaluate', 'MODULE_EVALUATE_ERROR', 'https://example.com/app/plain-boom.js', 'https://example.com/app/e2.js', 'https://example.com/app/plain-boom.js'],
  ]);
  assert.match(externalImporters.summary.errors[1].message, /imported by https:\/\/example\.com\/app\/e1\.js/);
  assert.match(externalImporters.summary.errors[2].message, /imported by https:\/\/example\.com\/app\/e2\.js/);
  assert.equal(externalImporters.summary.errors[2].message.includes('e1.js'), false);
  externalImporters.host.dispose();
});

test('standalone blocks after call or parenthesized statements hoist var bindings', async () => {
  const env = await runHtml(scriptForModule([
    "import { blockVar } from './call-block.js';",
    "import { blockVar2 } from './paren-block.js';",
    "import { bv2 } from './method-call-block.js';",
    "import { fromBlock2 } from './if-call-block.js';",
    "import { ok } from './call-block-regex.js';",
    "import { dw } from './do-while-block.js';",
    'window.__afterCallBlocks = { blockVar, blockVar2, bv2, fromBlock2, ok, dw };',
  ].join('\n')), {
    files: {
      'https://example.com/app/call-block.js': 'globalThis.__noop = () => {}; globalThis.__noop()\n{ var blockVar = 99; }\nexport { blockVar };',
      'https://example.com/app/paren-block.js': '(1 + 2)\n{ var blockVar2 = 77; }\nexport { blockVar2 };',
      'https://example.com/app/method-call-block.js': 'const o = { f() {} }; o.f()\n{ var bv2 = 6; }\nexport { bv2 };',
      'https://example.com/app/if-call-block.js': 'if (false) console.log(1)\n{ var fromBlock2 = 88; }\nexport { fromBlock2 };',
      'https://example.com/app/call-block-regex.js': 'globalThis.__noop2 = () => {}; globalThis.__noop2()\n{ }\n/export/.test("export");\nexport const ok = 1;',
      'https://example.com/app/do-while-block.js': 'do {} while (false)\n{ var dw = 5; }\nexport { dw };',
    },
  });
  assert.equal(env.summary.failed, 0);
  assert.equal(env.summary.executed, 1);
  assert.deepEqual(plain(env.win.__afterCallBlocks), {
    blockVar: 99, blockVar2: 77, bv2: 6, fromBlock2: 88, ok: 1, dw: 5,
  });
  env.host.dispose();
});

test('methods named after control keywords keep their local var bindings function-scoped', async () => {
  const env = await runHtml(scriptForModule([
    "import { res } from './obj-catch.js';",
    "import { result } from './obj-if.js';",
    "import { x } from './obj-switch.js';",
    "import { k as genK } from './obj-gen-if.js';",
    "import { k as asyncK } from './obj-async-switch.js';",
    "import { z as forZ } from './obj-for.js';",
    "import { z as whileZ } from './obj-while.js';",
    "import { z as withZ } from './obj-with.js';",
    "import { z as getterZ } from './obj-getter.js';",
    "import { z as setterZ } from './obj-setter.js';",
    "import { z as stringZ } from './obj-string-method.js';",
    "import { z as numberZ } from './obj-num-method.js';",
    "import { z as computedZ } from './obj-computed-method.js';",
    "import { z as classZ } from './class-if.js';",
    'window.__keywordMethods = {',
    '  res, result, x, genK, asyncK, forZ, whileZ, withZ,',
    '  getterZ, setterZ, stringZ, numberZ, computedZ, classZ,',
    '};',
  ].join('\n')), {
    files: {
      'https://example.com/app/other.js': 'export const x = 7;',
      'https://example.com/app/obj-catch.js': 'const o = { catch(e) { var res = 1; return res; } }; let res = 42; export { res };',
      'https://example.com/app/obj-if.js': 'const o = { if() { var result = 1; } }; let result = 2; export { result };',
      'https://example.com/app/obj-switch.js': "import { x } from './other.js'; const o = { switch() { var x = 1; } }; export { x };",
      'https://example.com/app/obj-gen-if.js': 'const obj = { *if() { var k = 1; } }; let k = 42; export { k };',
      'https://example.com/app/obj-async-switch.js': 'const obj = { async switch() { var k = 1; } }; let k = 42; export { k };',
      'https://example.com/app/obj-for.js': 'const o = { for() { var z = 1; } }; let z = 3; export { z };',
      'https://example.com/app/obj-while.js': 'const o = { while() { var z = 1; } }; let z = 3; export { z };',
      'https://example.com/app/obj-with.js': 'const o = { with() { var z = 1; } }; let z = 3; export { z };',
      'https://example.com/app/obj-getter.js': 'const o = { get m() { var z = 1; return 2; } }; let z = 3; export { z };',
      'https://example.com/app/obj-setter.js': 'const o = { set m(v) { var z = 1; } }; let z = 3; export { z };',
      'https://example.com/app/obj-string-method.js': 'const o = { "if"() { var z = 1; } }; let z = 3; export { z };',
      'https://example.com/app/obj-num-method.js': 'const o = { 7() { var z = 1; } }; let z = 3; export { z };',
      'https://example.com/app/obj-computed-method.js': 'const o = { ["if"]() { var z = 1; } }; let z = 3; export { z };',
      'https://example.com/app/class-if.js': 'class C { if() { var z = 1; } catch() { var w = 1; } } let z = 3; export { z };',
    },
  });
  assert.equal(env.summary.failed, 0);
  assert.equal(env.summary.executed, 1);
  assert.deepEqual(plain(env.win.__keywordMethods), {
    res: 42, result: 2, x: 7, genK: 42, asyncK: 42, forZ: 3, whileZ: 3, withZ: 3,
    getterZ: 3, setterZ: 3, stringZ: 3, numberZ: 3, computedZ: 3, classZ: 3,
  });
  env.host.dispose();

  for (const src of [
    'const o = { if() { var localOnly = 123; } }; export { localOnly };',
    'class C { catch() { var only = 1; } } export { only };',
    'const o = { *if() { var localOnly = 1; } }; export { localOnly };',
    'const o = { async switch() { var localOnly = 1; } }; export { localOnly };',
    'const o = { get if() { var localOnly = 1; return 1; } }; export { localOnly };',
    'const o = { set if(v) { var localOnly = v; } }; export { localOnly };',
    'const o = { [name]() { var localOnly = 1; } }; export { localOnly };',
    'const o = { "if"() { var localOnly = 1; } }; export { localOnly };',
  ]) {
    const err = moduleError(
      () => transformModuleSource(src, { url: BASE }),
      MODULE_ERROR_CODES.SYNTAX,
      /Export '(localOnly|only)' is not defined in module/,
    );
    assert.equal(err.moduleUrl, BASE);
  }

  const rejected = await runHtml(scriptForModule(
    'window.__ranKeywordMethod = true; const o = { if() { var localOnly = 123; } }; export { localOnly };',
  ), { files: {} });
  assert.equal(rejected.summary.failed, 1);
  assert.equal(rejected.summary.executed, 0);
  assert.equal(rejected.summary.errors[0].phase, 'module-syntax');
  assert.equal(rejected.summary.errors[0].code, 'MODULE_SYNTAX_ERROR');
  assert.equal(rejected.calls.length, 0);
  assert.equal(rejected.win.__ranKeywordMethod, undefined);
  rejected.host.dispose();
});

test('cached failures reached from a direct module src entry keep classic evaluation errors', async () => {
  const specs = [
    {
      name: 'plain-boom.js',
      counter: '__pb',
      message: 'plain boom',
      source: 'window.__pb = (window.__pb || 0) + 1; throw new Error("plain boom");',
    },
    {
      name: 'm-boom.js',
      counter: '__m',
      message: 'm boom',
      source: 'window.__m = (window.__m || 0) + 1; throw new Error("m boom");',
    },
  ];
  for (const spec of specs) {
    const targetUrl = `https://example.com/app/${spec.name}`;
    const e1Url = 'https://example.com/app/e1.js';
    const e2Url = 'https://example.com/app/e2.js';
    const files = {
      [targetUrl]: spec.source,
      [e1Url]: `import './${spec.name}';`,
      [e2Url]: `import './${spec.name}';`,
    };

    const inlineFirst = await runHtml([
      '<html><body>',
      scriptForModule(`import './${spec.name}';`),
      `<script type="module" src="${spec.name}"></script>`,
      '<script type="module" src="e2.js"></script>',
      '</body></html>',
    ].join(''), { files });
    assert.equal(inlineFirst.summary.failed, 3);
    assert.equal(inlineFirst.summary.executed, 0);
    assert.equal(inlineFirst.win[spec.counter], 1);
    assert.equal(inlineFirst.calls.length, 1);
    assert.equal(inlineFirst.loaded.filter((l) => l.url === targetUrl).length, 1);
    assert.deepEqual(inlineFirst.summary.errors.map((e) => [e.phase, e.code, e.moduleUrl, e.importerUrl, e.filename]), [
      ['module-evaluate', 'MODULE_EVALUATE_ERROR', targetUrl, BASE, targetUrl],
      ['evaluate', 'SCRIPT_EVALUATION_ERROR', undefined, undefined, targetUrl],
      ['module-evaluate', 'MODULE_EVALUATE_ERROR', targetUrl, e2Url, targetUrl],
    ]);
    assert.match(inlineFirst.summary.errors[0].message, new RegExp(`imported by ${BASE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} failed to evaluate: ${spec.message}`));
    assert.equal(inlineFirst.summary.errors[1].message, spec.message);
    assert.match(inlineFirst.summary.errors[2].message, /imported by https:\/\/example\.com\/app\/e2\.js failed to evaluate:/);
    assert.equal(inlineFirst.summary.errors[2].message.includes('index.html'), false);
    inlineFirst.host.dispose();

    const externalFirst = await runHtml([
      '<html><body>',
      '<script type="module" src="e1.js"></script>',
      `<script type="module" src="${spec.name}"></script>`,
      scriptForModule(`import './${spec.name}';`),
      '</body></html>',
    ].join(''), { files });
    assert.equal(externalFirst.summary.failed, 3);
    assert.equal(externalFirst.summary.executed, 0);
    assert.equal(externalFirst.win[spec.counter], 1);
    assert.equal(externalFirst.calls.length, 1);
    assert.equal(externalFirst.loaded.filter((l) => l.url === targetUrl).length, 1);
    assert.deepEqual(externalFirst.summary.errors.map((e) => [e.phase, e.code, e.moduleUrl, e.importerUrl, e.filename]), [
      ['module-evaluate', 'MODULE_EVALUATE_ERROR', targetUrl, e1Url, targetUrl],
      ['evaluate', 'SCRIPT_EVALUATION_ERROR', undefined, undefined, targetUrl],
      ['module-evaluate', 'MODULE_EVALUATE_ERROR', targetUrl, BASE, targetUrl],
    ]);
    assert.match(externalFirst.summary.errors[0].message, /imported by https:\/\/example\.com\/app\/e1\.js failed to evaluate:/);
    assert.equal(externalFirst.summary.errors[1].message, spec.message);
    assert.match(externalFirst.summary.errors[2].message, /imported by https:\/\/example\.com\/app\/index\.html failed to evaluate:/);
    assert.equal(externalFirst.summary.errors[2].message.includes('e1.js'), false);
    externalFirst.host.dispose();
  }
});

test('template literals are tokenized as expressions for export default and template initializers', async () => {
  const env = await runHtml(scriptForModule([
    "import defHello from './tpl-default.js';",
    "import { after as afterFn } from './tpl-default-follow.js';",
    "import defHi, { Foo } from './tpl-class-follow.js';",
    "import interpDef from './tpl-interp.js';",
    "import { v, after } from './tpl-const.js';",
    "import { after as localAfter } from './tpl-local.js';",
    "import { tpl as escaped } from './tpl-escaped.js';",
    "import { nested } from './tpl-nested.js';",
    "import { meta } from './tpl-meta.js';",
    "import defDef, { ok } from './tpl-default-export.js';",
    'window.__templates = {',
    '  defHello, afterType: typeof afterFn, afterName: afterFn.name, afterValue: afterFn(),',
    '  defHi, fooType: typeof Foo, fooName: Foo.name,',
    '  interpDef, v, after, localAfter, escaped, nested, meta, defDef, ok,',
    '};',
  ].join('\n')), {
    files: {
      'https://example.com/app/tpl-default.js': 'export default `hello`;',
      'https://example.com/app/tpl-default-follow.js': 'export default `hello`\nfunction after() { return 1; }\nexport { after };',
      'https://example.com/app/tpl-class-follow.js': 'export default `hi`\nclass Foo {}\nexport { Foo };',
      'https://example.com/app/tpl-interp.js': 'export default `he${function () { return 4; }()}llo`;',
      'https://example.com/app/tpl-const.js': 'export const v = `hello`\nexport const after = 1;',
      'https://example.com/app/tpl-local.js': 'const v = `hi`\nconst after = 2;\nexport { after };',
      'https://example.com/app/tpl-escaped.js': 'const t = `a\\`b\\${c}`;\nexport const tpl = t;',
      'https://example.com/app/tpl-nested.js': 'const t = `a${`b${1}`}`;\nexport const nested = t;',
      'https://example.com/app/tpl-meta.js': 'export const meta = `url: ${import.meta.url}`;',
      'https://example.com/app/tpl-default-export.js': 'export default `def`\nexport const ok = 1;',
    },
  });
  assert.equal(env.summary.failed, 0);
  assert.equal(env.summary.executed, 1);
  assert.deepEqual(plain(env.win.__templates), {
    defHello: 'hello',
    afterType: 'function',
    afterName: 'after',
    afterValue: 1,
    defHi: 'hi',
    fooType: 'function',
    fooName: 'Foo',
    interpDef: 'he4llo',
    v: 'hello',
    after: 1,
    localAfter: 2,
    escaped: 'a`b${c}',
    nested: 'ab1',
    meta: 'url: https://example.com/app/tpl-meta.js',
    defDef: 'def',
    ok: 1,
  });
  env.host.dispose();

  const defOut = transformModuleSource('export default `hello`;', { url: BASE });
  assert.equal(defOut.passthrough, false);
  assert.equal(defOut.code.includes('export default'), false);
  assert.match(defOut.code, /const __airDefault = `hello`;/);
  assert.deepEqual(defOut.exportNames, ['default']);

  const constOut = transformModuleSource('export const v = `hello`\nexport const after = 1;', { url: BASE });
  assert.equal(constOut.code.includes('export const'), false);
  assert.equal(constOut.code.includes('const v = `hello`'), true);
  assert.equal(constOut.code.includes('const after = 1;'), true);
  assert.deepEqual(constOut.exportNames, ['v', 'after']);

  const interpOut = transformModuleSource('export default `he${function () { return 4; }()}llo`;', { url: BASE });
  assert.equal(interpOut.code.includes('const __airDefault = `he${function () { return 4; }()}llo`;'), true);
  assert.equal(interpOut.code.includes('__airDefault ('), false);
  assert.deepEqual(interpOut.exportNames, ['default']);
});

test('unterminated template literals fail as MODULE_SYNTAX_ERROR before evaluation', async () => {
  const direct = moduleError(
    () => transformModuleSource('export const s = `oops', { url: BASE }),
    MODULE_ERROR_CODES.SYNTAX,
    /unterminated template literal/,
  );
  assert.equal(direct.moduleUrl, BASE);
  assert.equal(direct.line, 1);
  moduleError(
    () => transformModuleSource('const s = `oops', { url: BASE }),
    MODULE_ERROR_CODES.SYNTAX,
    /unterminated template literal/,
  );
  moduleError(
    () => transformModuleSource('export const s = `a${1', { url: BASE }),
    MODULE_ERROR_CODES.SYNTAX,
    /unterminated template literal/,
  );

  const env = await runHtml(scriptForModule('window.__ranUnterminated = true; export const s = `oops'), { files: {} });
  assert.equal(env.summary.failed, 1);
  assert.equal(env.summary.executed, 0);
  assert.equal(env.summary.errors[0].phase, 'module-syntax');
  assert.equal(env.summary.errors[0].code, 'MODULE_SYNTAX_ERROR');
  assert.match(env.summary.errors[0].message, /unterminated template literal/);
  assert.equal(env.calls.length, 0);
  assert.equal(env.win.__ranUnterminated, undefined);
  env.host.dispose();
});

test('block statements after line breaks following complete expressions stay blocks for regex lexing', async () => {
  const env = await runHtml(scriptForModule([
    "import { ok1 } from './x-block.js';",
    "import { retValue } from './return-block.js';",
    "import { breakOk } from './break-block.js';",
    "import { hit, ok2 } from './x-block-regex.js';",
    "import { tplValue } from './template-block.js';",
    "import { arrValue } from './array-block.js';",
    "import { strValue } from './string-block.js';",
    "import { numValue } from './number-block.js';",
    "import { reValue } from './regex-block.js';",
    "import { incValue } from './postfix-block.js';",
    'window.__blockInfo = { ok1, retValue, breakOk, hit, ok2, tplValue, arrValue, strValue, numValue, reValue, incValue };',
  ].join('\n')), {
    files: {
      'https://example.com/app/x-block.js': 'let x = 1;\nx\n{\n  if (1) window.__blk1 = /import("x")/.source;\n}\nexport const ok1 = 1;',
      'https://example.com/app/return-block.js': 'function f(c) { if (c) return\n{ if (1) window.__blk2 = /import("x")/.source; }\nreturn 2; }\nexport const retValue = f(false);',
      'https://example.com/app/break-block.js': 'lbl: for (let i = 0; i < 1; i++) { if (i > 5) break lbl\n{ if (1) window.__blk3 = /import("x")/.source; } }\nexport const breakOk = true;',
      'https://example.com/app/x-block-regex.js': 'const x = 1;\nx\n{ let a = 1; }\n/export/.source && (window.__blk10 = true);\nexport const hit = true;\nexport const ok2 = 1;',
      'https://example.com/app/template-block.js': 'const t = `t`\n{ if (1) window.__blk4 = /import("x")/.source; }\nexport const tplValue = t;',
      'https://example.com/app/array-block.js': 'const a = [1]\n{ if (1) window.__blk5 = /import("x")/.source; }\nexport const arrValue = a[0];',
      'https://example.com/app/string-block.js': 'const s = "s"\n{ if (1) window.__blk6 = /import("x")/.source; }\nexport const strValue = s;',
      'https://example.com/app/number-block.js': 'let n = 5\nn\n{ if (1) window.__blk7 = /import("x")/.source; }\nexport const numValue = n;',
      'https://example.com/app/regex-block.js': 'const r = /a/\n{ if (1) window.__blk8 = /import("x")/.source; }\nexport const reValue = r.source;',
      'https://example.com/app/postfix-block.js': 'let c = 0; c++\n{ if (1) window.__blk9 = /import("x")/.source; }\nexport const incValue = c;',
    },
  });
  assert.equal(env.summary.failed, 0);
  assert.equal(env.summary.executed, 1);
  assert.deepEqual(plain(env.win.__blockInfo), {
    ok1: 1,
    retValue: 2,
    breakOk: true,
    hit: true,
    ok2: 1,
    tplValue: 't',
    arrValue: 1,
    strValue: 's',
    numValue: 5,
    reValue: 'a',
    incValue: 1,
  });
  for (let i = 1; i <= 9; i += 1) {
    assert.equal(env.win[`__blk${i}`], 'import("x")', `block regex probe ${i} should execute`);
  }
  assert.equal(env.win.__blk10, true);
  env.host.dispose();
});

test('object literal continuations across line breaks stay objects while identifiers become blocks', async () => {
  const env = await runHtml(scriptForModule([
    "import defaultObj from './default-object.js';",
    "import { typeofValue } from './typeof-object.js';",
    "import { assignedValue } from './assign-object.js';",
    "import { ofCaughtValue } from './of-header.js';",
    "import { inProp } from './prop-block.js';",
    "import { ofVar } from './of-var.js';",
    "import { nestedValue } from './colon-object.js';",
    'window.__objectInfo = { defaultObj, typeofValue, assignedValue, ofCaughtValue, inProp, ofVar, nestedValue };',
  ].join('\n')), {
    files: {
      'https://example.com/app/default-object.js': 'export default\n{ a: 1 };',
      'https://example.com/app/typeof-object.js': 'const t = typeof\n{};\nexport const typeofValue = t;',
      'https://example.com/app/assign-object.js': 'const x =\n{ a: 2 };\nexport const assignedValue = x.a;',
      'https://example.com/app/of-header.js': 'let caught = false;\ntry { for (const x of\n{}) {} } catch (err) { caught = err instanceof TypeError; }\nexport const ofCaughtValue = caught;',
      'https://example.com/app/prop-block.js': 'const o = { in: 1 };\no.in\n{ if (1) window.__objBlk = /import("x")/.source; }\nexport const inProp = o.in;',
      'https://example.com/app/of-var.js': 'let of = 1;\nof\n{ if (1) window.__objBlk2 = /import("x")/.source; }\nexport const ofVar = of;',
      'https://example.com/app/colon-object.js': 'const o = { a:\n{ b: 4 } };\nexport const nestedValue = o.a.b;',
    },
  });
  assert.equal(env.summary.failed, 0);
  assert.equal(env.summary.executed, 1);
  assert.deepEqual(plain(env.win.__objectInfo), {
    defaultObj: { a: 1 },
    typeofValue: 'object',
    assignedValue: 2,
    ofCaughtValue: true,
    inProp: 1,
    ofVar: 1,
    nestedValue: 4,
  });
  assert.equal(env.win.__objBlk, 'import("x")');
  assert.equal(env.win.__objBlk2, 'import("x")');
  moduleError(
    () => transformModuleSource('for (const x of\n{ m() { var local = 1; } }) {}\nexport { local };', { url: BASE }),
    MODULE_ERROR_CODES.SYNTAX,
    /Export 'local' is not defined in module/,
  );
  env.host.dispose();
});

test('cached module source load failures keep per-entry attribution and are fetched once', async () => {
  const e1Url = 'https://example.com/app/e1.js';
  const e2Url = 'https://example.com/app/e2.js';
  const missingUrl = 'https://example.com/app/missing.js';
  const files = {
    [e1Url]: "import './missing.js';",
    [e2Url]: "import './missing.js';",
  };

  const importersFirst = await runHtml([
    '<html><body>',
    '<script type="module" src="e1.js"></script>',
    '<script type="module" src="e2.js"></script>',
    '<script type="module" src="missing.js"></script>',
    '</body></html>',
  ].join(''), { files });
  assert.equal(importersFirst.summary.failed, 3);
  assert.equal(importersFirst.summary.executed, 0);
  assert.equal(importersFirst.loaded.filter((l) => l.url === missingUrl).length, 1);
  assert.equal(importersFirst.calls.length, 0);
  assert.deepEqual(importersFirst.summary.errors.map((e) => [e.phase, e.code, e.moduleUrl, e.importerUrl, e.filename, e.src]), [
    ['module-load', 'MODULE_LOAD_ERROR', missingUrl, e1Url, missingUrl, e1Url],
    ['module-load', 'MODULE_LOAD_ERROR', missingUrl, e2Url, missingUrl, e2Url],
    ['load', 'SCRIPT_LOAD_ERROR', undefined, undefined, missingUrl, missingUrl],
  ]);
  assert.match(importersFirst.summary.errors[0].message, /^Module import "\.\/missing\.js" \(https:\/\/example\.com\/app\/missing\.js\) imported by https:\/\/example\.com\/app\/e1\.js failed to load: 404 not found/);
  assert.match(importersFirst.summary.errors[1].message, /imported by https:\/\/example\.com\/app\/e2\.js failed to load: 404 not found/);
  assert.equal(importersFirst.summary.errors[1].message.includes(e1Url), false);
  assert.equal(importersFirst.summary.errors[2].message, `Script load failed for ${missingUrl}: 404 not found: ${missingUrl}`);
  assert.deepEqual(importersFirst.summary.entries.map((e) => e.status), ['failed', 'failed', 'failed']);
  importersFirst.host.dispose();

  const directFirst = await runHtml([
    '<html><body>',
    '<script type="module" src="missing.js"></script>',
    '<script type="module" src="e1.js"></script>',
    '<script type="module" src="missing.js"></script>',
    '<script type="module" src="e2.js"></script>',
    '</body></html>',
  ].join(''), { files });
  assert.equal(directFirst.summary.failed, 4);
  assert.equal(directFirst.summary.executed, 0);
  assert.equal(directFirst.loaded.filter((l) => l.url === missingUrl).length, 1);
  assert.equal(directFirst.calls.length, 0);
  assert.deepEqual(directFirst.summary.errors.map((e) => [e.phase, e.code, e.moduleUrl, e.importerUrl, e.filename]), [
    ['load', 'SCRIPT_LOAD_ERROR', undefined, undefined, missingUrl],
    ['module-load', 'MODULE_LOAD_ERROR', missingUrl, e1Url, missingUrl],
    ['load', 'SCRIPT_LOAD_ERROR', undefined, undefined, missingUrl],
    ['module-load', 'MODULE_LOAD_ERROR', missingUrl, e2Url, missingUrl],
  ]);
  assert.equal(directFirst.summary.errors[0].message, `Script load failed for ${missingUrl}: 404 not found: ${missingUrl}`);
  assert.equal(directFirst.summary.errors[2].message, directFirst.summary.errors[0].message);
  assert.match(directFirst.summary.errors[1].message, /imported by https:\/\/example\.com\/app\/e1\.js failed to load: 404 not found/);
  assert.equal(directFirst.summary.errors[1].message.includes('index.html'), false);
  assert.match(directFirst.summary.errors[3].message, /imported by https:\/\/example\.com\/app\/e2\.js failed to load: 404 not found/);
  assert.equal(directFirst.summary.errors[3].message.includes(e1Url), false);
  directFirst.host.dispose();

  const responseFail = await runHtml([
    '<html><body>',
    '<script type="module" src="missing.js"></script>',
    '<script type="module" src="e1.js"></script>',
    '</body></html>',
  ].join(''), {
    files: {
      ...files,
      [missingUrl]: () => ({ ok: false, status: 404, text: async () => '' }),
    },
  });
  assert.equal(responseFail.summary.failed, 2);
  assert.equal(responseFail.summary.executed, 0);
  assert.equal(responseFail.loaded.filter((l) => l.url === missingUrl).length, 1);
  assert.equal(responseFail.calls.length, 0);
  assert.deepEqual(responseFail.summary.errors.map((e) => [e.phase, e.code, e.moduleUrl, e.importerUrl, e.filename]), [
    ['load', 'SCRIPT_LOAD_ERROR', undefined, undefined, missingUrl],
    ['module-load', 'MODULE_LOAD_ERROR', missingUrl, e1Url, missingUrl],
  ]);
  assert.match(responseFail.summary.errors[0].message, /Script load failed for https:\/\/example\.com\/app\/missing\.js: fetch failed \(404\)/);
  assert.match(responseFail.summary.errors[1].message, /imported by https:\/\/example\.com\/app\/e1\.js failed to load: fetch failed \(404\)/);
  responseFail.host.dispose();
});

function nativeCheck(source) {
  const script = [
    'const src = process.argv[1];',
    'try {',
    '  const m = new (require("node:vm").SourceTextModule)(src);',
    '  const dep = new (require("node:vm").SourceTextModule)("export const a = 5; export const ok = 6; export default 7;");',
    '  m.link(() => dep).then(() => m.evaluate()).then(() => {',
    '    process.stdout.write("ok:" + JSON.stringify(Object.keys(m.namespace).sort()));',
    '  }).catch((err) => {',
    '    process.stdout.write("err:" + String(err && err.message).split("\\n")[0]);',
    '  });',
    '} catch (err) {',
    '  process.stdout.write("err:" + String(err && err.message).split("\\n")[0]);',
    '}',
  ].join('\n');
  try {
    const out = execFileSync(
      process.execPath,
      ['--experimental-vm-modules', '-e', script, '--', source],
      { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return out;
  } catch (err) {
    return `exit:${err.status}`;
  }
}

test('regex literals on a new line after unterminated import/export declarations and break/continue/debugger keep native meaning', async () => {
  const sideUrl = 'https://example.com/app/side.js';
  const sideSource = [
    'export const a = 5;',
    'export const ok = 6;',
    'export default 7;',
    'window.__sideRan = (window.__sideRan || 0) + 1;',
  ].join('\n');
  const probes = [
    '/export/.test("export")',
    '/import("x")/.test("x")',
    "/don't/",
    '/export const fake = 99/.test("x")',
    '/export default 123/.test("x")',
    '/re/.source',
  ];
  const unterminatedForms = [
    ['side-effect import', 'import "./side.js"'],
    ['default import', 'import d from "./side.js"'],
    ['named import', 'import { a } from "./side.js"'],
    ['namespace import', 'import * as ns from "./side.js"'],
    ['default+named import', 'import d, { a } from "./side.js"'],
    ['local export clause', 'const a = 5;\nexport { a }'],
    ['re-export clause', 'export { a } from "./side.js"'],
    ['export star', 'export * from "./side.js"'],
    ['export namespace', 'export * as ns from "./side.js"'],
  ];
  const importLabels = new Set([
    'side-effect import', 'default import', 'named import', 'namespace import', 'default+named import',
  ]);
  const cases = [];
  for (const [label, head] of unterminatedForms) {
    for (let pi = 0; pi < probes.length; pi += 1) {
      const probe = probes[pi];
      let tail = '';
      if (importLabels.has(label) || label === 'local export clause' || label === 'export star') {
        tail = '\nexport const ok = 1;';
      }
      cases.push({ id: `${label} probe ${pi}`, label, probe, pi, source: `${head}\n${probe};${tail}` });
    }
  }
  const statementForms = [
    ['break with label', 'let hit = false;\nouter: for (let i = 0; i < 1; i += 1) { break outer', ' }'],
    ['break without label', 'let hit = false;\nfor (let i = 0; i < 1; i += 1) { break', ' }'],
    ['continue with label', 'let hit = false;\nouter: for (let i = 0; i < 1; i += 1) { continue outer', ' }'],
    ['continue without label', 'let hit = false;\nfor (let i = 0; i < 1; i += 1) { continue', ' }'],
    ['debugger', 'debugger', ''],
  ];
  for (const [label, head, suffix] of statementForms) {
    for (let pi = 0; pi < probes.length; pi += 1) {
      const probe = probes[pi];
      cases.push({ id: `${label} probe ${pi}`, label, probe, pi, source: `${head}\n${probe};${suffix}\nexport const ok = 1;` });
    }
  }

  const transformed = cases.map((entry) => {
    let keys = null;
    let error = null;
    try {
      const result = transformModuleSource(entry.source, { url: BASE });
      keys = result.exportNames.slice().sort();
    } catch (err) {
      error = err;
    }
    return { ...entry, keys, error };
  });
  for (const entry of transformed) {
    const native = nativeCheck(entry.source);
    assert.ok(native.startsWith('ok:'), `${entry.id}: native ESM rejected the case (${native})`);
    const nativeKeys = JSON.parse(native.slice(3));
    assert.equal(entry.error, null, `${entry.id}: host transform failed (${entry.error && entry.error.message})`);
    if (entry.label === 'export star') {
      const localKeys = entry.keys.filter((name) => nativeKeys.includes(name)).sort();
      assert.deepEqual(localKeys, entry.keys.slice().sort(), `${entry.id}: host local export names diverge from native`);
      assert.deepEqual(entry.keys, ['ok'], `${entry.id}: star re-export contributes no static names in the host`);
    } else {
      assert.deepEqual(entry.keys, nativeKeys, `${entry.id}: host export names diverge from native`);
    }
  }

  const runtimeProbeValues = {
    0: [true],
    1: [false],
    2: ["don't"],
    3: [false],
    4: [false],
    5: ['re'],
  };
  for (const entry of transformed) {
    if (!importLabels.has(entry.label)) continue;
    const lines = entry.source.split('\n');
    const probeExpr = entry.probe === "/don't/" ? `(${entry.probe}).source` : entry.probe;
    lines[1] = `window.__hits.push(${probeExpr});`;
    lines.splice(1, 0, 'window.__hits = [];');
    const runtimeSource = lines.join('\n');
    const env = await runHtml(scriptForModule(runtimeSource), { files: { [sideUrl]: sideSource } });
    assert.equal(env.summary.failed, 0, `${entry.id} runtime failed: ${JSON.stringify(env.summary.errors)}`);
    assert.deepEqual(plain(env.win.__hits), runtimeProbeValues[entry.pi], `${entry.id}: probe value`);
    env.host.dispose();
  }

  const namespaceCases = [
    {
      id: 'side-effect import /export/',
      source: 'import "./side.js"\n/export/.test("export");\nexport const ok = 1;',
      expectedKeys: ['ok'],
    },
    {
      id: 'side-effect import fake export regex',
      source: 'import "./side.js"\n/export const fake = 99/.test("x");\nexport const ok = 1;',
      expectedKeys: ['ok'],
    },
    {
      id: 'side-effect import default regex',
      source: 'import "./side.js"\n/export default 123/.test("x");\nexport const ok = 1;',
      expectedKeys: ['ok'],
    },
    {
      id: 'local export clause /export/',
      source: 'const a = 5;\nexport { a }\n/export/.test("export");\nexport const ok = 1;',
      expectedKeys: ['a', 'ok'],
    },
    {
      id: 're-export clause /export/',
      source: 'export { a } from "./side.js"\n/export/.test("export");',
      expectedKeys: ['a'],
    },
  ];
  for (const entry of namespaceCases) {
    const importer = [
      "import * as ns from './probe.js';",
      'window.__keys = Object.keys(ns);',
      'window.__ok = ns.ok;',
    ].join('\n');
    const env = await runHtml(scriptForModule(importer), {
      files: {
        [sideUrl]: sideSource,
        'https://example.com/app/probe.js': entry.source,
      },
    });
    assert.equal(env.summary.failed, 0, `${entry.id} namespace run failed: ${JSON.stringify(env.summary.errors)}`);
    assert.deepEqual(plain(env.win.__keys), entry.expectedKeys.slice().sort(), `${entry.id}: namespace keys`);
    if (entry.expectedKeys.includes('ok')) {
      assert.equal(env.win.__ok, 1, `${entry.id}: ok value`);
    }
    env.host.dispose();
  }

  const divisionSources = [
    'export const v = 8\n/ 2;',
    'export const v = (8)\n/ 2;',
  ];
  for (const source of divisionSources) {
    const native = nativeCheck(source);
    assert.ok(native.startsWith('ok:'), `division case native rejected (${native})`);
    const result = transformModuleSource(source, { url: BASE });
    assert.equal(result.passthrough, false);
    const env = await runHtml(scriptForModule(source), { files: {} });
    assert.equal(env.summary.failed, 0, `division case failed: ${JSON.stringify(env.summary.errors)}`);
    env.host.dispose();
  }
  const divValue = await runHtml(scriptForModule('export const v = 8\n/ 2;\nwindow.__divValue = v;'), { files: {} });
  assert.equal(divValue.summary.failed, 0);
  assert.equal(divValue.win.__divValue, 4);
  divValue.host.dispose();
});
