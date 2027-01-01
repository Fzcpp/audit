import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import {
  collectScriptElements,
  decodeUtf8Bytes,
  detectModuleImportsExports,
} from '../../src/air-webhost/scripts.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { EVENT_PHASE } from '../../src/air-vnode/events.mjs';
import { createRecordingEvaluator, createFakePlatform } from './helpers.mjs';

const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const BASE_URL = 'https://example.com/app/index.html?x=1#top';

function docFrom(html) {
  return buildDocumentFromHtml(html);
}

function utf8Bytes(text) {
  return Uint8Array.from(Buffer.from(text, 'utf8'));
}

function toArrayBuffer(text) {
  const bytes = utf8Bytes(text);
  return bytes.buffer;
}

test('runScripts requires an injected evaluator and validates options before running', async () => {
  const doc = docFrom('<html><body><script>one()</script></body></html>');
  const host = createAirWebHost({ doc, viewport: VIEWPORT, baseUrl: BASE_URL });
  await assert.rejects(host.runScripts(), /requires an injected evaluator/);
  await assert.rejects(host.runScripts('nope'), TypeError);
  assert.equal(doc.readyState, 'complete');
  assert.equal(host.errors.length, 0);
  host.dispose();
});

test('inline classic scripts execute in document order with this=window and window globals', async () => {
  const doc = docFrom('<html><head><script>first()</script></head><body><script>second()</script><script type="text/javascript">third()</script></body></html>');
  const recorder = createRecordingEvaluator({
    run(record, code, context) {
      context.order = context.order || [];
      context.order.push(code);
      context.count = (context.count || 0) + 1;
      assert.equal(context.document, doc);
      assert.equal(context, record.context);
    },
  });
  const host = createAirWebHost({ doc, viewport: VIEWPORT, baseUrl: BASE_URL, evaluator: recorder.evaluate });
  const summary = await host.runScripts();
  assert.equal(summary.executed, 3);
  assert.equal(summary.failed, 0);
  assert.equal(summary.skipped, 0);
  assert.equal(summary.stopped, false);
  assert.deepEqual(summary.errors, []);
  assert.deepEqual(recorder.calls.map((c) => c.code), ['first()', 'second()', 'third()']);
  for (const call of recorder.calls) {
    assert.equal(call.thisIsWindow, true);
    assert.equal(call.contextIsWindow, true);
    assert.equal(call.meta.kind, 'classic');
    assert.equal(call.meta.type, 'inline');
    assert.equal(call.meta.deferred, false);
    assert.equal(call.meta.url, BASE_URL);
  }
  assert.deepEqual(recorder.calls.map((c) => c.meta.index), [0, 1, 2]);
  assert.deepEqual(host.window.order, ['first()', 'second()', 'third()']);
  assert.equal(host.window.count, 3);
  assert.deepEqual(summary.entries.map((e) => [e.kind, e.type, e.status]), [
    ['inline', 'classic', 'executed'],
    ['inline', 'classic', 'executed'],
    ['inline', 'classic', 'executed'],
  ]);
  host.dispose();
});

test('inline classic scripts and lifecycle run synchronously when evaluator and loader are synchronous', () => {
  const doc = docFrom('<html><body><script>a()</script><script>b()</script></body></html>');
  const calls = [];
  const events = [];
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    evaluator: (code) => { calls.push(code); },
  });
  doc.addEventListener('DOMContentLoaded', () => events.push('dcl'));
  host.window.addEventListener('load', () => events.push('load'));
  const promise = host.runScripts();
  assert.equal(typeof promise.then, 'function');
  assert.deepEqual(calls, ['a()', 'b()']);
  assert.deepEqual(events, ['dcl', 'load']);
  assert.equal(doc.readyState, 'complete');
  return promise.then((summary) => {
    assert.equal(summary.executed, 2);
    assert.equal(summary.failed, 0);
    host.dispose();
  });
});

test('external classic scripts resolve against baseUrl, decode UTF-8 bytes and run in order', async () => {
  const doc = docFrom('<html><head><script src="js/a.js"></script></head><body><script>inline()</script><script src="//cdn.example.com/b.js"></script><script src="../c.js"></script></body></html>');
  const loaded = [];
  const recorder = createRecordingEvaluator();
  const loader = async (url, meta) => {
    loaded.push({ url, meta });
    if (url === 'https://example.com/app/js/a.js') return utf8Bytes('\ufefffirst(); // 中文');
    if (url === 'https://cdn.example.com/b.js') return toArrayBuffer('second();');
    if (url === 'https://example.com/c.js') return 'third();';
    throw new Error('unexpected url ' + url);
  };
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    baseUrl: BASE_URL,
    evaluator: recorder.evaluate,
    loadBytes: loader,
  });
  const summary = await host.runScripts();
  assert.equal(summary.executed, 4);
  assert.equal(summary.failed, 0);
  assert.deepEqual(loaded.map((l) => l.url), [
    'https://example.com/app/js/a.js',
    'https://cdn.example.com/b.js',
    'https://example.com/c.js',
  ]);
  assert.equal(loaded[0].meta.kind, 'classic');
  assert.equal(loaded[0].meta.type, 'external');
  assert.equal(loaded[0].meta.rawSrc, 'js/a.js');
  assert.equal(loaded[0].meta.src, 'https://example.com/app/js/a.js');
  assert.deepEqual(recorder.calls.map((c) => c.code), [
    'first(); // 中文',
    'inline()',
    'second();',
    'third();',
  ]);
  assert.deepEqual(recorder.calls.map((c) => [c.meta.type, c.meta.src]), [
    ['external', 'https://example.com/app/js/a.js'],
    ['inline', null],
    ['external', 'https://cdn.example.com/b.js'],
    ['external', 'https://example.com/c.js'],
  ]);
  assert.deepEqual(summary.entries.map((e) => [e.kind, e.type, e.src, e.status]), [
    ['external', 'classic', 'https://example.com/app/js/a.js', 'executed'],
    ['inline', 'classic', null, 'executed'],
    ['external', 'classic', 'https://cdn.example.com/b.js', 'executed'],
    ['external', 'classic', 'https://example.com/c.js', 'executed'],
  ]);
  host.dispose();
});

