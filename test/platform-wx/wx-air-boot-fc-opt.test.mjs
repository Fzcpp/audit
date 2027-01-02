// ADR-037 (M1226): wx-air-boot zero fault-tolerance / zero defensive fallback pins.
// Verifies that error-path fallbacks and best-effort swallow catches removed from
// src/platform/wx/wx-air-boot.mjs stay removed under real host/kernel mutations:
// throwing host, layout and frame methods must surface errors (typed with cause
// where wrapped) and never fall through to fallback providers or later cleanup legs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  WX_AIR_BOOT_ERROR_CODES,
  WxAirBootError,
  createWxAirBoot,
} from '../../src/platform/wx/wx-air-boot.mjs';
import { createMockGL2, buildTestTtf } from '../air-assembly/helpers.mjs';
import { bakeFontAsset } from '../../tools/font-asset-bake/bake-font-asset.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const SRC_PATH = path.join(AUDIT_ROOT, 'src', 'platform', 'wx', 'wx-air-boot.mjs');
const CORE_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm');

const CORE_BYTES = new Uint8Array(fs.readFileSync(CORE_WASM_PATH));
const TTF_BYTES = buildTestTtf();
const RULES = bakeCssTextsToPrecompiledTable(['#root{display:block;width:100px;height:40px}']);
const FONT_ASSET = new Uint8Array((await bakeFontAsset({
  fontBytes: TTF_BYTES,
  wasmBytes: CORE_BYTES,
  codePoints: [65, 86],
  kernScope: 'all',
})).bytes);
const HTML = '<html><head></head><body><div id="root">AV</div></body></html>';

function createMockWx() {
  const gl = createMockGL2({});
  const rafQueue = new Map();
  const cancelCalls = [];
  let rafSeq = 0;
  const screenCanvas = {
    width: 390,
    height: 844,
    getContext(type) { return type === 'webgl2' ? gl : null; },
  };
  const touchHandlers = { touchstart: [], touchmove: [], touchend: [], touchcancel: [] };
  const wx = {
    getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 2 }),
    createCanvas: () => ({
      width: 0,
      height: 0,
      getContext: () => ({
        font: '',
        textBaseline: '',
        textAlign: '',
        fillStyle: '',
        measureText: () => ({ width: 8, actualBoundingBoxLeft: 0, actualBoundingBoxRight: 8, actualBoundingBoxAscent: 6, actualBoundingBoxDescent: 2 }),
        clearRect() {},
        fillText() {},
        getImageData: (x, y, w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      }),
    }),
    requestAnimationFrame: (cb) => {
      rafSeq += 1;
      rafQueue.set(rafSeq, cb);
      return rafSeq;
    },
    cancelAnimationFrame: (id) => {
      cancelCalls.push(id);
      rafQueue.delete(id);
    },
    onTouchStart: (fn) => { touchHandlers.touchstart.push(fn); },
    onTouchMove: (fn) => { touchHandlers.touchmove.push(fn); },
    onTouchEnd: (fn) => { touchHandlers.touchend.push(fn); },
    onTouchCancel: (fn) => { touchHandlers.touchcancel.push(fn); },
    offTouchStart: (fn) => { touchHandlers.touchstart = touchHandlers.touchstart.filter((f) => f !== fn); },
    offTouchMove: (fn) => { touchHandlers.touchmove = touchHandlers.touchmove.filter((f) => f !== fn); },
    offTouchEnd: (fn) => { touchHandlers.touchend = touchHandlers.touchend.filter((f) => f !== fn); },
    offTouchCancel: (fn) => { touchHandlers.touchcancel = touchHandlers.touchcancel.filter((f) => f !== fn); },
    onWindowResize: () => {},
    offWindowResize: () => {},
  };
  return {
    wx,
    gl,
    screenCanvas,
    rafQueue,
    cancelCalls,
    touchHandlers,
  };
}

async function bootOnce(mock, extra = {}) {
  const instance = await WebAssembly.instantiate(CORE_BYTES, {});
  return createWxAirBoot({
    wx: mock.wx,
    screenCanvas: mock.screenCanvas,
    html: HTML,
    precompiledRules: RULES.bytes,
    fontAsset: FONT_ASSET,
    fontAssetFamily: 'TestSans',
    fontFamily: 'TestSans',
    coreExports: instance.instance.exports,
    ...extra,
  });
}

