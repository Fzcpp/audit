import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CANVAS_INPUT_EVENTS,
  SCREEN_CANVAS_ID,
  WEBGL2_CONTEXT_ATTRIBUTES,
  WEBGL2_REQUIRED_MESSAGE,
  WINDOW_KEY_EVENTS,
  createBrowserHost,
} from '../../src/air-platform/browser-host.mjs';
import { AUDIT_GLOBAL_NAME } from '../../src/air-contracts/diagnostics-contract.mjs';
import { PLATFORM_METHODS, validatePlatform } from '../../src/air-contracts/platform-contract.mjs';
import { createFake2dContext, createFakeEnv } from './helpers.mjs';

const FONT = { family: 'Noto Sans SC', weight: 400, style: 'normal', sizePx: 16 };

test('createBrowserHost returns an object passing validatePlatform with all 13 methods', () => {
  const host = createBrowserHost(createFakeEnv());
  const check = validatePlatform(host);
  assert.equal(check.ok, true);
  assert.deepEqual(check.missing, []);
  for (const name of PLATFORM_METHODS) {
    assert.equal(typeof host[name], 'function', `missing ${name}`);
  }
  assert.equal(typeof host.publishDiagnostics, 'function');
  assert.equal(typeof host.readDiagnostics, 'function');
  assert.equal(PLATFORM_METHODS.length, 13);
  assert.throws(() => createBrowserHost(null), TypeError);
  assert.throws(() => createBrowserHost(), TypeError);
});

test('getScreenCanvas creates one canvas with id air-canvas appended to body and reuses it', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  const c1 = host.getScreenCanvas();
  const c2 = host.getScreenCanvas();
  assert.equal(c1, c2);
  assert.equal(c1.id, SCREEN_CANVAS_ID);
  assert.equal(c1.id, 'air-canvas');
  assert.equal(env.document.body.children.length, 1);
  assert.equal(env.document.body.children[0], c1);
  assert.deepEqual(env.__record.createdTags, ['canvas']);
});

test('getWebGL2Context requests webgl2 with the exact contract attributes and caches the context', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  const gl = host.getWebGL2Context();
  assert.equal(gl, env.__gl);
  assert.equal(host.getWebGL2Context(), gl);
  assert.equal(env.__record.getContextCalls.length, 1);
  const call = env.__record.getContextCalls[0];
  assert.equal(call.type, 'webgl2');
  assert.deepEqual(call.attrs, {
    alpha: true,
    premultipliedAlpha: true,
    antialias: true,
    depth: true,
    stencil: true,
    desynchronized: false,
    powerPreference: 'high-performance',
  });
  assert.deepEqual(WEBGL2_CONTEXT_ATTRIBUTES, call.attrs);
  assert.equal(Object.isFrozen(WEBGL2_CONTEXT_ATTRIBUTES), true);
});

test('getWebGL2Context throws "WebGL2 required: no fallback" when context is null and never tries webgl/2d', () => {
  const env = createFakeEnv({ webgl2: 'null' });
  const host = createBrowserHost(env);
  let error = null;
  try {
    host.getWebGL2Context();
  } catch (err) {
    error = err;
  }
  assert.ok(error instanceof Error);
  assert.equal(error.message, 'WebGL2 required: no fallback');
  assert.equal(error.message, WEBGL2_REQUIRED_MESSAGE);
  assert.throws(() => host.getWebGL2Context(), /WebGL2 required: no fallback/);
  assert.equal(env.__record.getContextCalls.length, 1);
  for (const call of env.__record.getContextCalls) {
    assert.equal(call.type, 'webgl2');
  }
});

test('getViewport reflects live window dimensions and dpr with dpr fallback 1', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  assert.deepEqual(host.getViewport(), { width: 800, height: 600, dpr: 2 });
  env.window.innerWidth = 1024;
  env.window.innerHeight = 768;
  env.window.devicePixelRatio = 1.5;
  assert.deepEqual(host.getViewport(), { width: 1024, height: 768, dpr: 1.5 });
  delete env.window.devicePixelRatio;
  assert.equal(host.getViewport().dpr, 1);
  env.window.devicePixelRatio = 0;
  assert.equal(host.getViewport().dpr, 1);
});

