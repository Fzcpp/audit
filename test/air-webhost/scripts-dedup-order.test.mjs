import test from 'node:test';
import assert from 'node:assert/strict';

import { collectScriptElements } from '../../src/air-webhost/scripts.mjs';
import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const BASE_URL = 'https://example.com/app/index.html?x=1#top';

function docFrom(html) {
  return buildDocumentFromHtml(html);
}

function utf8Bytes(text) {
  return Uint8Array.from(Buffer.from(text, 'utf8'));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function trackUnhandledRejections() {
  const seen = [];
  const handler = (reason) => { seen.push(reason); };
  process.on('unhandledRejection', handler);
  return {
    seen,
    async settle() {
      await new Promise((resolve) => { setTimeout(resolve, 25); });
      process.removeListener('unhandledRejection', handler);
    },
  };
}

function makeHost(html, options = {}) {
  const doc = docFrom(html);
  const evalCalls = [];
  const loadCalls = [];
  const evaluator = options.evaluator || ((code, context, meta) => {
    evalCalls.push({ code, meta: { ...meta } });
  });
  const loader = options.loader || (async () => { throw new Error('unexpected load'); });
  const loadBytes = (url, meta) => {
    loadCalls.push({ url, meta: meta ? { ...meta } : null });
    return loader(url, meta);
  };
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    baseUrl: BASE_URL,
    evaluator,
    loadBytes,
  });
  return { doc, host, win: host.window, evalCalls, loadCalls };
}

function attachOutcomeCounters(el) {
  const counts = { loadListener: 0, errorListener: 0, onloadProp: 0, onerrorProp: 0, events: [] };
  el.addEventListener('load', (event) => {
    counts.loadListener += 1;
    counts.events.push(['load', event.target === el, event.bubbles]);
  });
  el.addEventListener('error', (event) => {
    counts.errorListener += 1;
    counts.events.push(['error', event.target === el, event.bubbles]);
  });
  el.onload = () => { counts.onloadProp += 1; };
  el.onerror = () => { counts.onerrorProp += 1; };
  return counts;
}

test('non-async external scripts A then B load and evaluate in document order even when B resolves first', async () => {
  const events = [];
  const env = makeHost(
    '<html><body><script src="a.js"></script><script src="b.js"></script></body></html>',
    {
      evaluator: (code) => { events.push('eval:' + code); },
      loader: async (url) => {
        if (url.endsWith('/a.js')) {
          events.push('load:a:start');
          await new Promise((resolve) => { setTimeout(resolve, 20); });
          events.push('load:a:done');
          return utf8Bytes('A()');
        }
        events.push('load:b:start');
        return utf8Bytes('B()');
      },
    },
  );
  const summary = await env.host.runScripts();
  // The serial queue must not even start loading B until A has evaluated.
  assert.deepEqual(events, ['load:a:start', 'load:a:done', 'eval:A()', 'load:b:start', 'eval:B()']);
  assert.deepEqual(env.loadCalls.map((c) => c.url), [
    'https://example.com/app/a.js',
    'https://example.com/app/b.js',
  ]);
  assert.equal(summary.executed, 2);
  assert.equal(summary.failed, 0);
  assert.deepEqual(summary.entries.map((e) => e.status), ['executed', 'executed']);
  env.host.dispose();
});

test('duplicate classic external src in one run is loaded and evaluated once; each element fires load once and error never', async () => {
  const env = makeHost(
    '<html><body><script src="dup.js"></script><script>between()</script><script src="dup.js"></script></body></html>',
    {
      loader: async (url) => {
        assert.equal(url, 'https://example.com/app/dup.js');
        return utf8Bytes('dup()');
      },
    },
  );
  const scripts = collectScriptElements(env.doc);
  assert.equal(scripts.length, 3);
  const first = attachOutcomeCounters(scripts[0]);
  const second = attachOutcomeCounters(scripts[2]);
  const summary = await env.host.runScripts();
  assert.equal(env.loadCalls.length, 1);
  assert.equal(env.loadCalls[0].url, 'https://example.com/app/dup.js');
  assert.deepEqual(env.evalCalls.map((c) => c.code), ['dup()', 'between()']);
  assert.equal(summary.executed, 3);
  assert.equal(summary.failed, 0);
  assert.deepEqual(summary.entries.map((e) => [e.index, e.src, e.status]), [
    [0, 'https://example.com/app/dup.js', 'executed'],
    [1, null, 'executed'],
    [2, 'https://example.com/app/dup.js', 'executed'],
  ]);
  for (const counts of [first, second]) {
    assert.equal(counts.loadListener, 1);
    assert.equal(counts.onloadProp, 1);
    assert.equal(counts.errorListener, 0);
    assert.equal(counts.onerrorProp, 0);
    assert.deepEqual(counts.events, [['load', true, false]]);
  }
  env.host.dispose();
});

