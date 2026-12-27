import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WX_ENV_IMPLEMENTED_APIS,
  WX_ENV_UNSUPPORTED_APIS,
  WxShimUnsupportedError,
  createWxEnv,
} from '../../src/platform/wx/wx-env.mjs';

function makeEnv() {
  return createWxEnv({
    files: { 'notes.txt': 'hello shim' },
    packageFiles: ['games/audit-smoke/game.js'],
  });
}
const ASYNC_OK = (fn) => {
  const seen = { success: null, fail: null, complete: 0 };
  fn({
    success: (r) => { seen.success = r; },
    fail: (e) => { seen.fail = e; },
    complete: () => { seen.complete += 1; },
  });
  return seen;
};

test('M832 appendFileSync appends writable files; package guard throws with prefix', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  fsm.appendFileSync('notes.txt', '!');
  assert.equal(fsm.readFileSync('notes.txt', 'utf8'), 'hello shim!');
  fsm.appendFileSync('fresh.txt', Uint8Array.from([65, 66]));
  assert.deepEqual([...fsm.readFileSync('fresh.txt')], [65, 66]);
  assert.throws(
    () => fsm.appendFileSync('games/audit-smoke/game.js', 'evil'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY' && e.message.startsWith('appendFileSync:fail '),
  );
  assert.equal(fsm.accessSync('games/audit-smoke/game.js'), undefined, 'package file still readable view, untouched');
});

