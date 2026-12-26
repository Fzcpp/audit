import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  acquirePerfWindow,
  releasePerfWindow,
  isPerfWindowLockHeld,
  runPerfWindow,
  inspectPerfWindowState,
  resolveMainCheckoutRoot,
} from '../../tools/air-perf/window-lock.mjs';
import { parseLockContent, formatLockContent } from '../../tools/harness/clean-window.mjs';

function makeTempRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-perf-lock-test-'));
  const teamDir = path.join(dir, '.team');
  const slotsDir = path.join(teamDir, 'slots');
  fs.mkdirSync(slotsDir, { recursive: true });
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return { dir, teamDir, slotsDir, lockPath: path.join(teamDir, 'chrome.lock'), markerPath: path.join(teamDir, 'air-perf-active') };
}

test('acquirePerfWindow creates chrome.lock in clean-window format and air-perf-active marker', async (t) => {
  const env = makeTempRepo(t);
  const h = await acquirePerfWindow({ teamDir: env.teamDir, owner: 'test-owner', timeoutMs: 500 });
  try {
    assert.ok(fs.existsSync(env.lockPath), 'chrome.lock must exist');
    assert.ok(fs.existsSync(env.markerPath), 'air-perf-active must exist');
    const parsedLock = parseLockContent(fs.readFileSync(env.lockPath, 'utf8'));
    assert.equal(parsedLock.pid, process.pid);
    assert.equal(parsedLock.token, h.token);
    assert.equal(parsedLock.owner, 'test-owner');
    assert.equal(parsedLock.quiet, 1);
    const marker = JSON.parse(fs.readFileSync(env.markerPath, 'utf8'));
    assert.equal(marker.token, h.token);
    assert.equal(marker.pid, process.pid);
    assert.ok(marker.startedAt);
    assert.equal(isPerfWindowLockHeld(h), true);

    const state = inspectPerfWindowState({ teamDir: env.teamDir });
    assert.equal(state.chromeLockExists, true);
    assert.equal(state.airPerfActiveExists, true);
    assert.equal(state.competingSlots, 0);
  } finally {
    const rel = releasePerfWindow(h);
    assert.equal(rel.released, true);
  }
  assert.equal(isPerfWindowLockHeld(h), false);
});

test('releasePerfWindow renames chrome.lock to .released-* (never deletes) and archives marker; active paths clean', async (t) => {
  const env = makeTempRepo(t);
  const h = await acquirePerfWindow({ teamDir: env.teamDir, timeoutMs: 500 });
  const rel = releasePerfWindow(h);
  assert.equal(rel.released, true);
  assert.equal(rel.lockExistsAfterRelease, false);
  assert.equal(rel.markerExistsAfterRelease, false);
  assert.equal(fs.existsSync(env.lockPath), false);
  assert.equal(fs.existsSync(env.markerPath), false);
  assert.ok(fs.existsSync(rel.releasedPath), 'renamed .released archive file must still exist');
  const entries = fs.readdirSync(env.teamDir);
  assert.equal(entries.filter((n) => n === 'chrome.lock' || n === 'air-perf-active').length, 0);
});

test('acquirePerfWindow mutual exclusion: second acquisition times out at 100ms and never steals or deletes first lock', async (t) => {
  const env = makeTempRepo(t);
  const h1 = await acquirePerfWindow({ teamDir: env.teamDir, timeoutMs: 500 });
  try {
    const before = fs.readFileSync(env.lockPath, 'utf8');
    await assert.rejects(
      acquirePerfWindow({ teamDir: env.teamDir, timeoutMs: 100, pollMs: 20, owner: 'intruder' }),
      (err) => err && err.code === 'PERF_WINDOW_LOCK_TIMEOUT',
    );
    assert.equal(fs.readFileSync(env.lockPath, 'utf8'), before, 'first lock content must be unchanged');
    assert.equal(isPerfWindowLockHeld(h1), true);
    const state = inspectPerfWindowState({ teamDir: env.teamDir });
    assert.equal(state.competingSlots, 0);
  } finally {
    releasePerfWindow(h1);
  }
});

