import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import {
  MODULE_ERROR_CODES,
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
    calls.push({ code, meta: meta ? { ...meta } : null });
    if (meta && meta.kind === 'classic' && typeof meta.importModuleDynamically === 'function') {
      host.window.__importModuleDynamically = meta.importModuleDynamically;
    }
    return vm.runInContext(code, context, { filename: meta && meta.moduleUrl ? meta.moduleUrl : undefined });
  };
  const loaded = [];
  const files = options.files || {};
  function loadBytes(url, meta) {
    loaded.push({ url, meta: meta ? { ...meta } : null });
    return Promise.resolve().then(() => {
      if (Object.prototype.hasOwnProperty.call(files, url)) {
        const value = files[url];
        return typeof value === 'function' ? value(url, meta) : value;
      }
      const err = new Error(`404 not found: ${url}`);
      err.status = 404;
      throw err;
    });
  }
  return { doc, host, win: host.window, calls, evaluator, loaded, files, loadBytes };
}

async function runHtml(html, options = {}) {
  const env = setupHost(html, options);
  const summary = await env.host.runScripts({ evaluator: env.evaluator, loadBytes: env.loadBytes });
  return { ...env, summary };
}

function scriptForModule(source) {
  return `<script type="module">${source}</script>`;
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function trackUnhandledRejections() {
  const seen = [];
  const handler = (reason) => { seen.push(reason); };
  process.on('unhandledRejection', handler);
  return {
    seen,
    async settle() {
      // Let any stray rejection surface before asserting there were none.
      await new Promise((resolve) => { setTimeout(resolve, 25); });
      process.removeListener('unhandledRejection', handler);
    },
  };
}

test('resolveModuleSpecifier resolves nested specifiers against the importing module URL including query strings', () => {
  const importer = 'https://x/assets/js/a.mjs';
  assert.equal(resolveModuleSpecifier('./b.mjs', importer), 'https://x/assets/js/b.mjs');
  assert.equal(resolveModuleSpecifier('../lib/b.mjs', 'https://x/assets/js/deep/a.mjs'), 'https://x/assets/js/lib/b.mjs');
  assert.equal(resolveModuleSpecifier('/b.mjs', importer), 'https://x/b.mjs');
  // A query on the importing module must not leak into relative resolutions.
  assert.equal(resolveModuleSpecifier('./b.mjs', 'https://x/assets/js/a.mjs?v=32'), 'https://x/assets/js/b.mjs');
  // Query strings on specifiers are part of the module URL identity.
  assert.equal(resolveModuleSpecifier('./b.mjs?v=1', importer), 'https://x/assets/js/b.mjs?v=1');
  assert.equal(resolveModuleSpecifier('./b.mjs?v=2', importer), 'https://x/assets/js/b.mjs?v=2');
  assert.notEqual(
    resolveModuleSpecifier('./b.mjs?v=1', importer),
    resolveModuleSpecifier('./b.mjs?v=2', importer),
  );
  // Query-only specifiers resolve against the importing module URL.
  assert.equal(resolveModuleSpecifier('?v=2', 'https://x/assets/js/a.mjs?v=1'), 'https://x/assets/js/a.mjs?v=2');
  try {
    resolveModuleSpecifier('#internal', importer);
    assert.fail('fragment-only specifier must be rejected');
  } catch (err) {
    assert.equal(err.code, MODULE_ERROR_CODES.RESOLVE);
  }
});

test('transformModuleSource keeps ?v= query variants as distinct dependencies and dedups identical URLs', () => {
  const url = 'https://example.com/app/main.mjs';
  const out = transformModuleSource([
    "import { v as v1 } from './m.mjs?v=1';",
    "import { v as v2 } from './m.mjs?v=2';",
    "import { v as v1b } from './m.mjs?v=1';",
    "export { v1, v2, v1b };",
  ].join('\n'), { url });
  assert.deepEqual(out.dependencies, [
    { specifier: './m.mjs?v=1', url: 'https://example.com/app/m.mjs?v=1' },
    { specifier: './m.mjs?v=2', url: 'https://example.com/app/m.mjs?v=2' },
  ]);
  assert.deepEqual(out.imports.map((imp) => imp.url), [
    'https://example.com/app/m.mjs?v=1',
    'https://example.com/app/m.mjs?v=2',
    'https://example.com/app/m.mjs?v=1',
  ]);
});

test('nested static and dynamic imports resolve against the importing module URL, not the document', async () => {
  const env = await runHtml('<html><body><script type="module" src="https://x/assets/js/a.mjs"></script></body></html>', {
    files: {
      'https://x/assets/js/a.mjs': [
        "import { b } from './b.mjs';",
        "window.__aSawB = b;",
        "window.__dyn = import('./lazy.mjs').then((ns) => { window.__lazy = ns.lazy; return ns.lazy; });",
      ].join('\n'),
      'https://x/assets/js/b.mjs': "import { c } from './c.mjs'; export const b = 'B' + c;",
      'https://x/assets/js/c.mjs': "export const c = 'C';",
      'https://x/assets/js/lazy.mjs': "export const lazy = 'LZ'; window.__lazyRuns = (window.__lazyRuns || 0) + 1;",
      // Decoys at the document-relative location: resolving against the
      // document base instead of the importer would load these instead.
      'https://example.com/app/b.mjs': "export const b = 'WRONG';",
      'https://example.com/app/lazy.mjs': "export const lazy = 'WRONG';",
    },
  });
  assert.equal(env.summary.failed, 0, JSON.stringify(env.summary.errors.map((e) => e.message)));
  assert.equal(env.win.__aSawB, 'BC');
  assert.equal(await env.win.__dyn, 'LZ');
  assert.equal(env.win.__lazy, 'LZ');
  assert.equal(env.win.__lazyRuns, 1);
  assert.deepEqual(env.loaded.map((l) => l.url), [
    'https://x/assets/js/a.mjs',
    'https://x/assets/js/b.mjs',
    'https://x/assets/js/c.mjs',
    'https://x/assets/js/lazy.mjs',
  ]);
  assert.equal(env.loaded[3].meta.importerUrl, 'https://x/assets/js/a.mjs');
  env.host.dispose();
});

test('dynamic import from a nested dependency resolves against that dependency URL', async () => {
  const env = await runHtml('<html><body><script type="module" src="https://x/assets/js/a.mjs"></script></body></html>', {
    files: {
      'https://x/assets/js/a.mjs': "import { go } from './b.mjs'; window.__goResult = go();",
      'https://x/assets/js/b.mjs': "export function go() { return import('./lazy2.mjs').then((ns) => ns.v); }",
      'https://x/assets/js/lazy2.mjs': 'export const v = 77;',
      'https://example.com/app/lazy2.mjs': 'export const v = -1;',
    },
  });
  assert.equal(env.summary.failed, 0, JSON.stringify(env.summary.errors.map((e) => e.message)));
  assert.equal(await env.win.__goResult, 77);
  assert.deepEqual(env.loaded.map((l) => l.url), [
    'https://x/assets/js/a.mjs',
    'https://x/assets/js/b.mjs',
    'https://x/assets/js/lazy2.mjs',
  ]);
  assert.equal(env.loaded[2].meta.importerUrl, 'https://x/assets/js/b.mjs');
  env.host.dispose();
});

test('static imports with ?v=1 vs ?v=2 are distinct modules; the same URL twice evaluates once and shares one namespace', async () => {
  const depSource = "window.__runs = window.__runs || []; window.__runs.push('run'); export const v = (window.__vcount = (window.__vcount || 0) + 1);";
  const env = await runHtml(scriptForModule([
    "import { v as v1 } from './m.mjs?v=1';",
    "import { v as v2 } from './m.mjs?v=2';",
    "import { v as v1b } from './m.mjs?v=1';",
    "import * as ns1a from './m.mjs?v=1';",
    "import * as ns1b from './m.mjs?v=1';",
    "import * as ns2 from './m.mjs?v=2';",
    'window.__q = { v1, v2, v1b, runs: window.__runs.length, vcount: window.__vcount };',
    'window.__nsSame = ns1a === ns1b;',
    'window.__nsDiff = ns1a !== ns2;',
    'window.__nsV = [ns1a.v, ns2.v];',
  ].join('\n')), {
    files: {
      'https://example.com/app/m.mjs?v=1': depSource,
      'https://example.com/app/m.mjs?v=2': depSource,
    },
  });
  assert.equal(env.summary.failed, 0, JSON.stringify(env.summary.errors.map((e) => e.message)));
  assert.deepEqual(plain(env.win.__runs), ['run', 'run']);
  assert.deepEqual(plain(env.win.__q), { v1: 1, v2: 2, v1b: 1, runs: 2, vcount: 2 });
  assert.equal(env.win.__nsSame, true);
  assert.equal(env.win.__nsDiff, true);
  assert.deepEqual(plain(env.win.__nsV), [1, 2]);
  assert.deepEqual(env.loaded.map((l) => l.url), [
    'https://example.com/app/m.mjs?v=1',
    'https://example.com/app/m.mjs?v=2',
  ]);
  assert.deepEqual(env.summary.entries[0].dependencies, [
    'https://example.com/app/m.mjs?v=1',
    'https://example.com/app/m.mjs?v=2',
  ]);
  env.host.dispose();
});

test('external module entries dedup by full URL including query: ?v=32 twice runs once, ?v=33 runs again', async () => {
  const html = [
    '<html><body>',
    '<script type="module" src="game.js?v=32"></script>',
    '<script type="module" src="game.js?v=32"></script>',
    '<script type="module" src="game.js?v=33"></script>',
    '</body></html>',
  ].join('');
  const env = await runHtml(html, {
    files: {
      'https://example.com/app/game.js?v=32': "window.__gruns = (window.__gruns || 0) + 1; export const g = 32;",
      'https://example.com/app/game.js?v=33': "window.__gruns = (window.__gruns || 0) + 1; export const g = 33;",
    },
  });
  assert.equal(env.summary.failed, 0, JSON.stringify(env.summary.errors.map((e) => e.message)));
  assert.equal(env.summary.executed, 3);
  assert.equal(env.win.__gruns, 2, 'identical ?v=32 executes once; ?v=33 is a distinct module');
  assert.deepEqual(env.loaded.map((l) => l.url), [
    'https://example.com/app/game.js?v=32',
    'https://example.com/app/game.js?v=33',
  ]);
  assert.deepEqual(env.summary.entries.map((e) => e.moduleUrl), [
    'https://example.com/app/game.js?v=32',
    'https://example.com/app/game.js?v=32',
    'https://example.com/app/game.js?v=33',
  ]);
  assert.deepEqual(env.summary.entries.map((e) => e.exports), [['g'], ['g'], ['g']]);
  env.host.dispose();
});

test('dynamic import of the same URL resolves the same namespace object and runs side effects once', async () => {
  const tracker = trackUnhandledRejections();
  const env = await runHtml(scriptForModule([
    'window.__dynTest = (async () => {',
    "  const pair = await Promise.all([import('./dyn.mjs?v=1'), import('./dyn.mjs?v=1')]);",
    "  const later = await import('./dyn.mjs?v=1');",
    "  const other = await import('./dyn.mjs?v=2');",
    '  return {',
    '    concurrentSame: pair[0] === pair[1],',
    '    laterSame: pair[0] === later,',
    '    queryDiff: pair[0] !== other,',
    '    ad: pair[0].d, od: other.d,',
    '    runs: window.__druns,',
    '  };',
    '})();',
  ].join('\n')), {
    files: {
      'https://example.com/app/dyn.mjs?v=1': "window.__druns = (window.__druns || 0) + 1; export const d = 1;",
      'https://example.com/app/dyn.mjs?v=2': "window.__druns = (window.__druns || 0) + 1; export const d = 2;",
    },
  });
  assert.equal(env.summary.failed, 0, JSON.stringify(env.summary.errors.map((e) => e.message)));
  const res = await env.win.__dynTest;
  assert.deepEqual(plain(res), {
    concurrentSame: true,
    laterSame: true,
    queryDiff: true,
    ad: 1,
    od: 2,
    runs: 2,
  });
  assert.deepEqual(env.loaded.map((l) => l.url), [
    'https://example.com/app/dyn.mjs?v=1',
    'https://example.com/app/dyn.mjs?v=2',
  ]);
  await tracker.settle();
  assert.deepEqual(tracker.seen, []);
  env.host.dispose();
});

test('module and defer scripts execute in document order after classic scripts; DOMContentLoaded waits for all of them', async () => {
  const html = [
    '<html><body>',
    "<script>window.__log = ['classic1'];</script>",
    "<script type=\"module\">window.__log.push('inline-module');</script>",
    '<script type="module" src="ext.mjs"></script>',
    '<script defer src="def.js"></script>',
    "<script>window.__log.push('classic2');</script>",
    '</body></html>',
  ].join('');
  const env = setupHost(html, {
    files: {
      'https://example.com/app/ext.mjs': "window.__log.push('ext-module'); export const x = 1;",
      'https://example.com/app/def.js': "window.__log.push('defer-classic');",
    },
  });
  const lifecycle = [];
  env.doc.addEventListener('DOMContentLoaded', () => {
    lifecycle.push('dcl:' + env.doc.readyState + ':' + env.win.__log.join(','));
  });
  env.win.addEventListener('load', () => lifecycle.push('load:' + env.doc.readyState));
  const summary = await env.host.runScripts({ evaluator: env.evaluator, loadBytes: env.loadBytes });
  assert.equal(summary.failed, 0, JSON.stringify(summary.errors.map((e) => e.message)));
  assert.deepEqual(plain(env.win.__log), [
    'classic1',
    'classic2',
    'inline-module',
    'ext-module',
    'defer-classic',
  ]);
  assert.deepEqual(lifecycle, [
    'dcl:interactive:classic1,classic2,inline-module,ext-module,defer-classic',
    'load:complete',
  ]);
  env.host.dispose();
});

test('failed dynamic imports reject the returned promise and never throw synchronously out of import()', async () => {
  const tracker = trackUnhandledRejections();
  const env = await runHtml(scriptForModule([
    'window.__d = {};',
    'function probe(key, thunk) {',
    '  try {',
    '    const p = thunk();',
    '    window.__d[key + "IsPromise"] = !!(p && typeof p.then === "function");',
    '    window.__d[key] = Promise.resolve(p).then(',
    "      () => 'resolved',",
    "      (e) => 'rejected:' + (e && e.code ? e.code : String(e)),",
    '    );',
    '  } catch (e) {',
    '    window.__d[key + "SyncThrow"] = String(e && e.message || e);',
    '  }',
    '}',
    "probe('missing', () => import('./missing.mjs'));",
    "probe('bare', () => import('bare-pkg'));",
    "probe('syntax', () => import('./bad.mjs'));",
    "probe('badOptions', () => import('./dyn.mjs?v=1', 'not-an-object'));",
    "probe('badType', () => import('./dyn.mjs?v=1', { with: { type: 'css' } }));",
    "probe('nonString', () => import(12345));",
  ].join('\n')), {
    files: {
      'https://example.com/app/bad.mjs': 'export const = 1;',
      'https://example.com/app/dyn.mjs?v=1': 'export const d = 1;',
    },
  });
  assert.equal(env.summary.failed, 0, JSON.stringify(env.summary.errors.map((e) => e.message)));
  const d = env.win.__d;
  const keys = ['missing', 'bare', 'syntax', 'badOptions', 'badType', 'nonString'];
  for (const key of keys) {
    assert.equal(d[key + 'IsPromise'], true, `${key}: import() must return a promise`);
    assert.equal(d[key + 'SyncThrow'], undefined, `${key}: import() must not throw synchronously`);
  }
  const results = {};
  for (const key of keys) results[key] = await d[key];
  assert.equal(results.missing, 'rejected:' + MODULE_ERROR_CODES.LOAD);
  assert.equal(results.bare, 'rejected:' + MODULE_ERROR_CODES.RESOLVE);
  assert.equal(results.syntax, 'rejected:' + MODULE_ERROR_CODES.SYNTAX);
  assert.equal(results.badOptions, 'rejected:' + MODULE_ERROR_CODES.SYNTAX);
  assert.equal(results.badType, 'rejected:' + MODULE_ERROR_CODES.SYNTAX);
  assert.equal(results.nonString, 'rejected:' + MODULE_ERROR_CODES.RESOLVE);
  await tracker.settle();
  assert.deepEqual(tracker.seen, []);
  env.host.dispose();
});

test('classic importModuleDynamically bridge resolves, rejects without sync throw, and honors ?v= identity', async () => {
  const tracker = trackUnhandledRejections();
  const html = [
    '<html><body>',
    '<script>',
    'window.__bridgeResults = {};',
    'function probe(key, thunk) {',
    '  try {',
    '    const p = thunk();',
    '    window.__bridgeResults[key + "IsPromise"] = !!(p && typeof p.then === "function");',
    '    window.__bridgeResults[key] = Promise.resolve(p).then(',
    "      (ns) => 'resolved:' + ns.v,",
    "      (e) => 'rejected:' + (e && e.code ? e.code : String(e)),",
    '    );',
    '  } catch (e) {',
    '    window.__bridgeResults[key + "SyncThrow"] = String(e && e.message || e);',
    '  }',
    '}',
    "probe('ok', () => window.__importModuleDynamically('./lazy.mjs?v=1'));",
    "probe('okAgain', () => window.__importModuleDynamically('./lazy.mjs?v=1'));",
    "probe('otherQuery', () => window.__importModuleDynamically('./lazy.mjs?v=2'));",
    "probe('missing', () => window.__importModuleDynamically('./missing.mjs'));",
    "probe('bare', () => window.__importModuleDynamically('bare-pkg'));",
    '</script>',
    '</body></html>',
  ].join('');
  const env = await runHtml(html, {
    files: {
      'https://example.com/app/lazy.mjs?v=1': "window.__lruns = (window.__lruns || 0) + 1; export const v = 1;",
      'https://example.com/app/lazy.mjs?v=2': "window.__lruns = (window.__lruns || 0) + 1; export const v = 2;",
    },
  });
  assert.equal(env.summary.failed, 0, JSON.stringify(env.summary.errors.map((e) => e.message)));
  const results = env.win.__bridgeResults;
  for (const key of ['ok', 'okAgain', 'otherQuery', 'missing', 'bare']) {
    assert.equal(results[key + 'IsPromise'], true, `${key}: bridge must return a promise`);
    assert.equal(results[key + 'SyncThrow'], undefined, `${key}: bridge must not throw synchronously`);
  }
  assert.equal(await results.ok, 'resolved:1');
  assert.equal(await results.okAgain, 'resolved:1');
  assert.equal(await results.otherQuery, 'resolved:2');
  assert.equal(await results.missing, 'rejected:' + MODULE_ERROR_CODES.LOAD);
  assert.equal(await results.bare, 'rejected:' + MODULE_ERROR_CODES.RESOLVE);
  assert.equal(env.win.__lruns, 2, '?v=1 evaluated once across both calls; ?v=2 evaluated once');
  await tracker.settle();
  assert.deepEqual(tracker.seen, []);
  env.host.dispose();
});

test('syntax error in a dependency module records a structured module-syntax error and later scripts still run', async () => {
  const tracker = trackUnhandledRejections();
  const html = [
    '<html><body>',
    scriptForModule("import './bad.mjs'; window.__never = 1;"),
    '<script>window.__after = 1;</script>',
    '</body></html>',
  ].join('');
  const env = await runHtml(html, {
    files: {
      'https://example.com/app/bad.mjs': 'export const = 1;',
    },
  });
  assert.equal(env.summary.failed, 1);
  assert.equal(env.win.__never, undefined);
  assert.equal(env.win.__after, 1);
  const rec = env.summary.errors[0];
  assert.equal(rec.phase, 'module-syntax');
  assert.equal(rec.code, MODULE_ERROR_CODES.SYNTAX);
  assert.equal(rec.moduleUrl, 'https://example.com/app/bad.mjs');
  assert.equal(rec.filename, 'https://example.com/app/bad.mjs');
  assert.equal(rec.error.code, MODULE_ERROR_CODES.SYNTAX);
  assert.match(rec.message, /Module syntax error in https:\/\/example\.com\/app\/bad\.mjs/);
  await tracker.settle();
  assert.deepEqual(tracker.seen, [], 'module syntax failures must not surface as unhandled rejections');
  env.host.dispose();
});

test('dynamic import on a disposed host rejects MODULE_EVALUATE_ERROR and never throws synchronously', async () => {
  const tracker = trackUnhandledRejections();
  const html = [
    '<html><body>',
    '<script>window.__ready = true;</script>',
    scriptForModule("window.__dynImport = (specifier) => import(specifier); window.__preloaded = import('./lazy.mjs');"),
    '</body></html>',
  ].join('');
  const env = await runHtml(html, {
    files: {
      'https://example.com/app/lazy.mjs': "window.__lazyRuns = (window.__lazyRuns || 0) + 1; export const v = 42;",
    },
  });
  assert.equal(env.summary.failed, 0, JSON.stringify(env.summary.errors.map((e) => e.message)));
  const bridge = env.win.__importModuleDynamically;
  assert.equal(typeof bridge, 'function');
  const ns = await bridge('./lazy.mjs');
  assert.equal(ns.v, 42);
  assert.equal((await env.win.__preloaded).v, 42);
  assert.equal(env.win.__lazyRuns, 1);
  env.host.dispose();

  const loadedBefore = env.loaded.length;
  function probe(thunk) {
    try {
      const p = thunk();
      return Promise.resolve(p).then(
        (value) => ({ outcome: 'resolved', value }),
        (error) => ({ outcome: 'rejected', error }),
      );
    } catch (error) {
      return Promise.resolve({ outcome: 'sync-throw', error });
    }
  }
  const results = await Promise.all([
    probe(() => bridge('./lazy.mjs')),
    probe(() => bridge('./never-loaded.mjs')),
    probe(() => env.win.__dynImport('./lazy.mjs')),
  ]);
  for (const [i, res] of results.entries()) {
    assert.equal(res.outcome, 'rejected', `probe ${i} must reject the import() promise, not ${res.outcome} synchronously`);
    assert.equal(res.error.code, MODULE_ERROR_CODES.EVALUATE, `probe ${i}`);
    assert.match(res.error.message, /host has been disposed/);
  }
  assert.equal(results[0].error.importerUrl, BASE);
  assert.equal(results[0].error.specifier, './lazy.mjs');
  assert.equal(results[2].error.specifier, './lazy.mjs');
  assert.equal(env.loaded.length, loadedBefore, 'disposed dynamic imports must not fetch');
  assert.equal(env.win.__lazyRuns, 1, 'disposed dynamic imports must not re-evaluate');
  await tracker.settle();
  assert.deepEqual(tracker.seen, []);
  env.host.dispose();
});

test('syntax error in a passthrough module entry is reported through the error channel without unhandled rejection', async () => {
  const tracker = trackUnhandledRejections();
  const env = await runHtml([
    '<script type="module">const = 1;</script>',
    '<script>window.__after2 = 1;</script>',
  ].join(''), { files: {} });
  assert.equal(env.summary.failed, 1);
  assert.equal(env.win.__after2, 1);
  const rec = env.summary.errors[0];
  assert.equal(rec.phase, 'evaluate');
  assert.equal(rec.code, 'SCRIPT_EVALUATION_ERROR');
  assert.equal(rec.error.code, undefined);
  assert.match(rec.message, /Unexpected token/);
  await tracker.settle();
  assert.deepEqual(tracker.seen, []);
  env.host.dispose();
});
