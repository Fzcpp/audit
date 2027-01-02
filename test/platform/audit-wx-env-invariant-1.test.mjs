import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WxShimError,
  createWxEnv,
} from '../../src/platform/wx/wx-env.mjs';

// M1212 invariant hardening (bq8): each test pins a public-contract
// invariant that the pre-fix probe showed broken. Reverting any fix in
// src/platform/wx/wx-env.mjs must turn the matching test red.

function makeEnv(extra = {}) {
  return createWxEnv({
    systemInfo: { windowWidth: 390, windowHeight: 844 },
    files: { 'notes.txt': 'hello shim' },
    ...extra,
  });
}

test('M1212 FS bytes are detached: caller mutation cannot rewrite stored bytes', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();

  // writeFileSync with Uint8Array
  const src = new Uint8Array([5, 6, 7]);
  fsm.writeFileSync('u.bin', src);
  src[0] = 99;
  assert.deepEqual([...fsm.readFileSync('u.bin')], [5, 6, 7]);

  // writeFileSync with Buffer (also a Uint8Array subclass)
  const buf = Buffer.from([1, 2, 3]);
  fsm.writeFileSync('b.bin', buf);
  buf[0] = 99;
  assert.deepEqual([...fsm.readFileSync('b.bin')], [1, 2, 3]);

  // writeFileSync with ArrayBuffer
  const ab = new Uint8Array([9, 8]).buffer;
  fsm.writeFileSync('ab.bin', ab);
  new Uint8Array(ab)[0] = 0;
  assert.deepEqual([...fsm.readFileSync('ab.bin')], [9, 8]);

  // readFileSync return is a copy, not a view of the store
  const read = fsm.readFileSync('u.bin');
  read[0] = 42;
  assert.deepEqual([...fsm.readFileSync('u.bin')], [5, 6, 7]);
});

test('M1212 FS seed bytes are detached at construction', () => {
  const seed = Buffer.from([1, 2, 3]);
  const { wx } = createWxEnv({ files: { 's.bin': seed } });
  seed[0] = 99;
  assert.deepEqual([...wx.getFileSystemManager().readFileSync('s.bin')], [1, 2, 3]);

  const u8 = new Uint8Array([4, 5]);
  const env2 = createWxEnv({ files: { 't.bin': u8 } });
  u8[0] = 99;
  assert.deepEqual([...env2.wx.getFileSystemManager().readFileSync('t.bin')], [4, 5]);
});

test('M1212 async readFile returns an exact-size ArrayBuffer even for Buffer seeds', () => {
  const { wx } = createWxEnv({ files: { 'b.bin': Buffer.from([65, 66, 67]) } });
  const fsm = wx.getFileSystemManager();
  let data = null;
  fsm.readFile({ filePath: 'b.bin', success: (r) => { data = r.data; } });
  assert.ok(data instanceof ArrayBuffer);
  // Buffer pool leak: pre-fix this was 8192 (the whole pool buffer).
  assert.equal(data.byteLength, 3);
  assert.deepEqual([...new Uint8Array(data)], [65, 66, 67]);
});

test('M1212 async access/stat/getFileInfo/readdir validate paths via fail, never false-ok', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  const run = (invoke) => {
    const seen = { ok: null, fail: null };
    invoke((r) => { seen.ok = r; }, (e) => { seen.fail = e; });
    return seen;
  };

  // Empty path used to normalize to '.' and report access:ok / dir stats.
  const accEmpty = run((ok, fail) => fsm.access({ filePath: '', success: ok, fail }));
  assert.equal(accEmpty.ok, null);
  assert.equal(accEmpty.fail.errCode, 'WX_SHIM_INVALID_PATH');

  const statEmpty = run((ok, fail) => fsm.stat({ path: '', success: ok, fail }));
  assert.equal(statEmpty.ok, null);
  assert.equal(statEmpty.fail.errCode, 'WX_SHIM_INVALID_PATH');

  const infoEmpty = run((ok, fail) => fsm.getFileInfo({ filePath: '', success: ok, fail }));
  assert.equal(infoEmpty.ok, null);
  // Pre-fix this was WX_SHIM_IS_DIRECTORY (root '.'); now invalid-path.
  assert.equal(infoEmpty.fail.errCode, 'WX_SHIM_INVALID_PATH');

  // Non-string and NUL paths used to be String()-coerced into bogus lookups.
  for (const bad of [123, null, undefined, 'a\0b']) {
    const acc = run((ok, fail) => fsm.access({ filePath: bad, success: ok, fail }));
    assert.equal(acc.ok, null, `access ${String(bad)}`);
    assert.equal(acc.fail.errCode, 'WX_SHIM_INVALID_PATH', `access ${String(bad)}`);
    const st = run((ok, fail) => fsm.stat({ path: bad, success: ok, fail }));
    assert.equal(st.ok, null, `stat ${String(bad)}`);
    assert.equal(st.fail.errCode, 'WX_SHIM_INVALID_PATH', `stat ${String(bad)}`);
    const gi = run((ok, fail) => fsm.getFileInfo({ filePath: bad, success: ok, fail }));
    assert.equal(gi.ok, null, `getFileInfo ${String(bad)}`);
    assert.equal(gi.fail.errCode, 'WX_SHIM_INVALID_PATH', `getFileInfo ${String(bad)}`);
  }

  // readdir: explicit bad dirPath fails; omitted dirPath keeps the '.' default.
  const rdBad = run((ok, fail) => fsm.readdir({ dirPath: 123, success: ok, fail }));
  assert.equal(rdBad.ok, null);
  assert.equal(rdBad.fail.errCode, 'WX_SHIM_INVALID_PATH');
  const rdDefault = run((ok, fail) => fsm.readdir({ success: ok, fail }));
  assert.ok(rdDefault.ok && rdDefault.ok.files.includes('notes.txt'), 'omitted dirPath still lists root');

  // Missing file still fails with NOT_FOUND (not INVALID_PATH).
  const stMiss = run((ok, fail) => fsm.stat({ path: 'missing.bin', success: ok, fail }));
  assert.equal(stMiss.fail.errCode, 'WX_SHIM_FILE_NOT_FOUND');
});

