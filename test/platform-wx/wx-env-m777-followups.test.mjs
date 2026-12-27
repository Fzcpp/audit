import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WX_ENV_IMPLEMENTED_APIS,
  WX_ENV_UNSUPPORTED_APIS,
  WxShimError,
  createWxEnv,
} from '../../src/platform/wx/wx-env.mjs';

// M777: M726 follow-ups (F1-F3 + remaining concrete gaps re-derived by probe).
// Each test names the pre-fix probe result it turns green; mutations that
// revert a fix must turn the corresponding test red.

function makeEnv() {
  return createWxEnv({ systemInfo: { windowWidth: 390, windowHeight: 844 } });
}
function make2d() {
  const { wx } = makeEnv();
  const canvas = wx.createOffscreenCanvas({ width: 8, height: 8 });
  return { wx, canvas, ctx: canvas.getContext('2d') };
}

test('M777 G1 getImageData rejects non-positive sw/sh fail-closed (was silent 0-size buffer)', () => {
  const { ctx } = make2d();
  for (const args of [[0, 0, 0, 5], [0, 0, 2, 0], [0, 0, -1, 2], [0, 0, NaN, 2], [0, 0, 2, Infinity], [0, 0]]) {
    assert.throws(
      () => ctx.getImageData(...args),
      (e) => e instanceof WxShimError && e.code === 'WX_SHIM_INVALID_IMAGE_DATA',
      `${args}`,
    );
  }
  const ok = ctx.getImageData(0, 0, 2, 3);
  assert.equal(ok.width, 2);
  assert.equal(ok.height, 3);
  assert.equal(ok.data.length, 24);
  // fractional sw/sh truncates like the browser (2.9 -> 2).
  const frac = ctx.getImageData(0, 0, 2.9, 1.9);
  assert.equal(frac.width, 2);
  assert.equal(frac.height, 1);
});

test('M777 G2 putImageData rejects dimension/data-length mismatch (was type-only check)', () => {
  const { ctx } = make2d();
  const short = { data: new Uint8ClampedArray(4), width: 2, height: 2 };
  assert.throws(
    () => ctx.putImageData(short),
    (e) => e instanceof WxShimError && e.code === 'WX_SHIM_INVALID_IMAGE_DATA',
  );
  const badDims = { data: new Uint8ClampedArray(16), width: 0, height: 2 };
  assert.throws(() => ctx.putImageData(badDims), WxShimError);
  // Exact-fit put succeeds (undefined, no throw).
  assert.equal(ctx.putImageData({ data: new Uint8ClampedArray(16), width: 2, height: 2 }), undefined);
  // Pre-existing type guard unchanged.
  assert.throws(() => ctx.putImageData({ data: [1, 2] }), WxShimError);
  assert.throws(() => ctx.putImageData(null), WxShimError);
});

test('M777 G3a canvas.getContextAttributes (2d echoes first attrs; webgl/none -> {})', () => {
  const { wx } = makeEnv();
  const bare = wx.createOffscreenCanvas({ width: 8, height: 8 });
  assert.deepEqual(bare.getContextAttributes(), {}, 'no context yet -> {}');
  assert.equal(typeof bare.toBlob, 'function');

  const c2 = wx.createOffscreenCanvas({ width: 8, height: 8 });
  const ctx2 = c2.getContext('2d', { alpha: false, desynchronized: true });
  assert.deepEqual(c2.getContextAttributes(), { alpha: false, desynchronized: true });
  assert.deepEqual(ctx2.getContextAttributes(), { alpha: false, desynchronized: true });
  // copy semantics: mutating a read-back must not leak.
  const read = c2.getContextAttributes();
  read.alpha = true;
  assert.equal(c2.getContextAttributes().alpha, false);

  const glCanvas = wx.createOffscreenCanvas({ width: 8, height: 8 });
  const gl = glCanvas.getContext('webgl2');
  assert.equal(typeof gl.getContextAttributes, 'function');
  assert.deepEqual(gl.getContextAttributes(), {});
  assert.deepEqual(glCanvas.getContextAttributes(), {});
});

