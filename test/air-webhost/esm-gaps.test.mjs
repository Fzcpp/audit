import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { transformModuleSource } from '../../src/air-webhost/modules.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

const BASE = 'https://example.com/app/index.html';

function setupHost(html, files = {}) {
  const doc = buildDocumentFromHtml(html);
  const host = createAirWebHost({ doc, viewport: { width: 800, height: 600, dpr: 1 }, baseUrl: BASE });
  const context = vm.createContext(host.window);
  const evaluator = function evaluate(code, contextArg, meta) {
    return new vm.Script(code, { filename: meta && meta.moduleUrl ? meta.moduleUrl : undefined }).runInContext(context);
  };
  const loaded = [];
  function loadBytes(url, meta) {
    loaded.push({ url, phase: meta && meta.phase });
    if (Object.prototype.hasOwnProperty.call(files, url)) {
      const value = files[url];
      return Promise.resolve(typeof value === 'function' ? value(url, meta) : value);
    }
    const err = new Error(`404 not found: ${url}`);
    err.status = 404;
    return Promise.reject(err);
  }
  return { doc, host, win: host.window, evaluator, loadBytes, loaded };
}

async function runHtml(html, files = {}) {
  const env = setupHost(html, files);
  const summary = await env.host.runScripts({ evaluator: env.evaluator, loadBytes: env.loadBytes });
  await new Promise((resolve) => setTimeout(resolve, 20));
  return { ...env, summary };
}

function assertSyntaxError(fn, pattern) {
  assert.throws(fn, (err) => {
    assert.equal(err.code, 'MODULE_SYNTAX_ERROR');
    assert.match(err.message, pattern);
    return true;
  });
}

test('duplicate import attribute clauses are rejected at transform time', () => {
  const bad = [
    'import d from "./d.json" with {} with {};',
    'import d from "./d.json" with { type: "json" } with { type: "json" };',
    'import d from "./d.json" assert { type: "json" } with { type: "json" };',
    'export { v } from "./d.json" with {} with {};',
    'export * from "./d.json" with {} with {};',
    'export * as ns from "./d.json" with {} assert {};',
  ];
  for (const src of bad) {
    assertSyntaxError(() => transformModuleSource(src, { url: BASE }), /duplicate import attribute clause/);
  }
  const good = [
    'import d from "./d.json" with { type: "json" };',
    'import d from "./d.json" assert { type: "json" };',
    'import d from "./d.json" with {};',
    'import d from "./d.json"; const with2 = 1;',
  ];
  for (const src of good) {
    assert.doesNotThrow(() => transformModuleSource(src, { url: BASE }), src);
  }
  assertSyntaxError(
    () => transformModuleSource('import d from "./d.json" with { type: "json", type: "json" };', { url: BASE }),
    /duplicate import attribute "type"/,
  );
});

test('cached source load failures are re-attributed to each dynamic caller with one fetch', async () => {
  const env = await runHtml(
    '<script type="module" src="./e1.js"></script><script type="module" src="./e2.js"></script>',
    {
      'https://example.com/app/e1.js': 'window.__p = import.source("./missing.wasm").then(() => { window.__r1 = "ok"; }, (e) => { window.__e1 = { code: e.code, importerUrl: e.importerUrl, specifier: e.specifier, message: e.message, cause: e.cause && e.cause.message }; });',
      'https://example.com/app/e2.js': 'window.__p = import.source("./missing.wasm").then(() => { window.__r2 = "ok"; }, (e) => { window.__e2 = { code: e.code, importerUrl: e.importerUrl, specifier: e.specifier, message: e.message, cause: e.cause && e.cause.message }; });',
    },
  );
  assert.equal(env.win.__r1, undefined);
  assert.equal(env.win.__r2, undefined);
  assert.equal(env.win.__e1.code, 'MODULE_LOAD_ERROR');
  assert.equal(env.win.__e1.importerUrl, 'https://example.com/app/e1.js');
  assert.equal(env.win.__e1.specifier, './missing.wasm');
  assert.match(env.win.__e1.message, /imported by https:\/\/example\.com\/app\/e1\.js/);
  assert.equal(env.win.__e2.code, 'MODULE_LOAD_ERROR');
  assert.equal(env.win.__e2.importerUrl, 'https://example.com/app/e2.js');
  assert.equal(env.win.__e2.specifier, './missing.wasm');
  assert.match(env.win.__e2.message, /imported by https:\/\/example\.com\/app\/e2\.js/);
  assert.match(env.win.__e2.cause, /404 not found/);
  assert.equal(env.loaded.filter((l) => l.url === 'https://example.com/app/missing.wasm').length, 1);
});

test('cached non-Wasm source failures keep SyntaxError identity with per-caller importer', async () => {
  const env = await runHtml(
    '<script type="module">import "./e1.js"; import "./e2.js";</script>',
    {
      'https://example.com/app/e1.js': 'window.__p = import.source("./data.json").then(() => { window.__r1 = "ok"; }, (e) => { window.__e1 = { name: e.name, code: e.code, importerUrl: e.importerUrl }; });',
      'https://example.com/app/e2.js': 'window.__q = import.source("./data.json").then(() => { window.__r2 = "ok"; }, (e) => { window.__e2 = { name: e.name, code: e.code, importerUrl: e.importerUrl }; });',
      'https://example.com/app/data.json': '{"a": 1}',
    },
  );
  assert.equal(env.win.__e1.name, 'SyntaxError');
  assert.equal(env.win.__e1.code, 'MODULE_SYNTAX_ERROR');
  assert.equal(env.win.__e1.importerUrl, 'https://example.com/app/e1.js');
  assert.equal(env.win.__e2.name, 'SyntaxError');
  assert.equal(env.win.__e2.code, 'MODULE_SYNTAX_ERROR');
  assert.equal(env.win.__e2.importerUrl, 'https://example.com/app/e2.js');
  assert.equal(env.loaded.filter((l) => l.url === 'https://example.com/app/data.json').length, 1);
});