test('now delegates to env.performance.now', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  assert.equal(host.now(), 1000);
  env.__setTime(4321.5);
  assert.equal(host.now(), 4321.5);
});

test('requestFrame and cancelFrame delegate to injected rAF/cAF with ids', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  const cb = () => {};
  const id1 = host.requestFrame(cb);
  const id2 = host.requestFrame(cb);
  assert.equal(id1, 10);
  assert.equal(id2, 20);
  assert.equal(env.__record.rafCalls.length, 2);
  assert.equal(env.__record.rafCalls[0], cb);
  host.cancelFrame(id1);
  assert.deepEqual(env.__record.cafCalls, [10]);
  assert.throws(() => host.requestFrame('nope'), TypeError);

  const windowOnly = createFakeEnv();
  const savedRaf = windowOnly.requestAnimationFrame;
  const savedCaf = windowOnly.cancelAnimationFrame;
  delete windowOnly.requestAnimationFrame;
  delete windowOnly.cancelAnimationFrame;
  const winCalls = [];
  windowOnly.window.requestAnimationFrame = (fn) => {
    winCalls.push(['raf', fn]);
    return 77;
  };
  windowOnly.window.cancelAnimationFrame = (id) => winCalls.push(['caf', id]);
  const host2 = createBrowserHost(windowOnly);
  assert.equal(host2.requestFrame(cb), 77);
  host2.cancelFrame(77);
  assert.deepEqual(winCalls, [['raf', cb], ['caf', 77]]);
  assert.ok(savedRaf && savedCaf);
});

test('loadFont and rasterizeGlyph delegate to the glyph rasterizer via env', async () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  const bytes = new Uint8Array([9, 8, 7]);
  const loaded = await host.loadFont('Noto Sans SC', bytes);
  assert.deepEqual(loaded, { family: 'Noto Sans SC' });
  assert.equal(env.__record.fontsAdded.length, 1);
  assert.equal(env.__record.fontFaceCtorCalls[0].source, bytes);

  const glyph = host.rasterizeGlyph(0x41, FONT);
  assert.equal(glyph.width, 20);
  assert.equal(glyph.height, 20);
  assert.equal(glyph.data instanceof Uint8Array, true);
  assert.equal(typeof glyph.source, 'object');
  assert.equal(glyph.source, env.__record.glyphCanvases[env.__record.glyphCanvases.length - 1].canvas);
  assert.equal(host.rasterizeGlyph(0x41, FONT), glyph);
  assert.equal(env.__record.glyphCanvasRequests.length, 2);
  assert.equal(env.__record.createdTags.length, 0);
});

test('decodeImage(url) fetches, decodes through createImageBitmap without DOM insertion', async () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  const decoded = await host.decodeImage('https://example.test/hero.png');
  assert.deepEqual(env.__record.fetchCalls, ['https://example.test/hero.png']);
  assert.equal(env.__record.createImageBitmapCalls.length, 1);
  assert.deepEqual(env.__record.createImageBitmapCalls[0], { kind: 'blob', url: 'https://example.test/hero.png' });
  assert.equal(decoded.width, 64);
  assert.equal(decoded.height, 32);
  assert.equal(decoded.image.bitmapOf.kind, 'blob');
  assert.deepEqual(env.__record.createdTags, []);
  assert.deepEqual(env.__record.appended, []);
});

test('decodeImage(bytes) passes bytes (or Blob when env.Blob exists) to createImageBitmap', async () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  const bytes = new Uint8Array([1, 2, 3]);
  await host.decodeImage(bytes);
  assert.equal(env.__record.createImageBitmapCalls[0], bytes);

  const seen = [];
  class FakeBlob {
    constructor(parts) {
      this.parts = parts;
      seen.push(this);
    }
  }
  const blobEnv = createFakeEnv({ Blob: FakeBlob });
  const host2 = createBrowserHost(blobEnv);
  await host2.decodeImage(bytes);
  assert.equal(seen.length, 1);
  assert.equal(blobEnv.__record.createImageBitmapCalls[0], seen[0]);
  assert.deepEqual(seen[0].parts, [bytes]);
});

