import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  buildLockPayload,
  countActiveSlotsFromNames,
  isActiveSlotName,
  parseChromeCountOutput,
  parseChromeProcessRows,
  computeChromeTreeCounts,
  releasedChromeLockPath,
  releasedSlotPath,
  verifyLockOwnership,
} from './lock-lib.mjs';

export function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function getChromeProcessCount() {
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      '(Get-Process chrome -ErrorAction SilentlyContinue | Measure-Object).Count',
    ], { encoding: 'utf8', timeout: 20000, windowsHide: true });
    return parseChromeCountOutput(out);
  } catch {
    return -1;
  }
}

export function getChromeProcessRows() {
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='SilentlyContinue'; Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | ForEach-Object { \"$($_.ProcessId)|$($_.ParentProcessId)\" }",
    ], { encoding: 'utf8', timeout: 30000, windowsHide: true });
    return parseChromeProcessRows(out);
  } catch {
    return null;
  }
}

export function listActiveSlots(slotsDir) {
  try {
    const names = fs.readdirSync(slotsDir);
    return {
      count: countActiveSlotsFromNames(names),
      names: names.filter((n) => isActiveSlotName(n)),
    };
  } catch {
    return { count: 0, names: [] };
  }
}

export function tryCreateChromeLock(lockPath, payloadObj) {
  let fd = null;
  try {
    fd = fs.openSync(lockPath, 'wx');
    const text = JSON.stringify(payloadObj, null, 2) + '\n';
    fs.writeSync(fd, text, 0, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    return { ok: true };
  } catch (e) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    if (e && e.code === 'EEXIST') return { ok: false, code: 'EEXIST', error: String(e.message || e) };
    throw e;
  }
}

export function readLockFile(lockPath) {
  try {
    return fs.readFileSync(lockPath, 'utf8');
  } catch {
    return null;
  }
}

export function checkLockOwnershipAtPath(lockPath, identity) {
  const content = readLockFile(lockPath);
  return verifyLockOwnership(content, identity);
}

export function releaseChromeLockByRename(lockPath, identity, nowMs = Date.now()) {
  const existsBefore = fs.existsSync(lockPath);
  if (!existsBefore) {
    return { ok: false, lockReleased: false, reason: 'lock-missing-before-release', lockExistsAfterRelease: false };
  }
  const content = readLockFile(lockPath);
  if (!verifyLockOwnership(content, identity)) {
    return { ok: false, lockReleased: false, reason: 'lock-ownership-mismatch-refuse-to-touch', lockExistsAfterRelease: fs.existsSync(lockPath) };
  }
  const dst = releasedChromeLockPath(lockPath, nowMs);
  try {
    fs.renameSync(lockPath, dst);
  } catch (e) {
    return { ok: false, lockReleased: false, reason: `rename-failed:${String(e && e.message || e)}`, lockExistsAfterRelease: fs.existsSync(lockPath) };
  }
  return {
    ok: true,
    lockReleased: true,
    releasedTo: dst,
    releasedFileName: path.basename(dst),
    lockExistsAfterRelease: fs.existsSync(lockPath),
  };
}

export function acquireSlotLock({ slotsDir, owner, task, pid = process.pid, token, nowMs = Date.now() }) {
  const safeTask = String(task || 'm34').replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40);
  const name = `slot-audit-${safeTask}-${pid}-${String(token || '').slice(0, 8)}.lock`;
  const lockPath = path.join(slotsDir, name);
  let fd = null;
  try {
    fd = fs.openSync(lockPath, 'wx');
    fs.writeSync(fd, JSON.stringify({ owner, task, pid, token, start: new Date(nowMs).toISOString(), startMs: nowMs }) + '\n', 0, 'utf8');
    fs.closeSync(fd);
    fd = null;
    return { ok: true, lockPath, name };
  } catch (e) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    return { ok: false, lockPath, name, error: String(e && e.message || e) };
  }
}

export function releaseSlotLockByRename(slotLockPath, identity, nowMs = Date.now()) {
  const dir = path.dirname(slotLockPath);
  const base = path.basename(slotLockPath);
  if (!fs.existsSync(slotLockPath)) return { ok: false, reason: 'slot-missing', activeNameAfterRelease: isActiveSlotName(base) };
  const content = readLockFile(slotLockPath);
  if (!verifyLockOwnership(content, identity)) {
    return { ok: false, reason: 'slot-ownership-mismatch', activeNameAfterRelease: isActiveSlotName(base) };
  }
  const dst = releasedSlotPath(dir, base, nowMs);
  fs.renameSync(slotLockPath, dst);
  return { ok: true, releasedTo: dst, releasedName: path.basename(dst), releasedNameHasReleased: path.basename(dst).includes('released') };
}

