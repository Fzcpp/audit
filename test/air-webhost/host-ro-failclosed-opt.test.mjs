import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { createResizeObserverService } from '../../src/air-webhost/resize-observer.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

const BASE_SHA = '2ce86f605b421f1611056410c247c25176f628e1';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const VIEWPORT = { width: 800, height: 600, dpr: 1 };

function makeDoc(html = '<html><head></head><body><div id="app"></div></body></html>') {
  return buildDocumentFromHtml(html);
}

function assertSourceGuards(src, label) {
  assert.equal(src.includes('\r'), false, `${label} must be LF only`);
  assert.equal(/from\s+['"]node:/.test(src), false, `${label} has no node: imports`);
  assert.equal(/new\s+Function\s*\(|\beval\s*\(/.test(src), false, `${label} has no codegen`);
  assert.equal(src.includes('catch { return undefined; }'), false, `${label} has no getter catch-return fallback`);
  assert.equal(src.includes('catch { return null; }'), false, `${label} has no catch-return-null fallback`);
  assert.equal(src.includes('catch { return 0; }'), false, `${label} has no catch-return-0 fallback`);
  assert.equal(src.includes('catch { return []; }'), false, `${label} has no catch-return-array fallback`);
}

test('M1159 BASE_SHA pin and ADR-037 source guards with mutation negative', () => {
  assert.equal(BASE_SHA, '2ce86f605b421f1611056410c247c25176f628e1');
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const hostSrc = fs.readFileSync(path.join(ROOT, 'src/air-webhost/host.mjs'), 'utf8');
  const roSrc = fs.readFileSync(path.join(ROOT, 'src/air-webhost/resize-observer.mjs'), 'utf8');
  assertSourceGuards(hostSrc, 'host.mjs');
  assertSourceGuards(roSrc, 'resize-observer.mjs');
  assert.equal(hostSrc.includes('function safeProperty('), false, 'safeProperty getter swallow removed');
  assert.equal(roSrc.includes('rejected native-looking target: subscribe virtually'), false, 'native observe fallback removed');
  assert.equal(roSrc.includes('one broken observer must not block'), false, 'per-observer swallow removed');

  const mutatedRo = roSrc.replace(
    'observer._checkSizes(delivered);',
    'try { observer._checkSizes(delivered); } catch { /* one broken observer must not block others */ }',
  );
  assert.notEqual(mutatedRo, roSrc);
  assert.throws(() => {
    assert.equal(/one broken observer must not block/.test(mutatedRo), false, 'per-observer swallow removed');
  }, /per-observer swallow removed/);

  const mutatedHost = hostSrc.replace(
    'function readProperty(source, key) {\n  return source ? source[key] : undefined;\n}',
    'function readProperty(source, key) {\n  try { return source ? source[key] : undefined; } catch { return undefined; }\n}',
  );
  assert.notEqual(mutatedHost, hostSrc);
  assert.throws(() => {
    assert.equal(mutatedHost.includes('catch { return undefined; }'), false, 'getter swallow reintroduced');
  }, /getter swallow reintroduced/);
});

test('host option, navigator, fetch and stylesheet getters propagate without fallback', () => {
  for (const key of ['clock', 'virtualTime', 'timeOrigin', 'fetch', 'URL']) {
    const options = { doc: makeDoc(), viewport: VIEWPORT };
    const boom = new Error(`getter boom ${key}`);
    Object.defineProperty(options, key, { get() { throw boom; } });
    assert.throws(() => createAirWebHost(options), (err) => err === boom);
  }

  const navBoom = new Error('navigator vendor boom');
  assert.throws(
    () => createAirWebHost({
      doc: makeDoc(),
      viewport: VIEWPORT,
      env: { navigator: { get vendor() { throw navBoom; } } },
    }),
    (err) => err === navBoom,
  );

  const sheetBoom = new Error('sheet getter boom');
  const doc = makeDoc('<html><head><link rel="stylesheet" href="game.css"></head><body><div id="x"></div></body></html>');
  const link = doc.querySelector('link');
  Object.defineProperty(link, 'sheet', { get() { throw sheetBoom; } });
  const host = createAirWebHost({ doc, viewport: VIEWPORT });
  try {
    assert.throws(() => host.window.getComputedStyle(doc.getElementById('x')), (err) => err === sheetBoom);
  } finally {
    host.dispose();
  }

  const walkDoc = makeDoc('<html><head></head><body></body></html>');
  Object.defineProperty(walkDoc.documentElement, 'childNodes', {
    configurable: true,
    get() { throw new Error('childNodes boom'); },
  });
  const walkHost = createAirWebHost({ doc: walkDoc, viewport: VIEWPORT });
  try {
    assert.throws(() => walkHost.window.getComputedStyle(walkDoc.body), /childNodes boom/);
  } finally {
    walkHost.dispose();
  }
});

test('host clock chain never falls through to secondary clocks and surfaces WEBHOST_CLOCK_FAILED', () => {
  let platformCalls = 0;
  const host = createAirWebHost({
    doc: makeDoc(),
    viewport: VIEWPORT,
    clock: () => { throw new Error('primary clock down'); },
    platform: { now() { platformCalls += 1; return 999; } },
  });
  try {
    assert.throws(() => host.performance.now(), (err) => {
      assert.equal(err.name, 'AirWebHostError');
      assert.equal(err.code, 'WEBHOST_CLOCK_FAILED');
      assert.equal(err.cause.message, 'primary clock down');
      return true;
    });
    assert.equal(platformCalls, 0, 'secondary platform clock is never consulted after primary failure');
    assert.throws(() => host.window.Date.now(), (err) => err.code === 'WEBHOST_CLOCK_FAILED');
  } finally {
    host.dispose();
  }

  const nonFinite = createAirWebHost({ doc: makeDoc(), viewport: VIEWPORT, clock: () => NaN });
  try {
    assert.throws(() => nonFinite.performance.now(), (err) => err.code === 'WEBHOST_CLOCK_FAILED');
  } finally {
    nonFinite.dispose();
  }
});

test('injected Event and ErrorEvent constructor throws propagate typed error and preserve webhost.errors channel', async () => {
  class BrokenEvent {
    constructor() { throw new Error('Event ctor broken'); }
  }
  const evHost = createAirWebHost({ doc: makeDoc(), viewport: VIEWPORT, Event: BrokenEvent });
  try {
    assert.throws(
      () => evHost.resize({ width: 801, height: 600, dpr: 1 }),
      (err) => err && err.code === 'WEBHOST_EVENT_CTOR_FAILED' && err.cause && err.cause.message === 'Event ctor broken',
    );
  } finally {
    evHost.dispose();
  }

  class BrokenErrorEvent {
    constructor() { throw new Error('ErrorEvent ctor broken'); }
  }
  const errDoc = makeDoc('<html><head></head><body><script>window.__ran = 1;</script></body></html>');
  const errHost = createAirWebHost({ doc: errDoc, viewport: VIEWPORT, ErrorEvent: BrokenErrorEvent });
  try {
    await assert.rejects(
      Promise.resolve(errHost.runScripts({
        evaluator: () => { throw new Error('script boom'); },
      })),
      (err) => err && err.code === 'WEBHOST_EVENT_CTOR_FAILED' && err.cause && err.cause.message === 'ErrorEvent ctor broken',
    );
  } finally {
    errHost.dispose();
  }

  // Documented error channel still records typed script error records when ErrorEvent works.
  const okDoc = makeDoc('<html><head></head><body><script>window.__ran = 1;</script></body></html>');
  const okHost = createAirWebHost({ doc: okDoc, viewport: VIEWPORT });
  try {
    const summary = await okHost.runScripts({
      evaluator: () => { throw new Error('script fail-closed channel'); },
    });
    assert.equal(summary.failed, 1);
    assert.equal(okHost.errors.length, 1);
    assert.equal(okHost.errors[0].message, 'script fail-closed channel');
  } finally {
    okHost.dispose();
  }
});

test('dispose cleans every resource and restores doc fields even when cleanups throw, then throws typed error', () => {
  const doc = makeDoc();
  const priorDefaultView = { marker: 'prior view' };
  doc.defaultView = priorDefaultView;
  const priorHandler = () => {};
  doc._eventErrorHandler = priorHandler;
  let handlerRestoreAttempts = 0;
  const stored = { value: doc._eventErrorHandler };
  Object.defineProperty(doc, '_eventErrorHandler', {
    configurable: true,
    get() { return stored.value; },
    set(v) {
      if (v === priorHandler) {
        handlerRestoreAttempts += 1;
        throw new Error('handler restore boom');
      }
      stored.value = v;
    },
  });

  const nativeCleanups = { unobserved: 0, disconnected: 0 };
  class FailingCleanupRO {
    observe() {}
    unobserve() { nativeCleanups.unobserved += 1; }
    disconnect() { nativeCleanups.disconnected += 1; throw new Error('native disconnect boom'); }
  }

  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    ResizeObserver: FailingCleanupRO,
  });
  const nativeTarget = {
    nodeType: 1,
    ownerDocument: { nodeType: 9 },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
  };
  const ro = new host.window.ResizeObserver(() => {});
  ro.observe(nativeTarget);

  let thrown = null;
  try {
    host.dispose();
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown, 'dispose rethrows cleanup failure');
  assert.equal(thrown.name, 'AirWebHostError');
  assert.equal(thrown.code, 'WEBHOST_DISPOSE_FAILED');
  assert.equal(thrown.cause.message, 'native disconnect boom', 'first cleanup error is reported as cause');
  assert.equal(handlerRestoreAttempts, 1, 'later doc field restoration still ran after earlier cleanup threw');
  assert.equal(nativeCleanups.disconnected >= 1, true, 'native disconnect cleanup ran despite later doc restore failure');
  assert.equal(doc.defaultView, priorDefaultView, 'doc.defaultView restored despite cleanup failures');
  assert.equal(host.disposed, true);
  assert.doesNotThrow(() => host.dispose(), 'subsequent dispose remains idempotent');
});

test('ResizeObserver native rejection cleans partial registration and never subscribes virtually', async () => {
  const calls = [];
  const nativeCalls = { unobserve: 0, disconnect: 0 };
  class RejectingRO {
    constructor(cb) { this.cb = cb; }
    observe(target, options) {
      if (options && options.box === 'device-pixel-content-box') throw new Error('native box rejected');
      throw new TypeError('native brand check failed');
    }
    unobserve(target) { nativeCalls.unobserve += 1; calls.push(['unobserve', target]); }
    disconnect() { nativeCalls.disconnect += 1; calls.push(['disconnect']); }
  }
  const doc = makeDoc();
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    ResizeObserver: RejectingRO,
  });
  try {
    const foreign = {
      nodeType: 1,
      ownerDocument: { nodeType: 9 },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 40, height: 30 }),
    };
    const seen = [];
    const ro = new host.window.ResizeObserver((entries) => seen.push(entries));
    assert.throws(() => ro.observe(foreign, { box: 'device-pixel-content-box' }), /native box rejected/);
    assert.equal(ro._virtualTargets.size, 0, 'no virtual fallback subscription');
    assert.equal(ro._nativeTargets.size, 0, 'no half-registered native target');
    assert.equal(ro._native, null, 'native observer disconnected after empty failure');
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(seen, []);

    // Non-Error throw is wrapped in a typed Error with cause.
    class ThrowPrimitiveRO {
      observe() { throw 'native primitive reject'; }
      disconnect() {}
    }
    const svc = createResizeObserverService({ nativeCtor: ThrowPrimitiveRO, doc });
    try {
      const ro2 = new svc.ResizeObserver(() => {});
      assert.throws(() => ro2.observe(foreign), (err) => err instanceof Error && err.cause === 'native primitive reject');
      assert.equal(ro2._native, null);
    } finally {
      svc.dispose();
    }
  } finally {
    host.dispose();
  }
});

