import path from 'node:path';

export const DEFAULT_WINDOW_POLICY = Object.freeze({
  probeRatioMin: 0.75,
  probeRatioMax: 1.25,
  preLockProbeMaxDeviationPct: 25,
  driftRatioMin: 0.75,
  driftRatioMax: 1.25,
  maxLoadPct: 60,
  minSampleCounts: Object.freeze({
    'cold-deck': 8,
    'cold-battle': 8,
    'steady-deck': 16,
    'steady-battle': 16,
  }),
});

export function isActiveSlotName(name) {
  const text = String(name || '');
  if (!text) return false;
  const lower = text.toLowerCase();
  if (lower.startsWith('released')) return false;
  if (lower.includes('.released-')) return false;
  if (lower.startsWith('readme')) return false;
  if (lower.startsWith('v5-cleanup')) return false;
  return true;
}

export function countActiveSlotsFromNames(names) {
  return (Array.isArray(names) ? names : []).filter((n) => isActiveSlotName(n)).length;
}

export function releasedSlotPath(slotsDir, originalName, ts = Date.now()) {
  const base = String(originalName).replace(/\.lock$/i, '').replace(/\.released-.*$/i, '');
  return path.join(slotsDir, `released-${base}-${ts}.lock`);
}

export function releasedChromeLockPath(lockPath, ts = Date.now()) {
  return `${lockPath}.released-${ts}`;
}

export function buildLockPayload({ owner, task, pid, token, slotsBeforeLock, chromeBeforeLock, nowMs = Date.now() }) {
  return {
    owner: String(owner || 'audit-m34-baseline'),
    task: String(task || 'M34'),
    pid: Number(pid),
    token: String(token || ''),
    startIso: new Date(nowMs).toISOString(),
    createdAtMs: nowMs,
    quiet: 1,
    slotsBeforeLock: Number(slotsBeforeLock),
    chromeBeforeLock: Number(chromeBeforeLock),
  };
}

export function verifyLockOwnership(content, { pid, token } = {}) {
  if (typeof content !== 'string' || !content.trim()) return false;
  if (!Number.isFinite(Number(pid)) || typeof token !== 'string' || token.length < 8) return false;
  try {
    const parsed = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object') return false;
    return Number(parsed.pid) === Number(pid) && String(parsed.token) === token;
  } catch {
    return false;
  }
}

export function parseChromeCountOutput(text) {
  const trimmed = String(text || '').trim();
  if (!/^-?\d+$/.test(trimmed)) return -1;
  const n = Number.parseInt(trimmed, 10);
  return Number.isFinite(n) && n >= 0 ? n : -1;
}

export function parseChromeProcessRows(text) {
  const rows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || !t.includes('|')) continue;
    const [a, b] = t.split('|');
    const pid = Number(String(a).trim());
    const ppid = Number(String(b).trim());
    if (Number.isInteger(pid) && Number.isInteger(ppid) && pid > 0 && ppid >= 0) rows.push({ pid, ppid });
  }
  return rows;
}

export function computeChromeTreeCounts(rows, rootPid, knownOwnPids = []) {
  const list = Array.isArray(rows) ? rows : [];
  const own = new Set();
  for (const p of knownOwnPids || []) {
    if (Number.isInteger(Number(p)) && Number(p) > 0) own.add(Number(p));
  }
  if (Number.isInteger(Number(rootPid)) && Number(rootPid) > 0) own.add(Number(rootPid));
  if (!own.size) {
    return { totalChromeCount: list.length, ownChromeCount: 0, foreignChromeCount: list.length };
  }
  const validOwn = new Set([...own].filter((id) => list.some((r) => r.pid === id)));
  let changed = true;
  while (changed) {
    changed = false;
    for (const r of list) {
      if (!validOwn.has(r.pid) && validOwn.has(r.ppid)) {
        validOwn.add(r.pid);
        changed = true;
      }
    }
  }
  for (const id of own) {
    if (list.some((r) => r.pid === id)) validOwn.add(id);
  }
  const ownCount = list.filter((r) => validOwn.has(r.pid)).length;
  return {
    totalChromeCount: list.length,
    ownChromeCount: ownCount,
    foreignChromeCount: list.length - ownCount,
  };
}

export function ratioWithin(value, min, max) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

function isPositiveFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function resolveWindowPolicy(policy) {
  const src = policy && typeof policy === 'object' ? policy : {};
  const def = DEFAULT_WINDOW_POLICY;
  const upper = (key) => (isPositiveFiniteNumber(src[key]) ? Math.min(def[key], src[key]) : def[key]);
  const lower = (key) => (isPositiveFiniteNumber(src[key]) ? Math.max(def[key], src[key]) : def[key]);
  const srcCounts = src.minSampleCounts && typeof src.minSampleCounts === 'object' ? src.minSampleCounts : {};
  const minSampleCounts = {};
  for (const block of Object.keys(def.minSampleCounts)) {
    const raw = srcCounts[block];
    minSampleCounts[block] = (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0)
      ? Math.max(def.minSampleCounts[block], raw)
      : def.minSampleCounts[block];
  }
  return Object.freeze({
    probeRatioMin: lower('probeRatioMin'),
    probeRatioMax: upper('probeRatioMax'),
    preLockProbeMaxDeviationPct: upper('preLockProbeMaxDeviationPct'),
    driftRatioMin: lower('driftRatioMin'),
    driftRatioMax: upper('driftRatioMax'),
    maxLoadPct: upper('maxLoadPct'),
    minSampleCounts: Object.freeze(minSampleCounts),
  });
}