test('duplicate classic src spelled differently but resolving to the same URL is deduped by resolved URL', async () => {
  const env = makeHost(
    '<html><body><script src="js/dup.js"></script><script src="./js/dup.js"></script><script src="/app/js/dup.js"></script></body></html>',
    { loader: async () => utf8Bytes('dup()') },
  );
  const summary = await env.host.runScripts();
  assert.deepEqual(env.loadCalls.map((c) => c.url), ['https://example.com/app/js/dup.js']);
  assert.deepEqual(env.evalCalls.map((c) => c.code), ['dup()']);
  assert.equal(summary.executed, 3);
  assert.equal(summary.failed, 0);
  assert.deepEqual(summary.entries.map((e) => e.src), [
    'https://example.com/app/js/dup.js',
    'https://example.com/app/js/dup.js',
    'https://example.com/app/js/dup.js',
  ]);
  env.host.dispose();
});

test('same classic path with different query strings are distinct scripts and each evaluates', async () => {
  const env = makeHost(
    '<html><body><script src="dup.js?v=1"></script><script src="dup.js?v=2"></script></body></html>',
    { loader: async (url) => utf8Bytes(url.endsWith('v=1') ? 'one()' : 'two()') },
  );
  const summary = await env.host.runScripts();
  assert.deepEqual(env.loadCalls.map((c) => c.url), [
    'https://example.com/app/dup.js?v=1',
    'https://example.com/app/dup.js?v=2',
  ]);
  assert.deepEqual(env.evalCalls.map((c) => c.code), ['one()', 'two()']);
  assert.equal(summary.executed, 2);
  env.host.dispose();
});

test('identical inline scripts are not deduped: each inline element evaluates', async () => {
  const env = makeHost(
    '<html><body><script>same()</script><script>same()</script></body></html>',
  );
  const summary = await env.host.runScripts();
  assert.deepEqual(env.evalCalls.map((c) => c.code), ['same()', 'same()']);
  assert.equal(summary.executed, 2);
  assert.equal(env.loadCalls.length, 0);
  env.host.dispose();
});

test('duplicate async classic src shares one in-flight load and one evaluation', async () => {
  const gate = deferred();
  const env = makeHost(
    '<html><body><script async src="dup.js"></script><script async src="dup.js"></script></body></html>',
    { loader: () => gate.promise },
  );
  const scripts = collectScriptElements(env.doc);
  const first = attachOutcomeCounters(scripts[0]);
  const second = attachOutcomeCounters(scripts[1]);
  const promise = env.host.runScripts();
  // Both async plans start immediately, but the second must join the
  // in-flight load instead of invoking the loader again.
  assert.equal(env.loadCalls.length, 1);
  gate.resolve(utf8Bytes('dup()'));
  const summary = await withTimeout(promise, 1000, 'async duplicate run');
  assert.equal(env.loadCalls.length, 1);
  assert.deepEqual(env.evalCalls.map((c) => c.code), ['dup()']);
  assert.equal(summary.executed, 2);
  assert.equal(summary.failed, 0);
  assert.deepEqual(summary.entries.map((e) => e.status), ['executed', 'executed']);
  for (const counts of [first, second]) {
    assert.equal(counts.loadListener, 1);
    assert.equal(counts.errorListener, 0);
    assert.equal(counts.onloadProp, 1);
    assert.equal(counts.onerrorProp, 0);
  }
  env.host.dispose();
});

test('successful external script fires element load once after evaluation and error never', async () => {
  const order = [];
  const env = makeHost(
    '<html><body><script src="ok.js"></script></body></html>',
    {
      evaluator: (code) => { order.push('eval:' + code); },
      loader: async () => utf8Bytes('ok()'),
    },
  );
  const [el] = collectScriptElements(env.doc);
  const counts = attachOutcomeCounters(el);
  el.addEventListener('load', () => order.push('element-load'));
  const summary = await env.host.runScripts();
  assert.equal(summary.executed, 1);
  assert.equal(summary.failed, 0);
  assert.deepEqual(order, ['eval:ok()', 'element-load']);
  assert.equal(counts.loadListener, 1);
  assert.equal(counts.onloadProp, 1);
  assert.equal(counts.errorListener, 0);
  assert.equal(counts.onerrorProp, 0);
  assert.deepEqual(counts.events, [['load', true, false]]);
  assert.equal(env.doc.readyState, 'complete');
  env.host.dispose();
});

