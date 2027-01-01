import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { MODULE_ERROR_CODES } from '../../src/air-webhost/modules.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const BASE = 'https://example.com/app/index.html';

function setupHost(html, files = {}) {
  const doc = buildDocumentFromHtml(html);
  const host = createAirWebHost({ doc, viewport: VIEWPORT, baseUrl: BASE });
  const context = vm.createContext(host.window);
  const loaded = [];
  const classicMetas = [];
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
  function evaluator(code, contextArg, meta) {
    if (meta && meta.kind === 'classic') classicMetas.push({ meta, url: meta.url });
    return vm.runInContext(code, context, { filename: (meta && (meta.moduleUrl || meta.url)) || undefined });
  }
  return { doc, host, win: host.window, context, loaded, classicMetas, loadBytes, evaluator };
}

test('classic script meta exposes importModuleDynamically resolving against the document base and sharing the module cache', async () => {
  const env = setupHost([
    '<script>window.__classic = true;</script>',
    '<script type="module">import * as ns from "./dep.js"; window.__modNs = ns; window.__modV = ns.v;</script>',
  ].join(''), {
    'https://example.com/app/dep.js': 'window.__depLoads = (window.__depLoads || 0) + 1; export const v = 11;',
  });
  const summary = await env.host.runScripts({ evaluator: env.evaluator, loadBytes: env.loadBytes });
  assert.equal(summary.failed, 0);
  assert.equal(env.classicMetas.length, 1);
  assert.equal(env.classicMetas[0].meta.kind, 'classic');
  assert.equal(env.classicMetas[0].url, BASE);
  const bridge = env.classicMetas[0].meta.importModuleDynamically;
  assert.equal(typeof bridge, 'function');
  assert.equal(env.win.__modV, 11);
  const ns1 = await bridge('./dep.js');
  const ns2 = await bridge('./dep.js');
  assert.equal(ns1, ns2);
  assert.equal(ns1, env.win.__modNs);
  assert.equal(ns1.v, 11);
  assert.equal(env.win.__depLoads, 1);
  assert.equal(env.loaded.filter((entry) => entry.url === 'https://example.com/app/dep.js').length, 1);
  env.host.dispose();
});

test('module evaluator meta does not carry the classic importModuleDynamically bridge', async () => {
  const env = setupHost('<script type="module">import { v } from "./dep.js"; window.__v = v;</script>', {
    'https://example.com/app/dep.js': 'export const v = 2;',
  });
  const moduleMetas = [];
  function evaluator(code, contextArg, meta) {
    moduleMetas.push(meta);
    return vm.runInContext(code, env.context, { filename: meta && (meta.moduleUrl || meta.url) });
  }
  const summary = await env.host.runScripts({ evaluator, loadBytes: env.loadBytes });
  assert.equal(summary.failed, 0);
  assert.equal(env.win.__v, 2);
  assert.equal(moduleMetas.length, 2);
  assert.equal('importModuleDynamically' in moduleMetas[0], false);
  assert.equal('importModuleDynamically' in moduleMetas[1], false);
  env.host.dispose();
});

test('external classic bridge resolves relative specifiers against the script URL', async () => {
  const env = setupHost('<script src="./js/app.js"></script><script src="./other.js"></script>', {
    'https://example.com/app/js/app.js': 'window.__app = true;',
    'https://example.com/app/other.js': 'window.__other = true;',
    'https://example.com/app/js/dep.js': 'export const where = "js";',
    'https://example.com/app/dep.js': 'export const where = "app";',
  });
  const summary = await env.host.runScripts({ evaluator: env.evaluator, loadBytes: env.loadBytes });
  assert.equal(summary.failed, 0);
  assert.deepEqual(env.classicMetas.map((entry) => entry.url), [
    'https://example.com/app/js/app.js',
    'https://example.com/app/other.js',
  ]);
  const fromApp = await env.classicMetas[0].meta.importModuleDynamically('./dep.js');
  const fromOther = await env.classicMetas[1].meta.importModuleDynamically('./dep.js');
  assert.equal(fromApp.where, 'js');
  assert.equal(fromOther.where, 'app');
  assert.notEqual(fromApp, fromOther);
  env.host.dispose();
});

test('classic bridge rejections are structured and options select JSON modules', async () => {
  const env = setupHost('<script>window.__ready = true;</script>', {
    'https://example.com/app/data.js': '{"answer":42}',
    'https://example.com/app/plain.js': 'export const p = 1;',
  });
  const summary = await env.host.runScripts({ evaluator: env.evaluator, loadBytes: env.loadBytes });
  assert.equal(summary.failed, 0);
  const bridge = env.classicMetas[0].meta.importModuleDynamically;
  const jsonNs = await bridge('./data.js', { with: { type: 'json' } });
  assert.equal(jsonNs.default.answer, 42);
  const plainNs = await bridge('./plain.js');
  assert.equal(plainNs.p, 1);
  await assert.rejects(bridge('./data.js'), (err) => {
    assert.equal(err.name, 'TypeError');
    assert.equal(err.code, MODULE_ERROR_CODES.SYNTAX);
    assert.match(err.message, /already loaded as a JSON module/);
    assert.equal(err.dependencyUrl, 'https://example.com/app/data.js');
    assert.equal(err.importerUrl, BASE);
    return true;
  });
  await assert.rejects(bridge('./plain.js', { with: { type: 'json' } }), (err) => {
    assert.equal(err.name, 'TypeError');
    assert.equal(err.code, MODULE_ERROR_CODES.SYNTAX);
    assert.match(err.message, /not of type "json"/);
    assert.equal(err.dependencyUrl, 'https://example.com/app/plain.js');
    return true;
  });
  await assert.rejects(bridge('./missing.js'), (err) => {
    assert.equal(err.code, MODULE_ERROR_CODES.LOAD);
    assert.equal(err.importerUrl, BASE);
    assert.equal(err.specifier, './missing.js');
    return true;
  });
  assert.equal(env.loaded.filter((entry) => entry.url === 'https://example.com/app/data.js').length, 1);
  assert.equal(env.loaded.filter((entry) => entry.url === 'https://example.com/app/plain.js').length, 1);
  env.host.dispose();
});