test('classic scripts execute before deferred module scripts in document order', async () => {
  const doc = docFrom('<html><head><script type="module">mod1()</script><script>classic1()</script></head><body><script type="module" src="mod2.js"></script><script>classic2()</script></body></html>');
  const recorder = createRecordingEvaluator();
  const loaded = [];
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    baseUrl: BASE_URL,
    evaluator: recorder.evaluate,
    loadBytes: async (url) => {
      loaded.push(url);
      return utf8Bytes('mod2()');
    },
  });
  const summary = await host.runScripts();
  assert.deepEqual(loaded, ['https://example.com/app/mod2.js']);
  assert.deepEqual(recorder.calls.map((c) => c.code), ['classic1()', 'classic2()', 'mod1()', 'mod2()']);
  assert.deepEqual(recorder.calls.map((c) => [c.meta.kind, c.meta.deferred, c.meta.type]), [
    ['classic', false, 'inline'],
    ['classic', false, 'inline'],
    ['module', true, 'inline'],
    ['module', true, 'external'],
  ]);
  assert.deepEqual(summary.entries.map((e) => [e.index, e.type, e.kind, e.status]), [
    [0, 'module', 'inline', 'executed'],
    [1, 'classic', 'inline', 'executed'],
    [2, 'module', 'external', 'executed'],
    [3, 'classic', 'inline', 'executed'],
  ]);
  assert.equal(summary.executed, 4);
  host.dispose();
});

test('detectModuleImportsExports ignores comments, strings, templates, regexes and property names', () => {
  assert.equal(detectModuleImportsExports('const a = 1; a();'), null);
  assert.equal(detectModuleImportsExports('// import x from "y"\nconst s = "export const z = 1";'), null);
  assert.equal(detectModuleImportsExports("const t = `import x from 'm'; export default 1;`;"), null);
  assert.equal(detectModuleImportsExports('const re = /import\\s*\\(/; const re2 = /export/;'), null);
  assert.equal(detectModuleImportsExports('const obj = { import: 1, export: 2 }; obj.import; obj.export;'), null);
  assert.equal(detectModuleImportsExports('const imported = 1; const exported = 2;'), null);
  assert.deepEqual(detectModuleImportsExports('import x from "m";'), { construct: 'import', detail: 'import declaration' });
  assert.deepEqual(detectModuleImportsExports('import "side";'), { construct: 'import', detail: 'import declaration' });
  assert.deepEqual(detectModuleImportsExports("const p = import('./x.js');"), { construct: 'import', detail: 'dynamic import' });
  assert.deepEqual(detectModuleImportsExports('const u = import.meta.url;'), { construct: 'import', detail: 'import declaration' });
  assert.deepEqual(detectModuleImportsExports('export default 1;'), { construct: 'export', detail: 'export declaration' });
  assert.deepEqual(detectModuleImportsExports('export{a};'), { construct: 'export', detail: 'export declaration' });
  assert.deepEqual(detectModuleImportsExports('export * from "m";'), { construct: 'export', detail: 'export declaration' });
});

test('module scripts with import/export syntax are transformed and execute instead of failing', async () => {
  const doc = docFrom('<html><body>'
    + '<script type="module">import x from "./x.js";</script>'
    + '<script type="module">export const y = 1;</script>'
    + '<script type="module">const s = "import a"; // export b</script>'
    + '<script type="module" src="mod-ext.js"></script>'
    + '<script type="module">const re = /import/; ok();</script>'
    + '</body></html>');
  const recorder = createRecordingEvaluator();
  const loaded = [];
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    baseUrl: BASE_URL,
    evaluator: recorder.evaluate,
    loadBytes: async (url) => {
      loaded.push(url);
      if (url.endsWith('/x.js')) return utf8Bytes('export default 0;');
      return utf8Bytes('export const z = 2;');
    },
  });
  const summary = await host.runScripts();
  assert.equal(summary.executed, 5);
  assert.equal(summary.failed, 0);
  assert.equal(summary.errors.length, 0);
  assert.equal(host.errors.length, 0);
  assert.deepEqual(loaded, [
    'https://example.com/app/x.js',
    'https://example.com/app/mod-ext.js',
  ]);
  assert.deepEqual(summary.entries.map((e) => e.status), ['executed', 'executed', 'executed', 'executed', 'executed']);
  assert.equal(summary.entries[0].moduleUrl, BASE_URL);
  assert.deepEqual(summary.entries[0].dependencies, ['https://example.com/app/x.js']);
  assert.deepEqual(summary.entries[0].imports.map((i) => [i.specifier, i.url, i.bindings]), [
    ['./x.js', 'https://example.com/app/x.js', [{ imported: 'default', local: 'x' }]],
  ]);
  assert.deepEqual(summary.entries[1].exports, ['y']);
  assert.deepEqual(summary.entries[3].exports, ['z']);
  assert.equal(summary.entries[3].moduleUrl, 'https://example.com/app/mod-ext.js');
  // Dependency module x.js evaluated before its importer; raw modules without
  // module syntax keep their exact source text.
  assert.equal(recorder.calls[0].meta.moduleRole, 'dependency');
  assert.equal(recorder.calls[0].meta.moduleUrl, 'https://example.com/app/x.js');
  assert.match(recorder.calls[0].code, /rawExports/);
  assert.equal(recorder.calls[1].meta.moduleRole, 'entry');
  assert.match(recorder.calls[1].code, /__airImport_/);
  assert.match(recorder.calls[2].code, /rawExports/);
  assert.match(recorder.calls[2].code, /const y = 1;/);
  assert.equal(recorder.calls[3].code, 'const s = "import a"; // export b');
  assert.match(recorder.calls[4].code, /rawExports/);
  assert.equal(recorder.calls[5].code, 'const re = /import/; ok();');
  host.dispose();
});

