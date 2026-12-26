// M388 tests: M1 formal window end-to-end runner (pure Node; injected fs/probe/clock/drivers).
//
// Every fixture here is a SYNTHETIC test fixture: no Chrome/Playwright process
// is launched, no reports/ file is written, no real `.team/chrome.lock` or
// `.team/slots/` is touched (all lock/slot files live in a fresh os.tmpdir()
// team directory removed in t.after), and no hard-gate threshold is relaxed.
// The green path states the synthetic disclaimer in evidenceLayers.measured.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  M1_FORMAL_WINDOW_RUN,
  M1_FORMAL_WINDOW_RUN_SCHEMA_VERSION,
  M1_FORMAL_WINDOW_RUN_KIND,
  M1_FORMAL_WINDOW_RUN_TOOL,
  M1_FORMAL_WINDOW_RUN_DEFAULTS,
  M1_FORMAL_WINDOW_RUN_EXIT_CODES,
  M1_FORMAL_WINDOW_RUN_BOUND_DRIVERS,
  M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS,
  M1_FORMAL_WINDOW_RUN_IN_WINDOW_DRIVERS,
  M1_FORMAL_WINDOW_RUN_LOCK_STEPS,
  buildM1FormalWindowRunPlan,
  runM1FormalWindowRunner,
  runCli,
  parseCliArgs,
  checkWritableTarget,
  USAGE,
} from '../../tools/m1/formal-window-run.mjs';
import {
  FORMAL_WINDOW_LOCK_DEFAULTS,
  FORMAL_WINDOW_LOCK_EXIT_CODES,
  FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS,
} from '../../tools/harness/formal-window-lock-driver.mjs';
import {
  M1_WINDOW_DEFAULT_PHASE_TIMEOUT_MS,
  M1_WINDOW_DEFAULT_WINDOW_ID,
  M1_WINDOW_DRIVER_NAMES,
  M1_WINDOW_DRIVER_PHASE_MAP,
  M1_WINDOW_IN_WINDOW_PHASE_IDS,
  M1_WINDOW_ORCHESTRATOR_KIND,
  M1_WINDOW_ORCHESTRATOR_SCHEMA_VERSION,
  M1_WINDOW_PHASE_IDS,
  verifyM1WindowOuterMeta,
} from '../../tools/m1/formal-window-orchestrator.mjs';
import { M1_FORMAL_REQUIRED_OUTER_META_FIELDS } from '../../tools/m1/formal-gate-schema.mjs';
import { createM1FormalWindowDrivers } from '../../tools/m1/formal-window-drivers.mjs';
import { M1_FORMAL_REQUIRED_GATE_COUNT } from '../../tools/m1/formal-gate-evaluator.mjs';
import {
  makeFormalEnvManifest,
  makeGoodReport,
  makeValidOuterMeta,
} from './helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const RUNNER_PATH = path.join(AUDIT_DIR, 'tools', 'm1', 'formal-window-run.mjs');
const FIXED_GENERATED_AT = '2026-12-26T00:00:00.000Z';
const SYNTHETIC_DISCLAIMER = 'synthetic fixture only (not real measured evidence)';
const GOLDEN_SOURCE = 'synthetic official golden corpus fixture (m388 non-measured)';
const CORPUS_HASH = 'a'.repeat(64);
const TOKEN = 'm388-test-token-0123456789abcdef';
const SYNTHETIC_SAMPLE_COUNTS = Object.freeze({
  'cold-deck': 16,
  'cold-battle': 16,
  'steady-deck': 32,
  'steady-battle': 32,
});

// ---------------------------------------------------------------------------
// Helpers / synthetic fixtures
// ---------------------------------------------------------------------------

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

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

function collectCodes(result) {
  const codes = new Set();
  const add = (list) => {
    if (!Array.isArray(list)) return;
    for (const entry of list) {
      if (entry && typeof entry.code === 'string') codes.add(entry.code);
    }
  };
  add(result.errors);
  for (const entry of result.errors || []) {
    if (entry && entry.details && Array.isArray(entry.details.errors)) add(entry.details.errors);
  }
  if (result.outerMetaVerification) add(result.outerMetaVerification.errors);
  if (result.orchestrator) add(result.orchestrator.errors);
  return codes;
}

function assertFailClosed(result, label, expected = {}) {
  assert.equal(result.ok, false, `${label}: ok 必须 false`);
  assert.equal(result.windowValid, false, `${label}: windowValid 必须 false`);
  assert.equal(result.formalPass, false, `${label}: formalPass 必须 false`);
  assert.equal(result.overallPass, false, `${label}: overallPass 必须 false`);
  assert.equal(result.bundle, null, `${label}: bundle 必须 null`);
  assert.equal(result.report, null, `${label}: report 必须 null`);
  assert.equal(result.verdict, null, `${label}: verdict 必须 null`);
  assert.ok(Array.isArray(result.errors) && result.errors.length > 0, `${label}: 必须给出结构化错误`);
  assertDeepFrozen(result);
  if (expected.stage !== undefined) assert.equal(result.stage, expected.stage, `${label}: stage`);
  if (expected.exitCode !== undefined) assert.equal(result.exitCode, expected.exitCode, `${label}: exitCode`);
  if (Array.isArray(expected.codes)) {
    const codes = collectCodes(result);
    for (const code of expected.codes) {
      assert.ok(codes.has(code), `${label}: 期望错误代码 ${code}，实际 ${JSON.stringify([...codes])}`);
    }
  }
}

function makeTempTeam(t, prefix = 'm388-') {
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

function makeSpyFs(factoryOverrides) {
  const calls = {
    existsSync: 0,
    openSync: [],
    writeFileSync: [],
    renameSync: [],
    writeSync: 0,
    unlinkSync: 0,
    rmSync: 0,
  };
  const base = {
    existsSync: (...args) => {
      calls.existsSync += 1;
      return fs.existsSync(...args);
    },
    readFileSync: (...args) => fs.readFileSync(...args),
    openSync: (target, flags, ...rest) => {
      calls.openSync.push({ path: target, flags });
      return fs.openSync(target, flags, ...rest);
    },
    writeFileSync: (target, data, ...rest) => {
      calls.writeFileSync.push({ target: typeof target === 'number' ? 'fd' : String(target) });
      return fs.writeFileSync(target, data, ...rest);
    },
    writeSync: (...args) => {
      calls.writeSync += 1;
      return fs.writeSync(...args);
    },
    closeSync: (...args) => fs.closeSync(...args),
    renameSync: (from, to) => {
      calls.renameSync.push([from, to]);
      return fs.renameSync(from, to);
    },
    readdirSync: (...args) => fs.readdirSync(...args),
    unlinkSync: () => {
      calls.unlinkSync += 1;
      throw new Error('M388 runner/lock driver must never call unlinkSync');
    },
    rmSync: () => {
      calls.rmSync += 1;
      throw new Error('M388 runner/lock driver must never call rmSync');
    },
  };
  const extra = typeof factoryOverrides === 'function' ? factoryOverrides(calls, base) : (factoryOverrides || {});
  return { fs: { ...base, ...extra }, calls };
}

function releasedFiles(dir) {
  return fs.readdirSync(dir).filter((name) => name.startsWith('chrome.lock.released-'));
}

// Synthetic M1 arm deps (built from real arm builder shapes; NOT measured).
function makeRunnerDeps() {
  const good = makeGoodReport();
  const manifest = makeFormalEnvManifest();
  const prep = {
    manifest,
    environment: cloneJson(good.environment),
    evidenceLayers: {
      measured: [SYNTHETIC_DISCLAIMER],
      estimatedOrInference: [],
      unverified: ['synthetic fixture only; no real browser window claims'],
    },
    disclosure: cloneJson(good.disclosure),
  };
  const vsPerDpr = {
    1: { paint: 0.001, blob: 0, ink: 0.1, inkMass: 0.05, textRectsCount: 5, evaluatedInkMassBands: 3, textMismatches: 0 },
    2: { paint: 0.001, blob: 0, ink: 0.1, inkMass: 0.05, textRectsCount: 5, evaluatedInkMassBands: 3, textMismatches: 0 },
  };
  return {
    prepare: {
      manifest: cloneJson(manifest),
      environment: cloneJson(prep.environment),
      evidenceLayers: cloneJson(prep.evidenceLayers),
      disclosure: cloneJson(prep.disclosure),
    },
    coldMount: {
      section: {
        frameMs: { max: 18.25, samples: [16.2, 17.1, 18.25] },
        rowT: 23.4,
        wallToSettled: 45.6,
        syncMs: 5.1,
      },
    },
    hudL1: {
      section: {
        kernelStep: 0,
        measureText: 0,
        slotJsMs: { median: 0.012, max: 0.031, samples: [0.008, 0.01, 0.012, 0.015, 0.031] },
      },
    },
    box: {
      arm: {
        source: 'chrome-dom-boxes',
        environment: cloneJson(manifest),
        perDpr: {
          1: { maxBoxDelta: 0.25, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0, compared: 211, textMismatches: 0 },
          2: { maxBoxDelta: 0.25, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0, compared: 211, textMismatches: 0 },
        },
      },
    },
    vsChrome: {
      officialGolden: {
        manifest: {
          schemaVersion: 'audit-m1-official-golden-corpus/1',
          kind: 'audit-m1-official-golden-corpus',
          goldenKind: 'official-golden',
          goldenProvenance: 'official-chrome',
          goldenSource: GOLDEN_SOURCE,
          corpusHash: CORPUS_HASH,
        },
        environment: cloneJson(manifest),
        perDprMetrics: cloneJson(vsPerDpr),
      },
    },
    irVsOld: {
      arm: {
        arm: 'old-pipeline',
        settled: true,
        environment: cloneJson(manifest),
        perDpr: {
          1: { deltaGt4: 0, maxDelta: 1 },
          2: { deltaGt4: 0, maxDelta: 1 },
        },
      },
    },
    glDraw: {
      section: {
        battleNoBackdrop: 12,
        battleTwoBackdrops: 60,
        scrollPrebakedBackdrop: 20,
        scrollLiveBackdrop: 48,
        counting: {
          source: 'm1-gl-counter-init wrapped-context synthetic fixture',
          method: 'uiPassDepth scope around drawArrays/drawArraysInstanced; Three draws excluded',
          threeExcluded: true,
        },
      },
    },
    scroll: {
      section: {
        liveBackdrop: { drawMsMean: 1.4 },
        prebakedBackdrop: { drawMsMean: 0.8 },
        gpuMs: 1.1,
        frameIntervalP95: 20.1,
      },
    },
  };
}

function makeSuccessOutcome(overrides = {}) {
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
    ...overrides,
  };
}

function makeLockOptions({ clock, spyFs, overrides = {} }) {
  const options = {
    ...(spyFs ? { fs: spyFs } : {}),
    now: clock.now,
    sleep: clock.sleep,
    token: TOKEN,
    pid: 4321,
    owner: 'm388-test',
    task: 'M388',
    probeBaseline: 100,
    probeChrome: async () => 0,
    runProbes: async () => 100,
    healthPollMs: 0,
    drainPollMs: 10000,
    drainMaxMs: 20000,
    ...overrides,
  };
  return options;
}

function makeTrackedDrivers({ deps, wrap = {} } = {}) {
  const base = createM1FormalWindowDrivers(deps || makeRunnerDeps());
  const calls = [];
  const drivers = {};
  for (const name of M1_WINDOW_DRIVER_NAMES) {
    drivers[name] = async (ctx) => {
      calls.push({
        name,
        phaseId: ctx && ctx.phaseId !== undefined ? ctx.phaseId : null,
        inWindow: ctx && ctx.inWindow !== undefined ? ctx.inWindow : null,
        timeoutMs: ctx && ctx.timeoutMs !== undefined ? ctx.timeoutMs : null,
        ctxKeys: ctx ? Object.keys(ctx).sort() : null,
        frozen: Object.isFrozen(ctx),
      });
      const next = () => base[name](ctx);
      if (Object.prototype.hasOwnProperty.call(wrap, name)) return wrap[name](ctx, next);
      return next();
    };
  }
  return { drivers, calls };
}

function makeRunFixture(t, {
  prefix = 'm388-',
  deps,
  wrap = {},
  lockOverrides = {},
  outcome = makeSuccessOutcome(),
  includeOutcome = true,
  driverOverrides = {},
  optionOverrides = {},
} = {}) {
  const team = makeTempTeam(t, prefix);
  const clock = makeVirtualClock();
  const { fs: spyFs, calls: fsCalls } = makeSpyFs();
  const lock = makeLockOptions({ clock, spyFs, overrides: lockOverrides });
  const tracked = makeTrackedDrivers({ deps, wrap });
  const drivers = { ...tracked.drivers, ...driverOverrides };
  const options = {
    dryRun: false,
    windowId: 'win-m388',
    generatedAt: FIXED_GENERATED_AT,
    phaseTimeoutMs: 300000,
    teamDir: team.teamDir,
    drivers,
    lock,
    ...(includeOutcome ? { windowOutcome: outcome } : {}),
    ...optionOverrides,
  };
  return {
    team, clock, spyFs, fsCalls, lock, tracked, drivers, options,
  };
}

function makeGreenOuterMeta(overrides = {}) {
  return {
    ...cloneJson(makeValidOuterMeta()),
    windowValid: true,
    exclusiveWindow: true,
    windowValidFailedChecks: [],
    ...overrides,
  };
}

function makeInjectedLockResult(outerMeta, overrides = {}) {
  return {
    schemaVersion: 1,
    tool: 'injected-lock-driver',
    ok: true,
    windowValid: true,
    aborted: null,
    abortedMessage: null,
    outerMeta,
    drain: {
      ran: true, ok: true, code: 'DRAINED', drainTimedOut: false, rounds: 2, elapsedMs: 10000,
    },
    release: {
      released: true,
      code: 'RELEASED',
      lockExistsAfterRelease: false,
      foreignLock: false,
      releasedPath: null,
      mode: 'rename',
    },
    inWindow: {
      ran: true, timedOut: false, threw: false, error: null, exitCode: 0, durationMs: 5,
    },
    ...overrides,
  };
}

function captureIo(extra = {}) {
  const out = [];
  const err = [];
  return {
    stdout: { write: (chunk) => { out.push(String(chunk)); return true; } },
    stderr: { write: (chunk) => { err.push(String(chunk)); return true; } },
    out: () => out.join(''),
    err: () => err.join(''),
    ...extra,
  };
}

function parseJsonOutput(text) {
  return JSON.parse(text);
}

// ---------------------------------------------------------------------------
// 1. Purity, locked constants, single-source 27-field outerMeta
// ---------------------------------------------------------------------------