export async function drainForExclusiveLock({
  teamDir,
  timeoutMs = 20 * 60 * 1000,
  intervalMs = 15000,
  confirmRounds = 2,
  confirmGapMs = 5000,
  log = () => {},
}) {
  const lockPath = path.join(teamDir, 'chrome.lock');
  const slotsDir = path.join(teamDir, 'slots');
  const startMs = Date.now();
  const deadline = startMs + timeoutMs;
  const samples = [];
  let consecutiveOk = 0;

  while (true) {
    const nowMs = Date.now();
    const lockExists = fs.existsSync(lockPath);
    const slots = listActiveSlots(slotsDir);
    const chromeCount = getChromeProcessCount();
    const ok = !lockExists && slots.count === 0 && chromeCount === 0;
    consecutiveOk = ok ? consecutiveOk + 1 : 0;
    const rec = {
      ts: new Date(nowMs).toISOString(),
      epochMs: nowMs,
      elapsedSec: +((nowMs - startMs) / 1000).toFixed(2),
      lockExists,
      activeSlots: slots.count,
      activeSlotNames: slots.names.slice(0, 10),
      chromeProcs: chromeCount,
      ok,
      consecutiveOk,
    };
    samples.push(rec);
    log(`[drain] elapsed=${rec.elapsedSec}s lockExists=${lockExists} activeSlots=${slots.count} chromeProcs=${chromeCount} consecutiveOk=${consecutiveOk}`);

    if (consecutiveOk >= confirmRounds) {
      return {
        drained: true,
        drainTimedOut: false,
        waitForQuietSec: +((Date.now() - startMs) / 1000).toFixed(3),
        startMs,
        endMs: Date.now(),
        lastSample: rec,
        samples,
      };
    }
    if (nowMs >= deadline) {
      return {
        drained: false,
        drainTimedOut: true,
        waitForQuietSec: +((Date.now() - startMs) / 1000).toFixed(3),
        startMs,
        endMs: Date.now(),
        lastSample: rec,
        samples,
      };
    }
    const waitMs = ok ? confirmGapMs : Math.min(intervalMs, Math.max(1000, deadline - Date.now()));
    await sleepMs(waitMs);
  }
}

export function createLockObject(teamDir, payloadFields) {
  const lockPath = path.join(teamDir, 'chrome.lock');
  const slotsDir = path.join(teamDir, 'slots');
  const payload = buildLockPayload(payloadFields);
  const created = tryCreateChromeLock(lockPath, payload);
  if (!created.ok) return { ok: false, lockCreatedByWrapper: false, code: created.code, error: created.error };
  const identity = { pid: payload.pid, token: payload.token };
  return {
    ok: true,
    lockCreatedByWrapper: true,
    lockPath,
    slotsDir,
    identity,
    payload,
    releasedName: null,
    releasedTo: null,
    lockReleased: false,
    releaseReason: null,
  };
}

export function releaseLockObject(lockObj) {
  if (!lockObj || !lockObj.ok) return { lockReleased: false, lockExistsAfterRelease: lockObj ? fs.existsSync(lockObj.lockPath) : null };
  const res = releaseChromeLockByRename(lockObj.lockPath, lockObj.identity);
  lockObj.lockReleased = res.lockReleased === true;
  lockObj.releaseReason = res.reason || null;
  lockObj.releasedTo = res.releasedTo || null;
  lockObj.releasedName = res.releasedFileName || null;
  return { ...res, lockExistsAfterRelease: fs.existsSync(lockObj.lockPath) };
}

export function makeForeignCounter({ rootPidRef, knownPidsRef }) {
  let maxForeign = 0;
  let checkCount = 0;
  let invalidCount = 0;
  const records = [];
  const check = (tag) => {
    const rows = getChromeProcessRows();
    if (rows === null) {
      invalidCount += 1;
      checkCount += 1;
      const rec = { tag, ts: new Date().toISOString(), error: 'process-list-failed', totalChromeCount: -1, ownChromeCount: -1, foreignChromeCount: -1 };
      records.push(rec);
      return rec;
    }
    const rootPid = typeof rootPidRef === 'function' ? rootPidRef() : null;
    const known = typeof knownPidsRef === 'function' ? knownPidsRef() : (knownPidsRef || []);
    const c = computeChromeTreeCounts(rows, rootPid, known);
    maxForeign = Math.max(maxForeign, c.foreignChromeCount);
    checkCount += 1;
    const rec = { tag, ts: new Date().toISOString(), ...c };
    if (records.length < 300) records.push(rec);
    return rec;
  };
  return {
    check,
    summary: () => ({
      foreignChromeMax: invalidCount > 0 ? Math.max(1, maxForeign) : maxForeign,
      foreignCheckCount: checkCount,
      foreignProcessListFailureCount: invalidCount,
      foreignChecks: records,
      foreignAccountingConsistent: invalidCount === 0,
    }),
  };
}

export function buildLockPayloadForTest(fields) {
  return buildLockPayload(fields);
}