test('M1212 menu button: derivable right/bottom, geometric consistency, non-negative origin', () => {
  // Partial rect derives right/bottom (pre-fix threw: derivation was dead code).
  const { wx } = createWxEnv({
    menuButton: { left: 10, top: 20, width: 50, height: 30 },
  });
  assert.deepEqual(wx.getMenuButtonBoundingClientRect(), {
    left: 10, top: 20, width: 50, height: 30, right: 60, bottom: 50,
  });

  // Inconsistent right/bottom is rejected (pre-fix returned verbatim).
  assert.throws(
    () => createWxEnv({ menuButton: { left: 10, top: 10, width: 50, height: 20, right: 999, bottom: 999 } }),
    (e) => e instanceof WxShimError && e.code === 'WX_SHIM_INVALID_MENU_BUTTON',
  );
  assert.throws(
    () => createWxEnv({ menuButton: { left: 10, top: 10, width: 50, height: 20, right: 999 } }),
    (e) => e instanceof WxShimError && e.code === 'WX_SHIM_INVALID_MENU_BUTTON',
  );

  // Negative origin is rejected.
  assert.throws(
    () => createWxEnv({ menuButton: { left: -5, top: 0, width: 10, height: 10, right: 5, bottom: 10 } }),
    (e) => e instanceof WxShimError && e.code === 'WX_SHIM_INVALID_MENU_BUTTON',
  );
  assert.throws(
    () => createWxEnv({ menuButton: { left: 0, top: -5, width: 10, height: 10 } }),
    (e) => e instanceof WxShimError && e.code === 'WX_SHIM_INVALID_MENU_BUTTON',
  );

  // Consistent explicit rect and the default rect still work.
  const ok = createWxEnv({ menuButton: { left: 1, top: 2, width: 3, height: 4, right: 4, bottom: 6 } });
  assert.deepEqual(ok.wx.getMenuButtonBoundingClientRect(), { left: 1, top: 2, width: 3, height: 4, right: 4, bottom: 6 });
  const def = makeEnv();
  const r = def.wx.getMenuButtonBoundingClientRect();
  assert.equal(r.right, r.left + r.width);
  assert.equal(r.bottom, r.top + r.height);
});

