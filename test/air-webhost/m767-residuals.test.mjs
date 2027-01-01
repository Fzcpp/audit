import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { createSyntheticModuleForNamespace } from '../../src/air-webhost/scripts.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const BASE = 'https://example.com/app/index.html';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function setupHost(html) {
  const doc = buildDocumentFromHtml(html);
  const host = createAirWebHost({ doc, viewport: VIEWPORT, baseUrl: BASE });
  const context = vm.createContext(host.window);
  return { doc, host, win: host.window, context };
}

function vmEvaluator(context, metas) {
  return function evaluate(code, contextArg, meta) {
    if (metas) metas.push(meta ? { ...meta } : null);
    return vm.runInContext(code, context, { filename: meta && (meta.moduleUrl || meta.url) || undefined });
  };
}

// ---------- R7: nomodule ----------

test('m767 R7: classic nomodule scripts are skipped in a module-capable host (inline and external)', async () => {
  const env = setupHost([
    '<script nomodule>window.__inlineNomodule = true;</script>',
    '<script nomodule src="legacy.js"></script>',
    '<script>window.__plain = true;</script>',
    '<script type="module">window.__mod = true;</script>',
  ].join(''));
  const loaded = [];
  const summary = await env.host.runScripts({
    evaluator: vmEvaluator(env.context),
    loadBytes: (url) => { loaded.push(url); return Promise.resolve('window.__externalNomodule = true;'); },
  });
  assert.equal(summary.failed, 0);
  assert.equal(env.win.__inlineNomodule, undefined);
  assert.equal(env.win.__externalNomodule, undefined);
  assert.equal(env.win.__plain, true);
  assert.equal(env.win.__mod, true);
  assert.deepEqual(loaded, []);
  assert.equal(summary.skipped, 2);
  const nomoduleEntries = summary.entries.filter((e) => e.reason && e.reason.includes('nomodule'));
  assert.equal(nomoduleEntries.length, 2);
  assert.deepEqual(nomoduleEntries.map((e) => e.status), ['skipped', 'skipped']);
  env.host.dispose();
});

test('m767 R7: supportsModules:false runs nomodule classics', async () => {
  const env = setupHost('<script nomodule>window.__legacy = true;</script>');
  const summary = await env.host.runScripts({
    evaluator: vmEvaluator(env.context),
    supportsModules: false,
  });
  assert.equal(summary.failed, 0);
  assert.equal(env.win.__legacy, true);
  assert.equal(summary.skipped, 0);
  env.host.dispose();
});

test('m767 R7: type="module" ignores the nomodule attribute', async () => {
  const env = setupHost('<script type="module" nomodule>window.__modRan = true;</script>');
  const summary = await env.host.runScripts({ evaluator: vmEvaluator(env.context) });
  assert.equal(summary.failed, 0);
  assert.equal(env.win.__modRan, true);
  env.host.dispose();
});

// ---------- R4: async completion order ----------

test('m767 R4: external async scripts execute in fetch-completion order, racing the serial queue', async () => {
  const env = setupHost([
    '<script>window.__o = [];</script>',
    '<script async src="slow.js"></script>',
    '<script async src="fast.js"></script>',
    '<script>window.__o.push("inline-after");</script>',
  ].join(''));
  const slowGate = deferred();
  const loaded = [];
  const summaryPromise = env.host.runScripts({
    evaluator: vmEvaluator(env.context),
    loadBytes: (url) => {
      loaded.push(url);
      if (url.endsWith('slow.js')) return slowGate.promise.then(() => 'window.__o.push("slow-async");');
      return Promise.resolve('window.__o.push("fast-async");');
    },
  });
  // Let the microtask queue drain: the fast async script and the serial
  // inline script run while slow.js is still in flight.
  await new Promise((r) => setTimeout(r, 20));
  // The serial inline script and both async fetches complete in
  // microtask order; what matters is that the slow async script has NOT
  // run yet and that completion order, not document order, decides the
  // async pair. Both fast-async and inline-after are done; slow is not.
  assert.equal(env.win.__o.includes('slow-async'), false);
  assert.deepEqual(Array.from(env.win.__o).sort(), ['fast-async', 'inline-after']);
  slowGate.resolve();
  const summary = await summaryPromise;
  assert.equal(summary.failed, 0);
  assert.equal(summary.executed, 4);
  assert.equal(env.win.__o[env.win.__o.length - 1], 'slow-async');
  assert.deepEqual(Array.from(env.win.__o).sort(), ['fast-async', 'inline-after', 'slow-async']);
  // Both async fetches started immediately, before the serial queue finished.
  assert.deepEqual(loaded, ['https://example.com/app/slow.js', 'https://example.com/app/fast.js']);
  env.host.dispose();
});

