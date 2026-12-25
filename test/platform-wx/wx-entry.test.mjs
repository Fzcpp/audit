import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WxEntryError,
  assertTokenLive,
  createBootToken,
  createWxEntry,
  isTokenLive,
} from '../../src/platform/wx/wx-entry.mjs';
import { createWxEnv } from '../../src/platform/wx/wx-env.mjs';
import { buildMinimalAir1BytesForTest } from './helpers.mjs';

function makeEntry(extraFiles = {}) {
  const air1 = buildMinimalAir1BytesForTest();
  const { wx, env } = createWxEnv({
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    files: {
      'games/audit-smoke/package.bin': air1,
      ...extraFiles,
    },
  });
  const entry = createWxEntry({
    wx,
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
  });
  return { entry, wx, env, air1 };
}

test('entry loads subpackage then reads AIR1 package with string pool', async () => {
  const { entry } = makeEntry();
  assert.equal(entry.isLoaded('audit-smoke'), false);
  assert.throws(
    () => entry.readPackageFile('audit-smoke', 'package.bin'),
    (e) => e instanceof WxEntryError && e.code === 'WX_ENTRY_SUBPACKAGE_NOT_LOADED',
  );
  const decl = await entry.loadSubpackage('audit-smoke');
  assert.equal(decl.name, 'audit-smoke');
  assert.equal(entry.isLoaded('audit-smoke'), true);

  const { container, strings } = entry.readAir1Package('audit-smoke', 'package.bin');
  assert.ok(container && container.magic === 'AIR1');
  assert.ok(strings, 'string pool reader must be present for SEC_STRINGS');
  assert.ok(strings.size >= 1);
  assert.equal(strings.materializeString(0), 'audit-wx-build-template');
  // 经 ir-wx/air1-pool-view 打开（sectionInfo 仅该路径附加），目录数与池头一致。
  assert.ok(strings.sectionInfo, 'reader must come via air1-pool-view (sectionInfo present)');
  assert.equal(strings.sectionInfo.elementCount, strings.size);
});

test('readPackageFile rejects path traversal and unknown subpackages', async () => {
  const { entry } = makeEntry();
  await entry.loadSubpackage('audit-smoke');
  assert.throws(() => entry.readPackageFile('audit-smoke', '../secret.bin'), WxEntryError);
  assert.throws(() => entry.readPackageFile('nope', 'package.bin'), (e) => e.code === 'WX_ENTRY_SUBPACKAGE_NOT_FOUND');
  await assert.rejects(entry.loadSubpackage('nope'), (e) => e.code === 'WX_ENTRY_SUBPACKAGE_NOT_FOUND');
});

test('preDownload records download without marking loaded', async () => {
  const { entry } = makeEntry();
  await entry.preDownloadSubpackage('audit-smoke');
  assert.equal(entry.isLoaded('audit-smoke'), false, 'preDownload must not count as loaded/executed');
  await entry.loadSubpackage('audit-smoke');
  assert.equal(entry.isLoaded('audit-smoke'), true);
});

test('bootToken: stop() drops guarded callbacks and scheduled work', async () => {
  const { entry } = makeEntry();
  const token = entry.start();
  assert.equal(entry.generation, 1);
  assert.equal(isTokenLive(token), true);
  let calls = 0;
  const guarded = entry.guard(token, () => { calls += 1; });
  guarded();
  assert.equal(calls, 1);
  entry.scheduleGuarded(token, () => { calls += 1; }, 0);
  entry.stop();
  assert.equal(token.stopped, true);
  guarded();
  assert.equal(calls, 1, 'guarded callback after stop must be dropped');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(calls, 1, 'scheduled work after stop must not run');
});

test('second start requires stop first', () => {
  const { entry } = makeEntry();
  entry.start();
  assert.throws(() => entry.start(), (e) => e.code === 'WX_ENTRY_ALREADY_STARTED');
  entry.stop();
  const t2 = entry.start();
  assert.equal(t2.generation, 2);
  entry.stop();
});

test('isTokenLive rejects tokens without a boolean stopped field', () => {
  assert.equal(isTokenLive({}), false);
  assert.equal(isTokenLive({ stopped: 'no' }), false);
  assert.equal(isTokenLive(null), false);
  assert.equal(isTokenLive(undefined), false);
  assert.equal(isTokenLive({ stopped: false }), true);
  assert.equal(isTokenLive({ stopped: true }), false);
  // assertTokenLive 与 isTokenLive 共用同一判定：无 stopped 字段同样拒绝。
  assert.throws(
    () => assertTokenLive({}, 'x'),
    (e) => e instanceof WxEntryError && e.code === 'WX_ENTRY_BOOT_STOPPED',
  );
  assert.throws(() => assertTokenLive({ stopped: 'no' }, 'x'), WxEntryError);
  assert.doesNotThrow(() => assertTokenLive({ stopped: false }, 'x'));
});

test('createBootToken returns a fresh live token', () => {
  const t = createBootToken();
  assert.equal(t.stopped, false);
  assert.equal(isTokenLive(t), true);
  t.stopped = true;
  assert.equal(isTokenLive(t), false);
});

test('entry validates constructor options', () => {
  assert.throws(() => createWxEntry({}), TypeError);
  assert.throws(() => createWxEntry({ wx: {}, subpackages: [] }), TypeError);
  assert.throws(
    () => createWxEntry({ wx: {}, subpackages: [{ name: 'a', root: 'games/a' }, { name: 'a', root: 'games/b' }] }),
    TypeError,
  );
});
