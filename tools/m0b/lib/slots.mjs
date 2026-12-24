import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const DEFAULT_OWNER = 'audit-m0b-runtime-probe';
export const DEFAULT_MAX_WAIT_MS = 10 * 60 * 1000;
export const DEFAULT_POLL_MS = 12000;

export function isActiveSlotName(name) {
  if (!name || typeof name !== 'string') return false;
  if (name === 'README.md' || name.startsWith('V5-CLEANUP')) return false;
  if (name.startsWith('released')) return false;
  if (name.includes('.released-')) return false;
  return true;
}

export function listActiveSlots(slotsDir) {
  let names;
  try {
    names = fs.readdirSync(slotsDir);
  } catch {
    return [];
  }
  return names.filter(isActiveSlotName).sort();
}

export function inspectTeamState(mainRoot) {
  const teamDir = path.join(mainRoot, '.team');
  const slotsDir = path.join(teamDir, 'slots');
  const chromeLockPath = path.join(teamDir, 'chrome.lock');
  const chromeLockExists = fs.existsSync(chromeLockPath);
  const activeSlots = listActiveSlots(slotsDir);
  return {
    teamDir,
    slotsDir,
    chromeLockPath,
    chromeLockExists,
    activeSlots,
    activeSlotCount: activeSlots.length,
  };
}

export function countChromeProcesses() {
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq chrome.exe', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return out.split(/\r?\n/).filter((line) => /chrome\.exe/i.test(line)).length;
  } catch {
    return null;
  }
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function lockContent(handle) {
  return JSON.stringify({
    owner: handle.owner,
    task: handle.task,
    pid: handle.pid,
    startedAt: handle.startedAtIso,
    startedAtMs: handle.startedAtMs,
    probe: handle.probe,
  });
}

