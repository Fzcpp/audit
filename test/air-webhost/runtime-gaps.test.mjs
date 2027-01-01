import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import {
  MODULE_ERROR_CODES,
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

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

async function runDynamic(expr, files) {
  const env = await runHtml(scriptForModule([
    `window.__p = (${expr});`,
    "window.__p.then((ns) => { window.__ok = ns; }, (e) => { window.__err = { code: e.code, name: e.constructor.name, specifier: e.specifier, message: e.message }; });",
  ].join('\n')), { files });
  try { await env.win.__p; } catch { /* captured below */ }
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  env.host.dispose();
  return env;
}

test('transform wraps top-level await modules async and reports usesTopLevelAwait', () => {
  const out = transformModuleSource('export const v = await Promise.resolve(3);', { url: BASE });
  assert.equal(out.passthrough, false);
  assert.equal(out.usesTopLevelAwait, true);
  assert.match(out.code, /^\(async function \(/);

  const plainModule = transformModuleSource('export const v = 3;', { url: BASE });
  assert.equal(plainModule.usesTopLevelAwait, false);
  assert.doesNotMatch(plainModule.code, /^\(async function \(/);

  const passthrough = transformModuleSource('const v = 1; window.__v = v;', { url: BASE });
  assert.equal(passthrough.passthrough, true);
  assert.equal(passthrough.usesTopLevelAwait, false);
});

test('transform does not treat nested, synchronous-function or class-field await as top-level', () => {
  const cases = [
    'export async function f() { return await Promise.resolve(1); }',
    'export const o = { async m() { return await Promise.resolve(1); } };',
    'function f() { await 1; } export const x = 1;',
    'class C { x = await 1; } export const y = 1;',
    'export async function f() { return class C { [await Promise.resolve("m")]() {} }; }',
  ];
  for (const src of cases) {
    const out = transformModuleSource(src, { url: BASE });
    assert.equal(out.usesTopLevelAwait, false, src);
  }
  const envCases = [
    'function f() { await 1; } export const x = 1; window.__ran = true;',
    'class C { x = await 1; } export const y = 1; window.__ran = true;',
  ];
  return (async () => {
    for (const src of envCases) {
      const env = await runHtml(scriptForModule(src), { files: {} });
      assert.equal(env.summary.failed, 1, src);
      assert.equal(env.win.__ran, undefined, src);
      env.host.dispose();
    }
  })();
});

test('top-level await in a computed class key is classified top-level and runs natively-valid code', async () => {
  const shapes = [
    'export class C { [await Promise.resolve("m")]() { return 1; } }',
    'const k = await Promise.resolve("m"); class C { [await Promise.resolve("x")]() {} }',
    'class C { m() {} [await Promise.resolve("x")]() {} y = 1; } export const z = 2;',
    'class C { m() {}\n[await Promise.resolve("x")]() {} } export const z = 2;',
    "class C { static [await Promise.resolve('x')]() {} } export const z = 2;",
    'class C { get [await Promise.resolve("x")]() { return 1; } } export const z = 2;',
    'class C { #p() {} [await Promise.resolve("x")]() {} } export const z = 2;',
    'const o = { class: 1 }; class C { [await Promise.resolve("x")]() {} } export const z = 2;',
  ];
  for (const src of shapes) {
    const out = transformModuleSource(src, { url: BASE });
    assert.equal(out.usesTopLevelAwait, true, src);
  }

  const env = await runHtml(scriptForModule([
    'export class C {',
    '  [await Promise.resolve("m")]() { return 42; }',
    '  s() { return 7; }',
    '}',
    'const c = new C();',
    'window.__v = c.m();',
    'window.__s = c.s();',
  ].join('\n')), { files: {} });
  assert.equal(env.summary.failed, 0);
  assert.equal(env.win.__v, 42);
  assert.equal(env.win.__s, 7);
  env.host.dispose();

  const afterField = await runHtml(scriptForModule([
    'class D {',
    '  y = 1;',
    '  [await Promise.resolve("n")]() { return 5; }',
    '}',
    'window.__w = new D().n();',
  ].join('\n')), { files: {} });
  assert.equal(afterField.summary.failed, 0);
  assert.equal(afterField.win.__w, 5);
  afterField.host.dispose();
});

test('top-level await detection stays blocked in nested contexts and linear on brace-free TLA-heavy sources', () => {
  const blocked = [
    'function f() { const g = async () => await Promise.resolve(1); return g; } export const x = 1;',
    'class C { static { await Promise.resolve(1); } } export const x = 1;',
    'function f() { const o2 = { [await Promise.resolve("k")]: 1 }; return o2; } export const x = 1;',
    'const o = { async m() { return await Promise.resolve(1); } }; o.m(); export const x = 1;',
  ];
  for (const src of blocked) {
    const out = transformModuleSource(src, { url: BASE });
    assert.equal(out.usesTopLevelAwait, false, src);
  }

  const cases = [
    'for await (const x of []) console.log(x); export const y = 1;',
    'const o = { [await Promise.resolve("k")]: 1 }; export const x = 1;',
    'const oo = { [await Promise.resolve("k")]: 1 }; function f() { return oo; } export const x = 1;',
    'export const v = `${await Promise.resolve(1)}`;',
    'window.__t = `value ${await Promise.resolve(1)}`; export const x = 1;',
  ];
  for (const src of cases) {
    const out = transformModuleSource(src, { url: BASE });
    assert.equal(out.usesTopLevelAwait, true, src);
  }

  const heavy = 'await Promise.resolve(1);\n'.repeat(8000);
  const started = Date.now();
  const heavyOut = transformModuleSource(`export const y = 1;\n${heavy}`, { url: BASE });
  const elapsed = Date.now() - started;
  assert.equal(heavyOut.usesTopLevelAwait, true);
  assert.ok(elapsed < 1500, `brace-free TLA-heavy transform took ${elapsed}ms`);
});

test('top-level await runs in entry and dependency modules in dependency order', async () => {
  const env = await runHtml([
    scriptForModule([
      "import { v } from './dep.js';",
      "window.__o.push('importer:' + v);",
      'export const done = v;',
    ].join('\n')),
    scriptForModule("window.__o.push('second-entry');"),
  ].join(''), {
    files: {
      'https://example.com/app/dep.js': [
        "window.__o = window.__o || [];",
        "window.__o.push('dep-start');",
        'await Promise.resolve();',
        'await Promise.resolve();',
        "window.__o.push('dep-end');",
        'export const v = 9;',
      ].join('\n'),
    },
  });
  assert.equal(env.summary.failed, 0);
  assert.deepEqual(Array.from(env.win.__o), ['dep-start', 'dep-end', 'importer:9', 'second-entry']);
  env.host.dispose();

  const entryOnly = await runHtml(scriptForModule('const v = await Promise.resolve(3); window.__v = v;'), { files: {} });
  assert.equal(entryOnly.summary.failed, 0);
  assert.equal(entryOnly.win.__v, 3);
  entryOnly.host.dispose();
});

test('top-level await supports for-await, computed keys, export default and dynamic import', async () => {
  const env = await runHtml([
    scriptForModule([
      'let s = 0;',
      'for await (const x of [Promise.resolve(1), Promise.resolve(2)]) s += x;',
      'window.__s = s;',
      'export const o = { [await Promise.resolve("k")]: 1 };',
      'window.__o = o;',
      "const ns = await import('./lazy.js');",
      'window.__viaDyn = (await ns.load()).v;',
    ].join('\n')),
  ].join(''), {
    files: {
      'https://example.com/app/lazy.js': 'export async function load() { return { v: 11 }; }',
      'https://example.com/app/def.js': 'export default await Promise.resolve(4);',
    },
  });
  assert.equal(env.summary.failed, 0);
  assert.equal(env.win.__s, 3);
  assert.deepEqual(plain(env.win.__o), { k: 1 });
  assert.equal(env.win.__viaDyn, 11);
  env.host.dispose();

  const defEnv = await runHtml(scriptForModule("import d from './def.js'; window.__d = d;"), {
    files: { 'https://example.com/app/def.js': 'export default await Promise.resolve(4);' },
  });
  assert.equal(defEnv.summary.failed, 0);
  assert.equal(defEnv.win.__d, 4);
  defEnv.host.dispose();
});

test('top-level await rejection keeps entry classic phase and dependency module phase', async () => {
  const entry = await runHtml(scriptForModule("await Promise.reject(new Error('tla entry boom'));"), { files: {} });
  assert.equal(entry.summary.failed, 1);
  assert.equal(entry.summary.errors[0].phase, 'evaluate');
  assert.equal(entry.summary.errors[0].code, 'SCRIPT_EVALUATION_ERROR');
  assert.match(entry.summary.errors[0].message, /tla entry boom/);
  entry.host.dispose();

  const dep = await runHtml(scriptForModule("import { v } from './dep.js'; window.__v = v;"), {
    files: { 'https://example.com/app/dep.js': "await Promise.reject(new Error('tla dep boom')); export const v = 1;" },
  });
  assert.equal(dep.summary.failed, 1);
  assert.equal(dep.summary.errors[0].phase, 'module-evaluate');
  assert.equal(dep.summary.errors[0].code, MODULE_ERROR_CODES.EVALUATE);
  assert.equal(dep.summary.errors[0].moduleUrl, 'https://example.com/app/dep.js');
  assert.match(dep.summary.errors[0].message, /tla dep boom/);
  assert.equal(dep.win.__v, undefined);
  dep.host.dispose();
});

test('passthrough dependency with top-level await settles before its importer runs', async () => {
  const env = await runHtml(scriptForModule("import './plain.js'; window.__o.push('importer');"), {
    files: {
      'https://example.com/app/plain.js': [
        "window.__o = window.__o || [];",
        "window.__o.push('plain-start');",
        'await Promise.resolve();',
        "window.__o.push('plain-end');",
      ].join('\n'),
    },
  });
  assert.equal(env.summary.failed, 0);
  assert.deepEqual(Array.from(env.win.__o), ['plain-start', 'plain-end', 'importer']);
  env.host.dispose();
});

test('empty import attribute clause is accepted and .json inference still applies', async () => {
  const out = transformModuleSource("import d from './d.json' with {};", { url: BASE });
  assert.equal(out.imports[0].attributeType, 'json');
  const outAssert = transformModuleSource("import d from './d.json' assert {};", { url: BASE });
  assert.equal(outAssert.imports[0].attributeType, 'json');
  const outJs = transformModuleSource("import d from './d.js' with {};", { url: BASE });
  assert.equal('attributeType' in outJs.imports[0], false);

  const env = await runHtml(scriptForModule("import d from './d.json' with {}; window.__d = d;"), {
    files: { 'https://example.com/app/d.json': '{"a":1}' },
  });
  assert.equal(env.summary.failed, 0);
  assert.deepEqual(plain(env.win.__d), { a: 1 });
  env.host.dispose();
});

test('dynamic import type json loads a non-.json target as JSON via with or assert', async () => {
  const viaWith = await runDynamic("import('./data.js', { with: { type: 'json' } })", {
    'https://example.com/app/data.js': '{"a":7}',
  });
  assert.equal(viaWith.summary.failed, 0);
  assert.equal(viaWith.win.__err, undefined);
  assert.deepEqual(plain(viaWith.win.__ok.default), { a: 7 });
  assert.deepEqual(plain(viaWith.win.__ok).a, 7);

  const viaAssert = await runDynamic("import('./data.js', { assert: { type: 'json' } })", {
    'https://example.com/app/data.js': '{"a":7}',
  });
  assert.equal(viaAssert.summary.failed, 0);
  assert.equal(viaAssert.win.__err, undefined);
  assert.deepEqual(plain(viaAssert.win.__ok.default), { a: 7 });

  const emptyWith = await runDynamic("import('./data.js', { with: {} })", {
    'https://example.com/app/data.js': 'export default 1;',
  });
  assert.equal(emptyWith.summary.failed, 0);
  assert.equal(emptyWith.win.__err, undefined);
  assert.equal(emptyWith.win.__ok.default, 1);
});

test('dynamic import rejects unsupported or malformed options with a TypeError before fetching', async () => {
  const cases = [
    ["import('./data.js', { with: { type: 'css' } })", 'not of type "css"'],
    ["import('./data.json', { with: { type: 'css' } })", 'not of type "css"'],
    ["import('./data.json', null)", 'must be an object'],
    ["import('./data.json', 42)", 'must be an object'],
    ["import('./data.json', { with: null })", "'with' option must be an object"],
    ["import('./data.json', { with: { type: 42 } })", 'must be a string'],
  ];
  for (const [expr, pattern] of cases) {
    const env = await runDynamic(expr, {
      'https://example.com/app/data.json': '{"a":7}',
      'https://example.com/app/data.js': 'export default 1;',
    });
    assert.equal(env.summary.failed, 0, expr);
    assert.equal(env.win.__ok, undefined, expr);
    assert.equal(env.win.__err.name, 'TypeError', expr);
    assert.equal(env.win.__err.code, MODULE_ERROR_CODES.SYNTAX, expr);
    assert.match(env.win.__err.message, new RegExp(pattern), expr);
    assert.deepEqual(env.loaded, [], expr);
  }
});

test('dynamic import validates options before resolving an unresolvable specifier', async () => {
  const bare = await runDynamic("import('bare-specifier', { with: { type: 'css' } })", {});
  assert.equal(bare.win.__ok, undefined);
  assert.equal(bare.win.__err.name, 'TypeError');
  assert.equal(bare.win.__err.code, MODULE_ERROR_CODES.SYNTAX);
  assert.match(bare.win.__err.message, /not of type "css"/);
  assert.deepEqual(bare.loaded, []);
  bare.host.dispose();

  const malformed = await runDynamic("import('bare-specifier', { with: { type: 42 } })", {});
  assert.equal(malformed.win.__ok, undefined);
  assert.equal(malformed.win.__err.name, 'TypeError');
  assert.equal(malformed.win.__err.code, MODULE_ERROR_CODES.SYNTAX);
  assert.match(malformed.win.__err.message, /must be a string/);
  assert.deepEqual(malformed.loaded, []);
  malformed.host.dispose();

  const resolution = await runDynamic("import('bare-specifier', { with: { type: 'json' } })", {});
  assert.equal(resolution.win.__ok, undefined);
  assert.equal(resolution.win.__err.code, MODULE_ERROR_CODES.RESOLVE);
  assert.deepEqual(resolution.loaded, []);
  resolution.host.dispose();
});

test('JSON modules preserve __proto__ keys as own properties without polluting prototypes', async () => {
  const env = await runHtml(scriptForModule([
    "import d, { a } from './p.json';",
    "import { '__proto__' as protoVal } from './p.json';",
    'window.__d = d;',
    'window.__a = a;',
    'window.__protoVal = protoVal;',
    'window.__keys = Object.keys(d);',
    "window.__protoOwn = Object.prototype.hasOwnProperty.call(d, '__proto__');",
  ].join('\n')), {
    files: {
      'https://example.com/app/p.json': '{"__proto__":{"polluted":true},"a":1,"nested":{"__proto__":{"polluted":true}}}',
    },
  });
  assert.equal(env.summary.failed, 0);
  assert.deepEqual(plain(env.win.__keys), ['__proto__', 'a', 'nested']);
  assert.equal(env.win.__protoOwn, true);
  assert.deepEqual(plain(env.win.__protoVal), { polluted: true });
  assert.equal(env.win.__a, 1);
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(plain(env.win.__d).nested.__proto__.polluted, true);
  env.host.dispose();
});

test('external defer classic scripts run after non-deferred classics in document order', async () => {
  const env = await runHtml([
    '<html><body>',
    '<script defer src="a.js"></script>',
    '<script>window.__o = ["inline-1"];</script>',
    '<script src="b.js"></script>',
    '<script defer>window.__o.push("inline-defer");</script>',
    '</body></html>',
  ].join(''), {
    files: {
      'https://example.com/app/a.js': 'window.__o.push("defer-a");',
      'https://example.com/app/b.js': 'window.__o.push("classic-b");',
    },
  });
  assert.equal(env.summary.failed, 0);
  assert.deepEqual(Array.from(env.win.__o), ['inline-1', 'classic-b', 'inline-defer', 'defer-a']);
  const deferCall = env.calls.find((c) => c.code.includes('defer-a'));
  assert.equal(deferCall.meta.deferred, true);
  assert.equal(deferCall.meta.kind, 'classic');
  env.host.dispose();
});

test('deferred classic and module scripts share one deferred queue in document order', async () => {
  const env = await runHtml([
    '<html><body>',
    '<script type="module">window.__o = window.__o || []; window.__o.push("mod-1");</script>',
    '<script defer src="a.js"></script>',
    '<script>window.__o = window.__o || []; window.__o.push("classic");</script>',
    '<script type="module">window.__o.push("mod-2");</script>',
    '</body></html>',
  ].join(''), {
    files: { 'https://example.com/app/a.js': 'window.__o.push("defer-a");' },
  });
  assert.equal(env.summary.failed, 0);
  assert.deepEqual(Array.from(env.win.__o), ['classic', 'mod-1', 'defer-a', 'mod-2']);
  env.host.dispose();

  const asyncEnv = await runHtml([
    '<html><body>',
    '<script>window.__o = ["inline"];</script>',
    '<script async src="a.js"></script>',
    '</body></html>',
  ].join(''), {
    files: { 'https://example.com/app/a.js': 'window.__o.push("async-a");' },
  });
  assert.equal(asyncEnv.summary.failed, 0);
  assert.deepEqual(Array.from(asyncEnv.win.__o), ['inline', 'async-a']);
  assert.equal(asyncEnv.calls[0].code, 'window.__o = ["inline"];');
  const asyncCall = asyncEnv.calls.find((c) => c.code.includes('async-a'));
  assert.equal(asyncCall.meta.deferred, false);
  asyncEnv.host.dispose();
});

test('external async+defer scripts run in the non-deferred queue (async precedence), not the deferred queue', async () => {
  const env = await runHtml([
    '<html><body>',
    '<script async defer src="a.js"></script>',
    '<script>window.__o = window.__o || []; window.__o.push("inline-1");</script>',
    '<script defer src="b.js"></script>',
    '<script type="module">window.__o.push("mod-1");</script>',
    '<script>window.__o.push("inline-2");</script>',
    '</body></html>',
  ].join(''), {
    files: {
      'https://example.com/app/a.js': 'window.__o = window.__o || []; window.__o.push("asyncdefer-a");',
      'https://example.com/app/b.js': 'window.__o.push("defer-b");',
    },
  });
  assert.equal(env.summary.failed, 0);
  // m767 R4: async externals race the serial queue in completion order;
  // with an immediately-resolving loader every interleaving that keeps the
  // serial queue ordered and defer/module last is equivalent. Lock the
  // stable parts: defer-b and mod-1 run last (deferred queue), and the
  // first three are the async + two inline scripts in some order.
  const order = Array.from(env.win.__o);
  assert.deepEqual(order.slice(3), ['defer-b', 'mod-1']);
  assert.deepEqual(order.slice(0, 3).sort(), ['asyncdefer-a', 'inline-1', 'inline-2']);
  const asyncCall = env.calls.find((c) => c.code.includes('asyncdefer-a'));
  assert.equal(asyncCall.meta.deferred, false);
  assert.equal(asyncCall.meta.kind, 'classic');
  const deferCall = env.calls.find((c) => c.code.includes('defer-b'));
  assert.equal(deferCall.meta.deferred, true);
  env.host.dispose();
});

test('stopOnError stops deferred scripts after a classic failure', async () => {
  const env = await runHtml([
    '<html><body>',
    '<script>throw new Error("classic boom");</script>',
    '<script defer src="a.js"></script>',
    '<script type="module">window.__modRan = true;</script>',
    '</body></html>',
  ].join(''), {
    files: { 'https://example.com/app/a.js': 'window.__deferRan = true;' },
    stopOnError: true,
  });
  assert.equal(env.summary.stopped, true);
  assert.equal(env.summary.failed, 1);
  assert.equal(env.win.__deferRan, undefined);
  assert.equal(env.win.__modRan, undefined);
  assert.deepEqual(env.summary.entries.map((e) => e.status), ['failed', 'stopped', 'stopped']);
  env.host.dispose();
});

test('module error propagation keeps structured codes for cycles, non-Error throws and transitive dynamic failures', async () => {
  const cycle = await runHtml('<script type="module" src="a.js"></script>', {
    files: {
      'https://example.com/app/a.js': "import { bf } from './b.js'; window.__aRan = true; export function af() { return bf(); }",
      'https://example.com/app/b.js': "import { af } from './a.js'; throw new Error('b boom'); export function bf() { return 1; }",
    },
  });
  assert.equal(cycle.summary.failed, 1);
  assert.equal(cycle.summary.errors[0].code, MODULE_ERROR_CODES.EVALUATE);
  assert.equal(cycle.summary.errors[0].phase, 'module-evaluate');
  assert.equal(cycle.win.__aRan, undefined);
  cycle.host.dispose();

  const strThrow = await runHtml(scriptForModule("import { y } from './bad.js'; window.__y = y;"), {
    files: { 'https://example.com/app/bad.js': "throw 'str-boom'; export const y = 1;" },
  });
  assert.equal(strThrow.summary.failed, 1);
  assert.equal(strThrow.summary.errors[0].code, MODULE_ERROR_CODES.EVALUATE);
  assert.equal(strThrow.summary.errors[0].error.cause, 'str-boom');
  assert.match(strThrow.summary.errors[0].message, /str-boom/);
  strThrow.host.dispose();

  const transitive = await runDynamic("import('./mid.js')", {
    'https://example.com/app/mid.js': "import { z } from './bad.js'; export const m = z;",
    'https://example.com/app/bad.js': "throw new Error('leaf boom'); export const z = 1;",
  });
  assert.equal(transitive.win.__ok, undefined);
  assert.equal(transitive.win.__err.code, MODULE_ERROR_CODES.EVALUATE);
  assert.match(transitive.win.__err.message, /leaf boom/);
});