test('DOMContentLoaded on document then load on window with readyState transitions', async () => {
  const doc = docFrom('<html><body><script>boot()</script></body></html>');
  const lifecycle = [];
  const recorder = createRecordingEvaluator({
    run(record, code, context) {
      lifecycle.push(['script:' + context.document.readyState]);
    },
  });
  const host = createAirWebHost({ doc, viewport: VIEWPORT, baseUrl: BASE_URL, evaluator: recorder.evaluate });
  const win = host.window;
  doc.addEventListener('DOMContentLoaded', (event) => {
    lifecycle.push(['doc:dcl', event.target === doc, event.bubbles, doc.readyState]);
  });
  win.addEventListener('DOMContentLoaded', (event) => {
    lifecycle.push(['win:dcl', event.target === doc, event.currentTarget === win, event.eventPhase, doc.readyState]);
  });
  win.addEventListener('load', (event) => {
    lifecycle.push(['win:load', event.target === win, doc.readyState]);
  });
  win.onload = (event) => {
    lifecycle.push(['onload', event.target === win]);
  };
  const summary = await host.runScripts();
  assert.equal(summary.executed, 1);
  assert.deepEqual(lifecycle, [
    ['script:loading'],
    ['doc:dcl', true, true, 'interactive'],
    ['win:dcl', true, true, EVENT_PHASE.BUBBLING_PHASE, 'interactive'],
    ['win:load', true, 'complete'],
    ['onload', true],
  ]);
  assert.equal(doc.readyState, 'complete');
  host.dispose();
});

test('document DOMContentLoaded listener stopPropagation prevents window DOMContentLoaded delivery', async () => {
  const doc = docFrom('<html><body><script>noop()</script></body></html>');
  const recorder = createRecordingEvaluator();
  const host = createAirWebHost({ doc, viewport: VIEWPORT, evaluator: recorder.evaluate });
  const seen = [];
  doc.addEventListener('DOMContentLoaded', (event) => {
    seen.push('doc');
    event.stopPropagation();
  });
  host.window.addEventListener('DOMContentLoaded', () => seen.push('win-dcl'));
  host.window.addEventListener('load', () => seen.push('win-load'));
  await host.runScripts();
  assert.deepEqual(seen, ['doc', 'win-load']);
  host.dispose();
});

test('evaluation errors dispatch ErrorEvent and window.onerror, then continue later scripts', async () => {
  const doc = docFrom('<html><body><script>THROW_ONE</script><script>OK</script><script>THROW_TWO</script></body></html>');
  const errorOne = new Error('boom one');
  const errorTwo = new Error('boom two');
  const recorder = createRecordingEvaluator({
    run(record, code, context) {
      if (code === 'THROW_ONE') throw errorOne;
      if (code === 'THROW_TWO') throw errorTwo;
      context.ranOk = true;
    },
  });
  const host = createAirWebHost({ doc, viewport: VIEWPORT, baseUrl: BASE_URL, evaluator: recorder.evaluate });
  const win = host.window;
  const errorEvents = [];
  const onerrorCalls = [];
  win.addEventListener('error', (event) => {
    errorEvents.push({
      type: event.type,
      message: event.message,
      filename: event.filename,
      error: event.error,
      cancelable: event.cancelable,
      targetIsWindow: event.target === win,
    });
  });
  win.onerror = (message, filename, lineno, colno, error) => {
    onerrorCalls.push({ message, filename, lineno, colno, error });
  };
  const summary = await host.runScripts();
  assert.equal(summary.executed, 1);
  assert.equal(summary.failed, 2);
  assert.equal(summary.errors.length, 2);
  assert.equal(host.errors.length, 2);
  assert.equal(summary.errors[0], host.errors[0]);
  assert.equal(host.window.ranOk, true);
  assert.deepEqual(summary.errors.map((e) => [e.phase, e.code, e.index, e.src]), [
    ['evaluate', 'SCRIPT_EVALUATION_ERROR', 0, null],
    ['evaluate', 'SCRIPT_EVALUATION_ERROR', 2, null],
  ]);
  assert.equal(summary.errors[0].message, 'boom one');
  assert.equal(summary.errors[0].error, errorOne);
  assert.equal(summary.errors[0].filename, BASE_URL);
  assert.equal(errorEvents.length, 2);
  assert.deepEqual(errorEvents[0], {
    type: 'error',
    message: 'boom one',
    filename: BASE_URL,
    error: errorOne,
    cancelable: true,
    targetIsWindow: true,
  });
  assert.equal(onerrorCalls.length, 2);
  assert.equal(onerrorCalls[0].message, 'boom one');
  assert.equal(onerrorCalls[0].filename, BASE_URL);
  assert.equal(onerrorCalls[0].lineno, 0);
  assert.equal(onerrorCalls[0].colno, 0);
  assert.equal(onerrorCalls[0].error, errorOne);
  assert.deepEqual(summary.entries.map((e) => e.status), ['failed', 'executed', 'failed']);
  host.dispose();
});