test('ADR-037 static pin (BASE_SHA 60fd770): zero bare/best-effort catches, layout fallbacks or ES2019 globals', () => {
  assert.equal(BASE_SHA.length, 40);
  const source = fs.readFileSync(SRC_PATH, 'utf8');
  assert.equal(source.includes('\r'), false, 'pure LF');
  assert.equal(/catch\s*\{/.test(source), false, 'no bare catch {} blocks');
  assert.equal(/catch\s*\(\s*_\s*\)/.test(source), false, 'no catch (_) blocks');
  assert.equal(/best-effort/i.test(source), false, 'no best-effort swallow comments or paths');
  assert.equal(source.includes('_layoutProvider'), false, 'no document _layoutProvider fallback');
  assert.equal(source.includes('Fall through to a caller-provided document layout provider'), false);
  assert.equal(/\bglobalThis\b/.test(source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')), false);
  assert.equal(/from\s+['"]node:/.test(source), false);
});

test('ADR-037 mutation negative: throwing host.cancelFrame aborts stop/dispose without running fallback cleanup legs', async () => {
  const mock = createMockWx();
  const boot = await bootOnce(mock);
  assert.equal(boot.start(), true);

  const sentinel = new Error('wx cancelAnimationFrame exploded');
  let inputDisposeCalls = 0;
  const realInputDispose = boot.inputBridge.dispose.bind(boot.inputBridge);
  boot.inputBridge.dispose = () => {
    inputDisposeCalls += 1;
    return realInputDispose();
  };
  boot.host.cancelFrame = () => { throw sentinel; };

  // At BASE_SHA cancelFrame threw inside a best-effort catch and was swallowed.
  assert.throws(() => boot.stop(), (err) => err === sentinel);
  assert.equal(boot.stats.running, false, 'loop marked stopped before cancel throw');

  // Re-arm a pending frame, then dispose() hits stop()->cancelFrame again: must
  // throw and NEVER fall through to the later inputBridge/assembly teardown legs.
  boot.inputBridge.dispose = () => {
    inputDisposeCalls += 1;
    return realInputDispose();
  };
  assert.equal(boot.start(), true);
  assert.throws(() => boot.dispose(), (err) => err === sentinel);
  assert.equal(inputDisposeCalls, 0, 'fallback teardown leg after throwing stop was NEVER invoked');

  boot.host.cancelFrame = mock.wx.cancelAnimationFrame;
  boot.dispose();
  assert.equal(inputDisposeCalls, 1, 'unmutated cleanup path runs deterministically');
});

test('ADR-037 mutation negative: throwing layout query or stats source never returns null/fallback stats', async () => {
  const mock = createMockWx();
  const boot = await bootOnce(mock);
  try {
    const layoutBoom = new Error('getLayoutBox kernel failure');
    let docLayoutCalls = 0;
    boot.runtime.getLayoutBox = () => { throw layoutBoom; };
    boot.doc._layoutProvider = () => {
      docLayoutCalls += 1;
      return { x: 0, y: 0, w: 999, h: 999 };
    };

    // getStats telemetry sources used to catch -> null; now must propagate verbatim.
    const viewportBoom = new Error('getWindowInfo host failure');
    const realGetViewport = boot.host.getViewport.bind(boot.host);
    boot.host.getViewport = () => { throw viewportBoom; };
    assert.throws(() => boot.getStats(), (err) => err === viewportBoom || (err && err.cause === viewportBoom));
    boot.host.getViewport = realGetViewport;

    const statsBoom = new Error('assembly getStats failure');
    const realGetStats = boot.assembly.getStats.bind(boot.assembly);
    boot.assembly.getStats = () => { throw statsBoom; };
    assert.throws(() => boot.getStats(), (err) => err === statsBoom);
    boot.assembly.getStats = realGetStats;
    assert.equal(docLayoutCalls, 0, 'document _layoutProvider fallback NEVER invoked');
  } finally {
    boot.doc._layoutProvider = null;
    boot.dispose();
  }
});

test('ADR-037 mutation negative: throwing frame render in rAF loop stops loop and throws typed FRAME_FAILED with cause', async () => {
  const mock = createMockWx();
  const boot = await bootOnce(mock);
  try {
    const glBoom = new Error('injected GL draw failure inside frame');
    let framesScheduled = 0;
    const realRaf = mock.wx.requestAnimationFrame;
    mock.wx.requestAnimationFrame = (cb) => {
      framesScheduled += 1;
      return realRaf(cb);
    };
    // Mutate the assembly frame method to throw (as an uncaught GL/renderer fault does).
    boot.assembly.renderFrame = () => { throw glBoom; };
    let capturedOnFrame = null;
    boot.host.requestFrame = (cb) => {
      framesScheduled += 1;
      capturedOnFrame = cb;
      return 77;
    };
    boot.host.cancelFrame = () => {};

    assert.equal(boot.start(), true);
    assert.equal(framesScheduled, 1);
    assert.equal(typeof capturedOnFrame, 'function', 'boot scheduled onFrame');

    assert.throws(
      () => capturedOnFrame(16),
      (err) => {
        assert.equal(err instanceof WxAirBootError, true, `typed WxAirBootError (got ${err && err.name}: ${err && err.message})`);
        assert.equal(err.code, WX_AIR_BOOT_ERROR_CODES.FRAME_FAILED);
        assert.strictEqual(err.cause, glBoom, 'carries exact throwing cause');
        return true;
      },
    );
    assert.equal(boot.stats.running, false, 'failed loop stopped');
    assert.equal(framesScheduled, 1, 'fallback reschedule NEVER invoked after failed frame');
  } finally {
    boot.dispose();
  }
});

test('ADR-037 failed-boot cleanup rethrows original error and never returns partial boot success', async () => {
  const mock = createMockWx();
  const scriptBoom = new Error('game script init failure');
  await assert.rejects(
    bootOnce(mock, {
      connectInput: true,
      runGameScripts() { throw scriptBoom; },
    }),
    (err) => {
      assert.equal(err instanceof WxAirBootError, true);
      assert.equal(err.code, WX_AIR_BOOT_ERROR_CODES.RUN_SCRIPT_FAILED);
      assert.strictEqual(err.cause, scriptBoom, 'original script error preserved as cause');
      return true;
    },
  );
  assert.equal(mock.touchHandlers.touchstart.length, 0, 'host touch listeners released');
  assert.equal(mock.touchHandlers.touchend.length, 0, 'host touch listeners released');
});
