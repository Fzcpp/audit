import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import {
  MODULE_ERROR_CODES,
  transformModuleSource,
} from '../../src/air-webhost/modules.mjs';
import { detectModuleImportsExports } from '../../src/air-webhost/scripts.mjs';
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
    calls.push({ code, meta: meta ? { ...meta } : null });
    return vm.runInContext(code, context, { filename: meta && meta.moduleUrl ? meta.moduleUrl : undefined });
  };
  const loaded = [];
  const files = options.files || {};
  function loadBytes(url, meta) {
    loaded.push({ url, meta: meta ? { ...meta } : null });
    if (Object.prototype.hasOwnProperty.call(files, url)) {
      const value = files[url];
      return Promise.resolve(typeof value === 'function' ? value(url, meta) : value);
    }
    const err = new Error(`404 not found: ${url}`);
    err.status = 404;
    return Promise.reject(err);
  }
  return { doc, host, win: host.window, calls, evaluator, loaded, files, loadBytes };
}

async function runHtml(html, options = {}) {
  const env = setupHost(html, options);
  const runOptions = { evaluator: env.evaluator, loadBytes: env.loadBytes };
  if (Object.prototype.hasOwnProperty.call(options, 'allowDynamicImport')) {
    runOptions.allowDynamicImport = options.allowDynamicImport;
  }
  if (options.stopOnError === true) runOptions.stopOnError = true;
  const summary = await env.host.runScripts(runOptions);
  return { ...env, summary };
}

function scriptForModule(source) {
  return `<script type="module">${source}</script>`;
}

// --- members named `import` must not be read as dynamic import() ---

test('methods and accessors named import are not rewritten as dynamic import', async () => {
  const shapes = [
    ['class C { import() { return 4; } } export const v = new C().import();', 4],
    ['class C { import(x) { return x + 1; } } export const v = new C().import(10);', 11],
    ['class C { static import() { return 5; } } export const v = C.import();', 5],
    ['const o = { import(x) { return x * 2; } }; export const v = o.import(21);', 42],
    ['const o = { get import() { return 9; } }; export const v = o.import;', 9],
    ['class C { #import() { return 3; } run() { return this.#import(); } } export const v = new C().run();', 3],
  ];
  for (const [src, expected] of shapes) {
    const out = transformModuleSource(src, { url: BASE });
    assert.equal(out.dynamicImportCount, 0, src);
    assert.equal(out.usesDynamicImport, false, src);
    assert.equal(out.code.includes('__airDynamicImport('), false, src);
    const env = await runHtml(scriptForModule(src), { files: {} });
    assert.equal(env.summary.failed, 0, src);
    assert.deepEqual(env.loaded, [], src);
    env.host.dispose();
    void expected;
  }

  const env = await runHtml(scriptForModule([
    'class C { import() { return 4; } }',
    'window.__v = new C().import();',
    'class D { get import() { return 9; } }',
    'window.__g = new D().import;',
    'export const done = true;',
  ].join('\n')), { files: {} });
  assert.equal(env.summary.failed, 0);
  assert.equal(env.win.__v, 4);
  assert.equal(env.win.__g, 9);
  env.host.dispose();

  const gen = transformModuleSource('class C { *import() { yield 1; } } export const v = 1;', { url: BASE });
  assert.equal(gen.dynamicImportCount, 0);
  const asyncM = transformModuleSource('class C { async import() { return 4; } } export const v = 1;', { url: BASE });
  assert.equal(asyncM.dynamicImportCount, 0);
});

test('detectModuleImportsExports ignores import-named members and private #import', () => {
  assert.equal(detectModuleImportsExports('class C { import() { return 1; } }'), null);
  assert.equal(detectModuleImportsExports('class C { #import() { return 1; } run() { return this.#import(); } }'), null);
  assert.equal(detectModuleImportsExports('const o = { import(x) { return x; } }; o.import(1);'), null);
  assert.equal(detectModuleImportsExports('const o = { get import() { return 9; } };'), null);
  assert.deepEqual(detectModuleImportsExports("window.__p = import('./x.js');"), { construct: 'import', detail: 'dynamic import' });
  assert.equal(transformModuleSource('class C { import() { return 4; } } window.__v = new C().import();', { url: BASE }).passthrough, true);
});

test('a real dynamic import still works beside an import-named method', async () => {
  const env = await runHtml(scriptForModule([
    'class C { import() { return 4; } }',
    'window.__m = new C().import();',
    "window.__p = import('./lazy.js');",
    'window.__p.then((ns) => { window.__lazy = ns.v; });',
    'export const done = true;',
  ].join('\n')), {
    files: { 'https://example.com/app/lazy.js': 'export const v = 77;' },
  });
  assert.equal(env.summary.failed, 0);
  assert.equal(env.win.__m, 4);
  try { await env.win.__p; } catch { /* captured below */ }
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(env.win.__lazy, 77);
  assert.deepEqual(env.loaded.map((l) => l.url), ['https://example.com/app/lazy.js']);
  env.host.dispose();
});

// --- private members, static blocks, optional catch, regex flags (verified) ---