test('preventDefault on the window error event suppresses window.onerror', async () => {
  const doc = docFrom('<html><body><script>THROW</script></body></html>');
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    evaluator: () => { throw new Error('handled upstream'); },
  });
  let onerrorCalls = 0;
  host.window.addEventListener('error', (event) => { event.preventDefault(); });
  host.window.onerror = () => { onerrorCalls += 1; };
  const summary = await host.runScripts();
  assert.equal(summary.failed, 1);
  assert.equal(host.errors.length, 1);
  assert.equal(onerrorCalls, 0);
  host.dispose();
});

test('external script load failure records a structured error and continues by default', async () => {
  const doc = docFrom('<html><body><script src="missing.js"></script><script>after()</script><script src="good.js"></script></body></html>');
  const loaded = [];
  const recorder = createRecordingEvaluator();
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    baseUrl: BASE_URL,
    evaluator: recorder.evaluate,
    loadBytes: async (url) => {
      loaded.push(url);
      if (url.endsWith('missing.js')) throw new Error('404 not found');
      return utf8Bytes('good()');
    },
  });
  const errorEvents = [];
  host.window.addEventListener('error', (event) => errorEvents.push(event.message));
  const summary = await host.runScripts();
  assert.deepEqual(loaded, [
    'https://example.com/app/missing.js',
    'https://example.com/app/good.js',
  ]);
  assert.equal(summary.executed, 2);
  assert.equal(summary.failed, 1);
  assert.equal(summary.stopped, false);
  assert.equal(summary.errors.length, 1);
  const rec = summary.errors[0];
  assert.equal(rec.phase, 'load');
  assert.equal(rec.code, 'SCRIPT_LOAD_ERROR');
  assert.equal(rec.src, 'https://example.com/app/missing.js');
  assert.equal(rec.filename, 'https://example.com/app/missing.js');
  assert.equal(rec.index, 0);
  assert.match(rec.message, /Script load failed for https:\/\/example\.com\/app\/missing\.js: 404 not found/);
  assert.ok(rec.error instanceof Error);
  assert.equal(errorEvents.length, 1);
  assert.match(errorEvents[0], /Script load failed/);
  assert.deepEqual(recorder.calls.map((c) => c.code), ['after()', 'good()']);
  assert.deepEqual(summary.entries.map((e) => e.status), ['failed', 'executed', 'executed']);
  host.dispose();
});

test('stopOnError halts remaining scripts and marks them stopped while lifecycle events still fire', async () => {
  const doc = docFrom('<html><body><script src="bad.js"></script><script>never()</script><script src="good.js"></script></body></html>');
  const loaded = [];
  const recorder = createRecordingEvaluator();
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    baseUrl: BASE_URL,
    evaluator: recorder.evaluate,
    loadBytes: async (url) => {
      loaded.push(url);
      throw new Error('load failed');
    },
  });
  let domContentLoaded = 0;
  let load = 0;
  doc.addEventListener('DOMContentLoaded', () => { domContentLoaded += 1; });
  host.window.addEventListener('load', () => { load += 1; });
  const summary = await host.runScripts({ stopOnError: true });
  assert.equal(summary.stopped, true);
  assert.equal(summary.executed, 0);
  assert.equal(summary.failed, 1);
  assert.equal(summary.errors.length, 1);
  assert.deepEqual(loaded, ['https://example.com/app/bad.js']);
  assert.deepEqual(recorder.calls, []);
  assert.deepEqual(summary.entries.map((e) => e.status), ['failed', 'stopped', 'stopped']);
  assert.equal(domContentLoaded, 1);
  assert.equal(load, 1);
  host.dispose();
});

test('external script without any loader fails with SCRIPT_LOADER_MISSING', async () => {
  const doc = docFrom('<html><body><script src="lib.js"></script></body></html>');
  const recorder = createRecordingEvaluator();
  const host = createAirWebHost({ doc, viewport: VIEWPORT, baseUrl: BASE_URL, evaluator: recorder.evaluate });
  const summary = await host.runScripts();
  assert.equal(summary.executed, 0);
  assert.equal(summary.failed, 1);
  assert.equal(summary.errors.length, 1);
  assert.equal(summary.errors[0].phase, 'load');
  assert.equal(summary.errors[0].code, 'SCRIPT_LOADER_MISSING');
  assert.equal(summary.errors[0].src, 'https://example.com/app/lib.js');
  assert.match(summary.errors[0].message, /no loader available/);
  assert.deepEqual(recorder.calls, []);
  host.dispose();
});

test('loader returning unsupported data fails that script with SCRIPT_LOAD_ERROR', async () => {
  const doc = docFrom('<html><body><script src="lib.js"></script><script>ok()</script></body></html>');
  const recorder = createRecordingEvaluator();
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    baseUrl: BASE_URL,
    evaluator: recorder.evaluate,
    loadBytes: async () => 12345,
  });
  const summary = await host.runScripts();
  assert.equal(summary.executed, 1);
  assert.equal(summary.failed, 1);
  assert.equal(summary.errors[0].code, 'SCRIPT_LOAD_ERROR');
  assert.match(summary.errors[0].message, /loader returned unsupported data/);
  assert.deepEqual(recorder.calls.map((c) => c.code), ['ok()']);
  host.dispose();
});