export function evaluateWindowValid(meta, policy = DEFAULT_WINDOW_POLICY) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const p = resolveWindowPolicy(policy);
  const checks = {};
  checks.drainTimedOutFalse = m.drainTimedOut === false;
  checks.slotsBeforeLockZero = m.slotsBeforeLock === 0;
  checks.preSlotsBeforeLockZero = m.preSlotsBeforeLock === 0;
  checks.preChromeCountZero = m.preChromeCount === 0;
  checks.postChromeCountZero = m.postChromeCount === 0;
  checks.lockCreatedByWrapper = m.lockCreatedByWrapper === true;
  checks.lockHeldThroughout = (m.lockHeldThroughout === true || m.lockHeldThroughoutOuterRun === true)
    && (m.lockMissingDuringRunCount === 0 || m.lockMissingDuringRunCount === undefined)
    && (m.outerLockMissingCount === 0 || m.outerLockMissingCount === undefined);
  checks.lockMissingDuringRunCountZero = (m.lockMissingDuringRunCount ?? 0) === 0 && (m.outerLockMissingCount ?? 0) === 0;
  checks.lockReleased = m.lockReleased === true;
  checks.lockExistsAfterReleaseFalse = m.lockExistsAfterRelease === false;
  checks.postSlotsBeforeReleaseZero = (m.postSlotsBeforeRelease ?? 0) === 0;
  checks.contextsClosedCleanly = (m.contextsOpenAtEnd ?? -1) === 0
    && (m.openContextsAfterClose ?? -1) === 0
    && (m.contextLeakMax ?? -1) === 0
    && m.contextTrackingValid === true;
  checks.foreignChromeMaxZero = m.foreignChromeMax === 0;
  checks.foreignAccountingConsistent = m.foreignAccountingConsistent !== false;
  checks.scriptExitCodeZero = m.scriptExitCode === 0;
  checks.pageErrorsTotalZero = m.pageErrorsTotal === 0;
  checks.functionalPass = m.functionalPass === true;

  const preWindow = m.probes && m.probes.preWindow;
  const postWindow = m.probes && m.probes.postWindow;
  const preLockProbe = m.probes && m.probes.preLock;
  const preWindowRatios = preWindow && Array.isArray(preWindow.ratioValues) ? preWindow.ratioValues : [];
  const postWindowRatios = postWindow && Array.isArray(postWindow.ratioValues) ? postWindow.ratioValues : [];
  const preWindowOk = !!preWindow && preWindow.pass === true && preWindowRatios.length > 0
    && preWindowRatios.every((r) => ratioWithin(r, p.probeRatioMin, p.probeRatioMax));
  const postWindowOk = !!postWindow && postWindow.pass === true && postWindowRatios.length > 0
    && postWindowRatios.every((r) => ratioWithin(r, p.probeRatioMin, p.probeRatioMax));
  const preLockRatios = preLockProbe && Array.isArray(preLockProbe.ratioValues) ? preLockProbe.ratioValues : [];
  const preLockOk = !preLockProbe
    ? m.preLockProbeRequired !== true
    : preLockProbe.pass !== false
      && preLockProbe.maxDeviationPct !== null
      && preLockProbe.maxDeviationPct !== undefined
      && Math.abs(Number(preLockProbe.maxDeviationPct)) < p.preLockProbeMaxDeviationPct
      && preLockRatios.length > 0
      && preLockRatios.every((r) => ratioWithin(r, p.probeRatioMin, p.probeRatioMax));

  const inLockDrift = m.inLockPostDriftRatio ?? m.postDriftRatio;
  const outerDrift = m.outerPostDriftRatio ?? m.postDriftRatio;
  const inLockDriftOk = ratioWithin(inLockDrift, p.driftRatioMin, p.driftRatioMax);
  const outerDriftOk = ratioWithin(outerDrift, p.driftRatioMin, p.driftRatioMax);
  checks.probesPass = m.probesPass !== false && preWindowOk && postWindowOk && preLockOk;
  checks.preWindowProbeWithin25Pct = preWindowOk;
  checks.postWindowProbeWithin25Pct = postWindowOk;
  checks.preLockProbeWithinThreshold = preLockOk;
  checks.postDriftWithinThreshold = inLockDriftOk && outerDriftOk;

  const maxLoad = m.maxLoadPctObserved;
  checks.allLoadsOk = maxLoad === null || maxLoad === undefined
    ? m.allLoadsOk !== false
    : Number.isFinite(Number(maxLoad)) && Number(maxLoad) < p.maxLoadPct && m.allLoadsOk !== false;

  const sampleCounts = m.sampleCounts || {};
  checks.sampleCountsMeetMinimum = Object.entries(p.minSampleCounts).every(
    ([block, minN]) => Number(sampleCounts[block] || 0) >= minN,
  );

  const failedChecks = Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k);
  return {
    windowValid: failedChecks.length === 0,
    failedChecks,
    checks,
  };
}

export function isReleasedLockFileName(fileName, originalBaseName) {
  const name = String(fileName || '');
  if (!name.includes('released')) return false;
  if (originalBaseName === 'chrome.lock') return name.startsWith('chrome.lock.released-');
  const stem = String(originalBaseName || '').replace(/\.lock$/i, '');
  return name.startsWith(`released-${stem}-`);
}
