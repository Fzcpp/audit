// M397: independent cross-tool conformance test for the M1 formal single-window
// runner (tools/m1/formal-window-run.mjs, M388) against its collaborators:
//   - M369 tools/m1/formal-window-orchestrator.mjs (12-phase plan / actions / outerMeta verify)
//   - M378 tools/harness/formal-window-lock-driver.mjs (lock protocol + 27-field outerMeta)
//   - M391 tools/harness/check-outermeta.mjs (outerMeta preflight CLI, m1 verdict)
//   - M380 tools/m1/assemble-m1-bundle.mjs (bundle assembly input contract)
//
// Purity boundary: pure Node only. No Chrome/Playwright, no child browser, no
// real `.team/chrome.lock` / `.team/slots/` (every lock/slot file lives in a
// fresh os.tmpdir() team directory removed in t.after), no writes under
// audit/reports/, LF-only. Hard-gate thresholds are never inlined here: locked
// thresholds are compared field-by-field against the exported module sources
// and any override must be rejected (threshold-override-rejected).
//
// Every fixture number is a SYNTHETIC test fixture exercising assembly /
// producer / evaluator / verifier logic; it is NOT measured evidence and must
// never be published as an M1 formal window result.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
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
  checkWritableTarget,
} from '../../tools/m1/formal-window-run.mjs';
import {
  M1_WINDOW_DEFAULT_PHASE_TIMEOUT_MS,
  M1_WINDOW_DEFAULT_WINDOW_ID,
  M1_WINDOW_DRIVER_NAMES,
  M1_WINDOW_DRIVER_PHASE_MAP,
  M1_WINDOW_IN_WINDOW_PHASE_IDS,
  M1_WINDOW_ORCHESTRATOR_KIND,
  M1_WINDOW_ORCHESTRATOR_SCHEMA_VERSION,
  M1_WINDOW_PHASES,
  M1_WINDOW_PHASE_IDS,
  M1_WINDOW_PLAN_KIND,
  M1_WINDOW_PLAN_SCHEMA_VERSION,
  buildM1WindowPlan,
  runM1FormalWindow,
  verifyM1WindowOuterMeta,
} from '../../tools/m1/formal-window-orchestrator.mjs';
import { M1_FORMAL_REQUIRED_OUTER_META_FIELDS } from '../../tools/m1/formal-gate-schema.mjs';
import {
  M1_ASSEMBLY_SECTION_NAMES,
  M1_ASSEMBLY_VISUAL_ARM_NAMES,
} from '../../tools/m1/formal-bundle-assembly.mjs';
import {
  assembleM1Bundle,
  RAW_VISUAL_ARM_NAMES,
  SECTION_INPUT_KEYS,
} from '../../tools/m1/assemble-m1-bundle.mjs';
import { createM1FormalWindowDrivers } from '../../tools/m1/formal-window-drivers.mjs';
import {
  FORMAL_WINDOW_LOCK_DEFAULTS,
  FORMAL_WINDOW_LOCK_DRIVER_SCHEMA_VERSION,
  FORMAL_WINDOW_LOCK_DRIVER_TOOL,
  FORMAL_WINDOW_LOCK_EXIT_CODES,
  FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS,
  runFormalWindowLockDriver,
} from '../../tools/harness/formal-window-lock-driver.mjs';
import { checkOuterMeta } from '../../tools/harness/check-outermeta.mjs';
import { buildM2FormalWindowRunPlan } from '../../tools/m2/formal-window-run.mjs';
import { makeFormalEnvManifest, makeGoodReport } from './helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const RUNNER_CLI = path.join(AUDIT_DIR, 'tools', 'm1', 'formal-window-run.mjs');
const CHECK_OUTERMETA_CLI = path.join(AUDIT_DIR, 'tools', 'harness', 'check-outermeta.mjs');
const AUDIT_REPORTS_ROOT = path.join(AUDIT_DIR, 'reports');
const REPORTS_TREE_AT_LOAD = listTree(AUDIT_REPORTS_ROOT);

const WINDOW_ID = 'win-m397';
const FIXED_GENERATED_AT = '2026-12-26T00:00:00.000Z';
const TOKEN = 'm397-test-token-0123456789abcdef';
const PROBE_BASELINE = 100;
const GOLDEN_SOURCE = 'synthetic official golden corpus fixture (m397 non-measured)';
const CORPUS_HASH = 'a'.repeat(64);
const SYNTHETIC_DISCLAIMER = 'synthetic fixture only (not real measured evidence)';
const SYNTHETIC_SAMPLE_COUNTS = Object.freeze({
  'cold-deck': 16,
  'cold-battle': 16,
  'steady-deck': 32,
  'steady-battle': 32,
});

let sharedRoot = null;
let sharedLockResult = null;
let sharedMeta = null;

before(async () => {
  sharedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm397-shared-'));
  sharedLockResult = await buildRealLockResult(sharedRoot);
  sharedMeta = sharedLockResult.outerMeta;
});

after(() => {
  if (sharedRoot) {
    try { fs.rmSync(sharedRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

// ---------------------------------------------------------------------------
// Helpers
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

function listTree(root) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        out.push(`${rel}/`);
        walk(full);
      } else {
        out.push(rel);
      }
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out.sort();
}

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

function writeJson(dir, name, value) {
  const target = path.join(dir, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(value), 'utf8');
  return target;
}

function runNodeCli(cliPath, args, options = {}) {
  const res = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: options.cwd || AUDIT_DIR,
    encoding: 'utf8',
    input: options.input,
    timeout: 120000,
    windowsHide: true,
  });
  assert.equal(res.error, undefined, `spawn ${path.basename(cliPath)} 不得出错: ${res.error && res.error.message}`);
  return res;
}

function checkById(result, id) {
  const found = result.checks.find((check) => check.id === id);
  assert.ok(found, `结果缺少检查项 ${id}（实际：${result.checks.map((c) => c.id).join(', ')}）`);
  return found;
}

function dedupeStrings(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const text = typeof item === 'string' ? item : String(item);
    if (!seen.has(text)) {
      seen.add(text);
      out.push(text);
    }
  }
  return out;
}

// Same formatting as tools/harness/check-outermeta.mjs formatStructuredError.
function formatStructuredError(error) {
  const code = typeof error.code === 'string' ? error.code : 'error';
  const errorPath = typeof error.path === 'string' && error.path.length > 0 ? error.path : null;
  const message = typeof error.message === 'string' ? error.message : '';
  return errorPath ? `${code}@${errorPath}: ${message}` : `${code}: ${message}`;
}

function assertFailClosedRunResult(result, label) {
  assert.equal(result.ok, false, `${label}: ok 必须 false`);
  assert.equal(result.windowValid, false, `${label}: windowValid 必须 false`);
  assert.equal(result.formalPass, false, `${label}: formalPass 必须 false`);
  assert.equal(result.overallPass, false, `${label}: overallPass 必须 false`);
  assert.equal(result.bundle, null, `${label}: bundle 必须 null`);
  assert.equal(result.report, null, `${label}: report 必须 null`);
  assert.equal(result.verdict, null, `${label}: verdict 必须 null`);
  assert.ok(Array.isArray(result.errors) && result.errors.length > 0, `${label}: 必须给出结构化错误`);
  assertDeepFrozen(result);
}

function makeTempTeam(t, prefix = 'm397-') {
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
    sleeps,
  };
}

function makeSpyFs() {
  const calls = {
    existsSync: 0,
    openSync: [],
    writeFileSync: [],
    renameSync: [],
    writeSync: 0,
    unlinkSync: 0,
    rmSync: 0,
  };
  const spyFs = {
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
      throw new Error('M397 fixtures must never call unlinkSync');
    },
    rmSync: () => {
      calls.rmSync += 1;
      throw new Error('M397 fixtures must never call rmSync');
    },
  };
  return { fs: spyFs, calls };
}

function makeLockOptions(clock, spyFs) {
  return {
    fs: spyFs,
    now: clock.now,
    sleep: clock.sleep,
    token: TOKEN,
    pid: 4321,
    owner: 'm397-test',
    task: 'M397',
    probeBaseline: PROBE_BASELINE,
    probeChrome: async () => 0,
    runProbes: async () => PROBE_BASELINE,
    healthPollMs: 0,
    drainPollMs: 10000,
    drainMaxMs: 20000,
  };
}

function makeFakeCallerDrivers() {
  const drivers = {};
  for (const name of M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS) drivers[name] = async () => ({});
  return drivers;
}