test('decodeImage supports env.decodeImage hook and rejects when no backend exists', async () => {
  const hookEnv = createFakeEnv({
    encodeDecodeImage: async (src) => ({ image: { decodedFrom: src }, width: 5, height: 6 }),
  });
  const host = createBrowserHost(hookEnv);
  const out = await host.decodeImage('asset.bin');
  assert.deepEqual(out, { image: { decodedFrom: 'asset.bin' }, width: 5, height: 6 });
  assert.equal(hookEnv.__record.createImageBitmapCalls.length, 0);

  const noBackend = createFakeEnv({ noCreateImageBitmap: true });
  const host2 = createBrowserHost(noBackend);
  await assert.rejects(() => host2.decodeImage('x.png'), /createImageBitmap/);
  await assert.rejects(() => host2.decodeImage(123), TypeError);
});

test('fetchBytes returns Uint8Array from response arrayBuffer and validates failures', async () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  const bytes = await host.fetchBytes('packages/air2/app.air2');
  assert.equal(bytes instanceof Uint8Array, true);
  assert.deepEqual([...bytes], [1, 2, 3, 4]);
  assert.deepEqual(env.__record.fetchCalls, ['packages/air2/app.air2']);

  const notFoundEnv = createFakeEnv({
    fetchImpl: async () => ({ ok: false, status: 404 }),
  });
  await assert.rejects(
    () => createBrowserHost(notFoundEnv).fetchBytes('missing.bin'),
    /fetch failed \(404\) for missing\.bin/,
  );

  const noArrayBufferEnv = createFakeEnv({
    fetchImpl: async () => ({ ok: true, status: 200 }),
  });
  await assert.rejects(
    () => createBrowserHost(noArrayBufferEnv).fetchBytes('no-body.bin'),
    /no arrayBuffer\(\)/,
  );

  const noFetchEnv = createFakeEnv({ noFetch: true });
  await assert.rejects(
    () => createBrowserHost(noFetchEnv).fetchBytes('a.bin'),
    /env\.fetch/,
  );
  await assert.rejects(() => createBrowserHost(createFakeEnv()).fetchBytes(''), TypeError);
});

test('onInput attaches canvas pointer/wheel listeners and window key listeners, normalizes events', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  const events = [];
  const off = host.onInput((ev) => events.push(ev));
  const canvas = host.getScreenCanvas();

  assert.equal(CANVAS_INPUT_EVENTS.length, 5);
  assert.deepEqual([...CANVAS_INPUT_EVENTS], ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'wheel']);
  assert.equal(WINDOW_KEY_EVENTS.length, 2);
  assert.deepEqual(canvas.listenerTypes(), ['pointercancel', 'pointerdown', 'pointermove', 'pointerup', 'wheel']);
  assert.deepEqual(env.window.listenerTypes(), ['keydown', 'keyup']);
  assert.equal(canvas.listenerCount(), 5);
  assert.equal(env.window.listenerCount(), 2);

  canvas.dispatch('pointerdown', {
    type: 'pointerdown',
    clientX: 50,
    clientY: 70,
    button: 0,
    buttons: 1,
    pointerId: 2,
    pointerType: 'touch',
    metaKey: true,
    timeStamp: 11,
  });
  canvas.dispatch('wheel', { type: 'wheel', clientX: 30, clientY: 40, deltaX: 4, deltaY: -120, deltaMode: 0, timeStamp: 12 });
  env.window.dispatch('keydown', { type: 'keydown', key: 'a', code: 'KeyA', timeStamp: 13 });
  env.window.dispatch('keyup', { type: 'keyup', key: 'a', code: 'KeyA', timeStamp: 14 });

  assert.equal(events.length, 4);
  assert.deepEqual(events[0], {
    type: 'pointerdown',
    x: 40,
    y: 50,
    button: 0,
    buttons: 1,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: true,
    pointerType: 'touch',
    pointerId: 2,
    timeStamp: 11,
  });
  assert.equal(events[1].type, 'wheel');
  assert.equal(events[1].deltaY, -120);
  assert.equal(events[1].deltaX, 4);
  assert.equal(events[1].deltaMode, 0);
  assert.equal(events[1].x, 20);
  assert.equal(events[1].y, 20);
  assert.equal(events[2].type, 'keydown');
  assert.equal(events[2].key, 'a');
  assert.equal(events[2].x, 0);
  assert.equal(events[3].type, 'keyup');
  off();
});