test('m767 R4: async failure reports independently and does not block later scripts or lifecycle', async () => {
  const env = setupHost([
    '<script async src="broken.js"></script>',
    '<script>window.__later = true;</script>',
  ].join(''));
  const events = [];
  env.doc.addEventListener('DOMContentLoaded', () => events.push('DOMContentLoaded'));
  env.win.addEventListener('load', () => events.push('load'));
  const summary = await env.host.runScripts({
    evaluator: vmEvaluator(env.context),
    loadBytes: (url) => Promise.reject(new Error(`offline: ${url}`)),
  });
  assert.equal(summary.failed, 1);
  assert.equal(summary.executed, 1);
  assert.equal(env.win.__later, true);
  assert.equal(summary.errors[0].code, 'SCRIPT_LOAD_ERROR');
  assert.deepEqual(events, ['DOMContentLoaded', 'load']);
  env.host.dispose();
});

test('m767 R4: stopOnError from a serial failure marks still-pending async scripts stopped', async () => {
  const env = setupHost([
    '<script async src="slow.js"></script>',
    '<script>throw new Error("serial boom");</script>',
    '<script>window.__never = true;</script>',
  ].join(''));
  const slowGate = deferred();
  const summary = await env.host.runScripts({
    evaluator: vmEvaluator(env.context),
    loadBytes: () => slowGate.promise.then(() => 'window.__slowRan = true;'),
    stopOnError: true,
  });
  assert.equal(summary.stopped, true);
  assert.equal(summary.failed, 1);
  const asyncEntry = summary.entries.find((e) => e.rawSrc === 'slow.js');
  assert.equal(asyncEntry.status, 'stopped');
  slowGate.resolve();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(env.win.__slowRan, undefined);
  assert.equal(env.win.__never, undefined);
  env.host.dispose();
});

// ---------- R5: SyntheticModule bridge ----------

test('m767 R5: createSyntheticModuleForNamespace without a constructor returns the namespace unchanged', () => {
  const ns = { v: 1 };
  assert.equal(createSyntheticModuleForNamespace(ns), ns);
  assert.equal(createSyntheticModuleForNamespace(ns, null), ns);
  assert.equal(createSyntheticModuleForNamespace(null, class {}), null);
});

test('m767 R5: classic meta bridge wraps a host namespace in a real vm.SyntheticModule-shaped adapter', async () => {
  const env = setupHost('<script>window.__ready = true;</script>');
  const metas = [];
  const summary = await env.host.runScripts({
    evaluator: vmEvaluator(env.context, metas),
    loadBytes: (url) => Promise.resolve('export const v = 99;'),
  });
  assert.equal(summary.failed, 0);
  const classicMeta = metas.find((m) => m && m.kind === 'classic');
  assert.equal(typeof classicMeta.createSyntheticModule, 'function');
  const ns = await classicMeta.importModuleDynamically('./dep.js');
  assert.equal(ns.v, 99);
  // With a fake constructor the adapter captures eager values.
  class FakeSynthetic {
    constructor(names, evaluateFn) {
      this.names = names;
      this.exports = {};
      evaluateFn.call({ setExport: (name, value) => { this.exports[name] = value; } });
    }
  }
  const adapter = classicMeta.createSyntheticModule(ns, FakeSynthetic);
  assert.deepEqual(adapter.names, ['v']);
  assert.equal(adapter.exports.v, 99);
  // Default (no constructor supplied through the bridge helper) returns ns.
  assert.equal(classicMeta.createSyntheticModule(ns), ns);
  env.host.dispose();
});

// ---------- R1 fixes: P2-1 module-path bridge reachability ----------

test('m767 r1 P2-1: module evaluator meta carries createSyntheticModule for entry and dependency records', async () => {
  const env = setupHost('<script type="module" src="entry.js"></script>');
  const metas = [];
  const files = {
    'https://example.com/app/entry.js': "import { v } from './dep.js'; window.__depV = v;",
    'https://example.com/app/dep.js': 'export const v = 7;',
  };
  const summary = await env.host.runScripts({
    evaluator: vmEvaluator(env.context, metas),
    loadBytes: (url) => Promise.resolve(files[url]),
  });
  assert.equal(summary.failed, 0);
  assert.equal(env.win.__depV, 7);
  // `metas` is shallow-copied in vmEvaluator, but a function property is
  // carried by reference, so asserting typeof proves the public surface.
  const entryMetaCall = metas.find((m) => m && m.moduleRole === 'entry');
  const depMetaCall = metas.find((m) => m && m.moduleRole === 'dependency');
  assert.ok(entryMetaCall, 'entry module evaluator call recorded');
  assert.ok(depMetaCall, 'dependency module evaluator call recorded');
  assert.equal(typeof entryMetaCall.createSyntheticModule, 'function');
  assert.equal(typeof depMetaCall.createSyntheticModule, 'function');
  // Prove the helpers are functional, not just present.
  class FakeSynthetic {
    constructor(names, evaluateFn) {
      this.names = names;
      this.exports = {};
      evaluateFn.call({ setExport: (name, value) => { this.exports[name] = value; } });
    }
  }
  const entryAdapter = entryMetaCall.createSyntheticModule({ x: 1 }, FakeSynthetic);
  assert.deepEqual(entryAdapter.names, ['x']);
  assert.equal(entryAdapter.exports.x, 1);
  const depAdapter = depMetaCall.createSyntheticModule({ y: 2 }, FakeSynthetic);
  assert.deepEqual(depAdapter.names, ['y']);
  assert.equal(depAdapter.exports.y, 2);
  env.host.dispose();
});

