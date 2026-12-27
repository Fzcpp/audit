import test from 'node:test';
import assert from 'node:assert/strict';

import { createWxEnv } from '../../src/platform/wx/wx-env.mjs';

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

// P2-1: official sync signatures take a boolean recursive argument.
test('M832-r2 mkdirSync/rmdirSync accept boolean recursive (official form)', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  fsm.mkdirSync('a/b/c', true);
  assert.equal(fsm.statSync('a/b/c').isDirectory, true);
  // existing dir + recursive:true is a no-op success (async parity)
  fsm.mkdirSync('a/b/c', true);
  fsm.mkdirSync('a/b/c', { recursive: true });
  assert.throws(() => fsm.mkdirSync('a/b/c'),
    (e) => e.errCode === 'WX_SHIM_DIR_EXISTS' && e.message.startsWith('mkdirSync:fail '));
  fsm.writeFileSync('a/b/c/leaf.txt', 'x');
  assert.throws(() => fsm.rmdirSync('a/b', false),
    (e) => e.errCode === 'WX_SHIM_DIR_NOT_EMPTY');
  fsm.rmdirSync('a/b', true);
  assert.throws(() => fsm.accessSync('a/b/c/leaf.txt'), (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND');
  assert.throws(() => fsm.accessSync('a/b/c'), (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND');
});

// P2-2: rename guards — self-nesting, package subtree, cross-kind overwrite.
test('M832-r2 rename rejects dir into own subtree / package subtree, file<->dir', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  fsm.writeFileSync('d/inner.txt', 'v');
  const selfNest = ASYNC_OK((cb) => fsm.rename({ oldPath: 'd', newPath: 'd/nested', ...cb }));
  assert.equal(selfNest.success, null);
  assert.equal(selfNest.fail.errCode, 'WX_SHIM_INVALID_ARGUMENT');
  assert.throws(() => fsm.renameSync('d', 'd/nested'),
    (e) => e.errCode === 'WX_SHIM_INVALID_ARGUMENT' && e.message.startsWith('renameSync:fail '));
  assert.equal(fsm.readFileSync('d/inner.txt', 'utf8'), 'v', 'source tree untouched');
  assert.deepEqual(fsm.readdirSync('d'), ['inner.txt']);

  assert.throws(() => fsm.renameSync('d', 'games/audit-smoke/sub'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY');
  assert.throws(() => fsm.accessSync('games/audit-smoke/sub/inner.txt'),
    (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND', 'nothing landed under the package path');
  assert.equal(fsm.readFileSync('d/inner.txt', 'utf8'), 'v', 'source tree untouched');

  fsm.writeFileSync('f.txt', 'data');
  fsm.mkdirSync('targetdir');
  assert.throws(() => fsm.renameSync('f.txt', 'targetdir'),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY');
  assert.equal(fsm.statSync('targetdir').isDirectory, true, 'destination dir survives');
  assert.equal(fsm.readFileSync('f.txt', 'utf8'), 'data', 'source file survives');

  fsm.mkdirSync('srcdir');
  fsm.writeFileSync('srcdir/a.txt', '1');
  assert.throws(() => fsm.renameSync('srcdir', 'notes.txt'),
    (e) => e.errCode === 'WX_SHIM_NOT_DIRECTORY');
  assert.equal(fsm.statSync('notes.txt').isFile, true, 'destination file survives');
  assert.equal(fsm.readFileSync('srcdir/a.txt', 'utf8'), '1', 'source dir survives');
});

// P2-3: copy guards — destination existing dir, source is a directory.
test('M832-r2 copyFile rejects dst dir / src dir on both faces', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  fsm.writeFileSync('csrc.txt', 'bytes');
  fsm.mkdirSync('destdir');
  const ontoDir = ASYNC_OK((cb) => fsm.copyFile({ srcPath: 'csrc.txt', destPath: 'destdir', ...cb }));
  assert.equal(ontoDir.success, null);
  assert.equal(ontoDir.fail.errCode, 'WX_SHIM_IS_DIRECTORY');
  assert.throws(() => fsm.copyFileSync('csrc.txt', 'destdir'),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY' && e.message.startsWith('copyFileSync:fail '));
  assert.equal(fsm.statSync('destdir').isDirectory, true, 'destination dir survives');

  fsm.mkdirSync('sourcedir');
  fsm.writeFileSync('sourcedir/k.txt', '1');
  const fromDir = ASYNC_OK((cb) => fsm.copyFile({ srcPath: 'sourcedir', destPath: 'copied.txt', ...cb }));
  assert.equal(fromDir.success, null);
  assert.equal(fromDir.fail.errCode, 'WX_SHIM_IS_DIRECTORY');
  assert.throws(() => fsm.copyFileSync('sourcedir', 'copied.txt'),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY');
  assert.throws(() => fsm.accessSync('copied.txt'), (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND',
    'no file fabricated from a directory source');

  // package-subtree destination is also refused for copy
  assert.throws(() => fsm.copyFileSync('csrc.txt', 'games/audit-smoke/sub'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY');
});

// Guard against over-rejection: legitimate same-kind renames/copies still work.
test('M832-r2 legitimate copy/rename still succeed after guards', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  fsm.writeFileSync('dirA/inner.txt', 'v');
  fsm.renameSync('dirA', 'dirB');
  assert.equal(fsm.readFileSync('dirB/inner.txt', 'utf8'), 'v');
  fsm.copyFileSync('dirB/inner.txt', 'copy.txt');
  assert.equal(fsm.readFileSync('copy.txt', 'utf8'), 'v');
  fsm.writeFileSync('overwrite.txt', 'old');
  fsm.copyFileSync('copy.txt', 'overwrite.txt');
  assert.equal(fsm.readFileSync('overwrite.txt', 'utf8'), 'v', 'file onto existing file still overwrites');
  fsm.renameSync('copy.txt', 'overwrite.txt');
  assert.equal(fsm.readFileSync('overwrite.txt', 'utf8'), 'v', 'file onto existing file rename still works');
});