test('BrowserHost dual-stream touch tap forwards only the canonical pointer stream (one gesture, no compat mouse, clean hover)', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  const events = [];
  const off = host.onInput((ev) => events.push(ev));
  const canvas = host.getScreenCanvas();

  // Real browsers fire BOTH Pointer Events (pointerType:'touch') and Touch Events
  // for one physical touch; the sequence below mirrors real Chrome order for a
  // single tap. BrowserHost must subscribe only to the pointer stream so the
  // twin touch* stream cannot produce a second gesture/click.
  assert.equal(CANVAS_INPUT_EVENTS.some((type) => type.startsWith('touch')), false);
  for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
    assert.equal(canvas.listenerCount(type), 0, `${type} must not be subscribed`);
  }

  canvas.dispatch('pointerdown', {
    type: 'pointerdown',
    clientX: 40,
    clientY: 60,
    button: 0,
    buttons: 1,
    pointerId: 2,
    pointerType: 'touch',
    isPrimary: true,
    timeStamp: 21,
  });
  canvas.dispatch('touchstart', {
    type: 'touchstart',
    touches: [{ clientX: 40, clientY: 60, identifier: 0 }],
    changedTouches: [{ clientX: 40, clientY: 60, identifier: 0 }],
    timeStamp: 21.5,
  });
  canvas.dispatch('pointermove', {
    type: 'pointermove',
    clientX: 44,
    clientY: 64,
    button: -1,
    buttons: 1,
    pointerId: 2,
    pointerType: 'touch',
    isPrimary: true,
    timeStamp: 22,
  });
  canvas.dispatch('touchmove', {
    type: 'touchmove',
    touches: [{ clientX: 44, clientY: 64, identifier: 0 }],
    changedTouches: [{ clientX: 44, clientY: 64, identifier: 0 }],
    timeStamp: 22.5,
  });
  canvas.dispatch('pointerup', {
    type: 'pointerup',
    clientX: 44,
    clientY: 64,
    button: 0,
    buttons: 0,
    pointerId: 2,
    pointerType: 'touch',
    isPrimary: true,
    timeStamp: 23,
  });
  canvas.dispatch('touchend', {
    type: 'touchend',
    touches: [],
    changedTouches: [{ clientX: 44, clientY: 64, identifier: 0 }],
    timeStamp: 23.5,
  });

  assert.deepEqual(events.map((ev) => ev.type), ['pointerdown', 'pointermove', 'pointerup']);
  for (const ev of events) {
    assert.equal(ev.pointerType, 'touch');
    assert.equal(ev.pointerId, 2);
    assert.equal('touches' in ev, false);
    assert.equal('changedTouches' in ev, false);
  }
  assert.equal(events[0].x, 30);
  assert.equal(events[0].y, 40);
  assert.equal(events[0].buttons, 1);
  assert.equal(events[1].x, 34);
  assert.equal(events[1].y, 44);
  assert.equal(events[2].buttons, 0);

  // Self-contained air-input consumer contract (M533 shape): pointerType drives
  // tap policy; a pointerdown with pointerType:'touch' must never synthesize a
  // compat mouse event; press/hover bookkeeping keyed by p:<pointerId> sees one
  // press and one release, ending with nothing pressed or hovered.
  const pressed = new Map();
  const hover = new Set();
  const compatMouse = [];
  let clicks = 0;
  for (const ev of events) {
    const key = `p:${ev.pointerId}`;
    if (ev.type === 'pointerdown') {
      assert.equal(pressed.has(key), false, `duplicate pointerdown for ${key}`);
      pressed.set(key, ev.pointerType);
      hover.add(key);
      if (ev.pointerType === 'mouse') compatMouse.push(ev);
    } else if (ev.type === 'pointermove') {
      assert.equal(pressed.has(key), true, `move without press for ${key}`);
      assert.ok(hover.has(key));
    } else if (ev.type === 'pointerup' || ev.type === 'pointercancel') {
      assert.equal(pressed.has(key), true, `release without press for ${key}`);
      clicks += 1;
      pressed.delete(key);
      hover.delete(key);
    }
  }
  assert.equal(clicks, 1);
  assert.equal(compatMouse.length, 0);
  assert.equal(pressed.size, 0);
  assert.equal(hover.size, 0);

  // Touch-only events without a pointer twin deliver nothing: raw touch* is not
  // forwarded by BrowserHost.
  canvas.dispatch('touchstart', {
    type: 'touchstart',
    changedTouches: [{ clientX: 1, clientY: 1, identifier: 9 }],
    timeStamp: 24,
  });
  canvas.dispatch('touchend', {
    type: 'touchend',
    changedTouches: [{ clientX: 1, clientY: 1, identifier: 9 }],
    timeStamp: 25,
  });
  assert.equal(events.length, 3);

  off();
  assert.equal(canvas.listenerCount(), 0);
  assert.equal(env.window.listenerCount(), 0);
  canvas.dispatch('pointerdown', {
    type: 'pointerdown',
    clientX: 1,
    clientY: 1,
    pointerId: 2,
    pointerType: 'touch',
    timeStamp: 26,
  });
  canvas.dispatch('touchstart', {
    type: 'touchstart',
    changedTouches: [{ clientX: 1, clientY: 1, identifier: 9 }],
    timeStamp: 27,
  });
  assert.equal(events.length, 3);
});

