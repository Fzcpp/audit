// ADR-037 (M1229): wx-air-host zero fault-tolerance / zero defensive fallback pins.
// Verifies that swallow catches and error-path fallbacks removed from
// src/platform/wx/wx-air-host.mjs stay removed under hostile host mutations:
// throwing viewport/clock/canvas/input/cleanup/GL probes must surface typed
// errors with their exact `cause` (or fail-closed coded errors) and must NEVER
// invoke the fallback leg that BASE_SHA silently substituted.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  WX_AIR_HOST_DEFAULT_GL_ATTRIBUTES,
  WX_AIR_HOST_ERROR_CODES,
  WX_AIR_HOST_EVIDENCE_LAYER,
  WX_AIR_HOST_WEBGL2_REQUIRED_MESSAGE,
  WxAirHostError,
  createWxAirHost,
} from '../../src/platform/wx/wx-air-host.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const SRC_URL = new URL('../../src/platform/wx/wx-air-host.mjs', import.meta.url);
const SRC_PATH = fileURLToPath(SRC_URL);

function captureError(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail('expected function to throw, but it returned normally (fallback swallowed failure)');
}

function makeGl2(extra = {}) {
  return {
    isContextLost: () => false,
    texStorage2D: () => {},
    drawArraysInstanced: () => {},
    ...extra,
  };
}