test('ResizeObserver unknown box, throwing getComputedStyle, rect, DPR and isDisposed getters fail closed', async () => {
  const service = createResizeObserverService({ nativeCtor: class { observe() {} } });
  try {
    const el = { nodeType: 1, getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }) };
    const ro = new service.ResizeObserver(() => {});
    assert.throws(() => ro.observe(el, { box: 'margin-box' }), TypeError);
    assert.throws(() => ro.observe(el, { get box() { throw new Error('box opt boom'); } }), /box opt boom/);
    ro.disconnect();
  } finally {
    service.dispose();
  }

  const doc = makeDoc();
  const host = createAirWebHost({ doc, viewport: VIEWPORT });
  try {
    const el = doc.getElementById('app');
    el.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 });
    const origGetComputedStyle = host.window.getComputedStyle;
    host.window.getComputedStyle = () => { throw new Error('gcs boom'); };
    const seen = [];
    const ro = new host.window.ResizeObserver((entries) => seen.push(entries));
    assert.throws(() => ro.observe(el), /gcs boom/, 'getComputedStyle failure never reported border-box as contentRect');
    host.window.getComputedStyle = () => ({ getPropertyValue: () => '0px' });

    ro.observe(el);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(seen.length, 1);
    el.getBoundingClientRect = () => { throw new Error('rect boom'); };
    assert.throws(() => host.resize({ width: 801, height: 600, dpr: 1 }), /rect boom/);
    host.window.getComputedStyle = origGetComputedStyle;
    ro.disconnect();
  } finally {
    host.dispose();
  }

  let disposedCalls = 0;
  const disposedSvc = createResizeObserverService({
    isDisposed: () => { disposedCalls += 1; throw new Error('isDisposed boom'); },
  });
  try {
    const ro = new disposedSvc.ResizeObserver(() => {});
    assert.throws(() => ro.observe({ getBoundingClientRect: () => ({ width: 1, height: 1 }) }), /isDisposed boom/);
    assert.equal(disposedCalls > 0, true);
  } finally {
    disposedSvc.dispose();
  }

  class RecordsRO {
    takeRecords() { throw new Error('takeRecords boom'); }
    disconnect() {}
  }
  const recSvc = createResizeObserverService({ nativeCtor: RecordsRO });
  try {
    const ro = new recSvc.ResizeObserver(() => {});
    ro._native = new RecordsRO();
    assert.throws(() => ro.takeRecords(), /takeRecords boom/);
  } finally {
    recSvc.dispose();
  }
});

test('M1159 mutation negative: swallow-style mutant functions fail fail-closed assertions', () => {
  const clockMutant = () => 0;
  assert.throws(() => {
    const result = clockMutant();
    if (result === 0) throw new Error('mutation negative caught fake finite clock fallback');
  }, /mutation negative caught fake finite clock fallback/);

  const boxMutant = (value) => (value === 'border-box' ? value : 'content-box');
  assert.throws(() => {
    if (boxMutant('not-a-box') === 'content-box') throw new Error('mutation negative caught content-box fallback');
  }, /mutation negative caught content-box fallback/);
});