test('M832 mkdirSync/rmdirSync mirror async guards (exists / not-empty / recursive)', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  fsm.mkdirSync('d1');
  assert.throws(() => fsm.mkdirSync('d1'), (e) => e.errCode === 'WX_SHIM_DIR_EXISTS' && e.message.startsWith('mkdirSync:fail '));
  fsm.mkdirSync('d1/sub/inner', { recursive: true });
  assert.throws(() => fsm.rmdirSync('d1/sub'), (e) => e.errCode === 'WX_SHIM_DIR_NOT_EMPTY' && e.message.startsWith('rmdirSync:fail '));
  assert.throws(() => fsm.rmdirSync('missing-dir'), (e) => e.errCode === 'WX_SHIM_DIR_NOT_FOUND');
  fsm.rmdirSync('d1/sub/inner', { recursive: true });
  fsm.rmdirSync('d1/sub');
  fsm.rmdirSync('d1');
  assert.throws(() => fsm.accessSync('d1'), (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND');
  // async rmdir also honours recursive (M832 refactor shared the core)
  fsm.mkdirSync('tree/leaf', { recursive: true });
  fsm.writeFileSync('tree/leaf/f.txt', 'x');
  const refused = ASYNC_OK((cb) => fsm.rmdir({ dirPath: 'tree', ...cb }));
  assert.equal(refused.success, null);
  assert.equal(refused.fail.errCode, 'WX_SHIM_DIR_NOT_EMPTY');
  const removed = ASYNC_OK((cb) => fsm.rmdir({ dirPath: 'tree', recursive: true, ...cb }));
  assert.equal(removed.success.errMsg, 'rmdir:ok');
  assert.throws(() => fsm.accessSync('tree/leaf/f.txt'), (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND');
});

test('M832 copyFile/copyFileSync copy bytes, refuse package dst/src and missing src', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  fsm.writeFileSync('src.txt', 'abcdef');
  const ok = ASYNC_OK((cb) => fsm.copyFile({ srcPath: 'src.txt', destPath: 'dst.txt', ...cb }));
  assert.equal(ok.success.errMsg, 'copyFile:ok');
  assert.equal(fsm.readFileSync('dst.txt', 'utf8'), 'abcdef');
  fsm.copyFileSync('src.txt', 'dst2.txt');
  assert.equal(fsm.readFileSync('dst2.txt', 'utf8'), 'abcdef');
  const missing = ASYNC_OK((cb) => fsm.copyFile({ srcPath: 'nope.txt', destPath: 'x.txt', ...cb }));
  assert.equal(missing.success, null);
  assert.equal(missing.fail.errCode, 'WX_SHIM_FILE_NOT_FOUND');
  assert.throws(() => fsm.copyFileSync('src.txt', 'games/audit-smoke/game.js'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY' && e.message.startsWith('copyFileSync:fail '));
  assert.throws(() => fsm.copyFileSync('games/audit-smoke/game.js', 'copy.txt'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY');
  assert.throws(() => fsm.copyFileSync('nope.txt', 'x.txt'),
    (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND');
});

test('M832 rename/renameSync move files and directories; missing/package fail closed', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  fsm.writeFileSync('old.txt', 'data');
  fsm.renameSync('old.txt', 'new.txt');
  assert.equal(fsm.readFileSync('new.txt', 'utf8'), 'data');
  assert.throws(() => fsm.readFileSync('old.txt'), (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND');
  fsm.writeFileSync('dirA/inner.txt', 'v');
  const ok = ASYNC_OK((cb) => fsm.rename({ oldPath: 'dirA', newPath: 'dirB', ...cb }));
  assert.equal(ok.success.errMsg, 'rename:ok');
  assert.equal(fsm.readFileSync('dirB/inner.txt', 'utf8'), 'v');
  assert.throws(() => fsm.accessSync('dirA/inner.txt'), (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND');
  // same-path rename is a no-op success for existing entries
  fsm.renameSync('new.txt', 'new.txt');
  assert.equal(fsm.readFileSync('new.txt', 'utf8'), 'data');
  assert.throws(() => fsm.renameSync('ghost.txt', 'x.txt'),
    (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND' && e.message.startsWith('renameSync:fail '));
  assert.throws(() => fsm.renameSync('new.txt', 'games/audit-smoke/game.js'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY');
  assert.throws(() => fsm.renameSync('games/audit-smoke/game.js', 'stolen.js'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY');
});

test('M832 truncate/truncateSync resize files (shorten/ext/zero), bad offset fails', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  fsm.writeFileSync('t.txt', 'abcdef');
  fsm.truncateSync('t.txt', 3);
  assert.equal(fsm.readFileSync('t.txt', 'utf8'), 'abc');
  fsm.truncateSync('t.txt', 5);
  assert.deepEqual([...fsm.readFileSync('t.txt')], [97, 98, 99, 0, 0], 'extension is zero-filled');
  fsm.truncateSync('t.txt');
  assert.equal(fsm.readFileSync('t.txt').length, 0, 'default length 0 empties the file');
  const ok = ASYNC_OK((cb) => fsm.truncate({ filePath: 'notes.txt', length: 5, ...cb }));
  assert.equal(ok.success.errMsg, 'truncate:ok');
  assert.equal(fsm.readFileSync('notes.txt', 'utf8'), 'hello');
  for (const bad of [-1, 1.5, NaN, '3']) {
    assert.throws(() => fsm.truncateSync('notes.txt', bad),
      (e) => e.errCode === 'WX_SHIM_INVALID_ARGUMENT' && e.message.startsWith('truncateSync:fail '),
      `offset ${String(bad)}`);
  }
  assert.throws(() => fsm.truncateSync('games/audit-smoke/game.js', 1),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY');
  assert.throws(() => fsm.truncateSync('missing.txt', 1),
    (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND');
});

test('M832 saveFileSync returns savedFilePath and copies bytes; failures throw', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  fsm.writeFileSync('tmp/in.bin', Uint8Array.from([7, 7, 7]));
  const saved = fsm.saveFileSync('tmp/in.bin');
  assert.match(saved, /in\.bin$/);
  assert.deepEqual([...fsm.readFileSync(saved)], [7, 7, 7]);
  fsm.writeFileSync('tmp/in.bin', Uint8Array.from([9]));
  assert.deepEqual([...fsm.readFileSync(saved)], [7, 7, 7], 'saved copy is independent of template');
  assert.throws(() => fsm.saveFileSync('does/not/exist.bin'),
    (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND' && e.message.startsWith('saveFileSync:fail '));
  assert.throws(() => fsm.saveFileSync('games/audit-smoke/game.js'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY');
});

test('M832 getFileInfoSync mirrors getFileInfo; statSync now shares the async shape', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  assert.deepEqual(fsm.getFileInfoSync('notes.txt'), { size: 10, digest: '' });
  assert.throws(() => fsm.getFileInfoSync('missing.txt'),
    (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND' && e.message.startsWith('getFileInfoSync:fail '));
  const syncStats = fsm.statSync('notes.txt');
  assert.deepEqual(Object.keys(syncStats).sort(),
    ['creationTime', 'isDirectory', 'isFile', 'lastAccessedTime', 'lastModifiedTime', 'mode', 'size']);
  assert.equal(syncStats.size, 10);
  assert.equal(syncStats.isFile, true);
  let asyncStats = null;
  fsm.stat({ path: 'notes.txt', success: (r) => { asyncStats = r.stats; } });
  assert.deepEqual(syncStats, asyncStats, 'sync/async stat shapes agree');
  fsm.mkdirSync('somedir');
  const dirStats = fsm.statSync('somedir');
  assert.equal(dirStats.isDirectory, true);
  assert.equal(dirStats.mode, 0o40755);
});

test('M832 ShimImage.decode resolves after load, rejects without src / on failure', async () => {
  const { wx } = makeEnv();
  const bare = wx.createImage();
  await assert.rejects(bare.decode(), /no src/);
  const noSrc = wx.createImage();
  noSrc.src = '';
  await assert.rejects(noSrc.decode(), /no src/);

  const img = wx.createImage();
  let chained = 0;
  img.onload = () => { chained += 1; };
  img.src = 'data:image/png;base64,xx';
  await img.decode();
  assert.equal(img.complete, true);
  assert.equal(chained, 1, 'existing onload still fires alongside decode');
  await img.decode();
  assert.equal(chained, 1, 'already-complete decode resolves immediately');

  const bad = wx.createImage();
  let chainedErr = 0;
  bad.onerror = () => { chainedErr += 1; };
  bad.src = 'missing.png';
  await assert.rejects(bad.decode(), /image load failed/);
  assert.equal(chainedErr, 1, 'existing onerror still fires alongside decode rejection');
});

test('M832 canvas.transferControlToOffscreen exists and fails closed explicitly', () => {
  const { wx } = makeEnv();
  const canvas = wx.createCanvas();
  assert.equal(typeof canvas.transferControlToOffscreen, 'function');
  assert.throws(() => canvas.transferControlToOffscreen(),
    (e) => e instanceof WxShimUnsupportedError && e.code === 'WX_SHIM_UNSUPPORTED_API');
});

test('M832 surface unchanged: 44 implemented / 76 unsupported; FS gains are not wx-level APIs', () => {
  assert.equal(WX_ENV_IMPLEMENTED_APIS.length, 44);
  assert.equal(WX_ENV_UNSUPPORTED_APIS.length, 76);
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  for (const name of ['appendFileSync', 'mkdirSync', 'rmdirSync', 'copyFileSync', 'copyFile', 'renameSync', 'rename', 'truncateSync', 'truncate', 'saveFileSync', 'getFileInfoSync']) {
    assert.equal(typeof fsm[name], 'function', `fs.${name}`);
  }
});
