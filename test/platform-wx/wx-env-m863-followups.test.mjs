import test from 'node:test';
import assert from 'node:assert/strict';

import { createWxEnv } from '../../src/platform/wx/wx-env.mjs';

// M863 wave21 follow-ups to M832/M803. Every case below was probed red
// against the pre-fix wx-env before the fix:

// wave20/M832-r3 follow-up: a packageOnly tree (packageFiles declared but no
// seeded bytes) previously had NO directory topology at all — statSync and
// accessSync denied the package file's own parents, readdirSync denied its
// directory, yet the file itself was reachable. The parents must exist as
// directories so traversal/readback agree everywhere.
test('M863 packageOnly parents exist as directories (stat/access/readdir)', () => {
  const { wx } = createWxEnv({ packageFiles: ['games/audit-smoke/game.js'] });
  const fsm = wx.getFileSystemManager();
  assert.equal(fsm.statSync('games').isDirectory, true);
  assert.equal(fsm.statSync('games/audit-smoke').isDirectory, true);
  assert.equal(fsm.statSync('games/audit-smoke').mode, 0o40755);
  assert.equal(fsm.accessSync('games'), undefined);
  assert.equal(fsm.accessSync('games/audit-smoke'), undefined);
  assert.deepEqual(fsm.readdirSync('games'), ['audit-smoke']);
  assert.deepEqual(fsm.readdirSync('games/audit-smoke'), ['game.js']);
  // a self-made sibling still shows up beside the package tree
  fsm.mkdirSync('games/manual');
  assert.deepEqual(fsm.readdirSync('games'), ['audit-smoke', 'manual']);
});

