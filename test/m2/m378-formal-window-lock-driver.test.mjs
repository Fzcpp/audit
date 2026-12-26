// M378 tests: formal clean-window lock protocol driver (pure Node, injected fs/probe/clock/runInWindow).
//
// Every fixture here is a SYNTHETIC test fixture (fake probe/fs/clock/in-window results):
// no Chrome/Playwright process is launched, no reports/ file is written, no real
// `.team/chrome.lock` or `.team/slots/` is touched (all lock/slot files live in a
// fresh os.tmpdir() team directory removed in t.after), and no hard-gate threshold
// is relaxed.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  FORMAL_WINDOW_LOCK_DEFAULTS,
  FORMAL_WINDOW_LOCK_DRIVER,
  FORMAL_WINDOW_LOCK_DRIVER_SCHEMA_VERSION,
  FORMAL_WINDOW_LOCK_DRIVER_TOOL,
  FORMAL_WINDOW_LOCK_EXIT_CODES,
  FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS,
  runFormalWindowLockDriver,
} from '../../tools/harness/formal-window-lock-driver.mjs';
import { CLEAN_WINDOW_DEFAULTS, computeWindowValid } from '../../tools/harness/clean-window.mjs';
import { evaluateCleanWindow } from '../../src/perf-gate/window-validator.mjs';
import { M1_FORMAL_REQUIRED_OUTER_META_FIELDS } from '../../tools/m1/formal-gate-schema.mjs';
import { validateColdDeckOuterMeta } from '../../tools/m2/cold-deck-timing.mjs';
import { verifyWindowOuterMeta } from '../../tools/m2/formal-window-orchestrator.mjs';
import { verifyM1WindowOuterMeta } from '../../tools/m1/formal-window-orchestrator.mjs';
import {
  M2_FORMAL_SCHEMA_VERSION,
  M2_FORMAL_REPORT_KIND,
  M2_FORMAL_MILESTONE,
  M2_FORMAL_GAMES,
  validateM2ReportSchema,
} from '../../tools/m2/formal-gate-schema.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const DRIVER_PATH = path.join(AUDIT_DIR, 'tools', 'harness', 'formal-window-lock-driver.mjs');
const TOKEN = 'm378-test-token-0123456789abcdef';
const SYNTHETIC_SAMPLE_COUNTS = Object.freeze({
  'cold-deck': 16,
  'cold-battle': 16,
  'steady-deck': 32,
  'steady-battle': 32,
});

// ---------------------------------------------------------------------------
// Helpers / synthetic fixtures
// ---------------------------------------------------------------------------

function assertDeepFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, '返回值必须深冻结');
  if (Array.isArray(value)) {
    for (const item of value) assertDeepFrozen(item, seen);
    return;
  }
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], seen);
}