function tryCreateLock(slotsDir, handle) {
  fs.mkdirSync(slotsDir, { recursive: true });
  const lockPath = path.join(slotsDir, handle.lockFile);
  let fd;
  try {
    fd = fs.openSync(lockPath, 'wx');
  } catch (err) {
    if (err && err.code === 'EEXIST') return { ok: false, reason: 'lock-file-exists', lockPath };
    throw err;
  }
  try {
    fs.writeFileSync(fd, lockContent(handle), 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  return { ok: true, lockPath };
}

export async function acquireSlot(options = {}) {
  const mainRoot = options.mainRoot;
  if (!mainRoot) throw new Error('acquireSlot requires mainRoot');
  const owner = options.owner || DEFAULT_OWNER;
  const task = options.task || 'm0b-runtime-probe';
  const probe = options.probe || 'M19';
  const maxWaitMs = options.maxWaitMs === undefined ? DEFAULT_MAX_WAIT_MS : options.maxWaitMs;
  const pollMs = options.pollMs === undefined ? DEFAULT_POLL_MS : options.pollMs;
  const now = options.now || (() => Date.now());
  const sleep = options.sleep || sleepMs;
  const log = options.log || (() => {});
  const pid = options.pid === undefined ? process.pid : options.pid;

  const startedAtMs = now();
  const isoTag = new Date(startedAtMs).toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
  const lockFile = `slot-audit-m0b-${task.replace(/[^A-Za-z0-9_-]/g, '-')}-${pid}-${isoTag}.lock`;

  let waitedMs = 0;
  let lastState = null;
  for (;;) {
    const state = inspectTeamState(mainRoot);
    lastState = {
      chromeLockExists: state.chromeLockExists,
      activeSlotCount: state.activeSlotCount,
      activeSlots: state.activeSlots.slice(),
    };
    if (state.chromeLockExists || state.activeSlotCount >= 2) {
      const reason = state.chromeLockExists ? 'chrome.lock present' : `active slots = ${state.activeSlotCount} (>= 2)`;
      if (waitedMs >= maxWaitMs) {
        return {
          ok: false,
          reason: `timeout waiting for browser slot discipline: ${reason}`,
          waitedMs,
          lastState,
          owner,
          task,
        };
      }
      const delay = Math.min(pollMs, Math.max(1, maxWaitMs - waitedMs));
      log(`[slot] waiting (${reason}); retry in ${Math.round(delay / 1000)}s (waited ${Math.round(waitedMs / 1000)}s)`);
      await sleep(delay);
      waitedMs = now() - startedAtMs;
      continue;
    }

    const handle = {
      owner,
      task,
      pid,
      probe,
      startedAtIso: new Date(startedAtMs).toISOString(),
      startedAtMs,
      lockFile,
    };
    const created = tryCreateLock(state.slotsDir, handle);
    if (!created.ok) {
      if (waitedMs >= maxWaitMs) {
        return { ok: false, reason: `timeout: ${created.reason}`, waitedMs, lastState, owner, task };
      }
      log(`[slot] ${created.reason}; retry in ${Math.round(pollMs / 1000)}s`);
      await sleep(pollMs);
      waitedMs = now() - startedAtMs;
      continue;
    }

    const after = inspectTeamState(mainRoot);
    const afterSlots = after.activeSlots;
    if (after.chromeLockExists || after.activeSlotCount > 2) {
      const released = releaseSlot({ mainRoot, lockPath: created.lockPath, pid, owner });
      const reason = after.chromeLockExists
        ? 'chrome.lock appeared while creating slot'
        : `active slots after create = ${after.activeSlotCount} (> 2)`;
      log(`[slot] post-create recheck failed (${reason}); released=${released.released}`);
      if (waitedMs >= maxWaitMs) {
        return {
          ok: false,
          reason: `timeout after post-create recheck failure: ${reason}`,
          waitedMs,
          lastState: {
            chromeLockExists: after.chromeLockExists,
            activeSlotCount: after.activeSlotCount,
            activeSlots: afterSlots,
          },
          owner,
          task,
        };
      }
      await sleep(pollMs);
      waitedMs = now() - startedAtMs;
      continue;
    }

    const chromeProcsBefore = countChromeProcesses();
    return {
      ok: true,
      mainRoot,
      slotsDir: state.slotsDir,
      lockPath: created.lockPath,
      lockFile,
      owner,
      task,
      pid,
      probe,
      startedAtMs,
      startedAtIso: handle.startedAtIso,
      waitedMs,
      activeSlotsBefore: state.activeSlots,
      activeSlotsAfterCreate: afterSlots,
      chromeLockExistsAfterCreate: after.chromeLockExists,
      chromeProcsBefore,
    };
  }
}

export function releaseSlot(options = {}) {
  const { mainRoot, lockPath } = options;
  if (!mainRoot || !lockPath) throw new Error('releaseSlot requires mainRoot and lockPath');
  if (!fs.existsSync(lockPath)) {
    return { ok: true, released: false, reason: 'lock file already absent', lockExistsAfterRelease: false };
  }
  let content = null;
  try {
    content = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    content = null;
  }
  const expectedPid = options.pid === undefined ? process.pid : options.pid;
  const expectedOwner = options.owner || DEFAULT_OWNER;
  if (!content || content.pid !== expectedPid || content.owner !== expectedOwner) {
    return {
      ok: false,
      released: false,
      reason: 'refusing to rename lock not owned by this process',
      lockExistsAfterRelease: true,
    };
  }
  const slotsDir = path.join(mainRoot, '.team', 'slots');
  const base = path.basename(lockPath).replace(/\.lock$/i, '');
  let target = path.join(slotsDir, `released-${base}-${Date.now()}.lock`);
  let attempt = 0;
  while (fs.existsSync(target)) {
    attempt += 1;
    target = path.join(slotsDir, `released-${base}-${Date.now()}-${attempt}.lock`);
  }
  try {
    fs.renameSync(lockPath, target);
  } catch (err) {
    return {
      ok: false,
      released: false,
      reason: `rename failed: ${String(err && err.message ? err.message : err)}`,
      lockExistsAfterRelease: fs.existsSync(lockPath),
    };
  }
  const existsAfter = fs.existsSync(lockPath);
  return {
    ok: !existsAfter,
    released: true,
    releasedTo: target,
    releasedToBasename: path.basename(target),
    lockExistsAfterRelease: existsAfter,
  };
}

export function summarizeSlotHandle(handle) {
  if (!handle) return null;
  const out = {
    ok: Boolean(handle.ok),
    owner: handle.owner || null,
    task: handle.task || null,
    lockFile: handle.lockFile || null,
    waitedMs: handle.waitedMs ?? null,
    waitedSec: handle.waitedMs === undefined ? null : Math.round((handle.waitedMs / 1000) * 10) / 10,
    activeSlotsBefore: handle.activeSlotsBefore || null,
    activeSlotsAfterCreate: handle.activeSlotsAfterCreate || null,
    chromeProcsBefore: handle.chromeProcsBefore ?? null,
    startedAt: handle.startedAtIso || null,
  };
  if (!handle.ok) {
    out.reason = handle.reason || null;
    out.lastState = handle.lastState || null;
  }
  return out;
}