test('BrowserHost dual-stream multi-touch emits one pointer event per finger and releases/cancels every finger', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  const events = [];
  const off = host.onInput((ev) => events.push(ev));
  const canvas = host.getScreenCanvas();

  // Two fingers go down (browser fires pointerdown then touchstart per finger),
  // then lift together; the twin touchend carries both changedTouches. Only the
  // per-pointer pointerup events may reach the consumer, one per finger.
  canvas.dispatch('pointerdown', {
    type: 'pointerdown', clientX: 40, clientY: 60, pointerId: 2, pointerType: 'touch', isPrimary: true, buttons: 1, timeStamp: 31,
  });
  canvas.dispatch('touchstart', {
    type: 'touchstart',
    touches: [{ clientX: 40, clientY: 60, identifier: 0 }],
    changedTouches: [{ clientX: 40, clientY: 60, identifier: 0 }],
    timeStamp: 31.5,
  });
  canvas.dispatch('pointerdown', {
    type: 'pointerdown', clientX: 90, clientY: 60, pointerId: 3, pointerType: 'touch', isPrimary: false, buttons: 1, timeStamp: 32,
  });
  canvas.dispatch('touchstart', {
    type: 'touchstart',
    touches: [{ clientX: 40, clientY: 60, identifier: 0 }, { clientX: 90, clientY: 60, identifier: 1 }],
    changedTouches: [{ clientX: 90, clientY: 60, identifier: 1 }],
    timeStamp: 32.5,
  });
  canvas.dispatch('pointerup', {
    type: 'pointerup', clientX: 40, clientY: 60, pointerId: 2, pointerType: 'touch', isPrimary: true, buttons: 0, timeStamp: 33,
  });
  canvas.dispatch('pointerup', {
    type: 'pointerup', clientX: 90, clientY: 60, pointerId: 3, pointerType: 'touch', isPrimary: false, buttons: 0, timeStamp: 33.5,
  });
  canvas.dispatch('touchend', {
    type: 'touchend',
    touches: [],
    changedTouches: [{ clientX: 40, clientY: 60, identifier: 0 }, { clientX: 90, clientY: 60, identifier: 1 }],
    timeStamp: 34,
  });

  assert.deepEqual(events.map((ev) => `${ev.type}:p:${ev.pointerId}`), [
    'pointerdown:p:2',
    'pointerdown:p:3',
    'pointerup:p:2',
    'pointerup:p:3',
  ]);
  const pressed = new Map();
  for (const ev of events) {
    assert.equal(ev.pointerType, 'touch');
    if (ev.type === 'pointerdown') pressed.set(ev.pointerId, true);
    if (ev.type === 'pointerup' || ev.type === 'pointercancel') pressed.delete(ev.pointerId);
  }
  assert.equal(pressed.size, 0);

  // System interruption: the browser fires pointercancel per active pointer and a
  // twin touchcancel listing all changedTouches. Every finger must be released
  // (no stuck press/:hover/:active) with exactly one pointercancel per finger.
  events.length = 0;
  canvas.dispatch('pointerdown', {
    type: 'pointerdown', clientX: 40, clientY: 60, pointerId: 4, pointerType: 'touch', isPrimary: true, buttons: 1, timeStamp: 35,
  });
  canvas.dispatch('pointerdown', {
    type: 'pointerdown', clientX: 90, clientY: 60, pointerId: 5, pointerType: 'touch', isPrimary: false, buttons: 1, timeStamp: 35.5,
  });
  canvas.dispatch('pointercancel', {
    type: 'pointercancel', clientX: 40, clientY: 60, pointerId: 4, pointerType: 'touch', isPrimary: true, buttons: 0, timeStamp: 36,
  });
  canvas.dispatch('pointercancel', {
    type: 'pointercancel', clientX: 90, clientY: 60, pointerId: 5, pointerType: 'touch', isPrimary: false, buttons: 0, timeStamp: 36.5,
  });
  canvas.dispatch('touchcancel', {
    type: 'touchcancel',
    touches: [],
    changedTouches: [{ clientX: 40, clientY: 60, identifier: 0 }, { clientX: 90, clientY: 60, identifier: 1 }],
    timeStamp: 37,
  });
  assert.deepEqual(events.map((ev) => `${ev.type}:p:${ev.pointerId}`), [
    'pointerdown:p:4',
    'pointerdown:p:5',
    'pointercancel:p:4',
    'pointercancel:p:5',
  ]);
  const active = new Set();
  for (const ev of events) {
    if (ev.type === 'pointerdown') active.add(ev.pointerId);
    if (ev.type === 'pointerup' || ev.type === 'pointercancel') active.delete(ev.pointerId);
  }
  assert.equal(active.size, 0);
  off();
  assert.equal(canvas.listenerCount(), 0);
});