test('classic bridge re-attributes cached dependency failures to the script base URL', async () => {
  const env = setupHost('<script>window.__ready = true;</script>', {
    'https://example.com/app/broken.js': "throw new Error('bridge boom');",
  });
  const summary = await env.host.runScripts({ evaluator: env.evaluator, loadBytes: env.loadBytes });
  assert.equal(summary.failed, 0);
  const bridge = env.classicMetas[0].meta.importModuleDynamically;
  const check = (err) => {
    assert.equal(err.code, MODULE_ERROR_CODES.EVALUATE);
    assert.equal(err.moduleUrl, 'https://example.com/app/broken.js');
    assert.equal(err.importerUrl, BASE);
    assert.match(err.message, /Module https:\/\/example\.com\/app\/broken\.js imported by https:\/\/example\.com\/app\/index\.html failed to evaluate: bridge boom/);
    assert.match(err.cause && err.cause.message, /bridge boom/);
    return true;
  };
  await assert.rejects(bridge('./broken.js'), check);
  await assert.rejects(bridge('./broken.js'), check);
  assert.equal(env.loaded.filter((entry) => entry.url === 'https://example.com/app/broken.js').length, 1);
  env.host.dispose();
});

test('post-dispose classic bridge rejects with a structured error and does not fetch or evaluate', async () => {
  const env = setupHost('<script>window.__ready = true;</script>', {
    'https://example.com/app/dep.js': 'export const v = 99;',
  });
  const summary = await env.host.runScripts({ evaluator: env.evaluator, loadBytes: env.loadBytes });
  assert.equal(summary.failed, 0);
  const bridge = env.classicMetas[0].meta.importModuleDynamically;
  env.host.dispose();
  env.host.dispose();
  const loadedBefore = env.loaded.length;
  await assert.rejects(bridge('./dep.js'), (err) => {
    assert.equal(err.code, MODULE_ERROR_CODES.EVALUATE);
    assert.equal(err.importerUrl, BASE);
    assert.equal(err.specifier, './dep.js');
    assert.match(err.message, /host has been disposed/);
    return true;
  });
  assert.equal(env.loaded.length, loadedBefore);
});

test('post-dispose classic bridge rejects even for an already-evaluated namespace without refetching or re-evaluating', async () => {
  const env = setupHost('<script>window.__ready = true;</script>', {
    'https://example.com/app/dep.js': 'window.__depEvals = (window.__depEvals || 0) + 1; export const v = 7;',
  });
  const summary = await env.host.runScripts({ evaluator: env.evaluator, loadBytes: env.loadBytes });
  assert.equal(summary.failed, 0);
  const bridge = env.classicMetas[0].meta.importModuleDynamically;
  const ns = await bridge('./dep.js');
  assert.equal(ns.v, 7);
  assert.equal(env.win.__depEvals, 1);
  assert.equal(env.loaded.filter((entry) => entry.url === 'https://example.com/app/dep.js').length, 1);
  env.host.dispose();
  const loadedBefore = env.loaded.length;
  await assert.rejects(bridge('./dep.js'), (err) => {
    assert.equal(err.code, MODULE_ERROR_CODES.EVALUATE);
    assert.equal(err.importerUrl, BASE);
    assert.equal(err.specifier, './dep.js');
    assert.match(err.message, /host has been disposed/);
    return true;
  });
  assert.equal(ns.v, 7);
  assert.equal(env.win.__depEvals, 1);
  assert.equal(env.loaded.length, loadedBefore);
});

test('classic dynamic import failure raised by the evaluator is reported and later scripts and load proceed', async () => {
  const env = setupHost('<script>import("./x.js");</script><script>window.__later = true;</script>');
  const events = [];
  env.doc.addEventListener('DOMContentLoaded', () => events.push('DOMContentLoaded'));
  env.win.addEventListener('load', () => events.push('load'));
  function evaluator(code, contextArg, meta) {
    if (meta && meta.kind === 'classic' && code.includes('import(')) {
      const err = new Error('A dynamic import callback was not specified.');
      err.code = 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING';
      throw err;
    }
    return vm.runInContext(code, env.context, { filename: meta && meta.url });
  }
  const summary = await env.host.runScripts({ evaluator, loadBytes: env.loadBytes });
  assert.equal(summary.failed, 1);
  assert.equal(summary.executed, 1);
  assert.equal(env.win.__later, true);
  assert.equal(summary.errors[0].phase, 'evaluate');
  assert.equal(summary.errors[0].code, 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING');
  assert.deepEqual(events, ['DOMContentLoaded', 'load']);
  assert.equal(env.doc.readyState, 'complete');
  env.host.dispose();
});