test('m388: module is pure Node/LF (no browser/child_process/delete APIs), exports locked constants and 27-field single source', () => {
  const source = fs.readFileSync(RUNNER_PATH, 'utf8');
  assert.equal(source.includes('\r'), false, 'formal-window-run.mjs 必须为纯 LF');
  assert.equal(/\bfrom\s+['"]node:child_process['"]/.test(source), false, '不得导入 child_process');
  assert.equal(/\bplaywright\b|\bpuppeteer\b|\blaunchBrowser\b|\.launch\s*\(/.test(source), false, '不得启动浏览器');
  assert.equal(/\bunlinkSync\b|\brmSync\b|\brmdirSync\b/.test(source), false, '源码绝不调用删除 API（释放锁只 rename）');
  assert.equal(/lowpoly-game/.test(source), false, '不得硬编码宿主仓库/真实 .team 路径');
  assert.equal(/path\.join\([^)]*['"]\.team/.test(source), false, '不得默认解析真实 .team 目录');
  // Runner must actually wire the real M378/M369/M347/producer/evaluator chain.
  assert.ok(source.includes('runFormalWindowLockDriver'), '必须接入 M378 锁协议驱动');
  assert.ok(source.includes('verifyM1WindowOuterMeta('), '必须用 M369 verifyM1WindowOuterMeta 复核 outerMeta');
  assert.ok(source.includes('runM1FormalWindow('), '必须调用真实 M369 runM1FormalWindow（12 阶段）');
  assert.ok(source.includes('createM1FormalWindowDrivers('), '必须支持 M373 createM1FormalWindowDrivers');
  assert.ok(source.includes('--allow-reports-write'), 'CLI 必须提供 --allow-reports-write');
  assert.ok(source.includes('ctx.signal') || source.includes('signal.aborted'), '窗内任务必须响应 ctx.signal');

  assert.equal(M1_FORMAL_WINDOW_RUN_SCHEMA_VERSION, 'audit-m1-formal-window-run/1');
  assert.equal(M1_FORMAL_WINDOW_RUN_KIND, 'audit-m1-formal-window-run');
  assert.equal(M1_FORMAL_WINDOW_RUN_TOOL, 'audit-m1-formal-window-run');
  assert.deepEqual(M1_FORMAL_WINDOW_RUN_EXIT_CODES, { PASS: 0, FAIL: 1, USAGE_ERROR: 2 });
  assert.equal(M1_FORMAL_WINDOW_RUN_DEFAULTS.dryRun, true);
  assert.equal(M1_FORMAL_WINDOW_RUN_DEFAULTS.windowId, M1_WINDOW_DEFAULT_WINDOW_ID);
  assert.equal(M1_FORMAL_WINDOW_RUN_DEFAULTS.windowId, 'm1-formal-window');
  assert.equal(M1_FORMAL_WINDOW_RUN_DEFAULTS.phaseTimeoutMs, M1_WINDOW_DEFAULT_PHASE_TIMEOUT_MS);
  assert.equal(M1_FORMAL_WINDOW_RUN_DEFAULTS.phaseTimeoutMs, 300000);
  assert.equal(M1_FORMAL_WINDOW_RUN_DEFAULTS.allowReportsWrite, false);

  assert.deepEqual([...M1_FORMAL_WINDOW_RUN_BOUND_DRIVERS], ['readOuterMeta']);
  assert.equal(M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS.length, 8);
  assert.equal(M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS.includes('readOuterMeta'), false);
  assert.deepEqual(
    [...M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS],
    M1_WINDOW_DRIVER_NAMES.filter((name) => name !== 'readOuterMeta'),
  );
  assert.deepEqual([...M1_FORMAL_WINDOW_RUN_IN_WINDOW_DRIVERS], [
    'runColdMountArm', 'runHudL1Arm', 'runBoxArm', 'runVsChromeArm',
    'runIrVsOldArm', 'runGlDrawArm', 'runScrollArm',
  ]);
  assert.equal(M1_FORMAL_WINDOW_RUN_IN_WINDOW_DRIVERS.includes('prepareWindow'), false);
  assert.equal(M1_FORMAL_WINDOW_RUN_IN_WINDOW_DRIVERS.includes('readOuterMeta'), false);
  assert.ok(M1_FORMAL_WINDOW_RUN_LOCK_STEPS.includes('drain'));
  assert.ok(M1_FORMAL_WINDOW_RUN_LOCK_STEPS.includes('release-lock-by-ownership-rename'));
  assert.equal(M1_WINDOW_PHASE_IDS.length, 12);
  assert.equal(M1_WINDOW_IN_WINDOW_PHASE_IDS.length, 7);

  assert.equal(M1_FORMAL_REQUIRED_OUTER_META_FIELDS.length, 27);
  assert.deepEqual([...M1_FORMAL_REQUIRED_OUTER_META_FIELDS], [...FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS]);
  assert.deepEqual([...M1_FORMAL_WINDOW_RUN.lockedOuterMetaFields], [...M1_FORMAL_REQUIRED_OUTER_META_FIELDS]);
  assert.equal(M1_FORMAL_REQUIRED_GATE_COUNT, 17);

  assert.ok(Object.isFrozen(M1_FORMAL_WINDOW_RUN));
  assert.ok(Object.isFrozen(M1_FORMAL_WINDOW_RUN_EXIT_CODES));
  assert.ok(Object.isFrozen(M1_FORMAL_WINDOW_RUN_DEFAULTS));
  assert.ok(Object.isFrozen(M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS));
  assert.ok(Object.isFrozen(M1_FORMAL_WINDOW_RUN.lockSteps));
  assert.equal(M1_FORMAL_WINDOW_RUN.lockDriver.defaults.drainPollMs, FORMAL_WINDOW_LOCK_DEFAULTS.drainPollMs);
  assert.equal(M1_FORMAL_WINDOW_RUN.lockDriver.exitCodes.DRAIN_TIMEOUT, FORMAL_WINDOW_LOCK_EXIT_CODES.DRAIN_TIMEOUT);
  assert.equal(M1_FORMAL_WINDOW_RUN.orchestrator.schemaVersion, M1_WINDOW_ORCHESTRATOR_SCHEMA_VERSION);
  assert.equal(M1_FORMAL_WINDOW_RUN.orchestrator.kind, M1_WINDOW_ORCHESTRATOR_KIND);
});

// ---------------------------------------------------------------------------
// 2. Dry-run default & zero side effects
// ---------------------------------------------------------------------------

test('m388: runner defaults to dry-run; throwing drivers/fs/probe/clock/outcome are never invoked (zero side effects)', async () => {
  let driverCalls = 0;
  let fsCalls = 0;
  let probeCalls = 0;
  let nowCalls = 0;
  let outcomeCalls = 0;
  const throwingDrivers = {};
  for (const name of M1_WINDOW_DRIVER_NAMES) {
    throwingDrivers[name] = () => {
      driverCalls += 1;
      throw new Error(`driver ${name} must never be called in dry-run`);
    };
  }
  const hostileFs = {};
  for (const method of ['existsSync', 'readFileSync', 'openSync', 'writeFileSync', 'writeSync', 'closeSync', 'renameSync', 'readdirSync']) {
    hostileFs[method] = () => {
      fsCalls += 1;
      throw new Error('dry-run must never touch fs');
    };
  }
  const options = {
    // dryRun omitted -> default dry-run
    windowId: 'win-dry-m388',
    drivers: throwingDrivers,
    teamDir: path.join(os.tmpdir(), 'm388-dry-never-touched'),
    lock: {
      fs: hostileFs,
      probeChrome: async () => {
        probeCalls += 1;
        throw new Error('dry-run must never probe chrome');
      },
      now: () => {
        nowCalls += 1;
        throw new Error('dry-run must never read the clock');
      },
      runProbes: async () => {
        probeCalls += 1;
        throw new Error('dry-run must never run probes');
      },
      probeBaseline: 100,
    },
    windowOutcome: () => {
      outcomeCalls += 1;
      throw new Error('dry-run must never invoke outcome');
    },
  };
  const result = await runM1FormalWindowRunner(options);

  assert.equal(driverCalls, 0, 'dry-run 不得调用任何驱动');
  assert.equal(fsCalls, 0, 'dry-run 不得触碰 fs');
  assert.equal(probeCalls, 0, 'dry-run 不得探测 chrome/探针');
  assert.equal(nowCalls, 0, 'dry-run 不得读时钟');
  assert.equal(outcomeCalls, 0, 'dry-run 不得调用 windowOutcome');

  assert.equal(result.dryRun, true);
  assert.equal(result.executed, false);
  assert.equal(result.stage, 'dry-run');
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.windowValid, false);
  assert.equal(result.formalPass, false);
  assert.equal(result.overallPass, false);
  assert.equal(result.exitCode, 0);
  assert.equal(result.windowId, 'win-dry-m388');
  assert.equal(result.lockProtocol, null);
  assert.equal(result.outerMeta, null);
  assert.equal(result.outerMetaVerification, null);
  assert.equal(result.orchestrator, null);
  assert.equal(result.bundle, null);
  assert.equal(result.report, null);
  assert.equal(result.verdict, null);
  assert.deepEqual(result.errors, []);
  assertDeepFrozen(result);

  const { plan } = result;
  assert.equal(plan.ok, true);
  assert.equal(plan.mode, 'dry-run');
  assert.equal(plan.dryRun, true);
  assert.equal(plan.ready, true);
  assert.equal(plan.windowId, 'win-dry-m388');
  assert.equal(plan.orchestrator.plan.mode, 'dry-run');
  assert.equal(plan.orchestrator.plan.ready, true);
  assert.equal(plan.orchestrator.phases.length, 12);
  assert.deepEqual([...plan.orchestrator.inWindowPhaseIds], [...M1_WINDOW_IN_WINDOW_PHASE_IDS]);
  assert.equal(plan.drivers.source, 'drivers');
  assert.equal(plan.drivers.ready, true);
  assert.deepEqual(plan.drivers.missing, []);
  assert.deepEqual([...plan.drivers.boundByRunner], ['readOuterMeta']);
  assert.equal(plan.drivers.callerProvided.prepareWindow, true);
  assert.equal(plan.drivers.callerProvided.readOuterMeta, true, 'caller 提供 readOuterMeta 仅记录；run 时仍被锁协议 outerMeta 覆盖');
  assert.deepEqual(plan.missing, { drivers: [], lock: [] });
  assert.equal(plan.lockProtocol.paths.explicit, true);
  assert.equal(plan.lockProtocol.paths.lockPath, path.join(options.teamDir, 'chrome.lock'));
  assert.equal(plan.lockProtocol.paths.slotsDir, path.join(options.teamDir, 'slots'));
  assert.equal(plan.lockProtocol.probeBaselineProvided, true);
  assert.equal(plan.lockProtocol.probeChromeProvided, true);
  assert.equal(plan.lockProtocol.lockDriverInjected, false);
  assert.equal(plan.guards.browserLaunchedByRunner, false);
  assert.equal(plan.guards.reportsWrite, false);
  assert.equal(plan.guards.actualTeamPathDefault, false);
  assert.equal(plan.guards.hardGateOverridesAccepted, false);
  assert.equal(plan.guards.signalPropagatedToWindowTask, true);
  assert.equal(plan.guards.lockReleasedOnFailureOrTimeout, true);
  assert.equal(plan.guards.outerMetaVerifiedByM369, true);
  assert.equal(plan.guards.readOuterMetaBoundByLockOuterMeta, true);
  assert.deepEqual(plan.flow.map((stage) => stage.stage), ['pre-lock-prep', 'lock-protocol', 'm1-orchestrator']);
  assert.equal(plan.flow[0].outsideLock, true);
  assert.deepEqual([...plan.flow[2].phases], [...M1_WINDOW_PHASE_IDS]);
  assert.deepEqual(plan.exitCodes, { PASS: 0, FAIL: 1, USAGE_ERROR: 2 });
  assert.equal(plan.orchestrator.plan.drivers.provided.readOuterMeta, true, 'plan 中 readOuterMeta 由 runner 绑定占位');
});

test('m388: explicit dryRun:true never invokes drivers; bare plan reports missing lock/driver inputs without errors; run mode preflight exits 2 with zero calls', async () => {
  const bare = buildM1FormalWindowRunPlan();
  assert.equal(bare.ok, true);
  assert.equal(bare.mode, 'dry-run');
  assert.equal(bare.ready, false);
  assert.equal(bare.errors.length, 0);
  assert.equal(bare.missing.drivers.length, 8);
  assert.deepEqual(bare.missing.lock.map((item) => item.id), ['lock-paths', 'probe-chrome', 'probe-baseline']);
  assert.equal(bare.lockProtocol.paths.explicit, false);
  assert.equal(bare.lockProtocol.paths.lockPath, null, '不得默认解析真实 .team/chrome.lock');
  assert.equal(bare.lockProtocol.paths.slotsDir, null);
  assertDeepFrozen(bare);

  let called = 0;
  const drivers = {};
  for (const name of M1_WINDOW_DRIVER_NAMES) {
    if (name === 'readOuterMeta') continue;
    drivers[name] = () => { called += 1; throw new Error('never'); };
  }
  const explicitDry = await runM1FormalWindowRunner({ dryRun: true, drivers, windowId: 'win-explicit-dry' });
  assert.equal(called, 0);
  assert.equal(explicitDry.dryRun, true);
  assert.equal(explicitDry.executed, false);
  assert.equal(explicitDry.ok, true);
  assert.equal(explicitDry.exitCode, 0);
  assert.equal(explicitDry.windowId, 'win-explicit-dry');
  assert.equal(explicitDry.plan.mode, 'dry-run');
  assert.equal(explicitDry.plan.ready, false);
  assert.equal(explicitDry.plan.drivers.source, 'drivers');
  assert.equal(explicitDry.plan.drivers.callerProvided.readOuterMeta, false, 'caller 未提供 readOuterMeta，由 runner 绑定');
});

test('m388: run mode preflight fails with exit 2 before calling any driver/fs/probe/clock when lock config is missing (no real .team default)', async () => {
  let driverCalls = 0;
  let fsCalls = 0;
  let probeCalls = 0;
  let nowCalls = 0;
  const drivers = {};
  for (const name of M1_WINDOW_DRIVER_NAMES) {
    drivers[name] = () => {
      driverCalls += 1;
      throw new Error('preflight must not invoke drivers');
    };
  }
  const hostileFs = {};
  for (const method of ['existsSync', 'readFileSync', 'openSync', 'writeFileSync', 'writeSync', 'closeSync', 'renameSync', 'readdirSync']) {
    hostileFs[method] = () => {
      fsCalls += 1;
      throw new Error('preflight must not touch fs');
    };
  }
  const result = await runM1FormalWindowRunner({
    dryRun: false,
    drivers,
    lock: {
      fs: hostileFs,
      probeChrome: async () => {
        probeCalls += 1;
        throw new Error('preflight must not probe');
      },
      now: () => {
        nowCalls += 1;
        throw new Error('preflight must not read clock');
      },
      probeBaseline: 100,
    },
  });
  assert.equal(driverCalls, 0);
  assert.equal(fsCalls, 0);
  assert.equal(probeCalls, 0);
  assert.equal(nowCalls, 0);
  assertFailClosed(result, 'missing lock config', {
    stage: 'preflight',
    exitCode: 2,
    codes: ['missing-lock-config'],
  });
  assert.equal(result.executed, false);
  assert.equal(result.preLockPrep, false);
  assert.equal(result.lockProtocol, null);
  assert.equal(result.plan.mode, 'execute');
  assert.equal(result.plan.lockProtocol.paths.explicit, false);
  assert.equal(result.plan.lockProtocol.paths.lockPath, null);
  assert.equal(result.errors.filter((e) => e.code === 'missing-lock-config').length, 1);

  // lockPath alone (no slotsDir) is still not explicit-enough config.
  const partial = await runM1FormalWindowRunner({
    dryRun: false,
    drivers,
    lockPath: path.join(os.tmpdir(), 'm388-partial', 'chrome.lock'),
    lock: { probeChrome: async () => 0, probeBaseline: 100 },
  });
  assert.equal(driverCalls, 0);
  assertFailClosed(partial, 'lockPath without slotsDir', { stage: 'preflight', exitCode: 2, codes: ['missing-lock-config'] });
  assert.equal(partial.plan.lockProtocol.paths.explicit, false);
});

// ---------------------------------------------------------------------------
// 3. Plan option/driver validation
// ---------------------------------------------------------------------------

test('m388: plan accepts lockPath+slotsDir and driverDeps (M373 factory) without invoking anything; missing drivers are listed', () => {
  const tmp = path.join(os.tmpdir(), 'm388-plan-paths');
  const lockPath = path.join(tmp, 'chrome.lock');
  const slotsDir = path.join(tmp, 'slots');
  const { drivers, calls } = makeTrackedDrivers();
  const plan = buildM1FormalWindowRunPlan({
    windowId: 'win-plan',
    drivers,
    lockPath,
    slotsDir,
    lock: { probeChrome: () => 0, probeBaseline: 100 },
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.ready, true);
  assert.equal(calls.length, 0);
  assert.equal(plan.lockProtocol.paths.explicit, true);
  assert.equal(plan.lockProtocol.paths.lockPath, path.resolve(lockPath));
  assert.equal(plan.lockProtocol.paths.slotsDir, path.resolve(slotsDir));
  assert.equal(plan.lockProtocol.paths.teamDir, path.resolve(tmp));
  assert.deepEqual(plan.missing, { drivers: [], lock: [] });

  const depsPlan = buildM1FormalWindowRunPlan({
    driverDeps: makeRunnerDeps(),
    teamDir: tmp,
    lock: { probeChrome: () => 0, probeBaseline: 100 },
  });
  assert.equal(depsPlan.ok, true, JSON.stringify(depsPlan.errors));
  assert.equal(depsPlan.ready, true);
  assert.equal(depsPlan.drivers.source, 'driverDeps');
  assert.equal(depsPlan.drivers.callerProvided.prepareWindow, true);
  assert.equal(depsPlan.drivers.callerProvided.readOuterMeta, false, 'driverDeps 不提供 outerMeta；readOuterMeta 由 runner 绑定');
  assert.deepEqual(depsPlan.missing.drivers, []);
  assert.equal(depsPlan.orchestrator.plan.ready, true);

  // missing one driver is listed (no error in dry-run plan; ready=false).
  const partialDrivers = { ...drivers };
  delete partialDrivers.runScrollArm;
  const partialPlan = buildM1FormalWindowRunPlan({
    drivers: partialDrivers,
    teamDir: tmp,
    lock: { probeChrome: () => 0, probeBaseline: 100 },
  });
  assert.equal(partialPlan.ok, true);
  assert.equal(partialPlan.ready, false);
  assert.deepEqual(partialPlan.missing.drivers, ['runScrollArm']);
  assert.equal(partialPlan.drivers.ready, false);
  assert.equal(partialPlan.orchestrator.plan.ready, false);
});

test('m388: plan rejects forbidden threshold/window/outerMeta options, unknown options, malformed drivers/driverDeps/lock options fail-closed', async () => {
  const { drivers } = makeTrackedDrivers();
  const baseLock = { probeChrome: () => 0, probeBaseline: 100 };

  for (const key of ['thresholds', 'thresholdsOverride', 'windowPolicy', 'policy', 'maxLoadPct', 'minSampleCounts', 'outerMeta', 'windowValid']) {
    const plan = buildM1FormalWindowRunPlan({ [key]: {}, drivers, lock: baseLock });
    assert.equal(plan.ok, false, key);
    const codes = plan.errors.map((e) => e.code);
    assert.ok(codes.includes('threshold-override-rejected'), `${key}: ${JSON.stringify(plan.errors)}`);
  }
  for (const [overrides, expectedCode] of [
    [{ unknownOption: 1 }, 'unexpected-option'],
    [{ dryRun: 'yes' }, 'invalid-option'],
    [{ windowId: '' }, 'invalid-option'],
    [{ windowId: 42 }, 'invalid-option'],
    [{ phaseTimeoutMs: 0 }, 'invalid-option'],
    [{ phaseTimeoutMs: 1.5 }, 'invalid-option'],
    [{ generatedAt: 'not-a-date' }, 'invalid-option'],
    [{ windowOutcome: 42 }, 'invalid-option'],
    [{ windowOutcome: [] }, 'invalid-option'],
    [{ lockDriver: 'nope' }, 'invalid-option'],
    [{ drivers: [], lock: baseLock }, 'invalid-option'],
    [{ drivers: { ...drivers, unknownDriver: async () => ({}) }, lock: baseLock }, 'unexpected-driver'],
    [{ drivers: { ...drivers, runBoxArm: 'not-a-function' }, lock: baseLock }, 'invalid-driver'],
    [{ drivers, driverDeps: {}, lock: baseLock }, 'duplicate-driver-source'],
    [{ driverDeps: { ...makeRunnerDeps(), outerMeta: makeGreenOuterMeta() } }, 'driver-deps-outer-meta-forbidden'],
    [{ driverDeps: { ...makeRunnerDeps(), outerMetaPath: 'x.json' } }, 'driver-deps-outer-meta-forbidden'],
    [{ driverDeps: { ...makeRunnerDeps(), outerMetaReadFile: () => '' } }, 'driver-deps-outer-meta-forbidden'],
    [{ driverDeps: { unknown: {} } }, 'invalid-driver-deps'],
    [{ driverDeps: { thresholds: {} } }, 'invalid-driver-deps'],
    [{ drivers, lock: { ...baseLock, runInWindow: async () => ({}) } }, 'lock-option-forbidden'],
    [{ drivers, lock: { ...baseLock, windowId: 'other' } }, 'lock-option-forbidden'],
    [{ drivers, lock: { ...baseLock, thresholds: {} } }, 'threshold-override-rejected'],
    [{ drivers, lock: { ...baseLock, outerMeta: {} } }, 'lock-option-forbidden'],
    [{ drivers, lock: { ...baseLock, unknownKnob: 1 } }, 'unexpected-lock-option'],
    [{ drivers, lock: { ...baseLock, probeChrome: 'nope' } }, 'invalid-option'],
    [{ drivers, lock: { ...baseLock, runProbes: 'nope' } }, 'invalid-option'],
    [{ drivers, lock: { ...baseLock, probeAggregate: 'bogus' } }, 'invalid-option'],
    [{ drivers, lock: { ...baseLock, fs: {} } }, 'invalid-lock-fs'],
    [{ drivers, lock: { ...baseLock, probeBaseline: -1 } }, 'invalid-probe-baseline'],
    [{ drivers, lock: { ...baseLock, probeBaseline: 'x' } }, 'invalid-probe-baseline'],
    [{ drivers, lock: { ...baseLock, token: 42 } }, 'invalid-option'],
    [{ drivers, lock: { ...baseLock, inWindowTimeoutMs: -5 } }, 'invalid-option'],
    [{ drivers, lock: { ...baseLock, probeChrome: () => 0 }, teamDir: '', lockPath: null }, 'invalid-option'],
    [{ drivers, lock: { ...baseLock, teamDir: '/tmp/a' }, teamDir: '/tmp/b' }, 'duplicate-option'],
  ]) {
    const plan = buildM1FormalWindowRunPlan(overrides);
    assert.equal(plan.ok, false, JSON.stringify(overrides));
    const codes = plan.errors.map((e) => e.code);
    assert.ok(codes.includes(expectedCode), `期望 ${expectedCode}，实际 ${JSON.stringify(plan.errors.map((e) => [e.code, e.path, e.message]))}`);
  }

  // plan never invokes drivers even when option validation fails.
  let invoked = 0;
  const throwing = {};
  for (const name of M1_WINDOW_DRIVER_NAMES) throwing[name] = () => { invoked += 1; throw new Error('never'); };
  const bad = buildM1FormalWindowRunPlan({ drivers: throwing, thresholds: {} });
  assert.equal(bad.ok, false);
  assert.equal(invoked, 0);

  // non-plain options return a structured dry-run result with exit 2 (never throw).
  for (const badOptions of [null, [], 'opts', 42, new Map()]) {
    const result = await runM1FormalWindowRunner(badOptions);
    assert.equal(result.dryRun, true);
    assert.equal(result.exitCode, 2);
    assert.equal(result.ok, false);
    assert.ok(collectCodes(result).has('invalid-options'));
    assertDeepFrozen(result);
  }
});

// ---------------------------------------------------------------------------
// 4. Full green synthetic path (real M378 + M369 + M347 + producer + evaluator)
// ---------------------------------------------------------------------------

test('m388: 全绿合成路径经真实 M378+M369+M347+M1 producer+evaluator（明确非实测）+ 27 字段 outerMeta 过校验', async (t) => {
  const fixture = makeRunFixture(t, { prefix: 'm388-green-' });
  const {
    team, clock, spyFs, fsCalls, lock, tracked, options,
  } = fixture;
  const probePhases = [];
  const probeCalls = [];
  lock.probeChrome = async (ctx) => {
    probeCalls.push(ctx && ctx.phase);
    return 0;
  };
  lock.runProbes = async (phase) => {
    probePhases.push(phase);
    return 100;
  };
  const optionKeysBefore = Object.keys(options).sort();
  const lockKeysBefore = Object.keys(lock).sort();
  const driverRefsBefore = Object.entries(options.drivers);
  const outcomeBefore = JSON.stringify(options.windowOutcome);

  const result = await runM1FormalWindowRunner(options);

  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.dryRun, false);
  assert.equal(result.executed, true);
  assert.equal(result.stage, 'completed');
  assert.equal(result.windowValid, true);
  assert.equal(result.formalPass, true, JSON.stringify(result.verdict ? result.verdict.rejectedReasons : result.errors));
  assert.equal(result.overallPass, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.windowId, 'win-m388');
  assert.equal(result.generatedAt, FIXED_GENERATED_AT);
  assert.equal(result.preLockPrep, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assertDeepFrozen(result);

  // Caller options/drivers/lock/outcome were not mutated.
  assert.deepEqual(Object.keys(options).sort(), optionKeysBefore);
  assert.deepEqual(Object.keys(lock).sort(), lockKeysBefore);
  assert.equal('runInWindow' in lock, false, 'runner 不得把 runInWindow 写回调用方 lock 对象');
  assert.equal('windowId' in lock, false);
  for (const [name, fn] of driverRefsBefore) assert.equal(options.drivers[name], fn, name);
  assert.equal(JSON.stringify(options.windowOutcome), outcomeBefore);

  // Each driver invoked exactly once: prepareWindow pre-lock, seven arms inside lock.
  assert.deepEqual(
    tracked.calls.map((call) => call.name),
    M1_WINDOW_DRIVER_NAMES.slice(0, 8),
    'prepareWindow + 7 窗内臂各调用一次（readOuterMeta 由 runner 绑定，不得调用调用方版本）',
  );
  for (const call of tracked.calls) {
    assert.equal(call.phaseId, M1_WINDOW_DRIVER_PHASE_MAP[call.name], call.name);
    assert.equal(call.timeoutMs, 300000, call.name);
    assert.equal(call.frozen, true, call.name);
    assert.deepEqual(call.ctxKeys, ['inWindow', 'phaseId', 'timeoutMs', 'windowId'], call.name);
    assert.equal(call.inWindow, call.name !== 'prepareWindow', call.name);
  }
  assert.equal(tracked.calls[0].name, 'prepareWindow');
  assert.equal(tracked.calls.filter((call) => call.inWindow === true).length, 7);

  // Lock protocol evidence: lock present during every arm, absent during prep;
  // created with wx once, released by ownership rename once, never unlinked.
  assert.deepEqual(probePhases, ['preLock', 'preWindow', 'postWindow']);
  assert.equal(fsCalls.openSync.length, 1, '只允许一次原子建锁 openSync');
  assert.equal(fsCalls.openSync[0].flags, 'wx');
  assert.equal(fsCalls.openSync[0].path, team.lockPath);
  assert.equal(fsCalls.writeFileSync.length, 1, 'runner 只写锁文件一次，不得写其他文件');
  assert.equal(fsCalls.renameSync.length, 1);
  assert.equal(fsCalls.unlinkSync, 0);
  assert.equal(fsCalls.rmSync, 0);
  assert.equal(fs.existsSync(team.lockPath), false, '锁必须已释放');
  const released = releasedFiles(team.teamDir);
  assert.equal(released.length, 1);
  assert.equal(fsCalls.renameSync[0][0], team.lockPath);
  assert.equal(fsCalls.renameSync[0][1], path.join(team.teamDir, released[0]));
  const releasedContent = fs.readFileSync(path.join(team.teamDir, released[0]), 'utf8');
  assert.match(releasedContent, /owner=m388-test/);
  assert.match(releasedContent, /task=M388/);
  assert.match(releasedContent, /pid=4321/);
  assert.match(releasedContent, new RegExp(`token=${TOKEN}`));
  assert.ok(clock.sleeps.length >= 1, 'drain 连续干净轮次之间必须等待（虚拟时钟）');

  // Lock protocol summary + 27-field outerMeta verified by M369.
  assert.equal(result.lockProtocol.ok, true);
  assert.equal(result.lockProtocol.windowValid, true);
  assert.equal(result.lockProtocol.aborted, null);
  assert.equal(result.lockProtocol.drain.ok, true);
  assert.equal(result.lockProtocol.drain.drainTimedOut, false);
  assert.equal(result.lockProtocol.release.released, true);
  assert.equal(result.lockProtocol.release.code, 'RELEASED');
  assert.equal(result.lockProtocol.release.lockExistsAfterRelease, false);
  assert.equal(result.lockProtocol.release.mode, 'rename');
  assert.equal(result.lockProtocol.inWindow.ran, true);
  assert.equal(result.lockProtocol.inWindow.timedOut, false);
  assert.equal(result.lockProtocol.inWindow.threw, false);
  assert.equal(result.lockProtocol.inWindow.exitCode, 0);

  const meta = result.outerMeta;
  for (const field of M1_FORMAL_REQUIRED_OUTER_META_FIELDS) {
    assert.equal(Object.prototype.hasOwnProperty.call(meta, field), true, `outerMeta 缺 27 字段之一：${field}`);
  }
  assert.equal(meta.windowValid, true);
  assert.equal(meta.exclusiveWindow, true);
  assert.deepEqual(meta.windowValidFailedChecks, []);
  assert.equal(meta.drainTimedOut, false);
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
  assert.equal(meta.scriptExitCode, 0);
  assert.equal(meta.pageErrorsTotal, 0);
  assert.equal(meta.contextsOpenAtEnd, 0);
  assert.equal(meta.openContextsAfterClose, 0);
  assert.equal(meta.contextLeakMax, 0);
  assert.equal(meta.contextTrackingValid, true);
  assert.equal(meta.probesPass, true);
  assert.equal(meta.preLockProbeRequired, true);
  assert.equal(meta.allLoadsOk, true);
  assert.equal(meta.maxLoadPctObserved, 14);
  assert.equal(meta.functionalPass, true);
  assert.deepEqual(meta.sampleCounts, { ...SYNTHETIC_SAMPLE_COUNTS });
  assert.equal(meta.releasedPath, path.join(team.teamDir, released[0]));

  // Independent verifyM1WindowOuterMeta summary.
  const verify = result.outerMetaVerification;
  assert.equal(verify.ok, true, JSON.stringify(verify.errors));
  assert.equal(verify.windowValid, true);
  assert.equal(verify.exclusiveWindow, true);
  assert.equal(verify.structureOk, true);
  assert.deepEqual(verify.failedChecks, []);
  assert.deepEqual(verify.errors, []);
  assert.deepEqual(verify.errors, []);

  // M369 12 phases ran on captured artifacts + real outerMeta.
  assert.equal(result.orchestrator.ok, true);
  assert.equal(result.orchestrator.schemaVersion, M1_WINDOW_ORCHESTRATOR_SCHEMA_VERSION);
  assert.equal(result.orchestrator.kind, M1_WINDOW_ORCHESTRATOR_KIND);
  assert.equal(result.orchestrator.executed, true);
  assert.equal(result.orchestrator.windowId, 'win-m388');
  assert.equal(result.orchestrator.generatedAt, FIXED_GENERATED_AT);
  assert.equal(result.orchestrator.state.status, 'passed');
  assert.equal(result.orchestrator.state.passedCount, 12);
  assert.equal(result.orchestrator.state.failedCount, 0);
  assert.equal(result.orchestrator.state.blockedCount, 0);
  assert.equal(result.orchestrator.phases.length, 12);
  assert.ok(result.orchestrator.phases.every((phase) => phase.status === 'passed' && phase.failure === null));
  assert.deepEqual(result.orchestrator.phases.map((phase) => phase.id), [...M1_WINDOW_PHASE_IDS]);
  assert.deepEqual(result.orchestrator.verdictCrossCheck, {
    performed: true,
    match: true,
    producerFormalPass: true,
    evaluatorFormalPass: true,
  });
  assert.equal(result.orchestrator.outerMetaVerification.ok, true);
  assert.equal(result.orchestrator.outerMetaVerification.structureOk, true);

  // Bundle / report / verdict identity; synthetic non-measured disclaimer retained.
  assert.equal(result.bundle.schemaVersion, 'audit-m1-measurement-bundle/1');
  assert.equal('outerMeta' in result.bundle, false, 'outerMeta 必须由 producer 单独传入');
  assert.equal(result.bundle.disclosure.golden.goldenKind, 'official-golden');
  assert.equal(result.bundle.disclosure.glCounting.threeExcluded, true);
  assert.equal(result.bundle.vsChrome.ink, 0.1);
  assert.equal(result.bundle.box.maxBoxDelta, 0.25);
  assert.equal(result.report.schemaVersion, 'audit-m1-formal-gate-report/1');
  assert.equal(result.report.kind, 'audit-m1-formal-gate-report');
  assert.equal(result.report.milestone, 'M1');
  assert.equal(result.report.generatedAt, FIXED_GENERATED_AT);
  assert.equal(result.report.windowValid, true);
  assert.equal(result.report.exclusiveWindow, true);
  assert.deepEqual(result.report.outerMeta, meta);
  assert.equal(JSON.stringify(result.report.outerMeta), JSON.stringify(meta), '报告 outerMeta 必须与锁协议 outerMeta 逐键一致');
  assert.deepEqual(result.report.evidenceLayers.measured, [SYNTHETIC_DISCLAIMER], '证据分层必须保留合成声明（非实测）');
  assert.equal(result.verdict.verdictSchemaVersion, 'audit-m1-formal-gate-verdict/1');
  assert.equal(result.verdict.formalPass, true);
  assert.equal(result.verdict.accepted, true);
  assert.equal(result.verdict.gates.length, M1_FORMAL_REQUIRED_GATE_COUNT);
  assert.equal(result.verdict.summary.totalCount, 17);
  assert.equal(result.verdict.summary.passedCount, 17);
  assert.equal(result.verdict.summary.failedCount, 0);
  assert.equal(result.verdict.summary.windowEvidenceSource, 'outerMeta-verified');
  assert.equal(result.verdict.summary.goldenKind, 'official-golden');
  assert.equal(result.verdict.summary.goldenProvenance, 'official-chrome');
  assert.deepEqual(result.verdict.rejectedReasons, []);

  // The independent verifyM1WindowOuterMeta agrees with M369's own phase-8 summary.
  assert.equal(verify.ok, result.orchestrator.outerMetaVerification.ok);
  assert.equal(verify.windowValid, result.orchestrator.outerMetaVerification.windowValid);
  assert.equal(verify.exclusiveWindow, result.orchestrator.outerMetaVerification.exclusiveWindow);
  assert.equal(verify.structureOk, result.orchestrator.outerMetaVerification.structureOk);

  // Sanity: direct re-verification with the real M369 verifier passes too.
  const direct = verifyM1WindowOuterMeta(meta);
  assert.equal(direct.ok, true, JSON.stringify(direct.errors));
  assert.equal(direct.windowValid, true);
  assert.equal(spyFs.existsSync(team.lockPath), false);
});

test('m388: 诚实 REJECT——超硬门指标照实进入 bundle/report/verdict，流程完成但 formalPass=false 且 exit 1', async (t) => {
  const deps = makeRunnerDeps();
  deps.vsChrome.officialGolden.perDprMetrics[1].ink = 0.9;
  deps.vsChrome.officialGolden.perDprMetrics[2].ink = 0.9;
  const fixture = makeRunFixture(t, { prefix: 'm388-reject-', deps });
  const result = await runM1FormalWindowRunner(fixture.options);

  assert.equal(result.stage, 'completed');
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.windowValid, true);
  assert.equal(result.formalPass, false);
  assert.equal(result.overallPass, false);
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.errors, []);
  assert.equal(result.orchestrator.ok, true);
  assert.equal(result.orchestrator.state.status, 'passed');
  assert.equal(result.orchestrator.state.passedCount, 12);
  assert.equal(result.bundle.vsChrome.ink, 0.9, '超硬门数值照实输出，不钳制/洗绿');
  assert.equal(result.report.vsChrome.ink, 0.9);
  assert.equal(result.verdict.formalPass, false);
  assert.equal(result.verdict.accepted, false);
  assert.equal(result.verdict.summary.totalCount, 17);
  assert.equal(result.verdict.summary.passedCount, 16);
  assert.equal(result.verdict.summary.failedCount, 1);
  assert.ok(result.verdict.rejectedReasons.some((reason) => reason.code === 'gate-failed'));
  assert.deepEqual(result.verdictCrossCheck, {
    performed: true,
    match: true,
    producerFormalPass: false,
    evaluatorFormalPass: false,
  });
  assert.deepEqual(result.report.evidenceLayers.measured, [SYNTHETIC_DISCLAIMER]);
  assert.equal(fs.existsSync(fixture.team.lockPath), false, 'REJECT 也必须释放锁');
  assert.equal(releasedFiles(fixture.team.teamDir).length, 1);
  assertDeepFrozen(result);
});

// ---------------------------------------------------------------------------
// 5. Lock-protocol failures: drain dirty / lock conflict
// ---------------------------------------------------------------------------

test('m388: dirty drain (foreign chrome) times out fail-closed, never creates a lock, never runs window arms', async (t) => {
  const fixture = makeRunFixture(t, {
    prefix: 'm388-drain-chrome-',
    lockOverrides: {
      probeChrome: async () => 1,
      drainMaxMs: 20000,
      drainPollMs: 10000,
      drainMaxRounds: 10,
    },
  });
  const result = await runM1FormalWindowRunner(fixture.options);

  assertFailClosed(result, 'dirty drain chrome', {
    stage: 'lock-protocol',
    exitCode: 1,
    codes: ['drain-timeout'],
  });
  assert.equal(result.executed, true);
  assert.equal(result.preLockPrep, true);
  assert.deepEqual(fixture.tracked.calls.map((call) => call.name), ['prepareWindow'], '锁未建立时不得调用任何窗内臂');
  assert.equal(fixture.fsCalls.openSync.length, 0, 'drain 不干净时绝不尝试建锁');
  assert.equal(fixture.fsCalls.renameSync.length, 0);
  assert.equal(fixture.fsCalls.writeFileSync.length, 0);
  assert.equal(fs.existsSync(fixture.team.lockPath), false);
  assert.deepEqual(releasedFiles(fixture.team.teamDir), []);
  assert.equal(fixture.clock.sleeps.length, 2, '排空轮询使用虚拟时钟等待，而非真实等待');
  assert.equal(result.lockProtocol.aborted, 'drain-timeout');
  assert.equal(result.lockProtocol.ok, false);
  assert.equal(result.lockProtocol.windowValid, false);
  assert.equal(result.lockProtocol.drain.ran, true);
  assert.equal(result.lockProtocol.drain.ok, false);
  assert.equal(result.lockProtocol.drain.code, 'DRAIN_TIMEOUT');
  assert.equal(result.lockProtocol.drain.drainTimedOut, true);
  assert.equal(result.lockProtocol.release.code, 'NOT_ATTEMPTED');
  assert.equal(result.lockProtocol.release.released, false);
  assert.equal(result.outerMeta.drainTimedOut, true);
  assert.equal(result.outerMeta.lockCreatedByWrapper, false);
  assert.equal(result.outerMeta.lockReleased, false);
  assert.equal(result.outerMeta.lockCreateCode, null);
  assert.equal(result.outerMetaVerification.ok, false);
  assert.equal(result.orchestrator, null, '窗口无效时不得调用 M369 装配/裁决');
});

test('m388: dirty drain (active foreign slot file) leaves the slot untouched, never creates a lock, fail-closed', async (t) => {
  const fixture = makeRunFixture(t, {
    prefix: 'm388-drain-slot-',
    lockOverrides: {
      drainMaxMs: 20000,
      drainPollMs: 10000,
      drainMaxRounds: 10,
    },
  });
  const foreignSlot = path.join(fixture.team.slotsDir, 'slot-other-agent.lock');
  fs.writeFileSync(foreignSlot, 'owner=other-agent; task=other\n', 'utf8');
  const result = await runM1FormalWindowRunner(fixture.options);

  assertFailClosed(result, 'dirty drain slot', {
    stage: 'lock-protocol',
    exitCode: 1,
    codes: ['drain-timeout'],
  });
  assert.deepEqual(fixture.tracked.calls.map((call) => call.name), ['prepareWindow']);
  assert.equal(fixture.fsCalls.openSync.length, 0);
  assert.equal(fs.existsSync(fixture.team.lockPath), false);
  assert.equal(fs.existsSync(foreignSlot), true, 'driver/runner 不得删除或改名他人 slot');
  assert.equal(fs.readFileSync(foreignSlot, 'utf8'), 'owner=other-agent; task=other\n');
  assert.equal(result.lockProtocol.release.code, 'NOT_ATTEMPTED');
  assert.equal(result.outerMeta.drainTimedOut, true);
  assert.equal(result.outerMeta.slotsBeforeLock, null, 'drain 未干净时不得继续统计建锁前 slots');
  assert.equal(result.outerMeta.lockCreatedByWrapper, false);
});

test('m388: concurrent lock (wx EEXIST) never touches the foreign lock and reports structured lock-exists', async (t) => {
  const team = makeTempTeam(t, 'm388-lock-exists-');
  const clock = makeVirtualClock();
  const foreignContent = 'owner=intruder; task=other; pid=999; token=foreign-token; start=1; startIso=1970-01-01T00:00:00.000Z; quiet=1; slotsBeforeLock=0; chromeBeforeLock=0\n';
  fs.writeFileSync(team.lockPath, foreignContent, 'utf8');
  let hideLock = true;
  const { fs: baseFs, calls: fsCalls } = makeSpyFs();
  const spyFs = {
    ...baseFs,
    existsSync: (target, ...rest) => {
      if (target === team.lockPath && hideLock) return false;
      return baseFs.existsSync(target, ...rest);
    },
    openSync: (target, flags, ...rest) => {
      fsCalls.openSync.push({ path: target, flags });
      if (target === team.lockPath && flags === 'wx') hideLock = false;
      return fs.openSync(target, flags, ...rest);
    },
  };
  const lock = makeLockOptions({ clock, spyFs });
  const tracked = makeTrackedDrivers({});
  const result = await runM1FormalWindowRunner({
    dryRun: false,
    windowId: 'win-m388-lock-exists',
    generatedAt: FIXED_GENERATED_AT,
    teamDir: team.teamDir,
    drivers: tracked.drivers,
    lock,
    windowOutcome: makeSuccessOutcome(),
  });

  assertFailClosed(result, 'lock exists', {
    stage: 'lock-protocol',
    exitCode: 1,
    codes: ['lock-exists'],
  });
  assert.deepEqual(tracked.calls.map((call) => call.name), ['prepareWindow'], '外来锁冲突时不得调用窗内臂');
  assert.equal(fsCalls.openSync.length, 1);
  assert.equal(fsCalls.openSync[0].flags, 'wx');
  assert.equal(fsCalls.renameSync.length, 0, '不得改名/释放外来锁');
  assert.equal(fsCalls.writeFileSync.length, 0, '不得覆盖外来锁');
  assert.equal(fsCalls.unlinkSync, 0);
  assert.equal(fs.readFileSync(team.lockPath, 'utf8'), foreignContent, '外来 chrome.lock 内容必须原样保留');
  assert.deepEqual(releasedFiles(team.teamDir), []);
  assert.equal(result.lockProtocol.aborted, 'lock-exists');
  assert.equal(result.lockProtocol.release.code, 'NOT_ATTEMPTED');
  assert.equal(result.outerMeta.lockCreateCode, 'LOCK_EXISTS');
  assert.equal(result.outerMeta.lockCreatedByWrapper, false);
  assert.equal(result.outerMeta.foreignLockDetected, true);
  assert.equal(result.outerMeta.lockExistsAfterRelease, true);
  assert.equal(result.outerMetaVerification.ok, false);
  assert.equal(result.orchestrator, null);
});

// ---------------------------------------------------------------------------
// 6. In-window failures: throw / invalid output / timeout / ctx.signal
// ---------------------------------------------------------------------------

test('m388: in-window driver throw fails closed, skips later arms, still releases lock by ownership rename', async (t) => {
  let outcomeCalls = 0;
  const probePhases = [];
  const fixture = makeRunFixture(t, {
    prefix: 'm388-arm-throw-',
    wrap: {
      runGlDrawArm: async () => {
        const error = new Error('synthetic gl-draw boom');
        error.code = 'synthetic-gl-boom';
        throw error;
      },
    },
    optionOverrides: {
      windowOutcome: () => {
        outcomeCalls += 1;
        return makeSuccessOutcome();
      },
    },
  });
  fixture.lock.runProbes = async (phase) => {
    probePhases.push(phase);
    return 100;
  };
  const result = await runM1FormalWindowRunner(fixture.options);

  assertFailClosed(result, 'in-window throw', {
    stage: 'lock-protocol',
    exitCode: 1,
    codes: ['in-window-error', 'in-window-driver-threw'],
  });
  assert.equal(outcomeCalls, 0, '臂失败后不得继续收集 windowOutcome');
  assert.deepEqual(
    fixture.tracked.calls.map((call) => call.name),
    ['prepareWindow', 'runColdMountArm', 'runHudL1Arm', 'runBoxArm', 'runVsChromeArm', 'runIrVsOldArm', 'runGlDrawArm'],
    '失败臂之后的驱动不得再调用',
  );
  const failureEntry = result.errors.find((e) => e.code === 'in-window-driver-threw');
  assert.equal(failureEntry.phase, 'gl-draw');
  assert.equal(failureEntry.driver, 'runGlDrawArm');
  assert.equal(failureEntry.driverCode, 'synthetic-gl-boom');
  assert.match(failureEntry.message, /synthetic gl-draw boom/);
  assert.equal(result.lockProtocol.aborted, 'in-window-error');
  assert.equal(result.lockProtocol.abortedMessage, 'synthetic gl-draw boom');
  assert.equal(result.lockProtocol.inWindow.ran, true);
  assert.equal(result.lockProtocol.inWindow.threw, true);
  assert.equal(result.lockProtocol.inWindow.timedOut, false);
  assert.equal(result.lockProtocol.release.released, true);
  assert.equal(result.lockProtocol.release.code, 'RELEASED');
  assert.equal(result.lockProtocol.release.lockExistsAfterRelease, false);
  assert.deepEqual(probePhases, ['preLock', 'preWindow', 'postWindow'], 'M378 尾部探针仍执行');
  assert.equal(fs.existsSync(fixture.team.lockPath), false, '窗内失败后必须释放锁');
  assert.equal(releasedFiles(fixture.team.teamDir).length, 1);
  assert.equal(fixture.fsCalls.renameSync.length, 1);
  assert.equal(fixture.fsCalls.unlinkSync, 0);
  assert.equal(result.outerMeta.lockCreatedByWrapper, true);
  assert.equal(result.outerMeta.lockReleased, true);
  assert.equal(result.outerMeta.lockExistsAfterRelease, false);
  assert.equal(result.outerMeta.scriptExitCode, 1);
  assert.equal(result.outerMeta.windowValid, false);
  assert.equal(result.outerMetaVerification.ok, false);
  assert.equal(result.orchestrator, null);
});

test('m388: 变异表——严格快照拒绝窗内驱动的 NaN/循环/getter/undefined 输出，且锁仍释放', async (t) => {
  const cases = [
    {
      label: 'NaN in coldMount',
      driver: 'runColdMountArm',
      phase: 'cold-mount',
      make: async () => ({ frameMs: { max: NaN, samples: [1] }, rowT: 1, wallToSettled: 1, syncMs: 1 }),
      detailCode: 'invalid-number',
    },
    {
      label: 'cyclic hudL1',
      driver: 'runHudL1Arm',
      phase: 'hud-l1',
      make: async () => {
        const value = { kernelStep: 0 };
        value.self = value;
        return value;
      },
      detailCode: 'cyclic-input',
    },
    {
      label: 'throwing getter box arm',
      driver: 'runBoxArm',
      phase: 'box',
      make: async () => {
        const value = {};
        Object.defineProperty(value, 'source', { enumerable: true, get() { throw new Error('getter boom'); } });
        return value;
      },
      detailCode: 'unreadable-field',
    },
    {
      label: 'undefined scroll output',
      driver: 'runScrollArm',
      phase: 'scroll',
      make: async () => undefined,
      detailCode: 'invalid-type',
    },
  ];
  for (const testCase of cases) {
    const fixture = makeRunFixture(t, {
      prefix: 'm388-bad-output-',
      wrap: { [testCase.driver]: testCase.make },
    });
    const result = await runM1FormalWindowRunner(fixture.options);
    assertFailClosed(result, testCase.label, {
      stage: 'lock-protocol',
      exitCode: 1,
      codes: ['in-window-error', 'in-window-driver-invalid-output'],
    });
    const entry = result.errors.find((e) => e.code === 'in-window-driver-invalid-output');
    assert.equal(entry.phase, testCase.phase, testCase.label);
    assert.equal(entry.driver, testCase.driver, testCase.label);
    assert.ok(Array.isArray(entry.details.errors) && entry.details.errors.length > 0, testCase.label);
    assert.ok(entry.details.errors.some((e) => e.code === testCase.detailCode), `${testCase.label}: ${JSON.stringify(entry.details.errors)}`);
    const calledNames = fixture.tracked.calls.map((call) => call.name);
    assert.equal(calledNames[calledNames.length - 1], testCase.driver, `${testCase.label}: 后续驱动不得调用`);
    assert.equal(fs.existsSync(fixture.team.lockPath), false, `${testCase.label}: 锁必须释放`);
    assert.equal(releasedFiles(fixture.team.teamDir).length, 1, testCase.label);
    assert.equal(result.lockProtocol.release.released, true, testCase.label);
    assert.equal(result.outerMeta.lockReleased, true, testCase.label);
    assert.equal(result.orchestrator, null, testCase.label);
  }
});

test('m388: windowOutcome omitted leaves outerMeta fields null (never fabricates 0) and fails closed with lock released', async (t) => {
  const fixture = makeRunFixture(t, { prefix: 'm388-no-outcome-', includeOutcome: false });
  const result = await runM1FormalWindowRunner(fixture.options);

  assertFailClosed(result, 'outcome omitted', {
    stage: 'lock-protocol',
    exitCode: 1,
    codes: ['lock-protocol-window-invalid', 'outer-meta-window-invalid', 'outer-meta-field-invalid'],
  });
  assert.equal(result.outerMeta.pageErrorsTotal, null, '缺 pageErrors 不得伪造 0');
  assert.equal(result.outerMeta.scriptExitCode, null, '缺 exitCode 不得由 runner 注入 ok:true/0');
  assert.equal(result.outerMeta.contextsOpenAtEnd, null);
  assert.equal(result.outerMeta.openContextsAfterClose, null);
  assert.equal(result.outerMeta.contextLeakMax, null);
  assert.equal(result.outerMeta.contextTrackingValid, null);
  assert.equal(result.outerMeta.functionalPass, null);
  assert.equal(result.outerMeta.sampleCounts, null);
  assert.equal(result.outerMeta.windowValid, false);
  assert.equal(result.outerMeta.lockCreatedByWrapper, true);
  assert.equal(result.outerMeta.lockReleased, true);
  assert.equal(result.outerMeta.lockExistsAfterRelease, false);
  assert.equal(result.lockProtocol.release.released, true);
  assert.equal(fs.existsSync(fixture.team.lockPath), false);
  assert.equal(releasedFiles(fixture.team.teamDir).length, 1);
  assert.equal(result.outerMetaVerification.ok, false);
  assert.equal(result.orchestrator, null, '窗口不自洽时不得进入 M369 装配/裁决');
  assert.deepEqual(fixture.tracked.calls.map((call) => call.name), M1_WINDOW_DRIVER_NAMES.slice(0, 8));
});

test('m388: windowOutcome 函数收到锁 ctx 与只读产物（addLoadSample 生效），抛错/非法结构 fail-closed 且锁释放', async (t) => {
  // A. function outcome receives lock ctx + frozen artifacts; addLoadSample flows into outerMeta
  {
    let seen = null;
    let fixture;
    fixture = makeRunFixture(t, {
      prefix: 'm388-outcome-fn-',
      includeOutcome: false,
      optionOverrides: {
        windowOutcome: (lockCtx, info) => {
          seen = {
            infoFrozen: Object.isFrozen(info),
            artifactsFrozen: Object.isFrozen(info.artifacts),
            armOrder: [...info.armOrder],
            coldMax: info.artifacts.coldMount.frameMs.max,
            boxSource: info.artifacts.boxArm.source,
            lockPath: lockCtx.lockPath,
            signalAborted: lockCtx.signal ? lockCtx.signal.aborted : null,
            lockExistsDuringOutcome: fs.existsSync(fixture.team.lockPath),
            addLoadSampleType: typeof lockCtx.addLoadSample,
          };
          lockCtx.addLoadSample(22);
          return {
            exitCode: 0,
            pageErrorsTotal: 0,
            contextsOpenAtEnd: 0,
            openContextsAfterClose: 0,
            contextLeakMax: 0,
            contextTrackingValid: true,
            functionalPass: true,
            sampleCounts: { ...SYNTHETIC_SAMPLE_COUNTS },
          };
        },
      },
    });
    const result = await runM1FormalWindowRunner(fixture.options);
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(result.stage, 'completed');
    assert.equal(result.formalPass, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.outerMeta.loadSamples.length, 1);
    assert.equal(result.outerMeta.loadSamples[0], 22);
    assert.equal(result.outerMeta.maxLoadPctObserved, 22);
    assert.equal(result.outerMeta.allLoadsOk, true);
    assert.deepEqual(result.outerMeta.sampleCounts, { ...SYNTHETIC_SAMPLE_COUNTS });
    assert.equal(seen.infoFrozen, true);
    assert.equal(seen.artifactsFrozen, true);
    assert.deepEqual(seen.armOrder, [...M1_FORMAL_WINDOW_RUN_IN_WINDOW_DRIVERS]);
    assert.equal(seen.coldMax, 18.25);
    assert.equal(seen.boxSource, 'chrome-dom-boxes');
    assert.equal(seen.lockPath, fixture.team.lockPath);
    assert.equal(seen.signalAborted, false);
    assert.equal(seen.lockExistsDuringOutcome, true, 'windowOutcome 必须在持锁期间执行');
    assert.equal(seen.addLoadSampleType, 'function');
    assert.equal(fs.existsSync(fixture.team.lockPath), false);
    assert.equal(releasedFiles(fixture.team.teamDir).length, 1);
  }
  // B. outcome function throws -> window-outcome-threw, in-window-error, lock released
  {
    const fixture = makeRunFixture(t, {
      prefix: 'm388-outcome-throw-',
      includeOutcome: false,
      optionOverrides: {
        windowOutcome: () => {
          const error = new Error('synthetic outcome boom');
          error.code = 'outcome-boom-code';
          throw error;
        },
      },
    });
    const result = await runM1FormalWindowRunner(fixture.options);
    assertFailClosed(result, 'outcome throw', {
      stage: 'lock-protocol',
      exitCode: 1,
      codes: ['in-window-error', 'window-outcome-threw'],
    });
    const entry = result.errors.find((e) => e.code === 'window-outcome-threw');
    assert.equal(entry.phase, 'window-outcome');
    assert.equal(entry.driverCode, 'outcome-boom-code');
    assert.match(entry.message, /synthetic outcome boom/);
    assert.equal(result.lockProtocol.inWindow.threw, true);
    assert.equal(fs.existsSync(fixture.team.lockPath), false);
    assert.equal(releasedFiles(fixture.team.teamDir).length, 1);
    assert.equal(result.outerMeta.lockReleased, true);
    assert.equal(result.orchestrator, null);
  }
  // C. invalid outcome structures (NaN / cyclic) -> window-outcome-invalid, lock released
  const cyclicOutcome = makeSuccessOutcome();
  cyclicOutcome.self = cyclicOutcome;
  const invalidOutcomes = [
    ['NaN outcome', makeSuccessOutcome({ pageErrorsTotal: NaN }), 'invalid-number'],
    ['cyclic outcome', cyclicOutcome, 'cyclic-input'],
    ['throwing getter outcome', (() => {
      const value = {};
      Object.defineProperty(value, 'exitCode', { enumerable: true, get() { throw new Error('outcome getter boom'); } });
      return value;
    })(), 'unreadable-field'],
  ];
  for (const [label, invalidOutcome, detailCode] of invalidOutcomes) {
    const fixture = makeRunFixture(t, {
      prefix: 'm388-outcome-bad-',
      optionOverrides: { windowOutcome: invalidOutcome },
    });
    const result = await runM1FormalWindowRunner(fixture.options);
    assertFailClosed(result, label, {
      stage: 'lock-protocol',
      exitCode: 1,
      codes: ['in-window-error', 'window-outcome-invalid'],
    });
    const entry = result.errors.find((e) => e.code === 'window-outcome-invalid');
    assert.equal(entry.phase, 'window-outcome');
    assert.ok(entry.details.errors.some((e) => e.code === detailCode), `${label}: ${JSON.stringify(entry.details.errors)}`);
    assert.equal(fs.existsSync(fixture.team.lockPath), false, `${label}: 锁必须释放`);
    assert.equal(releasedFiles(fixture.team.teamDir).length, 1, label);
    assert.equal(result.outerMeta.lockReleased, true, label);
    assert.equal(result.orchestrator, null, label);
  }
});

test('m388: M378 in-window timeout aborts ctx.signal, fails closed with in-window-timeout + window-signal-aborted, releases lock', async (t) => {
  let outcomeCalls = 0;
  const fixture = makeRunFixture(t, {
    prefix: 'm388-m378-timeout-',
    wrap: {
      runHudL1Arm: async () => new Promise(() => {}),
    },
    lockOverrides: { inWindowTimeoutMs: 30 },
    includeOutcome: false,
    optionOverrides: {
      windowOutcome: () => {
        outcomeCalls += 1;
        return makeSuccessOutcome();
      },
    },
  });
  const result = await runM1FormalWindowRunner(fixture.options);

  assertFailClosed(result, 'M378 in-window timeout', {
    stage: 'lock-protocol',
    exitCode: 1,
    codes: ['in-window-timeout', 'window-signal-aborted'],
  });
  assert.equal(outcomeCalls, 0, '超时后不得继续收集 windowOutcome');
  assert.deepEqual(
    fixture.tracked.calls.map((call) => call.name),
    ['prepareWindow', 'runColdMountArm', 'runHudL1Arm'],
    '超时后不得再调度后续臂',
  );
  assert.equal(result.lockProtocol.aborted, 'in-window-timeout');
  assert.equal(result.lockProtocol.inWindow.ran, true);
  assert.equal(result.lockProtocol.inWindow.timedOut, true);
  assert.equal(result.lockProtocol.release.released, true);
  assert.equal(result.lockProtocol.release.lockExistsAfterRelease, false);
  assert.equal(fs.existsSync(fixture.team.lockPath), false, '超时后必须释放锁');
  assert.equal(releasedFiles(fixture.team.teamDir).length, 1);
  assert.equal(fixture.fsCalls.unlinkSync, 0);
  assert.equal(result.outerMeta.lockCreatedByWrapper, true);
  assert.equal(result.outerMeta.lockReleased, true);
  assert.equal(result.outerMeta.lockExistsAfterRelease, false);
  assert.equal(result.outerMeta.windowValid, false);
  assert.equal(result.outerMeta.scriptExitCode, 124);
  assert.equal(result.orchestrator, null);
  assert.equal(result.outerMetaVerification.ok, false);
});

test('m388: per-phase timeout in window fails closed with in-window-driver-timeout, skips later arms, releases lock', async (t) => {
  let outcomeCalls = 0;
  const fixture = makeRunFixture(t, {
    prefix: 'm388-phase-timeout-',
    wrap: {
      runHudL1Arm: async () => new Promise(() => {}),
    },
    optionOverrides: {
      phaseTimeoutMs: 25,
      windowOutcome: () => {
        outcomeCalls += 1;
        return makeSuccessOutcome();
      },
    },
  });
  const result = await runM1FormalWindowRunner(fixture.options);

  assertFailClosed(result, 'phase timeout', {
    stage: 'lock-protocol',
    exitCode: 1,
    codes: ['in-window-error', 'in-window-driver-timeout'],
  });
  assert.equal(outcomeCalls, 0);
  assert.deepEqual(
    fixture.tracked.calls.map((call) => call.name),
    ['prepareWindow', 'runColdMountArm', 'runHudL1Arm'],
  );
  const entry = result.errors.find((e) => e.code === 'in-window-driver-timeout');
  assert.equal(entry.phase, 'hud-l1');
  assert.equal(entry.driver, 'runHudL1Arm');
  assert.equal(entry.timeoutMs, 25);
  assert.equal(result.lockProtocol.aborted, 'in-window-error');
  assert.equal(result.lockProtocol.inWindow.threw, true);
  assert.equal(result.lockProtocol.release.released, true);
  assert.equal(result.lockProtocol.release.lockExistsAfterRelease, false);
  assert.equal(fs.existsSync(fixture.team.lockPath), false);
  assert.equal(releasedFiles(fixture.team.teamDir).length, 1);
  assert.equal(result.outerMeta.lockReleased, true);
  assert.equal(result.outerMeta.windowValid, false);
  assert.equal(result.orchestrator, null);
});

test('m388: 窗内任务直接响应 ctx.signal——注入锁驱动在臂挂起时 abort，任务以 window-signal-aborted 拒绝并停止调度', async (t) => {
  let entered = false;
  let rejection = null;
  let taskSettled = false;
  const fixture = makeRunFixture(t, {
    prefix: 'm388-signal-',
    wrap: {
      runHudL1Arm: async () => {
        entered = true;
        return new Promise(() => {});
      },
    },
  });
  const injectedLockDriver = async (lockDriverOptions) => {
    const controller = new AbortController();
    const ctx = Object.freeze({
      signal: controller.signal,
      lockPath: '/tmp/m388-injected/chrome.lock',
      addLoadSample: () => {},
    });
    const task = lockDriverOptions.runInWindow(ctx).then(
      () => { taskSettled = true; },
      (error) => {
        rejection = error;
        taskSettled = true;
      },
    );
    for (let i = 0; i < 100 && !entered; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    controller.abort();
    await task;
    return makeInjectedLockResult({ windowValid: false }, {
      ok: false,
      windowValid: false,
      aborted: 'in-window-error',
      abortedMessage: 'signal observed by injected lock driver',
      inWindow: {
        ran: true, timedOut: false, threw: true, error: 'signal observed by injected lock driver', exitCode: 1, durationMs: 1,
      },
    });
  };
  fixture.options.lockDriver = injectedLockDriver;
  const result = await runM1FormalWindowRunner(fixture.options);

  assert.equal(entered, true, '窗内臂应已启动');
  assert.equal(taskSettled, true, 'ctx.signal abort 后窗内任务必须结算');
  assert.ok(rejection instanceof Error, '窗内任务必须以 Error 拒绝');
  assert.equal(rejection.code, 'window-signal-aborted');
  assertFailClosed(result, 'signal response', {
    stage: 'lock-protocol',
    exitCode: 1,
    codes: ['in-window-error', 'window-signal-aborted'],
  });
  assert.deepEqual(
    fixture.tracked.calls.map((call) => call.name),
    ['prepareWindow', 'runColdMountArm', 'runHudL1Arm'],
    'abort 后不得再调度 box/vsChrome/irVsOld/glDraw/scroll',
  );
  assert.equal(fixture.fsCalls.openSync.length, 0, '注入锁驱动未触碰真实 fs');
  assert.equal(fs.existsSync(fixture.team.lockPath), false);
});

// ---------------------------------------------------------------------------
// 7. outerMeta invalid / lock driver malformed / verification independence
// ---------------------------------------------------------------------------

test('m388: postWindow 探针漂移使 outerMeta 无效——fail-closed、不调用 M369 装配/裁决、锁已释放', async (t) => {
  const probePhases = [];
  const fixture = makeRunFixture(t, {
    prefix: 'm388-postprobe-',
    lockOverrides: {
      runProbes: async (phase) => {
        probePhases.push(phase);
        return phase === 'postWindow' ? 140 : 100;
      },
    },
  });
  const result = await runM1FormalWindowRunner(fixture.options);

  assertFailClosed(result, 'postWindow probe drift', {
    stage: 'lock-protocol',
    exitCode: 1,
    codes: ['lock-protocol-window-invalid', 'outer-meta-window-invalid'],
  });
  assert.deepEqual(probePhases, ['preLock', 'preWindow', 'postWindow']);
  assert.deepEqual(fixture.tracked.calls.map((call) => call.name), M1_WINDOW_DRIVER_NAMES.slice(0, 8));
  assert.equal(result.lockProtocol.aborted, null, 'postWindow 漂移不是 abort，而是 windowValid=false');
  assert.equal(result.lockProtocol.release.released, true);
  assert.equal(result.lockProtocol.release.lockExistsAfterRelease, false);
  assert.equal(fs.existsSync(fixture.team.lockPath), false);
  assert.equal(releasedFiles(fixture.team.teamDir).length, 1);
  assert.equal(result.outerMeta.probesPass, false);
  assert.equal(result.outerMeta.windowValid, false);
  assert.equal(result.outerMeta.lockReleased, true);
  assert.equal(result.outerMetaVerification.ok, false);
  assert.ok(
    result.outerMetaVerification.failedChecks.includes('postWindowProbeWithin25Pct')
      || result.outerMetaVerification.failedChecks.includes('probesPass'),
    JSON.stringify(result.outerMetaVerification.failedChecks),
  );
  assert.equal(result.orchestrator, null, 'outerMeta 无效时不得调用 M369 装配/裁决');
  assert.equal(fixture.fsCalls.writeFileSync.length, 1);
});

test('m388: 非零 in-window exitCode 照实落入 outerMeta（不洗绿）且 outerMeta 复核失败、锁释放', async (t) => {
  const fixture = makeRunFixture(t, {
    prefix: 'm388-exitcode-',
    outcome: makeSuccessOutcome({ exitCode: 3 }),
  });
  const result = await runM1FormalWindowRunner(fixture.options);

  assertFailClosed(result, 'nonzero exit code', {
    stage: 'lock-protocol',
    exitCode: 1,
    codes: ['lock-protocol-window-invalid', 'outer-meta-window-invalid'],
  });
  assert.equal(result.outerMeta.scriptExitCode, 3, '脚本退出码必须照实记录，不钳制为 0');
  assert.equal(result.outerMeta.functionalPass, true);
  assert.equal(result.outerMeta.windowValid, false);
  assert.equal(result.outerMeta.lockReleased, true);
  assert.equal(result.outerMeta.lockExistsAfterRelease, false);
  assert.equal(fs.existsSync(fixture.team.lockPath), false);
  assert.equal(releasedFiles(fixture.team.teamDir).length, 1);
  assert.equal(result.outerMetaVerification.ok, false);
  assert.equal(result.orchestrator, null);
  assert.deepEqual(fixture.tracked.calls.map((call) => call.name), M1_WINDOW_DRIVER_NAMES.slice(0, 8));
});

test('m388: 变异表——runner 独立 verifyM1WindowOuterMeta + 释放证据核对；注入锁驱动自报 ok/windowValid 也不得洗绿', async (t) => {
  const green = makeGreenOuterMeta();
  const releasedSummary = {
    released: true,
    code: 'RELEASED',
    lockExistsAfterRelease: false,
    foreignLock: false,
    releasedPath: null,
    mode: 'rename',
  };
  const missingFieldOuterMeta = makeGreenOuterMeta();
  delete missingFieldOuterMeta.preLockProbeRequired;
  const releaseMissing = makeInjectedLockResult(green, {
    release: {
      released: false, code: 'RENAME_FAILED', lockExistsAfterRelease: true, foreignLock: false, releasedPath: null, mode: 'rename',
    },
  });
  const cyclicMeta = makeGreenOuterMeta();
  cyclicMeta.self = cyclicMeta;
  const cases = [
    {
      label: 'tampered preChromeCount self-report conflict',
      lockResult: makeInjectedLockResult(makeGreenOuterMeta({ preChromeCount: 2 })),
      expectedStage: 'outer-meta',
      expectedCodes: ['outer-meta-self-report-conflict', 'outer-meta-window-invalid'],
      expectedVerifyOk: false,
    },
    {
      label: 'windowValid=false self claim conflicts',
      lockResult: makeInjectedLockResult(makeGreenOuterMeta({ windowValid: false })),
      expectedStage: 'outer-meta',
      expectedCodes: ['outer-meta-window-claim-invalid', 'outer-meta-window-declaration-conflict'],
      expectedVerifyOk: false,
    },
    {
      label: 'missing 27-field member',
      lockResult: makeInjectedLockResult(missingFieldOuterMeta),
      expectedStage: 'outer-meta',
      expectedCodes: ['outer-meta-field-missing'],
      expectedVerifyOk: false,
    },
    {
      label: 'cycle in outerMeta',
      lockResult: makeInjectedLockResult(cyclicMeta),
      expectedStage: 'outer-meta',
      expectedCodes: ['outer-meta-invalid'],
      expectedVerifyOk: null,
    },
    {
      label: 'outerMeta is a string',
      lockResult: makeInjectedLockResult('not-an-object'),
      expectedStage: 'outer-meta',
      expectedCodes: ['outer-meta-invalid'],
      expectedVerifyOk: null,
    },
    {
      label: 'locked claimed valid but release did not happen',
      lockResult: releaseMissing,
      expectedStage: 'lock-protocol',
      expectedCodes: ['lock-not-released'],
      expectedVerifyOk: true,
    },
    {
      label: 'release foreignLock true with green outerMeta',
      lockResult: makeInjectedLockResult(green, { release: { ...releasedSummary, foreignLock: true, released: false, lockExistsAfterRelease: true } }),
      expectedStage: 'lock-protocol',
      expectedCodes: ['foreign-lock-detected', 'lock-not-released'],
      expectedVerifyOk: true,
    },
    {
      label: 'lock driver ok=false while outerMeta green',
      lockResult: makeInjectedLockResult(green, { ok: false }),
      expectedStage: 'lock-protocol',
      expectedCodes: ['lock-protocol-window-invalid'],
      expectedVerifyOk: true,
    },
    {
      label: 'lock driver windowValid=false while outerMeta green',
      lockResult: makeInjectedLockResult(green, { windowValid: false }),
      expectedStage: 'lock-protocol',
      expectedCodes: ['lock-protocol-window-invalid'],
      expectedVerifyOk: true,
    },
    {
      label: 'lock driver aborted non-null while outerMeta green',
      lockResult: makeInjectedLockResult(green, { aborted: 'in-window-error', abortedMessage: 'injected abort' }),
      expectedStage: 'lock-protocol',
      expectedCodes: ['in-window-error'],
      expectedVerifyOk: true,
    },
    {
      label: 'lock driver returns null',
      lockResult: null,
      expectedStage: 'lock-protocol',
      expectedCodes: ['lock-driver-invalid-result'],
      expectedVerifyOk: null,
    },
    {
      label: 'lock driver throws',
      throwLockDriver: true,
      expectedStage: 'lock-protocol',
      expectedCodes: ['lock-driver-threw'],
      expectedVerifyOk: null,
    },
    {
      label: 'claims valid window without invoking runInWindow artifacts',
      lockResult: makeInjectedLockResult(green),
      expectedStage: 'orchestrator',
      expectedCodes: ['missing-window-artifacts'],
      expectedVerifyOk: true,
    },
  ];

  for (const testCase of cases) {
    const fixture = makeRunFixture(t, { prefix: 'm388-injected-' });
    if (testCase.throwLockDriver) {
      fixture.options.lockDriver = async () => {
        throw new Error('injected lock driver boom');
      };
    } else {
      fixture.options.lockDriver = async () => testCase.lockResult;
    }
    const result = await runM1FormalWindowRunner(fixture.options);
    assertFailClosed(result, testCase.label, {
      stage: testCase.expectedStage,
      exitCode: 1,
      codes: testCase.expectedCodes,
    });
    assert.equal(result.orchestrator, null, testCase.label);
    if (testCase.expectedVerifyOk !== null) {
      assert.ok(result.outerMetaVerification !== null, `${testCase.label}: 应产出 outerMetaVerification`);
      assert.equal(result.outerMetaVerification.ok, testCase.expectedVerifyOk, `${testCase.label}: verify.ok`);
    }
    assert.equal(fixture.tracked.calls.length, 1, `${testCase.label}: 仅 prepareWindow 在锁外运行；注入锁驱动未调用窗内臂`);
    assert.equal(fixture.tracked.calls[0].name, 'prepareWindow', testCase.label);
    assert.equal(fixture.fsCalls.openSync.length, 0, `${testCase.label}: 注入锁驱动路径不触碰真实锁文件`);
    assert.equal(fs.existsSync(fixture.team.lockPath), false, testCase.label);
  }

  // Missing outerMeta on an otherwise well-formed lock result.
  {
    const fixture = makeRunFixture(t, { prefix: 'm388-missing-meta-' });
    fixture.options.lockDriver = async () => {
      const result = makeInjectedLockResult(null);
      delete result.outerMeta;
      return result;
    };
    const result = await runM1FormalWindowRunner(fixture.options);
    assertFailClosed(result, 'missing outerMeta', {
      stage: 'outer-meta',
      exitCode: 1,
      codes: ['outer-meta-invalid'],
    });
    assert.equal(result.outerMeta, null);
    assert.equal(result.outerMetaVerification, null);
    assert.equal(result.orchestrator, null);
    assert.equal(fixture.tracked.calls.length, 1);
  }
});

// ---------------------------------------------------------------------------
// 8. M369 replay validators + pre-lock-prep failure paths
// ---------------------------------------------------------------------------

test('m388: M369 12 阶段真实校验窗内捕获产物——语义非法臂/预锁 prep 在装配前 fail-closed，锁已释放', async (t) => {
  // A. semantically invalid box arm passes strict JSON snapshot but M369 validator rejects at phase box
  {
    const fixture = makeRunFixture(t, {
      prefix: 'm388-bad-box-',
      wrap: {
        runBoxArm: async () => ({
          source: 'synthetic-not-chrome',
          environment: makeFormalEnvManifest(),
          perDpr: {
            1: { maxBoxDelta: 0.25, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0 },
            2: { maxBoxDelta: 0.25, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0 },
          },
        }),
      },
    });
    const result = await runM1FormalWindowRunner(fixture.options);
    assertFailClosed(result, 'bad box arm', {
      stage: 'orchestrator',
      exitCode: 1,
      codes: ['box-source-invalid'],
    });
    const entry = result.errors.find((e) => e.code === 'box-source-invalid');
    assert.equal(entry.phase, 'box');
    assert.equal(result.orchestrator.ok, false);
    assert.equal(result.orchestrator.state.status, 'failed');
    assert.equal(result.orchestrator.state.failedPhaseId, 'box');
    assert.equal(result.orchestrator.phases.find((p) => p.id === 'box').status, 'failed');
    for (const id of ['vs-chrome', 'ir-vs-old', 'gl-draw', 'scroll', 'outer-meta', 'bundle-assembly', 'producer', 'evaluator']) {
      assert.equal(result.orchestrator.phases.find((p) => p.id === id).status, 'blocked', id);
    }
    assert.equal(result.outerMetaVerification.ok, true, 'outerMeta 本身有效，但 M369 装配阶段拒绝');
    assert.equal(result.lockProtocol.release.released, true);
    assert.equal(fs.existsSync(fixture.team.lockPath), false);
    assert.equal(releasedFiles(fixture.team.teamDir).length, 1);
    assert.equal(result.outerMeta.lockReleased, true);
    assert.deepEqual(fixture.tracked.calls.map((call) => call.name), M1_WINDOW_DRIVER_NAMES.slice(0, 8), '每个臂只调用一次（重放不重新测量）');
  }
  // B. semantically invalid pre-lock-prep passes snapshot; lock runs, then M369 rejects phase pre-lock-prep
  {
    const fixture = makeRunFixture(t, {
      prefix: 'm388-bad-prep-',
      wrap: {
        prepareWindow: async () => ({
          manifest: { bad: true },
          environment: {},
          evidenceLayers: {},
          disclosure: {},
        }),
      },
    });
    const result = await runM1FormalWindowRunner(fixture.options);
    assertFailClosed(result, 'bad prep semantic', {
      stage: 'orchestrator',
      exitCode: 1,
      codes: ['pre-lock-prep-invalid-manifest'],
    });
    const entry = result.errors.find((e) => e.code === 'pre-lock-prep-invalid-manifest');
    assert.equal(entry.phase, 'pre-lock-prep');
    assert.equal(result.orchestrator.state.failedPhaseId, 'pre-lock-prep');
    assert.equal(result.orchestrator.phases.find((p) => p.id === 'pre-lock-prep').status, 'failed');
    for (const id of ['cold-mount', 'outer-meta', 'bundle-assembly', 'producer', 'evaluator']) {
      assert.equal(result.orchestrator.phases.find((p) => p.id === id).status, 'blocked', id);
    }
    assert.equal(result.lockProtocol.release.released, true);
    assert.equal(fs.existsSync(fixture.team.lockPath), false);
    assert.equal(releasedFiles(fixture.team.teamDir).length, 1);
    assert.equal(result.outerMetaVerification.ok, true);
  }
});

test('m388: pre-lock-prep 失败（抛错/非法输出/超时）发生在锁外：不探测/不建锁/不调用窗内臂', async (t) => {
  const cases = [
    {
      label: 'prepare throws with driver code',
      wrap: {
        prepareWindow: async () => {
          const error = new Error('synthetic prep boom');
          error.code = 'prep-boom-code';
          throw error;
        },
      },
      phaseTimeoutMs: 300000,
      expectedCode: 'driver-threw',
      expectedDriverCode: 'prep-boom-code',
    },
    {
      label: 'prepare returns NaN',
      wrap: { prepareWindow: async () => ({ manifest: { width: NaN } }) },
      phaseTimeoutMs: 300000,
      expectedCode: 'invalid-output',
      detailCode: 'invalid-number',
    },
    {
      label: 'prepare returns string',
      wrap: { prepareWindow: async () => 'not-an-object' },
      phaseTimeoutMs: 300000,
      expectedCode: 'invalid-output',
    },
    {
      label: 'prepare returns cyclic object',
      wrap: {
        prepareWindow: async () => {
          const value = { manifest: {} };
          value.self = value;
          return value;
        },
      },
      phaseTimeoutMs: 300000,
      expectedCode: 'invalid-output',
      detailCode: 'cyclic-input',
    },
    {
      label: 'prepare hangs past phase timeout',
      wrap: { prepareWindow: async () => new Promise(() => {}) },
      phaseTimeoutMs: 25,
      expectedCode: 'phase-timeout',
    },
  ];
  for (const testCase of cases) {
    const fixture = makeRunFixture(t, {
      prefix: 'm388-prep-fail-',
      wrap: testCase.wrap,
      optionOverrides: { phaseTimeoutMs: testCase.phaseTimeoutMs },
    });
    let probeCalls = 0;
    fixture.lock.probeChrome = async () => {
      probeCalls += 1;
      return 0;
    };
    const result = await runM1FormalWindowRunner(fixture.options);
    assertFailClosed(result, testCase.label, {
      stage: 'pre-lock-prep',
      exitCode: 1,
      codes: [testCase.expectedCode],
    });
    const entry = result.errors.find((e) => e.code === testCase.expectedCode);
    assert.equal(entry.phase, 'pre-lock-prep', testCase.label);
    assert.equal(entry.driver, 'prepareWindow', testCase.label);
    if (testCase.expectedDriverCode) assert.equal(entry.driverCode, testCase.expectedDriverCode, testCase.label);
    if (testCase.detailCode) {
      assert.ok(entry.details.errors.some((e) => e.code === testCase.detailCode), `${testCase.label}: ${JSON.stringify(entry.details.errors)}`);
    }
    assert.equal(result.executed, true, testCase.label);
    assert.equal(result.preLockPrep, true, testCase.label);
    assert.equal(result.lockProtocol, null, testCase.label);
    assert.equal(result.outerMeta, null, testCase.label);
    assert.equal(result.orchestrator, null, testCase.label);
    assert.equal(probeCalls, 0, `${testCase.label}: 锁外 prep 失败不得探测 chrome`);
    assert.equal(fixture.fsCalls.existsSync, 0, `${testCase.label}: 锁外 prep 失败不得触碰 fs`);
    assert.equal(fixture.fsCalls.openSync.length, 0, testCase.label);
    assert.equal(fixture.fsCalls.renameSync.length, 0, testCase.label);
    assert.equal(fixture.tracked.calls.length, 1, `${testCase.label}: 不得调用任何窗内臂`);
    assert.equal(fixture.tracked.calls[0].name, 'prepareWindow', testCase.label);
    assert.equal(fs.existsSync(fixture.team.lockPath), false, testCase.label);
    assert.deepEqual(releasedFiles(fixture.team.teamDir), [], testCase.label);
  }
});

// ---------------------------------------------------------------------------
// 9. driverDeps path, fresh copies / deep freeze / determinism
// ---------------------------------------------------------------------------

test('m388: driverDeps 路径经真实 createM1FormalWindowDrivers 端到端成功；outerMeta 注入企图 preflight 拒绝 exit 2', async (t) => {
  const team = makeTempTeam(t, 'm388-deps-e2e-');
  const clock = makeVirtualClock();
  const { fs: spyFs, calls: fsCalls } = makeSpyFs();
  const lock = makeLockOptions({ clock, spyFs });
  const result = await runM1FormalWindowRunner({
    dryRun: false,
    windowId: 'win-m388-deps',
    generatedAt: FIXED_GENERATED_AT,
    teamDir: team.teamDir,
    driverDeps: makeRunnerDeps(),
    lock,
    windowOutcome: makeSuccessOutcome(),
  });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.stage, 'completed');
  assert.equal(result.windowValid, true);
  assert.equal(result.formalPass, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.plan.drivers.source, 'driverDeps');
  assert.equal(result.plan.drivers.callerProvided.prepareWindow, true);
  assert.equal(result.plan.drivers.callerProvided.readOuterMeta, false);
  assert.equal(result.verdict.summary.passedCount, 17);
  assert.deepEqual(result.report.evidenceLayers.measured, [SYNTHETIC_DISCLAIMER]);
  assert.equal(fs.existsSync(team.lockPath), false);
  assert.equal(releasedFiles(team.teamDir).length, 1);
  assert.equal(fsCalls.renameSync.length, 1);
  assert.equal(fsCalls.unlinkSync, 0);

  // driverDeps with caller-supplied outerMeta is rejected at preflight (exit 2, zero side effects)
  let fsTouched = 0;
  const hostileFs = {};
  for (const method of ['existsSync', 'readFileSync', 'openSync', 'writeFileSync', 'writeSync', 'closeSync', 'renameSync', 'readdirSync']) {
    hostileFs[method] = () => {
      fsTouched += 1;
      throw new Error('preflight must not touch fs');
    };
  }
  const forbidden = await runM1FormalWindowRunner({
    dryRun: false,
    driverDeps: { ...makeRunnerDeps(), outerMeta: makeGreenOuterMeta() },
    teamDir: team.teamDir,
    lock: { fs: hostileFs, probeChrome: async () => 0, probeBaseline: 100 },
  });
  assertFailClosed(forbidden, 'driverDeps outerMeta forbidden', {
    stage: 'preflight',
    exitCode: 2,
    codes: ['driver-deps-outer-meta-forbidden'],
  });
  assert.equal(fsTouched, 0);
  assert.equal(forbidden.executed, false);
  assert.equal(fs.existsSync(team.lockPath), false);
});

test('m388: 调用方只提供 8 个 caller 驱动（无 readOuterMeta）时 runner 绑定锁协议 outerMeta 仍端到端成功', async (t) => {
  const fixture = makeRunFixture(t, { prefix: 'm388-8drivers-' });
  const eightDrivers = { ...fixture.drivers };
  delete eightDrivers.readOuterMeta;
  assert.equal(typeof eightDrivers.readOuterMeta, 'undefined');
  fixture.options.drivers = eightDrivers;
  const result = await runM1FormalWindowRunner(fixture.options);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.stage, 'completed');
  assert.equal(result.formalPass, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.plan.drivers.source, 'drivers');
  assert.equal(result.plan.drivers.callerProvided.readOuterMeta, false);
  assert.deepEqual(result.plan.drivers.boundByRunner, ['readOuterMeta']);
  assert.deepEqual(result.plan.missing.drivers, []);
  assert.deepEqual(result.plan.missing.lock, []);
  assert.deepEqual(result.report.outerMeta, result.outerMeta);
  assert.equal(fs.existsSync(fixture.team.lockPath), false);
  assert.equal(releasedFiles(fixture.team.teamDir).length, 1);
});

test('m388: 结果深冻结且不别名调用方对象；修改原始夹具不影响结果；两次运行产出独立副本', async (t) => {
  const fixtureA = makeRunFixture(t, { prefix: 'm388-freeze-a-' });
  const resultA = await runM1FormalWindowRunner(fixtureA.options);
  assert.equal(resultA.ok, true, JSON.stringify(resultA.errors));
  assertDeepFrozen(resultA);
  assert.throws(() => {
    resultA.bundle.vsChrome.ink = 99;
  }, TypeError, '冻结结果不得被修改');
  assert.throws(() => {
    resultA.outerMeta.sampleCounts['cold-deck'] = 999;
  }, TypeError);

  // Mutating the caller fixture after the run must not leak into the frozen result.
  fixtureA.options.windowOutcome.sampleCounts['cold-deck'] = 999;
  fixtureA.options.windowOutcome.loadSamples.push(77);
  assert.equal(resultA.outerMeta.sampleCounts['cold-deck'], 16);
  assert.deepEqual(resultA.outerMeta.loadSamples, [12.5, 14]);
  assert.equal(resultA.report.sampleCounts, undefined);
  assert.equal(resultA.report.outerMeta.sampleCounts['cold-deck'], 16);

  const fixtureB = makeRunFixture(t, { prefix: 'm388-freeze-b-' });
  const resultB = await runM1FormalWindowRunner(fixtureB.options);
  assert.equal(resultB.ok, true);
  assert.notEqual(resultA, resultB);
  assert.notEqual(resultA.outerMeta, resultB.outerMeta);
  assert.notEqual(resultA.bundle, resultB.bundle);
  assert.equal(JSON.stringify(resultA.bundle), JSON.stringify(resultB.bundle));
  assert.equal(JSON.stringify(resultA.verdict), JSON.stringify(resultB.verdict));
  assert.equal(JSON.stringify(resultA.outerMetaVerification), JSON.stringify(resultB.outerMetaVerification));
  assert.deepEqual(resultA.report.evidenceLayers, resultB.report.evidenceLayers);
  assert.deepEqual(resultA.report.disclosure, resultB.report.disclosure);
  assert.equal(resultA.report.windowValid, resultB.report.windowValid);
  assert.equal(resultA.verdict.formalPass, resultB.verdict.formalPass);
});

// ---------------------------------------------------------------------------
// 10. CLI: dry-run / help / usage errors / reports guard / path guards
// ---------------------------------------------------------------------------

test('m388: checkWritableTarget 路径守卫大小写不敏感（reports 段/audit reports 目录/覆盖输入/别名顺序）', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm388-guard-'));
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const auditDir = path.join(root, 'auditLike');

  for (const target of ['reports/a.json', 'Reports/A.JSON', 'out/REPORTS/x.json', 'a/b/RePoRtS/c.json']) {
    const check = checkWritableTarget(target, { cwd: root, allowReportsWrite: false, auditDir });
    assert.equal(check.ok, false, target);
    assert.equal(check.code, 'reports-write-refused', target);
  }
  const insideAuditReports = checkWritableTarget(path.join(auditDir, 'reports', 'x.json'), {
    cwd: root,
    allowReportsWrite: false,
    auditDir,
  });
  assert.equal(insideAuditReports.ok, false, 'audit/reports 目录内必须拒绝');
  assert.equal(insideAuditReports.code, 'reports-write-refused');

  const allowed = checkWritableTarget('Reports/A.JSON', { cwd: root, allowReportsWrite: true, auditDir });
  assert.equal(allowed.ok, true, '--allow-reports-write 才放行');
  assert.equal(allowed.resolved, path.resolve(root, 'Reports/A.JSON'));

  const normal = checkWritableTarget(path.join(root, 'out', 'summary.json'), { cwd: root, auditDir });
  assert.equal(normal.ok, true);

  // Overwrite-input guard: case-insensitive regardless of argument order/alias.
  const inputPath = path.join(root, 'drivers-module.mjs');
  const aliasUpper = inputPath.replace(/drivers-module\.mjs$/, 'DRIVERS-MODULE.MJS');
  for (const target of [inputPath, aliasUpper]) {
    const check = checkWritableTarget(target, { cwd: root, inputPaths: [inputPath], auditDir });
    assert.equal(check.ok, false, target);
    assert.equal(check.code, 'overwrite-input-refused', target);
  }
  const other = checkWritableTarget(path.join(root, 'other.json'), { cwd: root, inputPaths: [inputPath], auditDir });
  assert.equal(other.ok, true);
  assert.equal(checkWritableTarget('', { cwd: root, auditDir }).ok, false);
});

test('m388: CLI --help 与默认 dry-run 输出计划（零文件写入），参数/用法错误一律 exit 2', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'm388-cli-dry-'));
  t.after(() => {
    try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  // --help
  {
    const io = captureIo();
    const code = await runCli(['--help'], { ...io, cwd });
    assert.equal(code, 0);
    assert.ok(io.out().includes('usage: node tools/m1/formal-window-run.mjs'));
    assert.ok(io.out().includes('--allow-reports-write'));
    assert.ok(io.out().includes('退出码：0='));
    assert.equal(io.err(), '');
  }

  // default dry-run, no args: plan to stdout, no files written
  {
    const io = captureIo();
    const code = await runCli([], { ...io, cwd });
    assert.equal(code, 0);
    assert.equal(io.err().includes('result: dryRun=true stage=dry-run'), true, io.err());
    const parsed = parseJsonOutput(io.out());
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.executed, false);
    assert.equal(parsed.stage, 'dry-run');
    assert.equal(parsed.ok, true);
    assert.equal(parsed.exitCode, 0);
    assert.equal(parsed.formalPass, false);
    assert.equal(parsed.plan.mode, 'dry-run');
    assert.equal(parsed.plan.windowId, M1_WINDOW_DEFAULT_WINDOW_ID);
    assert.equal(parsed.plan.orchestrator.plan.mode, 'dry-run');
    assert.deepEqual(parsed.errors, []);
    assert.deepEqual(fs.readdirSync(cwd), [], 'dry-run 默认只写 stdout，不落盘');
  }

  // parse / usage errors
  for (const argv of [
    ['--unknown'],
    ['--run', '--dry-run'],
    ['--phase-timeout-ms', '0'],
    ['--phase-timeout-ms', 'abc'],
    ['--probe-baseline', '-3'],
    ['--in-window-timeout-ms', '-1'],
    ['--out'],
    ['--run', '--out', 'a.json', '--out', 'b.json'],
    ['--dry-run', '--report-out', 'r.json'],
    ['--dry-run', '--verdict-out', 'v.json'],
  ]) {
    const io = captureIo();
    const code = await runCli(argv, { ...io, cwd });
    assert.equal(code, 2, JSON.stringify(argv));
    assert.ok(io.err().length > 0, JSON.stringify(argv));
  }
  assert.deepEqual(fs.readdirSync(cwd), [], '用法错误不得写文件');

  // parseCliArgs sanity
  const parsedArgs = parseCliArgs([
    '--run', '--window-id', 'w', '--team-dir', '/tmp/x', '--probe-baseline', '100',
    '--phase-timeout-ms', '5000', '--in-window-timeout-ms', '0', '--allow-reports-write', '--out', '-',
  ]);
  assert.equal(parsedArgs.run, true);
  assert.equal(parsedArgs.dryRunFlag, false);
  assert.equal(parsedArgs.windowId, 'w');
  assert.equal(parsedArgs.teamDir, '/tmp/x');
  assert.equal(parsedArgs.probeBaseline, 100);
  assert.equal(parsedArgs.phaseTimeoutMs, 5000);
  assert.equal(parsedArgs.inWindowTimeoutMs, 0);
  assert.equal(parsedArgs.allowReportsWrite, true);
  assert.equal(parsedArgs.outPath, '-');

  // --run with no config: preflight exit 2 (structured result on stdout), nothing touched
  {
    const io = captureIo();
    const code = await runCli(['--run'], { ...io, cwd });
    assert.equal(code, 2);
    const parsed = parseJsonOutput(io.out());
    assert.equal(parsed.stage, 'preflight');
    assert.equal(parsed.dryRun, false);
    assert.equal(parsed.executed, false);
    assert.equal(parsed.exitCode, 2);
    assert.equal(parsed.ok, false);
    const codes = parsed.errors.map((e) => e.code);
    assert.ok(codes.includes('missing-driver'));
    assert.ok(codes.includes('missing-lock-config'));
    assert.ok(codes.includes('missing-probe-chrome'));
    assert.ok(codes.includes('missing-probe-baseline'));
    assert.ok(io.err().includes('result: dryRun=false stage=preflight'));
  }
});