test('onInput unsubscribe removes every listener, is idempotent and stops delivery', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  const events = [];
  const off = host.onInput((ev) => events.push(ev));
  const canvas = host.getScreenCanvas();
  off();
  assert.equal(canvas.listenerCount(), 0);
  assert.equal(env.window.listenerCount(), 0);
  off();
  assert.equal(env.window.listenerCount(), 0);
  canvas.dispatch('pointerdown', { type: 'pointerdown', clientX: 1, clientY: 1, timeStamp: 1 });
  env.window.dispatch('keydown', { type: 'keydown', key: 'x', code: 'KeyX', timeStamp: 1 });
  assert.equal(events.length, 0);
});

test('onInput ignores unknown raw events and uses live canvas bounding rect', () => {
  let rect = { left: 10, top: 20, width: 320, height: 200 };
  const env = createFakeEnv({ rect: () => rect });
  const host = createBrowserHost(env);
  const events = [];
  host.onInput((ev) => events.push(ev));
  const canvas = host.getScreenCanvas();
  canvas.dispatch('pointermove', { type: 'dblclick', clientX: 5, clientY: 5, timeStamp: 1 });
  assert.equal(events.length, 0);
  rect = { left: 100, top: 50, width: 320, height: 200 };
  canvas.dispatch('pointermove', { type: 'pointermove', clientX: 150, clientY: 80, timeStamp: 2 });
  assert.equal(events.length, 1);
  assert.equal(events[0].x, 50);
  assert.equal(events[0].y, 30);
});

