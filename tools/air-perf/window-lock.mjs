/**
 * Exclusive hardware-GPU performance window lock manager (Node side).
 *
 * Follows audit/AGENTS.md §5.2–5.4 and tools/harness/clean-window.mjs:
 * - Lock lives in MAIN checkout root .team/chrome.lock (resolved via git --git-common-dir
 *   from repoRoot; falls back to repoRoot itself when repoRoot is a non-git temp dir).
 * - Atomic creation with fs.openSync 'wx' via createExclusiveLock (key=value format).
 * - Also writes marker file .team/air-perf-active (JSON { pid, owner, token, startedAt }).
 * - Slots in .team/slots are FILES (created with 'wx' by slot gates); active slots are
 *   counted with listActiveSlots (excludes released-*, README, cleanup, dotfiles).
 * - Release NEVER deletes chrome.lock: verifies pid+token ownership and renames to
 *   chrome.lock.released-<ts>. Marker file is also renamed (to air-perf-active.released-<ts>)
 *   only when its token matches, so no active path remains and host rename-only policy holds.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  createExclusiveLock,
  releaseExclusiveLock,
  readLockFile,
  lockMatchesOwner,
  listActiveSlots,
  countActiveSlots,
} from '../harness/clean-window.mjs';

export const AIR_PERF_LOCK_DEFAULTS = Object.freeze({
  timeoutMs: 120000,
  pollMs: 250,
  owner: 'air-perf',
  task: 'air-perf-window',
});

export class PerfWindowLockError extends Error {
  constructor(message, code, details = null) {
    super(message);
    this.name = 'PerfWindowLockError';
    this.code = code || 'PERF_WINDOW_LOCK_ERROR';
    this.details = details;
  }
}

export function resolveMainCheckoutRoot(repoRoot, options = {}) {
  const fallback = path.resolve(repoRoot || process.cwd());
  if (options.teamDir) return path.resolve(path.dirname(options.teamDir));
  if (options.resolveMainRoot === false) return fallback;
  const execImpl = typeof options.execFileSyncImpl === 'function' ? options.execFileSyncImpl : execFileSync;
  try {
    const commonDir = String(execImpl('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: fallback,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
      windowsHide: true,
    })).trim();
    if (commonDir) return path.dirname(path.resolve(commonDir));
  } catch {
    // Non-git directory (e.g. isolated temp root in tests) -> use repoRoot itself.
  }
  return fallback;
}

export function resolvePerfWindowPaths(options = {}) {
  const mainRoot = options.teamDir
    ? path.resolve(path.dirname(path.resolve(options.teamDir)))
    : resolveMainCheckoutRoot(options.repoRoot, options);
  const teamDir = options.teamDir ? path.resolve(options.teamDir) : path.join(mainRoot, '.team');
  return {
    mainRoot,
    teamDir,
    lockPath: options.lockPath ? path.resolve(options.lockPath) : path.join(teamDir, 'chrome.lock'),
    slotsDir: options.slotsDir ? path.resolve(options.slotsDir) : path.join(teamDir, 'slots'),
    markerPath: options.markerPath ? path.resolve(options.markerPath) : path.join(teamDir, 'air-perf-active'),
  };
}

function readMarker(markerPath) {
  try {
    const text = fs.readFileSync(markerPath, 'utf8');
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { exists: true, data: null };
    return { exists: true, data: parsed };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { exists: false, data: null };
    return { exists: true, data: null };
  }
}

function markerMatchesHandle(marker, handle) {
  if (!marker || typeof marker !== 'object' || !handle) return false;
  if (typeof handle.token !== 'string' || handle.token.length === 0) return false;
  return marker.token === handle.token && Number(marker.pid) === Number(handle.pid);
}

function renameToArchive(sourcePath, baseName, nowMs) {
  let candidate = `${sourcePath}.released-${nowMs}`;
  let suffix = 1;
  while (fs.existsSync(candidate) && suffix < 10000) {
    candidate = `${sourcePath}.released-${nowMs}-${suffix}`;
    suffix += 1;
  }
  fs.renameSync(sourcePath, candidate);
  return candidate;
}

export function inspectPerfWindowState(options = {}) {
  const paths = resolvePerfWindowPaths(options);
  const chromeLockExists = fs.existsSync(paths.lockPath);
  const markerState = readMarker(paths.markerPath);
  const activeSlotFiles = listActiveSlots(paths.slotsDir);
  return {
    ...paths,
    chromeLockExists,
    airPerfActiveExists: markerState.exists,
    competingSlots: activeSlotFiles.length,
    activeSlotFiles,
  };
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function acquirePerfWindow(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const timeoutMs = opts.timeoutMs === undefined ? AIR_PERF_LOCK_DEFAULTS.timeoutMs : opts.timeoutMs;
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new PerfWindowLockError('timeoutMs must be a finite non-negative number', 'INVALID_TIMEOUT');
  }
  const pollMs = typeof opts.pollMs === 'number' && Number.isFinite(opts.pollMs) && opts.pollMs > 0
    ? opts.pollMs
    : Math.min(AIR_PERF_LOCK_DEFAULTS.pollMs, Math.max(10, timeoutMs));
  const owner = typeof opts.owner === 'string' && opts.owner.trim() ? opts.owner.trim() : AIR_PERF_LOCK_DEFAULTS.owner;
  const task = typeof opts.task === 'string' && opts.task.trim() ? opts.task.trim() : AIR_PERF_LOCK_DEFAULTS.task;
  const pid = opts.pid === undefined ? process.pid : opts.pid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    throw new PerfWindowLockError('pid must be a positive integer', 'INVALID_PID');
  }
  const token = typeof opts.token === 'string' && opts.token.length > 0
    ? opts.token
    : crypto.randomBytes(16).toString('hex');
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const sleepFn = typeof opts.sleep === 'function' ? opts.sleep : defaultSleep;
  const fsImpl = opts.fs || fs;

  const paths = resolvePerfWindowPaths(opts);
  fsImpl.mkdirSync(paths.teamDir, { recursive: true });

  const startWaitMs = nowFn();
  let attempts = 0;
  let lastCompetingSlots = null;
  let lastLockState = 'absent';

  for (;;) {
    attempts += 1;
    const t = nowFn();
    const lockExists = fsImpl.existsSync(paths.lockPath);
    let competingSlots = null;
    try {
      if (typeof opts.listSlotsFn === 'function') {
        const listed = opts.listSlotsFn(paths.slotsDir);
        competingSlots = Array.isArray(listed) ? listed.length : null;
      } else {
        competingSlots = countActiveSlots(paths.slotsDir);
      }
    } catch {
      competingSlots = null;
    }
    lastCompetingSlots = competingSlots;
    lastLockState = lockExists ? 'chrome.lock-present' : (competingSlots === 0 ? 'clear' : 'slots-present');

    if (!lockExists && competingSlots === 0) {
      const lockCreatedAt = nowFn();
      const create = createExclusiveLock({
        lockPath: paths.lockPath,
        owner,
        task,
        pid,
        token,
        now: () => lockCreatedAt,
        slotsBeforeLock: 0,
        chromeBeforeLock: typeof opts.chromeBeforeLock === 'number' ? opts.chromeBeforeLock : 0,
        quiet: 1,
      });

      if (create.ok) {
        let postLockSlots = null;
        try {
          postLockSlots = typeof opts.listSlotsFn === 'function'
            ? (Array.isArray(opts.listSlotsFn(paths.slotsDir)) ? opts.listSlotsFn(paths.slotsDir).length : null)
            : countActiveSlots(paths.slotsDir);
        } catch { postLockSlots = null; }

        if (postLockSlots !== 0) {
          releaseExclusiveLock({ lockPath: paths.lockPath, pid, token, now: nowFn });
          if (t - startWaitMs >= timeoutMs) {
            throw new PerfWindowLockError(
              `competing slots appeared after chrome.lock creation (count=${postLockSlots}) and did not clear within ${timeoutMs}ms`,
              'PERF_WINDOW_SLOT_RACE_TIMEOUT',
              { competingSlotsBefore: postLockSlots, timeoutMs, attempts },
            );
          }
          await sleepFn(Math.min(pollMs, Math.max(0, timeoutMs - (nowFn() - startWaitMs))));
          continue;
        }

        const startedAtMs = nowFn();
        const startedAt = new Date(startedAtMs).toISOString();
        const markerPayload = {
          pid,
          owner,
          task,
          token,
          startedAt,
          startedAtMs,
          chromeLockPath: paths.lockPath,
          windowType: 'air-perf-hardware-gpu-exclusive',
        };

        let markerFd;
        try {
          markerFd = fsImpl.openSync(paths.markerPath, 'wx');
          fsImpl.writeFileSync(markerFd, JSON.stringify(markerPayload, null, 2) + '\n', 'utf8');
          fsImpl.closeSync(markerFd);
          markerFd = null;
        } catch (err) {
          if (markerFd !== undefined && markerFd !== null) {
            try { fsImpl.closeSync(markerFd); } catch { /* ignore */ }
          }
          releaseExclusiveLock({ lockPath: paths.lockPath, pid, token, now: nowFn });
          throw new PerfWindowLockError(
            `failed to create air-perf-active marker atomically: ${err && err.message ? err.message : String(err)}`,
            'AIR_PERF_MARKER_CREATE_FAILED',
            { cause: err && err.message ? String(err.message) : String(err) },
          );
        }

        return {
          ...paths,
          pid,
          token,
          owner,
          task,
          startMs: lockCreatedAt,
          startIso: create.startIso || startedAt,
          startedAtMs,
          startedAt,
          competingSlotsBefore: 0,
          postLockSlots: 0,
          slotsBeforeLock: 0,
          chromeBeforeLock: typeof opts.chromeBeforeLock === 'number' ? opts.chromeBeforeLock : null,
          acquireAttempts: attempts,
          acquireWaitMs: startedAtMs - startWaitMs,
          released: false,
        };
      }

      if (create.code !== 'LOCK_EXISTS') {
        throw new PerfWindowLockError(
          `atomic chrome.lock creation failed (${create.code}): ${create.message || ''}`,
          create.code || 'LOCK_CREATE_FAILED',
        );
      }
      lastLockState = 'chrome.lock-present-race';
    }

    if (t - startWaitMs >= timeoutMs) {
      const lockRead = lockExists ? readLockFile(paths.lockPath) : { lock: null };
      throw new PerfWindowLockError(
        `timed out after ${timeoutMs}ms waiting for exclusive performance window (lastState=${lastLockState}, competingSlots=${lastCompetingSlots}, lockPath=${paths.lockPath})`,
        'PERF_WINDOW_LOCK_TIMEOUT',
        {
          timeoutMs,
          competingSlotsBefore: lastCompetingSlots,
          lastLockState,
          existingLockOwner: lockRead.lock ? { owner: lockRead.lock.owner, task: lockRead.lock.task, pid: lockRead.lock.pid } : null,
          lockPath: paths.lockPath,
          slotsDir: paths.slotsDir,
        },
      );
    }

    const remaining = timeoutMs - (nowFn() - startWaitMs);
    const waitMs = Math.max(0, Math.min(pollMs, remaining > 0 ? remaining : 0));
    if (waitMs > 0) await sleepFn(waitMs);
    else await sleepFn(0);
  }
}