test('acquirePerfWindow refuses to run when chrome.lock already exists (held by foreign owner)', async (t) => {
  const env = makeTempRepo(t);
  const foreignText = formatLockContent({ owner: 'foreign', task: 'M-other', pid: 999999, token: 'foreign-token-abc', startIso: new Date().toISOString() });
  fs.writeFileSync(env.lockPath, foreignText, 'utf8');
  await assert.rejects(
    acquirePerfWindow({ teamDir: env.teamDir, timeoutMs: 80, pollMs: 20 }),
    (err) => err && err.code === 'PERF_WINDOW_LOCK_TIMEOUT',
  );
  assert.equal(fs.readFileSync(env.lockPath, 'utf8'), foreignText, 'foreign lock must never be modified');
  assert.equal(fs.existsSync(env.markerPath), false, 'marker must not be written without owning chrome.lock');
});

test('releasePerfWindow refuses token mismatch and never removes another owners lock or marker', async (t) => {
  const env = makeTempRepo(t);
  const h = await acquirePerfWindow({ teamDir: env.teamDir, timeoutMs: 500 });
  const fake = { ...h, token: 'wrong-token-0000000000000000' };
  const rel = releasePerfWindow(fake);
  assert.equal(rel.released, false);
  assert.equal(rel.lockReleased, false);
  assert.equal(rel.foreignLock, true);
  assert.ok(fs.existsSync(env.lockPath), 'chrome.lock still exists after failed release');
  assert.ok(fs.existsSync(env.markerPath), 'marker still exists after foreign release attempt');
  assert.equal(h.released, false);
  const cleanRel = releasePerfWindow(h);
  assert.equal(cleanRel.released, true);
});

test('acquirePerfWindow refuses to write marker while another marker exists (cleans up its temporary lock)', async (t) => {
  const env = makeTempRepo(t);
  fs.writeFileSync(env.markerPath, JSON.stringify({ pid: 12345, token: 'other-marker', owner: 'other' }) + '\n', 'utf8');
  await assert.rejects(
    acquirePerfWindow({ teamDir: env.teamDir, timeoutMs: 100, pollMs: 20 }),
    (err) => err && (err.code === 'AIR_PERF_MARKER_CREATE_FAILED' || err.code === 'PERF_WINDOW_LOCK_TIMEOUT'),
  );
  assert.equal(fs.existsSync(env.lockPath), false, 'temporary chrome.lock must be renamed away when marker creation fails');
  assert.ok(fs.existsSync(env.markerPath), 'foreign marker must never be removed');
});

test('non-released slot files in .team/slots block acquisition; released-* and README entries do not', async (t) => {
  const env = makeTempRepo(t);
  fs.writeFileSync(path.join(env.slotsDir, 'README.md'), 'slots doc', 'utf8');
  fs.writeFileSync(path.join(env.slotsDir, 'slot-w1-1234.lock.released-1798000000'), 'old', 'utf8');
  fs.writeFileSync(path.join(env.slotsDir, 'slot-visual-regression-1-1234.lock'), 'owner=test', 'utf8');

  await assert.rejects(
    acquirePerfWindow({ teamDir: env.teamDir, timeoutMs: 100, pollMs: 20 }),
    (err) => err && err.code === 'PERF_WINDOW_LOCK_TIMEOUT',
  );
  assert.equal(fs.existsSync(env.lockPath), false);

  fs.renameSync(
    path.join(env.slotsDir, 'slot-visual-regression-1-1234.lock'),
    path.join(env.slotsDir, 'released-slot-visual-regression-1-1234.lock'),
  );
  const h = await acquirePerfWindow({ teamDir: env.teamDir, timeoutMs: 500 });
  try {
    assert.equal(h.competingSlotsBefore, 0);
  } finally {
    releasePerfWindow(h);
  }
});

