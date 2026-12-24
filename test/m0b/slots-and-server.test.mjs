import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  acquireSlot,
  countChromeProcesses,
  inspectTeamState,
  isActiveSlotName,
  listActiveSlots,
  releaseSlot,
  summarizeSlotHandle,
} from '../../tools/m0b/lib/slots.mjs';
import {
  mimeTypeFor,
  resolveRequestPath,
  startStaticServer,
} from '../../tools/m0b/lib/static-server.mjs';

function makeTempMainRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm0b-slots-'));
  fs.mkdirSync(path.join(dir, '.team', 'slots'), { recursive: true });
  return dir;
}

test('slot 文件名活跃判定过滤 released/README/V5-CLEANUP 等非活跃项', () => {
  assert.equal(isActiveSlotName('slot-audit-foo-123.lock'), true);
  assert.equal(isActiveSlotName('slot-audit-foo-123.lock.released-1700'), false);
  assert.equal(isActiveSlotName('released-slot-audit-foo-123.lock'), false);
  assert.equal(isActiveSlotName('released-rel198.lock'), false);
  assert.equal(isActiveSlotName('README.md'), false);
  assert.equal(isActiveSlotName('V5-CLEANUP-LOG.txt'), false);
  assert.equal(isActiveSlotName(''), false);
  assert.equal(isActiveSlotName(null), false);

  const root = makeTempMainRoot();
  try {
    const slotsDir = path.join(root, '.team', 'slots');
    fs.writeFileSync(path.join(slotsDir, 'README.md'), 'x');
    fs.writeFileSync(path.join(slotsDir, 'released-old.lock'), 'x');
    fs.writeFileSync(path.join(slotsDir, 'slot-old.lock.released-123'), 'x');
    fs.writeFileSync(path.join(slotsDir, 'slot-live-b.lock'), 'x');
    fs.writeFileSync(path.join(slotsDir, 'slot-live-a.lock'), 'x');
    assert.deepEqual(listActiveSlots(slotsDir), ['slot-live-a.lock', 'slot-live-b.lock']);
    assert.deepEqual(listActiveSlots(path.join(root, 'missing-dir')), []);
    const state = inspectTeamState(root);
    assert.equal(state.chromeLockExists, false);
    assert.equal(state.activeSlotCount, 2);
    fs.writeFileSync(path.join(root, '.team', 'chrome.lock'), 'held');
    assert.equal(inspectTeamState(root).chromeLockExists, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('acquireSlot 建锁并 releaseSlot 按归属 rename 释放，不删改他人锁', async () => {
  const root = makeTempMainRoot();
  try {
    const handle = await acquireSlot({ mainRoot: root, task: 'unit-test', owner: 'audit-m0b-runtime-probe', pid: 4242, log: () => {} });
    assert.equal(handle.ok, true);
    assert.equal(handle.chromeLockExistsAfterCreate, false);
    assert.match(handle.lockFile, /^slot-audit-m0b-unit-test-4242-\d+\.lock$/);
    assert.equal(fs.existsSync(handle.lockPath), true);
    const content = JSON.parse(fs.readFileSync(handle.lockPath, 'utf8'));
    assert.equal(content.owner, 'audit-m0b-runtime-probe');
    assert.equal(content.task, 'unit-test');
    assert.equal(content.pid, 4242);
    assert.equal(listActiveSlots(path.join(root, '.team', 'slots')).length, 1);

    const foreign = releaseSlot({ mainRoot: root, lockPath: handle.lockPath, pid: 9999, owner: 'audit-m0b-runtime-probe' });
    assert.equal(foreign.ok, false);
    assert.equal(foreign.released, false);
    assert.equal(fs.existsSync(handle.lockPath), true, 'pid 不匹配时不得改名他人锁');

    const released = releaseSlot({ mainRoot: root, lockPath: handle.lockPath, pid: 4242, owner: 'audit-m0b-runtime-probe' });
    assert.equal(released.ok, true);
    assert.equal(released.released, true);
    assert.equal(released.lockExistsAfterRelease, false);
    assert.match(path.basename(released.releasedTo), /^released-slot-audit-m0b-unit-test-4242-/);
    assert.equal(fs.existsSync(handle.lockPath), false);
    assert.equal(listActiveSlots(path.join(root, '.team', 'slots')).length, 0);

    const again = releaseSlot({ mainRoot: root, lockPath: handle.lockPath, pid: 4242, owner: 'audit-m0b-runtime-probe' });
    assert.equal(again.ok, true);
    assert.equal(again.released, false);
    assert.equal(again.lockExistsAfterRelease, false);
    const summary = summarizeSlotHandle(handle);
    assert.equal(summary.ok, true);
    assert.equal(summary.lockFile, handle.lockFile);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('活跃槽位≥2 或存在 chrome.lock 时 acquireSlot 等待并超时放弃，不建锁', async () => {
  const root = makeTempMainRoot();
  try {
    const slotsDir = path.join(root, '.team', 'slots');
    fs.writeFileSync(path.join(slotsDir, 'slot-other-a.lock'), 'a');
    fs.writeFileSync(path.join(slotsDir, 'slot-other-b.lock'), 'b');
    const busy = await acquireSlot({ mainRoot: root, task: 'unit-busy', owner: 'audit-m0b-runtime-probe', pid: 111, maxWaitMs: 40, pollMs: 15, log: () => {} });
    assert.equal(busy.ok, false);
    assert.match(busy.reason, /timeout waiting for browser slot discipline/);
    assert.equal(listActiveSlots(slotsDir).length, 2, '等待超时不得删除或创建槽位文件');
    assert.equal(listActiveSlots(slotsDir).some((n) => n.includes('unit-busy')), false);

    fs.rmSync(path.join(slotsDir, 'slot-other-b.lock'));
    fs.writeFileSync(path.join(root, '.team', 'chrome.lock'), 'locked');
    const locked = await acquireSlot({ mainRoot: root, task: 'unit-lock', owner: 'audit-m0b-runtime-probe', pid: 112, maxWaitMs: 40, pollMs: 15, log: () => {} });
    assert.equal(locked.ok, false);
    assert.match(locked.reason, /timeout waiting for browser slot discipline: chrome\.lock present/);
    assert.equal(fs.existsSync(path.join(root, '.team', 'chrome.lock')), true, '不得触碰 chrome.lock');
    assert.equal(listActiveSlots(slotsDir).some((n) => n.includes('unit-lock')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('countChromeProcesses 返回 null 或非负整数', () => {
  const count = countChromeProcesses();
  assert.equal(count === null || (Number.isInteger(count) && count >= 0), true);
});

test('resolveRequestPath 防目录穿越/编码错误且给出 MIME', () => {
  const root = path.resolve(os.tmpdir(), 'm0b-root');
  assert.equal(resolveRequestPath(root, '/').rel, 'index.html');
  assert.equal(resolveRequestPath(root, '/game.html?v=1').rel, 'game.html');
  assert.equal(resolveRequestPath(root, '/ui/%E6%B8%B8%E6%88%8F.css').status, 200);
  assert.equal(resolveRequestPath(root, '/../secret.txt').ok, false);
  assert.equal(resolveRequestPath(root, '/..%2fsecret.txt').ok, false);
  assert.equal(resolveRequestPath(root, '/%E0%A4%A').status, 400);
  assert.equal(resolveRequestPath(root, '/a%00b').status, 400);
  assert.equal(resolveRequestPath(root, '/\\..\\x').ok, false);
  assert.equal(mimeTypeFor('game.html'), 'text/html; charset=utf-8');
  assert.equal(mimeTypeFor('game.js'), 'text/javascript; charset=utf-8');
  assert.equal(mimeTypeFor('layout_kernel.wasm'), 'application/wasm');
  assert.equal(mimeTypeFor('foo.unknown'), 'application/octet-stream');
});

test('startStaticServer 仅本地随机端口服务静态文件并统计 200/404/405', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm0b-server-'));
  fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><title>fixture</title>');
  fs.mkdirSync(path.join(root, 'ui'));
  fs.writeFileSync(path.join(root, 'ui', 'game.js'), 'export const x = 1;\n');
  let server = null;
  try {
    server = await startStaticServer({ rootDir: root });
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.notEqual(server.port, 0);
    const idx = await fetch(`${server.url}/`);
    assert.equal(idx.status, 200);
    assert.match(idx.headers.get('content-type'), /text\/html/);
    assert.match(await idx.text(), /fixture/);
    const js = await fetch(`${server.url}/ui/game.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);
    assert.equal(await js.text(), 'export const x = 1;\n');
    const head = await fetch(`${server.url}/index.html`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    const missing = await fetch(`${server.url}/missing.png`);
    assert.equal(missing.status, 404);
    const post = await fetch(`${server.url}/index.html`, { method: 'POST' });
    assert.equal(post.status, 405);
    const traversal = await fetch(`${server.url}/..%2foutside.txt`);
    assert.ok(traversal.status === 403 || traversal.status === 404);
    assert.equal(server.stats.ok >= 2, true);
    assert.equal(server.stats.notFound, 1);
    assert.equal(server.stats.notFoundPaths['/missing.png'], 1);
    await server.close();
    server = null;
  } finally {
    if (server) await server.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});
