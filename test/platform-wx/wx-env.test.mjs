import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WX_ENV_IMPLEMENTED_APIS,
  WX_ENV_UNSUPPORTED_APIS,
  WxShimError,
  WxShimUnsupportedError,
  createWxEnv,
  installWxEnv,
} from '../../src/platform/wx/wx-env.mjs';

function makeEnv(extra = {}) {
  return createWxEnv({
    systemInfo: { windowWidth: 390, windowHeight: 844 },
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    files: {
      'games/audit-smoke/package.bin': Uint8Array.from([0x41, 0x49, 0x52, 0x31, 1, 2, 3]),
      'notes.txt': 'hello shim',
    },
    packageFiles: ['games/audit-smoke/game.js'],
    images: { 'icon.png': { width: 64, height: 32 } },
    ...extra,
  });
}

test('shim enumerates a non-zero implemented API surface', () => {
  const { wx } = makeEnv();
  const list = wx.__audit_listApis();
  assert.ok(list.implemented.length > 0, 'implemented list must be non-empty');
  for (const name of ['getSystemInfoSync', 'getMenuButtonBoundingClientRect', 'createCanvas', 'createImage', 'loadSubpackage', 'getFileSystemManager']) {
    assert.ok(list.implemented.includes(name), `implemented must include ${name}`);
  }
  for (const name of list.implemented) {
    assert.equal(typeof wx[name], 'function', `wx.${name} must be a function`);
  }
  assert.ok(list.unsupported.length > 0);
});

test('getSystemInfoSync returns cloned window info with safeArea', () => {
  const { wx } = makeEnv();
  const info = wx.getSystemInfoSync();
  assert.equal(info.windowWidth, 390);
  assert.equal(info.windowHeight, 844);
  assert.ok(info.safeArea && info.safeArea.width > 0);
  info.windowWidth = 1;
  assert.equal(wx.getSystemInfoSync().windowWidth, 390, 'mutation must not leak into shim state');
  const win = wx.getWindowInfo();
  assert.equal(win.windowWidth, 390);
  const dev = wx.getDeviceInfo();
  assert.ok(typeof dev.platform === 'string' && dev.platform.length > 0);
});

test('getMenuButtonBoundingClientRect is geometrically consistent', () => {
  const { wx } = makeEnv();
  const r = wx.getMenuButtonBoundingClientRect();
  assert.equal(r.right, r.left + r.width);
  assert.equal(r.bottom, r.top + r.height);
  const info = wx.getSystemInfoSync();
  assert.ok(r.left >= 0 && r.right <= info.windowWidth + 1);
});

test('createCanvas: first is screen, later offscreen; context type lock holds', () => {
  const { wx } = makeEnv();
  const a = wx.createCanvas();
  const b = wx.createCanvas();
  assert.equal(a.kind, 'screen');
  assert.equal(b.kind, 'offscreen');
  const ctx = a.getContext('2d');
  assert.ok(ctx && typeof ctx.measureText === 'function');
  assert.equal(a.getContext('2d'), ctx);
  assert.throws(() => a.getContext('webgl2'), (e) => e instanceof WxShimError && e.code === 'WX_SHIM_CONTEXT_TYPE_MISMATCH');
  assert.throws(() => b.getContext('bogus'), (e) => e instanceof WxShimError);
  assert.match(a.toDataURL(), /^data:image\/png;base64,/);
  const off = wx.createOffscreenCanvas({ width: 10, height: 20 });
  assert.equal(off.width, 10);
  assert.equal(off.height, 20);
});

test('createImage resolves registered size asynchronously via onload', async () => {
  const { wx } = makeEnv();
  const img = wx.createImage();
  const done = new Promise((resolve, reject) => {
    img.onload = () => resolve(img.width);
    img.onerror = () => reject(new Error('unexpected image error'));
  });
  img.src = 'icon.png';
  assert.equal(await done, 64);
  assert.equal(img.naturalHeight, 32);
  assert.equal(img.complete, true);

  const missing = wx.createImage();
  const failed = new Promise((resolve) => { missing.onerror = () => resolve(true); missing.onload = () => resolve(false); });
  missing.src = 'nope.png';
  assert.equal(await failed, true);
});