export function isPerfWindowLockHeld(handle, options = {}) {
  if (!handle || handle.released) return false;
  const lockPath = options.lockPath || handle.lockPath;
  const read = readLockFile(lockPath);
  if (!read.exists || !read.lock) return false;
  return lockMatchesOwner(read.lock, { pid: handle.pid, token: handle.token });
}

export function releasePerfWindow(handle, options = {}) {
  if (!handle || typeof handle !== 'object') {
    return { released: false, reason: 'no-handle', lockExistsAfterRelease: null, markerExistsAfterRelease: null };
  }
  if (handle.released === true) {
    const lockGone = handle.lockPath ? !fs.existsSync(handle.lockPath) : true;
    const markerGone = handle.markerPath ? !fs.existsSync(handle.markerPath) : true;
    return {
      released: lockGone && markerGone,
      alreadyReleased: true,
      lockReleased: lockGone,
      markerReleased: markerGone,
      lockExistsAfterRelease: !lockGone,
      markerExistsAfterRelease: !markerGone,
    };
  }

  const nowFn = typeof options.now === 'function' ? options.now : (handle.now || (() => Date.now()));
  const lockPath = handle.lockPath;
  const markerPath = handle.markerPath;

  let lockRel = { released: false, code: 'NO_LOCK_PATH', lockExistsAfterRelease: lockPath ? fs.existsSync(lockPath) : null };
  if (lockPath) {
    lockRel = releaseExclusiveLock({
      lockPath,
      pid: handle.pid,
      token: handle.token,
      now: nowFn,
      mode: 'rename',
    });
  }

  let markerReleased = false;
  let markerCode = 'NO_MARKER_PATH';
  let markerExistsAfterRelease = markerPath ? fs.existsSync(markerPath) : false;
  if (markerPath) {
    const m = readMarker(markerPath);
    if (!m.exists) {
      markerCode = 'MARKER_MISSING';
      markerExistsAfterRelease = false;
    } else if (!markerMatchesHandle(m.data, handle)) {
      markerCode = 'FOREIGN_MARKER';
      markerExistsAfterRelease = fs.existsSync(markerPath);
    } else {
      try {
        const ts = nowFn();
        renameToArchive(markerPath, 'air-perf-active', typeof ts === 'number' && Number.isFinite(ts) ? ts : Date.now());
        markerReleased = !fs.existsSync(markerPath);
        markerExistsAfterRelease = !markerReleased;
        markerCode = markerReleased ? 'RELEASED' : 'RENAME_INEFFECTIVE';
      } catch (err) {
        markerCode = 'RENAME_FAILED';
        markerExistsAfterRelease = fs.existsSync(markerPath);
        markerReleased = false;
        void err;
      }
    }
  }

  const lockGone = lockPath ? !fs.existsSync(lockPath) : false;
  const fullyReleased = lockGone && !markerExistsAfterRelease && lockRel.foreignLock !== true;
  if (lockGone && !markerExistsAfterRelease) handle.released = true;

  return {
    released: fullyReleased,
    lockReleased: lockRel.released === true,
    markerReleased,
    lockCode: lockRel.code,
    markerCode,
    lockExistsAfterRelease: lockPath ? fs.existsSync(lockPath) : null,
    markerExistsAfterRelease: markerPath ? fs.existsSync(markerPath) : null,
    releasedPath: lockRel.releasedPath || null,
    foreignLock: lockRel.foreignLock === true,
  };
}

export async function runPerfWindow(options, runFn) {
  if (typeof runFn !== 'function') throw new TypeError('runPerfWindow requires a runFn(handle) callback');
  const handle = await acquirePerfWindow(options || {});
  let result;
  try {
    result = await runFn(handle);
  } finally {
    releasePerfWindow(handle);
  }
  return { result, handle, lockReleased: handle.released === true };
}