test('m388: CLI reports/ 写入默认拒绝（大小写/嵌套/--out/--report-out/--verdict-out），--allow-reports-write 才放行', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'm388-cli-reports-'));
  t.after(() => {
    try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  // dry-run --out under reports/ refused (case-insensitive variants) and no file created
  for (const rel of ['reports/summary.json', 'Reports/SUMMARY.JSON', 'nested/REPORTS/out.json']) {
    const target = path.join(cwd, rel);
    const io = captureIo();
    const code = await runCli(['--out', target, '--generated-at', FIXED_GENERATED_AT], { ...io, cwd });
    assert.equal(code, 2, rel);
    assert.ok(io.err().includes('reports/'), io.err());
    assert.equal(fs.existsSync(target), false, rel);
    assert.equal(io.out(), '', rel);
  }
  assert.deepEqual(fs.readdirSync(cwd), [], '被拒绝的 reports 写入不得创建目录/文件');

  // with --allow-reports-write dry-run may write under the TEMP reports path
  {
    const target = path.join(cwd, 'reports', 'summary.json');
    const io = captureIo();
    const code = await runCli(['--out', target, '--generated-at', FIXED_GENERATED_AT, '--allow-reports-write'], { ...io, cwd });
    assert.equal(code, 0);
    assert.equal(fs.existsSync(target), true);
    assert.ok(path.resolve(target).startsWith(path.resolve(cwd)));
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.stage, 'dry-run');
    // stdout is empty when --out writes a file; summary still on stderr
    assert.equal(io.out(), '');
    assert.ok(io.err().includes('result: dryRun=true'));
  }
});

