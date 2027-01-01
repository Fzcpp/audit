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
const WASM_URL = 'https://example.com/app/lib.wasm';

const WASM_EMPTY = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const WASM_WITH_IMPORT = Uint8Array.from([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
  0x02, 0x09, 0x01, 0x03, 0x65, 0x6e, 0x76, 0x01, 0x66, 0x00, 0x00,
]);
const WASM_ANSWER = Uint8Array.from([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7f,
  0x03, 0x02, 0x01, 0x00,
  0x07, 0x0a, 0x01, 0x06, 0x61, 0x6e, 0x73, 0x77, 0x65, 0x72, 0x00, 0x00,
  0x0a, 0x06, 0x01, 0x04, 0x00, 0x41, 0x2a, 0x0b,
]);

function setupHost(html, files = {}) {
  const doc = buildDocumentFromHtml(html);
  const host = createAirWebHost({ doc, viewport: VIEWPORT, baseUrl: BASE });
  const context = vm.createContext(host.window);
  const calls = [];
  const evaluator = function evaluate(code, contextArg, meta) {
    calls.push({ code, meta: meta ? { ...meta } : null });
    return vm.runInContext(code, context, { filename: meta && meta.moduleUrl ? meta.moduleUrl : undefined });
  };
  const loaded = [];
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
  return { doc, host, win: host.window, calls, evaluator, loaded, loadBytes };
}

async function runHtml(html, options = {}) {
  const env = setupHost(html, options.files || {});
  const runOptions = { evaluator: env.evaluator, loadBytes: env.loadBytes };
  if (Object.prototype.hasOwnProperty.call(options, 'allowDynamicImport')) {
    runOptions.allowDynamicImport = options.allowDynamicImport;
  }
  if (options.stopOnError === true) runOptions.stopOnError = true;
  const summary = await env.host.runScripts(runOptions);
  await new Promise((resolve) => setTimeout(resolve, 20));
  return { ...env, summary };
}

function scriptForModule(source) {
  return `<script type="module">${source}</script>`;
}

async function flushPromises() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

// --- syntax recognition, rewriting and false-friend exclusions ---