test('runScripts options override host evaluator and loader; promise evaluators are awaited', async () => {
  const doc = docFrom('<html><body><script>INLINE</script><script src="lib.js"></script></body></html>');
  let hostEvaluatorCalls = 0;
  let hostLoaderCalls = 0;
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    baseUrl: BASE_URL,
    evaluator: () => { hostEvaluatorCalls += 1; },
    loadBytes: async () => { hostLoaderCalls += 1; return utf8Bytes('host()'); },
  });
  const order = [];
  const runEvaluator = async (code, context, meta) => {
    await Promise.resolve();
    order.push([code, meta.type, context === host.window]);
  };
  const loaderCalls = [];
  const summary = await host.runScripts({
    evaluate: runEvaluator,
    loadBytes: async (url) => {
      loaderCalls.push(url);
      return utf8Bytes('runLoaded()');
    },
  });
  assert.equal(summary.executed, 2);
  assert.equal(hostEvaluatorCalls, 0);
  assert.equal(hostLoaderCalls, 0);
  assert.deepEqual(loaderCalls, ['https://example.com/app/lib.js']);
  assert.deepEqual(order, [
    ['INLINE', 'inline', true],
    ['runLoaded()', 'external', true],
  ]);

  const failing = await host.runScripts({
    evaluate: () => Promise.reject(new Error('async fail')),
  });
  assert.equal(failing.executed, 0);
  assert.equal(failing.failed, 2);
  assert.equal(failing.errors.length, 2);
  assert.equal(failing.errors[0].message, 'async fail');
  host.dispose();
});

test('runScripts accepts a bare evaluator function and awaits its promise', async () => {
  const doc = docFrom('<html><body><script>a()</script><script>b()</script></body></html>');
  const host = createAirWebHost({ doc, viewport: VIEWPORT });
  const calls = [];
  const summary = await host.runScripts(async (code, context) => {
    await Promise.resolve();
    calls.push([code, context === host.window]);
  });
  assert.equal(summary.executed, 2);
  assert.deepEqual(calls, [['a()', true], ['b()', true]]);
  host.dispose();
});

test('host loader resolution: loadBytes > loadScript > fetchBytes > platform.fetchBytes', async () => {
  const doc1 = docFrom('<html><body><script src="lib.js"></script></body></html>');
  const rec1 = createRecordingEvaluator();
  const calls1 = [];
  const host1 = createAirWebHost({
    doc: doc1,
    viewport: VIEWPORT,
    baseUrl: BASE_URL,
    evaluator: rec1.evaluate,
    loadBytes: async (url) => { calls1.push(['loadBytes', url]); return utf8Bytes('fromLoadBytes()'); },
    loadScript: async () => { throw new Error('loadScript should not run'); },
    fetchBytes: async () => { throw new Error('fetchBytes should not run'); },
    platform: { fetchBytes: async () => { throw new Error('platform.fetchBytes should not run'); } },
  });
  const s1 = await host1.runScripts();
  assert.equal(s1.executed, 1);
  assert.equal(rec1.calls[0].code, 'fromLoadBytes()');
  assert.deepEqual(calls1, [['loadBytes', 'https://example.com/app/lib.js']]);
  host1.dispose();

  const doc2 = docFrom('<html><body><script src="lib.js"></script></body></html>');
  const rec2 = createRecordingEvaluator();
  const calls2 = [];
  const host2 = createAirWebHost({
    doc: doc2,
    viewport: VIEWPORT,
    baseUrl: BASE_URL,
    evaluator: rec2.evaluate,
    loadScript: async (url) => { calls2.push(['loadScript', url]); return utf8Bytes('fromLoadScript()'); },
    fetchBytes: async () => { throw new Error('fetchBytes should not run'); },
  });
  const s2 = await host2.runScripts();
  assert.equal(s2.executed, 1);
  assert.equal(rec2.calls[0].code, 'fromLoadScript()');
  assert.deepEqual(calls2, [['loadScript', 'https://example.com/app/lib.js']]);
  host2.dispose();

  const doc3 = docFrom('<html><body><script src="lib.js"></script></body></html>');
  const rec3 = createRecordingEvaluator();
  const calls3 = [];
  const host3 = createAirWebHost({
    doc: doc3,
    viewport: VIEWPORT,
    baseUrl: BASE_URL,
    evaluator: rec3.evaluate,
    fetchBytes: async (url) => { calls3.push(url); return utf8Bytes('fromFetchBytes()'); },
  });
  const s3 = await host3.runScripts();
  assert.equal(s3.executed, 1);
  assert.equal(rec3.calls[0].code, 'fromFetchBytes()');
  assert.deepEqual(calls3, ['https://example.com/app/lib.js']);
  host3.dispose();

  const doc4 = docFrom('<html><body><script src="lib.js"></script></body></html>');
  const rec4 = createRecordingEvaluator();
  const platformCalls = [];
  const host4 = createAirWebHost({
    doc: doc4,
    viewport: VIEWPORT,
    baseUrl: BASE_URL,
    evaluator: rec4.evaluate,
    platform: {
      fetchBytes: async (url) => { platformCalls.push(url); return utf8Bytes('fromPlatform()'); },
    },
  });
  const s4 = await host4.runScripts();
  assert.equal(s4.executed, 1);
  assert.equal(rec4.calls[0].code, 'fromPlatform()');
  assert.deepEqual(platformCalls, ['https://example.com/app/lib.js']);
  host4.dispose();
});

test('unsupported script types are skipped without evaluation or errors', async () => {
  const doc = docFrom('<html><body>'
    + '<script type="application/json">{"a":1}</script>'
    + '<script type="text/template">tpl</script>'
    + '<script type="importmap">{}</script>'
    + '<script type="">ok1()</script>'
    + '<script type="text/javascript; charset=utf-8">ok2()</script>'
    + '</body></html>');
  const recorder = createRecordingEvaluator();
  const host = createAirWebHost({ doc, viewport: VIEWPORT, evaluator: recorder.evaluate });
  const summary = await host.runScripts();
  assert.equal(summary.executed, 2);
  assert.equal(summary.failed, 0);
  assert.equal(summary.skipped, 3);
  assert.equal(summary.errors.length, 0);
  assert.deepEqual(recorder.calls.map((c) => c.code), ['ok1()', 'ok2()']);
  assert.deepEqual(summary.entries.map((e) => [e.index, e.status, e.scriptType]), [
    [0, 'skipped', 'application/json'],
    [1, 'skipped', 'text/template'],
    [2, 'skipped', 'importmap'],
    [3, 'executed', 'text/javascript'],
    [4, 'executed', 'text/javascript'],
  ]);
  assert.match(summary.entries[0].reason, /unsupported script type/);
  host.dispose();
});