test('onResize uses env.ResizeObserver on the screen canvas and disconnects on cancel', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  const seen = [];
  const off = host.onResize((vp) => seen.push(vp));
  assert.equal(env.__record.observers.length, 1);
  const observer = env.__record.observers[0];
  assert.equal(observer.observed.length, 1);
  assert.equal(observer.observed[0], host.getScreenCanvas());
  assert.equal(env.__record.appended.length, 1, 'observer.observe requires the canvas to be appended');

  env.window.innerWidth = 1111;
  env.window.innerHeight = 777;
  observer.trigger();
  assert.deepEqual(seen, [{ width: 1111, height: 777, dpr: 2 }]);

  off();
  assert.equal(observer.disconnected, true);
  observer.trigger();
  assert.equal(seen.length, 1);
  off();
  assert.equal(env.__record.observerDisconnected.length, 1);
});

test('onResize falls back to window resize events when ResizeObserver is absent', () => {
  const env = createFakeEnv({ noResizeObserver: true });
  const host = createBrowserHost(env);
  const seen = [];
  const off = host.onResize((vp) => seen.push(vp));
  assert.equal(env.__record.observers.length, 0);
  assert.deepEqual(env.window.listenerTypes(), ['resize']);
  env.window.innerWidth = 320;
  env.window.innerHeight = 240;
  env.window.dispatch('resize', {});
  assert.deepEqual(seen, [{ width: 320, height: 240, dpr: 2 }]);
  off();
  assert.equal(env.window.listenerCount('resize'), 0);
  env.window.dispatch('resize', {});
  assert.equal(seen.length, 1);
  assert.throws(() => host.onResize(null), TypeError);
});

test('publishDiagnostics attaches snapshots to env.globalThis.__audit and readDiagnostics reads them back', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  assert.equal(host.readDiagnostics(), null);
  const snapshot = { engine: 'air-native', ready: true, frameCount: 3 };
  const returned = host.publishDiagnostics(snapshot);
  assert.equal(returned, snapshot);
  assert.equal(env.globalThis[AUDIT_GLOBAL_NAME], snapshot);
  assert.equal(host.readDiagnostics(), snapshot);
  const second = { engine: 'air-native', ready: false, frameCount: 0 };
  host.publishDiagnostics(second);
  assert.equal(host.readDiagnostics(), second);
  assert.equal(env.globalThis.__audit, second);
  assert.throws(() => host.publishDiagnostics(null), TypeError);
  assert.throws(() => host.publishDiagnostics('nope'), TypeError);
});

test('createDocumentShim forwards the injected factory with the host and returns its result', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  const shim = { document: { fake: true } };
  let received = null;
  const out = host.createDocumentShim((h) => {
    received = h;
    return shim;
  });
  assert.equal(out, shim);
  assert.equal(received, host);

  const fallback = { fromEnv: true };
  env.createDocument = (h) => ({ host: h, fallback });
  assert.deepEqual(host.createDocumentShim(), { host, fallback });
  assert.throws(() => host.createDocumentShim('not-a-function'), TypeError);
});

test('full lifecycle creates only the single screen canvas DOM element', async () => {
  const env = createFakeEnv({ glyphCtxFactory: () => createFake2dContext({}) });
  const host = createBrowserHost(env);
  const gl = host.getWebGL2Context();
  assert.ok(gl);
  const offInput = host.onInput(() => {});
  const offResize = host.onResize(() => {});
  await host.fetchBytes('a.bin');
  await host.decodeImage(new Uint8Array([1, 2, 3]));
  await host.loadFont('Noto Sans SC', new Uint8Array([4, 5]));
  host.rasterizeGlyph(0x41, FONT);
  host.publishDiagnostics({ engine: 'air-native', ready: true, frameCount: 0 });
  offInput();
  offResize();

  assert.deepEqual(env.__record.createdTags, ['canvas']);
  assert.equal(env.__record.canvases.length, 1);
  assert.equal(env.document.body.children.length, 1);
  assert.equal(env.document.body.children[0].id, 'air-canvas');
  assert.equal(env.document.head.children.length, 0);
  assert.equal(env.__record.appended.length, 1);
  assert.equal(env.__record.getContextCalls.length, 1);
  assert.equal(env.__record.getContextCalls[0].type, 'webgl2');
});