test('failed external load fires element error once and load never, records the failure, and does not hang or leak a rejection', async () => {
  const tracker = trackUnhandledRejections();
  const env = makeHost(
    '<html><body><script src="bad.js"></script><script>after()</script></body></html>',
    {
      loader: async () => { throw new Error('network down'); },
    },
  );
  const [badEl] = collectScriptElements(env.doc);
  const counts = attachOutcomeCounters(badEl);
  const lifecycle = [];
  env.doc.addEventListener('DOMContentLoaded', () => lifecycle.push('dcl'));
  env.win.addEventListener('load', () => lifecycle.push('window-load'));
  const summary = await withTimeout(env.host.runScripts(), 1000, 'failed load run');
  assert.equal(summary.executed, 1);
  assert.equal(summary.failed, 1);
  assert.equal(summary.errors.length, 1);
  assert.equal(summary.errors[0].phase, 'load');
  assert.equal(summary.errors[0].code, 'SCRIPT_LOAD_ERROR');
  assert.equal(summary.errors[0].src, 'https://example.com/app/bad.js');
  assert.match(summary.errors[0].message, /Script load failed for https:\/\/example\.com\/app\/bad\.js: network down/);
  assert.deepEqual(summary.entries.map((e) => e.status), ['failed', 'executed']);
  assert.deepEqual(env.evalCalls.map((c) => c.code), ['after()']);
  assert.equal(counts.errorListener, 1);
  assert.equal(counts.onerrorProp, 1);
  assert.equal(counts.loadListener, 0);
  assert.equal(counts.onloadProp, 0);
  assert.deepEqual(counts.events, [['error', true, false]]);
  assert.deepEqual(lifecycle, ['dcl', 'window-load']);
  assert.equal(env.doc.readyState, 'complete');
  await tracker.settle();
  assert.deepEqual(tracker.seen, []);
  env.host.dispose();
});

test('duplicate failing classic src loads once, evaluates never, and fails each element with its own error event', async () => {
  const tracker = trackUnhandledRejections();
  let loaderCalls = 0;
  const env = makeHost(
    '<html><body><script src="bad.js"></script><script src="bad.js"></script><script>tail()</script></body></html>',
    {
      loader: async () => {
        loaderCalls += 1;
        throw new Error('boom load');
      },
    },
  );
  const scripts = collectScriptElements(env.doc);
  const first = attachOutcomeCounters(scripts[0]);
  const second = attachOutcomeCounters(scripts[1]);
  const summary = await withTimeout(env.host.runScripts(), 1000, 'duplicate failed load run');
  assert.equal(loaderCalls, 1);
  assert.equal(env.loadCalls.length, 1);
  assert.deepEqual(env.evalCalls.map((c) => c.code), ['tail()']);
  assert.equal(summary.executed, 1);
  assert.equal(summary.failed, 2);
  assert.equal(summary.errors.length, 2);
  assert.deepEqual(summary.errors.map((e) => [e.phase, e.code, e.index, e.src]), [
    ['load', 'SCRIPT_LOAD_ERROR', 0, 'https://example.com/app/bad.js'],
    ['load', 'SCRIPT_LOAD_ERROR', 1, 'https://example.com/app/bad.js'],
  ]);
  assert.deepEqual(summary.entries.map((e) => e.status), ['failed', 'failed', 'executed']);
  for (const counts of [first, second]) {
    assert.equal(counts.errorListener, 1);
    assert.equal(counts.onerrorProp, 1);
    assert.equal(counts.loadListener, 0);
    assert.equal(counts.onloadProp, 0);
  }
  await tracker.settle();
  assert.deepEqual(tracker.seen, []);
  env.host.dispose();
});

test('evaluation failure of an external script reports to the window only: no element load and no element error', async () => {
  const env = makeHost(
    '<html><body><script src="throws.js"></script><script>after()</script></body></html>',
    {
      evaluator: (code) => {
        envEval.push(code);
        if (code === 'explode()') throw new Error('eval boom');
      },
      loader: async () => utf8Bytes('explode()'),
    },
  );
  const envEval = [];
  const [el] = collectScriptElements(env.doc);
  const counts = attachOutcomeCounters(el);
  const summary = await env.host.runScripts();
  assert.deepEqual(envEval, ['explode()', 'after()']);
  assert.equal(summary.executed, 1);
  assert.equal(summary.failed, 1);
  assert.equal(summary.errors.length, 1);
  assert.equal(summary.errors[0].phase, 'evaluate');
  assert.equal(summary.errors[0].code, 'SCRIPT_EVALUATION_ERROR');
  assert.equal(env.host.errors.length, 1);
  assert.deepEqual(summary.entries.map((e) => e.status), ['failed', 'executed']);
  assert.equal(counts.loadListener, 0);
  assert.equal(counts.errorListener, 0);
  assert.equal(counts.onloadProp, 0);
  assert.equal(counts.onerrorProp, 0);
  env.host.dispose();
});

