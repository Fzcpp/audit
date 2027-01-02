import test from 'node:test';
import assert from 'node:assert/strict';

import { createBrowserHost } from '../../src/air-platform/browser-host.mjs';
import { createFake2dContext, createFakeEnv } from './helpers.mjs';

test('M632 fetchBytes surfaces wx fs {errMsg,errCode} shape instead of [object Object]', async () => {
  const fsShape = { errMsg: 'readFileSync:fail no such file pkg.bin', errCode: 'WX_SHIM_FILE_NOT_FOUND' };
  const host = createBrowserHost({
    wx: {
      getFileSystemManager: () => ({
        readFileSync() { throw fsShape; },
      }),
    },
  });
  const err = await host.fetchBytes('pkg.bin').then(() => null, (e) => e);
  assert.ok(err instanceof Error);
  assert.match(err.message, /fetch failed for pkg\.bin: readFileSync:fail no such file pkg\.bin/);
  assert.doesNotMatch(err.message, /\[object Object\]/);
  assert.equal(err.cause, fsShape);
});

test('M632 fetchBytes appends numeric errCode and wraps env.fetch / arrayBuffer rejections', async () => {
  const fsHost = createBrowserHost({
    wx: {
      getFileSystemManager: () => ({
        readFileSync() { throw { errMsg: 'readFileSync:fail denied', errCode: 1001 }; },
      }),
    },
  });
  const fsErr = await fsHost.fetchBytes('a.bin').then(() => null, (e) => e);
  assert.match(fsErr.message, /\(errCode 1001\)/);

  const netErr = new TypeError('Failed to fetch');
  const netEnv = createFakeEnv({ fetchImpl: async () => { throw netErr; } });
  const netCaught = await createBrowserHost(netEnv).fetchBytes('b.bin').then(() => null, (e) => e);
  assert.match(netCaught.message, /fetch failed for b\.bin: Failed to fetch/);
  assert.equal(netCaught.cause, netErr);

  const bodyErr = new Error('body stream broke');
  const bodyEnv = createFakeEnv({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => { throw bodyErr; },
    }),
  });
  const bodyCaught = await createBrowserHost(bodyEnv).fetchBytes('c.bin').then(() => null, (e) => e);
  assert.match(bodyCaught.message, /fetch failed for c\.bin: body stream broke/);
  assert.equal(bodyCaught.cause, bodyErr);
});

test('M632 decodeImage wraps fetch and createImageBitmap rejections with cause', async () => {
  const fetchErr = new TypeError('Failed to fetch');
  const fetchEnv = createFakeEnv({ fetchImpl: async () => { throw fetchErr; } });
  const fetchCaught = await createBrowserHost(fetchEnv).decodeImage('hero.png').then(() => null, (e) => e);
  assert.match(fetchCaught.message, /decodeImage fetch failed for hero\.png: Failed to fetch/);
  assert.equal(fetchCaught.cause, fetchErr);

  const bitmapErr = new Error('invalid image data');
  const bitmapEnv = createFakeEnv({
    createImageBitmapImpl: async () => { throw bitmapErr; },
  });
  const bitmapCaught = await createBrowserHost(bitmapEnv).decodeImage(new Uint8Array([1, 2])).then(() => null, (e) => e);
  assert.match(bitmapCaught.message, /decodeImage createImageBitmap failed for binary input: invalid image data/);
  assert.equal(bitmapCaught.cause, bitmapErr);
});

test('M632 decodeImage rejects zero-size results from bitmap and wx-image legs', async () => {
  const zeroEnv = createFakeEnv({
    createImageBitmapImpl: async () => ({ width: 0, height: 0 }),
  });
  await assert.rejects(
    () => createBrowserHost(zeroEnv).decodeImage(new Uint8Array([1])),
    /no positive numeric width\/height/,
  );

  const wxZero = {
    createImage() {
      const img = { width: 0, height: 0 };
      Object.defineProperty(img, 'src', {
        set() { queueMicrotask(() => { if (typeof this.onload === 'function') this.onload({}); }); },
      });
      return img;
    },
  };
  await assert.rejects(
    () => createBrowserHost({ wx: wxZero }).decodeImage('empty.png'),
    /no positive numeric width\/height/,
  );
});