test('filesystem: read seeded bytes, package-only files are read-only', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  const bytes = fsm.readFileSync('games/audit-smoke/package.bin');
  assert.ok(bytes instanceof Uint8Array);
  assert.equal(bytes[0], 0x41);
  assert.equal(fsm.readFileSync('notes.txt', 'utf8'), 'hello shim');
  assert.throws(() => fsm.readFileSync('games/audit-smoke/game.js'), (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY');
  assert.throws(() => fsm.readFileSync('missing.bin'), (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND');
  fsm.writeFileSync('tmp/out.bin', Uint8Array.from([9, 8]));
  assert.deepEqual([...fsm.readFileSync('tmp/out.bin')], [9, 8]);
  assert.throws(() => fsm.writeFileSync('games/audit-smoke/game.js', 'x'), (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY');
  assert.ok(fsm.readdirSync('tmp').includes('out.bin'));
});

test('loadSubpackage: declared name succeeds once, unknown name fails closed', async () => {
  const { wx } = makeEnv();
  const ok = await new Promise((resolve) => {
    wx.loadSubpackage({ name: 'audit-smoke', success: (r) => resolve(r), fail: () => resolve(null) });
  });
  assert.ok(ok && ok.errMsg === 'loadSubpackage:ok');
  assert.ok(wx.__audit_getState().loadedSubpackages.includes('audit-smoke'));

  const failPayload = await new Promise((resolve) => {
    wx.loadSubpackage({ name: 'no-such-sub', success: () => resolve(null), fail: (e) => resolve(e) });
  });
  assert.ok(failPayload && failPayload.errCode === 'WX_SHIM_SUBPACKAGE_NOT_FOUND', 'unknown subpackage must fail, not silently pass');

  const pre = await new Promise((resolve) => {
    wx.preDownloadSubpackage({ name: 'audit-smoke', success: (r) => resolve(r), fail: () => resolve(null) });
  });
  assert.ok(pre && pre.errMsg === 'preDownloadSubpackage:ok');
});

test('loadFont returns cached family for seeded font and null for missing path', () => {
  const { wx } = makeEnv({ files: { 'fonts/ui.ttf': Uint8Array.from([0, 1, 2]) } });
  const fam = wx.loadFont('fonts/ui.ttf');
  assert.ok(typeof fam === 'string' && fam.length > 0);
  assert.equal(wx.loadFont('fonts/ui.ttf'), fam, 'family must be stable per path');
  assert.equal(wx.loadFont('fonts/missing.ttf'), null);
  assert.equal(wx.loadFont(''), null);
});

test('getTextLineHeight validates required args and returns a number', () => {
  const { wx } = makeEnv();
  assert.equal(typeof wx.getTextLineHeight({ fontFamily: 'x', text: '国', fontSize: 20 }), 'number');
  assert.throws(() => wx.getTextLineHeight({ text: 'a' }), WxShimError);
  assert.throws(() => wx.getTextLineHeight({ fontFamily: 'x' }), WxShimError);
});

test('requestAnimationFrame + cancelAnimationFrame honour the queue', async () => {
  const { wx } = makeEnv();
  const seen = [];
  wx.requestAnimationFrame((ts) => seen.push(ts));
  const dropId = wx.requestAnimationFrame(() => seen.push('dropped'));
  wx.cancelAnimationFrame(dropId);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(seen.length, 1);
  assert.equal(typeof seen[0], 'number');
});

test('touch/lifecycle/resize dispatch reaches registered handlers only', () => {
  const { wx } = makeEnv();
  let touches = 0;
  let resizes = 0;
  let shows = 0;
  wx.onTouchStart(() => { touches += 1; });
  wx.onWindowResize(() => { resizes += 1; });
  wx.onShow(() => { shows += 1; });
  assert.equal(wx.__audit_dispatchTouch('start', { touches: [] }), 1);
  assert.equal(wx.__audit_dispatchResize({ windowWidth: 400, windowHeight: 800 }), 1);
  assert.equal(wx.__audit_dispatchLifecycle('show', {}), 1);
  assert.equal(touches, 1);
  assert.equal(resizes, 1);
  assert.equal(shows, 1);
  assert.equal(wx.getSystemInfoSync().windowWidth, 400, 'resize dispatch must update window size');
  assert.throws(() => wx.onTouchStart('nope'), TypeError);
});

test('unimplemented APIs fail closed with WX_SHIM_UNSUPPORTED_API', () => {
  const { wx } = makeEnv();
  assert.ok(WX_ENV_UNSUPPORTED_APIS.includes('login'));
  assert.throws(
    () => wx.login({}),
    (e) => e instanceof WxShimUnsupportedError && e.code === 'WX_SHIM_UNSUPPORTED_API' && e.apiName === 'login',
  );
  assert.throws(() => wx.request({ url: 'https://example.invalid/x' }), WxShimUnsupportedError);
  assert.throws(() => wx.showToast({ title: 'x' }), WxShimUnsupportedError);
});

test('installWxEnv mounts and dispose restores prior wx', () => {
  const host = { wx: { marker: 'orig' } };
  const handle = installWxEnv(host, {});
  assert.ok(handle.wx && handle.wx !== host.wx === false);
  assert.equal(host.wx, handle.wx);
  handle.dispose();
  assert.equal(host.wx.marker, 'orig');
  const bare = {};
  const h2 = installWxEnv(bare, {});
  assert.ok(bare.wx);
  h2.dispose();
  assert.equal('wx' in bare, false);
});

test('API surface counts are 27 implemented / 89 unsupported, disjoint and unique', () => {
  assert.equal(WX_ENV_IMPLEMENTED_APIS.length, 27);
  assert.equal(WX_ENV_UNSUPPORTED_APIS.length, 89);
  assert.equal(new Set(WX_ENV_UNSUPPORTED_APIS).size, 89);
  assert.equal(new Set(WX_ENV_IMPLEMENTED_APIS).size, 27);
  const impl = new Set(WX_ENV_IMPLEMENTED_APIS);
  for (const n of WX_ENV_UNSUPPORTED_APIS) assert.ok(!impl.has(n), `overlap on ${n}`);
});

test('appendFile honours packageFiles read-only guard and appends writable files', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  const failPayloads = [];
  fsm.appendFile({
    filePath: 'games/audit-smoke/game.js',
    data: 'evil',
    fail: (e) => failPayloads.push(e),
    success: () => assert.fail('append to package file must not succeed'),
  });
  assert.equal(failPayloads.length, 1);
  assert.equal(failPayloads[0].errCode, 'WX_SHIM_PACKAGE_READONLY');
  assert.throws(() => fsm.readFileSync('games/audit-smoke/game.js'), (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY');
  // 可写文件正常追加。
  let okMsg = null;
  fsm.appendFile({ filePath: 'notes.txt', data: '!', success: (r) => { okMsg = r.errMsg; } });
  assert.equal(okMsg, 'appendFile:ok');
  assert.equal(fsm.readFileSync('notes.txt', 'utf8'), 'hello shim!');
});

test('saveFile fails closed for missing temp and package-only temp', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  const run = (opts) => {
    const seen = { success: null, fail: null };
    fsm.saveFile({ ...opts, success: (r) => { seen.success = r; }, fail: (e) => { seen.fail = e; } });
    return seen;
  };
  const missing = run({ tempFilePath: 'does/not/exist.bin' });
  assert.equal(missing.success, null);
  assert.equal(missing.fail.errCode, 'WX_SHIM_FILE_NOT_FOUND');
  const pkg = run({ tempFilePath: 'games/audit-smoke/game.js' });
  assert.equal(pkg.success, null);
  assert.equal(pkg.fail.errCode, 'WX_SHIM_PACKAGE_READONLY');
  // 存在且可写 temp 正常保存并落盘。
  fsm.writeFileSync('tmp/in.bin', Uint8Array.from([7, 7, 7]));
  const ok = run({ tempFilePath: 'tmp/in.bin' });
  assert.ok(ok.success && ok.success.errMsg === 'saveFile:ok');
  assert.match(ok.success.savedFilePath, /in\.bin$/);
  assert.deepEqual([...fsm.readFileSync(ok.success.savedFilePath)], [7, 7, 7]);
});

test('rmdir refuses non-empty directories (files, subdirectories, package files)', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  const rmdirOnce = (dirPath) => {
    const seen = { success: null, fail: null };
    fsm.rmdir({ dirPath, success: (r) => { seen.success = r; }, fail: (e) => { seen.fail = e; } });
    return seen;
  };
  // 含可写文件。
  fsm.writeFileSync('tree/inner.txt', 'x');
  const withFile = rmdirOnce('tree');
  assert.equal(withFile.success, null);
  assert.equal(withFile.fail.errCode, 'WX_SHIM_DIR_NOT_EMPTY');
  // 仅含空子目录（无文件）也要拒绝。
  fsm.mkdir({ dirPath: 'tree2/child', recursive: true });
  const withSubdir = rmdirOnce('tree2');
  assert.equal(withSubdir.fail.errCode, 'WX_SHIM_DIR_NOT_EMPTY');
  // 仅含 package 文件也要拒绝（种子 packageFiles 位于 games/audit-smoke/）。
  const withPackage = rmdirOnce('games/audit-smoke');
  assert.equal(withPackage.fail.errCode, 'WX_SHIM_DIR_NOT_EMPTY');
  // 真正为空的目录可删。
  fsm.mkdir({ dirPath: 'empty-dir', recursive: true });
  const empty = rmdirOnce('empty-dir');
  assert.equal(empty.fail, null);
  assert.equal(empty.success.errMsg, 'rmdir:ok');
});

test('async FS invalid paths go through fail callback, never throw synchronously', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  const fails = [];
  const fail = (e) => fails.push(e);
  fsm.rmdir({ dirPath: '', fail });
  fsm.unlink({ filePath: '', fail });
  fsm.appendFile({ filePath: '', data: 'x', fail });
  fsm.saveFile({ tempFilePath: '', fail });
  assert.equal(fails.length, 4);
  for (const f of fails) assert.equal(f.errCode, 'WX_SHIM_INVALID_PATH');
});

test('partial resize merges only provided keys', () => {
  const { wx } = makeEnv();
  wx.__audit_dispatchResize({ windowWidth: 400 });
  const info = wx.getSystemInfoSync();
  assert.equal(info.windowWidth, 400);
  assert.equal(info.windowHeight, 844);
});

test('readdirSync lists subdirectories like async readdir', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  fsm.writeFileSync('dir/sub/inner.txt', 'x');
  fsm.writeFileSync('dir/top.txt', 'y');
  const syncNames = fsm.readdirSync('dir');
  assert.ok(syncNames.includes('sub'), `readdirSync must list subdir, got ${syncNames}`);
  assert.ok(syncNames.includes('top.txt'));
  let asyncNames = null;
  fsm.readdir({ dirPath: 'dir', success: (r) => { asyncNames = r.files; } });
  assert.deepEqual(asyncNames, syncNames);
});

test('GL VERSION constant and getParameter agree; measureText is the documented approximation', () => {
  const { wx } = makeEnv();
  const glCanvas = wx.createOffscreenCanvas({ width: 8, height: 8 });
  const gl = glCanvas.getContext('webgl2');
  assert.equal(gl.VERSION, 0x1f02);
  assert.equal(gl.getParameter(gl.VERSION), 'WebGL 2.0 (audit-shim)');
  assert.equal(gl.getParameter(0x1f02), 'WebGL 2.0 (audit-shim)');
  const ctx2d = wx.createOffscreenCanvas({ width: 8, height: 8 }).getContext('2d');
  // 近似公式：每字符 0.6em，默认 fontSize 16。
  assert.equal(ctx2d.measureText('abcd').width, 4 * 16 * 0.6);
});

test('readFile callback API does not return a Promise', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  let payload = null;
  const ret = fsm.readFile({ filePath: 'notes.txt', encoding: 'utf8', success: (r) => { payload = r; } });
  assert.ok(!(ret instanceof Promise), 'wx readFile must not return Promise in shim shape');
  assert.equal(ret, payload);
  assert.equal(payload.data, 'hello shim');
});

test('invalid system info is rejected at construction', () => {
  assert.throws(
    () => createWxEnv({ systemInfo: { windowWidth: 0 } }),
    (e) => e instanceof WxShimError && e.code === 'WX_SHIM_INVALID_SYSTEM_INFO',
  );
  assert.throws(() => createWxEnv({ menuButton: { left: 0 } }), WxShimError);
});
