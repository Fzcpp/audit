// ADR-037 (M1234, WXENVFC): wx-env zero fault-tolerance / zero defensive fallback pins.
// Verifies that the bare catches, catch-to-callback fallback returns and listener
// isolation catches removed from src/platform/wx/wx-env.mjs stay removed under
// real mutations: exceptions propagate (or rethrow typed with cause) and the
// fallback callback / later-listener legs are NEVER invoked.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import * as mod from '../../src/platform/wx/wx-env.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const SRC_URL = new URL('../../src/platform/wx/wx-env.mjs', import.meta.url);

function captureError(fn) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught !== null, 'expected function to throw instead of taking a fallback leg');
  return caught;
}

test('ADR-037 BASE_SHA pin, pure LF, zero bare/fallback catches and unchanged export arity', async () => {
  assert.equal(BASE_SHA, '60fd7707415d3928815a1e07062d46d5e45c8c6e');
  const source = fs.readFileSync(SRC_URL, 'utf8');
  assert.equal(source.includes('\r'), false, 'pure LF line endings');
  assert.equal(/\bcatch\s*\{/.test(source), false, 'no parameterless catch blocks');
  assert.equal(/\bcatch\s*\([^)]*\)\s*\{[^{}]*\breturn\b/.test(source), false, 'no catch-and-return fallback legs');
  assert.equal(/^import\s+.*from\s+['"]node:/m.test(source), false, 'zero node: imports in src');

  assert.deepEqual(Object.keys(mod).sort(), [
    'WX_ENV_EVIDENCE_LAYER',
    'WX_ENV_IMPLEMENTED_APIS',
    'WX_ENV_SCHEMA_VERSION',
    'WX_ENV_UNSUPPORTED_APIS',
    'WxShimError',
    'WxShimUnsupportedError',
    'createWxEnv',
    'installWxEnv',
  ], 'export names match the public contract');
  assert.equal(mod.WX_ENV_SCHEMA_VERSION, 'audit-wx-env/1');
  assert.equal(mod.WX_ENV_EVIDENCE_LAYER, 'L1-static-host-shim');
  assert.equal(mod.createWxEnv.length, 0);
  assert.equal(mod.installWxEnv.length, 1);
  assert.equal(mod.WxShimError.length, 2);
  assert.equal(mod.WxShimUnsupportedError.length, 2);

  const { wx } = mod.createWxEnv();
  for (const name of mod.WX_ENV_IMPLEMENTED_APIS) {
    assert.equal(typeof wx[name], 'function', `implemented wx.${name} is a function`);
  }
  for (const name of mod.WX_ENV_UNSUPPORTED_APIS) {
    assert.throws(() => wx[name](), (err) => err instanceof mod.WxShimUnsupportedError && err.code === 'WX_SHIM_UNSUPPORTED_API');
  }
  assert.equal(wx.getSystemInfoSync.length, 0);
  assert.equal(wx.getStorageSync.length, 1);
  assert.equal(wx.setStorageSync.length, 2);
  assert.equal(wx.onTouchStart.length, 1);

  const host = { wx: 'sentinel' };
  const installed = mod.installWxEnv(host);
  assert.equal(host.wx, installed.wx);
  installed.dispose();
  assert.equal(host.wx, 'sentinel', 'dispose restores prior host.wx');
});

test('mutation negative: toJSON throwing inside storage serialization rethrows typed WxShimError with cause and stores nothing', () => {
  const { wx } = mod.createWxEnv();
  const boom = new Error('host toJSON exploded');
  const poison = { toJSON() { throw boom; } };
  const err = captureError(() => wx.setStorageSync('poison', poison));
  assert.ok(err instanceof mod.WxShimError, 'expected WxShimError');
  assert.equal(err.code, 'WX_SHIM_INVALID_STORAGE');
  assert.equal(err.cause, boom, 'original host exception must be preserved as cause');
  assert.equal(wx.getStorageSync('poison'), '', 'fallback empty-store entry must never be materialized');
  assert.deepEqual(wx.getStorageInfoSync().keys, [], 'storage keys unchanged after failure');

  let successCalls = 0;
  let failCalls = 0;
  const asyncErr = captureError(() => wx.setStorage({ key: 'poison2', data: poison, success: () => { successCalls += 1; }, fail: () => { failCalls += 1; } }));
  assert.equal(asyncErr.code, 'WX_SHIM_INVALID_STORAGE');
  assert.equal(asyncErr.cause, boom);
  assert.equal(successCalls, 0, 'success fallback leg never invoked');
  assert.equal(failCalls, 0, 'fail-callback fallback swallow leg never invoked');
});

test('mutation negative: throwing touch/lifecycle listeners propagate verbatim and never run later handlers', () => {
  const { wx } = mod.createWxEnv();
  const boom = new Error('touch handler exploded');
  let secondTouch = 0;
  wx.onTouchStart(() => { throw boom; });
  wx.onTouchStart(() => { secondTouch += 1; });
  assert.throws(() => wx.__audit_dispatchTouch('start', { touches: [] }), (err) => err === boom);
  assert.equal(secondTouch, 0, 'subsequent listener leg must never run after throw');

  const hideBoom = new Error('hide handler exploded');
  let laterHide = 0;
  wx.onHide(() => { throw hideBoom; });
  wx.onHide(() => { laterHide += 1; });
  assert.throws(() => wx.__audit_dispatchLifecycle('hide'), (err) => err === hideBoom);
  assert.equal(laterHide, 0);
});

test('mutation negative: throwing image onload and FS fail callbacks are not swallowed into silent no-op legs', () => {
  const loadBoom = new Error('consumer onload exploded');
  const { wx } = mod.createWxEnv({
    schedule: (fn) => fn(),
    images: { 'pic.png': { width: 4, height: 5 } },
  });
  const img = wx.createImage();
  let afterOnloadFallback = 0;
  img.onload = () => { afterOnloadFallback += 1; throw loadBoom; };
  assert.throws(() => { img.src = 'pic.png'; }, (err) => err === loadBoom);
  assert.equal(afterOnloadFallback, 1);

  const fsm = wx.getFileSystemManager();
  const failBoom = new Error('consumer fail callback exploded');
  let completeCalls = 0;
  assert.throws(
    () => fsm.access({ filePath: '', fail: () => { throw failBoom; }, complete: () => { completeCalls += 1; } }),
    (err) => err === failBoom,
  );
  assert.equal(completeCalls, 0, 'complete fallback callback must not run after throwing fail callback');
});

test('contract domain rejections still reach wx fail callbacks on the normal single path', async () => {
  const { wx } = mod.createWxEnv();
  const miss = await new Promise((resolve) => wx.getStorage({ key: 'absent', success: () => resolve({ ok: true }), fail: resolve }));
  assert.equal(miss.errCode, 'WX_SHIM_STORAGE_NOT_FOUND');
  assert.match(miss.errMsg, /^getStorage:fail /);
  const fsm = wx.getFileSystemManager();
  const bad = await new Promise((resolve) => fsm.stat({ path: '', success: () => resolve({ ok: true }), fail: resolve }));
  assert.equal(bad.errCode, 'WX_SHIM_INVALID_PATH');
});

test('async FS fail and complete payloads preserve the full untruncated errMsg text', () => {
  const { wx } = mod.createWxEnv();
  const fsm = wx.getFileSystemManager();
  const seen = { fail: null, complete: null, success: 0 };
  fsm.readFile({
    filePath: 'missing.txt',
    success: () => { seen.success += 1; },
    fail: (e) => { seen.fail = e; },
    complete: (e) => { seen.complete = e; },
  });
  assert.equal(seen.success, 0);
  assert.ok(seen.fail, 'fail callback invoked');
  assert.equal(seen.fail.errCode, 'WX_SHIM_FILE_NOT_FOUND');
  assert.ok(seen.fail.errMsg.includes('no such file missing.txt'), `full message preserved, got: ${seen.fail.errMsg}`);
  assert.equal(seen.fail.errMsg, 'readFile:fail no such file missing.txt');
  assert.deepEqual(seen.complete, seen.fail, 'complete payload matches fail payload verbatim');
});