test('script with src ignores inline text and resolves the external URL', async () => {
  const doc = docFrom('<html><body><script src="lib.js">inlineIgnored()</script></body></html>');
  const recorder = createRecordingEvaluator();
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    baseUrl: BASE_URL,
    evaluator: recorder.evaluate,
    loadBytes: async () => utf8Bytes('loaded()'),
  });
  const summary = await host.runScripts();
  assert.equal(summary.executed, 1);
  assert.deepEqual(recorder.calls.map((c) => c.code), ['loaded()']);
  assert.equal(recorder.calls[0].meta.type, 'external');
  assert.equal(summary.entries[0].kind, 'external');
  assert.equal(summary.entries[0].src, 'https://example.com/app/lib.js');
  host.dispose();
});

test('empty document still dispatches DOMContentLoaded then load without an evaluator', async () => {
  const doc = createVirtualDocument();
  const host = createAirWebHost({ doc, viewport: VIEWPORT });
  const order = [];
  doc.addEventListener('DOMContentLoaded', () => order.push('dcl:' + doc.readyState));
  host.window.addEventListener('load', () => order.push('load:' + doc.readyState));
  const summary = await host.runScripts();
  assert.deepEqual(summary, {
    executed: 0,
    failed: 0,
    skipped: 0,
    stopped: false,
    errors: [],
    entries: [],
  });
  assert.deepEqual(order, ['dcl:interactive', 'load:complete']);
  host.dispose();
});

test('window.onload exceptions are captured as onload errors after load listeners', async () => {
  const doc = createVirtualDocument();
  const host = createAirWebHost({ doc, viewport: VIEWPORT, baseUrl: BASE_URL, evaluator: () => {} });
  const order = [];
  host.window.addEventListener('load', () => order.push('load-listener'));
  host.window.onload = () => {
    order.push('onload');
    throw new Error('onload boom');
  };
  const summary = await host.runScripts();
  assert.deepEqual(order, ['load-listener', 'onload']);
  assert.equal(summary.failed, 0);
  assert.equal(summary.errors.length, 1);
  assert.equal(host.errors.length, 1);
  assert.equal(summary.errors[0], host.errors[0]);
  assert.equal(host.errors[0].phase, 'onload');
  assert.equal(host.errors[0].message, 'onload boom');
  assert.equal(host.errors[0].filename, BASE_URL);
  host.dispose();
});

test('decodeUtf8Bytes handles strings, BOM, multibyte, views, arrays and invalid bytes', () => {
  assert.equal(decodeUtf8Bytes('plain text'), 'plain text');
  const bytes = utf8Bytes('\ufeffhéllo 中文 😀');
  assert.equal(decodeUtf8Bytes(bytes), 'héllo 中文 😀');
  const exact = utf8Bytes('héllo 中文 😀');
  assert.equal(decodeUtf8Bytes(exact.buffer), 'héllo 中文 😀');
  const backing = Uint8Array.from([0x78, 0x61, 0x62, 0x79]);
  assert.equal(decodeUtf8Bytes(new Uint8Array(backing.buffer, 1, 2)), 'ab');
  assert.equal(decodeUtf8Bytes([0x41, 0x42, 0x43]), 'ABC');
  assert.equal(decodeUtf8Bytes(Uint8Array.from([0xff, 0x61])), '\ufffda');
  assert.equal(decodeUtf8Bytes(Uint8Array.from([0xe4, 0xb8])), '\ufffd\ufffd');
  assert.equal(decodeUtf8Bytes(42), null);
  assert.equal(decodeUtf8Bytes(null), null);
  assert.equal(decodeUtf8Bytes(undefined), null);
});

test('platform fetchBytes loader and fake platform coexist for timer-free script runs', async () => {
  const doc = docFrom('<html><body><script src="assets/app.js"></script></body></html>');
  const platform = createFakePlatform({ start: 0 });
  platform.fetchBytes = async () => utf8Bytes('platformRun()');
  const recorder = createRecordingEvaluator();
  const host = createAirWebHost({
    doc,
    platform,
    viewport: VIEWPORT,
    baseUrl: BASE_URL,
    evaluator: recorder.evaluate,
  });
  const summary = await host.runScripts();
  assert.equal(summary.executed, 1);
  assert.equal(recorder.calls[0].code, 'platformRun()');
  assert.equal(recorder.calls[0].meta.src, 'https://example.com/app/assets/app.js');
  host.dispose();
});

test('injected options.fetch loads external scripts and supports Response-like arrayBuffer results', async () => {
  const doc = docFrom('<html><body><script src="app.js"></script><script>after()</script></body></html>');
  const recorder = createRecordingEvaluator();
  const fetched = [];
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    baseUrl: BASE_URL,
    evaluator: recorder.evaluate,
    fetch: async (url) => {
      fetched.push(url);
      return { ok: true, status: 200, arrayBuffer: async () => toArrayBuffer('fetched()') };
    },
  });
  const summary = await host.runScripts();
  assert.deepEqual(fetched, ['https://example.com/app/app.js']);
  assert.equal(summary.executed, 2);
  assert.equal(summary.failed, 0);
  assert.deepEqual(recorder.calls.map((c) => c.code), ['fetched()', 'after()']);
  assert.equal(recorder.calls[0].meta.type, 'external');
  assert.equal(recorder.calls[0].meta.src, 'https://example.com/app/app.js');
  assert.deepEqual(summary.entries.map((e) => [e.kind, e.src, e.status]), [
    ['external', 'https://example.com/app/app.js', 'executed'],
    ['inline', null, 'executed'],
  ]);
  host.dispose();
});