test('acquirePerfWindow waits until competing slot is released by another actor', async (t) => {
  const env = makeTempRepo(t);
  const slotFile = path.join(env.slotsDir, 'slot-other-99.lock');
  fs.writeFileSync(slotFile, 'owner=other\n', 'utf8');
  setTimeout(() => {
    try {
      fs.renameSync(slotFile, path.join(env.slotsDir, 'slot-other-99.lock.released-' + Date.now()));
    } catch { /* ignore */ }
  }, 60);
  const h = await acquirePerfWindow({ teamDir: env.teamDir, timeoutMs: 2000, pollMs: 20 });
  try {
    assert.ok(h.acquireWaitMs >= 0);
    assert.equal(h.competingSlotsBefore, 0);
  } finally {
    releasePerfWindow(h);
  }
});

test('slot race right after chrome.lock creation triggers release-and-retry with clean timeout, leaving no lock/marker', async (t) => {
  const env = makeTempRepo(t);
  let calls = 0;
  const fakeListSlots = () => {
    calls += 1;
    return calls === 1 ? [] : ['race-slot.lock'];
  };
  await assert.rejects(
    acquirePerfWindow({ teamDir: env.teamDir, timeoutMs: 120, pollMs: 20, listSlotsFn: fakeListSlots }),
    (err) => err && (err.code === 'PERF_WINDOW_SLOT_RACE_TIMEOUT' || err.code === 'PERF_WINDOW_LOCK_TIMEOUT'),
  );
  assert.equal(fs.existsSync(env.lockPath), false, 'raced chrome.lock must have been released by ownership');
  assert.equal(fs.existsSync(env.markerPath), false, 'marker must not exist');
});

test('runPerfWindow releases lock and marker even when callback throws', async (t) => {
  const env = makeTempRepo(t);
  await assert.rejects(
    runPerfWindow({ teamDir: env.teamDir, timeoutMs: 500 }, async (handle) => {
      assert.ok(fs.existsSync(handle.lockPath));
      throw new Error('simulated measurement crash');
    }),
    /simulated measurement crash/,
  );
  assert.equal(fs.existsSync(env.lockPath), false);
  assert.equal(fs.existsSync(env.markerPath), false);
});

test('releasePerfWindow is idempotent on already-released handle', async (t) => {
  const env = makeTempRepo(t);
  const h = await acquirePerfWindow({ teamDir: env.teamDir, timeoutMs: 500 });
  assert.equal(releasePerfWindow(h).released, true);
  const second = releasePerfWindow(h);
  assert.equal(second.released, true);
  assert.equal(second.alreadyReleased, true);
});

test('isPerfWindowLockHeld detects lock replacement by another token', async (t) => {
  const env = makeTempRepo(t);
  const h = await acquirePerfWindow({ teamDir: env.teamDir, timeoutMs: 500 });
  try {
    const otherContent = formatLockContent({ owner: 'other', task: 'other', pid: 4242, token: 'different-token', startIso: new Date().toISOString() });
    fs.renameSync(env.lockPath, env.lockPath + '.released-replaced-by-test');
    fs.writeFileSync(env.lockPath, otherContent, 'utf8');
    assert.equal(isPerfWindowLockHeld(h), false);
    const rel = releasePerfWindow(h);
    assert.equal(rel.foreignLock, true);
    fs.renameSync(env.lockPath, env.lockPath + '.released-other-' + Date.now());
  } finally {
    releasePerfWindow(h);
  }
});

test('resolveMainCheckoutRoot uses fallback for non-git temp dir and explicit teamDir for isolation', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'air-perf-nongit-'));
  try {
    const root = resolveMainCheckoutRoot(temp);
    assert.equal(path.resolve(root), path.resolve(temp));
    const paths = inspectPerfWindowState({ teamDir: path.join(temp, 'custom-team') });
    assert.equal(paths.teamDir, path.resolve(temp, 'custom-team'));
    assert.equal(path.basename(paths.teamDir), 'custom-team');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