test('M777 G3b canvas.toBlob returns the 1x1 PNG placeholder blob; bad callback/mime fail-closed', async () => {
  const { canvas } = make2d();
  const blob = await new Promise((resolve) => { canvas.toBlob(resolve); });
  assert.ok(blob && typeof blob === 'object');
  assert.equal(blob.type, 'image/png');
  assert.ok(blob.size > 0);
  const buf = await blob.arrayBuffer();
  assert.ok(buf instanceof ArrayBuffer);
  assert.equal(buf.byteLength, blob.size);
  const bytes = new Uint8Array(buf);
  // PNG signature.
  assert.deepEqual([...bytes.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.throws(() => canvas.toBlob(null), TypeError);
  assert.throws(() => canvas.toBlob('nope'), TypeError);
  assert.throws(
    () => canvas.toBlob(() => {}, 'application/pdf'),
    (e) => e instanceof WxShimError && e.code === 'WX_SHIM_UNSUPPORTED_MIME',
  );
});

test('M777 G4a Storage sync surface: set/get/remove/clear + info + empty-string missing semantics', () => {
  const { wx } = makeEnv();
  assert.equal(wx.getStorageSync('missing'), '', 'real wx returns empty string for a missing key');
  wx.setStorageSync('score', 42);
  assert.equal(wx.getStorageSync('score'), 42);
  const obj = { nested: { v: 1 }, list: [1, 2] };
  wx.setStorageSync('obj', obj);
  // deep-copy on write and on read: neither side can pollute the store.
  obj.nested.v = 99;
  assert.equal(wx.getStorageSync('obj').nested.v, 1);
  const read = wx.getStorageSync('obj');
  read.nested.v = 7;
  assert.equal(wx.getStorageSync('obj').nested.v, 1);
  wx.setStorageSync('obj', { nested: { v: 2 }, list: [] });
  assert.equal(wx.getStorageSync('obj').nested.v, 2);

  const info = wx.getStorageInfoSync();
  assert.deepEqual(info.keys, ['obj', 'score']);
  assert.equal(typeof info.limitSize, 'number');

  wx.removeStorageSync('score');
  assert.equal(wx.getStorageSync('score'), '');
  wx.removeStorageSync('score'); // idempotent
  wx.clearStorageSync();
  assert.deepEqual(wx.getStorageInfoSync().keys, []);
  assert.deepEqual(wx.__audit_getState().storageKeys, []);

  // invalid keys fail closed (sync surface throws).
  for (const bad of ['', null, undefined, 42]) {
    assert.throws(() => wx.getStorageSync(bad), WxShimError);
    assert.throws(() => wx.setStorageSync(bad, 1), WxShimError);
    assert.throws(() => wx.removeStorageSync(bad), WxShimError);
  }
  // non-JSON-serializable values fail closed instead of silently storing empty.
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => wx.setStorageSync('c', cyclic), WxShimError);
  assert.equal(wx.getStorageSync('c'), '', 'failed set must not leave a partial entry');
});

test('M777 G4b Storage async surface shares the sync store; missing key fails via callback', async () => {
  const { wx } = makeEnv();
  wx.setStorageSync('k', { a: 1 });
  const got = await new Promise((resolve) => wx.getStorage({ key: 'k', success: resolve, fail: resolve }));
  assert.equal(got.errMsg, 'getStorage:ok');
  assert.deepEqual(got.data, { a: 1 });

  const miss = await new Promise((resolve) => wx.getStorage({ key: 'nope', success: resolve, fail: resolve }));
  assert.equal(miss.errCode, 'WX_SHIM_STORAGE_NOT_FOUND');
  assert.match(miss.errMsg, /^getStorage:fail /);

  const setRes = await new Promise((resolve) => wx.setStorage({ key: 'k2', data: 'v', success: resolve, fail: resolve }));
  assert.equal(setRes.errMsg, 'setStorage:ok');
  assert.equal(wx.getStorageSync('k2'), 'v', 'async set must be visible to the sync surface');

  const rmRes = await new Promise((resolve) => wx.removeStorage({ key: 'k2', success: resolve, fail: resolve }));
  assert.equal(rmRes.errMsg, 'removeStorage:ok');
  assert.equal(wx.getStorageSync('k2'), '');

  const badKey = await new Promise((resolve) => wx.getStorage({ key: '', success: resolve, fail: resolve }));
  assert.equal(badKey.errCode, 'WX_SHIM_INVALID_STORAGE_KEY', 'async invalid key goes through fail, never throws');

  const clearRes = await new Promise((resolve) => wx.clearStorage({ success: resolve, fail: resolve }));
  assert.equal(clearRes.errMsg, 'clearStorage:ok');
  assert.deepEqual(wx.getStorageInfoSync().keys, []);
});

test('M777 G4c off* unregister handlers (specific fn, whole-class); unknown handler is a no-op', () => {
  const { wx } = makeEnv();
  let a = 0; let b = 0; let r = 0;
  const ha = () => { a += 1; };
  const hb = () => { b += 1; };
  const hr = () => { r += 1; };
  wx.onTouchStart(ha);
  wx.onTouchStart(hb);
  wx.onTouchStart(hb); // Set dedupe: same fn registered once (existing behavior)
  assert.equal(wx.__audit_dispatchTouch('start'), 2);
  wx.offTouchStart(ha);
  assert.equal(wx.__audit_dispatchTouch('start'), 1);
  assert.equal(a, 1);
  assert.equal(b, 2);
  wx.offTouchStart(() => {}); // unknown handler: no-op, must not throw
  assert.equal(wx.__audit_dispatchTouch('start'), 1);
  wx.offTouchStart(); // whole-class removal (documented shim relaxation)
  assert.equal(wx.__audit_dispatchTouch('start'), 0);

  wx.onWindowResize(hr);
  assert.equal(wx.__audit_dispatchResize({}), 1);
  wx.offWindowResize(hr);
  assert.equal(wx.__audit_dispatchResize({}), 0);
  assert.equal(r, 1);

  // off* with no registration is harmless.
  wx.offShow(ha);
  wx.offHide();
});

test('M777 G5 gradient/pattern argument validation (browser TypeError / null-pattern semantics)', () => {
  const { canvas, ctx } = make2d();
  // Non-finite coordinates throw TypeError (browser throws TypeError).
  assert.throws(() => ctx.createLinearGradient(NaN, 0, 1, 1), TypeError);
  assert.throws(() => ctx.createRadialGradient(0, 0, NaN, 5, 5, 5), TypeError);
  assert.throws(() => ctx.createConicGradient(Infinity, 0, 0), TypeError);
  // Valid gradients still work and record stops with offset range checks.
  const grad = ctx.createLinearGradient(0, 0, 10, 10);
  assert.equal(grad.addColorStop(0, 'red'), undefined);
  grad.addColorStop(1, 'blue');
  assert.throws(() => grad.addColorStop(2, 'red'), TypeError);
  assert.throws(() => grad.addColorStop(-0.1, 'red'), TypeError);
  assert.throws(() => grad.addColorStop(NaN, 'red'), TypeError);
  assert.throws(() => grad.addColorStop(0.5), TypeError, 'missing color throws');
  // Pattern repetition: only the four spec values; anything else -> null.
  assert.equal(ctx.createPattern(canvas, 'bogus'), null);
  assert.equal(ctx.createPattern(canvas, ''), null);
  for (const rep of ['repeat', 'repeat-x', 'repeat-y', 'no-repeat']) {
    const p = ctx.createPattern(canvas, rep);
    assert.ok(p && p.repetition === rep, rep);
  }
  assert.equal(ctx.createPattern(canvas).repetition, 'repeat');
});

test('M777 surface lists: implemented 44 / unsupported 76, storage+off in implemented only', () => {
  assert.equal(WX_ENV_IMPLEMENTED_APIS.length, 44);
  assert.equal(WX_ENV_UNSUPPORTED_APIS.length, 76);
  for (const name of ['getStorageSync', 'setStorageSync', 'removeStorageSync', 'clearStorageSync', 'getStorage', 'setStorage', 'offTouchStart', 'offShow', 'offWindowResize']) {
    assert.ok(WX_ENV_IMPLEMENTED_APIS.includes(name), name);
    assert.ok(!WX_ENV_UNSUPPORTED_APIS.includes(name), name);
  }
  const { wx } = makeEnv();
  for (const name of WX_ENV_IMPLEMENTED_APIS) {
    assert.equal(typeof wx[name], 'function', `wx.${name} must be a function`);
  }
  for (const name of WX_ENV_UNSUPPORTED_APIS) {
    assert.equal(typeof wx[name], 'function', `wx.${name} stub must exist (fail-closed)`);
  }
});