function assertClose(actual, expected, eps = 1e-9) {
  assert.equal(typeof actual, 'number', `expected number, got ${typeof actual}`);
  assert.ok(Number.isFinite(actual), `expected finite number, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= eps, `${actual} !~ ${expected}`);
}

function makeTempTeam(t, prefix = 'm378-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const teamDir = path.join(root, 'team');
  const slotsDir = path.join(teamDir, 'slots');
  fs.mkdirSync(slotsDir, { recursive: true });
  const lockPath = path.join(teamDir, 'chrome.lock');
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return { root, teamDir, slotsDir, lockPath };
}

function makeVirtualClock(start = 1_700_000_000_000) {
  let current = start;
  const sleeps = [];
  return {
    now: () => current,
    sleep: async (ms) => {
      sleeps.push(ms);
      current += ms;
    },
    advance: (ms) => { current += ms; },
    sleeps,
  };
}

function makeSpyFs(overrides = {}) {
  const calls = { unlinkSync: 0, rmSync: 0, renameSync: [], openSync: [], writeFileSync: 0 };
  const spy = {
    existsSync: (...args) => fs.existsSync(...args),
    readFileSync: (...args) => fs.readFileSync(...args),
    openSync: (target, flags, ...rest) => {
      calls.openSync.push({ path: target, flags });
      return fs.openSync(target, flags, ...rest);
    },
    writeFileSync: (...args) => {
      calls.writeFileSync += 1;
      return fs.writeFileSync(...args);
    },
    writeSync: (...args) => fs.writeSync(...args),
    closeSync: (...args) => fs.closeSync(...args),
    renameSync: (from, to) => {
      calls.renameSync.push([from, to]);
      return fs.renameSync(from, to);
    },
    readdirSync: (...args) => fs.readdirSync(...args),
    unlinkSync: () => {
      calls.unlinkSync += 1;
      throw new Error('M378 driver must never call unlinkSync');
    },
    rmSync: () => {
      calls.rmSync += 1;
      throw new Error('M378 driver must never call rmSync');
    },
    ...overrides,
  };
  return { fs: spy, calls };
}

function successResult(overrides = {}) {
  return {
    exitCode: 0,
    pageErrorsTotal: 0,
    contextsOpenAtEnd: 0,
    openContextsAfterClose: 0,
    contextLeakMax: 0,
    contextTrackingValid: true,
    functionalPass: true,
    sampleCounts: { ...SYNTHETIC_SAMPLE_COUNTS },
    loadSamples: [12.5, 14],
    lockMissingDuringRunCount: 0,
    ...overrides,
  };
}

function makeOptions(t, overrides = {}) {
  const dirs = makeTempTeam(t);
  const clock = makeVirtualClock();
  const { fs: spyFs, calls } = makeSpyFs();
  const probeCalls = [];
  const probePhases = [];
  const options = {
    teamDir: dirs.teamDir,
    slotsDir: dirs.slotsDir,
    lockPath: dirs.lockPath,
    fs: spyFs,
    now: clock.now,
    sleep: clock.sleep,
    token: TOKEN,
    owner: 'm378-test',
    task: 'M378',
    pid: 4321,
    probeBaseline: 100,
    probeChrome: async (ctx) => {
      probeCalls.push(ctx);
      return 0;
    },
    runProbes: async (phase) => {
      probePhases.push(phase);
      return 100;
    },
    runInWindow: async () => successResult(),
    healthPollMs: 0,
    ...overrides,
  };
  return { options, dirs, clock, calls, probeCalls, probePhases, spyFs };
}

function releasedFiles(dir) {
  return fs.readdirSync(dir).filter((name) => name.startsWith('chrome.lock.released-'));
}

function makeM2Report(outerMeta) {
  const pageErrors = {
    perGame: M2_FORMAL_GAMES.map((gameId) => ({
      gameId,
      measured: true,
      pageErrors: 0,
      nonFavicon404: 0,
      unhandledRejections: 0,
      whiteScreens: 0,
      crashes: 0,
    })),
    pageErrorsTotal: 0,
    nonFavicon404Total: 0,
    unhandledRejectionsTotal: 0,
    whiteScreenCount: 0,
    crashCount: 0,
    missingGames: [],
  };
  return {
    schemaVersion: M2_FORMAL_SCHEMA_VERSION,
    kind: M2_FORMAL_REPORT_KIND,
    milestone: M2_FORMAL_MILESTONE,
    generatedAt: '2026-12-26T00:00:00.000Z',
    windowValid: true,
    exclusiveWindow: true,
    outerMeta,
    coldDeck: {
      frameMs: { median: 15.2, p95: 18.4, samples: [12.1, 14.0, 15.2, 16.8, 18.4] },
      wallToSettled: { median: 30.5, p95: 38.2, samples: [25.0, 28.1, 30.5, 33.7, 38.2] },
      syncMs: 5.1,
      rowT: 23.4,
      nativeDist: {
        frameMs: { median: 18.1, p95: 21.7 },
        wallToSettled: { median: 24.0, p95: 29.3 },
        syncMs: 4.2,
        rowT: 19.8,
      },
    },
    p0: {
      games: ['clash-royale', 'boxhead'],
      snapshot: {
        ignoreRects: false,
        compared: 34,
        passed: 34,
        onlyReference: 0,
        onlyAdapted: 0,
        truncated: 0,
      },
      events: { compared: 28, passed: 28, truncated: 0 },
    },
    pageErrors,
    circuitDrill: {
      windowMs: 1000,
      pinThreshold: 5,
      l3FallbackCount: 8,
      pinnedToL3: true,
      pinnedAtFallback: 6,
      irAttemptsWhilePinned: 0,
      offscreenUnpinVerified: true,
      pinnedAfterOffscreen: false,
      probeComplexity: {
        complexity: 'O(changed-slots)',
        wholeTreeSignaturePerFrame: false,
        changedSlotsCounts: [0, 100, 200, 400],
        probeIterations: [0, 100, 200, 400],
      },
    },
    env: {
      os: { platform: 'win32', arch: 'x64' },
      chrome: { version: '159.0.8154.113' },
      gpu: {
        vendor: 'Google Inc. (AMD)',
        renderer: 'WebKit WebGL',
        unmaskedRenderer: 'ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)',
      },
      git: { sha: '0123456789abcdef0123456789abcdef01234567' },
      bundles: { runtimeSha256: 'a'.repeat(64), compatSha256: 'b'.repeat(64) },
      wasm: { layoutKernelSha256: 'c'.repeat(64), fontSha256: 'd'.repeat(64) },
    },
    evidenceLayers: {
      measured: ['synthetic m378 test fixture only (not real evidence)'],
      estimatedOrInference: [],
      unverified: ['synthetic fixture only; no real browser window claims'],
    },
    intervalRuling: {
      frameMs: { zone: 'target-pass', upperEdgePass: false },
      wallToSettled: { zone: 'target-pass', upperEdgePass: false },
    },
    disclosure: {
      ignoreRects: false,
      regions: [{ gameId: 'random-dice', selector: '#floaters', scope: 'child-subtree' }],
      liveFields: [
        { probe: 'battleState', field: 'timerText' },
        { probe: 'hudState', field: 'timeText' },
      ],
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Purity / locked constants / explicit-path guard
// ---------------------------------------------------------------------------

test('m378: module is pure Node/LF, exports 27-field single-source and locked clean-window defaults', () => {
  const source = fs.readFileSync(DRIVER_PATH, 'utf8');
  assert.ok(!source.includes('\r'), 'formal-window-lock-driver.mjs 必须为纯 LF');
  assert.ok(!/\bfrom\s+['"]node:child_process['"]/.test(source), '不得导入 child_process');
  assert.ok(!/\bplaywright\b|\blaunchBrowser\b/.test(source), '不得启动浏览器');
  assert.ok(!/\bunlinkSync\b|\brmSync\b|\brmdirSync\b/.test(source), 'driver 源码绝不调用删除 API（只 rename 释放）');

  assert.equal(FORMAL_WINDOW_LOCK_DRIVER_SCHEMA_VERSION, 1);
  assert.equal(FORMAL_WINDOW_LOCK_DRIVER_TOOL, 'audit-formal-window-lock-driver');
  assert.equal(Object.isFrozen(FORMAL_WINDOW_LOCK_DRIVER), true);
  assert.equal(FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS.length, 27);
  assert.deepEqual(FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS, M1_FORMAL_REQUIRED_OUTER_META_FIELDS);

  // Hard gates are inherited from clean-window / docs/06 §4 unchanged (never relaxed).
  assert.equal(FORMAL_WINDOW_LOCK_DEFAULTS.drainPollMs, CLEAN_WINDOW_DEFAULTS.drainPollMs);
  assert.equal(FORMAL_WINDOW_LOCK_DEFAULTS.drainPollMs, 15000);
  assert.equal(FORMAL_WINDOW_LOCK_DEFAULTS.drainMaxMs, 1500000);
  assert.equal(FORMAL_WINDOW_LOCK_DEFAULTS.drainConsecutiveClean, 2);
  assert.equal(FORMAL_WINDOW_LOCK_DEFAULTS.drainMinCleanIntervalMs, 5000);
  assert.equal(FORMAL_WINDOW_LOCK_DEFAULTS.windowProbeMaxDeviation, 0.25);
  assert.equal(FORMAL_WINDOW_LOCK_DEFAULTS.prePostDriftThreshold, 0.25);
  assert.equal(FORMAL_WINDOW_LOCK_DEFAULTS.loadMaxPct, 60);
  assert.equal(FORMAL_WINDOW_LOCK_DEFAULTS.postChromeWaitMs, 15000);
  assert.equal(FORMAL_WINDOW_LOCK_EXIT_CODES.DRAIN_TIMEOUT, 99);
  assert.equal(FORMAL_WINDOW_LOCK_EXIT_CODES.POST_LOCK_NOT_CLEAN, 97);
  assert.equal(FORMAL_WINDOW_LOCK_EXIT_CODES.LOCK_CREATE_FAILED, 98);
  assert.equal(FORMAL_WINDOW_LOCK_EXIT_CODES.PRE_LOCK_PROBE_FAILED, 95);
});

test('m378: refuses implicit real .team paths and missing required injectables', async (t) => {
  await assert.rejects(
    () => runFormalWindowLockDriver({ probeChrome: async () => 0, runInWindow: async () => ({}) }),
    /requires explicit teamDir/,
  );
  const dirs = makeTempTeam(t);
  await assert.rejects(
    () => runFormalWindowLockDriver({ ...dirs, runInWindow: async () => ({}) }),
    /requires options\.probeChrome/,
  );
  await assert.rejects(
    () => runFormalWindowLockDriver({ ...dirs, probeChrome: async () => 0 }),
    /requires options\.runInWindow/,
  );
  // No lock file was created by any rejected call.
  assert.equal(fs.existsSync(dirs.lockPath), false);
});

// ---------------------------------------------------------------------------
// 2. Full success path: 27-field outerMeta passes M344 / M339 / M360 / M369
// ---------------------------------------------------------------------------

test('m378: full clean-window success path produces 27-field outerMeta passing computeWindowValid/M344/M339/M360/M369', async (t) => {
  const { options, dirs, calls, clock, probePhases } = makeOptions(t);
  let sawLockDuringRun = false;
  let seenCtx = null;
  const observedLoad = [];
  options.runInWindow = async (ctx) => {
    seenCtx = ctx;
    sawLockDuringRun = fs.existsSync(dirs.lockPath);
    observedLoad.push(fs.readFileSync(dirs.lockPath, 'utf8'));
    ctx.addLoadSample(13);
    return successResult({ loadSamples: [12.5] });
  };
  const result = await runFormalWindowLockDriver(options);

  assert.equal(result.ok, true, JSON.stringify(result.outerMeta.windowValidFailedChecks));
  assert.equal(result.windowValid, true);
  assert.equal(result.aborted, null);
  assert.equal(result.abortedMessage, null);
  assertDeepFrozen(result);

  const meta = result.outerMeta;
  for (const field of M1_FORMAL_REQUIRED_OUTER_META_FIELDS) {
    assert.equal(Object.prototype.hasOwnProperty.call(meta, field), true, `outerMeta 缺少 27 字段之一：${field}`);
  }
  assert.equal(meta.windowValid, true);
  assert.equal(meta.exclusiveWindow, true);
  assert.deepEqual(meta.windowValidFailedChecks, []);
  assert.equal(meta.perfGateRecheckDivergence, false);
  assert.equal(meta.perfGateRecheck.windowValid, true);

  // lock protocol evidence (all synthetic but honestly reflected)
  assert.equal(meta.drainTimedOut, false);
  assert.equal(meta.drainRounds, 2);
  assert.equal(meta.slotsBeforeLock, 0);
  assert.equal(meta.preSlotsBeforeLock, 0);
  assert.equal(meta.postSlotsBeforeRelease, 0);
  assert.equal(meta.preChromeCount, 0);
  assert.equal(meta.postChromeCount, 0);
  assert.equal(meta.foreignChromeMax, 0);
  assert.equal(meta.foreignAccountingConsistent, true);
  assert.equal(meta.lockCreatedByWrapper, true);
  assert.equal(meta.lockHeldThroughout, true);
  assert.equal(meta.lockHeldThroughoutOuterRun, true);
  assert.equal(meta.lockMissingDuringRunCount, 0);
  assert.equal(meta.outerLockMissingCount, 0);
  assert.equal(meta.lockReleased, true);
  assert.equal(meta.lockExistsAfterRelease, false);
  assert.equal(meta.releaseMode, 'rename');
  assert.equal(meta.releaseCode, 'RELEASED');
  assert.equal(meta.lockCreateCode, 'LOCK_CREATED');
  assert.equal(meta.scriptExitCode, 0);
  assert.equal(meta.pageErrorsTotal, 0);
  assert.equal(meta.contextsOpenAtEnd, 0);
  assert.equal(meta.openContextsAfterClose, 0);
  assert.equal(meta.contextLeakMax, 0);
  assert.equal(meta.contextTrackingValid, true);
  assert.equal(meta.functionalPass, true);
  assert.equal(meta.fatalError, false);
  assert.deepEqual(meta.sampleCounts, SYNTHETIC_SAMPLE_COUNTS);
  assert.equal(meta.allLoadsOk, true);
  assert.equal(meta.maxLoadPctObserved, 13);
  assert.equal(meta.loadAvgMaxPct, 13);
  assert.deepEqual(meta.loadSamples, [13, 12.5]);
  assert.equal(meta.preLockProbeRequired, true);
  assert.equal(meta.preLockProbePass, true);
  assert.equal(meta.preLockProbeProvided, true);
  assert.equal(meta.preLockProbeMaxDeviationPct, 0);
  assert.equal(meta.probesPass, true);
  assert.equal(meta.probes.preLock.pass, true);
  assert.deepEqual(meta.probes.preLock.ratioValues, [1]);
  assert.equal(meta.probes.preWindow.pass, true);
  assert.equal(meta.probes.postWindow.pass, true);
  assert.equal(meta.inLockPostDriftRatio, 1);
  assert.equal(meta.postDriftRatio, 1);
  assert.equal('outerPostDriftRatio' in meta, false, '未测 outer 探针时不得伪造 outerPostDriftRatio');
  assert.equal(meta.preWindowDrift, 0);
  assert.equal(meta.postWindowDrift, 0);
  assert.equal(meta.prePostDriftMax, 0);

  // ctx / lock contents during the window
  assert.equal(sawLockDuringRun, true);
  assert.match(observedLoad[0], /owner=m378-test/);
  assert.match(observedLoad[0], /task=M378/);
  assert.match(observedLoad[0], /pid=4321/);
  assert.match(observedLoad[0], /token=m378-test-token-0123456789abcdef/);
  assert.match(observedLoad[0], /quiet=1/);
  assert.equal(Object.isFrozen(seenCtx), true);
  assert.equal(seenCtx.lockPath, dirs.lockPath);
  assert.equal(seenCtx.lockInfo.token, TOKEN);
  assert.equal(seenCtx.signal.aborted, false);
  assert.deepEqual(probePhases, ['preLock', 'preWindow', 'postWindow']);
  assert.ok(clock.sleeps.length >= 1, 'drain 两轮之间必须等待');

  // rename release, never delete: original lock gone, released file carries the lock content
  assert.equal(fs.existsSync(dirs.lockPath), false);
  const released = releasedFiles(dirs.teamDir);
  assert.equal(released.length, 1);
  assert.equal(meta.releasedPath, path.join(dirs.teamDir, released[0]));
  const releasedContent = fs.readFileSync(meta.releasedPath, 'utf8');
  assert.match(releasedContent, /token=m378-test-token-0123456789abcdef/);
  assert.equal(calls.unlinkSync, 0);
  assert.equal(calls.rmSync, 0);
  assert.equal(calls.renameSync.length, 1);
  assert.deepEqual(calls.renameSync[0], [dirs.lockPath, meta.releasedPath]);
  assert.equal(result.release.released, true);
  assert.equal(result.release.mode, 'rename');
  assert.equal(result.release.lockExistsAfterRelease, false);

  // Reuse computeWindowValid + evaluateCleanWindow + M344/M339/M360/M369 validators
  const validation = computeWindowValid(meta);
  assert.equal(validation.windowValid, true, JSON.stringify(validation.failed));
  assert.equal(validation.exclusiveWindow, true);
  const perfGate = evaluateCleanWindow({ outerMeta: meta });
  assert.equal(perfGate.windowValid, true, JSON.stringify(perfGate.failedChecks));
  assert.equal(perfGate.exclusiveWindow, true);

  const m344 = validateColdDeckOuterMeta(meta);
  assert.equal(m344.structOk, true, JSON.stringify(m344.problems));
  assert.equal(m344.windowValid, true, JSON.stringify(m344.problems));
  assert.equal(m344.exclusiveWindow, true);
  assert.deepEqual(m344.problems, []);
  assert.deepEqual(m344.missingFields, []);
  const m344Bound = validateColdDeckOuterMeta(meta, { expectedColdSamples: 16 });
  assert.equal(m344Bound.windowValid, true, JSON.stringify(m344Bound.problems));
  assert.deepEqual(m344Bound.problems, []);

  const m360 = verifyWindowOuterMeta(meta, { expectedColdSamples: 16 });
  assert.equal(m360.ok, true, JSON.stringify(m360.errors));
  assert.equal(m360.windowValid, true);
  assert.equal(m360.exclusiveWindow, true);
  assert.equal(m360.structureOk, true);

  const m369 = verifyM1WindowOuterMeta(meta);
  assert.equal(m369.ok, true, JSON.stringify(m369.errors));
  assert.equal(m369.windowValid, true);
  assert.equal(m369.exclusiveWindow, true);

  const m339 = validateM2ReportSchema(makeM2Report(meta));
  assert.equal(m339.ok, true, JSON.stringify(m339.errors));
  assert.equal(m339.errorCount, 0);
});

// ---------------------------------------------------------------------------
// 3. Drain gate
// ---------------------------------------------------------------------------

test('m378: dirty drain (foreign chrome or active slot) times out and refuses to create a lock', async (t) => {
  // chrome procs never zero
  {
    const { options, dirs, calls } = makeOptions(t, {
      probeChrome: async () => 1,
      drainMaxMs: 20000,
      drainPollMs: 10000,
      drainMinCleanIntervalMs: 5000,
      drainMaxRounds: 10,
    });
    let runCalls = 0;
    options.runInWindow = async () => { runCalls += 1; return successResult(); };
    const result = await runFormalWindowLockDriver(options);
    assert.equal(result.ok, false);
    assert.equal(result.windowValid, false);
    assert.equal(result.aborted, 'drain-timeout');
    assert.equal(result.outerMeta.drainTimedOut, true);
    assert.equal(result.outerMeta.lockCreatedByWrapper, false);
    assert.equal(result.outerMeta.lockReleased, false);
    assert.equal(result.outerMeta.lockExistsAfterRelease, false);
    assert.equal(result.outerMeta.scriptExitCode, FORMAL_WINDOW_LOCK_EXIT_CODES.DRAIN_TIMEOUT);
    assert.equal(result.outerMeta.lockCreateCode, null);
    assert.equal(result.outerMeta.drainSamples.length >= 2, true);
    assert.equal(result.outerMeta.drainSamples.every((s) => s.chromeProcs === 1 && s.activeSlots === 0 && s.lockExists === false), true);
    assert.equal(result.release.code, 'NOT_ATTEMPTED');
    assert.equal(calls.openSync.length, 0, 'drain 不干净时绝不尝试建锁');
    assert.equal(fs.existsSync(dirs.lockPath), false);
    assert.equal(runCalls, 0);
    assert.match(String(result.outerMeta.fatalError), /drain/);
  }
  // active slot file present
  {
    const { options, dirs, calls } = makeOptions(t, {
      drainMaxMs: 20000,
      drainPollMs: 10000,
      drainMaxRounds: 10,
    });
    fs.writeFileSync(path.join(dirs.slotsDir, 'slot-other.lock'), 'owner=other\n', 'utf8');
    let runCalls = 0;
    options.runInWindow = async () => { runCalls += 1; return successResult(); };
    const result = await runFormalWindowLockDriver(options);
    assert.equal(result.ok, false);
    assert.equal(result.aborted, 'drain-timeout');
    assert.equal(result.outerMeta.drainTimedOut, true);
    assert.equal(result.outerMeta.lockCreatedByWrapper, false);
    assert.equal(result.outerMeta.drainSamples.every((s) => s.activeSlots === 1), true);
    assert.equal(calls.openSync.length, 0);
    assert.equal(runCalls, 0);
    assert.equal(fs.existsSync(dirs.lockPath), false);
    assert.equal(fs.existsSync(path.join(dirs.slotsDir, 'slot-other.lock')), true, 'driver 不得删除任何 slot');
    assert.equal(calls.unlinkSync, 0);
  }
});

test('m378: looser-than-default drain/postChrome time options are clamped back to the clean-window hard gates', async (t) => {
  // Review r1 P2-1 reproduction, part 1: drain knobs that would otherwise
  // accept a single clean sample (requiredClean=1 / min interval 0) must be
  // clamped back to 2 consecutive clean rounds at least 5000ms apart. With a
  // 1000ms poll (a legal tightening, kept as-is) the clamped drain needs
  // samples at 0/1000/.../5000ms (6 rounds, elapsed 5000ms); without the
  // clamp this same fixture drained in 1 round with zero sleeps, and with
  // only the interval clamp missing it would drain at 1000ms (2 rounds).
  {
    const { options, dirs, clock } = makeOptions(t, {
      drainConsecutiveClean: 1,
      drainMinCleanIntervalMs: 0,
      drainPollMs: 1000,
      drainMaxMs: 999999999,
    });
    const result = await runFormalWindowLockDriver(options);
    assert.equal(result.ok, true, JSON.stringify(result.outerMeta.windowValidFailedChecks));
    assert.equal(result.outerMeta.drainRounds, 6);
    assert.equal(result.outerMeta.drainElapsedMs, CLEAN_WINDOW_DEFAULTS.drainMinCleanIntervalMs);
    assert.deepEqual(clock.sleeps, [1000, 1000, 1000, 1000, 1000]);
    assert.equal(fs.existsSync(dirs.lockPath), false);
  }
  // Part 1b: a drain poll larger than the 15000ms default cap is clamped
  // back down (unclamped it would sleep 20000ms between samples).
  {
    const { options, clock } = makeOptions(t, {
      drainPollMs: 20000,
      drainMaxMs: 999999999,
    });
    const result = await runFormalWindowLockDriver(options);
    assert.equal(result.ok, true, JSON.stringify(result.outerMeta.windowValidFailedChecks));
    assert.equal(result.outerMeta.drainRounds, 2);
    assert.equal(result.outerMeta.drainElapsedMs, CLEAN_WINDOW_DEFAULTS.drainPollMs);
    assert.deepEqual(clock.sleeps, [CLEAN_WINDOW_DEFAULTS.drainPollMs]);
  }
  // Part 2: a postChromeWaitMs larger than the 15000ms docs/06 §4.3 tail-wait
  // cap must not flip a window whose chrome only reaches zero at 20000ms to
  // windowValid=true. Clamped to 15000ms, the wait times out and the window
  // fails closed (without the clamp it waited ~20000ms and passed).
  {
    const clock = makeVirtualClock();
    const { options, dirs, calls } = makeOptions(t, {
      now: clock.now,
      sleep: clock.sleep,
      postChromeWaitMs: 60000,
      postChromePollMs: 20000,
    });
    const tailStartAt = { value: null };
    options.probeChrome = async (ctx) => {
      const label = ctx && (ctx.healthLabel || ctx.phase);
      if (label === 'post-child' || label === 'post-window') {
        tailStartAt.value = clock.now();
        return 1;
      }
      if (label === 'post-chrome-wait') {
        return tailStartAt.value !== null && clock.now() - tailStartAt.value >= 20000 ? 0 : 1;
      }
      return 0;
    };
    const result = await runFormalWindowLockDriver(options);
    assert.equal(result.ok, false);
    assert.equal(result.windowValid, false);
    assert.equal(result.outerMeta.postChromeCount, 1);
    assert.equal(result.outerMeta.postChromeWaitTimedOut, true);
    assert.equal(result.outerMeta.postChromeWaitMs, CLEAN_WINDOW_DEFAULTS.postChromeWaitMs);
    // 15000ms cap at the clamped 250ms poll = 61 attempts; the unclamped
    // 60000/20000ms knobs would have waited ~20000ms and reported success.
    assert.equal(result.outerMeta.postChromeWaitAttempts, 61);
    assert.ok(result.outerMeta.windowValidFailedChecks.includes('postChromeCount'));
    assert.equal(result.outerMeta.lockReleased, true);
    assert.equal(calls.unlinkSync, 0);
    assert.equal(fs.existsSync(dirs.lockPath), false);
  }
});

// ---------------------------------------------------------------------------
// 4. Lock already exists (atomic wx race) + post-lock recheck aborts
// ---------------------------------------------------------------------------

test('m378: concurrent lock (wx EEXIST) refuses to touch the foreign lock and reports lock-exists', async (t) => {
  const dirs = makeTempTeam(t);
  const clock = makeVirtualClock();
  const foreignContent = 'owner=intruder; task=other; pid=999; token=foreign-token; start=1; startIso=1970-01-01T00:00:00.000Z; quiet=1; slotsBeforeLock=0; chromeBeforeLock=0\n';
  fs.writeFileSync(dirs.lockPath, foreignContent, 'utf8');
  let hideLock = true;
  const { fs: spyFs, calls } = makeSpyFs({
    existsSync: (target) => {
      if (target === dirs.lockPath && hideLock) return false;
      return fs.existsSync(target);
    },
    openSync: (target, flags, ...rest) => {
      calls.openSync.push({ path: target, flags });
      if (target === dirs.lockPath && flags === 'wx') hideLock = false;
      return fs.openSync(target, flags, ...rest);
    },
  });
  let runCalls = 0;
  const result = await runFormalWindowLockDriver({
    teamDir: dirs.teamDir,
    slotsDir: dirs.slotsDir,
    lockPath: dirs.lockPath,
    fs: spyFs,
    now: clock.now,
    sleep: clock.sleep,
    token: TOKEN,
    pid: 4321,
    probeBaseline: 100,
    probeChrome: async () => 0,
    runProbes: async () => 100,
    runInWindow: async () => { runCalls += 1; return successResult(); },
    healthPollMs: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.windowValid, false);
  assert.equal(result.aborted, 'lock-exists');
  assert.equal(result.outerMeta.lockCreateCode, 'LOCK_EXISTS');
  assert.equal(result.outerMeta.lockCreatedByWrapper, false);
  assert.equal(result.outerMeta.lockHeldThroughout, false);
  assert.equal(result.outerMeta.lockReleased, false);
  assert.equal(result.outerMeta.lockExistsAfterRelease, true);
  assert.equal(result.outerMeta.foreignLockDetected, true);
  assert.equal(result.outerMeta.scriptExitCode, FORMAL_WINDOW_LOCK_EXIT_CODES.LOCK_CREATE_FAILED);
  assert.equal(result.release.code, 'NOT_ATTEMPTED');
  assert.equal(runCalls, 0);
  assert.equal(calls.renameSync.length, 0, '不得改名/释放外来锁');
  assert.equal(calls.unlinkSync, 0);
  assert.equal(fs.readFileSync(dirs.lockPath, 'utf8'), foreignContent, '外来 chrome.lock 内容必须原样保留');
  assert.deepEqual(releasedFiles(dirs.teamDir), []);
});

test('m378: post-lock recheck chrome non-zero aborts, releases by ownership rename, skips in-window task', async (t) => {
  const { options, dirs, calls, probePhases } = makeOptions(t);
  options.probeChrome = async () => (fs.existsSync(dirs.lockPath) ? 1 : 0);
  let runCalls = 0;
  options.runInWindow = async () => { runCalls += 1; return successResult(); };
  const result = await runFormalWindowLockDriver(options);

  assert.equal(result.ok, false);
  assert.equal(result.windowValid, false);
  assert.equal(result.aborted, 'post-lock-not-clean');
  assert.equal(result.outerMeta.lockCreatedByWrapper, true);
  assert.equal(result.outerMeta.preChromeCount, 1);
  assert.equal(result.outerMeta.preSlotsBeforeLock, 0);
  assert.equal(result.outerMeta.lockReleased, true);
  assert.equal(result.outerMeta.lockExistsAfterRelease, false);
  assert.equal(result.outerMeta.releaseCode, 'RELEASED');
  assert.equal(result.outerMeta.scriptExitCode, FORMAL_WINDOW_LOCK_EXIT_CODES.POST_LOCK_NOT_CLEAN);
  assert.equal(runCalls, 0);
  assert.deepEqual(probePhases, ['preLock']);
  assert.equal(fs.existsSync(dirs.lockPath), false);
  assert.equal(releasedFiles(dirs.teamDir).length, 1);
  assert.equal(calls.unlinkSync, 0);
  assert.equal(calls.renameSync.length, 1);
  const validation = computeWindowValid(result.outerMeta);
  assert.equal(validation.windowValid, false);
  assert.ok(validation.failed.includes('preChromeCount'));
  assert.equal(result.outerMeta.lockHeldThroughout, true, '锁全程由本 wrapper 持有（归属一致），作废原因是 preChromeCount=1');
});

test('m378: post-lock recheck slot appears aborts and releases lock (slot file untouched)', async (t) => {
  const dirs = makeTempTeam(t);
  const clock = makeVirtualClock();
  const { fs: spyFs, calls } = makeSpyFs({
    openSync: (target, flags, ...rest) => {
      calls.openSync.push({ path: target, flags });
      const fd = fs.openSync(target, flags, ...rest);
      if (target === dirs.lockPath && flags === 'wx') {
        fs.writeFileSync(path.join(dirs.slotsDir, 'slot-racer.lock'), 'owner=racer\n', 'utf8');
      }
      return fd;
    },
  });
  let runCalls = 0;
  const result = await runFormalWindowLockDriver({
    teamDir: dirs.teamDir,
    slotsDir: dirs.slotsDir,
    lockPath: dirs.lockPath,
    fs: spyFs,
    now: clock.now,
    sleep: clock.sleep,
    token: TOKEN,
    pid: 4321,
    probeBaseline: 100,
    probeChrome: async () => 0,
    runProbes: async () => 100,
    runInWindow: async () => { runCalls += 1; return successResult(); },
    healthPollMs: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.aborted, 'post-lock-not-clean');
  assert.equal(result.outerMeta.preSlotsBeforeLock, 1);
  assert.equal(result.outerMeta.preChromeCount, 0);
  assert.equal(result.outerMeta.lockReleased, true);
  assert.equal(result.outerMeta.lockExistsAfterRelease, false);
  assert.equal(result.outerMeta.postSlotsBeforeRelease, 1);
  assert.equal(runCalls, 0);
  assert.equal(fs.existsSync(path.join(dirs.slotsDir, 'slot-racer.lock')), true);
  assert.equal(calls.unlinkSync, 0);
  assert.equal(releasedFiles(dirs.teamDir).length, 1);
});

// ---------------------------------------------------------------------------
// 5. Probe gates
// ---------------------------------------------------------------------------

test('m378: preLock probe over threshold refuses to create any lock (fail-closed before drain)', async (t) => {
  const { options, dirs, calls } = makeOptions(t, {
    runProbes: async (phase) => (phase === 'preLock' ? 130 : 100),
  });
  let runCalls = 0;
  options.runInWindow = async () => { runCalls += 1; return successResult(); };
  const result = await runFormalWindowLockDriver(options);

  assert.equal(result.ok, false);
  assert.equal(result.windowValid, false);
  assert.equal(result.aborted, 'pre-lock-probe-failed');
  assert.equal(result.outerMeta.lockCreatedByWrapper, false);
  assert.equal(result.outerMeta.preLockProbePass, false);
  assert.equal(result.outerMeta.preLockProbeProvided, true);
  assertClose(result.outerMeta.preLockProbeMaxDeviationPct, 30);
  assert.equal(result.outerMeta.probes.preLock.pass, false);
  assertClose(result.outerMeta.probes.preLock.maxDeviationPct, 30);
  assert.equal(result.outerMeta.probesPass, false);
  assert.equal(result.outerMeta.scriptExitCode, FORMAL_WINDOW_LOCK_EXIT_CODES.PRE_LOCK_PROBE_FAILED);
  assert.equal(result.outerMeta.lockReleased, false);
  assert.equal(result.outerMeta.lockExistsAfterRelease, false);
  assert.equal(calls.openSync.length, 0);
  assert.equal(calls.renameSync.length, 0);
  assert.equal(fs.existsSync(dirs.lockPath), false);
  assert.equal(runCalls, 0);
});

test('m378: missing probe baseline fails closed without creating any lock', async (t) => {
  const { options, dirs, calls } = makeOptions(t);
  delete options.probeBaseline;
  const result = await runFormalWindowLockDriver(options);
  assert.equal(result.ok, false);
  assert.equal(result.aborted, 'probe-baseline-invalid');
  assert.equal(result.outerMeta.lockCreatedByWrapper, false);
  assert.equal(result.outerMeta.preLockProbeRequired, true);
  assert.equal(result.outerMeta.preLockProbePass, false);
  assert.equal(result.outerMeta.probesPass, false);
  assert.equal(result.outerMeta.scriptExitCode, FORMAL_WINDOW_LOCK_EXIT_CODES.PRE_LOCK_PROBE_FAILED);
  assert.equal(calls.openSync.length, 0);
  assert.equal(fs.existsSync(dirs.lockPath), false);
});

test('m378: preWindow probe over 25% aborts, releases lock, and skips in-window task', async (t) => {
  const { options, dirs, calls } = makeOptions(t, {
    runProbes: async (phase) => {
      if (phase === 'preLock') return 100;
      if (phase === 'preWindow') return 140;
      return 100;
    },
  });
  let runCalls = 0;
  options.runInWindow = async () => { runCalls += 1; return successResult(); };
  const result = await runFormalWindowLockDriver(options);

  assert.equal(result.ok, false);
  assert.equal(result.windowValid, false);
  assert.equal(result.aborted, 'pre-window-probe-failed');
  assert.equal(result.outerMeta.lockCreatedByWrapper, true);
  assert.equal(result.outerMeta.lockReleased, true);
  assert.equal(result.outerMeta.lockExistsAfterRelease, false);
  assert.equal(result.outerMeta.probes.preWindow.pass, false);
  assertClose(result.outerMeta.probes.preWindow.maxDeviationPct, 40);
  assert.equal(result.outerMeta.probesPass, false);
  assert.equal(result.outerMeta.postWindowProbeValue, null);
  assert.equal(result.outerMeta.scriptExitCode, FORMAL_WINDOW_LOCK_EXIT_CODES.WINDOW_PROBE_FAILED);
  assert.equal(runCalls, 0);
  assert.equal(calls.unlinkSync, 0);
  assert.equal(fs.existsSync(dirs.lockPath), false);
  assert.equal(releasedFiles(dirs.teamDir).length, 1);
});

test('m378: postWindow probe over 25% makes windowValid=false after task ran (lock released)', async (t) => {
  const { options, dirs, calls } = makeOptions(t, {
    runProbes: async (phase) => (phase === 'postWindow' ? 130 : 100),
  });
  let runCalls = 0;
  options.runInWindow = async () => { runCalls += 1; return successResult(); };
  const result = await runFormalWindowLockDriver(options);

  assert.equal(result.aborted, null);
  assert.equal(result.ok, false);
  assert.equal(result.windowValid, false);
  assert.equal(runCalls, 1);
  const meta = result.outerMeta;
  assert.equal(meta.scriptExitCode, 0);
  assert.equal(meta.probes.preWindow.pass, true);
  assert.equal(meta.probes.postWindow.pass, false);
  assertClose(meta.probes.postWindow.maxDeviationPct, 30);
  assert.equal(meta.probesPass, false);
  assertClose(meta.postWindowDriftPct, 30);
  assertClose(meta.prePostDriftMaxPct, 30);
  assert.equal(meta.lockReleased, true);
  assert.equal(meta.lockExistsAfterRelease, false);
  assert.ok(meta.windowValidFailedChecks.includes('probesPass'));
  assert.ok(meta.windowValidFailedChecks.includes('postDriftWithinThreshold'));
  assert.equal(fs.existsSync(dirs.lockPath), false);
  assert.equal(releasedFiles(dirs.teamDir).length, 1);
  assert.equal(calls.unlinkSync, 0);
  // validators must agree the window is rejected (no self-report green-wash)
  const m344 = validateColdDeckOuterMeta(meta);
  assert.equal(m344.windowValid, false);
  assert.ok(m344.problems.some((p) => p.includes('recomputation-window-invalid')));
});

test('m378: post/pre drift ratio outside [0.75,1.25] fails even when both probes pass ±25%', async (t) => {
  const { options, dirs } = makeOptions(t, {
    runProbes: async (phase) => {
      if (phase === 'preLock') return 100;
      if (phase === 'preWindow') return 124; // +24% <= 25%
      if (phase === 'postWindow') return 76; // -24% <= 25%, post/pre = 0.6129
      return 100;
    },
  });
  let runCalls = 0;
  options.runInWindow = async () => { runCalls += 1; return successResult(); };
  const result = await runFormalWindowLockDriver(options);

  assert.equal(result.ok, false);
  assert.equal(result.windowValid, false);
  assert.equal(runCalls, 1);
  const meta = result.outerMeta;
  assert.equal(meta.probes.preWindow.pass, true);
  assert.equal(meta.probes.postWindow.pass, true);
  assert.equal(meta.probesPass, true, '单个探针均通过 ±25%');
  assert.ok(Math.abs(meta.inLockPostDriftRatio - 76 / 124) < 1e-12);
  assert.ok(Math.abs(meta.postDriftRatio - 76 / 124) < 1e-12);
  assert.ok(meta.windowValidFailedChecks.includes('inLockPostDriftRatio'));
  assert.ok(meta.windowValidFailedChecks.includes('postDriftWithinThreshold'));
  assert.equal(meta.lockReleased, true);
  assert.equal(meta.lockExistsAfterRelease, false);
  assert.equal(fs.existsSync(dirs.lockPath), false);
});

test('m378: probe tolerance boundaries are inclusive at 25% and fail at 26%', async (t) => {
  {
    // pre/post each at ±25% boundary, but post/pre=0.6 drifts outside [0.75,1.25] -> invalid
    const { options } = makeOptions(t, {
      runProbes: async (phase) => {
        if (phase === 'preWindow') return 125;
        if (phase === 'postWindow') return 75;
        return 100;
      },
    });
    const result = await runFormalWindowLockDriver(options);
    assert.equal(result.ok, false);
    assert.equal(result.outerMeta.probes.preWindow.pass, true);
    assert.equal(result.outerMeta.probes.postWindow.pass, true);
    assert.equal(result.outerMeta.probes.preWindow.maxDeviationPct, 25);
    assert.equal(result.outerMeta.probes.postWindow.maxDeviationPct, 25);
    assertClose(result.outerMeta.inLockPostDriftRatio, 0.6);
    assert.equal(result.outerMeta.windowValid, false);
    assert.ok(result.outerMeta.windowValidFailedChecks.includes('inLockPostDriftRatio'));
  }
  {
    // 1.24 pre-window, 1.0 post-window -> valid (ratio 0.806... within [0.75,1.25]? not exactly; use 125/100=0.8)
    const { options } = makeOptions(t, {
      runProbes: async (phase) => (phase === 'preWindow' ? 125 : 100),
    });
    const result = await runFormalWindowLockDriver(options);
    assert.equal(result.ok, true, JSON.stringify(result.outerMeta.windowValidFailedChecks));
    assert.equal(result.outerMeta.probes.preWindow.pass, true);
    assertClose(result.outerMeta.inLockPostDriftRatio, 0.8);
    assert.equal(result.outerMeta.windowValid, true);
  }
  {
    const { options } = makeOptions(t, {
      runProbes: async (phase) => (phase === 'preWindow' ? 126 : 100),
    });
    const result = await runFormalWindowLockDriver(options);
    assert.equal(result.ok, false);
    assert.equal(result.aborted, 'pre-window-probe-failed');
    assert.equal(result.outerMeta.probes.preWindow.pass, false);
  }
});

// ---------------------------------------------------------------------------
// 6. Load gate
// ---------------------------------------------------------------------------

test('m378: load >= 60% fails allLoadsOk/windowValid; missing load samples never default to 0', async (t) => {
  {
    const { options } = makeOptions(t, {
      runInWindow: async () => successResult({ loadSamples: [60] }),
    });
    const result = await runFormalWindowLockDriver(options);
    assert.equal(result.ok, false);
    assert.equal(result.windowValid, false);
    assert.equal(result.aborted, null);
    const meta = result.outerMeta;
    assert.equal(meta.maxLoadPctObserved, 60);
    assert.equal(meta.allLoadsOk, false);
    assert.ok(meta.windowValidFailedChecks.includes('allLoadsOk'));
    assert.ok(meta.windowValidFailedChecks.includes('maxLoadPctObserved'));
    assert.equal(meta.lockReleased, true);
  }
  {
    const { options } = makeOptions(t, {
      runInWindow: async () => successResult({ loadSamples: undefined }),
    });
    const result = await runFormalWindowLockDriver(options);
    assert.equal(result.ok, false);
    const meta = result.outerMeta;
    assert.equal(meta.maxLoadPctObserved, null, '缺失负载样本不得伪造成 0');
    assert.equal(meta.loadAvgMaxPct, null);
    assert.equal(meta.allLoadsOk, false);
    assert.deepEqual(meta.loadSamples, []);
    assert.ok(meta.windowValidFailedChecks.includes('allLoadsOk'));
  }
});

// ---------------------------------------------------------------------------
// 7. In-window failure / timeout / exception paths all release the lock
// ---------------------------------------------------------------------------

test('m378: in-window task throw is fail-closed, structured, and lock is released', async (t) => {
  const { options, dirs, calls, probePhases } = makeOptions(t, {
    runInWindow: async () => { throw new Error('boom-in-window'); },
  });
  const result = await runFormalWindowLockDriver(options);

  assert.equal(result.ok, false);
  assert.equal(result.windowValid, false);
  assert.equal(result.aborted, 'in-window-error');
  assert.equal(result.abortedMessage, 'boom-in-window');
  assert.equal(result.inWindow.ran, true);
  assert.equal(result.inWindow.threw, true);
  assert.equal(result.inWindow.timedOut, false);
  assert.equal(result.outerMeta.scriptExitCode, FORMAL_WINDOW_LOCK_EXIT_CODES.IN_WINDOW_ERROR);
  assert.match(String(result.outerMeta.fatalError), /boom-in-window/);
  assert.equal(result.outerMeta.childError, 'boom-in-window');
  assert.equal(result.outerMeta.lockCreatedByWrapper, true);
  assert.equal(result.outerMeta.lockHeldThroughout, true);
  assert.equal(result.outerMeta.lockReleased, true);
  assert.equal(result.outerMeta.lockExistsAfterRelease, false);
  assert.equal(result.outerMeta.releaseCode, 'RELEASED');
  assert.equal(result.outerMeta.pageErrorsTotal, null, '任务未返回时不得伪造 0 字段');
  assert.equal(result.outerMeta.functionalPass, null);
  assert.equal(result.outerMeta.sampleCounts, null);
  assert.equal(result.outerMeta.maxLoadPctObserved, null);
  assert.equal(result.outerMeta.allLoadsOk, false);
  assert.ok(probePhases.includes('postWindow'), '异常后仍执行锁内尾态 postWindow 探针');
  for (const field of M1_FORMAL_REQUIRED_OUTER_META_FIELDS) {
    assert.equal(Object.prototype.hasOwnProperty.call(result.outerMeta, field), true, `异常路径 outerMeta 仍须含 ${field}`);
  }
  assert.equal(fs.existsSync(dirs.lockPath), false);
  assert.equal(releasedFiles(dirs.teamDir).length, 1);
  assert.equal(calls.unlinkSync, 0);
});

test('m378: in-window timeout is fail-closed, aborts signal, releases lock, never fabricates fields', async (t) => {
  let capturedSignal = null;
  const notify = [];
  const { options, dirs, calls } = makeOptions(t, {
    inWindowTimeoutMs: 25,
    runInWindow: async (ctx) => {
      capturedSignal = ctx.signal;
      notify.push(ctx.windowId);
      return new Promise(() => {});
    },
  });
  const result = await runFormalWindowLockDriver(options);

  assert.equal(result.ok, false);
  assert.equal(result.windowValid, false);
  assert.equal(result.aborted, 'in-window-timeout');
  assert.equal(result.inWindow.ran, true);
  assert.equal(result.inWindow.timedOut, true);
  assert.equal(result.inWindow.threw, false);
  assert.equal(result.outerMeta.scriptExitCode, FORMAL_WINDOW_LOCK_EXIT_CODES.IN_WINDOW_TIMEOUT);
  assert.match(String(result.outerMeta.fatalError), /timeout|超时/);
  assert.equal(capturedSignal.aborted, true, '超时必须通过 AbortSignal 通知窗内任务');
  assert.equal(result.outerMeta.lockCreatedByWrapper, true);
  assert.equal(result.outerMeta.lockReleased, true);
  assert.equal(result.outerMeta.lockExistsAfterRelease, false);
  assert.equal(result.outerMeta.pageErrorsTotal, null);
  assert.equal(result.outerMeta.functionalPass, null);
  assert.equal(result.outerMeta.sampleCounts, null);
  assert.equal(result.outerMeta.allLoadsOk, false);
  assert.deepEqual(notify, ['formal-window']);
  assert.equal(fs.existsSync(dirs.lockPath), false);
  assert.equal(releasedFiles(dirs.teamDir).length, 1);
  assert.equal(calls.unlinkSync, 0);
});

test('m378: in-window non-zero exit code / ok:false fails windowValid without fabricating success', async (t) => {
  {
    const { options } = makeOptions(t, {
      runInWindow: async () => successResult({ exitCode: 2 }),
    });
    const result = await runFormalWindowLockDriver(options);
    assert.equal(result.ok, false);
    assert.equal(result.windowValid, false);
    assert.equal(result.outerMeta.scriptExitCode, 2);
    assert.equal(result.outerMeta.fatalError, false);
    assert.equal(result.outerMeta.lockReleased, true);
    assert.ok(result.outerMeta.windowValidFailedChecks.includes('scriptExitCode'));
  }
  {
    const { options } = makeOptions(t, {
      runInWindow: async () => ({ ok: false }),
    });
    const result = await runFormalWindowLockDriver(options);
    assert.equal(result.ok, false);
    assert.equal(result.outerMeta.scriptExitCode, 1);
    assert.equal(result.outerMeta.pageErrorsTotal, null);
    assert.equal(result.outerMeta.functionalPass, null);
    assert.equal(result.outerMeta.lockReleased, true);
  }
});

test('m378: postWindow probe throwing still releases lock and reports structured driver error', async (t) => {
  const { options, dirs, calls } = makeOptions(t, {
    runProbes: async (phase) => {
      if (phase === 'postWindow') throw new Error('probe-boom');
      return 100;
    },
  });
  const result = await runFormalWindowLockDriver(options);

  assert.equal(result.ok, false);
  assert.equal(result.windowValid, false);
  assert.equal(result.aborted, 'post-window-probe-error');
  assert.match(String(result.outerMeta.fatalError), /probe-boom/);
  assert.equal(result.outerMeta.scriptExitCode, FORMAL_WINDOW_LOCK_EXIT_CODES.DRIVER_ERROR);
  assert.equal(result.outerMeta.lockReleased, true);
  assert.equal(result.outerMeta.lockExistsAfterRelease, false);
  assert.equal(result.outerMeta.probes.postWindow, null);
  assert.equal(result.outerMeta.pageErrorsTotal, 0);
  assert.equal(fs.existsSync(dirs.lockPath), false);
  assert.equal(releasedFiles(dirs.teamDir).length, 1);
  assert.equal(calls.unlinkSync, 0);
});

// ---------------------------------------------------------------------------
// 8. Lock ownership during/after run
// ---------------------------------------------------------------------------

test('m378: lock deleted mid-run fails lockHeldThroughout and reports LOCK_MISSING (no fabrication)', async (t) => {
  const { options, dirs, calls } = makeOptions(t);
  options.runInWindow = async () => {
    fs.unlinkSync(dirs.lockPath);
    return successResult();
  };
  const result = await runFormalWindowLockDriver(options);

  assert.equal(result.ok, false);
  assert.equal(result.windowValid, false);
  assert.equal(result.outerMeta.lockCreatedByWrapper, true);
  assert.equal(result.outerMeta.lockHeldThroughout, false);
  assert.equal(result.outerMeta.lockMissingDuringRunCount, 0);
  assert.equal(result.outerMeta.outerLockMissingCount >= 1, true);
  assert.equal(result.outerMeta.lockReleased, false);
  assert.equal(result.outerMeta.releaseCode, 'LOCK_MISSING');
  assert.equal(result.outerMeta.lockExistsAfterRelease, false);
  assert.equal(result.release.code, 'LOCK_MISSING');
  assert.equal(calls.renameSync.length, 0);
  assert.deepEqual(releasedFiles(dirs.teamDir), []);
  assert.ok(result.outerMeta.windowValidFailedChecks.includes('lockHeldThroughout'));
  assert.ok(result.outerMeta.windowValidFailedChecks.includes('lockReleased'));
});

test('m378: foreign lock replacement mid-run is never renamed/deleted and fails the window', async (t) => {
  const foreignContent = 'owner=intruder; task=steal; pid=999; token=foreign-token; start=1; startIso=1970-01-01T00:00:00.000Z; quiet=1; slotsBeforeLock=0; chromeBeforeLock=0\n';
  const { options, dirs, calls } = makeOptions(t);
  options.runInWindow = async () => {
    fs.writeFileSync(dirs.lockPath, foreignContent, 'utf8');
    return successResult();
  };
  const result = await runFormalWindowLockDriver(options);

  assert.equal(result.ok, false);
  assert.equal(result.windowValid, false);
  assert.equal(result.outerMeta.foreignLockDetected, true);
  assert.equal(result.outerMeta.lockHeldThroughout, false);
  assert.equal(result.outerMeta.lockReleased, false);
  assert.equal(result.outerMeta.releaseCode, 'FOREIGN_LOCK');
  assert.equal(result.outerMeta.lockExistsAfterRelease, true);
  assert.equal(result.release.foreignLock, true);
  assert.equal(result.release.releasedPath, null);
  assert.equal(calls.renameSync.length, 0, '外来锁绝不可被 rename');
  assert.equal(calls.unlinkSync, 0);
  assert.equal(fs.readFileSync(dirs.lockPath, 'utf8'), foreignContent, '外来锁内容必须原样保留');
  assert.deepEqual(releasedFiles(dirs.teamDir), []);
});

test('m378: postChromeCount non-zero fails windowValid (tail wait reports non-zero, lock released)', async (t) => {
  const clock = makeVirtualClock();
  const { options, dirs } = makeOptions(t, {
    now: clock.now,
    sleep: clock.sleep,
    postChromeWaitMs: 500,
    postChromePollMs: 250,
  });
  options.probeChrome = async (ctx) => {
    const label = ctx && (ctx.healthLabel || ctx.phase);
    if (label === 'post-child' || label === 'post-window' || label === 'post-chrome-wait') return 1;
    return 0;
  };
  const result = await runFormalWindowLockDriver(options);

  assert.equal(result.ok, false);
  assert.equal(result.windowValid, false);
  const meta = result.outerMeta;
  assert.equal(meta.postChromeCount, 1);
  assert.equal(meta.postChromeWaitTimedOut, true);
  assert.equal(meta.lockReleased, true);
  assert.equal(meta.lockExistsAfterRelease, false);
  assert.ok(meta.windowValidFailedChecks.includes('postChromeCount'));
  assert.equal(fs.existsSync(dirs.lockPath), false);
  assert.equal(releasedFiles(dirs.teamDir).length, 1);
});

// ---------------------------------------------------------------------------
// 9. Optional outer probe parity (lock-outside post/pre drift)
// ---------------------------------------------------------------------------

test('m378: optional lock-outside outer probe drift beyond 25% fails windowValid', async (t) => {
  const phases = [];
  const { options } = makeOptions(t, {
    runOuterProbe: async (phase) => {
      phases.push(phase);
      return phase === 'outerPre' ? 100 : 140;
    },
  });
  const result = await runFormalWindowLockDriver(options);

  assert.equal(result.ok, false);
  assert.equal(result.windowValid, false);
  assert.deepEqual(phases, ['outerPre', 'outerPost']);
  const meta = result.outerMeta;
  assert.equal(meta.outerProbeProvided, true);
  assert.equal(meta.outerPreProbeValue, 100);
  assert.equal(meta.outerPostProbeValue, 140);
  assertClose(meta.outerPostDriftRatio, 1.4);
  assertClose(meta.postDriftRatio, 1.4, 1e-9); // postDriftRatio 取 inLock 与 outer 中偏离 1 更大者
  assert.equal(meta.lockReleased, true);
  assert.ok(meta.windowValidFailedChecks.includes('outerPostDriftRatio'));
  assert.ok(meta.windowValidFailedChecks.includes('postDriftWithinThreshold'));
});

test('m378: optional outer probe valid keeps window valid and exposes outerPostDriftRatio', async (t) => {
  const { options } = makeOptions(t, {
    runOuterProbe: async (phase) => (phase === 'outerPre' ? 100 : 104),
  });
  const result = await runFormalWindowLockDriver(options);
  assert.equal(result.ok, true, JSON.stringify(result.outerMeta.windowValidFailedChecks));
  assertClose(result.outerMeta.outerPostDriftRatio, 1.04);
  assertClose(result.outerMeta.postDriftRatio, 1.04);
  assert.equal(result.outerMeta.outerProbeProvided, true);
  assert.equal(validateColdDeckOuterMeta(result.outerMeta).windowValid, true);
});

// ---------------------------------------------------------------------------
// 10. Return copies / deep freeze / malformed result / release failure
// ---------------------------------------------------------------------------

test('m378: returns fresh deep-frozen copies without freezing/mutating caller objects', async (t) => {
  const { options } = makeOptions(t);
  const callerResult = successResult();
  const callerLoads = [11];
  options.runInWindow = async () => callerResult;
  options.loadSamples = callerLoads;
  const first = await runFormalWindowLockDriver(options);

  assert.equal(first.ok, true, JSON.stringify(first.outerMeta.windowValidFailedChecks));
  assert.equal(Object.isFrozen(callerResult), false, '不得冻结调用方结果对象');
  assert.equal(Object.isFrozen(callerResult.sampleCounts), false);
  assert.equal(Object.isFrozen(callerLoads), false);
  assert.deepEqual(callerLoads, [11], '不得修改调用方负载数组');
  assert.throws(() => { first.outerMeta.preChromeCount = 9; }, TypeError, '返回 outerMeta 必须深冻结（顶层）');
  assert.throws(() => { first.outerMeta.probes.preWindow.pass = false; }, TypeError, '返回 outerMeta 必须深冻结（嵌套）');
  assert.throws(() => { first.outerMeta.sampleCounts['cold-deck'] = 1; }, TypeError, '返回 sampleCounts 必须深冻结');
  assert.equal(first.outerMeta.preChromeCount, 0);
  assert.equal(first.outerMeta.sampleCounts['cold-deck'], 16);

  // A second run returns fresh objects (no shared state / no stale mutation from run 1).
  const second = await runFormalWindowLockDriver(options);
  assert.equal(second.ok, true, JSON.stringify(second.outerMeta.windowValidFailedChecks));
  assert.notEqual(first.outerMeta, second.outerMeta);
  assert.notEqual(first.outerMeta.probes, second.outerMeta.probes);
  assert.notEqual(first.outerMeta.probes.preWindow, second.outerMeta.probes.preWindow);
  assert.notEqual(first.outerMeta.sampleCounts, second.outerMeta.sampleCounts);
  assert.equal(first.outerMeta.lockReleased, true);
  assert.equal(second.outerMeta.lockReleased, true);
  assert.equal(fs.existsSync(options.lockPath), false);
});

test('m378: malformed in-window result fields are never coerced into green numbers', async (t) => {
  const { options } = makeOptions(t, {
    runInWindow: async () => ({
      exitCode: -1,
      ok: 'yes',
      pageErrorsTotal: '0',
      contextsOpenAtEnd: -1,
      openContextsAfterClose: 1.5,
      contextLeakMax: null,
      contextTrackingValid: 'true',
      functionalPass: 1,
      sampleCounts: { 'cold-deck': '16', 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 },
      loadSamples: [NaN, 55],
    }),
  });
  const result = await runFormalWindowLockDriver(options);

  assert.equal(result.ok, false);
  assert.equal(result.windowValid, false);
  const meta = result.outerMeta;
  assert.equal(meta.scriptExitCode, null, '负数/非整 exitCode 不得被采信');
  assert.equal(meta.pageErrorsTotal, null, '字符串 "0" 不得被采信为 0');
  assert.equal(meta.contextsOpenAtEnd, null);
  assert.equal(meta.openContextsAfterClose, null);
  assert.equal(meta.contextLeakMax, null);
  assert.equal(meta.contextTrackingValid, null);
  assert.equal(meta.functionalPass, null);
  assert.deepEqual(meta.sampleCounts, { 'cold-deck': '16', 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 });
  assert.equal(meta.maxLoadPctObserved, 55);
  assert.equal(meta.allLoadsOk, false, 'NaN 样本使 allValid=false，不得判绿');
  assert.equal(meta.lockReleased, true);
  assert.equal(meta.lockExistsAfterRelease, false);

  const m344 = validateColdDeckOuterMeta(meta);
  assert.equal(m344.windowValid, false);
  assert.equal(m344.structOk, false);
  const m339 = validateM2ReportSchema(makeM2Report(meta));
  assert.equal(m339.ok, false);
});

test('m378: release rename failure reports RENAME_FAILED, keeps the lock on disk, never deletes', async (t) => {
  const dirs = makeTempTeam(t);
  const clock = makeVirtualClock();
  const { fs: spyFs, calls } = makeSpyFs({
    renameSync: (from, to) => {
      calls.renameSync.push([from, to]);
      if (from === dirs.lockPath) {
        const err = new Error('EPERM: synthetic rename failure');
        err.code = 'EPERM';
        throw err;
      }
      return fs.renameSync(from, to);
    },
  });
  const result = await runFormalWindowLockDriver({
    teamDir: dirs.teamDir,
    slotsDir: dirs.slotsDir,
    lockPath: dirs.lockPath,
    fs: spyFs,
    now: clock.now,
    sleep: clock.sleep,
    token: TOKEN,
    pid: 4321,
    probeBaseline: 100,
    probeChrome: async () => 0,
    runProbes: async () => 100,
    runInWindow: async () => successResult(),
    healthPollMs: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.windowValid, false);
  assert.equal(result.aborted, null, 'rename 释放失败是窗口尾态失败，不改写为协议前置 abort');
  assert.equal(result.outerMeta.lockReleased, false);
  assert.equal(result.outerMeta.releaseCode, 'RENAME_FAILED');
  assert.equal(result.outerMeta.lockExistsAfterRelease, true);
  assert.equal(result.release.code, 'RENAME_FAILED');
  assert.equal(result.release.released, false);
  assert.equal(fs.existsSync(dirs.lockPath), true, 'rename 失败后锁仍留在原路径，不删除');
  assert.deepEqual(releasedFiles(dirs.teamDir), []);
  assert.equal(calls.unlinkSync, 0);
  assert.equal(calls.rmSync, 0);
  assert.ok(result.outerMeta.windowValidFailedChecks.includes('lockReleased'));
  assert.ok(result.outerMeta.windowValidFailedChecks.includes('lockExistsAfterReleaseFalse'));
});