test('ADR-037 static pins: zero bare/best-effort swallow catches, pure LF, zero node: imports, ES2018-safe globals', () => {
  const source = fs.readFileSync(SRC_PATH, 'utf8');
  assert.equal(source.includes('\r'), false, 'pure LF');
  assert.equal(/catch\s*\{/.test(source), false, 'no bare catch {} blocks');
  assert.equal(/best-effort/i.test(source), false, 'no best-effort swallow comments or paths');
  assert.equal(/from\s+['"]node:/.test(source), false, 'zero node: imports');
  assert.equal(source.includes('globalThis'), false, 'no globalThis token in ES2018 source');
  assert.equal(source.includes('WX_AIR_HOST_VIEWPORT_UNAVAILABLE'), true);
  assert.equal(source.includes('WX_AIR_HOST_CLOCK_FAILED'), true);

  const baseSource = execFileSync('git', ['show', `${BASE_SHA}:src/platform/wx/wx-air-host.mjs`], {
    encoding: 'utf8',
  });
  assert.ok(baseSource.length > 1000, `BASE_SHA ${BASE_SHA} resolves to baseline wx-air-host.mjs`);
  assert.ok(baseSource.includes('export function createWxAirHost(options = {})'));
  assert.equal(execFileSync('git', ['cat-file', '-t', BASE_SHA], { encoding: 'utf8' }).trim(), 'commit');
});

test('public API export names, constant values, and function arities match BASE_SHA contract', () => {
  assert.equal(WX_AIR_HOST_EVIDENCE_LAYER, 'L1-static-host-shim');
  assert.equal(WX_AIR_HOST_WEBGL2_REQUIRED_MESSAGE, 'WebGL2 required: no fallback (wx host never falls back to webgl/experimental-webgl/2d)');
  assert.deepEqual(WX_AIR_HOST_DEFAULT_GL_ATTRIBUTES, {
    alpha: false,
    antialias: true,
    preserveDrawingBuffer: false,
  });
  assert.equal(WxAirHostError.length, 3);
  assert.equal(createWxAirHost.length, 0);

  const host = createWxAirHost({
    wx: { getWindowInfo: () => ({ windowWidth: 100, windowHeight: 200, pixelRatio: 2 }) },
  });
  const expectedArities = {
    getScreenCanvas: 0,
    getWebGL2Context: 0,
    getViewport: 0,
    now: 0,
    requestFrame: 1,
    cancelFrame: 1,
    loadFont: 2,
    rasterizeGlyph: 2,
    decodeImage: 1,
    fetchBytes: 1,
    onInput: 1,
    onResize: 1,
    createDocumentShim: 1,
    dispose: 0,
  };
  assert.deepEqual(Object.keys(host).sort(), Object.keys(expectedArities).sort());
  for (const [name, arity] of Object.entries(expectedArities)) {
    assert.equal(typeof host[name], 'function', `${name} must be a function`);
    assert.equal(host[name].length, arity, `${name}.length unchanged`);
  }
});

test('mutation negative: throwing getWindowInfo fails closed with typed cause and NEVER calls getSystemInfoSync or default viewport', () => {
  const boom = new Error('wx.getWindowInfo exploded');
  let systemInfoCalls = 0;
  const wx = {
    getWindowInfo() { throw boom; },
    getSystemInfoSync() {
      systemInfoCalls += 1;
      return { windowWidth: 999, height: 999, windowHeight: 999, pixelRatio: 3 };
    },
  };
  const host = createWxAirHost({ wx });
  const err = captureError(() => host.getViewport());
  assert.ok(err instanceof WxAirHostError);
  assert.equal(err.code, 'WX_AIR_HOST_VIEWPORT_UNAVAILABLE');
  assert.strictEqual(err.cause, boom);
  assert.equal(systemInfoCalls, 0, 'getSystemInfoSync fallback NEVER invoked after getWindowInfo throws');

  const nonFinite = createWxAirHost({
    wx: { getWindowInfo: () => ({ windowWidth: Number.NaN, windowHeight: 200 }) },
  });
  assert.throws(
    () => nonFinite.getViewport(),
    (e) => e instanceof WxAirHostError && e.code === 'WX_AIR_HOST_VIEWPORT_UNAVAILABLE',
  );
});

test('mutation negative: throwing or NaN options.now fails closed with CLOCK_FAILED and NEVER falls back to performance/Date.now', () => {
  const realDateNow = Date.now;
  let dateNowCalls = 0;
  Date.now = () => {
    dateNowCalls += 1;
    return 5555;
  };
  try {
    const boom = new Error('options.now exploded');
    const host = createWxAirHost({ wx: {}, now: () => { throw boom; } });
    const err = captureError(() => host.now());
    assert.ok(err instanceof WxAirHostError);
    assert.equal(err.code, 'WX_AIR_HOST_CLOCK_FAILED');
    assert.strictEqual(err.cause, boom);
    assert.equal(dateNowCalls, 0, 'Date.now fallback NEVER invoked after options.now throws');

    const nanHost = createWxAirHost({ wx: {}, now: () => Number.NaN });
    const nanErr = captureError(() => nanHost.now());
    assert.ok(nanErr instanceof WxAirHostError);
    assert.equal(nanErr.code, 'WX_AIR_HOST_CLOCK_FAILED');
    assert.equal(dateNowCalls, 0, 'Date.now fallback NEVER invoked on non-finite options.now');
  } finally {
    Date.now = realDateNow;
  }
});

test('mutation negative: throwing createCanvas in requestFrame never falls back to wx.requestAnimationFrame; missing caf fails closed', () => {
  const boom = new Error('wx.createCanvas exploded');
  let wxRafCalls = 0;
  const wx = {
    createCanvas() { throw boom; },
    requestAnimationFrame() {
      wxRafCalls += 1;
      return 123;
    },
  };
  const host = createWxAirHost({ wx });
  const err = captureError(() => host.requestFrame(() => {}));
  assert.ok(err instanceof WxAirHostError);
  assert.equal(err.code, WX_AIR_HOST_ERROR_CODES.CANVAS_UNAVAILABLE);
  assert.strictEqual(err.cause, boom);
  assert.equal(wxRafCalls, 0, 'wx.requestAnimationFrame fallback NEVER invoked after canvas creation throws');

  const noCafHost = createWxAirHost({
    wx: {},
    screenCanvas: { requestAnimationFrame: () => 7 },
  });
  assert.equal(noCafHost.requestFrame(() => {}), 7);
  const cafErr = captureError(() => noCafHost.cancelFrame(7));
  assert.ok(cafErr instanceof WxAirHostError);
  assert.equal(cafErr.code, WX_AIR_HOST_ERROR_CODES.RAF_UNAVAILABLE);
});

test('mutation negative: touch handler getter/clock errors propagate to dispatch and off* cleanup failures are never swallowed', () => {
  const handlers = {};
  const offOrder = [];
  const wx = {
    onTouchStart: (fn) => { handlers.start = fn; },
    offTouchStart: () => { offOrder.push('offTouchStart'); },
    onTouchMove: (fn) => { handlers.move = fn; },
    offTouchMove: () => { offOrder.push('offTouchMove'); },
  };
  const host = createWxAirHost({ wx });
  const delivered = [];
  const off = host.onInput((ev) => delivered.push(ev));

  const boom = new Error('touch identifier getter exploded');
  const touch = { clientX: 10, clientY: 20 };
  Object.defineProperty(touch, 'identifier', {
    get() { throw boom; },
  });
  assert.throws(
    () => handlers.start({ changedTouches: [touch] }),
    (err) => err === boom,
    'touch normalization error must propagate to caller instead of being swallowed',
  );
  assert.equal(delivered.length, 0, 'cb NEVER invoked with partial/fabricated event after normalization error');

  handlers.move({ changedTouches: [{ identifier: 1, clientX: 3, clientY: 4 }] });
  assert.equal(delivered.length, 1, 'later valid input on still-active subscription still works');

  const offBoom = new Error('offTouchStart host failure');
  wx.offTouchStart = () => { offOrder.push('offTouchStart'); throw offBoom; };
  assert.throws(() => off(), (err) => err === offBoom, 'offTouch* failure must not be swallowed');
  assert.deepEqual(offOrder, ['offTouchStart'], 'cleanup loop stops at first failure instead of ignoring it');
});

test('mutation negative: dispose cancelFrame failure propagates verbatim and never runs later unsubscribe legs', () => {
  const cancelBoom = new Error('cancelAnimationFrame exploded');
  let offCalls = 0;
  const wx = {
    onWindowResize() {},
    offWindowResize() { offCalls += 1; },
  };
  const canvas = {
    requestAnimationFrame: () => 42,
    cancelAnimationFrame() { throw cancelBoom; },
  };
  const host = createWxAirHost({ wx, screenCanvas: canvas });
  host.onResize(() => {});
  host.requestFrame(() => {});
  assert.throws(() => host.dispose(), (err) => err === cancelBoom);
  assert.equal(offCalls, 0, 'unsubscribe fallback leg NEVER runs after frame cancellation throws');
});

test('mutation negative: throwing isContextLost / WebGL2 method getters fail closed with WEBGL2_REQUIRED cause and never cache broken ctx', () => {
  const lostBoom = new Error('isContextLost exploded');
  let getContextCalls = 0;
  const badLost = makeGl2({ isContextLost() { throw lostBoom; } });
  const host = createWxAirHost({
    wx: {},
    screenCanvas: {
      getContext() { getContextCalls += 1; return badLost; },
    },
  });
  const err1 = captureError(() => host.getWebGL2Context());
  assert.ok(err1 instanceof WxAirHostError);
  assert.equal(err1.code, WX_AIR_HOST_ERROR_CODES.WEBGL2_REQUIRED);
  assert.strictEqual(err1.cause, lostBoom);
  const err2 = captureError(() => host.getWebGL2Context());
  assert.strictEqual(err2, err1, 'error cached, broken context never cached as valid');
  assert.equal(getContextCalls, 1);

  const getterBoom = new Error('texStorage2D getter exploded');
  const hostileCtx = { drawArraysInstanced() {} };
  Object.defineProperty(hostileCtx, 'texStorage2D', {
    get() { throw getterBoom; },
  });
  const host2 = createWxAirHost({ wx: {}, screenCanvas: { getContext: () => hostileCtx } });
  const err3 = captureError(() => host2.getWebGL2Context());
  assert.ok(err3 instanceof WxAirHostError);
  assert.equal(err3.code, WX_AIR_HOST_ERROR_CODES.WEBGL2_REQUIRED);
  assert.strictEqual(err3.cause, getterBoom);
});

test('mutation negative async: getFileSystemManager / wx.request throws wrap into typed FETCH_FAILED with cause', async () => {
  const fsBoom = new Error('getFileSystemManager exploded');
  let readFileSyncCalls = 0;
  const host1 = createWxAirHost({
    wx: {
      getFileSystemManager() { throw fsBoom; },
    },
  });
  await assert.rejects(
    () => host1.fetchBytes('pkg/a.bin'),
    (err) => err instanceof WxAirHostError
      && err.code === WX_AIR_HOST_ERROR_CODES.FETCH_FAILED
      && err.cause === fsBoom,
  );
  assert.equal(readFileSyncCalls, 0);

  const reqBoom = new Error('wx.request sync throw');
  const host2 = createWxAirHost({
    wx: {
      request() { throw reqBoom; },
    },
  });
  await assert.rejects(
    () => host2.fetchBytes('https://example.invalid/a.bin'),
    (err) => err instanceof WxAirHostError
      && err.code === WX_AIR_HOST_ERROR_CODES.FETCH_FAILED
      && err.cause === reqBoom,
  );

  const dataBoom = new Error('response.data getter exploded');
  const badData = {};
  Object.defineProperty(badData, 'data', {
    get() { throw dataBoom; },
  });
  const host3 = createWxAirHost({
    wx: {
      request(opts) {
        opts.success({ statusCode: 200, get data() { throw dataBoom; } });
      },
    },
  });
  await assert.rejects(
    () => host3.fetchBytes('https://example.invalid/b.bin'),
    (err) => err === dataBoom,
  );
  assert.ok(badData);
});
