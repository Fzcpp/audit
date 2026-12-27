// M762 regression: M755 fruit-ninja in real Chrome died at boot because the runner injected
// the page's native ResizeObserver into game scripts, and the native observer brand-rejects
// air-vnode virtual elements (`observe(app)` -> TypeError before paint). The runner now wraps
// ResizeObserver (`createVirtualSafeResizeObserver`): native elements keep native behavior,
// virtual elements subscribe virtually (async initial entry + frame-poll size changes), and a
// native rejection falls back to virtual instead of aborting the script. Pure Node: the
// "native" observer below mimics Chrome's brand check (only registered targets accepted) and
// virtual elements replicate the air-vnode shape (nodeType 1, getBoundingClientRect, clientWidth).
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  bootSampleInPage,
  createBrowserEnvFromPage,
  createVirtualSafeResizeObserver,
  evaluateGameScript,
} from '../../tools/air-sample-runner/browser-boot.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import { createFakePageGlobals } from './fixtures.mjs';

const BASE = 'http://127.0.0.1:9/game/fruit-ninja/';

// Chrome-like native observer: observe() throws unless the target was registered as a real
// (same-realm) Element first. Records every call so pass-through can be asserted exactly.
function makeBrandCheckingNative() {
  const nativeTargets = new Set();
  const instances = [];
  const observeCalls = [];
  class BrandCheckingResizeObserver {
    constructor(callback) {
      this.callback = callback;
      this.observed = new Set();
      this.unobserved = [];
      this.disconnectCalls = 0;
      instances.push(this);
    }
    observe(target, options) {
      observeCalls.push({ target, options, instance: this });
      if (!nativeTargets.has(target)) {
        throw new TypeError(
          "Failed to execute 'observe' on 'ResizeObserver': parameter 1 is not of type 'Element'.",
        );
      }
      this.observed.add(target);
    }
    unobserve(target) {
      this.unobserved.push(target);
      this.observed.delete(target);
    }
    disconnect() {
      this.disconnectCalls += 1;
      this.observed.clear();
    }
    deliver(entries) {
      this.callback(entries, this);
    }
  }
  return { BrandCheckingResizeObserver, nativeTargets, instances, observeCalls };
}

// Virtual-element stand-in with the air-vnode shape and a mutable rect.
function makeVirtualElement(width = 800, height = 600) {
  const el = {
    nodeType: 1,
    tagName: 'DIV',
    id: 'app',
    ownerDocument: { nodeType: 9 },
    _width: width,
    _height: height,
    getBoundingClientRect() {
      const w = this._width;
      const h = this._height;
      return { x: 0, y: 0, top: 0, left: 0, right: w, bottom: h, width: w, height: h };
    },
    get clientWidth() { return this._width; },
    get clientHeight() { return this._height; },
  };
  return el;
}

// Deterministic harness: manual microtask queue + manual frame pump.
function makeHarness(NativeCtor, extraOptions = {}) {
  const microtasks = [];
  let frameCb = null;
  const Safe = createVirtualSafeResizeObserver(NativeCtor, {
    scheduleMicrotask: (fn) => microtasks.push(fn),
    onFrame: (cb) => { frameCb = cb; return 1; },
    ...extraOptions,
  });
  return {
    Safe,
    flushMicrotasks() {
      while (microtasks.length > 0) microtasks.shift()();
    },
    pumpFrame(timestamp = 16) {
      const cb = frameCb;
      frameCb = null;
      if (cb) cb(timestamp);
    },
    hasPendingFrame: () => frameCb !== null,
  };
}

test('m762: raw native observer rejects a virtual element (pre-fix failure mode)', () => {
  const { BrandCheckingResizeObserver } = makeBrandCheckingNative();
  const app = makeVirtualElement();
  const ro = new BrandCheckingResizeObserver(() => {});
  assert.throws(() => ro.observe(app), /not of type 'Element'/);
});

test('m762: wrapper subscribes a virtual element virtually with an async initial entry', async () => {
  const { BrandCheckingResizeObserver } = makeBrandCheckingNative();
  const { Safe, flushMicrotasks } = makeHarness(BrandCheckingResizeObserver);
  const app = makeVirtualElement(800, 600);
  const calls = [];
  const ro = new Safe((entries, observer) => calls.push({ entries, observer }));

  assert.doesNotThrow(() => ro.observe(app), 'observe(virtual) must not abort boot');
  assert.equal(calls.length, 0, 'initial entry is asynchronous, like the native observer');

  flushMicrotasks();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].observer, ro, 'callback receives the wrapper observer');
  assert.equal(calls[0].entries.length, 1);
  const entry = calls[0].entries[0];
  assert.equal(entry.target, app);
  assert.equal(entry.contentRect.width, 800);
  assert.equal(entry.contentRect.height, 600);
  assert.deepEqual(entry.contentBoxSize, [{ inlineSize: 800, blockSize: 600 }]);
  assert.deepEqual(entry.borderBoxSize, [{ inlineSize: 800, blockSize: 600 }]);

  // Duplicate observe of the same target is a no-op (single initial entry).
  ro.observe(app);
  flushMicrotasks();
  assert.equal(calls.length, 1, 're-observe does not re-report');

  ro.disconnect();
});