test('env.fetch with text() responses and platform.fetch are accepted as injected loaders', async () => {
  const doc1 = docFrom('<html><body><script src="text.js"></script></body></html>');
  const rec1 = createRecordingEvaluator();
  const envCalls = [];
  const host1 = createAirWebHost({
    doc: doc1,
    viewport: VIEWPORT,
    baseUrl: BASE_URL,
    evaluator: rec1.evaluate,
    env: {
      fetch: async (url) => {
        envCalls.push(url);
        return { ok: true, status: 200, text: async () => 'fromText()' };
      },
    },
  });
  const s1 = await host1.runScripts();
  assert.equal(s1.executed, 1);
  assert.deepEqual(envCalls, ['https://example.com/app/text.js']);
  assert.deepEqual(rec1.calls.map((c) => c.code), ['fromText()']);
  host1.dispose();

  const doc2 = docFrom('<html><body><script src="plat.js"></script></body></html>');
  const rec2 = createRecordingEvaluator();
  const platformCalls = [];
  const host2 = createAirWebHost({
    doc: doc2,
    viewport: VIEWPORT,
    baseUrl: BASE_URL,
    evaluator: rec2.evaluate,
    platform: {
      fetch: async (url) => {
        platformCalls.push(url);
        return { ok: true, status: 200, text: () => 'fromPlatformFetch()' };
      },
    },
  });
  const s2 = await host2.runScripts();
  assert.equal(s2.executed, 1);
  assert.deepEqual(platformCalls, ['https://example.com/app/plat.js']);
  assert.deepEqual(rec2.calls.map((c) => c.code), ['fromPlatformFetch()']);
  host2.dispose();
});

test('runScripts fetch option overrides loaders and loadBytes may be a fetch returning Response objects', async () => {
  const doc = docFrom('<html><body><script src="lib.js"></script></body></html>');
  let hostLoaderCalls = 0;
  const record = [];
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    baseUrl: BASE_URL,
    evaluator: (code) => { record.push(code); },
    loadBytes: async () => { hostLoaderCalls += 1; return utf8Bytes('host()'); },
  });
  const runFetchCalls = [];
  const summary = await host.runScripts({
    fetch: async (url) => {
      runFetchCalls.push(url);
      return { ok: true, status: 200, arrayBuffer: () => Promise.resolve(toArrayBuffer('runFetch()')) };
    },
  });
  assert.equal(hostLoaderCalls, 0);
  assert.deepEqual(runFetchCalls, ['https://example.com/app/lib.js']);
  assert.deepEqual(record, ['runFetch()']);
  assert.equal(summary.executed, 1);
  host.dispose();

  const doc2 = docFrom('<html><body><script src="direct.js"></script><script src="missing.js"></script><script>tail()</script></body></html>');
  const rec2 = createRecordingEvaluator();
  const directCalls = [];
  const fetchLike = async (url) => {
    directCalls.push(url);
    if (url.endsWith('direct.js')) {
      return { ok: true, status: 200, arrayBuffer: async () => toArrayBuffer('directFetch()') };
    }
    return { ok: false, status: 404, statusText: 'Not Found', arrayBuffer: async () => toArrayBuffer('nope') };
  };
  const host2 = createAirWebHost({
    doc: doc2,
    viewport: VIEWPORT,
    baseUrl: BASE_URL,
    evaluator: rec2.evaluate,
    loadBytes: fetchLike,
  });
  const errorEvents = [];
  host2.window.addEventListener('error', (event) => errorEvents.push(event.message));
  const s2 = await host2.runScripts();
  assert.deepEqual(directCalls, ['https://example.com/app/direct.js', 'https://example.com/app/missing.js']);
  assert.equal(s2.executed, 2);
  assert.equal(s2.failed, 1);
  assert.equal(s2.errors.length, 1);
  assert.equal(s2.errors[0].phase, 'load');
  assert.equal(s2.errors[0].code, 'SCRIPT_LOAD_ERROR');
  assert.equal(s2.errors[0].src, 'https://example.com/app/missing.js');
  assert.match(s2.errors[0].message, /fetch failed \(404\) for https:\/\/example\.com\/app\/missing\.js/);
  assert.equal(errorEvents.length, 1);
  assert.deepEqual(rec2.calls.map((c) => c.code), ['directFetch()', 'tail()']);
  host2.dispose();
});

test('injected fetch rejection records SCRIPT_LOAD_ERROR and later scripts continue', async () => {
  const doc = docFrom('<html><body><script src="fail.js"></script><script>after()</script></body></html>');
  const recorder = createRecordingEvaluator();
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    baseUrl: BASE_URL,
    evaluator: recorder.evaluate,
    fetch: async () => { throw new Error('network down'); },
  });
  const summary = await host.runScripts();
  assert.equal(summary.executed, 1);
  assert.equal(summary.failed, 1);
  assert.equal(summary.errors.length, 1);
  assert.equal(summary.errors[0].code, 'SCRIPT_LOAD_ERROR');
  assert.equal(summary.errors[0].phase, 'load');
  assert.match(summary.errors[0].message, /Script load failed for https:\/\/example\.com\/app\/fail\.js: network down/);
  assert.deepEqual(recorder.calls.map((c) => c.code), ['after()']);
  host.dispose();
});