test('import.source is recognized, never passed through, and rewrites to the host slot helper', () => {
  for (const src of [
    'import.source("./lib.wasm");',
    'const p = import.source("./lib.wasm");',
    'function load() { return import.source("./lib.wasm"); }',
    'import . source ( "./lib.wasm" );',
    'import\n.source\n("./lib.wasm");',
    'import/*a*/.source/*b*/("./lib.wasm");',
  ]) {
    const out = transformModuleSource(src, { url: BASE });
    assert.equal(out.passthrough, false, src);
    assert.equal(out.usesSourceImport, true, src);
    assert.equal(out.usesDynamicImport, false, src);
    assert.equal(out.dynamicImportCount, 0, src);
    assert.equal(out.imports.length, 0, src);
    assert.equal(out.code.includes('import.source'), false, src);
    assert.match(out.code, /__airSourceImport(?:\s|\/\*[\s\S]*?\*\/)*\(/, src);
    assert.deepEqual(detectModuleImportsExports(src), { construct: 'import', detail: 'dynamic import' }, src);
  }

  const falseFriends = [
    'const o = { import: { source: (x) => x } }; o.import.source(1);',
    'class C { import() { return { source: (x) => x }; } } new C().import().source(1);',
    'const s = "import.source(\\"./x\\")"; const re = /import\\.source/g;',
    'const t = `import.source("./x")`;',
    '// import.source("./x")\n/* import.source("./x") */',
  ];
  for (const src of falseFriends) {
    const out = transformModuleSource(src, { url: BASE });
    assert.equal(out.usesSourceImport, false, src);
    assert.equal(out.code.includes('__airSourceImport'), false, src);
    assert.equal(detectModuleImportsExports(src), null, src);
  }
});

test('import.source accepts one AssignmentExpression argument and rejects native syntax errors at module-syntax', () => {
  for (const ok of [
    'import.source(f(1, 2))',
    'import.source({ a: 1, b: [2, 3] })',
    'import.source((0, "./x.wasm"))',
    'import.source(`./${1 + 2}.wasm`)',
    'import.source(`a,b${1, 2}c`)',
    'import.source(import.source("./inner.wasm"))',
  ]) {
    const out = transformModuleSource(`${ok}; export const v = 1;`, { url: BASE });
    assert.equal(out.usesSourceImport, true, ok);
  }

  const bad = [
    'import.source()',
    'import.source("a", "b")',
    'import.source("a",)',
    'import.source(...args)',
    'import.source(...args, "b")',
    'import.source;',
    'import.source.x',
    'import.source.call(null, "a")',
    'import.source?.("a")',
    'new import.source("a")',
    'const t = `${import.source()}`;',
  ];
  for (const expr of bad) {
    assert.throws(
      () => transformModuleSource(`${expr}; export const v = 1;`, { url: BASE }),
      (err) => err && err.code === MODULE_ERROR_CODES.SYNTAX && Number.isFinite(err.line),
      expr,
    );
  }

  return (async () => {
    for (const expr of ['import.source()', 'import.source("a", "b")', 'import.source;']) {
      const env = await runHtml(scriptForModule(`${expr}\nwindow.__ran = true;`), { files: {} });
      assert.equal(env.summary.failed, 1, expr);
      assert.equal(env.summary.errors[0].phase, 'module-syntax', expr);
      assert.equal(env.summary.errors[0].code, MODULE_ERROR_CODES.SYNTAX, expr);
      assert.equal(env.win.__ran, undefined, expr);
      assert.deepEqual(env.loaded, [], expr);
      env.host.dispose();
    }
  })();
});

test('allowDynamicImport: false rejects import.source with MODULE_DYNAMIC_IMPORT_UNSUPPORTED', async () => {
  assert.throws(
    () => transformModuleSource('import.source("./lib.wasm"); export const v = 1;', { url: BASE, allowDynamicImport: false }),
    (err) => err && err.code === MODULE_ERROR_CODES.DYNAMIC_IMPORT && /import\.source/.test(err.message),
  );
  const env = await runHtml(scriptForModule('window.__p = import.source("./lib.wasm"); export const v = 1;'), {
    files: { [WASM_URL]: WASM_EMPTY },
    allowDynamicImport: false,
  });
  assert.equal(env.summary.failed, 1);
  assert.equal(env.summary.errors[0].code, MODULE_ERROR_CODES.DYNAMIC_IMPORT);
  assert.equal(env.summary.errors[0].phase, 'module-syntax');
  assert.deepEqual(env.loaded, []);
  env.host.dispose();
});

// --- static `import source <binding> from` grammar and ASI ---

test('static import source grammar distinguishes source imports from a binding named source', () => {
  const src = transformModuleSource('import source m from "./lib.wasm"; export { m };', { url: BASE });
  assert.equal(src.usesSourceImport, true);
  assert.deepEqual(src.imports, [{
    specifier: './lib.wasm',
    url: WASM_URL,
    bindings: [{ imported: 'source', local: 'm' }],
    phase: 'source',
  }]);
  assert.deepEqual(src.dependencies, [{ specifier: './lib.wasm', url: WASM_URL, phase: 'source' }]);
  assert.deepEqual(detectModuleImportsExports('import source m from "./lib.wasm";'), {
    construct: 'import', detail: 'import declaration',
  });

  const ordinary = transformModuleSource('import source from "./lib.js"; export { source };', { url: BASE });
  assert.equal(ordinary.usesSourceImport, false);
  assert.deepEqual(ordinary.imports, [{
    specifier: './lib.js',
    url: 'https://example.com/app/lib.js',
    bindings: [{ imported: 'default', local: 'source' }],
  }]);
  assert.equal('phase' in ordinary.dependencies[0], false);

  const asLocal = transformModuleSource('import source as from "./lib.wasm"; export { as };', { url: BASE });
  assert.equal(asLocal.imports[0].phase, 'source');
  assert.deepEqual(asLocal.imports[0].bindings, [{ imported: 'source', local: 'as' }]);

  const namedFrom = transformModuleSource('import source from from "./lib.wasm"; export { from };', { url: BASE });
  assert.equal(namedFrom.imports[0].phase, 'source');
  assert.deepEqual(namedFrom.imports[0].bindings, [{ imported: 'source', local: 'from' }]);

  const commaDefault = transformModuleSource('import source, { x } from "./lib.js"; export { source, x };', { url: BASE });
  assert.equal(commaDefault.usesSourceImport, false);
  assert.deepEqual(commaDefault.imports[0].bindings, [
    { imported: 'default', local: 'source' },
    { imported: 'x', local: 'x' },
  ]);

  const invalid = [
    'import source { x } from "./lib.wasm";',
    'import source * as ns from "./lib.wasm";',
    'import source m, { x } from "./lib.wasm";',
    'import source m from "./lib.wasm" with { type: "json" };',
    'import source m from "./lib.wasm" assert { type: "json" };',
    'import source m from "./lib.wasm" with {};',
    'import source m from "./lib.wasm" assert {};',
    'import source await from "./lib.wasm";',
    'import source let from "./lib.wasm";',
    'import source async from "./lib.wasm";',
    'import source arguments from "./lib.wasm";',
    'import source eval from "./lib.wasm";',
    'import source accessor from "./lib.wasm";',
    'import source using from "./lib.wasm";',
    'import source m from "./lib.wasm"; const m = 1;',
    'import source m from "./lib.wasm"; import { m } from "./other.js";',
  ];
  for (const s of invalid) {
    assert.throws(
      () => transformModuleSource(s, { url: BASE }),
      (err) => err && err.code === MODULE_ERROR_CODES.SYNTAX,
      s,
    );
  }
});

test('ASI newline after static source import keeps a following regex literal intact', async () => {
  const src = [
    'import source m from "./lib.wasm"',
    '/import source/.test("import source");',
    'window.__reOk = true;',
    'window.__isMod = Object.prototype.toString.call(m) === "[object WebAssembly.Module]";',
    'export { m };',
  ].join('\n');
  assert.equal(transformModuleSource(src, { url: BASE }).usesSourceImport, true);
  const env = await runHtml(scriptForModule(src), { files: { [WASM_URL]: WASM_ANSWER } });
  assert.equal(env.summary.failed, 0, JSON.stringify(env.summary.errors));
  assert.equal(env.win.__reOk, true);
  assert.equal(env.win.__isMod, true);
  // locked against native V8: newline before a trailing comma / with / assert is still part of the broken declaration
  for (const s of [
    'import source m from "./lib.wasm"\n, { x } from "./other.js";',
    'import source m from "./lib.wasm"\nwith { type: "json" };',
    'import source m from "./lib.wasm"\nassert { type: "json" };',
    'import source m from "./lib.wasm"\nwith {};',
    'import source m from "./lib.wasm"\nassert {};',
  ]) {
    assert.throws(
      () => transformModuleSource(s, { url: BASE }),
      (err) => err && err.code === MODULE_ERROR_CODES.SYNTAX,
      s,
    );
  }
  assert.deepEqual(env.summary.entries[0].exports, ['m']);
  assert.deepEqual(env.summary.entries[0].imports, [{
    specifier: './lib.wasm',
    url: WASM_URL,
    bindings: [{ imported: 'source', local: 'm' }],
    phase: 'source',
  }]);
  env.host.dispose();
});

// --- runtime semantics: source object, no evaluation, caching, failures ---

test('static Wasm source import returns a WebAssembly.Module, works via export/import, and fetches once', async () => {
  const entryHtml = [
    '<script type="module" src="./reexporter.js"></script>',
    scriptForModule([
      'import { m } from "./reexporter.js";',
      'window.__re = Object.prototype.toString.call(m) === "[object WebAssembly.Module]"',
      '  ? WebAssembly.Module.exports(m)[0].name : "bad";',
    ].join('\n')),
  ].join('');
  const env = await runHtml(entryHtml, {
    files: {
      'https://example.com/app/reexporter.js': [
        'import source m from "./lib.wasm";',
        'export { m };',
        'window.__reNames = WebAssembly.Module.exports(m).map((e) => e.name).join(",");',
      ].join('\n'),
      [WASM_URL]: WASM_ANSWER,
    },
  });
  assert.equal(env.summary.failed, 0, JSON.stringify(env.summary.errors));
  assert.equal(env.win.__reNames, 'answer');
  assert.equal(env.win.__re, 'answer');
  assert.equal(env.loaded.filter((l) => l.url === WASM_URL).length, 1, 'source module fetched once');
  assert.equal(env.loaded.find((l) => l.url === WASM_URL).meta.phase, 'source');
  env.host.dispose();
});

test('source phase of Wasm with imports is single-load: no instantiation, no Wasm dependency loading', async () => {
  const env = await runHtml(scriptForModule([
    'import source m from "./withimp.wasm";',
    'const inst = new WebAssembly.Instance(m);',
    'window.__ok = false;',
  ].join('\n').replace('const inst = new WebAssembly.Instance(m);', 'window.__imports = WebAssembly.Module.imports(m).map((i) => i.module + "." + i.name).join(",");')), {
    files: { 'https://example.com/app/withimp.wasm': WASM_WITH_IMPORT },
  });
  assert.equal(env.summary.failed, 0, JSON.stringify(env.summary.errors));
  assert.equal(env.win.__imports, 'env.f');
  assert.deepEqual(env.loaded.map((l) => l.url), ['https://example.com/app/withimp.wasm']);
  env.host.dispose();
});

test('import.source on ordinary JS rejects with SyntaxError code MODULE_SYNTAX_ERROR without evaluating target body', async () => {
  const env = await runHtml(scriptForModule([
    'window.__p = import.source("./side.js");',
    'window.__p.then(',
    '  () => { window.__result = "unexpected"; },',
    '  (e) => { window.__result = e.name + "|" + e.code; },',
    ');',
    'export const v = 1;',
  ].join('\n')), {
    files: { 'https://example.com/app/side.js': 'window.__sideEffect = true; throw new Error("should not run");' },
  });
  assert.equal(env.summary.failed, 0, JSON.stringify(env.summary.errors));
  await flushPromises();
  assert.equal(env.win.__sideEffect, undefined);
  assert.equal(env.win.__result, `SyntaxError|${MODULE_ERROR_CODES.SYNTAX}`);
  assert.equal(env.loaded.length, 1);
  env.host.dispose();
});

test('static source import failure prevents evaluation of the entry graph (link before evaluate)', async () => {
  const env = await runHtml(scriptForModule([
    'import "./dep-side.js";',
    'import source s from "./bad-target.js";',
    'window.__entryRan = true;',
    'export { s };',
  ].join('\n')), {
    files: {
      'https://example.com/app/dep-side.js': 'window.__depRan = true;',
      'https://example.com/app/bad-target.js': 'window.__badTargetRan = true;',
    },
  });
  assert.equal(env.summary.failed, 1);
  assert.equal(env.summary.errors[0].phase, 'module-syntax');
  assert.equal(env.summary.errors[0].code, MODULE_ERROR_CODES.SYNTAX);
  assert.equal(env.win.__depRan, undefined, 'dependency bodies must not evaluate when source link fails');
  assert.equal(env.win.__entryRan, undefined);
  assert.equal(env.win.__badTargetRan, undefined);
  env.host.dispose();
});

test('source import failure phases and codes distinguish resolve, load and syntax failures', async () => {
  const dynamicChecks = [
    ['import.source("bare-package")', MODULE_ERROR_CODES.RESOLVE],
    ['import.source("./missing.wasm")', MODULE_ERROR_CODES.LOAD],
    ['import.source("./plain.js")', MODULE_ERROR_CODES.SYNTAX],
  ];
  for (const [expr, expectedCode] of dynamicChecks) {
    const env = await runHtml(scriptForModule([
      `window.__p = ${expr};`,
      'window.__p.then(() => { window.__done = "ok"; }, (e) => { window.__done = e.code; });',
      'export const v = 1;',
    ].join('\n')), { files: { 'https://example.com/app/plain.js': 'export default 1;' } });
    assert.equal(env.summary.failed, 0, JSON.stringify(env.summary.errors));
    await flushPromises();
    assert.equal(env.win.__done, expectedCode, expr);
    env.host.dispose();
  }

  const staticLoad = await runHtml(scriptForModule('import source s from "./missing.wasm"; window.__ran = 1; export { s };'), { files: {} });
  assert.equal(staticLoad.summary.failed, 1);
  assert.equal(staticLoad.summary.errors[0].phase, 'module-load');
  assert.equal(staticLoad.summary.errors[0].code, MODULE_ERROR_CODES.LOAD);
  assert.equal(staticLoad.win.__ran, undefined);
  staticLoad.host.dispose();

  const staticResolve = await runHtml(scriptForModule('import source s from "bare-wasm"; window.__ran = 1; export { s };'), { files: {} });
  assert.equal(staticResolve.summary.failed, 1);
  assert.equal(staticResolve.summary.errors[0].phase, 'module-resolve');
  assert.equal(staticResolve.summary.errors[0].code, MODULE_ERROR_CODES.RESOLVE);
  staticResolve.host.dispose();
});

test('dynamic source import caches successes and failures per run and isolates runs', async () => {
  const html = scriptForModule([
    'window.__p1 = import.source("./lib.wasm");',
    'window.__p2 = import.source("./lib.wasm");',
    'Promise.all([window.__p1, window.__p2]).then(([a, b]) => {',
    '  window.__same = a === b;',
    '  window.__isWasm = Object.prototype.toString.call(a) === "[object WebAssembly.Module]";',
    '});',
    'window.__f1 = import.source("./missing.wasm").then(() => "ok", (e) => e.code);',
    'window.__f2 = import.source("./missing.wasm").then(() => "ok", (e) => e.code);',
    'export const v = 1;',
  ].join('\n'));
  const env = setupHost(html, {});
  env.loadBytes = (url, meta) => {
    env.loaded.push({ url, meta: meta ? { ...meta } : null });
    if (url === WASM_URL) return new Promise((resolve) => setTimeout(() => resolve(WASM_EMPTY), 5));
    return Promise.reject(new Error(`404 not found: ${url}`));
  };
  const s1 = await env.host.runScripts({ evaluator: env.evaluator, loadBytes: env.loadBytes });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(s1.failed, 0, JSON.stringify(s1.errors));
  assert.equal(env.win.__same, true);
  assert.equal(env.win.__isWasm, true);
  assert.equal(await env.win.__f1, MODULE_ERROR_CODES.LOAD);
  assert.equal(await env.win.__f2, MODULE_ERROR_CODES.LOAD);
  assert.equal(env.loaded.filter((l) => l.url === WASM_URL).length, 1, 'concurrent source fetches deduplicated');
  assert.equal(env.loaded.filter((l) => l.url.endsWith('missing.wasm')).length, 1, 'failed source load cached without refetch');

  env.loaded.length = 0;
  await env.host.runScripts({ evaluator: env.evaluator, loadBytes: env.loadBytes });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(env.loaded.filter((l) => l.url === WASM_URL).length, 1, 'new runScripts call uses a fresh source cache');
  env.host.dispose();
});

test('throwing specifier ToString in import.source rejects with MODULE_IMPORT_UNRESOLVED and zero fetches', async () => {
  const env = await runHtml(scriptForModule([
    'const spec = {};',
    'Object.defineProperty(spec, "toString", { get() { throw new Error("src spec boom"); } });',
    'window.__p = import.source(spec);',
    'window.__p.then(() => { window.__done = "ok"; }, (e) => { window.__done = e.code + "|" + e.cause.message; });',
    'export const v = 1;',
  ].join('\n')), { files: {} });
  assert.equal(env.summary.failed, 0);
  await flushPromises();
  assert.equal(env.win.__done, `${MODULE_ERROR_CODES.RESOLVE}|src spec boom`);
  assert.deepEqual(env.loaded, []);
  env.host.dispose();
});

test('Response-like arrayBuffer and application/wasm MIME are supported for source imports', async () => {
  const bytes = WASM_ANSWER;
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  const resp = {
    ok: true,
    status: 200,
    arrayBuffer: () => Promise.resolve(copy.buffer),
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/wasm' : null) },
  };
  const env = await runHtml(scriptForModule([
    'window.__p = import.source("./wasm-binary");',
    'window.__p.then((m) => { window.__answer = WebAssembly.Module.exports(m)[0].name; }, (e) => { window.__answer = "err:" + e.message; });',
    'export const v = 1;',
  ].join('\n')), { files: { 'https://example.com/app/wasm-binary': resp } });
  assert.equal(env.summary.failed, 0, JSON.stringify(env.summary.errors));
  await flushPromises();
  assert.equal(env.win.__answer, 'answer');
  env.host.dispose();
});

test('source imports compose with TLA, private fields, static blocks, optional catch and regex flags', async () => {
  const env = await runHtml(scriptForModule([
    'import source staticMod from "./lib.wasm";',
    'try { throw new Error("boom"); } catch { window.__caught = "yes"; }',
    'const re = /(?<word>lib)\\.wasm/v; window.__re = re.test("lib.wasm");',
    'class Holder {',
    '  #m = staticMod;',
    '  static { this.ready = true; }',
    '  get m() { return this.#m; }',
    '  static has(o) { return #m in o; }',
    '}',
    'const h = new Holder();',
    'window.__same = h.m === staticMod && Holder.has(h) && Holder.ready;',
    'const late = await import.source("./other.wasm");',
    'window.__late = WebAssembly.Module.exports(late).length === 0;',
    'export const v = 1;',
  ].join('\n')), {
    files: {
      [WASM_URL]: WASM_ANSWER,
      'https://example.com/app/other.wasm': WASM_EMPTY,
    },
  });
  assert.equal(env.summary.failed, 0, JSON.stringify(env.summary.errors));
  assert.equal(env.win.__caught, 'yes');
  assert.equal(env.win.__re, true);
  assert.equal(env.win.__same, true);
  assert.equal(env.win.__late, true);
  env.host.dispose();
});

test('invalid Wasm binary for source import fails at module-syntax with cause preserved', async () => {
  const env = await runHtml(scriptForModule('import source m from "./corrupt.wasm"; export { m };'), {
    files: { 'https://example.com/app/corrupt.wasm': Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0xff]) },
  });
  assert.equal(env.summary.failed, 1);
  assert.equal(env.summary.errors[0].phase, 'module-syntax');
  assert.equal(env.summary.errors[0].code, MODULE_ERROR_CODES.SYNTAX);
  assert.equal(env.summary.errors[0].error.cause instanceof WebAssembly.CompileError, true);
  env.host.dispose();
});