test('m767 r1 P2-1: passthrough module entry meta also carries createSyntheticModule', async () => {
  const env = setupHost('<script type="module">window.__plainMod = true;</script>');
  const metas = [];
  const summary = await env.host.runScripts({ evaluator: vmEvaluator(env.context, metas) });
  assert.equal(summary.failed, 0);
  assert.equal(env.win.__plainMod, true);
  // Passthrough inline modules evaluate the raw code directly with the
  // plan meta. The plan meta for a module does not receive the helper in
  // executePlan (only classics do), so passthrough entry evaluations also
  // go through buildModuleEvalMeta. Find every recorded meta and assert
  // at least one module-kind call carries the helper.
  const moduleMetas = metas.filter((m) => m && m.kind === 'module');
  assert.ok(moduleMetas.length >= 1, 'at least one module evaluation recorded');
  assert.equal(typeof moduleMetas[0].createSyntheticModule, 'function');
  env.host.dispose();
});

// ---------- R1 fixes: P2-2 DOMContentLoaded must not wait for async ----------

test('m767 r1 P2-2: DOMContentLoaded fires after the serial queue while a slow async script is still in flight; load waits', async () => {
  const env = setupHost([
    '<script>window.__order = [];</script>',
    '<script async src="slow.js"></script>',
    '<script>window.__order.push("inline");</script>',
  ].join(''));
  const events = [];
  env.doc.addEventListener('DOMContentLoaded', () => events.push('dcl:' + env.doc.readyState));
  env.win.addEventListener('load', () => events.push('load:' + env.doc.readyState));
  const slowGate = deferred();
  const summaryPromise = env.host.runScripts({
    evaluator: vmEvaluator(env.context),
    loadBytes: (url) => slowGate.promise.then(() => 'window.__order.push("slow-async");'),
  });
  // Let microtasks drain: the serial queue (inline scripts) completes
  // while slow.js is still in flight. Native semantics: DCL fires now;
  // load and the runScripts summary wait for the async script.
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(Array.from(env.win.__order), ['inline']);
  assert.deepEqual(events, ['dcl:interactive']);
  slowGate.resolve();
  const summary = await summaryPromise;
  assert.equal(summary.failed, 0);
  assert.equal(summary.executed, 3);
  assert.deepEqual(Array.from(env.win.__order), ['inline', 'slow-async']);
  assert.deepEqual(events, ['dcl:interactive', 'load:complete']);
  env.host.dispose();
});

test('m767 r1 P2-2: stopOnError halt still dispatches DOMContentLoaded exactly once before stopped entries settle', async () => {
  const env = setupHost([
    '<script async src="slow.js"></script>',
    '<script>throw new Error("serial boom");</script>',
  ].join(''));
  const events = [];
  let dclCount = 0;
  env.doc.addEventListener('DOMContentLoaded', () => { dclCount += 1; events.push('dcl'); });
  env.win.addEventListener('load', () => events.push('load'));
  const slowGate = deferred();
  const summary = await env.host.runScripts({
    evaluator: vmEvaluator(env.context),
    loadBytes: () => slowGate.promise.then(() => 'window.__slowRan = true;'),
    stopOnError: true,
  });
  assert.equal(dclCount, 1);
  assert.deepEqual(events, ['dcl', 'load']);
  assert.equal(summary.stopped, true);
  slowGate.resolve();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(dclCount, 1);
  assert.equal(env.win.__slowRan, undefined);
  env.host.dispose();
});

// ---------- R3: cyclic TLA / post-await snapshot refresh ----------

test('m767 R3: bindings read after an awaited dynamic import observe cyclic partner settled values', async () => {
  const env = setupHost('<script type="module" src="entry.js"></script>');
  const files = {
    'https://example.com/app/entry.js': [
      "import { value } from './partner.js';",
      "const done = import('./changer.js');",
      'await done;',
      'window.__seenAfterAwait = value;',
    ].join('\n'),
    'https://example.com/app/partner.js': [
      "export let value = 'initial';",
      'export function setValue(v) { value = v; }',
    ].join('\n'),
    'https://example.com/app/changer.js': [
      "import { setValue } from './partner.js';",
      "setValue('changed');",
    ].join('\n'),
  };
  const summary = await env.host.runScripts({
    evaluator: vmEvaluator(env.context),
    loadBytes: (url) => Promise.resolve(files[url]),
  });
  assert.equal(summary.failed, 0);
  assert.equal(env.win.__seenAfterAwait, 'changed');
  env.host.dispose();
});