test('private fields, methods, accessors and brand checks run through the transform', async () => {
  const env = await runHtml(scriptForModule([
    'class C {',
    '  #v = 3;',
    '  static #make() { return 7; }',
    '  static has(o) { return #v in o; }',
    '  static made = C.#make();',
    '  get v() { return this.#v; }',
    '  set v(n) { this.#v = n; }',
    '}',
    'const c = new C(); c.v = 5;',
    'window.__v = c.v;',
    'window.__m = C.made;',
    'window.__has = C.has(c) && !C.has({});',
    'export const done = true;',
  ].join('\n')), { files: {} });
  assert.equal(env.summary.failed, 0);
  assert.equal(env.win.__v, 5);
  assert.equal(env.win.__m, 7);
  assert.equal(env.win.__has, true);
  env.host.dispose();
});

test('static blocks scope var to the block and lex regexes', async () => {
  const env = await runHtml(scriptForModule([
    'var inner = 1;',
    'class C {',
    '  static { var inner = 4; C.ready = inner; C.re = /a{2}/; }',
    '  static getX() { return this.ready; }',
    '}',
    'window.__inner = inner;',
    'window.__ready = C.getX();',
    'window.__re = C.re.test("aa");',
    'export const done = true;',
  ].join('\n')), { files: {} });
  assert.equal(env.summary.failed, 0);
  assert.equal(env.win.__inner, 1);
  assert.equal(env.win.__ready, 4);
  assert.equal(env.win.__re, true);
  env.host.dispose();

  assert.throws(
    () => transformModuleSource('class C { static { var inner = 4; } } export { inner };', { url: BASE }),
    /Export 'inner' is not defined in module/,
  );
});

test('optional catch binding runs and does not break following regex lexing', async () => {
  const env = await runHtml(scriptForModule([
    'try { throw 5; } catch { window.__caught = "yes"; }',
    'try { throw "x"; } catch (e) { window.__bound = e; }',
    'const re = /x/; window.__re = re.test("x");',
    'function f() { try { return 8; } catch { return 0; } }',
    'window.__div = f() / 2;',
    'export const done = true;',
  ].join('\n')), { files: {} });
  assert.equal(env.summary.failed, 0);
  assert.equal(env.win.__caught, 'yes');
  assert.equal(env.win.__bound, 'x');
  assert.equal(env.win.__re, true);
  assert.equal(env.win.__div, 4);
  env.host.dispose();
});

test('regex flags d/gimsuvy survive the tokenizer and run natively', async () => {
  const env = await runHtml(scriptForModule([
    'const re = /(?<word>a+)/dgimsuy;',
    'const m = re.exec("aaa");',
    'window.__w = m.groups.word;',
    'window.__idx = m.indices.groups.word.join("-");',
    'const re2 = /[a-z]/v; window.__v = re2.test("b");',
    'export const done = true;',
  ].join('\n')), { files: {} });
  assert.equal(env.summary.failed, 0);
  assert.equal(env.win.__w, 'aaa');
  assert.equal(env.win.__idx, '0-3');
  assert.equal(env.win.__v, true);
  env.host.dispose();
});

// --- dynamic import robustness ---

test('dynamic import with a throwing specifier conversion rejects with MODULE_IMPORT_UNRESOLVED', async () => {
  const env = await runHtml(scriptForModule([
    'const spec = {};',
    'Object.defineProperty(spec, "toString", { get() { throw new Error("spec boom"); } });',
    'window.__p = import(spec);',
    "window.__p.then(() => { window.__r = 'ok'; }, (e) => { window.__r = e.name + '|' + e.code + '|' + e.message; });",
    'export const done = true;',
  ].join('\n')), { files: {} });
  assert.equal(env.summary.failed, 0);
  try { await env.win.__p; } catch { /* captured below */ }
  await Promise.resolve();
  assert.match(env.win.__r, /^Error\|MODULE_IMPORT_UNRESOLVED\|/);
  assert.match(env.win.__r, /spec boom/);
  assert.deepEqual(env.loaded, []);
  env.host.dispose();
});

test('module cache shares one fetch and one evaluation across static and dynamic entries', async () => {
  const env = await runHtml(scriptForModule([
    "import { v } from './dep.js';",
    "import * as nsStatic from './dep.js';",
    "window.__p = import('./dep.js');",
    'window.__p.then((ns) => { window.__same = ns === nsStatic; window.__dynV = ns.v; });',
    'export const vSeen = v;',
  ].join('\n')), {
    files: {
      'https://example.com/app/dep.js': 'window.__runs = (window.__runs || 0) + 1; export const v = 9;',
    },
  });
  assert.equal(env.summary.failed, 0);
  try { await env.win.__p; } catch { /* asserted below */ }
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(env.win.__runs, 1);
  assert.equal(env.win.__same, true);
  assert.equal(env.win.__dynV, 9);
  assert.deepEqual(env.loaded.map((l) => l.url), ['https://example.com/app/dep.js']);
  env.host.dispose();

  const failed = await runHtml([
    scriptForModule("import { v } from './bad.js'; window.__v = v;"),
    scriptForModule("window.__p = import('./bad.js'); window.__p.then(() => { window.__dyn = 'ok'; }, (e) => { window.__dyn = e.code; });"),
  ].join(''), {
    files: { 'https://example.com/app/bad.js': "throw new Error('bad boom'); export const v = 1;" },
  });
  assert.equal(failed.summary.failed, 1);
  assert.equal(failed.summary.errors[0].code, MODULE_ERROR_CODES.EVALUATE);
  try { await failed.win.__p; } catch { /* captured below */ }
  await Promise.resolve();
  assert.equal(failed.win.__dyn, MODULE_ERROR_CODES.EVALUATE);
  assert.deepEqual(failed.loaded.map((l) => l.url), ['https://example.com/app/bad.js']);
  failed.host.dispose();
});