// Spy caller drivers: prepareWindow returns a strict JSON object; in-window
// arms throw unless explicitly supplied (proves whether they were invoked).
function makeCallerDriverSpies({ prepReturn = {}, armReturns = {}, onCall } = {}) {
  const calls = [];
  const drivers = {};
  for (const name of M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS) {
    drivers[name] = async (ctx) => {
      calls.push(name);
      if (typeof onCall === 'function') onCall(name, ctx);
      if (name === 'prepareWindow') return cloneJson(prepReturn);
      if (Object.prototype.hasOwnProperty.call(armReturns, name)) return cloneJson(armReturns[name]);
      throw new Error(`driver ${name} must not be invoked on this path`);
    };
  }
  return { drivers, calls };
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

// Synthetic M1 arm deps built from real arm/section shapes (NOT measured).
// box/vsChrome/irVsOld are supplied as raw `arm` sources so the same raw
// objects can be replayed through M380 assembleM1Bundle for a byte-identical
// bundle cross-check.
function makeGreenDeps() {
  const good = makeGoodReport();
  const manifest = makeFormalEnvManifest();
  const vsPerDpr = {
    1: {
      paint: 0.001, blob: 0, ink: 0.1, inkMass: 0.05, textRectsCount: 5, evaluatedInkMassBands: 3, textMismatches: 0,
    },
    2: {
      paint: 0.001, blob: 0, ink: 0.1, inkMass: 0.05, textRectsCount: 5, evaluatedInkMassBands: 3, textMismatches: 0,
    },
  };
  return {
    prepare: {
      manifest: cloneJson(manifest),
      environment: cloneJson(good.environment),
      evidenceLayers: cloneJson(good.evidenceLayers),
      disclosure: cloneJson(good.disclosure),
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
      arm: {
        goldenProvenance: 'official-chrome',
        goldenKind: 'official-golden',
        goldenSource: GOLDEN_SOURCE,
        goldenCorpusHash: CORPUS_HASH,
        goldenEnvironment: cloneJson(manifest),
        perDpr: cloneJson(vsPerDpr),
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

function makeTrackedDrivers(deps) {
  const base = createM1FormalWindowDrivers(deps);
  const calls = [];
  const readOuterMetaCalls = [];
  const drivers = {};
  for (const name of M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS) {
    drivers[name] = async (ctx) => {
      calls.push({
        name,
        phaseId: ctx && ctx.phaseId !== undefined ? ctx.phaseId : null,
        inWindow: ctx && ctx.inWindow !== undefined ? ctx.inWindow : null,
        frozen: Object.isFrozen(ctx),
      });
      return base[name](ctx);
    };
  }
  drivers.readOuterMeta = async () => {
    readOuterMetaCalls.push(true);
    throw new Error('runner must bind readOuterMeta to the lock-protocol outerMeta');
  };
  return { drivers, calls, readOuterMetaCalls };
}

function makeM380Sources(deps, outerMeta) {
  return {
    outerMeta: cloneJson(outerMeta),
    generatedAt: FIXED_GENERATED_AT,
    manifest: cloneJson(deps.prepare.manifest),
    visual: {
      box: cloneJson(deps.box.arm),
      vsChrome: cloneJson(deps.vsChrome.arm),
      irVsOld: cloneJson(deps.irVsOld.arm),
    },
    mountir: {
      coldMount: cloneJson(deps.coldMount.section),
      hudL1: cloneJson(deps.hudL1.section),
      glDraw: cloneJson(deps.glDraw.section),
      scroll: cloneJson(deps.scroll.section),
    },
    environment: cloneJson(deps.prepare.environment),
    evidenceLayers: cloneJson(deps.prepare.evidenceLayers),
    disclosure: cloneJson(deps.prepare.disclosure),
  };
}

async function buildRealLockResult(root) {
  const teamDir = path.join(root, 'team');
  const slotsDir = path.join(teamDir, 'slots');
  fs.mkdirSync(slotsDir, { recursive: true });
  const lockPath = path.join(teamDir, 'chrome.lock');
  let now = 1_700_000_000_000;
  const result = await runFormalWindowLockDriver({
    teamDir,
    slotsDir,
    lockPath,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    token: TOKEN,
    owner: 'm397-test',
    task: 'M397',
    pid: 4321,
    probeBaseline: PROBE_BASELINE,
    probeChrome: async () => 0,
    runProbes: async () => PROBE_BASELINE,
    runInWindow: async () => ({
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
    }),
    healthPollMs: 0,
  });
  assert.equal(result.ok, true, JSON.stringify(result.outerMeta.windowValidFailedChecks));
  assert.equal(result.windowValid, true);
  assert.equal(fs.existsSync(lockPath), false, 'temp team dir lock must be released by rename');
  return result;
}

// Injected lock-protocol result reusing the real M378 release/drain summaries
// so only the outerMeta payload varies per mutation.
function makeInjectedLockResult(outerMeta, overrides = {}) {
  return {
    schemaVersion: sharedLockResult.schemaVersion,
    tool: 'injected-lock-driver',
    ok: true,
    windowValid: true,
    aborted: null,
    abortedMessage: null,
    outerMeta,
    drain: cloneJson(sharedLockResult.drain),
    release: cloneJson(sharedLockResult.release),
    inWindow: cloneJson(sharedLockResult.inWindow),
    ...overrides,
  };
}

function makeInjectedRunnerOptions(team, { drivers, lockResult }) {
  let lockDriverCalls = 0;
  let lockDriverArgs = null;
  const options = {
    dryRun: false,
    windowId: WINDOW_ID,
    generatedAt: FIXED_GENERATED_AT,
    teamDir: team.teamDir,
    drivers,
    lock: {
      probeChrome: async () => {
        throw new Error('injected lockDriver path must not probe chrome');
      },
      probeBaseline: PROBE_BASELINE,
    },
    lockDriver: async (args) => {
      lockDriverCalls += 1;
      lockDriverArgs = args;
      return cloneJson(lockResult);
    },
  };
  return {
    options,
    getLockCalls: () => lockDriverCalls,
    getLockArgs: () => lockDriverArgs,
  };
}

// ---------------------------------------------------------------------------
// 1. Cross-tool constants / single-source tables
// ---------------------------------------------------------------------------

test('m397: cross-tool constants — runner/orchestrator/M378/M380 phase, driver and 27-field single source', () => {
  // Runner exported views come straight from the orchestrator/lock/schema sources.
  assert.deepEqual([...M1_FORMAL_WINDOW_RUN.phases], [...M1_WINDOW_PHASE_IDS]);
  assert.deepEqual([...M1_FORMAL_WINDOW_RUN.inWindowPhaseIds], [...M1_WINDOW_IN_WINDOW_PHASE_IDS]);
  assert.deepEqual([...M1_FORMAL_WINDOW_RUN.driverNames], [...M1_WINDOW_DRIVER_NAMES]);
  assert.deepEqual({ ...M1_FORMAL_WINDOW_RUN.driverPhaseMap }, { ...M1_WINDOW_DRIVER_PHASE_MAP });
  assert.deepEqual([...M1_FORMAL_WINDOW_RUN.callerDrivers], [...M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS]);
  assert.deepEqual([...M1_FORMAL_WINDOW_RUN.boundDrivers], [...M1_FORMAL_WINDOW_RUN_BOUND_DRIVERS]);
  assert.deepEqual([...M1_FORMAL_WINDOW_RUN.inWindowDrivers], [...M1_FORMAL_WINDOW_RUN_IN_WINDOW_DRIVERS]);
  assert.deepEqual([...M1_FORMAL_WINDOW_RUN.lockSteps], [...M1_FORMAL_WINDOW_RUN_LOCK_STEPS]);
  assert.deepEqual([...M1_FORMAL_WINDOW_RUN.lockedOuterMetaFields], [...M1_FORMAL_REQUIRED_OUTER_META_FIELDS]);

  assert.equal(M1_FORMAL_WINDOW_RUN_SCHEMA_VERSION, 'audit-m1-formal-window-run/1');
  assert.equal(M1_FORMAL_WINDOW_RUN_KIND, 'audit-m1-formal-window-run');
  assert.equal(M1_FORMAL_WINDOW_RUN_TOOL, 'audit-m1-formal-window-run');
  assert.deepEqual({ ...M1_FORMAL_WINDOW_RUN_EXIT_CODES }, { PASS: 0, FAIL: 1, USAGE_ERROR: 2 });
  assert.equal(M1_FORMAL_WINDOW_RUN_DEFAULTS.dryRun, true);
  assert.equal(M1_FORMAL_WINDOW_RUN_DEFAULTS.windowId, M1_WINDOW_DEFAULT_WINDOW_ID);
  assert.equal(M1_FORMAL_WINDOW_RUN_DEFAULTS.phaseTimeoutMs, M1_WINDOW_DEFAULT_PHASE_TIMEOUT_MS);
  assert.equal(M1_FORMAL_WINDOW_RUN_DEFAULTS.allowReportsWrite, false);
  assert.ok(Object.isFrozen(M1_FORMAL_WINDOW_RUN));
  assert.ok(Object.isFrozen(M1_FORMAL_WINDOW_RUN_EXIT_CODES));
  assert.ok(Object.isFrozen(M1_FORMAL_WINDOW_RUN_DEFAULTS));

  // Phase table self-consistency: 12 ordered phases, drivers map back to phase ids.
  assert.equal(M1_WINDOW_PHASES.length, 12);
  assert.equal(M1_WINDOW_PHASE_IDS.length, M1_WINDOW_PHASES.length);
  M1_WINDOW_PHASES.forEach((phase, index) => {
    assert.equal(phase.id, M1_WINDOW_PHASE_IDS[index]);
    assert.equal(phase.order, index);
    if (phase.driver === null) {
      assert.equal(M1_WINDOW_DRIVER_PHASE_MAP[phase.id], undefined);
    } else {
      assert.equal(M1_WINDOW_DRIVER_PHASE_MAP[phase.driver], phase.id, phase.id);
    }
  });
  assert.deepEqual(
    M1_WINDOW_DRIVER_NAMES,
    M1_WINDOW_PHASES.filter((phase) => typeof phase.driver === 'string').map((phase) => phase.driver),
  );

  // Window partition: exactly the seven measurement arms are in-window drivers.
  const inWindowPhases = M1_WINDOW_PHASES.filter((phase) => phase.inWindow === true);
  assert.deepEqual(inWindowPhases.map((phase) => phase.id), [...M1_WINDOW_IN_WINDOW_PHASE_IDS]);
  assert.deepEqual(inWindowPhases.map((phase) => phase.driver), [...M1_FORMAL_WINDOW_RUN_IN_WINDOW_DRIVERS]);
  assert.equal(M1_FORMAL_WINDOW_RUN_IN_WINDOW_DRIVERS.length, 7);
  assert.equal(M1_FORMAL_WINDOW_RUN_IN_WINDOW_DRIVERS.includes('prepareWindow'), false);
  assert.equal(M1_FORMAL_WINDOW_RUN_IN_WINDOW_DRIVERS.includes('readOuterMeta'), false);

  // Caller/bound drivers partition the full driver list with no overlap.
  assert.deepEqual([...M1_FORMAL_WINDOW_RUN_BOUND_DRIVERS], ['readOuterMeta']);
  const partition = [...M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS, ...M1_FORMAL_WINDOW_RUN_BOUND_DRIVERS];
  assert.equal(new Set(partition).size, partition.length);
  assert.deepEqual([...partition].sort(), [...M1_WINDOW_DRIVER_NAMES].sort());
  assert.deepEqual(
    [...M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS],
    M1_WINDOW_DRIVER_NAMES.filter((name) => name !== 'readOuterMeta'),
  );

  // 27-field single source shared by M1 schema, M378 lock driver and runner.
  assert.equal(M1_FORMAL_REQUIRED_OUTER_META_FIELDS.length, 27);
  assert.deepEqual([...M1_FORMAL_REQUIRED_OUTER_META_FIELDS], [...FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS]);
  assert.deepEqual([...M1_FORMAL_WINDOW_RUN.lockedOuterMetaFields], [...M1_FORMAL_REQUIRED_OUTER_META_FIELDS]);

  // Lock driver / orchestrator identities and defaults/exit codes.
  assert.equal(M1_FORMAL_WINDOW_RUN.lockDriver.tool, FORMAL_WINDOW_LOCK_DRIVER_TOOL);
  assert.equal(M1_FORMAL_WINDOW_RUN.lockDriver.schemaVersion, FORMAL_WINDOW_LOCK_DRIVER_SCHEMA_VERSION);
  assert.deepEqual({ ...M1_FORMAL_WINDOW_RUN.lockDriver.exitCodes }, { ...FORMAL_WINDOW_LOCK_EXIT_CODES });
  assert.deepEqual({ ...M1_FORMAL_WINDOW_RUN.lockDriver.defaults }, { ...FORMAL_WINDOW_LOCK_DEFAULTS });
  assert.equal(M1_FORMAL_WINDOW_RUN.orchestrator.schemaVersion, M1_WINDOW_ORCHESTRATOR_SCHEMA_VERSION);
  assert.equal(M1_FORMAL_WINDOW_RUN.orchestrator.kind, M1_WINDOW_ORCHESTRATOR_KIND);

  // M380 bundle-assembly input contract maps 1:1 onto the seven in-window drivers.
  assert.deepEqual([...RAW_VISUAL_ARM_NAMES], [...M1_ASSEMBLY_VISUAL_ARM_NAMES]);
  assert.deepEqual([...SECTION_INPUT_KEYS], [...M1_ASSEMBLY_SECTION_NAMES]);
  const driverByContractKey = {
    coldMount: 'runColdMountArm',
    hudL1: 'runHudL1Arm',
    glDraw: 'runGlDrawArm',
    scroll: 'runScrollArm',
    box: 'runBoxArm',
    vsChrome: 'runVsChromeArm',
    irVsOld: 'runIrVsOldArm',
  };
  assert.deepEqual(
    Object.keys(driverByContractKey).sort(),
    [...SECTION_INPUT_KEYS, ...RAW_VISUAL_ARM_NAMES].sort(),
  );
  for (const [key, driverName] of Object.entries(driverByContractKey)) {
    const phaseId = M1_WINDOW_DRIVER_PHASE_MAP[driverName];
    assert.equal(M1_WINDOW_IN_WINDOW_PHASE_IDS.includes(phaseId), true, `${key} -> ${phaseId}`);
    assert.equal(M1_FORMAL_WINDOW_RUN_IN_WINDOW_DRIVERS.includes(driverName), true, key);
  }
  const phasesWithDrivers = new Set(
    M1_WINDOW_PHASES.filter((phase) => typeof phase.driver === 'string').map((phase) => phase.driver),
  );
  for (const driverName of Object.values(driverByContractKey)) {
    assert.equal(phasesWithDrivers.has(driverName), true, driverName);
  }
});

// ---------------------------------------------------------------------------
// 2. Default dry-run plan vs orchestrator plan; zero side effects
// ---------------------------------------------------------------------------

test('m397: default dry-run plan deep-equals orchestrator plan on shared fields and has zero side effects', async (t) => {
  const root = makeTempDir(t, 'm397-dry-plan-');
  const teamDir = path.join(root, 'team-never-created');
  let driverCalls = 0;
  let probeCalls = 0;
  let outcomeCalls = 0;
  const callerDrivers = {};
  for (const name of M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS) {
    callerDrivers[name] = async () => {
      driverCalls += 1;
      throw new Error(`dry-run must never invoke driver ${name}`);
    };
  }
  const readOuterMetaSpy = async () => {
    driverCalls += 1;
    throw new Error('dry-run must never invoke readOuterMeta');
  };
  const options = {
    windowId: WINDOW_ID,
    phaseTimeoutMs: 5000,
    teamDir,
    drivers: { ...callerDrivers },
    lock: {
      probeChrome: async () => {
        probeCalls += 1;
        throw new Error('dry-run must never probe chrome');
      },
      probeBaseline: PROBE_BASELINE,
      now: () => {
        probeCalls += 1;
        throw new Error('dry-run must never read the clock');
      },
    },
    windowOutcome: () => {
      outcomeCalls += 1;
      throw new Error('dry-run must never invoke windowOutcome');
    },
  };
  const optionsKeysBefore = Object.keys(options).sort();

  // Case A: no caller readOuterMeta -> runner binds the placeholder; orchestrator plan still sees all 9 drivers.
  const plan = buildM1FormalWindowRunPlan(options);
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.schemaVersion, M1_FORMAL_WINDOW_RUN_SCHEMA_VERSION);
  assert.equal(plan.kind, M1_FORMAL_WINDOW_RUN_KIND);
  assert.equal(plan.tool, M1_FORMAL_WINDOW_RUN_TOOL);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.mode, 'dry-run');
  assert.equal(plan.ready, true);
  assert.equal(plan.windowId, WINDOW_ID);
  assert.equal(plan.phaseTimeoutMs, 5000);
  assert.equal(plan.generatedAt, null);
  assert.deepEqual(plan.windowOutcome, { provided: true, kind: 'function' });
  assert.equal(plan.drivers.source, 'drivers');
  assert.deepEqual([...plan.drivers.required], [...M1_WINDOW_DRIVER_NAMES]);
  assert.deepEqual([...plan.drivers.callerRequired], [...M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS]);
  assert.deepEqual([...plan.drivers.boundByRunner], ['readOuterMeta']);
  assert.equal(plan.drivers.callerReadOuterMetaProvided, false);
  assert.equal(plan.drivers.callerProvided.readOuterMeta, false);
  for (const name of M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS) assert.equal(plan.drivers.callerProvided[name], true, name);
  assert.deepEqual(plan.drivers.missing, []);
  assert.equal(plan.drivers.ready, true);
  assert.deepEqual(plan.missing, { drivers: [], lock: [] });
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.warnings, []);
  assertDeepFrozen(plan);

  const orchestratorDrivers = {
    ...callerDrivers,
    readOuterMeta: async () => ({ bound: true }),
  };
  const directOrchestratorPlan = buildM1WindowPlan({
    drivers: orchestratorDrivers,
    windowId: WINDOW_ID,
    phaseTimeoutMs: 5000,
    dryRun: true,
  });
  assert.deepEqual(
    plan.orchestrator.plan,
    directOrchestratorPlan,
    'runner plan.orchestrator.plan 必须与直接调用 buildM1WindowPlan（同参数/同驱动）逐字段一致',
  );
  assert.deepEqual(plan.orchestrator.plan.phases.map((phase) => phase.id), [...M1_WINDOW_PHASE_IDS]);
  assert.ok(plan.orchestrator.plan.phases.every((phase) => phase.status === 'pending' && phase.failure === null));
  assert.equal(plan.orchestrator.plan.drivers.provided.readOuterMeta, true, 'readOuterMeta 由 runner 绑定进 orchestrator 计划');

  // Case B: caller supplies readOuterMeta too -> recorded for parity, plan still equals direct orchestrator plan.
  const planWithRead = buildM1FormalWindowRunPlan({
    ...options,
    drivers: { ...callerDrivers, readOuterMeta: readOuterMetaSpy },
  });
  assert.equal(planWithRead.ok, true, JSON.stringify(planWithRead.errors));
  assert.equal(planWithRead.drivers.callerReadOuterMetaProvided, true);
  assert.equal(planWithRead.drivers.callerProvided.readOuterMeta, true);
  const directWithRead = buildM1WindowPlan({
    drivers: { ...callerDrivers, readOuterMeta: readOuterMetaSpy },
    windowId: WINDOW_ID,
    phaseTimeoutMs: 5000,
    dryRun: true,
  });
  assert.deepEqual(planWithRead.orchestrator.plan, directWithRead);

  // Determinism + no aliasing: second build is byte-identical and separate.
  const planAgain = buildM1FormalWindowRunPlan(options);
  assert.deepEqual(planAgain, plan);
  assert.equal(JSON.stringify(planAgain), JSON.stringify(plan));
  assert.notEqual(planAgain, plan);
  assert.notEqual(planAgain.errors, plan.errors);

  // Dry-run result (default) agrees with orchestrator dry-run result on action fields.
  const runnerResult = await runM1FormalWindowRunner(options);
  assert.equal(runnerResult.dryRun, true);
  assert.equal(runnerResult.executed, false);
  assert.equal(runnerResult.stage, 'dry-run');
  assert.equal(runnerResult.ok, true);
  assert.equal(runnerResult.exitCode, M1_FORMAL_WINDOW_RUN_EXIT_CODES.PASS);
  assert.equal(runnerResult.windowValid, false);
  assert.equal(runnerResult.formalPass, false);
  assert.equal(runnerResult.overallPass, false);
  assert.equal(runnerResult.generatedAt, null);
  assert.deepEqual(runnerResult.errors, []);
  assert.deepEqual(runnerResult.warnings, []);
  assert.equal(runnerResult.lockProtocol, null);
  assert.equal(runnerResult.outerMeta, null);
  assert.equal(runnerResult.orchestrator, null);
  assert.equal(runnerResult.bundle, null);
  assert.equal(runnerResult.report, null);
  assert.equal(runnerResult.verdict, null);
  assert.deepEqual(runnerResult.plan, JSON.parse(JSON.stringify(plan)));
  assert.equal(runnerResult.plan === plan, false);
  assert.equal(runnerResult.errors === runnerResult.plan.errors, false);
  assert.ok(runnerResult.notes.some((note) => note.includes('dry-run')));
  assertDeepFrozen(runnerResult);

  const orchestratorResult = await runM1FormalWindow({
    drivers: orchestratorDrivers,
    windowId: WINDOW_ID,
    phaseTimeoutMs: 5000,
    dryRun: true,
  });
  assert.equal(orchestratorResult.ok, true);
  assert.equal(orchestratorResult.dryRun, true);
  assert.equal(orchestratorResult.executed, false);
  assert.equal(orchestratorResult.ready, true);
  assert.equal(orchestratorResult.formalPass, false);
  assert.equal(orchestratorResult.overallPass, false);
  assert.equal(orchestratorResult.windowId, WINDOW_ID);
  assert.equal(orchestratorResult.generatedAt, null);
  assert.deepEqual(orchestratorResult.errors, []);
  assert.equal(orchestratorResult.state, null);
  assert.equal(orchestratorResult.bundle, null);
  assert.equal(orchestratorResult.report, null);
  assert.equal(orchestratorResult.verdict, null);
  assert.equal(orchestratorResult.outerMetaVerification, null);
  assert.deepEqual(orchestratorResult.artifacts, {
    prep: null, coldMount: null, hudL1: null, boxArm: null, vsChromeArm: null, irVsOldArm: null, glDraw: null, scroll: null,
  });
  assert.deepEqual(
    orchestratorResult.plan,
    runnerResult.plan.orchestrator.plan,
    'M369 dry-run plan 必须与 runner plan.orchestrator.plan 逐字段一致',
  );
  assert.deepEqual(
    orchestratorResult.phases.map((phase) => phase.id),
    runnerResult.plan.orchestrator.plan.phases.map((phase) => phase.id),
  );
  assert.ok(orchestratorResult.phases.every((phase) => phase.status === 'pending' && phase.failure === null));
  assert.deepEqual(
    orchestratorResult.phases,
    runnerResult.plan.orchestrator.plan.phases.map((phase) => ({
      id: phase.id,
      order: phase.order,
      group: phase.group,
      inWindow: phase.inWindow,
      driver: phase.driver,
      dependsOn: [...phase.dependsOn],
      status: phase.status,
      failure: phase.failure,
    })),
    'runner 计划阶段表与 M369 dry-run 输出阶段行必须逐字段一致（id/order/group/inWindow/driver/dependsOn/status/failure）',
  );
  assertDeepFrozen(orchestratorResult);

  // Zero side effects: nothing invoked, team dir not created, options untouched.
  assert.equal(driverCalls, 0);
  assert.equal(probeCalls, 0);
  assert.equal(outcomeCalls, 0);
  assert.equal(fs.existsSync(teamDir), false, 'dry-run 不得创建锁目录/锁文件');
  assert.deepEqual(fs.readdirSync(root), []);
  assert.deepEqual(Object.keys(options).sort(), optionsKeysBefore);
});

// ---------------------------------------------------------------------------
// 3. Flow/action fields + override rejection parity
// ---------------------------------------------------------------------------

test('m397: flow/action fields align with phase table and lock-protocol steps; threshold/window overrides rejected by both tools', () => {
  const drivers = makeFakeCallerDrivers();
  const plan = buildM1FormalWindowRunPlan({
    drivers,
    teamDir: path.join(os.tmpdir(), 'm397-flow-team'),
    lock: { probeChrome: async () => 0, probeBaseline: PROBE_BASELINE },
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));

  // Three-stage flow: pre-lock-prep -> lock-protocol -> m1-orchestrator.
  assert.equal(plan.flow.length, 3);
  assert.deepEqual(plan.flow.map((stage) => stage.stage), ['pre-lock-prep', 'lock-protocol', 'm1-orchestrator']);
  const prepPhase = M1_WINDOW_PHASES.find((phase) => phase.id === 'pre-lock-prep');
  assert.equal(plan.flow[0].stage, prepPhase.id);
  assert.equal(plan.flow[0].driver, prepPhase.driver);
  assert.equal(plan.flow[0].driver, 'prepareWindow');
  assert.equal(plan.flow[0].inWindow, prepPhase.inWindow);
  assert.equal(plan.flow[0].inWindow, false);
  assert.equal(plan.flow[0].outsideLock, true);
  assert.equal(plan.flow[1].owner, 'm378-lock-driver');
  assert.equal(plan.flow[1].inWindow, true);
  assert.deepEqual(plan.flow[1].steps, [...M1_FORMAL_WINDOW_RUN_LOCK_STEPS]);
  for (const step of [
    'preLock-probe', 'drain', 'atomic-lock(wx)', 'post-lock-recheck', 'preWindow-probe',
    'runInWindow(m1-window-arms)', 'postWindow-probe', 'host-load-aggregate',
    'postChromeCount-wait', 'release-lock-by-ownership-rename', 'outerMeta-finalize(27-fields+dual-recompute)',
  ]) {
    assert.ok(plan.flow[1].steps.includes(step), `lock-protocol steps 缺 ${step}`);
  }
  assert.equal(plan.flow[2].owner, 'm369-orchestrator');
  assert.deepEqual(plan.flow[2].phases, [...M1_WINDOW_PHASE_IDS]);
  assert.equal(plan.flow[2].inWindow, undefined);

  // Orchestrator contract fields exposed by the runner plan.
  assert.equal(plan.orchestrator.schemaVersion, M1_WINDOW_ORCHESTRATOR_SCHEMA_VERSION);
  assert.equal(plan.orchestrator.kind, M1_WINDOW_ORCHESTRATOR_KIND);
  assert.deepEqual(plan.orchestrator.phases, [...M1_WINDOW_PHASE_IDS]);
  assert.deepEqual(plan.orchestrator.inWindowPhaseIds, [...M1_WINDOW_IN_WINDOW_PHASE_IDS]);
  assert.equal(plan.orchestrator.lockedOuterMetaFieldCount, 27);
  assert.equal(plan.orchestrator.plan.schemaVersion, M1_WINDOW_PLAN_SCHEMA_VERSION);
  assert.equal(plan.orchestrator.plan.kind, M1_WINDOW_PLAN_KIND);
  assert.equal(plan.orchestrator.plan.mode, 'dry-run');
  assert.equal(plan.orchestrator.plan.dryRun, true);
  assert.deepEqual(plan.orchestrator.plan.phases.map((phase) => phase.id), [...M1_WINDOW_PHASE_IDS]);
  assert.ok(plan.orchestrator.plan.phases.every((phase) => phase.status === 'pending' && phase.failure === null));
  assert.deepEqual(plan.orchestrator.plan.inWindowPhaseIds, [...M1_WINDOW_IN_WINDOW_PHASE_IDS]);
  assert.deepEqual(plan.orchestrator.plan.requiredOuterMetaFields, [...M1_FORMAL_REQUIRED_OUTER_META_FIELDS]);
  // Locked thresholds are compared to the exported module source, never inlined.
  assert.deepEqual(plan.orchestrator.plan.lockedThresholds, buildM1WindowPlan({}).lockedThresholds);
  assert.equal(plan.orchestrator.plan.goldenKind, 'official-golden');
  assert.equal(plan.orchestrator.plan.guards.reportsWrite, false);
  assert.equal(plan.orchestrator.plan.guards.browserLaunchedByOrchestrator, false);
  assert.equal(plan.orchestrator.plan.guards.hardGateOverridesAccepted, false);
  assert.equal(plan.orchestrator.plan.guards.strictPhaseOrder, true);

  // Runner guards + lock-protocol contract fields.
  assert.deepEqual(plan.guards, {
    browserLaunchedByRunner: false,
    reportsWrite: false,
    reportsWriteDefaultRefused: true,
    actualTeamPathDefault: false,
    hardGateOverridesAccepted: false,
    signalPropagatedToWindowTask: true,
    lockReleasedOnFailureOrTimeout: true,
    outerMetaVerifiedByM369: true,
    readOuterMetaBoundByLockOuterMeta: true,
  });
  assert.equal(plan.lockProtocol.tool, FORMAL_WINDOW_LOCK_DRIVER_TOOL);
  assert.equal(plan.lockProtocol.schemaVersion, FORMAL_WINDOW_LOCK_DRIVER_SCHEMA_VERSION);
  assert.equal(plan.lockProtocol.explicitPathsRequired, true);
  assert.equal(plan.lockProtocol.lockedOuterMetaFieldCount, 27);
  assert.deepEqual(plan.lockProtocol.defaults, { ...FORMAL_WINDOW_LOCK_DEFAULTS });
  assert.deepEqual(plan.lockProtocol.exitCodes, { ...FORMAL_WINDOW_LOCK_EXIT_CODES });
  assert.equal(plan.lockProtocol.lockDriverInjected, false);
  assert.deepEqual(plan.exitCodes, { ...M1_FORMAL_WINDOW_RUN_EXIT_CODES });
  assert.deepEqual(plan.lockedOuterMetaFields, [...M1_FORMAL_REQUIRED_OUTER_META_FIELDS]);
  assert.deepEqual(plan.flow[1].steps, [...M1_FORMAL_WINDOW_RUN_LOCK_STEPS]);

  // Window/generatedAt passthrough to both plans.
  const withAt = buildM1FormalWindowRunPlan({
    drivers,
    generatedAt: FIXED_GENERATED_AT,
    windowId: 'win-custom',
    phaseTimeoutMs: 1234,
    teamDir: path.join(os.tmpdir(), 'm397-flow-team'),
    lock: { probeChrome: async () => 0, probeBaseline: PROBE_BASELINE },
  });
  assert.equal(withAt.generatedAt, FIXED_GENERATED_AT);
  assert.equal(withAt.orchestrator.plan.generatedAt, FIXED_GENERATED_AT);
  assert.equal(withAt.windowId, 'win-custom');
  assert.equal(withAt.phaseTimeoutMs, 1234);
  assert.equal(withAt.orchestrator.plan.windowId, 'win-custom');
  assert.equal(withAt.orchestrator.plan.phaseTimeoutMs, 1234);
  assert.equal(withAt.drivers.source, 'drivers');
  assert.equal(withAt.lockProtocol.lockDriverInjected, false);

  // Injected lock driver is flagged in the plan.
  const custom = buildM1FormalWindowRunPlan({
    drivers,
    teamDir: path.join(os.tmpdir(), 'm397-flow-team'),
    lock: { probeChrome: async () => 0, probeBaseline: PROBE_BASELINE },
    lockDriver: async () => ({}),
  });
  assert.equal(custom.lockProtocol.lockDriverInjected, true);
  assert.equal(custom.lockProtocol.paths.explicit, true);
  assert.equal(custom.guards.readOuterMetaBoundByLockOuterMeta, true);

  // Override rejection parity: runner rejects every forbidden option key.
  for (const key of [
    'thresholds', 'thresholdsOverride', 'thresholdsOverrideInput', 'windowPolicy', 'policy',
    'maxLoadPct', 'minSampleCounts', 'requireExclusiveWindow', 'requireOuterMeta', 'outerMeta',
    'outerMetaPath', 'bundle', 'report', 'verdict', 'approvals', 'windowValid', 'exclusiveWindow',
  ]) {
    const badPlan = buildM1FormalWindowRunPlan({ [key]: {} });
    assert.equal(badPlan.ok, false, key);
    assert.ok(
      badPlan.errors.some((error) => error.code === 'threshold-override-rejected' && error.path === key),
      `${key}: ${JSON.stringify(badPlan.errors.map((error) => `${error.code}@${error.path}`))}`,
    );
  }
  for (const [key, value, expectedCode] of [
    ['thresholds', {}, 'threshold-override-rejected'],
    ['policy', {}, 'threshold-override-rejected'],
    ['windowPolicy', {}, 'threshold-override-rejected'],
    ['runInWindow', async () => ({}), 'lock-option-forbidden'],
    ['windowValid', true, 'lock-option-forbidden'],
    ['outerMeta', {}, 'lock-option-forbidden'],
    ['bundle', {}, 'lock-option-forbidden'],
  ]) {
    const badPlan = buildM1FormalWindowRunPlan({ lock: { [key]: value } });
    assert.equal(badPlan.ok, false, `lock.${key}`);
    assert.ok(
      badPlan.errors.some((error) => error.code === expectedCode && error.path === `lock.${key}`),
      `lock.${key}: ${JSON.stringify(badPlan.errors.map((error) => `${error.code}@${error.path}`))}`,
    );
  }
  // Orchestrator rejects the same override keys directly with the same code.
  for (const key of ['thresholds', 'windowPolicy', 'policy', 'outerMeta', 'bundle', 'report', 'approvals']) {
    const badOrchestrator = buildM1WindowPlan({ [key]: {} });
    assert.equal(badOrchestrator.ok, false, `orchestrator ${key}`);
    assert.ok(
      badOrchestrator.errors.some((error) => error.code === 'threshold-override-rejected' && error.path === key),
      `orchestrator ${key}: ${JSON.stringify(badOrchestrator.errors.map((error) => `${error.code}@${error.path}`))}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 4. Explicit lock target validation (missing lock-paths; documented M1 gap)
// ---------------------------------------------------------------------------

test('m397: explicit lock targets — missing lock-paths fail closed; teamDir vs lockPath+slotsDir resolution; M2 lock-target-conflict NOT implemented in M1 (documented gap)', async (t) => {
  const root = makeTempDir(t, 'm397-lock-targets-');
  const teamDir = path.join(root, 'team');
  const lockPath = path.join(root, 'custom', 'chrome.lock');
  const slotsDir = path.join(root, 'custom', 'slots');
  let probeCalls = 0;
  const probeChrome = async () => {
    probeCalls += 1;
    throw new Error('plan/preflight must never probe chrome');
  };
  const { drivers, calls } = makeCallerDriverSpies();
  const base = { drivers, lock: { probeChrome, probeBaseline: PROBE_BASELINE } };

  // 1. No lock target: dry-run plan is inspectable, not ready, only lock-paths missing.
  const noTarget = buildM1FormalWindowRunPlan(base);
  assert.equal(noTarget.ok, true, JSON.stringify(noTarget.errors));
  assert.equal(noTarget.ready, false);
  assert.deepEqual(noTarget.missing.drivers, []);
  assert.deepEqual(noTarget.missing.lock.map((item) => item.id), ['lock-paths']);
  assert.deepEqual(noTarget.lockProtocol.paths, { explicit: false, teamDir: null, lockPath: null, slotsDir: null });
  assert.equal(noTarget.lockProtocol.probeChromeProvided, true);
  assert.equal(noTarget.lockProtocol.probeBaselineProvided, true);
  assertDeepFrozen(noTarget);

  // Run mode: exit 2 preflight before any driver/probe/fs access, zero files created.
  const noTargetRun = await runM1FormalWindowRunner({ ...base, dryRun: false });
  assert.equal(noTargetRun.exitCode, M1_FORMAL_WINDOW_RUN_EXIT_CODES.USAGE_ERROR);
  assert.equal(noTargetRun.stage, 'preflight');
  assert.equal(noTargetRun.executed, false);
  assert.equal(noTargetRun.preLockPrep, false);
  assert.equal(noTargetRun.ok, false);
  assert.equal(noTargetRun.lockProtocol, null);
  assert.equal(noTargetRun.outerMeta, null);
  assert.deepEqual(noTargetRun.errors.map((error) => error.code), ['missing-lock-config']);
  assert.equal(noTargetRun.errors[0].path, 'lock');
  assert.equal(noTargetRun.errors[0].stage, 'preflight');
  assert.equal(noTargetRun.errors[0].source, M1_FORMAL_WINDOW_RUN_TOOL);
  assert.equal(calls.length, 0);
  assert.equal(probeCalls, 0);
  assert.equal(fs.existsSync(teamDir), false);

  // 2. Only lockPath or only slotsDir is still "missing lock-paths" (lockPath + slotsDir are a pair).
  for (const partial of [{ lockPath }, { slotsDir }]) {
    const partialPlan = buildM1FormalWindowRunPlan({ ...base, ...partial });
    assert.equal(partialPlan.ok, true, JSON.stringify(partialPlan.errors));
    assert.equal(partialPlan.ready, false);
    assert.deepEqual(partialPlan.missing.lock.map((item) => item.id), ['lock-paths']);
    assert.equal(partialPlan.lockProtocol.paths.explicit, false);
  }

  // 3. teamDir only resolves lockPath/slotsDir under teamDir.
  const resolvedTeam = path.resolve(teamDir);
  const byTeam = buildM1FormalWindowRunPlan({ ...base, teamDir });
  assert.equal(byTeam.ok, true, JSON.stringify(byTeam.errors));
  assert.equal(byTeam.ready, true);
  assert.deepEqual(byTeam.missing, { drivers: [], lock: [] });
  assert.deepEqual(byTeam.lockProtocol.paths, {
    explicit: true,
    teamDir: resolvedTeam,
    lockPath: path.join(resolvedTeam, 'chrome.lock'),
    slotsDir: path.join(resolvedTeam, 'slots'),
  });

  // 4. lockPath + slotsDir without teamDir: teamDir is derived from dirname(lockPath).
  const byPair = buildM1FormalWindowRunPlan({ ...base, lockPath, slotsDir });
  assert.equal(byPair.ok, true, JSON.stringify(byPair.errors));
  assert.equal(byPair.ready, true);
  assert.deepEqual(byPair.lockProtocol.paths, {
    explicit: true,
    teamDir: path.dirname(path.resolve(lockPath)),
    lockPath: path.resolve(lockPath),
    slotsDir: path.resolve(slotsDir),
  });

  // 5. Nested lock.teamDir works identically; top-level + nested duplicate is rejected.
  const nested = buildM1FormalWindowRunPlan({ drivers, lock: { teamDir, probeChrome, probeBaseline: PROBE_BASELINE } });
  assert.equal(nested.ok, true, JSON.stringify(nested.errors));
  assert.equal(nested.ready, true);
  assert.equal(nested.lockProtocol.paths.explicit, true);
  assert.equal(nested.lockProtocol.paths.teamDir, resolvedTeam);
  const duplicate = buildM1FormalWindowRunPlan({
    ...base,
    teamDir,
    lock: { teamDir, probeChrome, probeBaseline: PROBE_BASELINE },
  });
  assert.equal(duplicate.ok, false);
  assert.ok(
    duplicate.errors.some((error) => error.code === 'duplicate-option' && error.path === 'teamDir'),
    JSON.stringify(duplicate.errors.map((error) => `${error.code}@${error.path}`)),
  );
  assert.equal(duplicate.ready, false);

  // 6. probeChrome / probeBaseline requirements and validation.
  const noProbe = buildM1FormalWindowRunPlan({ drivers, teamDir, lock: { probeBaseline: PROBE_BASELINE } });
  assert.equal(noProbe.ok, true);
  assert.equal(noProbe.ready, false);
  assert.deepEqual(noProbe.missing.lock.map((item) => item.id), ['probe-chrome']);
  assert.equal(noProbe.lockProtocol.probeChromeProvided, false);
  const noBaseline = buildM1FormalWindowRunPlan({ drivers, teamDir, lock: { probeChrome } });
  assert.equal(noBaseline.ok, true);
  assert.equal(noBaseline.ready, false);
  assert.deepEqual(noBaseline.missing.lock.map((item) => item.id), ['probe-baseline']);
  assert.equal(noBaseline.lockProtocol.probeBaselineProvided, false);
  for (const badBaseline of [0, -1, '100', NaN, Infinity]) {
    const bad = buildM1FormalWindowRunPlan({ drivers, teamDir, lock: { probeChrome, probeBaseline: badBaseline } });
    assert.equal(bad.ok, false, String(badBaseline));
    assert.ok(
      bad.errors.some((error) => error.code === 'invalid-probe-baseline' && error.path === 'lock.probeBaseline'),
      String(badBaseline),
    );
  }
  const badProbe = buildM1FormalWindowRunPlan({ drivers, teamDir, lock: { probeChrome: 'nope', probeBaseline: PROBE_BASELINE } });
  assert.equal(badProbe.ok, false);
  assert.ok(badProbe.errors.some((error) => error.code === 'invalid-option' && error.path === 'lock.probeChrome'));
  assert.ok(badProbe.missing.lock.some((item) => item.id === 'probe-chrome'));

  const noProbeRun = await runM1FormalWindowRunner({ drivers, dryRun: false, teamDir, lock: { probeBaseline: PROBE_BASELINE } });
  assert.equal(noProbeRun.exitCode, 2);
  assert.equal(noProbeRun.stage, 'preflight');
  assert.deepEqual(noProbeRun.errors.map((error) => error.code), ['missing-probe-chrome']);
  const noBaselineRun = await runM1FormalWindowRunner({ drivers, dryRun: false, teamDir, lock: { probeChrome } });
  assert.equal(noBaselineRun.exitCode, 2);
  assert.equal(noBaselineRun.stage, 'preflight');
  assert.deepEqual(noBaselineRun.errors.map((error) => error.code), ['missing-probe-baseline']);

  // A bare plan (no drivers/lock config) lists exactly the three lock checks.
  const bare = buildM1FormalWindowRunPlan({});
  assert.deepEqual(bare.missing.lock.map((item) => item.id), ['lock-paths', 'probe-chrome', 'probe-baseline']);
  assert.equal(bare.ready, false);

  // 7. DOCUMENTED M1 BOUNDARY (M397 pin): the M1 runner validates only the
  // presence of (teamDir) or (lockPath + slotsDir). It does NOT implement the
  // M2 runner's lock-target-conflict guard; teamDir + lockPath + slotsDir
  // together are currently accepted. See tower finding filed with M397.
  // If a follow-up mission adds lock-target-conflict to the M1 runner, this
  // pin must flip to expect the rejection (and M388 tests updated).
  const allThree = buildM1FormalWindowRunPlan({
    drivers, teamDir, lockPath, slotsDir, lock: { probeChrome, probeBaseline: PROBE_BASELINE },
  });
  const allThreeCodes = allThree.errors.map((error) => error.code);
  assert.equal(allThreeCodes.includes('lock-target-conflict'), false, 'M397 记录当前边界：M1 runner 未实现 lock-target-conflict');
  assert.equal(allThree.ok, true, `M1 runner 当前接受 teamDir+lockPath+slotsDir：${JSON.stringify(allThree.errors)}`);
  assert.equal(allThree.ready, true);
  assert.equal(allThree.lockProtocol.paths.explicit, true);
  assert.equal(allThree.lockProtocol.paths.teamDir, resolvedTeam);
  assert.equal(allThree.lockProtocol.paths.lockPath, path.resolve(lockPath));
  assert.equal(allThree.lockProtocol.paths.slotsDir, path.resolve(slotsDir));
  // Contrast: the M2 runner (M387) rejects the same conflicting target.
  const m2Plan = buildM2FormalWindowRunPlan({ teamDir, lockPath, slotsDir });
  assert.equal(m2Plan.ok, false);
  assert.ok(
    m2Plan.errors.some((error) => error.code === 'lock-target-conflict' && error.path === 'teamDir'),
    JSON.stringify(m2Plan.errors),
  );
  assert.equal(calls.length, 0);
  assert.equal(probeCalls, 0);
});

// ---------------------------------------------------------------------------
// 5. Run-mode preflight fail-closed
// ---------------------------------------------------------------------------

test('m397: run-mode preflight fail-closed — missing drivers/lock config/invalid options exit 2 before any driver, probe, fs or lock access', async (t) => {
  const root = makeTempDir(t, 'm397-preflight-');
  const teamDir = path.join(root, 'team');

  // Bare run: every requirement missing -> structured exit 2, nothing touched.
  const bare = await runM1FormalWindowRunner({ dryRun: false });
  assertFailClosedRunResult(bare, 'bare run preflight');
  assert.equal(bare.dryRun, false);
  assert.equal(bare.executed, false);
  assert.equal(bare.stage, 'preflight');
  assert.equal(bare.exitCode, M1_FORMAL_WINDOW_RUN_EXIT_CODES.USAGE_ERROR);
  assert.equal(bare.preLockPrep, false);
  assert.equal(bare.lockProtocol, null);
  assert.equal(bare.outerMeta, null);
  assert.equal(bare.orchestrator, null);
  const bareCodes = bare.errors.map((error) => error.code);
  assert.equal(bare.errors.length, M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS.length + 3);
  for (const name of M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS) {
    const entry = bare.errors.find((error) => error.code === 'missing-driver' && error.path === `drivers.${name}`);
    assert.ok(entry, `缺 missing-driver ${name}`);
    assert.equal(entry.phase, M1_WINDOW_DRIVER_PHASE_MAP[name]);
    assert.equal(entry.source, M1_FORMAL_WINDOW_RUN_TOOL);
    assert.equal(entry.stage, 'preflight');
  }
  for (const code of ['missing-lock-config', 'missing-probe-chrome', 'missing-probe-baseline']) {
    assert.ok(bareCodes.includes(code), code);
  }
  // No duplicate error keys after dedupe.
  const bareKeys = bare.errors.map((error) => `${error.code}|${error.path}|${error.message}`);
  assert.equal(new Set(bareKeys).size, bareKeys.length, 'preflight errors 不得重复');
  for (const error of bare.errors) {
    assert.equal(typeof error.source, 'string');
    assert.equal(error.stage, 'preflight');
    assert.equal(typeof error.code, 'string');
    assert.equal(typeof error.path, 'string');
    assert.equal(typeof error.message, 'string');
    assert.ok(error.message.length > 0);
  }
  assert.deepEqual(bare.plan.missing.drivers, [...M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS]);
  assert.equal(fs.existsSync(teamDir), false, 'preflight 不得创建锁目标');

  // Missing a single caller driver: only that driver is reported, with phase map.
  const sevenDrivers = {};
  for (const name of M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS) {
    if (name === 'runScrollArm') continue;
    sevenDrivers[name] = async () => {
      throw new Error('preflight must never invoke drivers');
    };
  }
  const missingOne = await runM1FormalWindowRunner({
    dryRun: false,
    drivers: sevenDrivers,
    teamDir,
    lock: { probeChrome: async () => 0, probeBaseline: PROBE_BASELINE },
  });
  assertFailClosedRunResult(missingOne, 'missing one driver');
  assert.equal(missingOne.stage, 'preflight');
  assert.equal(missingOne.exitCode, 2);
  assert.deepEqual(missingOne.errors.map((error) => error.code), ['missing-driver']);
  assert.equal(missingOne.errors[0].path, 'drivers.runScrollArm');
  assert.equal(missingOne.errors[0].phase, M1_WINDOW_DRIVER_PHASE_MAP.runScrollArm);
  assert.equal(missingOne.errors[0].phase, 'scroll');
  assert.equal(fs.existsSync(teamDir), false);

  // driverDeps must never carry outerMeta / outerMetaPath / outerMetaReadFile.
  for (const key of ['outerMeta', 'outerMetaPath', 'outerMetaReadFile']) {
    const depsForbidden = await runM1FormalWindowRunner({
      dryRun: false,
      driverDeps: { [key]: {} },
      teamDir,
      lock: { probeChrome: async () => 0, probeBaseline: PROBE_BASELINE },
    });
    assertFailClosedRunResult(depsForbidden, `driverDeps.${key}`);
    assert.equal(depsForbidden.stage, 'preflight');
    assert.equal(depsForbidden.exitCode, 2);
    assert.ok(
      depsForbidden.errors.some((error) => error.code === 'driver-deps-outer-meta-forbidden' && error.path === `driverDeps.${key}`),
      JSON.stringify(depsForbidden.errors.map((error) => `${error.code}@${error.path}`)),
    );
  }

  // drivers + driverDeps together is rejected as contradictory driver sources.
  const duplicateSource = await runM1FormalWindowRunner({
    dryRun: false,
    drivers: sevenDrivers,
    driverDeps: {},
    teamDir,
    lock: { probeChrome: async () => 0, probeBaseline: PROBE_BASELINE },
  });
  assertFailClosedRunResult(duplicateSource, 'duplicate driver source');
  assert.equal(duplicateSource.stage, 'preflight');
  assert.ok(
    duplicateSource.errors.some((error) => error.code === 'duplicate-driver-source' && error.path === 'drivers'),
    JSON.stringify(duplicateSource.errors.map((error) => `${error.code}@${error.path}`)),
  );

  // dryRun must be boolean (plan-only: run mode always passes a boolean dryRun selector).
  const badDryRun = buildM1FormalWindowRunPlan({ dryRun: 'true' });
  assert.equal(badDryRun.ok, false);
  assert.ok(
    badDryRun.errors.some((error) => error.code === 'invalid-option' && error.path === 'dryRun'),
    JSON.stringify(badDryRun.errors.map((error) => `${error.code}@${error.path}`)),
  );
  // Invalid option values: both plan and run preflight reject fail-closed.
  const invalidCases = [
    ['windowId-empty', { windowId: '' }, 'invalid-option', 'windowId'],
    ['phaseTimeoutMs-zero', { phaseTimeoutMs: 0 }, 'invalid-option', 'phaseTimeoutMs'],
    ['phaseTimeoutMs-float', { phaseTimeoutMs: 1.5 }, 'invalid-option', 'phaseTimeoutMs'],
    ['phaseTimeoutMs-string', { phaseTimeoutMs: '5000' }, 'invalid-option', 'phaseTimeoutMs'],
    ['generatedAt-bad', { generatedAt: 'not-a-date' }, 'invalid-option', 'generatedAt'],
    ['drivers-null', { drivers: null }, 'invalid-option', 'drivers'],
    ['unknown-driver', { drivers: { bogus: async () => ({}) } }, 'unexpected-driver', 'drivers.bogus'],
    ['bad-driver', { drivers: { runScrollArm: 1 } }, 'invalid-driver', 'drivers.runScrollArm'],
    ['unknown-option', { bogus: 1 }, 'unexpected-option', 'bogus'],
    ['lock-unknown', { lock: { bogus: 1 } }, 'unexpected-lock-option', 'lock.bogus'],
    ['lock-runInWindow', { lock: { runInWindow: async () => ({}) } }, 'lock-option-forbidden', 'lock.runInWindow'],
    ['outcome-type', { windowOutcome: 'x' }, 'invalid-option', 'windowOutcome'],
    ['teamDir-empty', { teamDir: '' }, 'invalid-option', 'teamDir'],
    ['lock-path-null', { lock: { lockPath: null } }, 'invalid-option', 'lock.lockPath'],
  ];
  for (const [label, patch, code, errorPath] of invalidCases) {
    const plan = buildM1FormalWindowRunPlan(patch);
    assert.equal(plan.ok, false, label);
    assert.ok(
      plan.errors.some((error) => error.code === code && error.path === errorPath),
      `${label}: ${JSON.stringify(plan.errors.map((error) => `${error.code}@${error.path}`))}`,
    );
    const result = await runM1FormalWindowRunner({ ...patch, dryRun: false });
    assertFailClosedRunResult(result, label);
    assert.equal(result.stage, 'preflight', label);
    assert.equal(result.executed, false, label);
    assert.equal(result.exitCode, M1_FORMAL_WINDOW_RUN_EXIT_CODES.USAGE_ERROR, label);
    assert.ok(
      result.errors.some((error) => error.code === code && error.path === errorPath),
      `${label}: ${JSON.stringify(result.errors.map((error) => `${error.code}@${error.path}`))}`,
    );
  }
  assert.deepEqual(fs.readdirSync(root), [], 'preflight 失败不得落盘');
});

// ---------------------------------------------------------------------------
// 6. CLI dry-run plan parity and --run preflight (real subprocess, real exit codes)
// ---------------------------------------------------------------------------

test('m397: CLI dry-run plan matches API plan (--drivers-module) and --run preflight exits 2 with zero writes', (t) => {
  const cwd = makeTempDir(t, 'm397-cli-plan-');
  const emptyCwd = makeTempDir(t, 'm397-cli-empty-');
  const modulePath = path.join(cwd, 'drivers-module.mjs');
  const moduleSource = `const fail = (name) => async () => {\n  throw new Error('driver ' + name + ' must not be invoked by CLI dry-run/preflight');\n};\nexport const runnerInput = {\n  drivers: {\n${M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS.map((name) => `    ${name}: fail('${name}'),`).join('\n')}\n  },\n};\n`;
  fs.writeFileSync(modulePath, moduleSource, 'utf8');

  // Default dry-run (no args): exit 0, plan JSON on stdout, byte-equal to API plan, no files.
  const dry1 = runNodeCli(RUNNER_CLI, [], { cwd: emptyCwd });
  assert.equal(dry1.status, 0, dry1.stderr);
  assert.ok(dry1.stderr.includes('result: dryRun=true stage=dry-run ok=true'), dry1.stderr);
  const dryJson = JSON.parse(dry1.stdout);
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.executed, false);
  assert.equal(dryJson.stage, 'dry-run');
  assert.equal(dryJson.ok, true);
  assert.equal(dryJson.exitCode, 0);
  assert.equal(dryJson.windowValid, false);
  assert.equal(dryJson.formalPass, false);
  assert.equal(dryJson.overallPass, false);
  assert.deepEqual(dryJson.errors, []);
  const apiBare = buildM1FormalWindowRunPlan({});
  assert.deepEqual(dryJson.plan, JSON.parse(JSON.stringify(apiBare)), 'CLI 默认 dry-run 计划必须与 API 计划逐字段一致');
  assert.deepEqual(fs.readdirSync(emptyCwd), [], '默认 dry-run 不得写文件');
  const dry2 = runNodeCli(RUNNER_CLI, [], { cwd: emptyCwd });
  assert.equal(dry2.status, 0);
  assert.equal(dry2.stdout, dry1.stdout, '无时间注入时 dry-run 输出必须确定性一致');

  // --help exits 0, no writes.
  const help = runNodeCli(RUNNER_CLI, ['--help'], { cwd: emptyCwd });
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes('usage: node tools/m1/formal-window-run.mjs'));
  assert.ok(help.stdout.includes('--allow-reports-write'));
  assert.ok(help.stdout.includes('退出码：0='));
  assert.deepEqual(fs.readdirSync(emptyCwd), []);

  // --drivers-module dry-run plan equals API plan built with the same 8 drivers.
  const withDrivers = runNodeCli(RUNNER_CLI, [
    '--drivers-module', 'drivers-module.mjs',
    '--window-id', 'win-cli',
    '--phase-timeout-ms', '5000',
    '--generated-at', FIXED_GENERATED_AT,
  ], { cwd });
  assert.equal(withDrivers.status, 0, withDrivers.stderr);
  const withDriversJson = JSON.parse(withDrivers.stdout);
  const apiWithDrivers = buildM1FormalWindowRunPlan({
    drivers: makeFakeCallerDrivers(),
    windowId: 'win-cli',
    phaseTimeoutMs: 5000,
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.deepEqual(withDriversJson.plan, JSON.parse(JSON.stringify(apiWithDrivers)));
  assert.equal(withDriversJson.plan.drivers.source, 'drivers');
  assert.equal(withDriversJson.plan.drivers.callerProvided.prepareWindow, true);
  assert.equal(withDriversJson.plan.drivers.callerProvided.readOuterMeta, false);
  assert.equal(withDriversJson.plan.drivers.callerReadOuterMetaProvided, false);
  assert.equal(withDriversJson.plan.orchestrator.plan.drivers.provided.readOuterMeta, true);
  assert.deepEqual(withDriversJson.plan.orchestrator.plan.drivers.missing, []);

  // Explicit lock flags in dry-run: resolved paths on plan, probeChrome still missing, nothing created.
  const lockFlags = runNodeCli(RUNNER_CLI, [
    '--dry-run', '--drivers-module', modulePath,
    '--team-dir', 'team', '--probe-baseline', '100',
  ], { cwd });
  assert.equal(lockFlags.status, 0, lockFlags.stderr);
  const lockJson = JSON.parse(lockFlags.stdout);
  assert.equal(lockJson.plan.lockProtocol.paths.explicit, true);
  assert.equal(lockJson.plan.lockProtocol.paths.teamDir, path.join(cwd, 'team'));
  assert.equal(lockJson.plan.lockProtocol.paths.lockPath, path.join(cwd, 'team', 'chrome.lock'));
  assert.equal(lockJson.plan.lockProtocol.paths.slotsDir, path.join(cwd, 'team', 'slots'));
  assert.equal(lockJson.plan.lockProtocol.probeBaselineProvided, true);
  assert.equal(lockJson.plan.lockProtocol.probeChromeProvided, false);
  assert.deepEqual(lockJson.plan.missing.lock.map((item) => item.id), ['probe-chrome']);
  assert.equal(lockJson.plan.ok, true);
  assert.equal(lockJson.plan.ready, false);
  assert.equal(fs.existsSync(path.join(cwd, 'team')), false, 'CLI 计划不得创建锁目录');

  // Illegal driver module export -> exit 2 (usage error), nothing written.
  fs.writeFileSync(path.join(cwd, 'bad-module.mjs'), 'export const runnerInput = { unknownKey: 1 };\n', 'utf8');
  const badModule = runNodeCli(RUNNER_CLI, ['--drivers-module', 'bad-module.mjs'], { cwd });
  assert.equal(badModule.status, 2);
  assert.ok(badModule.stderr.includes('驱动模块输出非法'), badModule.stderr);

  // --run with no config: preflight exit 2, structured result JSON on stdout, nothing created.
  const runBare = runNodeCli(RUNNER_CLI, ['--run'], { cwd: emptyCwd });
  assert.equal(runBare.status, 2, runBare.stderr);
  assert.ok(runBare.stderr.includes('result: dryRun=false stage=preflight'));
  const runBareJson = JSON.parse(runBare.stdout);
  assert.equal(runBareJson.stage, 'preflight');
  assert.equal(runBareJson.exitCode, 2);
  assert.equal(runBareJson.dryRun, false);
  assert.equal(runBareJson.executed, false);
  assert.equal(runBareJson.ok, false);
  const runCodes = runBareJson.errors.map((error) => error.code);
  for (const code of ['missing-driver', 'missing-lock-config', 'missing-probe-chrome', 'missing-probe-baseline']) {
    assert.ok(runCodes.includes(code), code);
  }
  assert.deepEqual(fs.readdirSync(emptyCwd), []);

  // --run with drivers module + team dir + baseline: CLI cannot inject probeChrome -> preflight exit 2,
  // no lock/slots directory created, no files written.
  const teamRunDir = path.join(cwd, 'team-run');
  const runCfg = runNodeCli(RUNNER_CLI, [
    '--run', '--drivers-module', modulePath,
    '--team-dir', teamRunDir, '--probe-baseline', '100',
  ], { cwd });
  assert.equal(runCfg.status, 2, runCfg.stderr);
  const runCfgJson = JSON.parse(runCfg.stdout);
  assert.equal(runCfgJson.stage, 'preflight');
  assert.equal(runCfgJson.executed, false);
  assert.deepEqual(runCfgJson.errors.map((error) => error.code), ['missing-probe-chrome']);
  assert.equal(fs.existsSync(teamRunDir), false, 'preflight 失败不得创建锁目录/锁文件');
  assert.equal(fs.existsSync(path.join(teamRunDir, 'chrome.lock')), false);

  // Illegal args always exit 2 with stderr and zero writes.
  for (const argv of [
    ['--unknown'],
    ['--run', '--dry-run'],
    ['--phase-timeout-ms', '0'],
    ['--probe-baseline', '-1'],
    ['--dry-run', '--report-out', 'r.json'],
    ['--run', '--verdict-out', 'v.json', '--verdict-out', 'w.json'],
    ['--run', '--out', 'a.json', '--out', 'b.json'],
    ['--in-window-timeout-ms', '-1'],
  ]) {
    const res = runNodeCli(RUNNER_CLI, argv, { cwd: emptyCwd });
    assert.equal(res.status, 2, JSON.stringify(argv));
    assert.ok(res.stderr.length > 0, JSON.stringify(argv));
  }
  assert.deepEqual(fs.readdirSync(emptyCwd), [], '参数错误不得写文件');
  assert.deepEqual(listTree(cwd).filter((entry) => entry.startsWith('team')), []);
});

// ---------------------------------------------------------------------------
// 7. reports/ write guard + input overwrite guard (API and CLI)
// ---------------------------------------------------------------------------

test('m397: reports/ write guard — default refused case-insensitively (API+CLI), --allow-reports-write only in temp dir; input overwrite refused; dry-run writes nothing', (t) => {
  const root = makeTempDir(t, 'm397-reports-guard-');
  const auditLike = path.join(root, 'auditLike');

  // API guard: case-insensitive reports segment and audit/reports containment.
  for (const target of ['reports/a.json', 'Reports/A.JSON', 'nested/REPORTS/out.json', 'out/reports/deep/x.json']) {
    const check = checkWritableTarget(target, { cwd: root, auditDir: auditLike });
    assert.equal(check.ok, false, target);
    assert.equal(check.code, 'reports-write-refused', target);
  }
  assert.equal(
    checkWritableTarget(path.join(auditLike, 'reports', 'x.json'), { cwd: root, auditDir: auditLike }).code,
    'reports-write-refused',
  );
  assert.equal(
    checkWritableTarget(path.join(auditLike, 'REPORTS', 'x.json'), { cwd: root, auditDir: auditLike }).code,
    'reports-write-refused',
  );
  assert.equal(checkWritableTarget('reports/a.json', { cwd: root, auditDir: auditLike, allowReportsWrite: true }).ok, true);
  assert.equal(checkWritableTarget(path.join(root, 'out', 'ok.json'), { cwd: root, auditDir: auditLike }).ok, true);
  assert.equal(checkWritableTarget('', { cwd: root, auditDir: auditLike }).ok, false);

  // Overwrite-input guard: case-insensitive in both argument orders / aliases.
  const inputPath = path.join(root, 'input.json');
  fs.writeFileSync(inputPath, '{"keep":true}\n', 'utf8');
  const inputUpper = inputPath.replace(/input\.json$/, 'INPUT.JSON');
  for (const target of [inputPath, inputUpper]) {
    const check = checkWritableTarget(target, { cwd: root, auditDir: auditLike, inputPaths: [inputPath] });
    assert.equal(check.ok, false, target);
    assert.equal(check.code, 'overwrite-input-refused', target);
  }

  // CLI: reports/ targets refused by default (case variants, nested), no files/dirs created.
  const cwd = makeTempDir(t, 'm397-reports-cli-');
  for (const rel of ['reports/summary.json', 'Reports/SUMMARY.JSON', 'nested/REPORTS/out.json']) {
    const target = path.join(cwd, rel);
    const res = runNodeCli(RUNNER_CLI, ['--out', target], { cwd });
    assert.equal(res.status, 2, rel);
    assert.ok(res.stderr.includes('reports/'), `${rel}: ${res.stderr}`);
    assert.equal(res.stdout, '', rel);
    assert.equal(fs.existsSync(target), false, rel);
  }
  // --run with --report-out under reports/ is refused before any output/write.
  {
    const outPath = path.join(cwd, 'out.json');
    const res = runNodeCli(RUNNER_CLI, [
      '--run', '--out', outPath, '--report-out', path.join(cwd, 'reports', 'r.json'),
    ], { cwd });
    assert.equal(res.status, 2);
    assert.ok(res.stderr.includes('reports/'), res.stderr);
    assert.equal(fs.existsSync(outPath), false);
    assert.equal(fs.existsSync(path.join(cwd, 'reports')), false);
  }
  assert.deepEqual(fs.readdirSync(cwd), [], '被拒绝的 reports 写入不得创建目录/文件');

  // --allow-reports-write only writes INSIDE the temp dir.
  {
    const target = path.join(cwd, 'reports', 'summary.json');
    const res = runNodeCli(RUNNER_CLI, ['--out', target, '--generated-at', FIXED_GENERATED_AT, '--allow-reports-write'], { cwd });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, '');
    assert.ok(res.stderr.includes('result: dryRun=true stage=dry-run'));
    assert.equal(fs.existsSync(target), true);
    assert.equal(path.resolve(target).startsWith(`${path.resolve(cwd)}${path.sep}`), true, 'reports 写入只允许发生在临时目录内');
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.stage, 'dry-run');
    assert.equal(parsed.ok, true);
    // --run preflight with --allow-reports-write writes the fail-closed preflight result inside temp reports.
    const preTarget = path.join(cwd, 'reports', 'preflight.json');
    const pre = runNodeCli(RUNNER_CLI, ['--run', '--out', preTarget, '--allow-reports-write'], { cwd });
    assert.equal(pre.status, 2, pre.stderr);
    const preJson = JSON.parse(fs.readFileSync(preTarget, 'utf8'));
    assert.equal(preJson.stage, 'preflight');
    assert.equal(preJson.exitCode, 2);
    assert.equal(preJson.ok, false);
    assert.equal(listTree(cwd).every((entry) => entry === 'reports/' || entry.startsWith('reports/')), true, '只允许写入临时目录内');
  }

  // CLI input-overwrite guard: --out aliasing --drivers-module refused in both flag orders and case variants.
  const inputDir = makeTempDir(t, 'm397-overwrite-');
  const modulePath = path.join(inputDir, 'drivers-module.mjs');
  const sourceText = 'export const runnerInput = { drivers: {} };\n';
  fs.writeFileSync(modulePath, sourceText, 'utf8');
  const moduleUpper = path.join(inputDir, 'DRIVERS-MODULE.MJS');
  for (const argv of [
    ['--drivers-module', modulePath, '--out', modulePath],
    ['--out', modulePath, '--drivers-module', modulePath],
    ['--drivers-module', modulePath, '--out', moduleUpper],
    ['--out', moduleUpper, '--drivers-module', modulePath],
  ]) {
    const res = runNodeCli(RUNNER_CLI, argv, { cwd: inputDir });
    assert.equal(res.status, 2, JSON.stringify(argv));
    assert.ok(res.stderr.includes('拒绝覆盖输入'), res.stderr);
    assert.equal(fs.readFileSync(modulePath, 'utf8'), sourceText, '输入驱动模块必须保持只读');
  }
  // Normal --out in temp + --drivers-module: input read-only, output only in temp.
  {
    const outPath = path.join(inputDir, 'out.json');
    const res = runNodeCli(RUNNER_CLI, [
      '--drivers-module', modulePath, '--out', outPath, '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: inputDir });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, '');
    const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.stage, 'dry-run');
    assert.equal(parsed.plan.drivers.source, 'drivers');
    assert.deepEqual(fs.readdirSync(inputDir).sort(), ['drivers-module.mjs', 'out.json']);
    assert.equal(fs.readFileSync(modulePath, 'utf8'), sourceText);
  }
});

// ---------------------------------------------------------------------------
// 8. Real M378 outerMeta: runner verify == M391 checkOuterMeta(m1) == M391 CLI PASS
// ---------------------------------------------------------------------------

test('m397: real M378 lock outerMeta (temp team dir) — runner verify, M391 checkOuterMeta(m1) and M391 CLI agree PASS; runner execute stops at missing artifacts fail-closed', async (t) => {
  const meta = cloneJson(sharedMeta);
  assert.equal(Object.prototype.hasOwnProperty.call(meta, 'lockHeldThroughoutOuterRun'), true, '真实 M378 wrapper 形状需带 lockHeldThroughoutOuterRun 别名');
  for (const field of M1_FORMAL_REQUIRED_OUTER_META_FIELDS) {
    assert.equal(Object.prototype.hasOwnProperty.call(meta, field), true, `M378 outerMeta 缺 ${field}`);
  }
  assert.equal(fs.existsSync(path.join(sharedRoot, 'team', 'chrome.lock')), false, '共享夹具的锁必须已按归属 rename 释放');
  const releasedFiles = fs.readdirSync(path.join(sharedRoot, 'team')).filter((name) => name.startsWith('chrome.lock.released-'));
  assert.equal(releasedFiles.length, 1);

  // Runner-side verifier (same function M369/M388 use).
  const verify = verifyM1WindowOuterMeta(meta);
  assert.equal(verify.ok, true, JSON.stringify(verify.errors));
  assert.equal(verify.windowValid, true);
  assert.equal(verify.exclusiveWindow, true);
  assert.equal(verify.structureOk, true);
  assert.deepEqual(verify.failedChecks, []);
  assert.deepEqual(verify.errors, []);
  assertDeepFrozen(verify);

  // M391 pure check: three checks, all pass.
  const m1 = checkOuterMeta(meta, { milestone: 'm1' });
  assert.equal(m1.ok, true, JSON.stringify(m1.problems));
  assert.equal(m1.milestone, 'm1');
  assert.deepEqual(m1.checks.map((check) => check.id), ['input.snapshot', 'm1.requiredFields27', 'm1.verifyM1WindowOuterMeta']);
  assert.equal(m1.checks.every((check) => check.ok === true && check.problems.length === 0), true);
  assert.deepEqual(m1.problems, []);
  assertDeepFrozen(m1);
  const m1Verify = checkById(m1, 'm1.verifyM1WindowOuterMeta');
  assert.equal(m1Verify.ok, verify.ok);
  assert.deepEqual(m1Verify.problems, []);

  // M391 CLI (real subprocess) agrees byte-for-byte and reads the input file read-only.
  const dir = makeTempDir(t, 'm397-m391-pass-');
  const metaPath = writeJson(dir, 'outerMeta.json', meta);
  const beforeText = fs.readFileSync(metaPath, 'utf8');
  const beforeTree = listTree(dir);
  const cli = runNodeCli(CHECK_OUTERMETA_CLI, ['--outer-meta', metaPath, '--milestone', 'm1', '--json'], { cwd: dir });
  assert.equal(cli.status, 0, `stdout=${cli.stdout}\nstderr=${cli.stderr}`);
  assert.equal(cli.stderr, '');
  const cliJson = JSON.parse(cli.stdout);
  assert.deepEqual(cliJson, JSON.parse(JSON.stringify(m1)), 'M391 CLI 输出必须与 checkOuterMeta 逐字段一致');
  assert.equal(fs.readFileSync(metaPath, 'utf8'), beforeText, 'M391 CLI 必须只读输入文件');
  assert.deepEqual(listTree(dir), beforeTree, 'M391 CLI 不得写任何文件');
  const cliStdin = runNodeCli(CHECK_OUTERMETA_CLI, ['--outer-meta', '-', '--json'], { cwd: dir, input: beforeText });
  assert.equal(cliStdin.status, 0, cliStdin.stderr);
  assert.deepEqual(JSON.parse(cliStdin.stdout), cliJson);

  // Runner execute mode with an injected lockDriver carrying this REAL outerMeta:
  // outerMeta verification agrees with M391 PASS, then the flow stops fail-closed
  // at missing in-window artifacts (never fabricates arm outputs).
  const team = makeTempTeam(t, 'm397-injected-pass-');
  const { drivers, calls } = makeCallerDriverSpies();
  const injected = makeInjectedRunnerOptions(team, {
    drivers,
    lockResult: makeInjectedLockResult(cloneJson(meta)),
  });
  const result = await runM1FormalWindowRunner(injected.options);
  assertFailClosedRunResult(result, 'injected real outerMeta pass');
  assert.equal(result.exitCode, 1);
  assert.equal(result.executed, true);
  assert.equal(result.stage, 'orchestrator');
  assert.equal(result.preLockPrep, true);
  assert.equal(result.orchestrator, null);
  assert.deepEqual(result.errors.map((error) => error.code), ['missing-window-artifacts']);
  assert.deepEqual(result.outerMeta, meta, 'runner 必须保留锁协议 outerMeta 严格快照');
  assert.equal(result.outerMetaVerification.ok, true, JSON.stringify(result.outerMetaVerification.errors));
  for (const key of ['ok', 'windowValid', 'exclusiveWindow', 'structureOk', 'failedChecks', 'errors']) {
    assert.deepEqual(
      result.outerMetaVerification[key],
      verify[key],
      `runner outerMetaVerification.${key} 必须与 M391 m1 verifyM1WindowOuterMeta 一致`,
    );
  }
  assert.equal(injected.getLockCalls(), 1);
  assert.equal(typeof injected.getLockArgs().runInWindow, 'function');
  assert.equal(injected.getLockArgs().windowId, WINDOW_ID);
  assert.deepEqual(calls, ['prepareWindow']);
  assert.equal(fs.existsSync(team.lockPath), false);
  assert.equal(result.lockProtocol.ok, true);
  assert.equal(result.lockProtocol.windowValid, true);
  assertDeepFrozen(result);
});

// ---------------------------------------------------------------------------
// 9. Full green synthetic execute path: runner -> M391 PASS; M380 reproduces bundle/report
// ---------------------------------------------------------------------------

test('m397: full green synthetic execute path (real M378+M369/M373) — runner outerMeta PASSES M391 CLI; M380 assembleM1Bundle reproduces identical bundle/report/outerMeta; options/deps read-only', async (t) => {
  const team = makeTempTeam(t, 'm397-green-');
  const clock = makeVirtualClock();
  const { fs: spyFs, calls: fsCalls } = makeSpyFs();
  const deps = makeGreenDeps();
  const depsBefore = JSON.stringify(deps);
  const lock = makeLockOptions(clock, spyFs);
  const tracked = makeTrackedDrivers(deps);
  const outcome = makeSuccessOutcome();
  const outcomeBefore = JSON.stringify(outcome);
  const options = {
    dryRun: false,
    windowId: WINDOW_ID,
    generatedAt: FIXED_GENERATED_AT,
    phaseTimeoutMs: M1_WINDOW_DEFAULT_PHASE_TIMEOUT_MS,
    teamDir: team.teamDir,
    drivers: tracked.drivers,
    lock,
    windowOutcome: outcome,
  };
  const optionKeysBefore = Object.keys(options).sort();
  const lockKeysBefore = Object.keys(lock).sort();
  const driverRefsBefore = Object.entries(options.drivers);
  const driverKeysBefore = Object.keys(tracked.drivers).sort();

  const result = await runM1FormalWindowRunner(options);

  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.dryRun, false);
  assert.equal(result.executed, true);
  assert.equal(result.stage, 'completed');
  assert.equal(result.windowValid, true);
  assert.equal(result.formalPass, true, JSON.stringify(result.verdict ? result.verdict.rejectedReasons : result.errors));
  assert.equal(result.overallPass, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.windowId, WINDOW_ID);
  assert.equal(result.generatedAt, FIXED_GENERATED_AT);
  assert.equal(result.preLockPrep, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assertDeepFrozen(result);

  // Inputs are read-only and never aliased into the result.
  assert.deepEqual(Object.keys(options).sort(), optionKeysBefore);
  assert.deepEqual(Object.keys(lock).sort(), lockKeysBefore);
  assert.equal('runInWindow' in lock, false, 'runner 不得把 runInWindow 写回调用方 lock');
  assert.equal('windowId' in lock, false);
  assert.deepEqual(Object.keys(tracked.drivers).sort(), driverKeysBefore);
  for (const [name, fn] of driverRefsBefore) assert.equal(options.drivers[name], fn, name);
  assert.equal(JSON.stringify(deps), depsBefore, 'deps 夹具不得被 runner 修改');
  assert.equal(JSON.stringify(outcome), outcomeBefore, 'windowOutcome 不得被 runner 修改');
  assert.deepEqual(cloneJson(deps), makeGreenDeps(), 'deps 必须保持合成夹具原样');

  // Driver order: prepareWindow pre-lock then the seven in-window arms; caller readOuterMeta never invoked.
  assert.deepEqual(tracked.calls.map((call) => call.name), M1_WINDOW_DRIVER_NAMES.slice(0, 8));
  assert.deepEqual(tracked.readOuterMetaCalls, [], 'runner 必须绑定锁协议 outerMeta，不得调用调用方 readOuterMeta');
  for (const call of tracked.calls) {
    assert.equal(call.phaseId, M1_WINDOW_DRIVER_PHASE_MAP[call.name], call.name);
    assert.equal(call.frozen, true, call.name);
    assert.equal(call.inWindow, call.name !== 'prepareWindow', call.name);
  }
  assert.deepEqual(
    tracked.calls.map((call) => call.name),
    ['prepareWindow', ...M1_FORMAL_WINDOW_RUN_IN_WINDOW_DRIVERS],
  );

  // Lock protocol: atomic wx create once, ownership rename release once, never unlink/rm.
  assert.equal(fsCalls.openSync.length, 1);
  assert.equal(fsCalls.openSync[0].flags, 'wx');
  assert.equal(fsCalls.openSync[0].path, team.lockPath);
  assert.equal(fsCalls.writeFileSync.length, 1);
  assert.equal(fsCalls.renameSync.length, 1);
  assert.equal(fsCalls.unlinkSync, 0);
  assert.equal(fsCalls.rmSync, 0);
  assert.equal(fs.existsSync(team.lockPath), false, '锁必须按归属 rename 释放');
  const released = fs.readdirSync(team.teamDir).filter((name) => name.startsWith('chrome.lock.released-'));
  assert.equal(released.length, 1);
  assert.equal(fsCalls.renameSync[0][0], team.lockPath);
  assert.equal(fsCalls.renameSync[0][1], path.join(team.teamDir, released[0]));
  assert.deepEqual(fs.readdirSync(team.slotsDir), [], 'slots 目录不得残留槽文件');

  // 27-field outerMeta + independent verification.
  const meta = result.outerMeta;
  for (const field of M1_FORMAL_REQUIRED_OUTER_META_FIELDS) {
    assert.equal(Object.prototype.hasOwnProperty.call(meta, field), true, `runner outerMeta 缺 ${field}`);
  }
  assert.equal(meta.windowValid, true);
  assert.equal(meta.exclusiveWindow, true);
  assert.deepEqual(meta.windowValidFailedChecks, []);
  assert.equal(meta.lockCreatedByWrapper, true);
  assert.equal(meta.lockHeldThroughout, true);
  assert.equal(meta.lockReleased, true);
  assert.equal(meta.lockExistsAfterRelease, false);
  assert.equal(meta.scriptExitCode, 0);
  assert.equal(meta.pageErrorsTotal, 0);
  assert.equal(meta.probesPass, true);
  assert.equal(meta.allLoadsOk, true);
  assert.equal(meta.functionalPass, true);
  assert.deepEqual(meta.sampleCounts, { ...SYNTHETIC_SAMPLE_COUNTS });
  const verify = result.outerMetaVerification;
  assert.equal(verify.ok, true, JSON.stringify(verify.errors));
  assert.equal(verify.windowValid, true);
  assert.equal(verify.exclusiveWindow, true);
  assert.equal(verify.structureOk, true);
  assert.deepEqual(verify.failedChecks, []);
  assert.deepEqual(verify.errors, []);

  // M391 pure check + CLI agree on the runner-produced outerMeta.
  const m1 = checkOuterMeta(meta, { milestone: 'm1' });
  assert.equal(m1.ok, true, JSON.stringify(m1.problems));
  const m1Verify = checkById(m1, 'm1.verifyM1WindowOuterMeta');
  assert.equal(m1Verify.ok, verify.ok);
  assert.deepEqual(m1Verify.problems, []);
  assert.equal(checkById(m1, 'm1.requiredFields27').ok, true);
  const m391Dir = makeTempDir(t, 'm397-green-m391-');
  const metaPath = writeJson(m391Dir, 'outerMeta.json', meta);
  const cli = runNodeCli(CHECK_OUTERMETA_CLI, ['--outer-meta', metaPath, '--milestone', 'm1', '--json'], { cwd: m391Dir });
  assert.equal(cli.status, 0, `stdout=${cli.stdout}\nstderr=${cli.stderr}`);
  assert.equal(cli.stderr, '');
  assert.deepEqual(JSON.parse(cli.stdout), JSON.parse(JSON.stringify(m1)), 'M391 CLI 必须通过 runner 产出的 outerMeta');

  // Orchestrator contract: 12 phases passed, report carries the exact same outerMeta.
  assert.equal(result.orchestrator.ok, true);
  assert.equal(result.orchestrator.state.status, 'passed');
  assert.equal(result.orchestrator.state.passedCount, 12);
  assert.equal(result.orchestrator.state.failedCount, 0);
  assert.deepEqual(result.orchestrator.phases.map((phase) => phase.id), [...M1_WINDOW_PHASE_IDS]);
  assert.ok(result.orchestrator.phases.every((phase) => phase.status === 'passed' && phase.failure === null));
  assert.equal(result.lockProtocol.ok, true);
  assert.equal(result.lockProtocol.windowValid, true);
  assert.equal(result.lockProtocol.release.released, true);
  assert.equal(result.lockProtocol.release.lockExistsAfterRelease, false);
  assert.equal(result.lockProtocol.inWindow.exitCode, 0);
  assert.deepEqual(result.report.outerMeta, meta);
  assert.equal('outerMeta' in result.bundle, false, 'bundle 由 producer 单独接收 outerMeta');

  // M380 cross-tool contract: assembling the SAME raw inputs + outerMeta yields
  // an identical bundle, outerMeta, report and verdict (M347/M1 producer/evaluator).
  const sources = makeM380Sources(deps, meta);
  const assembled = assembleM1Bundle(sources);
  assert.equal(assembled.ok, true, JSON.stringify(assembled.errors));
  assert.equal(assembled.reportRequested, false);
  assert.deepEqual(assembled.bundle, result.bundle, 'M380 装配结果必须与 runner/M369 的 M347 bundle 逐字段一致');
  assert.deepEqual(assembled.outerMeta, result.outerMeta);
  assert.equal(assembled.report, null);
  assert.equal(assembled.formalPass, null);
  assertDeepFrozen(assembled);
  const withReport = assembleM1Bundle(sources, { report: true });
  assert.equal(withReport.ok, true, JSON.stringify(withReport.errors));
  assert.equal(withReport.reportRequested, true);
  assert.deepEqual(withReport.bundle, result.bundle);
  assert.deepEqual(withReport.outerMeta, result.outerMeta);
  assert.deepEqual(withReport.report, result.report, 'M380 --report 报告必须与 runner 产出一致');
  assert.deepEqual(withReport.verdict, result.verdict, 'M380 裁决必须与 runner/M1 evaluator 一致');
  assert.equal(withReport.formalPass, true);
  assert.deepEqual(withReport.crossCheck, {
    performed: true,
    match: true,
    producerFormalPass: true,
    evaluatorFormalPass: true,
  });
  assertDeepFrozen(withReport);
  assert.deepEqual(sources.outerMeta, result.outerMeta, 'M380 装配不得修改 source outerMeta');
  // Non-alias check: result bundles are frozen independent copies.
  assert.notEqual(result.bundle, assembled.bundle);
});

// ---------------------------------------------------------------------------
// 10. 27-field deletion matrix: M391 agreement + lockHeldThroughout alias pin
// ---------------------------------------------------------------------------

test('m397: M391 agreement — deleting any of the 27 required fields rejects in both tools with identical verify problems; lockHeldThroughout alias semantics pinned', (t) => {
  assert.equal(M1_FORMAL_REQUIRED_OUTER_META_FIELDS.length, 27);
  assert.equal(Object.prototype.hasOwnProperty.call(sharedMeta, 'lockHeldThroughoutOuterRun'), true);

  for (const field of M1_FORMAL_REQUIRED_OUTER_META_FIELDS) {
    const meta = cloneJson(sharedMeta);
    delete meta[field];
    const before = JSON.stringify(meta);
    const verify = verifyM1WindowOuterMeta(meta);
    const m1 = checkOuterMeta(meta, { milestone: 'm1' });
    assert.equal(m1.ok, false, `M391 删 ${field} 必须拒绝`);
    const required = checkById(m1, 'm1.requiredFields27');
    assert.equal(required.ok, false, `requiredFields27 删 ${field} 必须拒绝`);
    assert.ok(
      required.problems.some((problem) => problem.includes(`outerMeta.${field}`)),
      `删 ${field}: ${JSON.stringify(required.problems)}`,
    );
    const m1Verify = checkById(m1, 'm1.verifyM1WindowOuterMeta');
    assert.equal(m1Verify.ok, verify.ok, `删 ${field}: M391 verify 判定必须等于 verifyM1WindowOuterMeta.ok`);
    // Real M378 outerMeta carries the lockHeldThroughoutOuterRun alias, so the
    // M369 verifier shape accepts a missing lockHeldThroughout (requiredFields27
    // still rejects it); every other deleted field fails structureOk -> verify rejects.
    const expectedVerifyOk = field === 'lockHeldThroughout';
    assert.equal(
      verify.ok,
      expectedVerifyOk,
      `删 ${field}: verify.ok 期望 ${expectedVerifyOk}（${JSON.stringify(verify.errors)}）`,
    );
    if (verify.ok) {
      assert.equal(verify.structureOk, true);
      assert.deepEqual(m1Verify.problems, []);
    } else {
      assert.equal(verify.structureOk, false, `删 ${field}: structureOk 必须 false`);
      assert.deepEqual(
        m1Verify.problems,
        verify.errors.map(formatStructuredError),
        `删 ${field}: M391 verify problems 必须与 verify errors 逐项一致`,
      );
      assert.deepEqual(m1Verify.problems, dedupeStrings(verify.errors.map(formatStructuredError)));
    }
    assert.equal(JSON.stringify(meta), before, `删 ${field}: 校验不得修改输入`);
  }

  // CLI sampling: real subprocess exit code 1 + field-for-field verdict equality.
  const dir = makeTempDir(t, 'm397-m391-delete-');
  for (const field of ['pageErrorsTotal', 'lockHeldThroughout', 'sampleCounts', 'probes']) {
    const meta = cloneJson(sharedMeta);
    delete meta[field];
    const metaPath = writeJson(dir, `del-${field}.json`, meta);
    const beforeText = fs.readFileSync(metaPath, 'utf8');
    const expected = checkOuterMeta(meta, { milestone: 'm1' });
    const verify = verifyM1WindowOuterMeta(meta);
    const cli = runNodeCli(CHECK_OUTERMETA_CLI, ['--outer-meta', metaPath, '--milestone', 'm1', '--json'], { cwd: dir });
    assert.equal(cli.status, 1, `${field}: stdout=${cli.stdout}\nstderr=${cli.stderr}`);
    assert.equal(cli.stderr, '');
    const cliJson = JSON.parse(cli.stdout);
    assert.deepEqual(cliJson, JSON.parse(JSON.stringify(expected)), field);
    assert.equal(cliJson.ok, false, field);
    assert.equal(checkById(cliJson, 'm1.requiredFields27').ok, false, field);
    assert.equal(checkById(cliJson, 'm1.verifyM1WindowOuterMeta').ok, verify.ok, field);
    assert.equal(fs.readFileSync(metaPath, 'utf8'), beforeText, 'M391 CLI 输入只读');
  }
});

// ---------------------------------------------------------------------------
// 11. Mutation matrix: M391 + runner execute-mode verdict agreement
// ---------------------------------------------------------------------------

test('m397: M391 + runner execute-mode agreement on type/boundary/self-report/probe mutations (both reject, same error codes, exit 1, zero driver/lock side effects)', async (t) => {
  const mutationCases = [
    ['missing-required-field', (m) => { delete m.preLockProbeRequired; }],
    ['windowValid-false', (m) => { m.windowValid = false; }],
    ['windowValid-string', (m) => { m.windowValid = 'true'; }],
    ['exclusiveWindow-false', (m) => { m.exclusiveWindow = false; }],
    ['windowValidFailedChecks-nonempty', (m) => { m.windowValidFailedChecks = ['sync']; }],
    ['windowValidChecks-false-entry', (m) => { m.windowValidChecks = { ...m.windowValidChecks, slotsBeforeLockZero: false }; }],
    ['fatalError-nonempty', (m) => { m.fatalError = 'boom'; }],
    ['slotsBeforeLock-one', (m) => { m.slotsBeforeLock = 1; }],
    ['drainTimedOut-number', (m) => { m.drainTimedOut = 0; }],
    ['lockCreatedByWrapper-string', (m) => { m.lockCreatedByWrapper = 'true'; }],
    ['preChromeCount-string', (m) => { m.preChromeCount = '0'; }],
    ['preSlotsBeforeLock-fraction', (m) => { m.preSlotsBeforeLock = 0.5; }],
    ['postSlotsBeforeRelease-one', (m) => { m.postSlotsBeforeRelease = 1; }],
    ['outerLockMissingCount-one', (m) => { m.outerLockMissingCount = 1; }],
    ['foreignAccountingConsistent-false', (m) => { m.foreignAccountingConsistent = false; }],
    ['probesPass-string', (m) => { m.probesPass = 'true'; }],
    ['maxLoadPctObserved-negative', (m) => { m.maxLoadPctObserved = -1; }],
    ['scriptExitCode-one', (m) => { m.scriptExitCode = 1; }],
    ['pageErrorsTotal-one', (m) => { m.pageErrorsTotal = 1; }],
    ['contextLeakMax-one', (m) => { m.contextLeakMax = 1; }],
    ['lockExistsAfterRelease-true', (m) => { m.lockExistsAfterRelease = true; }],
    ['sampleCounts-cold-deck-string', (m) => { m.sampleCounts['cold-deck'] = '16'; }],
    ['sampleCounts-missing-block', (m) => { delete m.sampleCounts['steady-battle']; }],
    ['probes-preLock-missing', (m) => { delete m.probes.preLock; }],
    ['probes-preWindow-pass-missing', (m) => { delete m.probes.preWindow.pass; }],
    ['probes-postWindow-ratioValues-string', (m) => { m.probes.postWindow.ratioValues = [1.01, '1.02']; }],
    ['preWindow-ratio-1.3', (m) => { m.probes.preWindow.ratioValues = [1.3]; }],
    ['postWindow-ratio-0.7', (m) => { m.probes.postWindow.ratioValues = [0.7]; }],
    ['preLock-maxDeviationPct-25-boundary', (m) => { m.probes.preLock.maxDeviationPct = 25; }],
    ['preLock-ratioValues-empty', (m) => { m.probes.preLock.ratioValues = []; }],
    ['probesPass-true-with-invalid-probe', (m) => { m.probes.preWindow.ratioValues = [1.3]; }],
  ];
  assert.equal(mutationCases.length >= 25, true);

  for (const [name, mutate] of mutationCases) {
    const meta = cloneJson(sharedMeta);
    mutate(meta);
    const before = JSON.stringify(meta);
    const verify = verifyM1WindowOuterMeta(meta);
    const m1 = checkOuterMeta(meta, { milestone: 'm1' });
    assert.equal(verify.ok, false, `${name}: verifyM1WindowOuterMeta 必须拒绝`);
    assert.equal(m1.ok, false, `${name}: M391 m1 预检必须拒绝`);
    const expectsFieldFailure = name === 'missing-required-field';
    const required = checkById(m1, 'm1.requiredFields27');
    assert.equal(required.ok, !expectsFieldFailure, `${name}: requiredFields27 判定`);
    const m1Verify = checkById(m1, 'm1.verifyM1WindowOuterMeta');
    assert.equal(m1Verify.ok, verify.ok, `${name}: M391 verify 判定必须等于 verifyM1WindowOuterMeta.ok`);
    assert.equal(m1Verify.ok, false, name);
    assert.deepEqual(
      m1Verify.problems,
      verify.errors.map(formatStructuredError),
      `${name}: M391 verify problems 必须与 verify errors 逐项一致`,
    );
    assert.deepEqual(m1Verify.problems, dedupeStrings(verify.errors.map(formatStructuredError)), name);
    assert.ok(m1.problems.some((problem) => problem.startsWith('[m1.verifyM1WindowOuterMeta] ')), name);
    assert.equal(
      m1.problems.some((problem) => problem.startsWith('[m1.requiredFields27] ')),
      expectsFieldFailure,
      name,
    );
    assert.equal(JSON.stringify(meta), before, `${name}: 校验不得修改输入`);
  }

  // Runner execute-mode agreement on a representative subset (each has zero
  // driver/lock side effects because the injected lockDriver never touches fs).
  const runnerCaseNames = new Set([
    'missing-required-field',
    'windowValid-false',
    'drainTimedOut-number',
    'preWindow-ratio-1.3',
    'fatalError-nonempty',
    'sampleCounts-missing-block',
  ]);
  const runnerCases = mutationCases.filter(([name]) => runnerCaseNames.has(name));
  assert.equal(runnerCases.length, runnerCaseNames.size);
  const team = makeTempTeam(t, 'm397-injected-reject-');

  for (const [name, mutate] of runnerCases) {
    const meta = cloneJson(sharedMeta);
    mutate(meta);
    const before = JSON.stringify(meta);
    const verify = verifyM1WindowOuterMeta(meta);
    const m1 = checkOuterMeta(meta, { milestone: 'm1' });
    const { drivers, calls } = makeCallerDriverSpies();
    const injected = makeInjectedRunnerOptions(team, {
      drivers,
      lockResult: makeInjectedLockResult(cloneJson(meta)),
    });
    const result = await runM1FormalWindowRunner(injected.options);
    assertFailClosedRunResult(result, name);
    assert.equal(result.exitCode, 1, name);
    assert.equal(result.stage, 'outer-meta', name);
    assert.equal(result.executed, true, name);
    assert.equal(result.preLockPrep, true, name);
    assert.equal(result.orchestrator, null, name);
    assert.equal(injected.getLockCalls(), 1, name);
    assert.deepEqual(calls, ['prepareWindow'], name);
    assert.equal(fs.existsSync(team.lockPath), false, name);
    assert.equal(result.outerMetaVerification.ok, false, name);
    for (const key of ['ok', 'windowValid', 'exclusiveWindow', 'structureOk', 'failedChecks', 'errors']) {
      assert.deepEqual(
        result.outerMetaVerification[key],
        verify[key],
        `${name}: runner outerMetaVerification.${key} 必须与 M391 verify 一致`,
      );
    }
    assert.deepEqual(result.outerMeta, JSON.parse(before), `${name}: runner 必须保留 outerMeta 严格快照`);
    const errorCodes = result.errors.map((error) => error.code);
    for (const verifyError of verify.errors) {
      assert.ok(
        errorCodes.includes(verifyError.code),
        `${name}: runner errors 缺 verify code ${verifyError.code} => ${JSON.stringify(errorCodes)}`,
      );
    }
    const verifyCodes = new Set(verify.errors.map((verifyError) => verifyError.code));
    for (const error of result.errors) {
      assert.equal(error.stage, 'outer-meta', name);
      assert.equal(typeof error.code, 'string', name);
      assert.equal(typeof error.message, 'string', name);
      // verify-derived errors keep source 'window-orchestrator'; runner's own error keeps the runner tool.
      assert.equal(
        error.source,
        verifyCodes.has(error.code) ? 'window-orchestrator' : M1_FORMAL_WINDOW_RUN_TOOL,
        `${name}: error.source for ${error.code}`,
      );
    }
    if (meta.windowValid !== true || meta.exclusiveWindow !== true) {
      assert.ok(errorCodes.includes('outer-meta-window-claim-invalid'), name);
    }
    // M391 CLI on the same mutated outerMeta agrees field-for-field.
    const dir = makeTempDir(t, `m397-m391-reject-${name}-`);
    const metaPath = writeJson(dir, 'outerMeta.json', meta);
    const beforeText = fs.readFileSync(metaPath, 'utf8');
    const cli = runNodeCli(CHECK_OUTERMETA_CLI, ['--outer-meta', metaPath, '--milestone', 'm1', '--json'], { cwd: dir });
    assert.equal(cli.status, 1, `${name}: stdout=${cli.stdout}\nstderr=${cli.stderr}`);
    assert.equal(cli.stderr, '');
    const cliJson = JSON.parse(cli.stdout);
    assert.deepEqual(cliJson, JSON.parse(JSON.stringify(m1)), `${name}: M391 CLI 判定必须等于 checkOuterMeta`);
    assert.equal(cliJson.ok, false, name);
    assert.equal(checkById(cliJson, 'm1.verifyM1WindowOuterMeta').ok, false, name);
    assert.equal(fs.readFileSync(metaPath, 'utf8'), beforeText, `${name}: M391 CLI 输入只读`);
  }
  assert.deepEqual(fs.readdirSync(team.slotsDir), []);
});

// ---------------------------------------------------------------------------
// 12. Input read-only, single-read getters, hostile inputs fail closed
// ---------------------------------------------------------------------------

test('m397: input read-only — single-read getters, hostile/cyclic/NaN inputs fail closed in both tools without throwing or mutating; runner options/drivers/lock/outcome untouched', async (t) => {
  // Single-read getters: both verifiers snapshot exactly once.
  {
    let verifyReads = 0;
    const metaVerify = cloneJson(sharedMeta);
    Object.defineProperty(metaVerify, 'windowValid', {
      enumerable: true,
      configurable: true,
      get() { verifyReads += 1; return true; },
    });
    const verified = verifyM1WindowOuterMeta(metaVerify);
    assert.equal(verified.ok, true, JSON.stringify(verified.errors));
    assert.equal(verifyReads, 1, 'verifyM1WindowOuterMeta 必须单次读取每个字段');

    let m391Reads = 0;
    const metaM391 = cloneJson(sharedMeta);
    Object.defineProperty(metaM391, 'windowValid', {
      enumerable: true,
      configurable: true,
      get() { m391Reads += 1; return true; },
    });
    const checked = checkOuterMeta(metaM391, { milestone: 'm1' });
    assert.equal(checked.ok, true, JSON.stringify(checked.problems));
    assert.equal(m391Reads, 1, 'M391 checkOuterMeta 必须单次读取每个字段');
  }

  // Hostile inputs: both fail closed without throwing; M391 snapshot reports failure.
  const cyclic = cloneJson(sharedMeta);
  cyclic.self = cyclic;
  const throwingGetter = cloneJson(sharedMeta);
  Object.defineProperty(throwingGetter, 'preChromeCount', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('getter boom'); },
  });
  const nanMeta = cloneJson(sharedMeta);
  nanMeta.maxLoadPctObserved = NaN;
  const undefinedField = cloneJson(sharedMeta);
  undefinedField.preChromeCount = undefined;
  const nullProto = Object.assign(Object.create(null), { windowValid: true });
  const snapshotHostileInputs = [
    ['cyclic', cyclic],
    ['throwing-getter', throwingGetter],
    ['NaN', nanMeta],
    ['undefined-field', undefinedField],
    ['object-create-null', nullProto],
  ];
  const shapeHostileInputs = [
    ['null', null],
    ['array', []],
    ['string', 'outerMeta'],
    ['number', 42],
  ];
  for (const [name, input] of [...snapshotHostileInputs, ...shapeHostileInputs]) {
    let verified;
    assert.doesNotThrow(() => { verified = verifyM1WindowOuterMeta(input); }, `verify ${name} 不得抛错`);
    let checked;
    assert.doesNotThrow(() => { checked = checkOuterMeta(input, { milestone: 'm1' }); }, `M391 ${name} 不得抛错`);
    assert.equal(verified.ok, false, `verify ${name} 必须拒绝`);
    assert.equal(checked.ok, false, `M391 ${name} 必须拒绝`);
    assert.equal(checked.checks[0].id, 'input.snapshot', name);
    assert.ok(verified.errors.length > 0, name);
    for (const error of verified.errors) {
      assert.equal(typeof error.code, 'string', name);
      assert.equal(typeof error.message, 'string', name);
    }
  }
  // Snapshot-level failures never pretend a measured 0 / pass and skip later checks.
  for (const [name, input] of snapshotHostileInputs) {
    const verified = verifyM1WindowOuterMeta(input);
    const checked = checkOuterMeta(input, { milestone: 'm1' });
    assert.equal(checked.checks.length, 1, `${name}: 快照失败后不再执行后续检查`);
    assert.equal(checked.checks[0].ok, false, `${name}: M391 input.snapshot 必须失败`);
    assert.equal(checked.checks[0].problems.length > 0, true, name);
    assert.equal(verified.structureOk, false, `${name}: verify 必须结构化拒绝`);
  }
  // Valid JSON non-object values pass the snapshot, then fail required fields + verifier identically.
  for (const [name, input] of shapeHostileInputs) {
    const verified = verifyM1WindowOuterMeta(input);
    const checked = checkOuterMeta(input, { milestone: 'm1' });
    assert.equal(checked.checks[0].ok, true, `${name}: 合法 JSON 值快照应通过`);
    assert.equal(checked.checks.length, 3, name);
    assert.equal(checkById(checked, 'm1.requiredFields27').ok, false, name);
    assert.equal(checkById(checked, 'm1.verifyM1WindowOuterMeta').ok, false, name);
    assert.deepEqual(
      checkById(checked, 'm1.verifyM1WindowOuterMeta').problems,
      verified.errors.map(formatStructuredError),
      `${name}: M391 verify problems 必须与 verify errors 逐项一致`,
    );
  }
  // Cyclic input is not mutated / polluted by either snapshotter.
  assert.equal(cyclic.self, cyclic);

  // Runner options/drivers/lock/outcome are not mutated by plan/dry-run, results are independent copies.
  const team = makeTempTeam(t, 'm397-readonly-');
  const { drivers } = makeCallerDriverSpies();
  const options = {
    drivers,
    teamDir: team.teamDir,
    lock: { probeChrome: async () => 0, probeBaseline: PROBE_BASELINE },
    windowOutcome: { exitCode: 0 },
  };
  const snapshot = JSON.stringify({
    keys: Object.keys(options).sort(),
    teamDir: options.teamDir,
    lockKeys: Object.keys(options.lock).sort(),
    outcome: options.windowOutcome,
  });
  const plan = buildM1FormalWindowRunPlan(options);
  const planJson = JSON.stringify(plan);
  const dry = await runM1FormalWindowRunner(options);
  assert.equal(JSON.stringify({
    keys: Object.keys(options).sort(),
    teamDir: options.teamDir,
    lockKeys: Object.keys(options.lock).sort(),
    outcome: options.windowOutcome,
  }), snapshot, 'options/drivers/lock/outcome 不得被修改');
  assert.equal('runInWindow' in options.lock, false);
  assert.equal('windowId' in options.lock, false);
  assert.notEqual(dry.plan, plan, 'dry-run result.plan 必须是独立副本，不与外部 plan 共享引用');
  assert.notEqual(dry.errors, dry.plan.errors, 'result.errors 不得与 plan.errors 共享数组引用');
  assert.equal(JSON.stringify(plan), planJson, '外部 plan 在 dry-run 后保持不变');
  assert.deepEqual(dry.plan, JSON.parse(planJson));
  assertDeepFrozen(plan);
  assertDeepFrozen(dry);
});

// ---------------------------------------------------------------------------
// 13. No side effects outside temp dirs
// ---------------------------------------------------------------------------

test('m397: no side effects outside temp dirs — audit/reports tree unchanged, temp lock released, runner stays pure Node/LF', () => {
  assert.deepEqual(listTree(AUDIT_REPORTS_ROOT), REPORTS_TREE_AT_LOAD, '仅允许写临时目录：audit/reports 树必须与文件加载时完全一致');
  assert.equal(REPORTS_TREE_AT_LOAD.some((entry) => entry.includes('m397')), false);

  const runnerSource = fs.readFileSync(RUNNER_CLI, 'utf8');
  const checkerSource = fs.readFileSync(CHECK_OUTERMETA_CLI, 'utf8');
  assert.equal(runnerSource.includes('\r'), false, 'formal-window-run.mjs 必须为纯 LF');
  assert.equal(checkerSource.includes('\r'), false, 'check-outermeta.mjs 必须为纯 LF');
  assert.equal(/\bfrom\s+['"]node:child_process['"]|spawnSync|execSync/.test(runnerSource), false, 'runner 不得启动子进程');
  assert.equal(/\bplaywright\b|\bpuppeteer\b|\.launch\s*\(/.test(runnerSource), false, 'runner 不得启动浏览器');
  assert.equal(/lowpoly-game/.test(runnerSource), false, 'runner 不得硬编码宿主仓库/真实 .team 路径');
  assert.equal(/path\.join\([^)]*['"]\.team/.test(runnerSource), false, 'runner 不得默认解析真实 .team 目录');

  // Shared real-driver outerMeta team dir: exactly one ownership-renamed release, no lock left.
  if (sharedRoot) {
    const teamDir = path.join(sharedRoot, 'team');
    assert.equal(fs.existsSync(path.join(teamDir, 'chrome.lock')), false, '临时 team 目录不得残留 chrome.lock');
    const released = fs.readdirSync(teamDir).filter((name) => name.startsWith('chrome.lock.released-'));
    assert.equal(released.length, 1);
    assert.deepEqual(fs.readdirSync(path.join(teamDir, 'slots')), []);
  }
});
