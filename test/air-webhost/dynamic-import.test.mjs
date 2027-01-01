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
  const summary = await env.host.runScripts(runOptions);
  return { ...env, summary };
}

function scriptForModule(source) {
  return `<script type="module">${source}</script>`;
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

test('transform rewrites dynamic import to the runtime helper and import.meta to a frozen resolved object', () => {
  const url = 'https://example.com/app/mod.js';
  const out = transformModuleSource([
    "export function load(name) { return import('./' + name + '.js'); }",
    'export const meta = { url: import.meta.url, resolved: import.meta.resolve("./x.js") };',
  ].join('\n'), { url });
  assert.equal(out.usesDynamicImport, true);
  assert.equal(out.dynamicImportCount, 1);
  assert.equal(out.usesImportMeta, true);
  assert.equal(out.code.includes('import('), false);
  assert.equal(out.code.includes('import.meta.url'), false);
  assert.match(out.code, /__airImportMeta\.url/);
  assert.match(out.code, /__airImportMeta\.resolve/);
  assert.match(out.code, /var __airDynamicImport = function \(specifier, options\) \{/);
  assert.match(out.code, /var __airImportMeta = Object\.freeze\(\{/);
  assert.match(out.code, /url: "https:\/\/example\.com\/app\/mod\.js",/);
});

test('dynamic import evaluates a lazily loaded module and exposes its namespace', async () => {
  const env = await runHtml(scriptForModule([
    "window.__lazyPromise = import('./lazy.js');",
    "window.__lazyPromise.then((ns) => { window.__lazy = { v: ns.v, def: ns.default, meta: ns.metaUrl, keys: Object.keys(ns) }; });",
  ].join('\n')), {
    files: {
      'https://example.com/app/lazy.js': [
        'export const v = 42;',
        "export default 'lazy-default';",
        'export const metaUrl = import.meta.url;',
      ].join('\n'),
    },
  });
  await env.win.__lazyPromise;
  assert.equal(env.summary.failed, 0);
  assert.deepEqual(plain(env.win.__lazy), {
    v: 42,
    def: 'lazy-default',
    meta: 'https://example.com/app/lazy.js',
    keys: ['v', 'default', 'metaUrl'],
  });
  assert.deepEqual(env.loaded.map((l) => l.url), ['https://example.com/app/lazy.js']);
  env.host.dispose();
});

test('dynamic import resolves computed specifiers against the importing module URL', async () => {
  const env = await runHtml('<html><body><script type="module" src="sub/main.js"></script></body></html>', {
    files: {
      'https://example.com/app/sub/main.js': [
        "window.__p = import('../' + 'computed' + '.js');",
        "window.__p.then((ns) => { window.__computed = ns.value; });",
      ].join('\n'),
      'https://example.com/app/computed.js': 'export const value = 7;',
    },
  });
  await env.win.__p;
  assert.equal(env.summary.failed, 0);
  assert.equal(env.win.__computed, 7);
  assert.deepEqual(env.loaded.map((l) => l.url), [
    'https://example.com/app/sub/main.js',
    'https://example.com/app/computed.js',
  ]);
  env.host.dispose();
});

test('repeated and concurrent dynamic imports share one fetch and one evaluation', async () => {
  const env = await runHtml(scriptForModule([
    "const a = import('./shared.js');",
    "const b = import('./shared.js');",
    "window.__both = Promise.all([a, b]);",
    "window.__both.then(([na, nb]) => { window.__shared = { same: na === nb, va: na.v, vb: nb.v }; });",
  ].join('\n')), {
    files: {
      'https://example.com/app/shared.js': 'window.__sharedRuns = (window.__sharedRuns || 0) + 1;\nexport const v = 5;',
    },
  });
  await env.win.__both;
  assert.equal(env.summary.failed, 0);
  assert.equal(env.win.__sharedRuns, 1);
  assert.deepEqual(plain(env.win.__shared), { same: true, va: 5, vb: 5 });
  assert.equal(env.loaded.filter((l) => l.url.endsWith('shared.js')).length, 1);
  env.host.dispose();
});

test('dynamic import loads transitive static dependencies in order', async () => {
  const env = await runHtml(scriptForModule([
    "window.__p = import('./mid.js');",
    "window.__p.then((ns) => { window.__mid = ns.total; });",
  ].join('\n')), {
    files: {
      'https://example.com/app/mid.js': "import { leaf } from './leaf.js';\nexport const total = leaf + 1;",
      'https://example.com/app/leaf.js': 'export const leaf = 10;',
    },
  });
  await env.win.__p;
  assert.equal(env.summary.failed, 0);
  assert.equal(env.win.__mid, 11);
  assert.deepEqual(env.loaded.map((l) => l.url), [
    'https://example.com/app/mid.js',
    'https://example.com/app/leaf.js',
  ]);
  assert.deepEqual(env.calls.map((c) => c.meta.moduleUrl), [
    BASE,
    'https://example.com/app/leaf.js',
    'https://example.com/app/mid.js',
  ]);
  env.host.dispose();
});

test('dynamic import surfaces load, resolve and evaluation failures as structured rejections', async () => {
  const loadFail = await runHtml(scriptForModule([
    "window.__loadP = import('./missing.js');",
    "window.__loadErr = window.__loadP.catch((e) => ({ code: e.code, message: e.message }));",
  ].join('\n')), { files: {} });
  const loadErr = await loadFail.win.__loadErr;
  assert.equal(loadFail.summary.failed, 0);
  assert.equal(loadErr.code, MODULE_ERROR_CODES.LOAD);
  assert.match(loadErr.message, /failed to load/);
  loadFail.host.dispose();

  const bare = await runHtml(scriptForModule([
    "window.__bareP = import('bare-pkg');",
    "window.__bareErr = window.__bareP.catch((e) => ({ code: e.code }));",
  ].join('\n')), { files: {} });
  const bareErr = await bare.win.__bareErr;
  assert.equal(bareErr.code, MODULE_ERROR_CODES.RESOLVE);
  assert.deepEqual(bare.loaded, []);
  bare.host.dispose();

  const empty = await runHtml(scriptForModule([
    "window.__emptyP = import('');",
    "window.__emptyErr = window.__emptyP.catch((e) => ({ code: e.code }));",
  ].join('\n')), { files: {} });
  assert.equal((await empty.win.__emptyErr).code, MODULE_ERROR_CODES.RESOLVE);
  empty.host.dispose();

  const evalFail = await runHtml(scriptForModule([
    "window.__evalP = import('./boom.js');",
    "window.__evalErr = window.__evalP.catch((e) => ({ code: e.code, message: e.message }));",
  ].join('\n')), {
    files: { 'https://example.com/app/boom.js': 'throw new Error("boom from lazy");' },
  });
  const evalErr = await evalFail.win.__evalErr;
  assert.equal(evalErr.code, MODULE_ERROR_CODES.EVALUATE);
  assert.match(evalErr.message, /boom from lazy/);
  assert.equal(evalFail.summary.failed, 0);
  evalFail.host.dispose();
});

test('failed dynamic targets are cached and not refetched for later callers', async () => {
  const env = await runHtml(scriptForModule([
    "window.__seq = (async () => {",
    "  const codes = [];",
    "  try { await import('./missing.js'); } catch (e) { codes.push(e.code); }",
    "  try { await import('./missing.js'); } catch (e) { codes.push(e.code); }",
    "  return codes;",
    "})();",
  ].join('\n')), { files: {} });
  const codes = await env.win.__seq;
  assert.deepEqual(Array.from(codes), [MODULE_ERROR_CODES.LOAD, MODULE_ERROR_CODES.LOAD]);
  assert.equal(env.loaded.filter((l) => l.url.endsWith('missing.js')).length, 1);
  env.host.dispose();
});

test('import.meta.resolve resolves against the module URL and import.meta is frozen', async () => {
  const env = await runHtml([
    '<html><head><base href="/assets/sub/"></head><body>',
    scriptForModule([
      'window.__meta = {',
      '  url: import.meta.url,',
      "  resolved: import.meta.resolve('./dep.js'),",
      "  resolvedParent: import.meta.resolve('../up.js'),",
      '  frozen: Object.isFrozen(import.meta),',
      '  keys: Object.keys(import.meta).sort(),',
      "  resolveType: typeof import.meta.resolve,",
      '};',
    ].join('\n')),
    '<script type="module" src="js/ext.js"></script>',
    '</body></html>',
  ].join(''), {
    files: {
      'https://example.com/assets/sub/js/ext.js': 'window.__extMeta = { url: import.meta.url, resolved: import.meta.resolve("./leaf.js") };',
    },
  });
  assert.equal(env.summary.failed, 0);
  assert.deepEqual(plain(env.win.__meta), {
    url: 'https://example.com/assets/sub/',
    resolved: 'https://example.com/assets/sub/dep.js',
    resolvedParent: 'https://example.com/assets/up.js',
    frozen: true,
    keys: ['resolve', 'url'],
    resolveType: 'function',
  });
  assert.deepEqual(plain(env.win.__extMeta), {
    url: 'https://example.com/assets/sub/js/ext.js',
    resolved: 'https://example.com/assets/sub/js/leaf.js',
  });
  env.host.dispose();
});

test('two inline dynamic imports share one fetch and evaluation while the inline importer stays distinct', async () => {
  const env = await runHtml([
    scriptForModule([
      "window.__first = import('./mod.js');",
      "window.__first.then((ns) => { window.__firstNs = ns; });",
    ].join('\n')),
    scriptForModule([
      "window.__second = import('./mod.js');",
      "window.__second.then((ns) => { window.__secondNs = ns; });",
    ].join('\n')),
  ].join(''), {
    files: {
      'https://example.com/app/mod.js': 'window.__modRuns = (window.__modRuns || 0) + 1;\nexport const v = 3;',
    },
  });
  const first = await env.win.__first;
  const second = await env.win.__second;
  assert.equal(env.summary.failed, 0);
  assert.equal(env.win.__modRuns, 1);
  assert.equal(first, second);
  assert.equal(first.v, 3);
  assert.equal(env.win.__firstNs, first);
  assert.equal(env.win.__secondNs, first);
  assert.equal(env.loaded.filter((l) => l.url.endsWith('mod.js')).length, 1);
  env.host.dispose();
});

test('allowDynamicImport false restores the transform-time rejection through runScripts', async () => {
  const env = await runHtml(scriptForModule("window.__p = import('./lazy.js');"), {
    files: { 'https://example.com/app/lazy.js': 'export const v = 1;' },
    allowDynamicImport: false,
  });
  assert.equal(env.summary.failed, 1);
  assert.equal(env.summary.errors[0].code, MODULE_ERROR_CODES.DYNAMIC_IMPORT);
  assert.equal(env.win.__p, undefined);
  assert.deepEqual(env.loaded, []);
  env.host.dispose();
});