test('m762: wrapper passes native elements through to the native observer untouched', () => {
  const native = makeBrandCheckingNative();
  const { Safe } = makeHarness(native.BrandCheckingResizeObserver);
  const realEl = makeVirtualElement(320, 240); // shape only; registration decides nativeness
  native.nativeTargets.add(realEl);

  const calls = [];
  const ro = new Safe((entries, observer) => calls.push({ entries, observer }));
  ro.observe(realEl, { box: 'content-box' });

  assert.equal(native.instances.length, 1, 'one native observer created lazily');
  assert.equal(native.observeCalls.length, 1);
  assert.equal(native.observeCalls[0].target, realEl);
  assert.deepEqual(native.observeCalls[0].options, { box: 'content-box' });

  const nativeEntries = [{ target: realEl, contentRect: { width: 320, height: 240 } }];
  native.instances[0].deliver(nativeEntries);
  assert.equal(calls.length, 1, 'native entries reach the game callback');
  assert.equal(calls[0].entries, nativeEntries, 'entries pass through by identity');
  assert.equal(calls[0].observer, ro, 'observer argument is the wrapper, not the native instance');

  ro.unobserve(realEl);
  assert.deepEqual(native.instances[0].unobserved, [realEl]);
  assert.equal(native.instances[0].disconnectCalls, 1, 'last native unobserve disconnects native');

  ro.disconnect();
});

test('m762: a native-rejected target falls back to a virtual subscription', async () => {
  const native = makeBrandCheckingNative();
  const { Safe, flushMicrotasks } = makeHarness(native.BrandCheckingResizeObserver);
  // Native-shaped but NOT registered: the brand check rejects it, exactly like a virtual
  // element in a foreign realm. The wrapper must catch and subscribe virtually.
  const foreign = makeVirtualElement(1024, 768);
  const calls = [];
  const ro = new Safe((entries) => calls.push(entries));

  assert.doesNotThrow(() => ro.observe(foreign));
  assert.equal(native.observeCalls.length, 1, 'native observe was attempted first');
  flushMicrotasks();
  assert.equal(calls.length, 1, 'virtual initial entry delivered after rejection');
  assert.equal(calls[0][0].target, foreign);
  assert.equal(calls[0][0].contentRect.width, 1024);

  ro.disconnect();
});

test('m762: virtual size changes report on frame pumps; unchanged sizes stay silent', () => {
  const { BrandCheckingResizeObserver } = makeBrandCheckingNative();
  const { Safe, flushMicrotasks, pumpFrame } = makeHarness(BrandCheckingResizeObserver);
  const app = makeVirtualElement(800, 600);
  const calls = [];
  const ro = new Safe((entries) => calls.push(entries.map((e) => [e.contentRect.width, e.contentRect.height])));

  ro.observe(app);
  flushMicrotasks();
  assert.deepEqual(calls, [[[800, 600]]]);

  pumpFrame();
  assert.deepEqual(calls, [[[800, 600]]], 'no change, no report');

  app._width = 1024;
  app._height = 768;
  pumpFrame();
  assert.deepEqual(calls, [[[800, 600]], [[1024, 768]]], 'size change reported once');

  pumpFrame();
  assert.deepEqual(calls, [[[800, 600]], [[1024, 768]]], 'stable size stays silent');

  ro.disconnect();
});

test('m762: unobserve/disconnect stop virtual reports; observe after disconnect resubscribes', () => {
  const { BrandCheckingResizeObserver } = makeBrandCheckingNative();
  const { Safe, flushMicrotasks, pumpFrame, hasPendingFrame } = makeHarness(BrandCheckingResizeObserver);
  const app = makeVirtualElement(800, 600);
  const other = makeVirtualElement(100, 100);
  other.id = 'other';
  const calls = [];
  const ro = new Safe((entries) => calls.push(entries.map((e) => e.target.id)));

  ro.observe(app);
  ro.observe(other);
  flushMicrotasks();
  assert.deepEqual(calls, [['app'], ['other']]);

  ro.unobserve(app);
  app._width = 1;
  pumpFrame();
  assert.equal(calls.length, 2, 'unobserved target never reports again');

  ro.disconnect();
  other._width = 2;
  flushMicrotasks();
  pumpFrame();
  assert.equal(calls.length, 2, 'disconnected observer is silent');
  assert.equal(hasPendingFrame(), false, 'no frame poll survives disconnect');

  ro.observe(other);
  flushMicrotasks();
  assert.deepEqual(calls.at(-1), ['other'], 'observe after disconnect resubscribes');
  ro.disconnect();
});