test('m388: CLI run 成功（注入 io）：stdout/--out/--report-out/--verdict-out 写入、reports 守卫在驱动前拦截、重复目标/覆盖输入拦截', async (t) => {
  // A. CLI run success with stdout result via injected io.drivers/lock/windowOutcome
  {
    const fixture = makeRunFixture(t, { prefix: 'm388-cli-run-' });
    const io = captureIo({
      cwd: fixture.team.root,
      lock: { ...fixture.lock },
      drivers: fixture.drivers,
      windowOutcome: fixture.options.windowOutcome,
    });
    const code = await runCli([
      '--run',
      '--team-dir', fixture.team.teamDir,
      '--probe-baseline', '100',
      '--generated-at', FIXED_GENERATED_AT,
      '--window-id', 'win-cli',
      '--out', '-',
    ], io);
    assert.equal(code, 0, io.err());
    assert.deepEqual(fixture.tracked.calls.map((call) => call.name), M1_WINDOW_DRIVER_NAMES.slice(0, 8));
    const parsed = parseJsonOutput(io.out());
    assert.equal(parsed.dryRun, false);
    assert.equal(parsed.executed, true);
    assert.equal(parsed.stage, 'completed');
    assert.equal(parsed.ok, true);
    assert.equal(parsed.windowValid, true);
    assert.equal(parsed.formalPass, true);
    assert.equal(parsed.exitCode, 0);
    assert.equal(parsed.windowId, 'win-cli');
    assert.equal(parsed.report.schemaVersion, 'audit-m1-formal-gate-report/1');
    assert.equal(parsed.verdict.formalPass, true);
    assert.deepEqual(parsed.report.evidenceLayers.measured, [SYNTHETIC_DISCLAIMER]);
    assert.equal(fs.existsSync(fixture.team.lockPath), false);
    assert.equal(releasedFiles(fixture.team.teamDir).length, 1);
    assert.ok(io.err().includes('result: dryRun=false stage=completed ok=true windowValid=true formalPass=true exit=0'), io.err());
  }

  // B. CLI run success writing summary + report + verdict to temp (non-reports) files
  {
    const fixture = makeRunFixture(t, { prefix: 'm388-cli-files-' });
    const outDir = path.join(fixture.team.root, 'artifacts');
    const summaryPath = path.join(outDir, 'summary.json');
    const reportPath = path.join(outDir, 'report.json');
    const verdictPath = path.join(outDir, 'verdict.json');
    const io = captureIo({
      cwd: fixture.team.root,
      lock: { ...fixture.lock },
      drivers: fixture.drivers,
      windowOutcome: fixture.options.windowOutcome,
    });
    const code = await runCli([
      '--run',
      '--team-dir', fixture.team.teamDir,
      '--probe-baseline', '100',
      '--generated-at', FIXED_GENERATED_AT,
      '--out', summaryPath,
      '--report-out', reportPath,
      '--verdict-out', verdictPath,
      '--task', 'M388-cli',
    ], io);
    assert.equal(code, 0, io.err());
    assert.equal(io.out(), '', '所有输出均为文件时 stdout 为空');
    const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    const verdict = JSON.parse(fs.readFileSync(verdictPath, 'utf8'));
    assert.equal(summary.stage, 'completed');
    assert.equal(summary.formalPass, true);
    assert.equal(report.schemaVersion, 'audit-m1-formal-gate-report/1');
    assert.equal(report.evidenceLayers.measured[0], SYNTHETIC_DISCLAIMER);
    assert.equal(verdict.verdictSchemaVersion, 'audit-m1-formal-gate-verdict/1');
    assert.equal(verdict.formalPass, true);
    assert.deepEqual(summary.report.outerMeta, report.outerMeta);
  }

  // C. reports guard intercepts BEFORE any driver/lock activity; --allow-reports-write lets it through
  {
    const fixture = makeRunFixture(t, { prefix: 'm388-cli-guard-' });
    const reportTarget = path.join(fixture.team.root, 'artifacts', 'REPORTS', 'report.json');
    const baseArgs = [
      '--run',
      '--team-dir', fixture.team.teamDir,
      '--probe-baseline', '100',
      '--generated-at', FIXED_GENERATED_AT,
      '--report-out', reportTarget,
    ];
    const ioDenied = captureIo({
      cwd: fixture.team.root,
      lock: { ...fixture.lock },
      drivers: fixture.drivers,
      windowOutcome: fixture.options.windowOutcome,
    });
    const deniedCode = await runCli(baseArgs, ioDenied);
    assert.equal(deniedCode, 2, ioDenied.err());
    assert.ok(ioDenied.err().includes('reports/'), ioDenied.err());
    assert.equal(fixture.tracked.calls.length, 0, 'reports 守卫必须在任何驱动/建锁之前拦截');
    assert.equal(fixture.fsCalls.openSync.length, 0);
    assert.equal(fixture.fsCalls.existsSync, 0);
    assert.equal(fs.existsSync(fixture.team.lockPath), false);
    assert.equal(fs.existsSync(reportTarget), false);

    const verdictTarget = path.join(fixture.team.root, 'artifacts', 'reports', 'verdict.json');
    const ioVerdictDenied = captureIo({
      cwd: fixture.team.root,
      lock: { ...fixture.lock },
      drivers: fixture.drivers,
      windowOutcome: fixture.options.windowOutcome,
    });
    const verdictDeniedCode = await runCli([
      '--run', '--team-dir', fixture.team.teamDir, '--probe-baseline', '100',
      '--generated-at', FIXED_GENERATED_AT, '--verdict-out', verdictTarget,
    ], ioVerdictDenied);
    assert.equal(verdictDeniedCode, 2, ioVerdictDenied.err());
    assert.ok(ioVerdictDenied.err().includes('reports/'), ioVerdictDenied.err());
    assert.equal(fixture.tracked.calls.length, 0, '--verdict-out reports 守卫同样必须在驱动前拦截');
    assert.equal(fs.existsSync(verdictTarget), false);
    assert.equal(fs.existsSync(fixture.team.lockPath), false);

    const ioAllowed = captureIo({
      cwd: fixture.team.root,
      lock: { ...fixture.lock },
      drivers: fixture.drivers,
      windowOutcome: fixture.options.windowOutcome,
    });
    const allowedCode = await runCli([...baseArgs, '--allow-reports-write', '--out', '-'], ioAllowed);
    assert.equal(allowedCode, 0, ioAllowed.err());
    assert.equal(fs.existsSync(reportTarget), true, '--allow-reports-write 才允许写 reports/（临时目录）');
    const report = JSON.parse(fs.readFileSync(reportTarget, 'utf8'));
    assert.equal(report.schemaVersion, 'audit-m1-formal-gate-report/1');
    assert.equal(fixture.tracked.calls.length, 8);
    assert.equal(fs.existsSync(fixture.team.lockPath), false);
  }

  // D. duplicate output targets (case-insensitive, both flag orders) and overwrite-input refusal before execution
  {
    const fixture = makeRunFixture(t, { prefix: 'm388-cli-dup-' });
    const outUpper = path.join(fixture.team.root, 'artifacts', 'OUT.json');
    const outLower = path.join(fixture.team.root, 'artifacts', 'out.json');
    for (const order of [
      ['--out', outUpper, '--report-out', outLower],
      ['--report-out', outLower, '--out', outUpper],
    ]) {
      const io = captureIo({
        cwd: fixture.team.root,
        lock: { ...fixture.lock },
        drivers: fixture.drivers,
        windowOutcome: fixture.options.windowOutcome,
      });
      const code = await runCli([
        '--run', '--team-dir', fixture.team.teamDir, '--probe-baseline', '100',
        ...order,
      ], io);
      assert.equal(code, 2, io.err());
      assert.ok(io.err().includes('同一文件'), io.err());
      assert.equal(fixture.tracked.calls.length, 0);
      assert.equal(fs.existsSync(fixture.team.lockPath), false);
      assert.equal(fs.existsSync(outUpper), false);
      assert.equal(fs.existsSync(outLower), false);
    }
  }
  {
    const fixture = makeRunFixture(t, { prefix: 'm388-cli-overwrite-' });
    const modulePath = path.join(fixture.team.root, 'drivers-module.mjs');
    const moduleUpper = modulePath.replace(/drivers-module\.mjs$/, 'DRIVERS-MODULE.MJS');
    fs.writeFileSync(modulePath, 'export default {};\n', 'utf8');
    const io = captureIo({ cwd: fixture.team.root, lock: { ...fixture.lock } });
    const code = await runCli([
      '--run', '--team-dir', fixture.team.teamDir, '--probe-baseline', '100',
      '--drivers-module', modulePath, '--out', moduleUpper,
    ], io);
    assert.equal(code, 2, io.err());
    assert.ok(io.err().includes('覆盖输入'), io.err());
    assert.equal(fs.readFileSync(modulePath, 'utf8'), 'export default {};\n', '输入文件不得被覆盖');
    assert.equal(fixture.tracked.calls.length, 0);
    assert.equal(fs.existsSync(fixture.team.lockPath), false);
  }
});