test('duplicate classic src whose evaluation throws is evaluated once and both entries fail without element events', async () => {
  const evaluated = [];
  const env = makeHost(
    '<html><body><script src="throws.js"></script><script src="throws.js"></script></body></html>',
    {
      evaluator: (code) => {
        evaluated.push(code);
        throw new Error('always throws');
      },
      loader: async () => utf8Bytes('explode()'),
    },
  );
  const scripts = collectScriptElements(env.doc);
  const first = attachOutcomeCounters(scripts[0]);
  const second = attachOutcomeCounters(scripts[1]);
  const summary = await env.host.runScripts();
  assert.deepEqual(evaluated, ['explode()']);
  assert.equal(env.loadCalls.length, 1);
  assert.equal(summary.executed, 0);
  assert.equal(summary.failed, 2);
  assert.equal(summary.errors.length, 2);
  assert.deepEqual(summary.errors.map((e) => e.phase), ['evaluate', 'evaluate']);
  assert.deepEqual(summary.entries.map((e) => e.status), ['failed', 'failed']);
  for (const counts of [first, second]) {
    assert.equal(counts.loadListener, 0);
    assert.equal(counts.errorListener, 0);
    assert.equal(counts.onloadProp, 0);
    assert.equal(counts.onerrorProp, 0);
  }
  env.host.dispose();
});

test('classic dedup is per runScripts call: a second run loads and evaluates the external script again', async () => {
  let loaderCalls = 0;
  const env = makeHost(
    '<html><body><script src="lib.js"></script></body></html>',
    {
      loader: async () => {
        loaderCalls += 1;
        return utf8Bytes('lib()');
      },
    },
  );
  const first = await env.host.runScripts();
  const second = await env.host.runScripts();
  assert.equal(first.executed, 1);
  assert.equal(second.executed, 1);
  assert.equal(loaderCalls, 2);
  assert.deepEqual(env.evalCalls.map((c) => c.code), ['lib()', 'lib()']);
  env.host.dispose();
});

test('duplicate module src is evaluated once and each element fires load once', async () => {
  const env = makeHost(
    '<html><body><script type="module" src="m.js"></script><script type="module" src="m.js"></script></body></html>',
    { loader: async () => utf8Bytes('modOk()') },
  );
  const scripts = collectScriptElements(env.doc);
  const first = attachOutcomeCounters(scripts[0]);
  const second = attachOutcomeCounters(scripts[1]);
  const summary = await env.host.runScripts();
  assert.deepEqual(env.evalCalls.map((c) => c.code), ['modOk()']);
  assert.equal(summary.executed, 2);
  assert.equal(summary.failed, 0);
  assert.deepEqual(summary.entries.map((e) => e.status), ['executed', 'executed']);
  for (const counts of [first, second]) {
    assert.equal(counts.loadListener, 1);
    assert.equal(counts.onloadProp, 1);
    assert.equal(counts.errorListener, 0);
    assert.equal(counts.onerrorProp, 0);
  }
  env.host.dispose();
});

test('failed module load fires element error once and load never for the direct entry', async () => {
  const tracker = trackUnhandledRejections();
  const env = makeHost(
    '<html><body><script type="module" src="gone.mjs"></script><script>after()</script></body></html>',
    {
      loader: async () => { throw new Error('module 404'); },
    },
  );
  const [el] = collectScriptElements(env.doc);
  const counts = attachOutcomeCounters(el);
  const summary = await withTimeout(env.host.runScripts(), 1000, 'failed module load run');
  assert.equal(summary.failed, 1);
  assert.equal(summary.executed, 1);
  assert.deepEqual(summary.entries.map((e) => e.status), ['failed', 'executed']);
  assert.equal(counts.errorListener, 1);
  assert.equal(counts.onerrorProp, 1);
  assert.equal(counts.loadListener, 0);
  assert.equal(counts.onloadProp, 0);
  await tracker.settle();
  assert.deepEqual(tracker.seen, []);
  env.host.dispose();
});