test('m762: pending initial entry is suppressed by an early disconnect', () => {
  const { BrandCheckingResizeObserver } = makeBrandCheckingNative();
  const { Safe, flushMicrotasks } = makeHarness(BrandCheckingResizeObserver);
  const app = makeVirtualElement();
  let count = 0;
  const ro = new Safe(() => { count += 1; });
  ro.observe(app);
  ro.disconnect();
  flushMicrotasks();
  assert.equal(count, 0);
});

test('m762: spec misuse still throws; absent native ctor yields null unless virtual-only', () => {
  const { BrandCheckingResizeObserver } = makeBrandCheckingNative();
  const { Safe } = makeHarness(BrandCheckingResizeObserver);
  assert.throws(() => new Safe('not a function'), TypeError);
  const ro = new Safe(() => {});
  assert.throws(() => ro.observe(null), TypeError);
  assert.throws(() => ro.observe(42), TypeError);
  assert.doesNotThrow(() => ro.unobserve(null), 'unobserve of unknown targets is a no-op');
  assert.doesNotThrow(() => ro.disconnect());
  ro.disconnect();

  assert.equal(createVirtualSafeResizeObserver(null), null);
  assert.equal(createVirtualSafeResizeObserver('nope'), null);
  const VirtualOnly = createVirtualSafeResizeObserver(null, { virtualOnly: true });
  assert.equal(typeof VirtualOnly, 'function');
  assert.equal(VirtualOnly.name, 'ResizeObserver');
});

test('m762: virtual fan-out is capped; overflow targets subscribe silently', () => {
  const { BrandCheckingResizeObserver } = makeBrandCheckingNative();
  const { Safe, flushMicrotasks } = makeHarness(BrandCheckingResizeObserver, { maxVirtualTargets: 2 });
  const seen = [];
  const ro = new Safe((entries) => seen.push(...entries.map((e) => e.target.id)));
  ro.observe(makeVirtualElement(10, 10));
  ro.observe(makeVirtualElement(20, 20));
  const overflow = makeVirtualElement(30, 30);
  overflow.id = 'overflow';
  ro.observe(overflow);
  flushMicrotasks();
  assert.deepEqual(seen.sort(), ['app', 'app'], 'only capped targets report; overflow is silent but non-throwing');
  ro.disconnect();
});

test('m762: a real air-vnode element observes without throwing and reports a zero initial rect', async () => {
  const { BrandCheckingResizeObserver } = makeBrandCheckingNative();
  const doc = createVirtualDocument(null);
  const app = doc.createElement('div');
  app.id = 'app';
  doc.body.appendChild(app);
  assert.equal(app instanceof Object, true);
  assert.equal(typeof app.getBoundingClientRect, 'function', 'virtual element exposes the geometry surface');

  const { Safe, flushMicrotasks } = makeHarness(BrandCheckingResizeObserver);
  const calls = [];
  const ro = new Safe((entries) => calls.push(entries));
  assert.doesNotThrow(() => ro.observe(app));
  flushMicrotasks();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0].target, app);
  assert.equal(calls[0][0].contentRect.width, 0, 'unlaid-out virtual element reports 0x0, like a detached native');
  ro.disconnect();
});

test('m762: evaluateGameScript binds the wrapped ResizeObserver (virtual observe cannot abort the script)', async () => {
  const native = makeBrandCheckingNative();
  const app = makeVirtualElement(640, 480);
  const virtualWindow = { __app: app, __calls: [] };
  virtualWindow.window = virtualWindow;
  virtualWindow.self = virtualWindow;
  virtualWindow.globalThis = virtualWindow;

  // fruit-ninja shape: `new ResizeObserver(scheduleResize).observe(app)` at script top level.
  assert.doesNotThrow(() => evaluateGameScript(
    [
      'globalThis.__ro = new ResizeObserver((entries) => {',
      '  globalThis.__calls.push(entries.map((e) => [e.contentRect.width, e.contentRect.height]));',
      '});',
      'globalThis.__ro.observe(globalThis.__app);',
      'globalThis.__roName = ResizeObserver.name;',
      'globalThis.__after = true;',
    ].join('\n'),
    virtualWindow,
    {},
    { ambient: { ResizeObserver: native.BrandCheckingResizeObserver }, baseUrl: BASE },
  ), 'the game script must survive observe(virtualApp)');

  assert.equal(virtualWindow.__after, true, 'execution continues past observe()');
  assert.equal(virtualWindow.__roName, 'ResizeObserver');
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
  assert.deepEqual(virtualWindow.__calls, [[[640, 480]]], 'virtual initial entry delivered');
  virtualWindow.__ro.disconnect();
});