test('m388: CLI run 失败路径 exit 1（drain 超时）；--drivers-module 加载 runnerInput/default 成功、非法/缺失模块 exit 2', async (t) => {
  // A. exit 1 on dirty drain through CLI
  {
    const fixture = makeRunFixture(t, {
      prefix: 'm388-cli-fail-',
      lockOverrides: {
        probeChrome: async () => 1,
        drainMaxMs: 20000,
        drainPollMs: 10000,
        drainMaxRounds: 10,
      },
    });
    const io = captureIo({
      cwd: fixture.team.root,
      lock: { ...fixture.lock },
      drivers: fixture.drivers,
      windowOutcome: fixture.options.windowOutcome,
    });
    const code = await runCli([
      '--run', '--team-dir', fixture.team.teamDir, '--probe-baseline', '100',
      '--generated-at', FIXED_GENERATED_AT, '--out', '-',
    ], io);
    assert.equal(code, 1, io.err());
    const parsed = parseJsonOutput(io.out());
    assert.equal(parsed.stage, 'lock-protocol');
    assert.equal(parsed.ok, false);
    assert.equal(parsed.windowValid, false);
    assert.equal(parsed.exitCode, 1);
    assert.equal(parsed.errors.some((e) => e.code === 'drain-timeout'), true);
    assert.equal(fs.existsSync(fixture.team.lockPath), false);
    assert.deepEqual(fixture.tracked.calls.map((call) => call.name), ['prepareWindow']);
    assert.ok(io.err().includes('error[drain-timeout]'), io.err());
  }

  // B. --drivers-module exporting runnerInput (driverDeps + windowOutcome) reaches completed exit 0
  {
    const fixture = makeRunFixture(t, { prefix: 'm388-cli-module-' });
    const modulePath = path.join(fixture.team.root, 'drivers-module.mjs');
    fs.writeFileSync(modulePath, [
      `const deps = ${JSON.stringify(makeRunnerDeps())};`,
      `const outcome = ${JSON.stringify(makeSuccessOutcome())};`,
      'export const runnerInput = { driverDeps: deps, windowOutcome: outcome };',
      '',
    ].join('\n'), 'utf8');
    const io = captureIo({ cwd: fixture.team.root, lock: { ...fixture.lock } });
    const code = await runCli([
      '--run', '--team-dir', fixture.team.teamDir, '--probe-baseline', '100',
      '--generated-at', FIXED_GENERATED_AT, '--window-id', 'win-cli-module',
      '--drivers-module', modulePath, '--out', '-',
    ], io);
    assert.equal(code, 0, io.err());
    const parsed = parseJsonOutput(io.out());
    assert.equal(parsed.stage, 'completed');
    assert.equal(parsed.formalPass, true);
    assert.equal(parsed.windowId, 'win-cli-module');
    assert.equal(parsed.plan.drivers.source, 'driverDeps');
    assert.deepEqual(parsed.report.evidenceLayers.measured, [SYNTHETIC_DISCLAIMER]);
    assert.equal(fs.existsSync(fixture.team.lockPath), false);
    assert.equal(releasedFiles(fixture.team.teamDir).length, 1);
  }

  // C. --drivers-module default async factory works too
  {
    const fixture = makeRunFixture(t, { prefix: 'm388-cli-module-fn-' });
    const modulePath = path.join(fixture.team.root, 'drivers-module-fn.mjs');
    fs.writeFileSync(modulePath, [
      `const deps = ${JSON.stringify(makeRunnerDeps())};`,
      `const outcome = ${JSON.stringify(makeSuccessOutcome())};`,
      'export default async () => ({ driverDeps: deps, windowOutcome: outcome });',
      '',
    ].join('\n'), 'utf8');
    const io = captureIo({ cwd: fixture.team.root, lock: { ...fixture.lock } });
    const code = await runCli([
      '--run', '--team-dir', fixture.team.teamDir, '--probe-baseline', '100',
      '--generated-at', FIXED_GENERATED_AT, '--drivers-module', modulePath, '--out', '-',
    ], io);
    assert.equal(code, 0, io.err());
    const parsed = parseJsonOutput(io.out());
    assert.equal(parsed.stage, 'completed');
    assert.equal(parsed.formalPass, true);
    assert.equal(fs.existsSync(fixture.team.lockPath), false);
  }

  // D. invalid module exports / missing module -> exit 2, nothing touched
  {
    const fixture = makeRunFixture(t, { prefix: 'm388-cli-module-bad-' });
    const invalidModule = path.join(fixture.team.root, 'bad-module.mjs');
    fs.writeFileSync(invalidModule, 'export const runnerInput = { bogus: 1 };\n', 'utf8');
    const ioBad = captureIo({ cwd: fixture.team.root, lock: { ...fixture.lock } });
    const badCode = await runCli([
      '--run', '--team-dir', fixture.team.teamDir, '--probe-baseline', '100',
      '--drivers-module', invalidModule,
    ], ioBad);
    assert.equal(badCode, 2, ioBad.err());
    assert.ok(ioBad.err().includes('驱动模块输出非法'), ioBad.err());
    assert.equal(fs.existsSync(fixture.team.lockPath), false);

    const ioMissing = captureIo({ cwd: fixture.team.root, lock: { ...fixture.lock } });
    const missingCode = await runCli([
      '--run', '--team-dir', fixture.team.teamDir, '--probe-baseline', '100',
      '--drivers-module', path.join(fixture.team.root, 'missing-module.mjs'),
    ], ioMissing);
    assert.equal(missingCode, 2, ioMissing.err());
    assert.ok(ioMissing.err().includes('无法加载驱动模块'), ioMissing.err());
    assert.equal(fs.existsSync(fixture.team.lockPath), false);
  }
});