test('M1212 systemInfo: __proto__/constructor keys cannot hijack returned prototypes', () => {
  const payload = JSON.parse('{"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted":"yes2"}}}');
  const { wx } = createWxEnv({ systemInfo: payload });
  const info = wx.getSystemInfoSync();
  assert.equal(Object.getPrototypeOf(info), Object.prototype);
  assert.equal(Object.prototype.hasOwnProperty.call(info, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(info, 'constructor'), false);
  assert.equal({}.polluted, undefined);
  assert.equal(info.windowWidth, 390);

  // Nested override (safeArea merge path) likewise.
  const nested = createWxEnv({
    systemInfo: { safeArea: JSON.parse('{"__proto__":{"p2":"x"}}') },
  });
  const info2 = nested.wx.getSystemInfoSync();
  assert.equal(Object.prototype.hasOwnProperty.call(info2.safeArea, '__proto__'), false);
  assert.equal(Object.getPrototypeOf(info2.safeArea), Object.prototype);
  assert.equal({}.p2, undefined);
  assert.equal(info2.safeArea.width, 390);
});

test('M1212 systemInfo: safeArea/host must be plain objects when overridden', () => {
  assert.throws(
    () => createWxEnv({ systemInfo: { safeArea: 'bogus' } }),
    (e) => e instanceof WxShimError && e.code === 'WX_SHIM_INVALID_SYSTEM_INFO',
  );
  assert.throws(
    () => createWxEnv({ systemInfo: { host: 'bogus' } }),
    (e) => e instanceof WxShimError && e.code === 'WX_SHIM_INVALID_SYSTEM_INFO',
  );
  assert.throws(
    () => createWxEnv({ systemInfo: { safeArea: [1, 2, 3] } }),
    (e) => e instanceof WxShimError && e.code === 'WX_SHIM_INVALID_SYSTEM_INFO',
  );
  // Valid partial nested override still merges.
  const { wx } = createWxEnv({ systemInfo: { safeArea: { top: 10 } } });
  assert.equal(wx.getSystemInfoSync().safeArea.top, 10);
  assert.equal(wx.getSystemInfoSync().safeArea.left, 0);
});

test('ADR-037 listener dispatch fails closed on a throwing handler without running later handlers', () => {
  const { wx } = makeEnv();
  const boom = new Error('boom');
  let second = 0;
  wx.onTouchStart(() => { throw boom; });
  wx.onTouchStart(() => { second += 1; });
  assert.throws(() => wx.__audit_dispatchTouch('start'), (err) => err === boom);
  assert.equal(second, 0, 'later handler fallback leg must not run after a throwing handler');

  let hideRuns = 0;
  const boom2 = new Error('boom2');
  wx.onHide(() => { throw boom2; });
  wx.onHide(() => { hideRuns += 1; });
  assert.throws(() => wx.__audit_dispatchLifecycle('hide'), (err) => err === boom2);
  assert.equal(hideRuns, 0);
});

test('M1212 off* with a non-function argument fails closed instead of wiping the class', () => {
  const { wx } = makeEnv();
  wx.onTouchStart(() => {});
  assert.throws(() => wx.offTouchStart('nope'), TypeError);
  assert.throws(() => wx.offTouchStart(null), TypeError);
  assert.throws(() => wx.offTouchStart({}), TypeError);
  // Failed off* must not have removed the handler.
  assert.equal(wx.__audit_dispatchTouch('start'), 1);
  // Documented relaxation preserved: no argument removes the whole class.
  wx.offTouchStart();
  assert.equal(wx.__audit_dispatchTouch('start'), 0);
});

test('M1212 storage: undefined value is rejected like other non-JSON values, with no partial entry', () => {
  const { wx } = makeEnv();
  assert.throws(
    () => wx.setStorageSync('u', undefined),
    (e) => e instanceof WxShimError && e.code === 'WX_SHIM_INVALID_STORAGE',
  );
  assert.equal(wx.getStorageSync('u'), '', 'rejected set must not leave an entry');
  assert.deepEqual(wx.getStorageInfoSync().keys, []);

  // Async surface: fail callback carries the same code, store unchanged.
  let fail = null;
  wx.setStorage({ key: 'u2', data: undefined, success: () => assert.fail('must not succeed'), fail: (e) => { fail = e; } });
  assert.ok(fail && fail.errCode === 'WX_SHIM_INVALID_STORAGE');
  assert.equal(wx.getStorageSync('u2'), '');

  // Other non-JSON values still rejected (pre-existing behaviour pinned).
  assert.throws(() => wx.setStorageSync('f', () => 1), WxShimError);
  assert.throws(() => wx.setStorageSync('s', Symbol('x')), WxShimError);
  assert.throws(() => wx.setStorageSync('b', 10n), WxShimError);

  // Valid values round-trip unchanged.
  wx.setStorageSync('n', null);
  assert.equal(wx.getStorageSync('n'), null);
  wx.setStorageSync('k', 'v');
  assert.equal(wx.getStorageSync('k'), 'v');
});

test('M1212 canvas dimension: blank string is invalid, numeric strings still work', () => {
  const { wx } = makeEnv();
  for (const bad of ['', '   ']) {
    assert.throws(
      () => wx.createOffscreenCanvas({ width: bad, height: 10 }),
      (e) => e instanceof WxShimError && e.code === 'WX_SHIM_INVALID_DIMENSION',
      JSON.stringify(bad),
    );
  }
  const canvas = wx.createOffscreenCanvas({ width: 10, height: 10 });
  assert.throws(
    () => { canvas.width = ''; },
    (e) => e instanceof WxShimError && e.code === 'WX_SHIM_INVALID_DIMENSION',
  );
  assert.equal(canvas.width, 10, 'rejected setter leaves prior width intact');
  // Existing numeric-string behaviour preserved.
  assert.equal(wx.createOffscreenCanvas({ width: '10', height: '10.9' }).width, 10);
  assert.equal(wx.createOffscreenCanvas({ width: '10', height: '10.9' }).height, 10);
});