test('base href element controls external script URL resolution', async () => {
  const doc = docFrom('<html><head><base target="_blank"><base href="/assets/sub/"></head><body><script src="lib.js"></script><script src="https://cdn.example.com/abs.js"></script><script>inline()</script></body></html>');
  const recorder = createRecordingEvaluator();
  const loaded = [];
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    baseUrl: BASE_URL,
    evaluator: recorder.evaluate,
    loadBytes: async (url) => {
      loaded.push(url);
      return utf8Bytes(url.endsWith('lib.js') ? 'baseRelative()' : 'baseAbsolute()');
    },
  });
  const summary = await host.runScripts();
  assert.deepEqual(loaded, ['https://example.com/assets/sub/lib.js', 'https://cdn.example.com/abs.js']);
  assert.deepEqual(recorder.calls.map((c) => c.code), ['baseRelative()', 'baseAbsolute()', 'inline()']);
  assert.equal(recorder.calls[0].meta.src, 'https://example.com/assets/sub/lib.js');
  assert.deepEqual(summary.entries.map((e) => [e.kind, e.src]), [
    ['external', 'https://example.com/assets/sub/lib.js'],
    ['external', 'https://cdn.example.com/abs.js'],
    ['inline', null],
  ]);
  host.dispose();

  const absoluteDoc = docFrom('<html><head><base href="https://static.example.com/game/"></head><body><script src="js/app.js"></script></body></html>');
  const rec2 = createRecordingEvaluator();
  const loaded2 = [];
  const host2 = createAirWebHost({
    doc: absoluteDoc,
    viewport: VIEWPORT,
    baseUrl: BASE_URL,
    evaluator: rec2.evaluate,
    loadBytes: async (url) => {
      loaded2.push(url);
      return utf8Bytes('absoluteBase()');
    },
  });
  const s2 = await host2.runScripts();
  assert.deepEqual(loaded2, ['https://static.example.com/game/js/app.js']);
  assert.deepEqual(rec2.calls.map((c) => c.code), ['absoluteBase()']);
  assert.equal(s2.executed, 1);
  host2.dispose();
});

test('collectScriptElements walks from the document root and includes scripts directly under the document', () => {
  const doc = docFrom('<html><head><script>head()</script></head><body><script>body()</script></body></html>');
  const direct = doc.createElement('script');
  direct.textContent = 'direct()';
  doc.appendChild(direct);
  const elements = collectScriptElements(doc);
  assert.equal(elements.length, 3);
  assert.deepEqual(elements.map((el) => el.textContent), ['head()', 'body()', 'direct()']);
  assert.equal(elements[2], direct);
});

test('scripts directly under the document execute in document order', async () => {
  const doc = docFrom('<html><body><script>first()</script></body></html>');
  const direct = doc.createElement('script');
  direct.textContent = 'last()';
  doc.appendChild(direct);
  const recorder = createRecordingEvaluator();
  const host = createAirWebHost({ doc, viewport: VIEWPORT, evaluator: recorder.evaluate });
  const summary = await host.runScripts();
  assert.deepEqual(recorder.calls.map((c) => c.code), ['first()', 'last()']);
  assert.equal(summary.executed, 2);
  host.dispose();
});

test('DOMContentLoaded runs window capture before document listeners and window bubble after', async () => {
  const doc = docFrom('<html><body><script>boot()</script></body></html>');
  const host = createAirWebHost({ doc, viewport: VIEWPORT, baseUrl: BASE_URL, evaluator: () => {} });
  const win = host.window;
  const log = [];
  win.addEventListener('DOMContentLoaded', (event) => {
    log.push(['win-capture', event.eventPhase, event.target === doc, event.currentTarget === win, doc.readyState]);
  }, true);
  doc.addEventListener('DOMContentLoaded', (event) => {
    log.push(['doc', event.eventPhase, event.target === doc, event.currentTarget === doc, doc.readyState]);
  });
  win.addEventListener('DOMContentLoaded', (event) => {
    log.push(['win-bubble', event.eventPhase, event.target === doc, event.currentTarget === win, doc.readyState]);
  });
  await host.runScripts();
  assert.deepEqual(log, [
    ['win-capture', EVENT_PHASE.CAPTURING_PHASE, true, true, 'interactive'],
    ['doc', EVENT_PHASE.AT_TARGET, true, true, 'interactive'],
    ['win-bubble', EVENT_PHASE.BUBBLING_PHASE, true, true, 'interactive'],
  ]);
  host.dispose();
});

test('DOMContentLoaded stopPropagation at document leaves window capture delivered but skips window bubble', async () => {
  const doc = docFrom('<html><body><script>noop()</script></body></html>');
  const host = createAirWebHost({ doc, viewport: VIEWPORT, evaluator: () => {} });
  const seen = [];
  host.window.addEventListener('DOMContentLoaded', () => seen.push('win-capture'), true);
  doc.addEventListener('DOMContentLoaded', (event) => {
    seen.push('doc');
    event.stopPropagation();
  });
  host.window.addEventListener('DOMContentLoaded', () => seen.push('win-bubble'));
  await host.runScripts();
  assert.deepEqual(seen, ['win-capture', 'doc']);
  host.dispose();
});

test('DOMContentLoaded window capture stopPropagation prevents document listeners', async () => {
  const doc = docFrom('<html><body><script>noop()</script></body></html>');
  const host = createAirWebHost({ doc, viewport: VIEWPORT, evaluator: () => {} });
  const seen = [];
  host.window.addEventListener('DOMContentLoaded', (event) => {
    seen.push('win-capture');
    event.stopPropagation();
  }, true);
  doc.addEventListener('DOMContentLoaded', () => seen.push('doc'));
  host.window.addEventListener('DOMContentLoaded', () => seen.push('win-bubble'));
  await host.runScripts();
  assert.deepEqual(seen, ['win-capture']);
  host.dispose();
});