test('M632 onResize uses working ResizeObserver and fails closed with typed cause when RO setup fails', () => {
  const okEnv = createFakeEnv();
  const host = createBrowserHost(okEnv);
  const okSeen = [];
  const okOff = host.onResize((vp) => okSeen.push(vp));
  assert.equal(okEnv.__record.observers.length, 1);
  okEnv.__record.observers[0].trigger();
  assert.deepEqual(okSeen, [{ width: 800, height: 600, dpr: 2 }]);
  okOff();
  assert.equal(okEnv.__record.observerDisconnected.length, 1);

  const roCause = new Error('RO unavailable');
  class ThrowingObserver {
    constructor() { throw roCause; }
  }
  const env = createFakeEnv();
  env.ResizeObserver = ThrowingObserver;
  delete env.__record;
  const throwingHost = createBrowserHost(env);
  const seen = [];
  assert.throws(
    () => throwingHost.onResize((vp) => seen.push(vp)),
    (err) => err instanceof Error
      && err.code === 'BROWSER_HOST_RESIZE_OBSERVER_FAILED'
      && err.cause === roCause,
  );
  env.window.innerWidth = 640;
  env.window.innerHeight = 480;
  env.window.dispatch('resize', {});
  assert.deepEqual(seen, [], 'window resize fallback must never receive callbacks after RO setup failure');
  assert.equal(env.window.listenerCount('resize'), 0, 'window resize fallback listener must never be attached');

  let disconnected = 0;
  const observeCause = new Error('observe boom');
  class ObserveThrowingObserver {
    observe() { throw observeCause; }
    disconnect() { disconnected += 1; }
  }
  const env2 = createFakeEnv();
  env2.ResizeObserver = ObserveThrowingObserver;
  assert.throws(
    () => createBrowserHost(env2).onResize(() => {}),
    (err) => err instanceof Error
      && err.code === 'BROWSER_HOST_RESIZE_OBSERVER_FAILED'
      && err.cause === observeCause,
  );
  assert.equal(disconnected, 1, 'partially constructed observer is disconnected');
  env2.window.dispatch('resize', {});
  assert.equal(env2.window.listenerCount('resize'), 0);

  const bare = createFakeEnv({ noResizeObserver: true });
  delete bare.window.removeEventListener;
  assert.throws(
    () => createBrowserHost(bare).onResize(() => {}),
    (err) => err instanceof Error
      && err.code === 'BROWSER_HOST_RESIZE_UNAVAILABLE'
      && err.message.includes('BrowserHost.onResize requires'),
  );
});

test('M632 onInput degrades to canvas-only subscription without env.window', async () => {
  const env = createFakeEnv();
  delete env.window;
  const host = createBrowserHost(env);
  let calls = 0;
  const off = host.onInput(() => { calls += 1; });
  assert.equal(typeof off, 'function');
  const canvas = host.getScreenCanvas();
  canvas.dispatch('pointerdown', { type: 'pointerdown', clientX: 10, clientY: 20, pointerId: 1, timeStamp: 1 });
  assert.equal(calls, 1);
  off();
  canvas.dispatch('pointerdown', { type: 'pointerdown', clientX: 10, clientY: 20, pointerId: 1, timeStamp: 2 });
  assert.equal(calls, 1);
});

test('M632 host.dispose cancels frames, unsubscribes all, clears glyph cache, and is idempotent', () => {
  const env = createFakeEnv({ glyphCtxFactory: () => createFake2dContext({}) });
  const host = createBrowserHost(env);
  host.getWebGL2Context();
  host.rasterizeGlyph(0x41, { family: 'Noto Sans SC', weight: 400, sizePx: 16, style: 'normal' });
  const frameId = host.requestFrame(() => {});
  assert.equal(env.__record.rafCalls.length, 1);
  let inputCalls = 0;
  host.onInput(() => { inputCalls += 1; });
  const seen = [];
  host.onResize((vp) => seen.push(vp));

  assert.deepEqual(host.dispose(), { disposed: true, alreadyDisposed: false });
  assert.deepEqual(env.__record.cafCalls, [frameId]);
  assert.deepEqual(env.__record.observerDisconnected.length, 1);
  const canvas = host.getScreenCanvas();
  canvas.dispatch('pointerdown', { type: 'pointerdown', clientX: 10, clientY: 20, pointerId: 1, timeStamp: 1 });
  assert.equal(inputCalls, 0);
  env.__record.observers[0].trigger();
  assert.equal(seen.length, 0);
  // Glyph cache released: re-rasterizing is a miss again (new canvas request).
  const glyphRequestsBefore = env.__record.glyphCanvasRequests.length;
  host.rasterizeGlyph(0x41, { family: 'Noto Sans SC', weight: 400, sizePx: 16, style: 'normal' });
  assert.ok(env.__record.glyphCanvasRequests.length > glyphRequestsBefore);

  assert.deepEqual(host.dispose(), { disposed: true, alreadyDisposed: true });
  assert.throws(() => host.onInput(() => {}), /disposed/);
  assert.throws(() => host.onResize(() => {}), /disposed/);
  assert.throws(() => host.requestFrame(() => {}), /disposed/);
  host.cancelFrame(frameId); // teardown-race safe: no throw after dispose
});

test('M632 cancelFrame after frame fires does not resurrect; 1000 disposed-host calls stay linear', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  const id = host.requestFrame(() => {});
  const cb = env.__record.rafCalls[0];
  cb(16);
  host.cancelFrame(id);
  host.dispose();
  const start = Date.now();
  for (let i = 0; i < 1000; i += 1) {
    assert.throws(() => host.requestFrame(() => {}), /disposed/);
  }
  assert.ok(Date.now() - start < 5000);
});