// M832-r2/r3 only guarded package FIlES and package-subtree copy/rename
// destinations. Writing or appending a brand-new path inside the package
// directory used to succeed and stay readable/writable inside the read-only
// namespace. Both write faces must refuse package-subtree creations, and the
// file must not land.
test('M863 writeFile/appendFile refuse to create files inside the package subtree', () => {
  const { wx } = createWxEnv({ packageFiles: ['games/audit-smoke/game.js'] });
  const fsm = wx.getFileSystemManager();
  assert.throws(() => fsm.writeFileSync('games/audit-smoke/new.js', 'x'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY' && e.message.startsWith('writeFileSync:fail '));
  assert.throws(() => fsm.appendFileSync('games/audit-smoke/new2.js', 'y'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY' && e.message.startsWith('appendFileSync:fail '));
  const seen = { fail: null };
  fsm.writeFile({ filePath: 'games/audit-smoke/new3.js', data: 'z', fail: (e) => { seen.fail = e; } });
  assert.equal(seen.fail.errCode, 'WX_SHIM_PACKAGE_READONLY');
  for (const p of ['games/audit-smoke/new.js', 'games/audit-smoke/new2.js', 'games/audit-smoke/new3.js']) {
    assert.throws(() => fsm.accessSync(p), (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND', p);
  }
});

// Cross-kind symmetry with copy/rename (M832-r2): write/append/truncate on
// an existing DIRECTORY used to silently turn the directory into a file
// (and append kept it readable as text). All four faces must refuse with
// WX_SHIM_IS_DIRECTORY and leave the directory intact.
test('M863 write/append/truncate refuse to overwrite a directory', () => {
  const { wx } = createWxEnv({});
  const fsm = wx.getFileSystemManager();
  fsm.mkdirSync('adir');
  assert.throws(() => fsm.writeFileSync('adir', 'x'),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY' && e.message.startsWith('writeFileSync:fail '));
  assert.throws(() => fsm.appendFileSync('adir', 'z'),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY' && e.message.startsWith('appendFileSync:fail '));
  assert.throws(() => fsm.truncateSync('adir', 1),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY' && e.message.startsWith('truncateSync:fail '));
  const seen = { fail: null };
  fsm.appendFile({ filePath: 'adir', data: 'z', fail: (e) => { seen.fail = e; } });
  assert.equal(seen.fail.errCode, 'WX_SHIM_IS_DIRECTORY');
  assert.equal(fsm.statSync('adir').isDirectory, true, 'directory untouched');
  assert.deepEqual(fsm.readdirSync('adir'), []);
});

// mkdir non-recursive on a deep path previously auto-created every missing
// parent (Node-style recursive default). Real wx mkdir fails when the
// parent does not exist; only recursive:true may synthesize intermediates.
test('M863 mkdir without recursive requires an existing parent', () => {
  const { wx } = createWxEnv({});
  const fsm = wx.getFileSystemManager();
  assert.throws(() => fsm.mkdirSync('x/y/z'),
    (e) => e.errCode === 'WX_SHIM_DIR_NOT_FOUND' && e.message.startsWith('mkdirSync:fail '));
  assert.throws(() => fsm.accessSync('x'), (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND',
    'failed non-recursive mkdir created nothing');
  const seen = { fail: null };
  fsm.mkdir({ dirPath: 'p/q', fail: (e) => { seen.fail = e; } });
  assert.equal(seen.fail.errCode, 'WX_SHIM_DIR_NOT_FOUND');
  fsm.mkdirSync('x');
  fsm.mkdirSync('x/y');
  assert.equal(fsm.statSync('x/y').isDirectory, true);
  // recursive still synthesizes the whole chain
  fsm.mkdirSync('x/deep/nested', { recursive: true });
  assert.equal(fsm.statSync('x/deep/nested').isDirectory, true);
});

// Image.decode() after a settled FAILURE used to hang forever: it only
// waited for a future onload/onerror that would never fire again. Track the
// load outcome and settle immediately (reject) once the image failed, while
// a decode() issued during loading still settles with the load (M832).
test('M863 Image.decode rejects immediately after a failed load (was a hang)', async () => {
  const { wx } = createWxEnv({});
  const img = wx.createImage();
  img.src = 'missing.png';
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(img.complete, false);
  await assert.rejects(img.decode(), /image load failed/);
  await assert.rejects(img.decode(), /image load failed/, 'repeated decode after failure also settles');
});

// createImageData(ImageData) previously accepted any Uint8ClampedArray with
// positive integer dims, even when data.length !== width*height*4, while
// putImageData (M777 G2) rejects the same shape. The copy form must reject
// with the same WX_SHIM_INVALID_IMAGE_DATA code.
test('M863 createImageData(ImageData) rejects data-length mismatch', () => {
  const { wx } = createWxEnv({});
  const ctx = wx.createOffscreenCanvas({ width: 8, height: 8 }).getContext('2d');
  assert.throws(
    () => ctx.createImageData({ data: new Uint8ClampedArray(4), width: 2, height: 2 }),
    (e) => e.code === 'WX_SHIM_INVALID_IMAGE_DATA',
  );
  const exact = ctx.createImageData({ data: new Uint8ClampedArray(16), width: 2, height: 2 });
  assert.equal(exact.data.length, 16);
});

// setLineDash previously accepted negative segments (browsers ignore/clamp
// per spec: negative values make the whole call a no-op in Chrome). Negative
// segments must be ignored and keep the previous dash.
test('M863 setLineDash ignores negative segments', () => {
  const { wx } = createWxEnv({});
  const ctx = wx.createOffscreenCanvas({ width: 8, height: 8 }).getContext('2d');
  ctx.setLineDash([4, 2]);
  ctx.setLineDash([-1, 2]);
  assert.deepEqual(ctx.getLineDash(), [4, 2]);
  ctx.setLineDash([3]);
  assert.deepEqual(ctx.getLineDash(), [3]);
});

// M863 fix-pass (post-review hardening of the wave21 delta): mkdir used to
// create directories inside the read-only package subtree on both faces,
// materializing writable topology in a namespace whose files refuse writes.
// mkdir into (or as) a package-subtree path must refuse PACKAGE_READONLY
// pre-mutation, while sibling directories under a package ancestor stay
// creatable.
test('M863 mkdir refuses to create directories inside the package subtree', () => {
  const { wx } = createWxEnv({ packageFiles: ['games/audit-smoke/game.js'] });
  const fsm = wx.getFileSystemManager();
  assert.throws(() => fsm.mkdirSync('games/audit-smoke/sub'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY' && e.message.startsWith('mkdirSync:fail '));
  assert.throws(() => fsm.mkdirSync('games/audit-smoke/deep/nest', { recursive: true }),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY');
  const seen = { fail: null };
  fsm.mkdir({ dirPath: 'games/audit-smoke/sub2', fail: (e) => { seen.fail = e; } });
  assert.equal(seen.fail.errCode, 'WX_SHIM_PACKAGE_READONLY');
  assert.throws(() => fsm.statSync('games/audit-smoke/sub'),
    (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND', 'refused mkdir created nothing');
  // sibling dirs under a package ancestor are not package-subtree paths
  fsm.mkdirSync('games/manual');
  assert.equal(fsm.statSync('games/manual').isDirectory, true);
});

// M863 fix-pass: directory-vs-file confusion on the remaining faces.
// unlink/readFile/getFileInfo on an existing DIRECTORY used to report
// FILE_NOT_FOUND (as if missing); truncate/saveFile of a brand-new path
// inside the package subtree used to report FILE_NOT_FOUND instead of the
// package-readonly refusal the write/append faces give. All faces must
// name the real cause and leave the directory/file untouched.
test('M863 unlink/readFile/getFileInfo/truncate/saveFile name directory and package causes', () => {
  const { wx } = createWxEnv({ packageFiles: ['games/audit-smoke/game.js'] });
  const fsm = wx.getFileSystemManager();
  fsm.mkdirSync('adir');
  assert.throws(() => fsm.unlinkSync('adir'),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY' && e.message.startsWith('unlinkSync:fail '));
  assert.throws(() => fsm.readFileSync('adir'),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY' && e.message.startsWith('readFileSync:fail '));
  assert.throws(() => fsm.getFileInfoSync('adir'),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY' && e.message.startsWith('getFileInfoSync:fail '));
  assert.throws(() => fsm.saveFileSync('adir'),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY' && e.message.startsWith('saveFileSync:fail '));
  const seen = { fail: null };
  fsm.unlink({ filePath: 'adir', fail: (e) => { seen.fail = e; } });
  assert.equal(seen.fail.errCode, 'WX_SHIM_IS_DIRECTORY');
  assert.equal(fsm.statSync('adir').isDirectory, true, 'directory untouched by refused unlink');
  // brand-new paths inside the package subtree: package cause, not missing
  assert.throws(() => fsm.truncateSync('games/audit-smoke/new.js', 0),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY' && e.message.startsWith('truncateSync:fail '));
  assert.throws(() => fsm.saveFileSync('games/audit-smoke/new.js'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY' && e.message.startsWith('saveFileSync:fail '));
});

// M863 fix-pass: normalizePath previously kept 'a//b', 'a/./b', 'a/../a/b'
// and trailing-slash spellings as DISTINCT keys, so every package guard
// (exact membership + subtree prefix) could be bypassed by respelling the
// guarded path: writeFileSync('games//audit-smoke/game.js') overwrote the
// package slot under a second key, appendFileSync('games/./...') appended
// to dual-seeded package bytes, and unlinkSync('games//...') deleted the
// seeded entry. Paths now collapse lexically (clamped at the root, scheme
// pins preserved), so all spellings hit the same slot and the same guard.
test('M863 path spellings (//, /./, /../, trailing /) cannot bypass package guards', () => {
  const { wx } = createWxEnv({
    files: { 'games/audit-smoke/game.js': 'PKGBYTES' },
    packageFiles: ['games/audit-smoke/game.js'],
  });
  const fsm = wx.getFileSystemManager();
  for (const alias of [
    'games//audit-smoke/game.js',
    'games/./audit-smoke/game.js',
    'games/audit-smoke/../audit-smoke/game.js',
    'games/audit-smoke/game.js/',
  ]) {
    assert.throws(() => fsm.writeFileSync(alias, 'HACK'),
      (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY', alias);
    assert.throws(() => fsm.appendFileSync(alias, 'HACK'),
      (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY', alias);
    assert.throws(() => fsm.unlinkSync(alias),
      (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY', alias);
  }
  assert.equal(fsm.readFileSync('games/audit-smoke/game.js', 'utf8'), 'PKGBYTES', 'package bytes survive every alias write/append/unlink');
  // readback aliases resolve to the same slot
  assert.equal(fsm.readFileSync('games//audit-smoke/game.js', 'utf8'), 'PKGBYTES');
  assert.equal(fsm.statSync('games/audit-smoke/').isDirectory, true);
  // new files inside the package tree stay refused under alias spellings
  assert.throws(() => fsm.writeFileSync('games/audit-smoke//evil.js', 'x'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY');
  assert.throws(() => fsm.writeFileSync('games/audit-smoke/../audit-smoke/evil.js', 'x'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY');
});

// rev-m863-b4yi P2-1: the fix-pass above preserved a leading '/' and any
// 'scheme://' pin as DISTINCT keys, so '/games/audit-smoke/game.js' and
// 'wxfile://games/audit-smoke/game.js' (and even 'https://...') wrote,
// appended, unlinked, truncated and mkdir'd parallel writable slots beside
// the canonical package key. All spellings now canonicalize onto ONE key
// space, so every guard fires identically and reads agree across spellings.
test('M863 absolute/scheme spellings cannot bypass package guards (P2-1)', () => {
  const { wx } = createWxEnv({
    files: { 'games/audit-smoke/game.js': 'PKGBYTES' },
    packageFiles: ['games/audit-smoke/game.js'],
  });
  const fsm = wx.getFileSystemManager();
  const PKG = 'games/audit-smoke/game.js';
  for (const alias of ['/' + PKG, `wxfile://${PKG}`, `https://${PKG}`, `../${PKG}`]) {
    assert.throws(() => fsm.writeFileSync(alias, 'HACK'),
      (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY', alias);
    assert.throws(() => fsm.appendFileSync(alias, 'HACK'),
      (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY', alias);
    assert.throws(() => fsm.unlinkSync(alias),
      (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY', alias);
    assert.throws(() => fsm.truncateSync(alias, 0),
      (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY', alias);
    // read-back is consistent across every spelling of the same slot
    assert.equal(fsm.readFileSync(alias, 'utf8'), 'PKGBYTES', alias);
    assert.equal(fsm.statSync(alias).size, 8, alias);
  }
  // brand-new files inside the package tree are refused under alias spellings
  // too, and nothing lands in the canonical namespace.
  assert.throws(() => fsm.writeFileSync('wxfile://games/audit-smoke/evil.js', 'x'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY');
  assert.throws(() => fsm.appendFileSync('/games/audit-smoke/evil2.js', 'x'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY');
  for (const p of ['games/audit-smoke/evil.js', 'games/audit-smoke/evil2.js']) {
    assert.throws(() => fsm.accessSync(p), (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND', p);
  }
  // copy/rename destinations refuse under alias spellings; a scheme-spelled
  // SOURCE of a package file is the canonical key, so it refuses too.
  fsm.writeFileSync('plain.txt', 'PLAIN');
  assert.throws(() => fsm.copyFileSync('plain.txt', 'wxfile://games/audit-smoke/copied.js'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY');
  assert.throws(() => fsm.renameSync(`wxfile://${PKG}`, 'stolen.js'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY');
  assert.equal(fsm.readFileSync(PKG, 'utf8'), 'PKGBYTES', 'package bytes survive every alias mutation');
});

// rev-m863-b4yi P2-1 (mkdir arm) + P2-2: mkdir into the package subtree
// refused only incidentally (DIR_NOT_FOUND) under alias spellings, while a
// scheme spelling even materialized a directory there; and the shim's own
// canonical flow `mkdirSync(wx.env.USER_DATA_PATH + '/sub')` was broken by
// the G4 parent check because 'wxfile://usr' itself was never seeded. The
// configured user-data root (and its parent chain) now exists by definition
// on both mkdir faces, under every spelling of the root.
test('M863 mkdir refuses package-subtree aliases; USER_DATA_PATH root exists (P2-1/P2-2)', () => {
  const { wx } = createWxEnv({
    files: { 'games/audit-smoke/game.js': 'PKGBYTES' },
    packageFiles: ['games/audit-smoke/game.js'],
  });
  const fsm = wx.getFileSystemManager();
  for (const alias of ['/games/audit-smoke/sub', 'wxfile://games/audit-smoke/sub']) {
    assert.throws(() => fsm.mkdirSync(alias),
      (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY', alias);
    const seen = { fail: null };
    fsm.mkdir({ dirPath: alias, fail: (e) => { seen.fail = e; } });
    assert.equal(seen.fail.errCode, 'WX_SHIM_PACKAGE_READONLY', alias);
  }
  assert.throws(() => fsm.statSync('games/audit-smoke/sub'),
    (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND', 'refused alias mkdir created nothing');
  // P2-2: the configured user-data root exists by definition.
  const udp = wx.env.USER_DATA_PATH;
  assert.equal(udp, 'wxfile://usr');
  fsm.mkdirSync(udp + '/sub');
  assert.equal(fsm.statSync('wxfile://usr/sub').isDirectory, true);
  assert.equal(fsm.statSync('/usr/sub').isDirectory, true);
  assert.equal(fsm.statSync('usr/sub').isDirectory, true);
  fsm.mkdirSync('/usr/sub2');
  assert.throws(() => fsm.mkdirSync('usr'),
    (e) => e.errCode === 'WX_SHIM_DIR_EXISTS', 'the seeded root is a real directory');
  const seen = { fail: null };
  fsm.mkdir({ dirPath: udp + '/sub3', fail: (e) => { seen.fail = e; } });
  assert.equal(seen.fail, null, 'async mkdir under USER_DATA_PATH succeeds non-recursively');
  assert.equal(fsm.statSync('wxfile://usr').isDirectory, true);
  assert.deepEqual(fsm.readdirSync('wxfile://usr').sort(), ['sub', 'sub2', 'sub3']);
  // a custom user-data path seeds its whole parent chain too
  const custom = createWxEnv({ userDataPath: 'wxfile://data/custom' });
  const cfsm = custom.wx.getFileSystemManager();
  cfsm.mkdirSync(custom.wx.env.USER_DATA_PATH + '/sub');
  assert.equal(cfsm.statSync('wxfile://data').isDirectory, true);
  assert.equal(cfsm.statSync('/data/custom/sub').isDirectory, true);
  // saveFile still stamps the configured pin on its RESULT and the saved
  // bytes are readable through every spelling of the saved path.
  cfsm.writeFileSync('in.bin', new Uint8Array([7, 7, 7]));
  const saved = cfsm.saveFileSync('in.bin');
  assert.equal(saved, 'wxfile://data/custom/in.bin');
  assert.deepEqual([...cfsm.readFileSync(saved)], [7, 7, 7]);
  assert.deepEqual([...cfsm.readFileSync('data/custom/in.bin')], [7, 7, 7]);
  assert.deepEqual([...cfsm.readFileSync('/data/custom/in.bin')], [7, 7, 7]);
});

// M863 round-2 general pin: ordinary writable paths share ONE slot across
// spellings (no parallel writable namespaces), and '..' clamps at the root
// instead of keeping a leading '../' side slot.
test('M863 ordinary paths share one slot across / and scheme spellings', () => {
  const { wx } = createWxEnv({});
  const fsm = wx.getFileSystemManager();
  fsm.writeFileSync('usr//note.txt', 'A');
  assert.equal(fsm.readFileSync('/usr/note.txt', 'utf8'), 'A');
  assert.equal(fsm.readFileSync('wxfile://usr/note.txt', 'utf8'), 'A');
  fsm.appendFileSync('wxfile://usr/note.txt', 'B');
  assert.equal(fsm.readFileSync('usr/note.txt', 'utf8'), 'AB');
  assert.equal(fsm.readFileSync('../usr/note.txt', 'utf8'), 'AB');
  fsm.unlinkSync('/usr/note.txt');
  assert.throws(() => fsm.accessSync('usr/note.txt'), (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND');
});

// rev-m863-r2 P2-1: the round-2 root arm split the current-directory key by
// spelling ('.' -> '', '..' -> '.', '/' -> '') while _dirs seeds '.' only, so
// stat/access('.') threw FILE_NOT_FOUND while stat/access('..') succeeded —
// the same namespace split at the root. ONE canonical root key '.' now maps
// every root/empty spelling, so all faces agree and no '' slot materializes.
test('M863 all root spellings share one directory key (rev-m863-r2 P2-1)', () => {
  const { wx } = createWxEnv({
    files: { 'games/audit-smoke/game.js': 'PKGBYTES' },
    packageFiles: ['games/audit-smoke/game.js'],
  });
  const fsm = wx.getFileSystemManager();
  const ROOT_SPELLINGS = ['.', '..', '/', 'wxfile://'];
  for (const root of ROOT_SPELLINGS) {
    assert.equal(fsm.statSync(root).isDirectory, true, `statSync(${root}) is the root directory`);
    assert.equal(fsm.statSync(root).mode, 0o40755, `statSync(${root}) mode`);
    assert.equal(fsm.accessSync(root), undefined, `accessSync(${root}) agrees`);
  }
  // async mirrors agree too
  for (const root of ROOT_SPELLINGS) {
    const seen = { ok: null, fail: null };
    fsm.stat({ path: root, success: (r) => { seen.ok = r; }, fail: (e) => { seen.fail = e; } });
    assert.equal(seen.fail, null, `async stat(${root}) agrees`);
    assert.equal(seen.ok.stats.isDirectory, true, `async stat(${root}) is directory`);
    const aseen = { ok: null, fail: null };
    fsm.access({ filePath: root, success: (r) => { aseen.ok = r; }, fail: (e) => { aseen.fail = e; } });
    assert.equal(aseen.fail, null, `async access(${root}) agrees`);
  }
  // writing the root refuses as a directory under every spelling (no file
  // lands under '' or any side key), and the root stays a directory.
  for (const root of ROOT_SPELLINGS) {
    assert.throws(() => fsm.writeFileSync(root, 'x'),
      (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY', `writeFileSync(${root}) refuses as directory`);
  }
  assert.equal(fsm.statSync('.').isDirectory, true, 'root still a directory after refused writes');
  assert.throws(() => fsm.readFileSync('.'),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY', 'readFileSync(.) names directory, not a landed root file');
  assert.throws(() => fsm.unlinkSync('.'),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY', 'unlinkSync(.) names directory');
  assert.throws(() => fsm.mkdirSync('..'),
    (e) => e.errCode === 'WX_SHIM_DIR_EXISTS', 'mkdirSync(..) sees the existing root');
  // the root is permanent: it cannot be renamed away or removed, which
  // would otherwise strand every root spelling on a missing key.
  assert.throws(() => fsm.renameSync('.', 'moved'),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY', 'renameSync(.) refuses to move the root');
  assert.throws(() => fsm.rmdirSync('.', { recursive: true }),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY', 'rmdirSync(.) refuses to remove the root');
  assert.equal(fsm.statSync('.').isDirectory, true, 'root intact after refused rename/rmdir');
  assert.throws(() => fsm.accessSync('moved'), (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND');
  // append/truncate on the root refuse as directory as well
  assert.throws(() => fsm.appendFileSync('.', 'x'),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY', 'appendFileSync(.) refuses as directory');
  assert.throws(() => fsm.truncateSync('/', 0),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY', 'truncateSync(/) refuses as directory');
  // self-rename of the root is pinned deliberately: renaming '.' onto
  // itself throws IS_DIRECTORY (the root-permanence guard fires before the
  // exists-no-op arm, which serves ordinary paths only).
  assert.throws(() => fsm.renameSync('.', '.'),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY', 'renameSync(.->.) pinned: root guard before no-op');
  // readdir('.') lists only real children — no spurious '' entry from a
  // materialized empty-key slot, even after mkdirSync('/') spellings.
  assert.throws(() => fsm.mkdirSync('/'), (e) => e.errCode === 'WX_SHIM_DIR_EXISTS');
  const rootListing = fsm.readdirSync('.');
  assert.equal(rootListing.includes(''), false, "readdirSync('.') has no '' entry");
  assert.deepEqual(rootListing, ['games', 'usr'], "readdirSync('.') lists only real top-level children");
  assert.deepEqual(fsm.readdirSync('..'), rootListing, "readdirSync('..') agrees with readdirSync('.')");
  assert.deepEqual(fsm.readdirSync('/'), rootListing, "readdirSync('/') agrees");
  // package guards stay closed on every root-adjacent spelling too
  assert.throws(() => fsm.writeFileSync('../games/audit-smoke/game.js', 'HACK'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY', '../ package spelling still guarded');
  assert.equal(fsm.readFileSync('games/audit-smoke/game.js', 'utf8'), 'PKGBYTES', 'package bytes intact');
});

// rev-m863-1r9l P2-1: renameEntryCore refused the root as a SOURCE but not
// as a DESTINATION — a directory moved onto '.' merged onto the root and
// stranded every child on unreachable './...' keys (readdir listed them,
// every read/stat/access spelling threw FILE_NOT_FOUND, source gone).
// A dir (or file) rename onto the root now refuses IS_DIRECTORY pre-mutation,
// mirroring the file-onto-directory arm; the source tree stays readable and
// the root listing is unchanged, under every root spelling.
test('M863 renaming a directory (or file) onto the root refuses and strands nothing (rev-m863-1r9l P2-1)', () => {
  const { wx } = createWxEnv({});
  const fsm = wx.getFileSystemManager();
  fsm.mkdirSync('mydir');
  fsm.writeFileSync('mydir/f.txt', 'F');
  fsm.mkdirSync('mydir/sub');
  fsm.writeFileSync('mydir/sub/g.txt', 'G');
  const rootBefore = fsm.readdirSync('.');
  for (const dest of ['.', '..', '/', 'wxfile://', './']) {
    assert.throws(() => fsm.renameSync('mydir', dest),
      (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY' && e.message.startsWith('renameSync:fail '),
      `renameSync(mydir, ${dest}) refuses onto the root`);
  }
  // the async face names the same cause
  const seen = { fail: null };
  fsm.rename({ oldPath: 'mydir', newPath: '.', fail: (e) => { seen.fail = e; } });
  assert.equal(seen.fail && seen.fail.errCode, 'WX_SHIM_IS_DIRECTORY', 'async rename onto root refuses');
  // source tree intact and readable under its real keys; nothing stranded
  // at the root (no f.txt/sub leaked into the root listing).
  assert.equal(fsm.readFileSync('mydir/f.txt', 'utf8'), 'F', 'source file still readable');
  assert.equal(fsm.readFileSync('mydir/sub/g.txt', 'utf8'), 'G', 'nested source file still readable');
  assert.equal(fsm.statSync('mydir').isDirectory, true, 'source dir intact');
  assert.equal(fsm.statSync('mydir/sub').isDirectory, true, 'nested source dir intact');
  assert.deepEqual(fsm.readdirSync('.'), rootBefore, 'root listing unchanged');
  assert.deepEqual(fsm.readdirSync('mydir').sort(), ['f.txt', 'sub'], 'source listing unchanged');
  assert.throws(() => fsm.accessSync('f.txt'), (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND',
    'no f.txt stranded at the root');
  assert.throws(() => fsm.accessSync('./f.txt'), (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND');
  // a FILE rename onto the root refuses identically (already guarded; pinned
  // as the mirror arm so the two source kinds stay symmetric).
  fsm.writeFileSync('note.txt', 'N');
  assert.throws(() => fsm.renameSync('note.txt', '.'),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY', 'file rename onto root refuses');
  assert.equal(fsm.readFileSync('note.txt', 'utf8'), 'N', 'file source intact');
  // an ordinary directory rename still works (the refusal is root-only).
  fsm.renameSync('mydir', 'moved');
  assert.equal(fsm.readFileSync('moved/sub/g.txt', 'utf8'), 'G', 'ordinary dir rename unaffected');
});
