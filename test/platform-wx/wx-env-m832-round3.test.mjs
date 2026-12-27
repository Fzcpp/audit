import test from 'node:test';
import assert from 'node:assert/strict';

import { createWxEnv } from '../../src/platform/wx/wx-env.mjs';

const PKG_PATH = 'games/audit-smoke/game.js';
const PKG_BYTES = 'PKGBYTES';
const ASYNC_OK = (fn) => {
  const seen = { success: null, fail: null, complete: 0 };
  fn({
    success: (r) => { seen.success = r; },
    fail: (e) => { seen.fail = e; },
    complete: () => { seen.complete += 1; },
  });
  return seen;
};

// rev-m832-r2 P2 (r1 P2-2 source-side mirror): renameEntryCore must reject a
// SOURCE directory that CONTAINS a package file. Renaming 'games/audit-smoke'
// (dual-seeded) previously moved the seeded bytes to a writable path; renaming
// 'games' (packageOnly) previously orphaned the package path. Both faces,
// both seedings; package bytes/path must survive every refused rename.
test('M832-r3 dual-seeded: ancestor rename refused, package bytes survive', () => {
  const { wx } = createWxEnv({
    files: { [PKG_PATH]: PKG_BYTES },
    packageFiles: [PKG_PATH],
  });
  const fsm = wx.getFileSystemManager();
  // baseline: the package file itself is read-only
  assert.throws(() => fsm.writeFileSync(PKG_PATH, 'HACKED'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY');

  // async face: rename the package file's parent dir
  const asyncParent = ASYNC_OK((cb) => fsm.rename({ oldPath: 'games/audit-smoke', newPath: 'elsewhere', ...cb }));
  assert.equal(asyncParent.success, null);
  assert.equal(asyncParent.fail.errCode, 'WX_SHIM_PACKAGE_READONLY');

  // sync face: same parent-dir rename
  assert.throws(() => fsm.renameSync('games/audit-smoke', 'elsewhere'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY' && e.message.startsWith('renameSync:fail '));

  // higher ancestor: 'games' rename also refused on the sync face
  assert.throws(() => fsm.renameSync('games', 'moved'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY');

  // survival: nothing landed outside the package namespace, bytes intact,
  // and the package path is still read-only (no HACKED write succeeded there).
  assert.throws(() => fsm.accessSync('elsewhere/game.js'),
    (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND', 'nothing landed at the async rename target');
  assert.throws(() => fsm.accessSync('moved/audit-smoke/game.js'),
    (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND', 'nothing landed at the higher-ancestor rename target');
  assert.equal(fsm.readFileSync(PKG_PATH, 'utf8'), PKG_BYTES, 'package bytes untouched');
  assert.throws(() => fsm.writeFileSync(PKG_PATH, 'HACKED'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY', 'package path still read-only');
  assert.equal(fsm.readFileSync(PKG_PATH, 'utf8'), PKG_BYTES, 'bytes still original after write attempt');
});

test('M832-r3 packageOnly: ancestor rename refused, package path survives', () => {
  const { wx } = createWxEnv({ packageFiles: [PKG_PATH] });
  const fsm = wx.getFileSystemManager();
  fsm.mkdirSync('games/manual');

  // async face: rename the top-level ancestor dir
  const asyncTop = ASYNC_OK((cb) => fsm.rename({ oldPath: 'games', newPath: 'moved', ...cb }));
  assert.equal(asyncTop.success, null);
  assert.equal(asyncTop.fail.errCode, 'WX_SHIM_PACKAGE_READONLY');

  // sync faces: top-level ancestor and the package file's parent dir
  assert.throws(() => fsm.renameSync('games', 'moved'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY' && e.message.startsWith('renameSync:fail '));
  assert.throws(() => fsm.renameSync('games/audit-smoke', 'elsewhere'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY');

  // survival: the package path did NOT move, nothing landed at the targets,
  // and the original path is still the read-only package slot.
  assert.equal(fsm.accessSync(PKG_PATH), undefined, 'package path still exists in place');
  assert.throws(() => fsm.accessSync('moved/audit-smoke/game.js'),
    (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND', 'nothing landed at the moved target');
  assert.throws(() => fsm.accessSync('elsewhere/game.js'),
    (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND', 'nothing landed at the parent-rename target');
  assert.throws(() => fsm.writeFileSync(PKG_PATH, 'HACKED'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY', 'package path still read-only');
  // sibling dirs under the refused ancestor survive untouched (packageOnly
  // has no seeded dirs for the package file, so readdir sees the self-made
  // sibling only — the package slot itself was asserted via accessSync above)
  assert.deepEqual(fsm.readdirSync('games'), ['manual']);
});