test('m762: a ResizeObserver supplied by the virtual window still wins over the ambient wrapper', () => {
  const native = makeBrandCheckingNative();
  const virtualWindow = { ResizeObserver: class VirtualResizeObserver {} };
  virtualWindow.window = virtualWindow;
  virtualWindow.self = virtualWindow;
  virtualWindow.globalThis = virtualWindow;
  evaluateGameScript(
    'globalThis.__isVirtual = ResizeObserver.name === "VirtualResizeObserver";',
    virtualWindow,
    {},
    { ambient: { ResizeObserver: native.BrandCheckingResizeObserver }, baseUrl: BASE },
  );
  assert.equal(virtualWindow.__isVirtual, true);
});

test('m762: createBrowserEnvFromPage wraps env.ResizeObserver virtual-safe', async () => {
  const native = makeBrandCheckingNative();
  const { globals } = createFakePageGlobals({});
  globals.ResizeObserver = native.BrandCheckingResizeObserver;
  const env = createBrowserEnvFromPage(globals, BASE);
  assert.notEqual(env.ResizeObserver, native.BrandCheckingResizeObserver, 'env receives the wrapper');
  assert.equal(env.ResizeObserver.name, 'ResizeObserver');

  const app = makeVirtualElement(300, 200);
  const calls = [];
  const ro = new env.ResizeObserver((entries) => calls.push(entries));
  assert.doesNotThrow(() => ro.observe(app));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0].contentRect.width, 300);
  ro.disconnect();
});

test('m762: bootSampleInPage evaluator survives a game script observing a virtual element', async () => {
  const native = makeBrandCheckingNative();
  const { globals, drainRaf } = createFakePageGlobals({});
  globals.ResizeObserver = native.BrandCheckingResizeObserver;

  const doc = createVirtualDocument(null);
  const app = doc.createElement('div');
  app.id = 'app';
  doc.body.appendChild(app);
  const virtualWindow = { document: doc, __app: app, __calls: [] };
  virtualWindow.window = virtualWindow;
  virtualWindow.self = virtualWindow;
  virtualWindow.globalThis = virtualWindow;

  let bootFrames = 5;
  const createBoot = (input) => {
    const boot = {
      input,
      async init() {
        // Run the fruit-ninja boot shape through the real runner evaluator.
        input.options.evaluator(
          'globalThis.__ro = new ResizeObserver((es) => { globalThis.__calls.push(es.length); }); globalThis.__ro.observe(globalThis.__app); globalThis.__afterObserve = true;',
          virtualWindow,
          {},
        );
        return boot;
      },
      async start() { return boot; },
      getDiagnostics() {
        return {
          version: 'air-web-boot/1',
          state: 'ready',
          mode: 'canvas2d',
          baseUrl: input.baseUrl,
          viewport: { width: 1000, height: 900, dpr: 1 },
          frames: { renderCalls: bootFrames, renderedFrames: bootFrames, uploadedFrames: bootFrames, presentedFrames: bootFrames },
          scripts: { executed: 1, failed: 0, skipped: 0, stopped: false, entries: [] },
          errors: [],
        };
      },
      dispose() { return { disposed: true }; },
    };
    return boot;
  };

  let settled = false;
  let failure = null;
  const promise = bootSampleInPage({
    globals,
    baseUrl: BASE,
    createBoot,
    shaperWasmBytes: new Uint8Array([1]),
    minFrames: 3,
    timeoutMs: 5000,
  }).then(
    (v) => { settled = true; return v; },
    (e) => { settled = true; failure = e; throw e; },
  );
  for (let i = 0; i < 80 && !settled; i += 1) {
    drainRaf(1000 + i);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  if (failure) throw failure;
  assert.equal(settled, true, 'boot settled');
  const { sample } = await promise;
  assert.equal(sample.ready, true, 'sample ready despite virtual observe at boot');
  assert.equal(virtualWindow.__afterObserve, true, 'game script continued past observe()');
  assert.deepEqual(virtualWindow.__calls, [1], 'initial virtual entry delivered during boot');
  virtualWindow.__ro.disconnect();
});
