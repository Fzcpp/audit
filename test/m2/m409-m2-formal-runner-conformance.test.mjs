// M409: independent cross-tool conformance test for the M2 formal single-window
// runner (tools/m2/formal-window-run.mjs, M387) against its collaborators:
//   - M360 tools/m2/formal-window-orchestrator.mjs (10-phase plan / actions / outerMeta verify)
//   - M378 tools/harness/formal-window-lock-driver.mjs (lock protocol + 27-field outerMeta)
//   - M391 tools/harness/check-outermeta.mjs (outerMeta preflight CLI, m2 verdict)
//   - M370 tools/m2/assemble-formal-bundle.mjs (bundle assembly CLI / report / verdict)
//
// Purity boundary: pure Node only. No Chrome/Playwright, no child browser, no
// real `.team/chrome.lock` / `.team/slots/` (every lock/slot file lives in a
// fresh os.tmpdir() team directory removed in t.after), no writes under
// audit/reports/, LF-only. Hard-gate thresholds are never inlined here: locked
// thresholds/clean-window policy/knobs are compared field-by-field against the
// exported module sources, callers can only tighten knobs (never relax them),
// and any override must be rejected (threshold-override-rejected).
//
// Every fixture number is a SYNTHETIC test fixture exercising assembly /
// producer / evaluator / verifier logic; it is NOT measured evidence and must
// never be published as an M2 formal window result.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  M2_FORMAL_WINDOW_RUN,
  M2_FORMAL_WINDOW_RUN_DEFAULT_OWNER,
  M2_FORMAL_WINDOW_RUN_DEFAULT_TASK,
  M2_FORMAL_WINDOW_RUN_DRIVER_MODULE_EXPORT,
  M2_FORMAL_WINDOW_RUN_EXIT_CODES,
  M2_FORMAL_WINDOW_RUN_KIND,
  M2_FORMAL_WINDOW_RUN_LOCK_PLAN_KIND,
  M2_FORMAL_WINDOW_RUN_LOCK_PLAN_SCHEMA_VERSION,
  M2_FORMAL_WINDOW_RUN_LOCK_PROTOCOL_STEPS,
  M2_FORMAL_WINDOW_RUN_PLAN_KIND,
  M2_FORMAL_WINDOW_RUN_PLAN_SCHEMA_VERSION,
  M2_FORMAL_WINDOW_RUN_SAMPLE_COUNT_BLOCKS,
  M2_FORMAL_WINDOW_RUN_SCHEMA_VERSION,
  M2_FORMAL_WINDOW_RUN_TELEMETRY_KEYS,
  buildM2FormalWindowRunPlan,
  parseArgs,
  runM2FormalWindowEndToEnd,
} from '../../tools/m2/formal-window-run.mjs';
import {
  M2_WINDOW_DEFAULT_PHASE_TIMEOUT_MS,
  M2_WINDOW_DEFAULT_WINDOW_ID,
  M2_WINDOW_DRIVER_NAMES,
  M2_WINDOW_DRIVER_PHASE_MAP,
  M2_WINDOW_IN_WINDOW_PHASE_IDS,
  M2_WINDOW_ORCHESTRATOR,
  M2_WINDOW_ORCHESTRATOR_KIND,
  M2_WINDOW_ORCHESTRATOR_SCHEMA_VERSION,
  M2_WINDOW_PHASE_IDS,
  M2_WINDOW_PHASES,
  M2_WINDOW_PLAN_KIND,
  M2_WINDOW_PLAN_SCHEMA_VERSION,
  buildM2WindowPlan,
  runM2FormalWindow,
  verifyWindowOuterMeta,
} from '../../tools/m2/formal-window-orchestrator.mjs';
import {
  FORMAL_WINDOW_LOCK_DEFAULTS,
  FORMAL_WINDOW_LOCK_EXIT_CODES,
  FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS,
  runFormalWindowLockDriver,
} from '../../tools/harness/formal-window-lock-driver.mjs';
import {
  CHECK_OUTERMETA_EXIT_CODES,
  MILESTONES,
  checkOuterMeta,
} from '../../tools/harness/check-outermeta.mjs';
import { M1_FORMAL_REQUIRED_OUTER_META_FIELDS } from '../../tools/m1/formal-gate-schema.mjs';
import { DEFAULT_WINDOW_POLICY } from '../../src/perf-gate/window-validator.mjs';
import {
  M2_FORMAL_GAMES,
  M2_FORMAL_PREFERRED_GAMES,
  M2_FORMAL_REPORT_KIND,
  M2_FORMAL_REQUIRED_LIVE_FIELDS,
  M2_FORMAL_REQUIRED_OUTER_META_FIELDS,
  M2_FORMAL_REQUIRED_REGION,
  M2_FORMAL_SCHEMA_VERSION,
  M2_THRESHOLDS,
} from '../../tools/m2/formal-gate-schema.mjs';
import { COLD_DECK_REQUIRED_OUTER_META_FIELDS } from '../../tools/m2/cold-deck-timing.mjs';
import {
  ARM_INPUT_KEYS,
  OPTIONAL_PART_KEYS,
  SOURCE_ALLOWED_KEYS,
  assembleFormalBundle,
  verdictFingerprintsMatch,
} from '../../tools/m2/assemble-formal-bundle.mjs';
import { createM2FormalWindowDrivers } from '../../tools/m2/formal-window-drivers.mjs';
import { buildOptInP0Section } from '../../tools/m2/optin-arm.mjs';
import {
  M2_MEASUREMENT_BUNDLE_KIND,
  M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
  normalizeM2MeasurementBundle,
  produceM2FormalGateReport,
} from '../../tools/m2/formal-gate-producer.mjs';
import {
  M2_FORMAL_REQUIRED_GATE_COUNT,
  M2_FORMAL_VERDICT_SCHEMA_VERSION,
} from '../../tools/m2/formal-gate-evaluator.mjs';
import {
  installUnhandledRejectionHookInPage,
  readUnhandledRejectionsInPage,
  whiteScreenProbeInPage,
} from '../../tools/m2/pageerror-collect.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const RUNNER_CLI = path.join(AUDIT_DIR, 'tools', 'm2', 'formal-window-run.mjs');
const CHECK_OUTERMETA_CLI = path.join(AUDIT_DIR, 'tools', 'harness', 'check-outermeta.mjs');
const ASSEMBLE_CLI = path.join(AUDIT_DIR, 'tools', 'm2', 'assemble-formal-bundle.mjs');
const ORCHESTRATOR_SOURCE = path.join(AUDIT_DIR, 'tools', 'm2', 'formal-window-orchestrator.mjs');
const ASSEMBLE_SOURCE = path.join(AUDIT_DIR, 'tools', 'm2', 'assemble-formal-bundle.mjs');
const AUDIT_REPORTS_ROOT = path.join(AUDIT_DIR, 'reports');
const REPORTS_TREE_AT_LOAD = listTree(AUDIT_REPORTS_ROOT);

const WINDOW_ID = 'win-m409';
const FIXED_GENERATED_AT = '2026-12-26T00:00:00.000Z';
const TOKEN = 'm409-test-token-0123456789abcdef';
const PROBE_BASELINE = 100;
const EXPECTED_COLD_SAMPLES = 16;
const SYNTHETIC_DISCLAIMER = 'synthetic m409 conformance fixture only (not real measured evidence)';
const SYNTHETIC_SAMPLE_COUNTS = Object.freeze({
  'cold-deck': 16,
  'cold-battle': 16,
  'steady-deck': 32,
  'steady-battle': 32,
});
const SIDE_CAR_COUNTS = Object.freeze({
  'cold-battle': 16,
  'steady-deck': 32,
  'steady-battle': 32,
});
const VALID_TELEMETRY = Object.freeze({
  contextsOpenAtEnd: 0,
  openContextsAfterClose: 0,
  contextLeakMax: 0,
  contextTrackingValid: true,
});
const BUNDLE_FILES = Object.freeze({
  'compat/typora-compat.js': '/* synthetic compat fixture (m409 e2e) */ globalThis.__compat = 1;',
  'runtime/typora-runtime.js': '/* synthetic runtime fixture (m409 e2e) */ globalThis.__runtime = 1;',
});
const BUNDLE_ROLES = Object.freeze({
  runtime: 'runtime/typora-runtime.js',
  compat: 'compat/typora-compat.js',
});
const EXPECTED_M2_CHECK_IDS = Object.freeze([
  'input.snapshot',
  'm2.requiredFields27',
  'm2.verifyWindowOuterMeta',
  'm2.m344ValidateColdDeckOuterMeta',
  'm2.m339ValidateOuterMeta',
  'm2.m346VerifyOuterMeta',
]);
const EXPECTED_POST_WINDOW_PHASE_IDS = Object.freeze([
  'outer-meta',
  'cold-deck-binding',
  'bundle-assembly',
  'producer',
  'evaluator',
]);

let sharedRoot = null;
let sharedLockResult = null;
let sharedMeta = null;

before(async () => {
  sharedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm409-shared-'));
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

function makeTempTeam(t, prefix = 'm409-team-') {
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

function extractJsonFromText(text) {
  const start = text.indexOf('{');
  assert.ok(start >= 0, 'expected JSON object in text');
  return JSON.parse(text.slice(start));
}

function thresholdsView() {
  return {
    frameMs: { target: M2_THRESHOLDS.frameMs.target, upper: M2_THRESHOLDS.frameMs.upper },
    wallToSettled: { target: M2_THRESHOLDS.wallToSettled.target, upper: M2_THRESHOLDS.wallToSettled.upper },
  };
}

function makeDriverSpies() {
  const calls = [];
  const drivers = {};
  for (const name of M2_WINDOW_DRIVER_NAMES) {
    drivers[name] = async (ctx) => {
      calls.push({
        name,
        phaseId: ctx && ctx.phaseId !== undefined ? ctx.phaseId : null,
        inWindow: ctx && ctx.inWindow !== undefined ? ctx.inWindow : null,
        frozen: Object.isFrozen(ctx),
      });
      throw new Error(`driver ${name} must not be invoked on this path`);
    };
  }
  return { drivers, calls };
}

function assertFailClosedResult(result, label, expectedStage = 'preflight') {
  assert.equal(result.ok, false, `${label}: ok 必须 false`);
  assert.equal(result.dryRun, false, `${label}: dryRun 必须 false`);
  assert.equal(result.executed, false, `${label}: executed 必须 false`);
  assert.equal(result.stage, expectedStage, `${label}: stage`);
  assert.equal(result.exitCode, M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR, `${label}: exitCode 必须 2`);
  assert.equal(result.formalPass, false, label);
  assert.equal(result.windowValid, false, label);
  assert.equal(result.lock, null, label);
  assert.equal(result.outerMeta, null, label);
  assert.equal(result.outerMetaVerification, null, label);
  assert.equal(result.orchestrator, null, label);
  assert.equal(result.bundle, null, label);
  assert.equal(result.report, null, label);
  assert.equal(result.verdict, null, label);
  assert.ok(Array.isArray(result.errors) && result.errors.length > 0, `${label}: 必须给出结构化错误`);
  assertDeepFrozen(result);
}

function makeVirtualClock(start = 1_700_000_000_000) {
  let current = start;
  const sleeps = [];
  const nowCalls = [];
  return {
    now: () => {
      nowCalls.push(current);
      return current;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      current += ms;
    },
    sleeps,
    nowCalls,
  };
}

function makeSpyFs() {
  const calls = {
    existsSync: 0,
    readFileSync: 0,
    openSync: [],
    writeFileSync: 0,
    writeSync: 0,
    renameSync: [],
    readdirSync: 0,
    unlinkSync: 0,
    rmSync: 0,
    mkdirSync: 0,
  };
  const spyFs = {
    existsSync: (target) => {
      calls.existsSync += 1;
      return fs.existsSync(target);
    },
    readFileSync: (target, enc) => {
      calls.readFileSync += 1;
      return fs.readFileSync(target, enc);
    },
    openSync: (target, flags, ...rest) => {
      calls.openSync.push({ path: target, flags });
      return fs.openSync(target, flags, ...rest);
    },
    writeFileSync: (...args) => {
      calls.writeFileSync += 1;
      return fs.writeFileSync(...args);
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
    readdirSync: (...args) => {
      calls.readdirSync += 1;
      return fs.readdirSync(...args);
    },
    unlinkSync: (target) => {
      calls.unlinkSync += 1;
      throw new Error(`m409 runner must never unlink (${target})`);
    },
    rmSync: (target) => {
      calls.rmSync += 1;
      throw new Error(`m409 runner must never rm (${target})`);
    },
    mkdirSync: (...args) => {
      calls.mkdirSync += 1;
      return fs.mkdirSync(...args);
    },
  };
  return { fs: spyFs, calls };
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
    owner: 'm409-test',
    task: 'M409',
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

// ---------------------------------------------------------------------------
// Synthetic M2 fixture (same contracts as M360 / M364; NOT measured evidence)
// ---------------------------------------------------------------------------

function makeM343Traces(games = ['clash-royale', 'boxhead']) {
  const tap = {
    installed: true,
    version: 'm2-event-tap/1',
    order: 1,
    dropped: 0,
    events: [{ order: 1, kind: 'listener', type: 'click', target: 'div#app', currentTarget: 'div#app', defaultPrevented: false }],
    error: null,
  };
  const traces = [];
  for (const gameId of games) {
    for (const arm of ['native', 'opt-in', 'opt-in-again', 'native-again']) {
      const isOptIn = arm.startsWith('opt-in');
      traces.push({
        gameId,
        arm,
        steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true, snapshot: { root: { node: 'element', children: [] }, screens: {}, probes: {} } }],
        pageErrors: [],
        consoleErrors: [],
        flowError: null,
        completedArm: true,
        expectedSteps: 1,
        eventTap: tap,
        optInReadback: isOptIn
          ? { installed: true, tierCounts: { l1: 3 }, fallbackEventsByReason: { X: 0 }, stats: {} }
          : { installed: false, installError: null, tierCounts: null, fallbackEventsByReason: null, stats: null },
      });
    }
  }
  return traces;
}

function makeM343FormalCompliantReport() {
  const report = buildOptInP0Section({
    rawTraces: makeM343Traces(),
    games: ['clash-royale', 'boxhead'],
    environment: { platform: 'win32-x64', fake: true, fixture: SYNTHETIC_DISCLAIMER },
    generatedAt: FIXED_GENERATED_AT,
    bundleInjection: { status: 'injected', ok: true, sha256: 'a'.repeat(64) },
  });
  assert.equal(report.ok, true, 'M343 synthetic fixture must be green');
  assert.equal(report.p0Projection.formalSchemaCompliant, false);
  const compliant = cloneJson(report);
  compliant.p0Projection.formalSchemaCompliant = true;
  compliant.p0Projection.snapshot.onlyReference = 0;
  compliant.p0Projection.snapshot.onlyAdapted = 0;
  compliant.p0Projection.snapshot.onlyReferenceMeasured = true;
  compliant.p0Projection.snapshot.onlyAdaptedMeasured = true;
  return compliant;
}

function makeM343RunReport(p0Report) {
  return {
    schemaVersion: 'm2-optin-local-dual-run/1',
    mission: 'M343',
    status: 'completed',
    ok: p0Report && p0Report.ok === true,
    games: ['clash-royale', 'boxhead'],
    p0: p0Report,
  };
}

function makeColdDeckDeps() {
  let created = 0;
  return {
    newContext: async () => {
      created += 1;
      return { id: created, async close() {} };
    },
    measure: async (_context, step) => ({
      sampleId: `cd-${step.seq}`,
      peak: { frameMs: step.arm === 'audit' ? 12 : 9 },
      syncMs: 3,
      rowT: 80,
      wallToSettled: step.arm === 'audit' ? 35 : 30,
      assertOk: true,
      targetVisibleEnd: true,
      settled: true,
      cappedOut: false,
      loadPct: 10,
      excluded: false,
    }),
  };
}

function notWhiteProbe() {
  return {
    readyState: 'complete',
    hasRoot: true,
    hasBody: true,
    bodyTextLength: 42,
    rootTextLength: 42,
    contentElementCount: 3,
  };
}

class E2EPage extends EventEmitter {
  async addInitScript() {}

  async evaluate(fn) {
    if (fn === installUnhandledRejectionHookInPage) return { installed: true, already: false };
    if (fn === readUnhandledRejectionsInPage) return { installed: true, events: [] };
    if (fn === whiteScreenProbeInPage) return notWhiteProbe();
    throw new Error(`fake page: unexpected evaluate ${fn && fn.name}`);
  }
}

function makePageErrorDeps() {
  const browser = {
    async newContext() {
      const context = new EventEmitter();
      context.closed = false;
      context.newPage = async () => new E2EPage();
      context.close = async () => {
        if (context.closed) return;
        context.closed = true;
        context.emit('close');
      };
      return context;
    },
  };
  const drivePage = async () => ({
    steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true }],
    flowError: null,
    completedArm: true,
    expectedSteps: 1,
  });
  return { browser, drivePage };
}

function makeHostEnvironment() {
  return {
    os: { platform: 'win32', arch: 'x64' },
    chrome: { version: '159.0.8154.113' },
    gpu: {
      vendor: 'Google Inc. (AMD)',
      renderer: 'WebKit WebGL',
      unmaskedRenderer: 'ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
    git: { sha: '0123456789abcdef0123456789abcdef01234567' },
    wasm: { layoutKernelSha256: 'c'.repeat(64), fontSha256: 'd'.repeat(64) },
    fixture: SYNTHETIC_DISCLAIMER,
  };
}

function makeGreenDrivers() {
  const pe = makePageErrorDeps();
  const deps = {
    prepare: { bundle: { files: BUNDLE_FILES, roles: BUNDLE_ROLES }, environment: makeHostEnvironment() },
    coldDeck: makeColdDeckDeps(),
    dualRun: {
      runner: async () => makeM343RunReport(makeM343FormalCompliantReport()),
      games: ['clash-royale', 'boxhead'],
    },
    pageErrorSweep: { browser: pe.browser, drivePage: pe.drivePage },
    circuitDrill: { runner: async () => ({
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
    }) },
  };
  return { driversRaw: createM2FormalWindowDrivers(deps), deps };
}

function wrapDrivers(driversRaw, hooks = {}) {
  const calls = {};
  const order = [];
  const contexts = {};
  for (const name of M2_WINDOW_DRIVER_NAMES) calls[name] = 0;
  const drivers = {};
  for (const name of M2_WINDOW_DRIVER_NAMES) {
    drivers[name] = async (ctx) => {
      calls[name] += 1;
      order.push(name);
      contexts[name] = ctx;
      if (typeof hooks[name] === 'function') return hooks[name](ctx, () => driversRaw[name](ctx));
      if (name === 'readOuterMeta') {
        throw new Error('runner must bind readOuterMeta to the M378 lock-protocol outerMeta');
      }
      return driversRaw[name](ctx);
    };
  }
  return { drivers, calls, order, contexts };
}

function makeGreenRunnerOptions(t, drivers, overrides = {}) {
  const team = makeTempTeam(t, 'm409-green-');
  const clock = makeVirtualClock();
  const { fs: spyFs, calls } = makeSpyFs();
  const options = {
    dryRun: false,
    windowId: WINDOW_ID,
    generatedAt: FIXED_GENERATED_AT,
    phaseTimeoutMs: 30000,
    teamDir: team.teamDir,
    drivers,
    fs: spyFs,
    now: clock.now,
    sleep: clock.sleep,
    token: TOKEN,
    pid: 4321,
    owner: 'm409-test',
    task: 'M409',
    probeBaseline: PROBE_BASELINE,
    probeChrome: async () => 0,
    runProbes: async () => PROBE_BASELINE,
    healthPollMs: 0,
    loadSamples: [12],
    sampleCounts: { ...SIDE_CAR_COUNTS },
    windowTelemetry: { ...VALID_TELEMETRY },
    ...overrides,
  };
  return { options, ...team, clock, spyFs, calls };
}

// ---------------------------------------------------------------------------
// 1. Cross-tool constants / single-source tables
// ---------------------------------------------------------------------------

test('m409: cross-tool constants — runner/orchestrator/M378/M391/M370 single-source phase, driver, 27-field and lock-step tables', () => {
  // Runner exported views come straight from the M360 orchestrator tables.
  assert.deepEqual([...M2_FORMAL_WINDOW_RUN.orchestratorPhases], [...M2_WINDOW_PHASE_IDS]);
  assert.deepEqual([...M2_FORMAL_WINDOW_RUN.inWindowPhaseIds], [...M2_WINDOW_IN_WINDOW_PHASE_IDS]);
  assert.deepEqual([...M2_FORMAL_WINDOW_RUN.driverNames], [...M2_WINDOW_DRIVER_NAMES]);
  assert.deepEqual([...M2_FORMAL_WINDOW_RUN.lockProtocolSteps], [...M2_FORMAL_WINDOW_RUN_LOCK_PROTOCOL_STEPS]);
  assert.equal(M2_FORMAL_WINDOW_RUN.schemaVersion, M2_FORMAL_WINDOW_RUN_SCHEMA_VERSION);
  assert.equal(M2_FORMAL_WINDOW_RUN.kind, M2_FORMAL_WINDOW_RUN_KIND);
  assert.equal(M2_FORMAL_WINDOW_RUN.planSchemaVersion, M2_FORMAL_WINDOW_RUN_PLAN_SCHEMA_VERSION);
  assert.equal(M2_FORMAL_WINDOW_RUN.planKind, M2_FORMAL_WINDOW_RUN_PLAN_KIND);
  assert.equal(M2_FORMAL_WINDOW_RUN.lockPlanSchemaVersion, M2_FORMAL_WINDOW_RUN_LOCK_PLAN_SCHEMA_VERSION);
  assert.equal(M2_FORMAL_WINDOW_RUN.lockPlanKind, M2_FORMAL_WINDOW_RUN_LOCK_PLAN_KIND);
  assert.equal(M2_FORMAL_WINDOW_RUN_SCHEMA_VERSION, 'audit-m2-formal-window-run/1');
  assert.equal(M2_FORMAL_WINDOW_RUN_KIND, 'audit-m2-formal-window-run');
  assert.equal(M2_FORMAL_WINDOW_RUN_PLAN_SCHEMA_VERSION, 'audit-m2-formal-window-run-plan/1');
  assert.equal(M2_FORMAL_WINDOW_RUN_PLAN_KIND, 'audit-m2-formal-window-run-plan');
  assert.equal(M2_FORMAL_WINDOW_RUN_LOCK_PLAN_SCHEMA_VERSION, 'audit-m2-chrome-lock-protocol-plan/1');
  assert.equal(M2_FORMAL_WINDOW_RUN_LOCK_PLAN_KIND, 'audit-m2-chrome-lock-protocol-plan');
  assert.deepEqual({ ...M2_FORMAL_WINDOW_RUN_EXIT_CODES }, { FORMAL_PASS: 0, EVALUATOR_REJECT: 1, ERROR: 2 });
  assert.deepEqual({ ...M2_FORMAL_WINDOW_RUN.exitCodes }, { ...M2_FORMAL_WINDOW_RUN_EXIT_CODES });
  assert.equal(M2_FORMAL_WINDOW_RUN_DRIVER_MODULE_EXPORT, 'createFormalWindowRunDeps');
  assert.equal(M2_FORMAL_WINDOW_RUN.driverModuleExport, M2_FORMAL_WINDOW_RUN_DRIVER_MODULE_EXPORT);
  assert.equal(M2_FORMAL_WINDOW_RUN_DEFAULT_OWNER, 'audit');
  assert.equal(M2_FORMAL_WINDOW_RUN_DEFAULT_TASK, 'm2-formal-window');
  assert.deepEqual([...M2_FORMAL_WINDOW_RUN_SAMPLE_COUNT_BLOCKS], ['cold-deck', 'cold-battle', 'steady-deck', 'steady-battle']);
  assert.deepEqual([...M2_FORMAL_WINDOW_RUN.sampleCountBlocks], [...M2_FORMAL_WINDOW_RUN_SAMPLE_COUNT_BLOCKS]);
  assert.deepEqual(Object.keys(SYNTHETIC_SAMPLE_COUNTS), [...M2_FORMAL_WINDOW_RUN_SAMPLE_COUNT_BLOCKS]);
  assert.deepEqual([...M2_FORMAL_WINDOW_RUN_TELEMETRY_KEYS], [
    'contextsOpenAtEnd', 'openContextsAfterClose', 'contextLeakMax', 'contextTrackingValid', 'loadSamples',
  ]);
  assert.deepEqual([...M2_FORMAL_WINDOW_RUN.telemetryKeys], [...M2_FORMAL_WINDOW_RUN_TELEMETRY_KEYS]);
  for (const key of Object.keys(VALID_TELEMETRY)) {
    assert.equal(M2_FORMAL_WINDOW_RUN_TELEMETRY_KEYS.includes(key), true, `telemetry key ${key}`);
  }

  // Frozen orchestrator view mirrors the same phase/driver/threshold tables.
  assert.equal(M2_WINDOW_ORCHESTRATOR.schemaVersion, M2_WINDOW_ORCHESTRATOR_SCHEMA_VERSION);
  assert.equal(M2_WINDOW_ORCHESTRATOR.kind, M2_WINDOW_ORCHESTRATOR_KIND);
  assert.equal(M2_WINDOW_ORCHESTRATOR.planSchemaVersion, M2_WINDOW_PLAN_SCHEMA_VERSION);
  assert.equal(M2_WINDOW_ORCHESTRATOR.planKind, M2_WINDOW_PLAN_KIND);
  assert.equal(M2_WINDOW_ORCHESTRATOR.defaultPhaseTimeoutMs, M2_WINDOW_DEFAULT_PHASE_TIMEOUT_MS);
  assert.equal(M2_WINDOW_ORCHESTRATOR.defaultWindowId, M2_WINDOW_DEFAULT_WINDOW_ID);
  assert.deepEqual([...M2_WINDOW_ORCHESTRATOR.phaseIds], [...M2_WINDOW_PHASE_IDS]);
  assert.deepEqual([...M2_WINDOW_ORCHESTRATOR.inWindowPhaseIds], [...M2_WINDOW_IN_WINDOW_PHASE_IDS]);
  assert.deepEqual([...M2_WINDOW_ORCHESTRATOR.driverNames], [...M2_WINDOW_DRIVER_NAMES]);
  assert.deepEqual({ ...M2_WINDOW_ORCHESTRATOR.driverPhaseMap }, { ...M2_WINDOW_DRIVER_PHASE_MAP });
  assert.deepEqual(M2_WINDOW_ORCHESTRATOR.lockedThresholds, thresholdsView());
  assert.equal(Object.isFrozen(M2_WINDOW_ORCHESTRATOR), true);
  assert.equal(Object.isFrozen(M2_FORMAL_WINDOW_RUN), true);
  assert.equal(Object.isFrozen(M2_FORMAL_WINDOW_RUN_EXIT_CODES), true);
  assertDeepFrozen(M2_FORMAL_WINDOW_RUN_LOCK_PROTOCOL_STEPS);

  // Phase table self-consistency: 10 ordered phases, drivers map back to phase ids.
  assert.equal(M2_WINDOW_PHASES.length, 10);
  assert.equal(M2_WINDOW_PHASE_IDS.length, M2_WINDOW_PHASES.length);
  M2_WINDOW_PHASES.forEach((phase, index) => {
    assert.equal(phase.id, M2_WINDOW_PHASE_IDS[index]);
    assert.equal(phase.order, index);
    assert.deepEqual([...phase.dependsOn], [...phase.dependsOn]);
    for (const dep of phase.dependsOn) {
      assert.equal(M2_WINDOW_PHASE_IDS.indexOf(dep) < index, true, `${phase.id} dependsOn ${dep} 必须在前序阶段`);
    }
    if (phase.driver === null) {
      assert.equal(M2_WINDOW_DRIVER_PHASE_MAP[phase.id], undefined);
    } else {
      assert.equal(M2_WINDOW_DRIVER_PHASE_MAP[phase.driver], phase.id, phase.id);
    }
  });
  assert.deepEqual(
    [...M2_WINDOW_DRIVER_NAMES],
    M2_WINDOW_PHASES.filter((phase) => typeof phase.driver === 'string').map((phase) => phase.driver),
  );
  assert.deepEqual([...M2_FORMAL_WINDOW_RUN.driverNames], [...M2_WINDOW_DRIVER_NAMES]);

  // Window partition: exactly the four in-window phases and the five post-window phases.
  const inWindowPhases = M2_WINDOW_PHASES.filter((phase) => phase.inWindow === true);
  assert.deepEqual(inWindowPhases.map((phase) => phase.id), [...M2_WINDOW_IN_WINDOW_PHASE_IDS]);
  assert.deepEqual(inWindowPhases.map((phase) => phase.driver), ['runColdDeckArm', 'runOptinDual', 'runPageErrorSweep', 'runCircuitDrill']);
  assert.equal(M2_WINDOW_IN_WINDOW_PHASE_IDS.includes('pre-lock-prep'), false);
  assert.equal(M2_WINDOW_IN_WINDOW_PHASE_IDS.includes('outer-meta'), false);
  assert.equal(M2_WINDOW_DRIVER_PHASE_MAP.prepareWindow, 'pre-lock-prep');
  assert.equal(M2_WINDOW_DRIVER_PHASE_MAP.readOuterMeta, 'outer-meta');
  assert.deepEqual(
    [...M2_WINDOW_PHASE_IDS],
    ['pre-lock-prep', ...M2_WINDOW_IN_WINDOW_PHASE_IDS, ...EXPECTED_POST_WINDOW_PHASE_IDS],
  );

  // 27-field outerMeta single source shared by M1 schema, M2 schema, M378 lock
  // driver, M344 cold-deck validator and the M387 runner view.
  assert.equal(M1_FORMAL_REQUIRED_OUTER_META_FIELDS.length, 27);
  assert.equal(M2_FORMAL_REQUIRED_OUTER_META_FIELDS.length, 27);
  assert.equal(FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS.length, 27);
  assert.deepEqual([...M2_FORMAL_REQUIRED_OUTER_META_FIELDS], [...M1_FORMAL_REQUIRED_OUTER_META_FIELDS]);
  assert.deepEqual([...FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS], [...M2_FORMAL_REQUIRED_OUTER_META_FIELDS]);
  assert.deepEqual([...COLD_DECK_REQUIRED_OUTER_META_FIELDS], [...M2_FORMAL_REQUIRED_OUTER_META_FIELDS]);
  assert.deepEqual([...M2_FORMAL_WINDOW_RUN.requiredOuterMetaFields], [...M2_FORMAL_REQUIRED_OUTER_META_FIELDS]);
  assert.equal(new Set(M2_FORMAL_REQUIRED_OUTER_META_FIELDS).size, 27);

  // Lock protocol step table: 15 sequentially ordered steps, in-window / post-window
  // steps carry the exact M360 phase lists.
  assert.equal(M2_FORMAL_WINDOW_RUN_LOCK_PROTOCOL_STEPS.length, 15);
  assert.deepEqual(
    M2_FORMAL_WINDOW_RUN_LOCK_PROTOCOL_STEPS.map((step) => step.id),
    [
      'pre-lock-prep', 'outer-pre-probe', 'pre-lock-probe', 'drain', 'atomic-lock-create',
      'post-lock-recheck', 'pre-window-probe', 'in-window-orchestrator-phases', 'post-window-probe',
      'load-aggregation', 'post-chrome-wait', 'release-by-ownership-rename', 'outer-post-probe',
      'outer-meta-finalize', 'post-window-orchestrator-phases',
    ],
  );
  M2_FORMAL_WINDOW_RUN_LOCK_PROTOCOL_STEPS.forEach((step, index) => {
    assert.equal(step.order, index);
    assert.equal(typeof step.id, 'string');
    assert.equal(typeof step.description, 'string');
    assert.equal(['outside', 'acquire', 'held', 'release', 'released'].includes(step.lock), true, step.id);
  });
  const stepById = Object.fromEntries(M2_FORMAL_WINDOW_RUN_LOCK_PROTOCOL_STEPS.map((step) => [step.id, step]));
  assert.equal(stepById['pre-lock-prep'].orchestratorPhase, 'pre-lock-prep');
  assert.deepEqual([...stepById['in-window-orchestrator-phases'].phases], [...M2_WINDOW_IN_WINDOW_PHASE_IDS]);
  assert.deepEqual([...stepById['post-window-orchestrator-phases'].phases], [...EXPECTED_POST_WINDOW_PHASE_IDS]);
  const orderedCore = [
    'drain', 'atomic-lock-create', 'post-lock-recheck', 'pre-window-probe', 'in-window-orchestrator-phases',
    'post-window-probe', 'load-aggregation', 'post-chrome-wait', 'release-by-ownership-rename',
    'outer-meta-finalize', 'post-window-orchestrator-phases',
  ];
  let lastOrder = -1;
  for (const id of orderedCore) {
    assert.equal(stepById[id].order > lastOrder, true, `lock step ${id} order must be monotonic`);
    lastOrder = stepById[id].order;
  }

  // Cross-CLI exit-code alignment (M387 runner / M391 preflight): 0 pass, 1 reject, 2 error.
  assert.deepEqual([...MILESTONES], ['m1', 'm2', 'both']);
  assert.deepEqual({ ...CHECK_OUTERMETA_EXIT_CODES }, { OK: 0, REJECTED: 1, ERROR: 2 });
  assert.equal(M2_FORMAL_WINDOW_RUN_EXIT_CODES.FORMAL_PASS, CHECK_OUTERMETA_EXIT_CODES.OK);
  assert.equal(M2_FORMAL_WINDOW_RUN_EXIT_CODES.EVALUATOR_REJECT, CHECK_OUTERMETA_EXIT_CODES.REJECTED);
  assert.equal(M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR, CHECK_OUTERMETA_EXIT_CODES.ERROR);

  // M370 input contract is single-sourced and covers the bundle sections used by replay.
  assert.deepEqual([...ARM_INPUT_KEYS], ['coldDeck', 'p0', 'pageErrors', 'circuitDrill', 'environment', 'evidenceLayers', 'disclosure']);
  assert.deepEqual([...OPTIONAL_PART_KEYS], ['tierCounts', 'intervalRuling']);
  const allowedSet = new Set(SOURCE_ALLOWED_KEYS);
  for (const key of ['outerMeta', 'bundleInput', 'generatedAt', ...ARM_INPUT_KEYS, ...OPTIONAL_PART_KEYS]) {
    assert.equal(allowedSet.has(key), true, `M370 SOURCE_ALLOWED_KEYS missing ${key}`);
  }
  assert.equal(SOURCE_ALLOWED_KEYS.length, 3 + ARM_INPUT_KEYS.length + OPTIONAL_PART_KEYS.length);

  // Game table identity across runner plan and schema.
  assert.equal(M2_FORMAL_GAMES.length, 9);
  assert.deepEqual([...M2_FORMAL_PREFERRED_GAMES], ['clash-royale', 'boxhead']);
  for (const game of M2_FORMAL_PREFERRED_GAMES) assert.equal(M2_FORMAL_GAMES.includes(game), true, game);
});

// ---------------------------------------------------------------------------
// 2. Default dry-run plan vs orchestrator plan; zero side effects
// ---------------------------------------------------------------------------

test('m409: default dry-run plan deep-equals orchestrator plan on shared fields and has zero side effects', async (t) => {
  const root = makeTempDir(t, 'm409-dry-plan-');
  const teamDir = path.join(root, 'team-never-created');
  const { drivers, calls: driverCalls } = makeDriverSpies();
  let probeChromeCalls = 0;
  let probeCalls = 0;
  let nowCalls = 0;
  let sleepCalls = 0;
  let telemetryCalls = 0;
  const options = {
    dryRun: true,
    windowId: WINDOW_ID,
    phaseTimeoutMs: 5000,
    generatedAt: FIXED_GENERATED_AT,
    teamDir,
    drivers,
    probeChrome: async () => {
      probeChromeCalls += 1;
      throw new Error('dry-run must never probe chrome');
    },
    runProbes: async () => {
      probeCalls += 1;
      throw new Error('dry-run must never run probes');
    },
    probeBaseline: PROBE_BASELINE,
    sampleCounts: { ...SIDE_CAR_COUNTS },
    windowTelemetry: () => {
      telemetryCalls += 1;
      throw new Error('dry-run must never call windowTelemetry');
    },
    now: () => {
      nowCalls += 1;
      throw new Error('dry-run must never read the clock');
    },
    sleep: async () => {
      sleepCalls += 1;
      throw new Error('dry-run must never sleep');
    },
  };
  const optionsKeysBefore = Object.keys(options).sort();

  const plan = buildM2FormalWindowRunPlan(options);
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.warnings, []);
  assert.equal(plan.schemaVersion, M2_FORMAL_WINDOW_RUN_PLAN_SCHEMA_VERSION);
  assert.equal(plan.kind, M2_FORMAL_WINDOW_RUN_PLAN_KIND);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.mode, 'dry-run');
  assert.equal(plan.windowId, WINDOW_ID);
  assert.equal(plan.generatedAt, FIXED_GENERATED_AT);
  assert.equal(plan.phaseTimeoutMs, 5000);
  assert.equal(plan.ready, true);
  assert.deepEqual(plan.readiness, {
    ok: true,
    missing: [],
    checks: {
      lockTargetExplicit: true,
      probeChromeInjected: true,
      probeBaselinePositive: true,
      driversReady: true,
      signalNotAborted: true,
      reportsWriteByDefault: false,
      hardGateOverridesAccepted: false,
    },
  });
  assert.deepEqual(
    plan.phases,
    M2_WINDOW_PHASES.map((phase) => ({
      id: phase.id,
      order: phase.order,
      group: phase.group,
      inWindow: phase.inWindow,
      driver: phase.driver,
      dependsOn: [...phase.dependsOn],
      output: phase.output,
      description: phase.description,
      status: 'pending',
      failure: null,
    })),
    'runner plan.phases 必须与 M360 锁定阶段表逐字段一致（pending/failure=null）',
  );
  assert.deepEqual(plan.inWindowPhaseIds, [...M2_WINDOW_IN_WINDOW_PHASE_IDS]);
  assert.deepEqual(plan.postWindowPhaseIds, [...EXPECTED_POST_WINDOW_PHASE_IDS]);
  assert.equal(plan.drivers.required.length, M2_WINDOW_DRIVER_NAMES.length);
  assert.deepEqual(plan.drivers.required, [...M2_WINDOW_DRIVER_NAMES]);
  for (const name of M2_WINDOW_DRIVER_NAMES) assert.equal(plan.drivers.provided[name], true, name);
  assert.deepEqual(plan.drivers.missing, []);
  assert.equal(plan.drivers.ready, true);
  assert.deepEqual(plan.lockedThresholds, thresholdsView());
  assert.deepEqual(plan.games, { preferred: [...M2_FORMAL_PREFERRED_GAMES], sweep: [...M2_FORMAL_GAMES] });
  assert.deepEqual(plan.guards, {
    browserLaunchedByRunner: false,
    lockTouchedInDryRun: false,
    lockCreatedByRunner: false,
    reportsWrite: false,
    hardGateOverridesAccepted: false,
    telemetryFabricated: false,
  });

  // Cross-tool: runner's embedded orchestrator plan is byte-for-field identical
  // to a direct M360 buildM2WindowPlan() call with the same inputs.
  const directOrchestratorPlan = buildM2WindowPlan({
    drivers,
    windowId: WINDOW_ID,
    phaseTimeoutMs: 5000,
    generatedAt: FIXED_GENERATED_AT,
    dryRun: true,
  });
  assert.deepEqual(plan.orchestratorPlan, directOrchestratorPlan, 'runner plan.orchestratorPlan 必须与直接 buildM2WindowPlan 逐字段一致');
  assert.equal(plan.orchestratorPlan.schemaVersion, M2_WINDOW_PLAN_SCHEMA_VERSION);
  assert.equal(plan.orchestratorPlan.kind, M2_WINDOW_PLAN_KIND);
  assert.equal(plan.orchestratorPlan.dryRun, true);
  assert.equal(plan.orchestratorPlan.mode, 'dry-run');
  assert.equal(plan.orchestratorPlan.ready, true);
  assert.deepEqual(plan.orchestratorPlan.drivers.missing, []);
  assert.deepEqual(plan.orchestratorPlan.lockedThresholds, thresholdsView());
  assert.deepEqual(plan.orchestratorPlan.games, plan.games);
  assert.deepEqual(plan.orchestratorPlan.inWindowPhaseIds, [...M2_WINDOW_IN_WINDOW_PHASE_IDS]);
  assert.ok(plan.orchestratorPlan.phases.every((phase) => phase.status === 'pending' && phase.failure === null));

  // Determinism + no aliasing.
  const planAgain = buildM2FormalWindowRunPlan(options);
  assert.deepEqual(planAgain, plan);
  assert.equal(JSON.stringify(planAgain), JSON.stringify(plan));
  assert.notEqual(planAgain, plan);
  assert.notEqual(planAgain.errors, plan.errors);
  assertDeepFrozen(plan);

  // Omitting the explicit dryRun flag produces the identical default dry-run plan.
  const { dryRun: _omitted, ...withoutDryRun } = options;
  const planDefault = buildM2FormalWindowRunPlan(withoutDryRun);
  assert.equal(planDefault.mode, 'dry-run');
  assert.equal(planDefault.dryRun, true);
  assert.deepEqual(planDefault.orchestratorPlan, plan.orchestratorPlan);

  // Dry-run result (default) agrees with orchestrator dry-run result on action fields.
  const runnerResult = await runM2FormalWindowEndToEnd(options);
  assert.equal(runnerResult.schemaVersion, M2_FORMAL_WINDOW_RUN_SCHEMA_VERSION);
  assert.equal(runnerResult.kind, M2_FORMAL_WINDOW_RUN_KIND);
  assert.equal(runnerResult.dryRun, true);
  assert.equal(runnerResult.executed, false);
  assert.equal(runnerResult.mode, 'dry-run');
  assert.equal(runnerResult.stage, 'dry-run');
  assert.equal(runnerResult.ok, true);
  assert.equal(runnerResult.exitCode, M2_FORMAL_WINDOW_RUN_EXIT_CODES.FORMAL_PASS);
  assert.equal(runnerResult.formalPass, false);
  assert.equal(runnerResult.windowValid, false);
  assert.equal(runnerResult.windowId, WINDOW_ID);
  assert.equal(runnerResult.generatedAt, FIXED_GENERATED_AT);
  assert.deepEqual(runnerResult.errors, []);
  assert.deepEqual(runnerResult.warnings, []);
  assert.equal(runnerResult.lock, null);
  assert.equal(runnerResult.outerMeta, null);
  assert.equal(runnerResult.outerMetaVerification, null);
  assert.equal(runnerResult.outerMetaConsistency, null);
  assert.equal(runnerResult.orchestrator, null);
  assert.equal(runnerResult.bundle, null);
  assert.equal(runnerResult.report, null);
  assert.equal(runnerResult.verdict, null);
  assert.equal(runnerResult.sampleCounts, null);
  assert.equal(runnerResult.sampleCountsProvenance, null);
  assert.equal(runnerResult.sampleCountsMissingBlocks, null);
  assert.deepEqual(runnerResult.guards, plan.guards);
  assert.deepEqual(runnerResult.plan, JSON.parse(JSON.stringify(plan)));
  assert.equal(runnerResult.plan === plan, false);
  assert.equal(runnerResult.errors === plan.errors, false);
  assert.ok(runnerResult.notes.some((note) => note.includes('dry-run')));
  assertDeepFrozen(runnerResult);

  const orchestratorResult = await runM2FormalWindow({
    drivers,
    windowId: WINDOW_ID,
    phaseTimeoutMs: 5000,
    generatedAt: FIXED_GENERATED_AT,
    dryRun: true,
  });
  assert.equal(orchestratorResult.schemaVersion, M2_WINDOW_ORCHESTRATOR_SCHEMA_VERSION);
  assert.equal(orchestratorResult.kind, M2_WINDOW_ORCHESTRATOR_KIND);
  assert.equal(orchestratorResult.ok, true);
  assert.equal(orchestratorResult.dryRun, true);
  assert.equal(orchestratorResult.executed, false);
  assert.equal(orchestratorResult.ready, true);
  assert.equal(orchestratorResult.windowId, WINDOW_ID);
  assert.equal(orchestratorResult.generatedAt, FIXED_GENERATED_AT);
  assert.equal(orchestratorResult.formalPass, false);
  assert.equal(orchestratorResult.overallPass, false);
  assert.deepEqual(orchestratorResult.errors, []);
  assert.equal(orchestratorResult.state, null);
  assert.deepEqual(orchestratorResult.artifacts, {
    prep: null, coldDeckReport: null, p0Report: null, pageErrors: null, circuitDrill: null,
  });
  assert.equal(orchestratorResult.outerMetaVerification, null);
  assert.equal(orchestratorResult.bundle, null);
  assert.equal(orchestratorResult.report, null);
  assert.equal(orchestratorResult.verdict, null);
  assert.equal(orchestratorResult.verdictCrossCheck, null);
  assert.deepEqual(
    orchestratorResult.plan,
    runnerResult.plan.orchestratorPlan,
    'M360 dry-run plan 必须与 runner plan.orchestratorPlan 逐字段一致',
  );
  assert.deepEqual(
    orchestratorResult.phases,
    runnerResult.plan.orchestratorPlan.phases.map((phase) => ({
      id: phase.id,
      order: phase.order,
      group: phase.group,
      inWindow: phase.inWindow,
      driver: phase.driver,
      dependsOn: [...phase.dependsOn],
      status: phase.status,
      failure: phase.failure,
    })),
    'runner 计划阶段表与 M360 dry-run 输出阶段行必须逐字段一致',
  );
  assert.ok(orchestratorResult.phases.every((phase) => phase.status === 'pending' && phase.failure === null));
  assertDeepFrozen(orchestratorResult);

  // Zero side effects: nothing invoked, team dir not created, options untouched.
  assert.equal(driverCalls.length, 0);
  assert.equal(probeChromeCalls, 0);
  assert.equal(probeCalls, 0);
  assert.equal(nowCalls, 0);
  assert.equal(sleepCalls, 0);
  assert.equal(telemetryCalls, 0);
  assert.equal(fs.existsSync(teamDir), false, 'dry-run 不得创建锁目录/锁文件');
  assert.deepEqual(fs.readdirSync(root), []);
  assert.deepEqual(Object.keys(options).sort(), optionsKeysBefore);
});

// ---------------------------------------------------------------------------
// 3. Flow/action fields, override rejection parity, caller knob clamping
// ---------------------------------------------------------------------------

test('m409: flow/action fields align with phase table and M378 lock-protocol steps; threshold/window overrides rejected by both tools; caller knobs only clamp down', async () => {
  const { drivers, calls } = makeDriverSpies();
  const teamDir = path.join(os.tmpdir(), 'm409-flow-team');
  const probeChrome = async () => {
    throw new Error('plan must never probe chrome');
  };
  const plan = buildM2FormalWindowRunPlan({
    drivers,
    teamDir,
    probeChrome,
    probeBaseline: PROBE_BASELINE,
    windowId: 'win-flow',
    phaseTimeoutMs: 1234,
    generatedAt: FIXED_GENERATED_AT,
    sampleCounts: { ...SIDE_CAR_COUNTS },
    windowTelemetry: { ...VALID_TELEMETRY },
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.ready, true);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.mode, 'dry-run');
  assert.equal(plan.windowId, 'win-flow');
  assert.equal(plan.phaseTimeoutMs, 1234);
  assert.equal(plan.generatedAt, FIXED_GENERATED_AT);
  assert.equal(plan.orchestratorPlan.windowId, 'win-flow');
  assert.equal(plan.orchestratorPlan.phaseTimeoutMs, 1234);
  assert.equal(plan.orchestratorPlan.generatedAt, FIXED_GENERATED_AT);
  assert.equal(plan.orchestratorPlan.mode, 'dry-run');

  // Lock protocol contract fields (M378 defaults / exit codes passed through).
  const lockProtocol = plan.lockProtocol;
  assert.equal(lockProtocol.schemaVersion, M2_FORMAL_WINDOW_RUN_LOCK_PLAN_SCHEMA_VERSION);
  assert.equal(lockProtocol.kind, M2_FORMAL_WINDOW_RUN_LOCK_PLAN_KIND);
  assert.equal(lockProtocol.requiredOuterMetaFieldCount, 27);
  assert.deepEqual([...lockProtocol.requiredOuterMetaFields], [...M2_FORMAL_REQUIRED_OUTER_META_FIELDS]);
  assert.deepEqual({ ...lockProtocol.exitCodes }, { ...FORMAL_WINDOW_LOCK_EXIT_CODES });
  assert.deepEqual({ ...lockProtocol.defaults }, { ...FORMAL_WINDOW_LOCK_DEFAULTS });
  assert.equal(lockProtocol.probeBaseline, PROBE_BASELINE);
  assert.deepEqual(lockProtocol.lockTarget, {
    explicit: true,
    teamDir: path.resolve(teamDir),
    lockPath: path.join(path.resolve(teamDir), 'chrome.lock'),
    slotsDir: path.join(path.resolve(teamDir), 'slots'),
  });
  assert.deepEqual(lockProtocol.releasePolicy, {
    mode: 'rename',
    neverDelete: true,
    ownershipProof: 'pid+token',
    releasedNamePattern: 'chrome.lock.released-<ts>',
    foreignLockUntouched: true,
  });
  assert.deepEqual(lockProtocol.preconditions.map((item) => item.id), [
    'explicit-lock-target',
    'probe-chrome-injected',
    'probe-baseline-positive',
    'drivers-ready',
    'signal-not-aborted',
    'hard-gate-thresholds-locked',
    'reports-write-disabled',
  ]);
  assert.ok(lockProtocol.preconditions.every((item) => item.satisfied === true && typeof item.detail === 'string'));
  const driversReady = lockProtocol.preconditions.find((item) => item.id === 'drivers-ready');
  assert.deepEqual(driversReady.missingDrivers, []);

  // Lock protocol steps mirror the exported single-source table and M360 phases.
  const steps = lockProtocol.steps;
  assert.equal(steps.length, M2_FORMAL_WINDOW_RUN_LOCK_PROTOCOL_STEPS.length);
  steps.forEach((step, index) => {
    const source = M2_FORMAL_WINDOW_RUN_LOCK_PROTOCOL_STEPS[index];
    assert.equal(step.id, source.id);
    assert.equal(step.order, source.order);
    assert.equal(step.order, index);
    assert.equal(step.lock, source.lock);
    assert.equal(step.optional, source.optional === true);
    assert.equal(step.orchestratorPhase, source.orchestratorPhase ?? null);
    assert.deepEqual(step.phases, Array.isArray(source.phases) ? [...source.phases] : []);
    assert.equal(step.description, source.description);
  });
  const stepById = Object.fromEntries(steps.map((step) => [step.id, step]));
  assert.equal(stepById['pre-lock-prep'].orchestratorPhase, 'pre-lock-prep');
  assert.deepEqual(stepById['in-window-orchestrator-phases'].phases, [...M2_WINDOW_IN_WINDOW_PHASE_IDS]);
  assert.deepEqual(stepById['post-window-orchestrator-phases'].phases, [...plan.postWindowPhaseIds]);
  assert.deepEqual(
    [...plan.orchestratorPlan.phases.map((phase) => phase.id)],
    ['pre-lock-prep', ...stepById['in-window-orchestrator-phases'].phases, ...stepById['post-window-orchestrator-phases'].phases],
  );

  // Locked thresholds + games pass through unchanged from M360/M2 schema.
  assert.deepEqual(plan.lockedThresholds, thresholdsView());
  assert.deepEqual(plan.orchestratorPlan.lockedThresholds, thresholdsView());
  assert.deepEqual(plan.orchestratorPlan.lockedThresholds, buildM2WindowPlan({}).lockedThresholds);
  assert.deepEqual(plan.games, { preferred: [...M2_FORMAL_PREFERRED_GAMES], sweep: [...M2_FORMAL_GAMES] });
  assert.deepEqual(plan.orchestratorPlan.games, plan.games);
  assert.deepEqual(plan.orchestratorPlan.guards, {
    browserLaunchedByOrchestrator: false,
    reportsWrite: false,
    hardGateOverridesAccepted: false,
    strictPhaseOrder: true,
  });

  // Default configured knobs never exceed FORMAL_WINDOW_LOCK_DEFAULTS.
  for (const key of Object.keys(FORMAL_WINDOW_LOCK_DEFAULTS)) {
    if (key === 'inWindowTimeoutMs') continue;
    assert.equal(lockProtocol.configured[key], FORMAL_WINDOW_LOCK_DEFAULTS[key], `default knob ${key}`);
  }
  assert.equal(lockProtocol.configured.probeAggregate, 'median');

  // Threshold/window-policy override rejection parity: both tools reject the
  // same keys with the same structured code and path.
  const forbiddenKeys = [
    'thresholds', 'thresholdsOverride', 'thresholdsOverrideInput', 'windowPolicy', 'policy', 'maxLoadPct', 'minSampleCounts',
  ];
  for (const key of forbiddenKeys) {
    const badPlan = buildM2FormalWindowRunPlan({ [key]: { frameMs: 999 } });
    assert.equal(badPlan.ok, false, key);
    assert.equal(badPlan.ready, false, key);
    assert.ok(
      badPlan.errors.some((error) => error.code === 'threshold-override-rejected' && error.path === key),
      `runner ${key}: ${JSON.stringify(badPlan.errors.map((error) => `${error.code}@${error.path}`))}`,
    );
    assert.equal(
      badPlan.errors.filter((error) => error.code === 'threshold-override-rejected').length,
      1,
      `${key}: runner 不得把被拒键转发给 M360 造成重复错误`,
    );
    const badOrchestrator = buildM2WindowPlan({ [key]: { frameMs: 999 } });
    assert.equal(badOrchestrator.ok, false, `orchestrator ${key}`);
    assert.ok(
      badOrchestrator.errors.some((error) => error.code === 'threshold-override-rejected' && error.path === key),
      `orchestrator ${key}: ${JSON.stringify(badOrchestrator.errors.map((error) => `${error.code}@${error.path}`))}`,
    );
  }
  // Execute mode refuses forbidden overrides at preflight before any side effect.
  {
    let probeCalls = 0;
    const refused = await runM2FormalWindowEndToEnd({
      dryRun: false,
      thresholds: { frameMs: 999 },
      drivers,
      teamDir: path.join(os.tmpdir(), 'm409-never-created-flow'),
      probeChrome: async () => {
        probeCalls += 1;
        return 0;
      },
      probeBaseline: PROBE_BASELINE,
    });
    assertFailClosedResult(refused, 'threshold override execute', 'preflight');
    assert.ok(refused.errors.some((error) => error.code === 'threshold-override-rejected' && error.path === 'thresholds'));
    assert.equal(calls.length, 0);
    assert.equal(probeCalls, 0);
    assert.equal(fs.existsSync(path.join(os.tmpdir(), 'm409-never-created-flow')), false);
  }

  // Caller knobs can only tighten: looser-than-locked values are clamped back
  // to FORMAL_WINDOW_LOCK_DEFAULTS; tighter values pass through.
  {
    const loosened = buildM2FormalWindowRunPlan({
      drivers,
      teamDir,
      probeChrome,
      probeBaseline: PROBE_BASELINE,
      drainPollMs: 9e8,
      drainMaxMs: 9e8,
      drainConsecutiveClean: 1,
      drainMinCleanIntervalMs: 1,
      preLockProbeMaxDeviation: 9,
      windowProbeMaxDeviation: 9,
      prePostDriftThreshold: 9,
      loadMaxPct: 999,
      healthPollMs: 9e8,
      postChromeWaitMs: 9e8,
      postChromePollMs: 9e8,
    });
    assert.equal(loosened.ok, true, JSON.stringify(loosened.errors));
    for (const key of [
      'drainPollMs', 'drainMaxMs', 'drainConsecutiveClean', 'drainMinCleanIntervalMs',
      'preLockProbeMaxDeviation', 'windowProbeMaxDeviation', 'prePostDriftThreshold', 'loadMaxPct',
      'healthPollMs', 'postChromeWaitMs', 'postChromePollMs',
    ]) {
      assert.equal(
        loosened.lockProtocol.configured[key],
        FORMAL_WINDOW_LOCK_DEFAULTS[key],
        `${key}: 超限调用方旋钮必须钳回锁定默认值，不得放宽`,
      );
    }
    assert.equal(loosened.lockProtocol.configured.probeAggregate, 'median');

    const tightenedLoad = 30;
    const tightenedPoll = 1000;
    assert.equal(tightenedLoad < FORMAL_WINDOW_LOCK_DEFAULTS.loadMaxPct, true, 'fixture tightening must be stricter than locked default');
    assert.equal(tightenedPoll < FORMAL_WINDOW_LOCK_DEFAULTS.drainPollMs, true);
    const tightened = buildM2FormalWindowRunPlan({
      drivers,
      teamDir,
      probeChrome,
      probeBaseline: PROBE_BASELINE,
      loadMaxPct: tightenedLoad,
      drainPollMs: tightenedPoll,
    });
    assert.equal(tightened.ok, true, JSON.stringify(tightened.errors));
    assert.equal(tightened.lockProtocol.configured.loadMaxPct, tightenedLoad);
    assert.equal(tightened.lockProtocol.configured.drainPollMs, tightenedPoll);
  }

  // M2 runner has no injectable lock driver and no nested M1-style `lock`
  // block: lock creation/release is exclusively M378's job.
  {
    const withLockDriver = buildM2FormalWindowRunPlan({ lockDriver: async () => ({}) });
    assert.equal(withLockDriver.ok, false);
    assert.ok(withLockDriver.errors.some((error) => error.code === 'unexpected-option' && error.path === 'lockDriver'));
    const nestedLock = buildM2FormalWindowRunPlan({ lock: { teamDir } });
    assert.equal(nestedLock.ok, false);
    assert.ok(nestedLock.errors.some((error) => error.code === 'unexpected-option' && error.path === 'lock'));
    const unknownKey = buildM2FormalWindowRunPlan({ snake_case_option: 1 });
    assert.equal(unknownKey.ok, false);
    assert.ok(unknownKey.errors.some((error) => error.code === 'unexpected-option' && error.path === 'snake_case_option'));
  }
});

// ---------------------------------------------------------------------------
// 4. Explicit lock target validation + preflight fail-closed
// ---------------------------------------------------------------------------

test('m409: explicit lock targets — teamDir or lockPath+slotsDir exclusive; conflict -> lock-target-conflict; partial/absent -> missing-lock-target; execute preflight exits 2 with zero side effects', async (t) => {
  const root = makeTempDir(t, 'm409-lock-targets-');
  const teamDir = path.join(root, 'team');
  const lockPath = path.join(root, 'custom', 'chrome.lock');
  const slotsDir = path.join(root, 'custom', 'slots');
  const resolvedTeam = path.resolve(teamDir);
  const resolvedLock = path.resolve(lockPath);
  const resolvedSlots = path.resolve(slotsDir);
  let probeChromeCalls = 0;
  const probeChrome = async () => {
    probeChromeCalls += 1;
    throw new Error('plan/preflight must never probe chrome');
  };
  const { drivers, calls } = makeDriverSpies();
  const base = { drivers, probeChrome, probeBaseline: PROBE_BASELINE };

  // 1. No target: dry-run plan inspectable, not ready, only lock-paths missing.
  const noTarget = buildM2FormalWindowRunPlan(base);
  assert.equal(noTarget.ok, true, JSON.stringify(noTarget.errors));
  assert.equal(noTarget.ready, false);
  assert.deepEqual(noTarget.readiness.missing.map((item) => `${item.code}@${item.path}`), ['missing-lock-target@teamDir']);
  assert.deepEqual(noTarget.readiness.checks.lockTargetExplicit, false);
  assert.deepEqual(noTarget.lockProtocol.lockTarget, { explicit: false, teamDir: null, lockPath: null, slotsDir: null });
  assert.equal(
    noTarget.lockProtocol.preconditions.find((item) => item.id === 'explicit-lock-target').satisfied,
    false,
  );
  assertDeepFrozen(noTarget);

  // 2. Partial targets: lockPath and slotsDir are a pair; either alone is incomplete.
  for (const [extra, missingPath, presentKey, resolvedPresent] of [
    [{ lockPath }, 'slotsDir', 'lockPath', resolvedLock],
    [{ slotsDir }, 'lockPath', 'slotsDir', resolvedSlots],
  ]) {
    const partialPlan = buildM2FormalWindowRunPlan({ ...base, ...extra });
    assert.equal(partialPlan.ok, true, JSON.stringify(partialPlan.errors));
    assert.equal(partialPlan.ready, false);
    assert.deepEqual(
      partialPlan.readiness.missing.map((item) => `${item.code}@${item.path}`),
      [`missing-lock-target@${missingPath}`],
      `only ${presentKey}`,
    );
    assert.equal(partialPlan.lockProtocol.lockTarget.explicit, false, presentKey);
    assert.equal(partialPlan.lockProtocol.lockTarget.teamDir, null, presentKey);
    assert.equal(partialPlan.lockProtocol.lockTarget[presentKey], resolvedPresent, presentKey);
  }

  // 3. teamDir only resolves lockPath/slotsDir under teamDir.
  const byTeam = buildM2FormalWindowRunPlan({ ...base, teamDir });
  assert.equal(byTeam.ok, true, JSON.stringify(byTeam.errors));
  assert.equal(byTeam.ready, true);
  assert.deepEqual(byTeam.readiness.missing, []);
  assert.deepEqual(byTeam.lockProtocol.lockTarget, {
    explicit: true,
    teamDir: resolvedTeam,
    lockPath: path.join(resolvedTeam, 'chrome.lock'),
    slotsDir: path.join(resolvedTeam, 'slots'),
  });

  // 4. lockPath + slotsDir only: explicit target, teamDir stays null (no implicit .team).
  const byPair = buildM2FormalWindowRunPlan({ ...base, lockPath, slotsDir });
  assert.equal(byPair.ok, true, JSON.stringify(byPair.errors));
  assert.equal(byPair.ready, true);
  assert.deepEqual(byPair.readiness.missing, []);
  assert.deepEqual(byPair.lockProtocol.lockTarget, {
    explicit: true,
    teamDir: null,
    lockPath: resolvedLock,
    slotsDir: resolvedSlots,
  });
  assert.notEqual(resolvedLock, path.join(resolvedTeam, 'chrome.lock'));

  // 5. Contradictory targets: teamDir together with lockPath and/or slotsDir
  // is lock-target-conflict (never missing-lock-target, never ready).
  for (const [label, conflict] of [
    ['teamDir+lockPath+slotsDir', { teamDir, lockPath, slotsDir }],
    ['teamDir+lockPath', { teamDir, lockPath }],
    ['teamDir+slotsDir', { teamDir, slotsDir }],
  ]) {
    const conflictPlan = buildM2FormalWindowRunPlan({ ...base, ...conflict });
    assert.equal(conflictPlan.ok, false, label);
    assert.equal(conflictPlan.ready, false, label);
    assert.equal(conflictPlan.errors.length, 1, label);
    assert.equal(conflictPlan.errors[0].code, 'lock-target-conflict', label);
    assert.equal(conflictPlan.errors[0].path, 'teamDir', label);
    assert.equal(typeof conflictPlan.errors[0].message, 'string', label);
    assert.equal(conflictPlan.errors[0].message.length > 0, true, label);
    assert.equal(conflictPlan.readiness.missing.some((item) => item.code === 'missing-lock-target'), false, label);
    assert.equal(conflictPlan.lockProtocol.lockTarget.explicit, false, label);
    assert.equal(
      conflictPlan.lockProtocol.preconditions.find((item) => item.id === 'explicit-lock-target').satisfied,
      false,
      label,
    );
    assert.equal(conflictPlan.lockProtocol.preconditions.find((item) => item.id === 'hard-gate-thresholds-locked').satisfied, true, label);
  }

  // 6. Execute-mode preflight: every invalid target fails with exit 2 before
  // any driver, probe, fs or lock access; nothing is created.
  const preflightCases = [
    ['no target', {}, 'missing-lock-target', 'teamDir'],
    ['only lockPath', { lockPath }, 'missing-lock-target', 'slotsDir'],
    ['only slotsDir', { slotsDir }, 'missing-lock-target', 'lockPath'],
    ['conflict all', { teamDir, lockPath, slotsDir }, 'lock-target-conflict', 'teamDir'],
    ['conflict pair', { teamDir, lockPath }, 'lock-target-conflict', 'teamDir'],
    ['conflict slots', { teamDir, slotsDir }, 'lock-target-conflict', 'teamDir'],
  ];
  for (const [label, extra, code, errorPath] of preflightCases) {
    const result = await runM2FormalWindowEndToEnd({ ...base, ...extra, dryRun: false });
    assertFailClosedResult(result, label, 'preflight');
    assert.equal(result.executed, false, label);
    assert.equal(result.errors.length, 1, `${label}: ${JSON.stringify(result.errors)}`);
    assert.equal(result.errors[0].code, code, label);
    assert.equal(result.errors[0].path, errorPath, label);
    assert.equal(result.errors[0].source, 'formal-window-run', label);
    assert.equal(result.guards.preflightRefusedBeforeSideEffects, true, label);
    assert.equal(result.guards.browserLaunchedByRunner, false, label);
    assert.equal(result.guards.lockCreatedByRunner, false, label);
    assert.equal(result.guards.reportsWrite, false, label);
  }
  assert.equal(calls.length, 0);
  assert.equal(probeChromeCalls, 0);
  assert.deepEqual(fs.readdirSync(root), [], '锁目标预检失败不得创建任何目录/锁/槽文件');

  // 7. Missing probeChrome / probeBaseline / drivers / aborted signal report
  // readiness items without throwing; execute refuses with exit 2.
  {
    const noProbeChrome = buildM2FormalWindowRunPlan({ drivers, teamDir, probeBaseline: PROBE_BASELINE });
    assert.equal(noProbeChrome.ok, true);
    assert.equal(noProbeChrome.ready, false);
    assert.deepEqual(noProbeChrome.readiness.missing.map((item) => `${item.code}@${item.path}`), ['missing-injectable@probeChrome']);
    assert.equal(noProbeChrome.readiness.checks.probeChromeInjected, false);
    assert.equal(noProbeChrome.lockProtocol.preconditions.find((item) => item.id === 'probe-chrome-injected').satisfied, false);
    const noProbeChromeRun = await runM2FormalWindowEndToEnd({ drivers, teamDir, probeBaseline: PROBE_BASELINE, dryRun: false });
    assertFailClosedResult(noProbeChromeRun, 'no probeChrome');
    assert.deepEqual(noProbeChromeRun.errors.map((error) => `${error.code}@${error.path}`), ['missing-injectable@probeChrome']);

    const noBaseline = buildM2FormalWindowRunPlan({ drivers, teamDir, probeChrome });
    assert.equal(noBaseline.ok, true);
    assert.equal(noBaseline.ready, false);
    assert.deepEqual(noBaseline.readiness.missing.map((item) => `${item.code}@${item.path}`), ['missing-probe-baseline@probeBaseline']);
    assert.equal(noBaseline.lockProtocol.preconditions.find((item) => item.id === 'probe-baseline-positive').satisfied, false);
    const noBaselineRun = await runM2FormalWindowEndToEnd({ drivers, teamDir, probeChrome, dryRun: false });
    assertFailClosedResult(noBaselineRun, 'no probeBaseline');
    assert.deepEqual(noBaselineRun.errors.map((error) => `${error.code}@${error.path}`), ['missing-probe-baseline@probeBaseline']);

    const partialDrivers = {};
    for (const name of M2_WINDOW_DRIVER_NAMES) {
      if (name === 'runCircuitDrill') continue;
      partialDrivers[name] = async () => {
        throw new Error('preflight must never invoke drivers');
      };
    }
    const missingDriversPlan = buildM2FormalWindowRunPlan({
      drivers: partialDrivers, teamDir, probeChrome, probeBaseline: PROBE_BASELINE,
    });
    assert.equal(missingDriversPlan.ok, true);
    assert.equal(missingDriversPlan.ready, false);
    assert.deepEqual(missingDriversPlan.drivers.missing, ['runCircuitDrill']);
    assert.equal(missingDriversPlan.drivers.ready, false);
    assert.deepEqual(missingDriversPlan.readiness.missing.map((item) => `${item.code}@${item.path}`), ['missing-driver@drivers.runCircuitDrill']);
    const driversReady = missingDriversPlan.lockProtocol.preconditions.find((item) => item.id === 'drivers-ready');
    assert.equal(driversReady.satisfied, false);
    assert.deepEqual(driversReady.missingDrivers, ['runCircuitDrill']);
    const missingDriversRun = await runM2FormalWindowEndToEnd({
      drivers: partialDrivers, teamDir, probeChrome, probeBaseline: PROBE_BASELINE, dryRun: false,
    });
    assertFailClosedResult(missingDriversRun, 'missing driver');
    assert.deepEqual(missingDriversRun.errors.map((error) => `${error.code}@${error.path}`), ['missing-driver@drivers.runCircuitDrill']);
    assert.equal(missingDriversRun.errors[0].source, 'formal-window-run');

    const aborted = new AbortController();
    aborted.abort();
    const abortedPlan = buildM2FormalWindowRunPlan({ ...base, teamDir, signal: aborted.signal });
    assert.equal(abortedPlan.ok, true);
    assert.equal(abortedPlan.ready, false);
    assert.deepEqual(abortedPlan.readiness.missing.map((item) => `${item.code}@${item.path}`), ['runner-aborted@signal']);
    assert.equal(abortedPlan.readiness.checks.signalNotAborted, false);
    assert.equal(abortedPlan.lockProtocol.preconditions.find((item) => item.id === 'signal-not-aborted').satisfied, false);
    const abortedRun = await runM2FormalWindowEndToEnd({ ...base, teamDir, signal: aborted.signal, dryRun: false });
    assertFailClosedResult(abortedRun, 'pre-aborted signal');
    assert.deepEqual(abortedRun.errors.map((error) => `${error.code}@${error.path}`), ['runner-aborted@signal']);
  }

  // 8. Bare execute preflight aggregates all readiness failures in one structured refusal.
  {
    const bare = await runM2FormalWindowEndToEnd({ dryRun: false });
    assertFailClosedResult(bare, 'bare execute preflight');
    assert.equal(bare.errors.length, 1 + 1 + 1 + M2_WINDOW_DRIVER_NAMES.length);
    const keys = bare.errors.map((error) => `${error.code}@${error.path}`);
    assert.equal(new Set(keys).size, keys.length, 'preflight errors 不得重复');
    assert.ok(keys.includes('missing-lock-target@teamDir'));
    assert.ok(keys.includes('missing-injectable@probeChrome'));
    assert.ok(keys.includes('missing-probe-baseline@probeBaseline'));
    for (const name of M2_WINDOW_DRIVER_NAMES) assert.ok(keys.includes(`missing-driver@drivers.${name}`), name);
    for (const error of bare.errors) {
      assert.equal(error.source, 'formal-window-run');
      assert.equal(typeof error.code, 'string');
      assert.equal(typeof error.path, 'string');
      assert.equal(typeof error.message, 'string');
      assert.equal(error.message.length > 0, true);
    }
    assert.equal(calls.length, 0);
    assert.equal(probeChromeCalls, 0);
    assert.deepEqual(fs.readdirSync(root), []);
  }

  // 9. Option-shape negatives: wrong probeChrome type, invalid baseline values,
  // conflicting baseline aliases, bad probeAggregate.
  {
    const badProbe = buildM2FormalWindowRunPlan({ drivers, teamDir, probeChrome: 'nope', probeBaseline: PROBE_BASELINE });
    assert.equal(badProbe.ok, false);
    assert.ok(badProbe.errors.some((error) => error.code === 'invalid-option' && error.path === 'probeChrome'));
    assert.ok(badProbe.readiness.missing.some((item) => item.code === 'missing-injectable' && item.path === 'probeChrome'));
    for (const badBaseline of [0, -1, '100', NaN, Infinity]) {
      const bad = buildM2FormalWindowRunPlan({ drivers, teamDir, probeChrome, probeBaseline: badBaseline });
      assert.equal(bad.ok, false, String(badBaseline));
      assert.ok(bad.errors.some((error) => error.code === 'invalid-option' && error.path === 'probeBaseline'), String(badBaseline));
      assert.ok(bad.readiness.missing.some((item) => item.code === 'missing-probe-baseline'), String(badBaseline));
    }
    const conflictingBaseline = buildM2FormalWindowRunPlan({
      drivers, teamDir, probeChrome, probeBaseline: PROBE_BASELINE, baselineProbe: PROBE_BASELINE - 10,
    });
    assert.equal(conflictingBaseline.ok, false);
    assert.ok(conflictingBaseline.errors.some((error) => error.code === 'conflicting-probe-baseline' && error.path === 'probeBaseline'));
    const badAggregate = buildM2FormalWindowRunPlan({ drivers, teamDir, probeChrome, probeBaseline: PROBE_BASELINE, probeAggregate: 'median-ish' });
    assert.equal(badAggregate.ok, false);
    assert.ok(badAggregate.errors.some((error) => error.code === 'invalid-option' && error.path === 'probeAggregate'));
  }

  // 10. CLI lock-target flags / parseArgs parity.
  {
    assert.deepEqual(parseArgs([]), {
      run: false,
      teamDir: null,
      lockPath: null,
      slotsDir: null,
      driverModule: null,
      windowId: null,
      owner: null,
      task: null,
      probeBaseline: null,
      probeAggregate: null,
      phaseTimeoutMs: null,
      inWindowTimeoutMs: null,
      generatedAt: null,
      sampleCountsPath: null,
      outPath: null,
      verdictOutPath: null,
      verdictFormat: 'json',
      verdictFormatSet: false,
      allowReportsWrite: false,
      help: false,
    });
    const parsed = parseArgs([
      '--run', '--team-dir', 'T', '--driver-module', 'd.mjs', '--probe-baseline', '100',
      '--window-id', 'win-cli', '--owner', 'owner-x', '--task', 'M409',
    ]);
    assert.equal(parsed.run, true);
    assert.equal(parsed.teamDir, 'T');
    assert.equal(parsed.driverModule, 'd.mjs');
    assert.equal(parsed.probeBaseline, 100);
    assert.equal(parsed.windowId, 'win-cli');
    assert.equal(parsed.owner, 'owner-x');
    assert.equal(parsed.task, 'M409');
    assert.throws(() => parseArgs(['--team-dir', 'A', '--lock-path', 'B', '--slots-dir', 'C']), /不能与 --lock-path\/--slots-dir 同时提供/);
    assert.throws(() => parseArgs(['--team-dir', 'A', '--lock-path', 'B']), /不能与 --lock-path\/--slots-dir 同时提供/);
    assert.throws(() => parseArgs(['--team-dir', 'A', '--slots-dir', 'C']), /不能与 --lock-path\/--slots-dir 同时提供/);
    assert.throws(() => parseArgs(['--lock-path', 'B']), /必须同时提供/);
    assert.throws(() => parseArgs(['--slots-dir', 'C']), /必须同时提供/);
    assert.throws(() => parseArgs(['--run']), /--run 需要显式 --team-dir/);
    assert.throws(() => parseArgs(['--run', '--team-dir', 'T']), /--driver-module/);
    assert.throws(() => parseArgs(['--run', '--team-dir', 'T', '--driver-module', 'd.mjs']), /--probe-baseline/);
    assert.throws(() => parseArgs(['--run', '--team-dir', 'T', '--driver-module', 'd.mjs', '--probe-baseline', '0']), /positive finite number/);

    const emptyCwd = makeTempDir(t, 'm409-cli-lock-');
    const cliBadCases = [
      [['--team-dir', 'A', '--lock-path', 'B', '--slots-dir', 'C'], '不能与 --lock-path/--slots-dir 同时提供'],
      [['--team-dir', 'A', '--lock-path', 'B'], '不能与 --lock-path/--slots-dir 同时提供'],
      [['--lock-path', 'B'], '必须同时提供'],
      [['--slots-dir', 'C'], '必须同时提供'],
      [['--run'], '--run 需要显式 --team-dir'],
      [['--run', '--team-dir', 'T'], '--driver-module'],
      [['--run', '--team-dir', 'T', '--driver-module', 'd.mjs'], '--probe-baseline'],
      [['--run', '--team-dir', 'T', '--driver-module', 'd.mjs', '--probe-baseline', '0'], 'positive finite number'],
      [['--run', '--team-dir', 'T', '--driver-module', 'd.mjs', '--probe-baseline', '100', '--probe-aggregate', 'avg'], '--probe-aggregate must be one of'],
    ];
    for (const [argv, needle] of cliBadCases) {
      const res = runNodeCli(RUNNER_CLI, argv, { cwd: emptyCwd });
      assert.equal(res.status, 2, `${argv.join(' ')}: ${res.stderr}`);
      assert.equal(res.stdout, '', argv.join(' '));
      assert.ok(res.stderr.includes(needle), `${argv.join(' ')}: stderr 应包含 ${needle}，实际 ${res.stderr.slice(0, 300)}`);
    }
    assert.deepEqual(fs.readdirSync(emptyCwd), [], '锁目标参数错误不得创建目录/文件');

    // CLI dry-run resolves explicit targets exactly like the API plan (nothing created).
    const cliByTeamRes = runNodeCli(RUNNER_CLI, ['--team-dir', teamDir], { cwd: emptyCwd });
    assert.equal(cliByTeamRes.status, 0, cliByTeamRes.stderr);
    const cliByTeam = JSON.parse(cliByTeamRes.stdout);
    assert.deepEqual(cliByTeam.plan.lockProtocol.lockTarget, byTeam.lockProtocol.lockTarget);
    const cliTeamMissing = cliByTeam.plan.readiness.missing.map((item) => `${item.code}@${item.path}`);
    assert.equal(cliTeamMissing.includes('missing-lock-target@teamDir'), false, 'CLI --team-dir 已显式提供锁目标');
    assert.ok(cliTeamMissing.includes('missing-injectable@probeChrome'), JSON.stringify(cliTeamMissing));
    for (const name of M2_WINDOW_DRIVER_NAMES) {
      assert.ok(cliTeamMissing.includes(`missing-driver@drivers.${name}`), name);
    }
    assert.equal(cliByTeam.plan.ready, false);
    const cliByPairRes = runNodeCli(RUNNER_CLI, ['--lock-path', lockPath, '--slots-dir', slotsDir], { cwd: emptyCwd });
    assert.equal(cliByPairRes.status, 0, cliByPairRes.stderr);
    assert.deepEqual(JSON.parse(cliByPairRes.stdout).plan.lockProtocol.lockTarget, byPair.lockProtocol.lockTarget);
    assert.deepEqual(fs.readdirSync(root), [], 'CLI 计划不得创建锁目录');

    // CLI dry-run plan (no drivers injectable via flags) equals API plan.
    const cliPlanArgs = [
      '--team-dir', teamDir, '--probe-baseline', String(PROBE_BASELINE),
      '--window-id', 'win-cli-plan', '--phase-timeout-ms', '5000', '--generated-at', FIXED_GENERATED_AT,
    ];
    const cliPlanRes = runNodeCli(RUNNER_CLI, cliPlanArgs, { cwd: emptyCwd });
    assert.equal(cliPlanRes.status, 0, cliPlanRes.stderr);
    const cliSummary = JSON.parse(cliPlanRes.stdout);
    const apiPlan = buildM2FormalWindowRunPlan({
      dryRun: true,
      teamDir,
      probeBaseline: PROBE_BASELINE,
      windowId: 'win-cli-plan',
      phaseTimeoutMs: 5000,
      generatedAt: FIXED_GENERATED_AT,
    });
    assert.deepEqual(cliSummary.plan, JSON.parse(JSON.stringify(apiPlan)), 'CLI dry-run 计划必须与 API 计划逐字段一致');
    assert.equal(cliSummary.plan.ready, false, 'CLI dry-run 无驱动/probeChrome 注入，不得声称 ready');
    assert.equal(cliSummary.plan.ok, true);
    assert.equal(cliSummary.plan.drivers.ready, false);
    assert.deepEqual(cliSummary.plan.drivers.missing, [...M2_WINDOW_DRIVER_NAMES]);
    assert.deepEqual(cliSummary.plan.guards, noTarget.guards);
    assert.deepEqual(fs.readdirSync(emptyCwd), []);

    // CLI --run preflight with a module that injects no drivers/probeChrome: exit 2, zero writes.
    const cliTemp = makeTempDir(t, 'm409-cli-preflight-');
    const modulePath = path.join(cliTemp, 'empty-driver.mjs');
    fs.writeFileSync(modulePath, 'export const createFormalWindowRunDeps = () => ({});\n', 'utf8');
    const cliTeam = path.join(cliTemp, 'team-run');
    const runPreflight = runNodeCli(RUNNER_CLI, [
      '--run', '--team-dir', cliTeam, '--driver-module', modulePath, '--probe-baseline', String(PROBE_BASELINE),
    ], { cwd: cliTemp });
    assert.equal(runPreflight.status, 2, runPreflight.stderr);
    assert.equal(runPreflight.stdout, '');
    assert.ok(runPreflight.stderr.includes('error: M2 formal window refused at stage=preflight'), runPreflight.stderr.slice(0, 300));
    const refusal = extractJsonFromText(runPreflight.stderr);
    assert.equal(refusal.ok, false);
    assert.equal(refusal.stage, 'preflight');
    assert.equal(refusal.exitCode, 2);
    assert.equal(refusal.executed, false);
    const refusalKeys = refusal.errors.map((error) => `${error.code}@${error.path}`);
    assert.ok(refusalKeys.includes('missing-injectable@probeChrome'), JSON.stringify(refusalKeys));
    for (const name of M2_WINDOW_DRIVER_NAMES) assert.ok(refusalKeys.includes(`missing-driver@drivers.${name}`), name);
    assert.equal(fs.existsSync(cliTeam), false, 'CLI 预检失败不得创建 team 目录/锁');
    assert.deepEqual(fs.readdirSync(cliTemp), ['empty-driver.mjs']);

    // CLI vs driver module conflicting inputs are refused before execution.
    const conflictPath = path.join(cliTemp, 'conflict-driver.mjs');
    fs.writeFileSync(
      conflictPath,
      "export const createFormalWindowRunDeps = () => ({ teamDir: 'C:/m409-other-team' });\n",
      'utf8',
    );
    const cliTeamOther = path.join(cliTemp, 'team-cli');
    const conflictRes = runNodeCli(RUNNER_CLI, [
      '--run', '--team-dir', cliTeamOther, '--driver-module', conflictPath, '--probe-baseline', String(PROBE_BASELINE),
    ], { cwd: cliTemp });
    assert.equal(conflictRes.status, 2, conflictRes.stderr);
    assert.equal(conflictRes.stdout, '');
    assert.ok(conflictRes.stderr.includes('CLI 与 driver module 输入冲突'), conflictRes.stderr);
    const conflictJson = extractJsonFromText(conflictRes.stderr);
    assert.equal(conflictJson.ok, false);
    assert.deepEqual(conflictJson.errors.map((error) => `${error.code}@${error.path}`), ['conflicting-input@teamDir']);
    assert.equal(fs.existsSync(cliTeamOther), false);
  }
});

// ---------------------------------------------------------------------------
// 5. reports/ write guard + input overwrite guard + dry-run/CLI zero side effects
// ---------------------------------------------------------------------------

test('m409: reports/ write guard — default refused case-insensitively (API+CLI), --allow-reports-write only in temp dir; input overwrite refused; dry-run writes nothing', (t) => {
  const emptyCwd = makeTempDir(t, 'm409-cli-empty-');
  const guardCwd = makeTempDir(t, 'm409-cli-guard-');

  // Default dry-run (no args): exit 0, plan JSON on stdout, no files.
  const dry1 = runNodeCli(RUNNER_CLI, [], { cwd: emptyCwd });
  assert.equal(dry1.status, 0, dry1.stderr);
  assert.ok(dry1.stderr.includes('plan: dryRun=true'), dry1.stderr);
  const dryJson = JSON.parse(dry1.stdout);
  assert.equal(dryJson.schemaVersion, M2_FORMAL_WINDOW_RUN_SCHEMA_VERSION);
  assert.equal(dryJson.kind, M2_FORMAL_WINDOW_RUN_KIND);
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.executed, false);
  assert.equal(dryJson.mode, 'dry-run');
  assert.equal(dryJson.stage, 'dry-run');
  assert.equal(dryJson.ok, true);
  assert.equal(dryJson.exitCode, 0);
  assert.equal(dryJson.formalPass, false);
  assert.equal(dryJson.windowValid, false);
  assert.deepEqual(dryJson.errors, []);
  assert.equal(dryJson.plan.phases.length, 10);
  assert.equal(dryJson.plan.lockProtocol.steps.length, 15);
  assert.equal(dryJson.plan.lockProtocol.requiredOuterMetaFieldCount, 27);
  const apiBare = buildM2FormalWindowRunPlan({ dryRun: true });
  assert.deepEqual(dryJson.plan, JSON.parse(JSON.stringify(apiBare)), 'CLI 默认 dry-run 计划必须与 API 计划逐字段一致');
  assert.deepEqual(fs.readdirSync(emptyCwd), [], '默认 dry-run 不得写文件');
  const dry2 = runNodeCli(RUNNER_CLI, [], { cwd: emptyCwd });
  assert.equal(dry2.status, 0);
  assert.equal(dry2.stdout, dry1.stdout, '无时间注入时 dry-run 输出必须确定性一致');

  // --help exits 0, no writes.
  const help = runNodeCli(RUNNER_CLI, ['--help'], { cwd: emptyCwd });
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes('usage: node tools/m2/formal-window-run.mjs'));
  assert.ok(help.stdout.includes('--allow-reports-write'));
  assert.ok(help.stdout.includes('--team-dir'));
  assert.ok(help.stdout.includes('--lock-path'));
  assert.ok(help.stdout.includes('--slots-dir'));
  assert.ok(help.stdout.includes('退出码：0='));
  assert.deepEqual(fs.readdirSync(emptyCwd), []);
  const helpShort = runNodeCli(RUNNER_CLI, ['-h'], { cwd: emptyCwd });
  assert.equal(helpShort.status, 0);
  assert.equal(helpShort.stdout, help.stdout);

  // Illegal args always exit 2 with stderr and zero writes.
  for (const argv of [
    ['--unknown'],
    ['--out'],
    ['--team-dir'],
    ['--run', '--dry-run'],
    ['--phase-timeout-ms', '0'],
    ['--phase-timeout-ms', '1.5'],
    ['--in-window-timeout-ms', '-1'],
    ['--probe-baseline', '0'],
    ['--probe-baseline', '-1'],
    ['--probe-baseline', 'abc'],
    ['--probe-aggregate', 'average'],
    ['--verdict-out', 'v.json'],
    ['--verdict-format', 'json'],
    ['--verdict-format', 'xml', '--verdict-out', 'x'],
  ]) {
    const res = runNodeCli(RUNNER_CLI, argv, { cwd: emptyCwd });
    assert.equal(res.status, 2, JSON.stringify(argv));
    assert.ok(res.stderr.length > 0, JSON.stringify(argv));
    assert.equal(res.stdout, '', JSON.stringify(argv));
  }
  assert.deepEqual(fs.readdirSync(emptyCwd), [], '参数错误不得写文件');

  // CLI dry-run --out writes plan summary inside temp; stdout stays empty.
  {
    const outPath = path.join(guardCwd, 'out', 'plan.json');
    const res = runNodeCli(RUNNER_CLI, [
      '--team-dir', path.join(guardCwd, 'team'),
      '--probe-baseline', String(PROBE_BASELINE),
      '--window-id', 'win-cli-out',
      '--generated-at', FIXED_GENERATED_AT,
      '--out', outPath,
    ], { cwd: guardCwd });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, '');
    assert.equal(fs.existsSync(outPath), true);
    const summary = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(summary.dryRun, true);
    assert.equal(summary.stage, 'dry-run');
    assert.equal(summary.ok, true);
    assert.equal(summary.windowId, 'win-cli-out');
    assert.equal(summary.plan.lockProtocol.lockTarget.explicit, true);
    assert.equal(summary.plan.lockProtocol.lockTarget.teamDir, path.resolve(guardCwd, 'team'));
    assert.equal(fs.existsSync(path.join(guardCwd, 'team')), false, 'dry-run CLI 不得创建 chrome.lock/team 目录');
    fs.rmSync(path.join(guardCwd, 'out'), { recursive: true, force: true });
  }

  // reports/ targets refused by default (relative / case variants / nested / audit reports dir), zero writes.
  for (const [label, target] of [
    ['relative reports path', path.join(guardCwd, 'reports', 'summary.json')],
    ['case-variant Reports', path.join(guardCwd, 'Reports', 'SUMMARY.JSON')],
    ['nested REPORTS', path.join(guardCwd, 'out', 'RePoRtS', 'deep', 'out.json')],
    ['audit reports dir', path.join(AUDIT_DIR, 'reports', 'm409-must-never-exist.json')],
  ]) {
    assert.equal(fs.existsSync(target), false, `${label}: precondition target must not exist`);
    const res = runNodeCli(RUNNER_CLI, ['--team-dir', path.join(guardCwd, 'team'), '--out', target], { cwd: guardCwd });
    assert.equal(res.status, 2, label);
    assert.ok(res.stderr.includes('refusing to write'), `${label}: ${res.stderr.slice(0, 200)}`);
    assert.equal(res.stdout, '', label);
    assert.equal(fs.existsSync(target), false, `${label}: 不得落盘`);
  }
  // --verdict-out under reports/ in --run mode is refused BEFORE loading driver module / touching lock.
  {
    const dummyModule = path.join(guardCwd, 'dummy-driver.mjs');
    fs.writeFileSync(dummyModule, "throw new Error('driver module must not be loaded when reports guard refuses');\n", 'utf8');
    const outOk = path.join(guardCwd, 'out', 'summary.json');
    const res = runNodeCli(RUNNER_CLI, [
      '--run', '--team-dir', path.join(guardCwd, 'team'), '--driver-module', dummyModule,
      '--probe-baseline', String(PROBE_BASELINE),
      '--out', outOk, '--verdict-out', path.join(guardCwd, 'REPORTS', 'verdict.md'),
    ], { cwd: guardCwd });
    assert.equal(res.status, 2, res.stderr);
    assert.ok(res.stderr.includes('refusing to write --verdict-out'), res.stderr.slice(0, 300));
    assert.equal(res.stdout, '');
    assert.equal(fs.existsSync(outOk), false);
    assert.equal(fs.existsSync(path.join(guardCwd, 'REPORTS', 'verdict.md')), false);
    assert.equal(fs.existsSync(path.join(guardCwd, 'team')), false);
    fs.rmSync(dummyModule);
  }
  assert.equal(fs.existsSync(path.join(guardCwd, 'reports')), false, '被拒绝的 reports 写入不得创建目录');

  // --allow-reports-write only writes INSIDE the temp dir.
  {
    const target = path.join(guardCwd, 'reports', 'summary.json');
    const res = runNodeCli(RUNNER_CLI, [
      '--out', target, '--generated-at', FIXED_GENERATED_AT, '--allow-reports-write',
    ], { cwd: guardCwd });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, '');
    assert.ok(res.stderr.includes('plan: dryRun=true mode=dry-run'), res.stderr);
    assert.equal(fs.existsSync(target), true);
    assert.equal(path.resolve(target).startsWith(`${path.resolve(guardCwd)}${path.sep}`), true, 'reports 写入只允许发生在临时目录内');
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.stage, 'dry-run');
    assert.equal(parsed.ok, true);
    assert.equal(parsed.generatedAt, FIXED_GENERATED_AT);
    const caseVariant = path.join(guardCwd, 'RePoRtS', 'allowed.json');
    const variantRes = runNodeCli(RUNNER_CLI, ['--out', caseVariant, '--allow-reports-write'], { cwd: guardCwd });
    assert.equal(variantRes.status, 0, variantRes.stderr);
    assert.equal(fs.existsSync(caseVariant), true);
    assert.equal(listTree(guardCwd).every((entry) => entry.startsWith('reports/') || entry.startsWith('RePoRtS/')), true, '只允许写入临时目录内');
    fs.rmSync(path.join(guardCwd, 'reports'), { recursive: true, force: true });
    fs.rmSync(path.join(guardCwd, 'RePoRtS'), { recursive: true, force: true });
  }

  // --sample-counts sidecar: wrapper and direct object accepted; bad sidecars exit 2 with zero writes.
  {
    const sidecarCwd = makeTempDir(t, 'm409-cli-sidecar-');
    const wrapperPath = path.join(sidecarCwd, 'sc-wrapper.json');
    fs.writeFileSync(wrapperPath, JSON.stringify({ sampleCounts: { ...SIDE_CAR_COUNTS } }), 'utf8');
    const out1 = path.join(sidecarCwd, 'out', 'plan1.json');
    const res1 = runNodeCli(RUNNER_CLI, ['--team-dir', path.join(sidecarCwd, 'team'), '--sample-counts', wrapperPath, '--out', out1], { cwd: sidecarCwd });
    assert.equal(res1.status, 0, res1.stderr);
    assert.equal(JSON.parse(fs.readFileSync(out1, 'utf8')).plan.ok, true);
    const directPath = path.join(sidecarCwd, 'sc-direct.json');
    fs.writeFileSync(directPath, JSON.stringify({ ...SIDE_CAR_COUNTS }), 'utf8');
    const res2 = runNodeCli(RUNNER_CLI, ['--team-dir', path.join(sidecarCwd, 'team'), '--sample-counts', directPath], { cwd: sidecarCwd });
    assert.equal(res2.status, 0, res2.stderr);
    assert.equal(JSON.parse(res2.stdout).plan.ok, true);

    const badBlockPath = path.join(sidecarCwd, 'sc-bad-block.json');
    fs.writeFileSync(badBlockPath, JSON.stringify({ sampleCounts: { 'unknown-block': 1 } }), 'utf8');
    const badBlock = runNodeCli(RUNNER_CLI, ['--team-dir', path.join(sidecarCwd, 'team'), '--sample-counts', badBlockPath, '--out', path.join(sidecarCwd, 'bad-out.json')], { cwd: sidecarCwd });
    assert.equal(badBlock.status, 2, badBlock.stderr);
    assert.ok(badBlock.stderr.includes('invalid-option'), badBlock.stderr.slice(0, 300));
    assert.equal(badBlock.stdout, '');
    assert.equal(fs.existsSync(path.join(sidecarCwd, 'bad-out.json')), false);

    const brokenPath = path.join(sidecarCwd, 'sc-broken.json');
    fs.writeFileSync(brokenPath, '{ not json', 'utf8');
    const broken = runNodeCli(RUNNER_CLI, ['--team-dir', path.join(sidecarCwd, 'team'), '--sample-counts', brokenPath], { cwd: sidecarCwd });
    assert.equal(broken.status, 2);
    assert.ok(broken.stderr.includes('invalid JSON in --sample-counts'), broken.stderr);
    assert.equal(broken.stdout, '');

    const missing = runNodeCli(RUNNER_CLI, ['--team-dir', path.join(sidecarCwd, 'team'), '--sample-counts', path.join(sidecarCwd, 'missing.json')], { cwd: sidecarCwd });
    assert.equal(missing.status, 2);
    assert.ok(missing.stderr.includes('cannot read --sample-counts'), missing.stderr);
    assert.equal(missing.stdout, '');
  }

  // Input-overwrite guard: --out aliasing --sample-counts refused in both flag orders; input untouched.
  {
    const overwriteCwd = makeTempDir(t, 'm409-cli-overwrite-');
    const sidecar = path.join(overwriteCwd, 'sc.json');
    const original = JSON.stringify({ ...SIDE_CAR_COUNTS });
    fs.writeFileSync(sidecar, original, 'utf8');
    for (const argv of [
      ['--team-dir', path.join(overwriteCwd, 'team'), '--sample-counts', sidecar, '--out', sidecar],
      ['--team-dir', path.join(overwriteCwd, 'team'), '--out', sidecar, '--sample-counts', sidecar],
    ]) {
      const res = runNodeCli(RUNNER_CLI, argv, { cwd: overwriteCwd });
      assert.equal(res.status, 2, JSON.stringify(argv));
      assert.ok(res.stderr.includes('refusing to overwrite input file'), res.stderr.slice(0, 300));
      assert.equal(res.stdout, '');
      assert.equal(fs.readFileSync(sidecar, 'utf8'), original, '输入文件不得被覆盖');
    }
    if (process.platform === 'win32') {
      const variant = path.join(overwriteCwd, 'SC.JSON');
      const res = runNodeCli(RUNNER_CLI, ['--team-dir', path.join(overwriteCwd, 'team'), '--sample-counts', sidecar, '--out', variant], { cwd: overwriteCwd });
      assert.equal(res.status, 2);
      assert.ok(res.stderr.includes('refusing to overwrite input file'), res.stderr.slice(0, 300));
      assert.equal(fs.readFileSync(sidecar, 'utf8'), original);
    }
  }

  // Duplicate output targets / both outputs to stdout refused before loading driver module.
  {
    const dupCwd = makeTempDir(t, 'm409-cli-dup-');
    const modulePath = path.join(dupCwd, 'never-loaded.mjs');
    fs.writeFileSync(modulePath, "throw new Error('driver module must not be loaded for duplicate targets');\n", 'utf8');
    const same = path.join(dupCwd, 'out', 'same.json');
    const dup = runNodeCli(RUNNER_CLI, [
      '--run', '--team-dir', path.join(dupCwd, 'team'), '--driver-module', modulePath,
      '--probe-baseline', String(PROBE_BASELINE), '--out', same, '--verdict-out', same,
    ], { cwd: dupCwd });
    assert.equal(dup.status, 2, dup.stderr);
    assert.ok(dup.stderr.includes('指向同一文件'), dup.stderr.slice(0, 300));
    assert.equal(dup.stdout, '');
    assert.equal(fs.existsSync(same), false);
    const bothStdout = runNodeCli(RUNNER_CLI, [
      '--run', '--team-dir', path.join(dupCwd, 'team'), '--driver-module', modulePath,
      '--probe-baseline', String(PROBE_BASELINE), '--out', '-', '--verdict-out', '-',
    ], { cwd: dupCwd });
    assert.equal(bothStdout.status, 2, bothStdout.stderr);
    assert.ok(bothStdout.stderr.includes('不能同时输出到 stdout'), bothStdout.stderr);
    assert.equal(bothStdout.stdout, '');
    assert.equal(fs.existsSync(path.join(dupCwd, 'team')), false);
  }

  // Dry-run with --out inside temp writes the summary; exit 0; nothing else created.
  {
    const outCwd = makeTempDir(t, 'm409-cli-out-');
    const outPath = path.join(outCwd, 'summary.json');
    const res = runNodeCli(RUNNER_CLI, ['--out', outPath, '--generated-at', FIXED_GENERATED_AT], { cwd: outCwd });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, '');
    const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.generatedAt, FIXED_GENERATED_AT);
    assert.deepEqual(listTree(outCwd), ['summary.json']);
  }
});

// ---------------------------------------------------------------------------
// 6a. Real M378 outerMeta: runner/M360 verify == M391 checkOuterMeta(m2) == M391 CLI PASS
// ---------------------------------------------------------------------------

test('m409: real M378 outerMeta (temp team dir) — verifyWindowOuterMeta, M391 checkOuterMeta(m2) and M391 CLI agree PASS; expectedColdSamples binding rejections agree', (t) => {
  const meta = cloneJson(sharedMeta);
  assert.equal(Object.prototype.hasOwnProperty.call(meta, 'lockHeldThroughoutOuterRun'), true, '真实 M378 wrapper 形状需带 lockHeldThroughoutOuterRun 别名');
  for (const field of M2_FORMAL_REQUIRED_OUTER_META_FIELDS) {
    assert.equal(Object.prototype.hasOwnProperty.call(meta, field), true, `M378 outerMeta 缺 ${field}`);
  }
  assert.equal(fs.existsSync(path.join(sharedRoot, 'team', 'chrome.lock')), false, '共享夹具的锁必须已按归属 rename 释放');
  const releasedFiles = fs.readdirSync(path.join(sharedRoot, 'team')).filter((name) => name.startsWith('chrome.lock.released-'));
  assert.equal(releasedFiles.length, 1);
  assert.deepEqual(fs.readdirSync(path.join(sharedRoot, 'team', 'slots')), []);

  // Runner/M360-side verifier (same function M360 phase 5 and M387 use).
  const verifyBound = verifyWindowOuterMeta(meta, { expectedColdSamples: EXPECTED_COLD_SAMPLES });
  assert.equal(verifyBound.ok, true, JSON.stringify(verifyBound.errors));
  assert.equal(verifyBound.windowValid, true);
  assert.equal(verifyBound.exclusiveWindow, true);
  assert.equal(verifyBound.structureOk, true);
  assert.equal(verifyBound.expectedColdSamples, EXPECTED_COLD_SAMPLES);
  assert.deepEqual(verifyBound.failedChecks, []);
  assert.deepEqual(verifyBound.errors, []);
  assert.deepEqual(verifyBound.warnings, []);
  assertDeepFrozen(verifyBound);
  const verifyUnbound = verifyWindowOuterMeta(meta);
  assert.equal(verifyUnbound.ok, true, JSON.stringify(verifyUnbound.errors));
  assert.equal(verifyUnbound.expectedColdSamples, null);
  assert.equal(verifyUnbound.windowValid, true);

  // M391 pure check (m2): required fields + M360 verify + M344 + M339 + M346.
  const m2 = checkOuterMeta(meta, { milestone: 'm2', expectedColdSamples: EXPECTED_COLD_SAMPLES });
  assert.equal(m2.ok, true, JSON.stringify(m2.problems));
  assert.equal(m2.milestone, 'm2');
  assert.deepEqual(m2.checks.map((check) => check.id), [...EXPECTED_M2_CHECK_IDS]);
  assert.equal(m2.checks.every((check) => check.ok === true && check.problems.length === 0), true);
  assert.deepEqual(m2.problems, []);
  assertDeepFrozen(m2);
  const m2Verify = checkById(m2, 'm2.verifyWindowOuterMeta');
  assert.equal(m2Verify.ok, verifyBound.ok);
  assert.deepEqual(m2Verify.problems, dedupeStrings(verifyBound.errors.map(formatStructuredError)));
  assert.equal(checkById(m2, 'm2.requiredFields27').ok, true);
  assert.equal(checkById(m2, 'm2.m344ValidateColdDeckOuterMeta').ok, true);

  // Without binding and under milestone=both the same outerMeta still passes.
  const m2Unbound = checkOuterMeta(meta, { milestone: 'm2' });
  assert.equal(m2Unbound.ok, true, JSON.stringify(m2Unbound.problems));
  assert.deepEqual(m2Unbound.checks.map((check) => check.id), [...EXPECTED_M2_CHECK_IDS]);
  const both = checkOuterMeta(meta, { milestone: 'both', expectedColdSamples: EXPECTED_COLD_SAMPLES });
  assert.equal(both.ok, true, JSON.stringify(both.problems));
  assert.deepEqual(both.checks.map((check) => check.id), [
    'input.snapshot', 'm1.requiredFields27', 'm1.verifyM1WindowOuterMeta', ...EXPECTED_M2_CHECK_IDS.slice(1),
  ]);
  assert.equal(both.checks.every((check) => check.ok === true && check.problems.length === 0), true);
  assertDeepFrozen(both);

  // M391 CLI (real subprocess) agrees field-for-field and reads the input file read-only.
  const dir = makeTempDir(t, 'm409-m391-pass-');
  const metaPath = writeJson(dir, 'outerMeta.json', meta);
  const beforeText = fs.readFileSync(metaPath, 'utf8');
  const beforeTree = listTree(dir);
  const cli = runNodeCli(CHECK_OUTERMETA_CLI, [
    '--outer-meta', metaPath, '--milestone', 'm2', '--expected-cold-samples', String(EXPECTED_COLD_SAMPLES), '--json',
  ], { cwd: dir });
  assert.equal(cli.status, 0, `stdout=${cli.stdout}\nstderr=${cli.stderr}`);
  assert.equal(cli.stderr, '');
  const cliJson = JSON.parse(cli.stdout);
  assert.deepEqual(cliJson, JSON.parse(JSON.stringify(m2)), 'M391 CLI 输出必须与 checkOuterMeta 逐字段一致');
  assert.equal(fs.readFileSync(metaPath, 'utf8'), beforeText, 'M391 CLI 必须只读输入文件');
  assert.deepEqual(listTree(dir), beforeTree, 'M391 CLI 不得写任何文件');
  const cliStdin = runNodeCli(CHECK_OUTERMETA_CLI, [
    '--outer-meta', '-', '--milestone', 'm2', '--expected-cold-samples', String(EXPECTED_COLD_SAMPLES), '--json',
  ], { cwd: dir, input: beforeText });
  assert.equal(cliStdin.status, 0, cliStdin.stderr);
  assert.deepEqual(JSON.parse(cliStdin.stdout), cliJson);
  const cliRel = runNodeCli(CHECK_OUTERMETA_CLI, [
    '--outer-meta', 'outerMeta.json', '--milestone', 'm2', '--expected-cold-samples', String(EXPECTED_COLD_SAMPLES), '--json',
  ], { cwd: dir });
  assert.equal(cliRel.status, 0, cliRel.stderr);
  assert.deepEqual(JSON.parse(cliRel.stdout), cliJson);

  // Same-window sampleCounts binding: matching passes, any mismatch rejects identically in both tools.
  for (const wrong of [0, EXPECTED_COLD_SAMPLES - 1, EXPECTED_COLD_SAMPLES + 1]) {
    const verifyWrong = verifyWindowOuterMeta(meta, { expectedColdSamples: wrong });
    assert.equal(verifyWrong.ok, false, `verify expected=${wrong}`);
    assert.equal(verifyWrong.expectedColdSamples, wrong);
    assert.ok(verifyWrong.errors.length > 0, `verify expected=${wrong}`);
    const checkedWrong = checkOuterMeta(meta, { milestone: 'm2', expectedColdSamples: wrong });
    assert.equal(checkedWrong.ok, false, `M391 expected=${wrong}`);
    const windowCheck = checkById(checkedWrong, 'm2.verifyWindowOuterMeta');
    assert.equal(windowCheck.ok, verifyWrong.ok, `M391 verify 判定 expected=${wrong}`);
    assert.deepEqual(windowCheck.problems, dedupeStrings(verifyWrong.errors.map(formatStructuredError)));
    assert.equal(checkById(checkedWrong, 'm2.m344ValidateColdDeckOuterMeta').ok, false, `m344 expected=${wrong}`);

    const wrongPath = writeJson(dir, `wrong-${wrong}.json`, meta);
    const beforeWrong = fs.readFileSync(wrongPath, 'utf8');
    const wrongCli = runNodeCli(CHECK_OUTERMETA_CLI, [
      '--outer-meta', wrongPath, '--milestone', 'm2', '--expected-cold-samples', String(wrong), '--json',
    ], { cwd: dir });
    assert.equal(wrongCli.status, 1, `expected=${wrong}: stdout=${wrongCli.stdout}\nstderr=${wrongCli.stderr}`);
    assert.equal(wrongCli.stderr, '');
    assert.deepEqual(JSON.parse(wrongCli.stdout), JSON.parse(JSON.stringify(checkedWrong)));
    assert.equal(fs.readFileSync(wrongPath, 'utf8'), beforeWrong);
  }

  // Invalid expectedColdSamples: verify() fails closed without throwing; checkOuterMeta throws
  // RangeError; CLI exits 2 with stdout empty; --expected-cold-samples with m1 exits 2.
  for (const badExpected of [-1, 1.5, '16']) {
    const verifyBad = verifyWindowOuterMeta(meta, { expectedColdSamples: badExpected });
    assert.equal(verifyBad.ok, false, `verify bad expected ${String(badExpected)}`);
    assert.ok(verifyBad.errors.some((error) => error.code === 'invalid-option'), `verify bad expected ${String(badExpected)}`);
    assert.throws(() => checkOuterMeta(meta, { milestone: 'm2', expectedColdSamples: badExpected }), RangeError);
  }
  const badCli = runNodeCli(CHECK_OUTERMETA_CLI, [
    '--outer-meta', metaPath, '--milestone', 'm2', '--expected-cold-samples', '1.5', '--json',
  ], { cwd: dir });
  assert.equal(badCli.status, 2);
  assert.equal(badCli.stdout, '');
  assert.ok(badCli.stderr.includes('non-negative integer'), badCli.stderr);
  const m1WithExpected = runNodeCli(CHECK_OUTERMETA_CLI, [
    '--outer-meta', metaPath, '--milestone', 'm1', '--expected-cold-samples', String(EXPECTED_COLD_SAMPLES), '--json',
  ], { cwd: dir });
  assert.equal(m1WithExpected.status, 2);
  assert.equal(m1WithExpected.stdout, '');
  assert.ok(m1WithExpected.stderr.includes('仅适用于 --milestone m2 或 both'), m1WithExpected.stderr);
});

// ---------------------------------------------------------------------------
// 6b. Full green synthetic execute path: runner -> M391 PASS; M370 reproduces identical outputs
// ---------------------------------------------------------------------------

test('m409: full green synthetic execute path (real M378+M360+M364) — runner outerMeta passes M391 m2 CLI; M370 API+CLI reproduce identical bundle/report/verdict; options/deps read-only', async (t) => {
  const e2e = makeGreenDrivers();
  const lockPathRef = { current: null };
  let lockDuringPrep = null;
  let lockDuringArms = null;
  const tracked = wrapDrivers(e2e.driversRaw, {
    prepareWindow: async (ctx, run) => {
      lockDuringPrep = fs.existsSync(lockPathRef.current);
      return run();
    },
    runColdDeckArm: async (ctx, run) => {
      lockDuringArms = fs.existsSync(lockPathRef.current);
      return run();
    },
  });
  const runner = makeGreenRunnerOptions(t, tracked.drivers);
  lockPathRef.current = runner.lockPath;
  const optionKeysBefore = Object.keys(runner.options).sort();
  const driverKeysBefore = Object.keys(runner.options.drivers).sort();
  const driverRefsBefore = Object.entries(runner.options.drivers);

  const result = await runM2FormalWindowEndToEnd(runner.options);

  // ---- top-level verdict
  assert.equal(result.schemaVersion, M2_FORMAL_WINDOW_RUN_SCHEMA_VERSION);
  assert.equal(result.kind, M2_FORMAL_WINDOW_RUN_KIND);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.dryRun, false);
  assert.equal(result.executed, true);
  assert.equal(result.mode, 'execute');
  assert.equal(result.stage, 'complete');
  assert.equal(result.exitCode, M2_FORMAL_WINDOW_RUN_EXIT_CODES.FORMAL_PASS);
  assert.equal(result.formalPass, true, JSON.stringify(result.verdict && result.verdict.rejectedReasons));
  assert.equal(result.windowValid, true);
  assert.equal(result.windowId, WINDOW_ID);
  assert.equal(result.generatedAt, FIXED_GENERATED_AT);
  assert.deepEqual(result.errors, []);
  assert.equal(Array.isArray(result.warnings), true);
  assertDeepFrozen(result);

  // ---- inputs are read-only and never aliased into the result
  assert.deepEqual(Object.keys(runner.options).sort(), optionKeysBefore);
  assert.deepEqual(Object.keys(runner.options.drivers).sort(), driverKeysBefore);
  for (const [name, fn] of driverRefsBefore) assert.equal(runner.options.drivers[name], fn, name);
  assert.equal(runner.options.windowId, WINDOW_ID);

  // ---- lock protocol ordering: prep outside lock, arms inside lock, lock released by ownership rename
  assert.equal(lockDuringPrep, false, 'prepareWindow 必须在锁外执行');
  assert.equal(lockDuringArms, true, '窗内臂驱动必须在持锁期间执行');
  assert.deepEqual(tracked.order, ['prepareWindow', 'runColdDeckArm', 'runOptinDual', 'runPageErrorSweep', 'runCircuitDrill']);
  assert.equal(tracked.calls.prepareWindow, 1, 'prepareWindow 只调用一次（锁外预准备）');
  assert.equal(tracked.calls.runColdDeckArm, 1);
  assert.equal(tracked.calls.runOptinDual, 1);
  assert.equal(tracked.calls.runPageErrorSweep, 1);
  assert.equal(tracked.calls.runCircuitDrill, 1);
  assert.equal(tracked.calls.readOuterMeta, 0, '传入的 readOuterMeta 驱动绝不能被调用（M378 outerMeta 是唯一来源）');
  for (const name of ['prepareWindow', 'runColdDeckArm', 'runOptinDual', 'runPageErrorSweep', 'runCircuitDrill']) {
    assert.equal(tracked.contexts[name].phaseId, M2_WINDOW_DRIVER_PHASE_MAP[name], name);
    assert.equal(tracked.contexts[name].windowId, WINDOW_ID, name);
  }
  assert.equal(tracked.contexts.prepareWindow.inWindow, false);
  assert.equal(tracked.contexts.prepareWindow.phaseId, 'pre-lock-prep');
  assert.equal(tracked.contexts.runColdDeckArm.inWindow, true);
  assert.equal(tracked.contexts.runColdDeckArm.phaseId, 'timing-abba');
  assert.equal(tracked.contexts.runColdDeckArm.timeoutMs, 30000);

  // ---- fs side effects: atomic wx create once + ownership rename once; never unlink/rm/mkdir
  assert.equal(runner.calls.openSync.length, 1, '只允许一次原子建锁 openSync');
  assert.equal(runner.calls.openSync[0].path, runner.lockPath);
  assert.equal(runner.calls.openSync[0].flags, 'wx');
  assert.ok(runner.calls.writeFileSync >= 1, '锁内容必须写入');
  assert.equal(runner.calls.renameSync.length, 1, '只允许一次归属释放 rename');
  assert.equal(runner.calls.renameSync[0][0], runner.lockPath);
  assert.ok(runner.calls.renameSync[0][1].startsWith(`${runner.lockPath}.released-`));
  assert.equal(runner.calls.unlinkSync, 0);
  assert.equal(runner.calls.rmSync, 0);
  assert.equal(runner.calls.mkdirSync, 0, '库模式不得创建目录/写任何其它文件');
  assert.equal(fs.existsSync(runner.lockPath), false, '释放后 chrome.lock 不得存在');
  const released = fs.readdirSync(runner.teamDir).filter((name) => name.startsWith('chrome.lock.released-'));
  assert.equal(released.length, 1);
  const releasedContent = fs.readFileSync(path.join(runner.teamDir, released[0]), 'utf8');
  assert.match(releasedContent, /owner=m409-test/);
  assert.match(releasedContent, /task=M409/);
  assert.match(releasedContent, /pid=4321/);
  assert.ok(releasedContent.includes(`token=${TOKEN}`));
  assert.deepEqual(fs.readdirSync(runner.teamDir).filter((name) => !name.startsWith('chrome.lock.released-')), ['slots']);
  assert.deepEqual(fs.readdirSync(runner.slotsDir), []);

  // ---- 27-field outerMeta from M378
  const meta = result.outerMeta;
  assert.ok(meta && typeof meta === 'object');
  for (const field of FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS) {
    assert.equal(Object.prototype.hasOwnProperty.call(meta, field), true, `outerMeta 缺少 27 字段之一：${field}`);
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
  assert.equal(meta.lockReleased, true);
  assert.equal(meta.lockExistsAfterRelease, false);
  assert.equal(meta.scriptExitCode, 0);
  assert.equal(meta.pageErrorsTotal, 0);
  assert.equal(meta.contextsOpenAtEnd, 0);
  assert.equal(meta.openContextsAfterClose, 0);
  assert.equal(meta.contextLeakMax, 0);
  assert.equal(meta.contextTrackingValid, true);
  assert.equal(meta.functionalPass, true);
  assert.equal(meta.probesPass, true);
  assert.equal(meta.allLoadsOk, true);
  assert.equal(meta.maxLoadPctObserved, 12);
  assert.deepEqual(meta.sampleCounts, { ...SYNTHETIC_SAMPLE_COUNTS });
  assert.equal(meta.probes.preLock.pass, true);
  assert.equal(meta.probes.preWindow.pass, true);
  assert.equal(meta.probes.postWindow.pass, true);
  assert.equal(meta.inLockPostDriftRatio, 1);
  assert.equal(meta.postDriftRatio, 1);
  assertDeepFrozen(meta);

  assert.deepEqual(result.sampleCounts, meta.sampleCounts);
  assert.deepEqual(result.sampleCountsProvenance, {
    'cold-deck': 'measured:cold-deck-samples',
    'cold-battle': 'injected-sidecar',
    'steady-deck': 'injected-sidecar',
    'steady-battle': 'injected-sidecar',
  });
  assert.deepEqual(result.sampleCountsMissingBlocks, []);

  // ---- M360 verify + runner direct verifyWindowOuterMeta cross-check agree exactly
  const directVerify = verifyWindowOuterMeta(meta, { expectedColdSamples: EXPECTED_COLD_SAMPLES });
  assert.equal(directVerify.ok, true, JSON.stringify(directVerify.errors));
  assert.equal(directVerify.windowValid, true);
  assert.equal(directVerify.exclusiveWindow, true);
  assert.equal(directVerify.structureOk, true);
  assert.equal(directVerify.expectedColdSamples, EXPECTED_COLD_SAMPLES);
  assert.deepEqual(directVerify.failedChecks, []);
  assert.deepEqual(directVerify.errors, []);
  assert.deepEqual(result.outerMetaVerification, directVerify, 'summary 的 outerMetaVerification 必须等于直接 verifyWindowOuterMeta(M378 outerMeta)');
  assert.deepEqual(result.outerMetaConsistency, {
    consistent: true,
    reasons: [],
    requiredFieldCount: 27,
    missingFields: [],
    lockWindowValid: true,
    m360VerifyOk: true,
    m360VerifyWindowValid: true,
    directVerifyOk: true,
    directVerifyWindowValid: true,
    expectedColdSamples: EXPECTED_COLD_SAMPLES,
  });

  // ---- M360 10 phases all passed
  assert.equal(result.orchestrator.ok, true);
  assert.equal(result.orchestrator.schemaVersion, M2_WINDOW_ORCHESTRATOR_SCHEMA_VERSION);
  assert.equal(result.orchestrator.kind, M2_WINDOW_ORCHESTRATOR_KIND);
  assert.equal(result.orchestrator.dryRun, false);
  assert.equal(result.orchestrator.executed, true);
  assert.equal(result.orchestrator.windowId, WINDOW_ID);
  assert.equal(result.orchestrator.generatedAt, FIXED_GENERATED_AT);
  assert.equal(result.orchestrator.formalPass, true);
  assert.equal(result.orchestrator.overallPass, true);
  assert.equal(result.orchestrator.state.status, 'passed');
  assert.equal(result.orchestrator.state.passedCount, 10);
  assert.equal(result.orchestrator.state.failedCount, 0);
  assert.deepEqual(result.orchestrator.phases.map((phase) => phase.id), [...M2_WINDOW_PHASE_IDS]);
  assert.ok(result.orchestrator.phases.every((phase) => phase.status === 'passed' && phase.failure === null));
  assert.deepEqual(result.orchestrator.verdictCrossCheck, {
    performed: true,
    match: true,
    producerFormalPass: true,
    evaluatorFormalPass: true,
  });
  assert.deepEqual(result.orchestrator.artifactsSummary, {
    hasPrep: true,
    hasColdDeckReport: true,
    hasP0Report: true,
    hasPageErrors: true,
    hasCircuitDrill: true,
  });
  assert.deepEqual(result.orchestrator.errors, []);

  // ---- M354 bundle / M346 report / M339 verdict
  assert.equal(result.bundle.schemaVersion, M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION);
  assert.equal(result.bundle.kind, M2_MEASUREMENT_BUNDLE_KIND);
  assert.equal(result.bundle.generatedAt, FIXED_GENERATED_AT);
  assert.equal('outerMeta' in result.bundle, false);
  assert.equal('windowValid' in result.bundle, false);
  assert.equal(result.report.schemaVersion, M2_FORMAL_SCHEMA_VERSION);
  assert.equal(result.report.kind, M2_FORMAL_REPORT_KIND);
  assert.equal(result.report.generatedAt, FIXED_GENERATED_AT);
  assert.equal(result.report.windowValid, true);
  assert.equal(result.report.exclusiveWindow, true);
  assert.equal(result.report.env.fixture, SYNTHETIC_DISCLAIMER, '报告必须保留 non-measured 合成夹具披露');
  assert.equal(result.report.evidenceLayers.measured.some((s) => typeof s === 'string' && s.includes('audit-bundle-binding')), true);
  assert.ok(result.report.evidenceLayers.unverified.length >= 1);
  assert.deepEqual(result.report.outerMeta, meta);
  assert.equal(result.report.intervalRuling.frameMs.zone, 'target-pass');
  assert.equal(result.report.intervalRuling.wallToSettled.zone, 'target-pass');
  assert.deepEqual(result.report.disclosure.regions, [{
    gameId: M2_FORMAL_REQUIRED_REGION.gameId,
    selector: M2_FORMAL_REQUIRED_REGION.selector,
    scope: M2_FORMAL_REQUIRED_REGION.scope,
  }]);
  assert.deepEqual(
    result.report.disclosure.liveFields,
    M2_FORMAL_REQUIRED_LIVE_FIELDS.map((field) => ({ probe: field.probe, field: field.field })),
  );
  assert.equal(result.verdict.verdictSchemaVersion, M2_FORMAL_VERDICT_SCHEMA_VERSION);
  assert.equal(result.verdict.formalPass, true, JSON.stringify(result.verdict.rejectedReasons));
  assert.equal(result.verdict.accepted, true);
  assert.equal(result.verdict.gates.length, M2_FORMAL_REQUIRED_GATE_COUNT);
  assert.equal(result.verdict.summary.passedCount, M2_FORMAL_REQUIRED_GATE_COUNT);
  assert.equal(result.verdict.summary.failedCount, 0);
  assert.equal(result.verdict.summary.notMeasuredCount, 0);
  assert.equal(result.verdict.summary.windowEvidenceSource, 'outerMeta-verified');
  assert.equal(result.verdict.window.windowValid, true);
  assert.equal(result.verdict.window.exclusiveWindow, true);
  assert.equal(result.verdict.window.outerMetaPresent, true);
  assert.deepEqual(result.verdict.rejectedReasons, []);
  assertDeepFrozen(result.report);
  assertDeepFrozen(result.verdict);

  // ---- independent re-verification: M354 normalize + M346 producer + M391 API + M391 CLI
  const normalized = normalizeM2MeasurementBundle(result.bundle);
  assert.equal(normalized.ok, true, JSON.stringify(normalized.errors));
  const produced = produceM2FormalGateReport({
    outerMeta: result.outerMeta,
    bundle: result.bundle,
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(produced.ok, true, JSON.stringify(produced.errors));
  assert.equal(produced.verdict.formalPass, true, JSON.stringify(produced.verdict.rejectedReasons));
  assert.deepEqual(produced.report, result.report, '独立 M346 producer 重放必须产出与 runner 相同的报告');
  assert.equal(verdictFingerprintsMatch(result.verdict, produced.verdict), true);

  const m391OnRunner = checkOuterMeta(result.outerMeta, { milestone: 'm2', expectedColdSamples: EXPECTED_COLD_SAMPLES });
  assert.equal(m391OnRunner.ok, true, JSON.stringify(m391OnRunner.problems));
  const m391Dir = makeTempDir(t, 'm409-green-m391-');
  const m391MetaPath = writeJson(m391Dir, 'outerMeta.json', result.outerMeta);
  const m391Cli = runNodeCli(CHECK_OUTERMETA_CLI, [
    '--outer-meta', m391MetaPath, '--milestone', 'm2', '--expected-cold-samples', String(EXPECTED_COLD_SAMPLES), '--json',
  ], { cwd: m391Dir });
  assert.equal(m391Cli.status, 0, `stdout=${m391Cli.stdout}\nstderr=${m391Cli.stderr}`);
  assert.equal(m391Cli.stderr, '');
  assert.deepEqual(JSON.parse(m391Cli.stdout), JSON.parse(JSON.stringify(m391OnRunner)), 'M391 CLI 必须通过 runner 产出的 outerMeta');

  // ---- M370 cross-tool contract: same sections + outerMeta reproduce identical bundle/report/verdict
  const bundle = result.bundle;
  const sources = {
    outerMeta: cloneJson(result.outerMeta),
    generatedAt: FIXED_GENERATED_AT,
    coldDeck: cloneJson(bundle.coldDeck),
    p0: cloneJson(bundle.p0),
    pageErrors: cloneJson(bundle.pageErrors),
    circuitDrill: cloneJson(bundle.circuitDrill),
    environment: cloneJson(bundle.env),
    evidenceLayers: cloneJson(bundle.evidenceLayers),
    disclosure: cloneJson(bundle.disclosure),
    intervalRuling: cloneJson(bundle.intervalRuling),
  };
  for (const key of Object.keys(sources)) {
    assert.equal(SOURCE_ALLOWED_KEYS.includes(key), true, `M370 source key ${key} must be canonical`);
  }
  for (const key of ARM_INPUT_KEYS) assert.equal(Object.prototype.hasOwnProperty.call(sources, key), true, `source missing ${key}`);
  const sourcesBefore = JSON.stringify(sources);
  const assembledOnly = assembleFormalBundle(sources);
  assert.equal(assembledOnly.ok, true, JSON.stringify(assembledOnly.errors));
  assert.equal(assembledOnly.reportRequested, false);
  assert.deepEqual(assembledOnly.bundle, result.bundle, 'M370 装配结果必须与 runner/M360 的 M354 bundle 逐字段一致');
  assert.deepEqual(assembledOnly.outerMeta, result.outerMeta);
  assert.equal(assembledOnly.report, null);
  assert.equal(assembledOnly.formalPass, null);
  assertDeepFrozen(assembledOnly);
  const assembled = assembleFormalBundle(sources, { report: true });
  assert.equal(assembled.ok, true, JSON.stringify(assembled.errors));
  assert.equal(assembled.stage, 'complete');
  assert.equal(assembled.reportRequested, true);
  assert.deepEqual(assembled.bundle, result.bundle);
  assert.deepEqual(assembled.outerMeta, result.outerMeta);
  assert.deepEqual(assembled.report, result.report, 'M370 --report 报告必须与 runner 产出一致');
  assert.deepEqual(assembled.verdict, result.verdict, 'M370 裁决必须与 runner/M339 evaluator 一致');
  assert.equal(assembled.formalPass, true);
  assert.deepEqual(assembled.crossCheck, {
    performed: true,
    match: true,
    producerFormalPass: true,
    evaluatorFormalPass: true,
  });
  assertDeepFrozen(assembled);
  assert.equal(JSON.stringify(sources), sourcesBefore, 'M370 装配不得修改 source 输入');
  assert.notEqual(result.bundle, assembled.bundle);

  // M370 CLI (real subprocess, separate canonical arm files) reproduces the same outputs.
  {
    const dir = makeTempDir(t, 'm409-m370-cli-');
    const paths = {
      outerMeta: writeJson(dir, 'outerMeta.json', result.outerMeta),
      coldDeck: writeJson(dir, 'coldDeck.json', bundle.coldDeck),
      p0: writeJson(dir, 'p0.json', bundle.p0),
      pageErrors: writeJson(dir, 'pageErrors.json', bundle.pageErrors),
      circuitDrill: writeJson(dir, 'circuitDrill.json', bundle.circuitDrill),
      environment: writeJson(dir, 'environment.json', bundle.env),
      evidenceLayers: writeJson(dir, 'evidenceLayers.json', bundle.evidenceLayers),
      disclosure: writeJson(dir, 'disclosure.json', bundle.disclosure),
      intervalRuling: writeJson(dir, 'intervalRuling.json', bundle.intervalRuling),
    };
    const inputTexts = new Map(Object.entries(paths).map(([key, filePath]) => [key, fs.readFileSync(filePath, 'utf8')]));
    const reportOut = path.join(dir, 'out', 'report.json');
    const bundleOut = path.join(dir, 'out', 'bundle.json');
    const verdictOut = path.join(dir, 'out', 'verdict.json');
    const cli = runNodeCli(ASSEMBLE_CLI, [
      '--outer-meta', paths.outerMeta,
      '--cold-deck', paths.coldDeck,
      '--p0', paths.p0,
      '--page-errors', paths.pageErrors,
      '--circuit-drill', paths.circuitDrill,
      '--environment', paths.environment,
      '--evidence-layers', paths.evidenceLayers,
      '--disclosure', paths.disclosure,
      '--interval-ruling', paths.intervalRuling,
      '--generated-at', FIXED_GENERATED_AT,
      '--report',
      '--out', reportOut,
      '--bundle-out', bundleOut,
      '--verdict-out', verdictOut,
    ], { cwd: dir });
    assert.equal(cli.status, 0, `stdout=${cli.stdout}\nstderr=${cli.stderr}`);
    assert.equal(cli.stdout, '');
    assert.ok(
      cli.stderr.includes(`verdict: formalPass=true gates=${M2_FORMAL_REQUIRED_GATE_COUNT}/${M2_FORMAL_REQUIRED_GATE_COUNT} rejected=none`),
      cli.stderr,
    );
    assert.deepEqual(JSON.parse(fs.readFileSync(reportOut, 'utf8')), JSON.parse(JSON.stringify(result.report)));
    assert.deepEqual(JSON.parse(fs.readFileSync(bundleOut, 'utf8')), JSON.parse(JSON.stringify(result.bundle)));
    assert.deepEqual(JSON.parse(fs.readFileSync(verdictOut, 'utf8')), JSON.parse(JSON.stringify(result.verdict)));
    for (const [key, filePath] of Object.entries(paths)) {
      assert.equal(fs.readFileSync(filePath, 'utf8'), inputTexts.get(key), `M370 CLI 输入 ${key} 必须只读`);
    }
    const tree = listTree(dir);
    assert.equal(tree.some((entry) => entry.includes('m370tmp')), false, 'M370 CLI 不得残留临时输出文件');
    assert.deepEqual(
      tree.filter((entry) => !entry.endsWith('/')),
      [
        'circuitDrill.json', 'coldDeck.json', 'disclosure.json', 'environment.json', 'evidenceLayers.json',
        'intervalRuling.json', 'out/bundle.json', 'out/report.json', 'out/verdict.json', 'outerMeta.json',
        'p0.json', 'pageErrors.json',
      ].sort(),
    );

    // Negative with teeth: a mutated outerMeta (missing required field) is rejected
    // by M391 CLI (exit 1) and by M370 CLI --report (exit 2, nothing emitted).
    const badMeta = cloneJson(result.outerMeta);
    delete badMeta.pageErrorsTotal;
    const badMetaPath = writeJson(dir, 'bad-outerMeta.json', badMeta);
    const badOut = path.join(dir, 'bad', 'report.json');
    const badCli = runNodeCli(ASSEMBLE_CLI, [
      '--outer-meta', badMetaPath,
      '--cold-deck', paths.coldDeck,
      '--p0', paths.p0,
      '--page-errors', paths.pageErrors,
      '--circuit-drill', paths.circuitDrill,
      '--environment', paths.environment,
      '--evidence-layers', paths.evidenceLayers,
      '--disclosure', paths.disclosure,
      '--interval-ruling', paths.intervalRuling,
      '--generated-at', FIXED_GENERATED_AT,
      '--report',
      '--out', badOut,
    ], { cwd: dir });
    assert.equal(badCli.status, 2, `stdout=${badCli.stdout}\nstderr=${badCli.stderr}`);
    assert.equal(badCli.stdout, '');
    assert.ok(badCli.stderr.includes('no output emitted'), badCli.stderr.slice(0, 300));
    assert.equal(fs.existsSync(badOut), false, 'M370 CLI 拒绝时不得落盘');
    const badM391 = checkOuterMeta(badMeta, { milestone: 'm2', expectedColdSamples: EXPECTED_COLD_SAMPLES });
    assert.equal(badM391.ok, false);
    assert.equal(checkById(badM391, 'm2.requiredFields27').ok, false);
    assert.equal(checkById(badM391, 'm2.verifyWindowOuterMeta').ok, false);
    const badM391Cli = runNodeCli(CHECK_OUTERMETA_CLI, [
      '--outer-meta', badMetaPath, '--milestone', 'm2', '--expected-cold-samples', String(EXPECTED_COLD_SAMPLES), '--json',
    ], { cwd: dir });
    assert.equal(badM391Cli.status, 1, badM391Cli.stderr);
    assert.deepEqual(JSON.parse(badM391Cli.stdout), JSON.parse(JSON.stringify(badM391)));
  }
});

// ---------------------------------------------------------------------------
// 7. 27-field deletion matrix: M391 agreement on every required field
// ---------------------------------------------------------------------------

test('m409: M391 m2 agreement — deleting any of the 27 required fields rejects in both verifyWindowOuterMeta and M391 with identical verify problems; alias semantics pinned', (t) => {
  assert.equal(M2_FORMAL_REQUIRED_OUTER_META_FIELDS.length, 27);
  assert.equal(Object.prototype.hasOwnProperty.call(sharedMeta, 'lockHeldThroughoutOuterRun'), true);

  for (const field of M2_FORMAL_REQUIRED_OUTER_META_FIELDS) {
    const meta = cloneJson(sharedMeta);
    delete meta[field];
    const before = JSON.stringify(meta);
    const verify = verifyWindowOuterMeta(meta, { expectedColdSamples: EXPECTED_COLD_SAMPLES });
    const m391 = checkOuterMeta(meta, { milestone: 'm2', expectedColdSamples: EXPECTED_COLD_SAMPLES });
    assert.equal(m391.ok, false, `M391 m2 删 ${field} 必须拒绝`);
    const required = checkById(m391, 'm2.requiredFields27');
    assert.equal(required.ok, false, `requiredFields27 删 ${field} 必须拒绝`);
    assert.ok(
      required.problems.some((problem) => problem.includes(`outerMeta.${field}`)),
      `删 ${field}: ${JSON.stringify(required.problems)}`,
    );
    assert.equal(verify.ok, false, `verifyWindowOuterMeta 删 ${field} 必须拒绝`);
    assert.equal(verify.structureOk, false, `删 ${field}: structureOk 必须 false`);
    const m2Verify = checkById(m391, 'm2.verifyWindowOuterMeta');
    assert.equal(m2Verify.ok, verify.ok, `删 ${field}: M391 verify 判定必须等于 verifyWindowOuterMeta.ok`);
    assert.deepEqual(
      m2Verify.problems,
      verify.errors.map(formatStructuredError),
      `删 ${field}: M391 verify problems 必须与 verify errors 逐项一致`,
    );
    assert.deepEqual(m2Verify.problems, dedupeStrings(verify.errors.map(formatStructuredError)));
    assert.equal(checkById(m391, 'm2.m344ValidateColdDeckOuterMeta').ok, false, `删 ${field}: m344 必须拒绝`);
    assert.equal(JSON.stringify(meta), before, `删 ${field}: 校验不得修改输入`);
  }

  // CLI sampling: real subprocess exit code 1 + field-for-field verdict equality.
  const dir = makeTempDir(t, 'm409-m391-delete-');
  for (const field of ['pageErrorsTotal', 'lockHeldThroughout', 'sampleCounts', 'probes']) {
    const meta = cloneJson(sharedMeta);
    delete meta[field];
    const metaPath = writeJson(dir, `del-${field}.json`, meta);
    const beforeText = fs.readFileSync(metaPath, 'utf8');
    const expected = checkOuterMeta(meta, { milestone: 'm2', expectedColdSamples: EXPECTED_COLD_SAMPLES });
    const verify = verifyWindowOuterMeta(meta, { expectedColdSamples: EXPECTED_COLD_SAMPLES });
    const cli = runNodeCli(CHECK_OUTERMETA_CLI, [
      '--outer-meta', metaPath, '--milestone', 'm2', '--expected-cold-samples', String(EXPECTED_COLD_SAMPLES), '--json',
    ], { cwd: dir });
    assert.equal(cli.status, 1, `${field}: stdout=${cli.stdout}\nstderr=${cli.stderr}`);
    assert.equal(cli.stderr, '');
    const cliJson = JSON.parse(cli.stdout);
    assert.deepEqual(cliJson, JSON.parse(JSON.stringify(expected)), field);
    assert.equal(cliJson.ok, false, field);
    assert.equal(checkById(cliJson, 'm2.requiredFields27').ok, false, field);
    assert.equal(checkById(cliJson, 'm2.verifyWindowOuterMeta').ok, verify.ok, field);
    assert.equal(checkById(cliJson, 'm2.verifyWindowOuterMeta').ok, false, field);
    assert.equal(fs.readFileSync(metaPath, 'utf8'), beforeText, 'M391 CLI 输入只读');
  }

  // Alias semantics pin (M378 wrapper shape): lockHeldThroughout=false with the
  // lockHeldThroughoutOuterRun alias still true passes both tools (either field
  // is accepted as lock-held evidence), whereas deleting the base field fails
  // requiredFields27 + structureOk (pinned above).
  {
    const aliasOnly = cloneJson(sharedMeta);
    aliasOnly.lockHeldThroughout = false;
    assert.equal(aliasOnly.lockHeldThroughoutOuterRun, true);
    const verifyAlias = verifyWindowOuterMeta(aliasOnly, { expectedColdSamples: EXPECTED_COLD_SAMPLES });
    assert.equal(verifyAlias.ok, true, JSON.stringify(verifyAlias.errors));
    const m391Alias = checkOuterMeta(aliasOnly, { milestone: 'm2', expectedColdSamples: EXPECTED_COLD_SAMPLES });
    assert.equal(m391Alias.ok, true, JSON.stringify(m391Alias.problems));
  }
});

// ---------------------------------------------------------------------------
// 8. Mutation matrix: M360 verify + M391 m2 reject the same defects identically
// ---------------------------------------------------------------------------

test('m409: mutation matrix — type/boundary/self-report/probe mutations reject in both verifyWindowOuterMeta and M391 m2 with identical error-code/message mapping; CLI exit 1 on sample', (t) => {
  const mutationCases = [
    ['missing-required-field', (m) => { delete m.preLockProbeRequired; }, true],
    ['windowValid-false', (m) => { m.windowValid = false; }, false],
    ['windowValid-string', (m) => { m.windowValid = 'true'; }, false],
    ['exclusiveWindow-false', (m) => { m.exclusiveWindow = false; }, false],
    ['windowValidFailedChecks-nonempty', (m) => { m.windowValidFailedChecks = ['sync']; }, false],
    ['windowValidChecks-false-entry', (m) => { m.windowValidChecks = { ...m.windowValidChecks, slotsBeforeLockZero: false }; }, false],
    ['fatalError-nonempty', (m) => { m.fatalError = 'boom'; }, false],
    ['slotsBeforeLock-one', (m) => { m.slotsBeforeLock = 1; }, false],
    ['drainTimedOut-number', (m) => { m.drainTimedOut = 0; }, false],
    ['lockCreatedByWrapper-string', (m) => { m.lockCreatedByWrapper = 'true'; }, false],
    ['preChromeCount-string', (m) => { m.preChromeCount = '0'; }, false],
    ['preSlotsBeforeLock-fraction', (m) => { m.preSlotsBeforeLock = 0.5; }, false],
    ['postSlotsBeforeRelease-one', (m) => { m.postSlotsBeforeRelease = 1; }, false],
    ['outerLockMissingCount-one', (m) => { m.outerLockMissingCount = 1; }, false],
    ['foreignAccountingConsistent-false', (m) => { m.foreignAccountingConsistent = false; }, false],
    ['probesPass-string', (m) => { m.probesPass = 'true'; }, false],
    ['maxLoadPctObserved-negative', (m) => { m.maxLoadPctObserved = -1; }, false],
    ['scriptExitCode-one', (m) => { m.scriptExitCode = 1; }, false],
    ['pageErrorsTotal-one', (m) => { m.pageErrorsTotal = 1; }, false],
    ['contextLeakMax-one', (m) => { m.contextLeakMax = 1; }, false],
    ['lockExistsAfterRelease-true', (m) => { m.lockExistsAfterRelease = true; }, false],
    ['sampleCounts-cold-deck-string', (m) => { m.sampleCounts['cold-deck'] = '16'; }, false],
    ['sampleCounts-cold-battle-zero', (m) => { m.sampleCounts['cold-battle'] = 0; }, false],
    ['sampleCounts-missing-block', (m) => { delete m.sampleCounts['steady-battle']; }, false],
    ['probes-preLock-missing', (m) => { delete m.probes.preLock; }, false],
    ['probes-preWindow-pass-missing', (m) => { delete m.probes.preWindow.pass; }, false],
    ['probes-postWindow-ratioValues-string', (m) => { m.probes.postWindow.ratioValues = [1.01, '1.02']; }, false],
    ['preWindow-ratio-out-of-band', (m) => { m.probes.preWindow.ratioValues = [DEFAULT_WINDOW_POLICY.probeRatioMax + 0.05]; }, false],
    ['postWindow-ratio-out-of-band', (m) => { m.probes.postWindow.ratioValues = [DEFAULT_WINDOW_POLICY.probeRatioMin - 0.05]; }, false],
    ['preLock-maxDeviationPct-boundary', (m) => { m.probes.preLock.maxDeviationPct = DEFAULT_WINDOW_POLICY.preLockProbeMaxDeviationPct; }, false],
    ['preLock-maxDeviationPct-over', (m) => { m.probes.preLock.maxDeviationPct = DEFAULT_WINDOW_POLICY.preLockProbeMaxDeviationPct + 0.01; }, false],
    ['preLock-ratioValues-empty', (m) => { m.probes.preLock.ratioValues = []; }, false],
    ['probesPass-true-with-invalid-probe', (m) => { m.probes.preWindow.ratioValues = [DEFAULT_WINDOW_POLICY.probeRatioMax + 0.05]; }, false],
  ];
  assert.equal(mutationCases.length >= 25, true);

  for (const [name, mutate, expectsFieldFailure] of mutationCases) {
    const meta = cloneJson(sharedMeta);
    mutate(meta);
    const before = JSON.stringify(meta);
    const verify = verifyWindowOuterMeta(meta, { expectedColdSamples: EXPECTED_COLD_SAMPLES });
    const m391 = checkOuterMeta(meta, { milestone: 'm2', expectedColdSamples: EXPECTED_COLD_SAMPLES });
    assert.equal(verify.ok, false, `${name}: verifyWindowOuterMeta 必须拒绝`);
    assert.equal(m391.ok, false, `${name}: M391 m2 预检必须拒绝`);
    const required = checkById(m391, 'm2.requiredFields27');
    assert.equal(required.ok, !expectsFieldFailure, `${name}: requiredFields27 判定`);
    const m2Verify = checkById(m391, 'm2.verifyWindowOuterMeta');
    assert.equal(m2Verify.ok, verify.ok, `${name}: M391 verify 判定必须等于 verifyWindowOuterMeta.ok`);
    assert.equal(m2Verify.ok, false, name);
    assert.deepEqual(
      m2Verify.problems,
      verify.errors.map(formatStructuredError),
      `${name}: M391 verify problems 必须与 verify errors 逐项一致`,
    );
    assert.deepEqual(m2Verify.problems, dedupeStrings(verify.errors.map(formatStructuredError)), name);
    assert.ok(m391.problems.some((problem) => problem.startsWith('[m2.verifyWindowOuterMeta] ')), name);
    assert.equal(
      m391.problems.some((problem) => problem.startsWith('[m2.requiredFields27] ')),
      expectsFieldFailure,
      name,
    );
    assert.ok(verify.errors.length > 0, name);
    for (const error of verify.errors) {
      assert.equal(typeof error.code, 'string', name);
      assert.equal(typeof error.message, 'string', name);
    }
    assert.equal(JSON.stringify(meta), before, `${name}: 校验不得修改输入`);
  }

  // Boundary-pass twins derived from DEFAULT_WINDOW_POLICY (no inlined numbers):
  // ratio exactly at probeRatioMax and preLock deviation just below the strict
  // upper bound pass in both tools.
  {
    const ratioEdge = cloneJson(sharedMeta);
    ratioEdge.probes.preWindow.ratioValues = [DEFAULT_WINDOW_POLICY.probeRatioMax];
    ratioEdge.probes.postWindow.ratioValues = [DEFAULT_WINDOW_POLICY.probeRatioMin];
    const verifyEdge = verifyWindowOuterMeta(ratioEdge, { expectedColdSamples: EXPECTED_COLD_SAMPLES });
    assert.equal(verifyEdge.ok, true, JSON.stringify(verifyEdge.errors));
    const m391Edge = checkOuterMeta(ratioEdge, { milestone: 'm2', expectedColdSamples: EXPECTED_COLD_SAMPLES });
    assert.equal(m391Edge.ok, true, JSON.stringify(m391Edge.problems));

    const devEdge = cloneJson(sharedMeta);
    devEdge.probes.preLock.maxDeviationPct = DEFAULT_WINDOW_POLICY.preLockProbeMaxDeviationPct - 0.01;
    const verifyDev = verifyWindowOuterMeta(devEdge, { expectedColdSamples: EXPECTED_COLD_SAMPLES });
    assert.equal(verifyDev.ok, true, JSON.stringify(verifyDev.errors));
    const m391Dev = checkOuterMeta(devEdge, { milestone: 'm2', expectedColdSamples: EXPECTED_COLD_SAMPLES });
    assert.equal(m391Dev.ok, true, JSON.stringify(m391Dev.problems));
  }

  // CLI sampling: real subprocess exit 1 + field-for-field equality with API checkOuterMeta.
  const dir = makeTempDir(t, 'm409-m391-mutations-');
  const cliSample = new Set([
    'missing-required-field',
    'windowValid-false',
    'preWindow-ratio-out-of-band',
    'sampleCounts-missing-block',
  ]);
  const sampled = mutationCases.filter(([name]) => cliSample.has(name));
  assert.equal(sampled.length, cliSample.size);
  for (const [name, mutate] of sampled) {
    const meta = cloneJson(sharedMeta);
    mutate(meta);
    const metaPath = writeJson(dir, `mut-${name}.json`, meta);
    const beforeText = fs.readFileSync(metaPath, 'utf8');
    const expected = checkOuterMeta(meta, { milestone: 'm2', expectedColdSamples: EXPECTED_COLD_SAMPLES });
    const verify = verifyWindowOuterMeta(meta, { expectedColdSamples: EXPECTED_COLD_SAMPLES });
    const cli = runNodeCli(CHECK_OUTERMETA_CLI, [
      '--outer-meta', metaPath, '--milestone', 'm2', '--expected-cold-samples', String(EXPECTED_COLD_SAMPLES), '--json',
    ], { cwd: dir });
    assert.equal(cli.status, 1, `${name}: stdout=${cli.stdout}\nstderr=${cli.stderr}`);
    assert.equal(cli.stderr, '');
    const cliJson = JSON.parse(cli.stdout);
    assert.deepEqual(cliJson, JSON.parse(JSON.stringify(expected)), `${name}: M391 CLI 判定必须等于 checkOuterMeta`);
    assert.equal(cliJson.ok, false, name);
    assert.equal(checkById(cliJson, 'm2.verifyWindowOuterMeta').ok, false, name);
    assert.equal(checkById(cliJson, 'm2.verifyWindowOuterMeta').ok, verify.ok, name);
    assert.equal(fs.readFileSync(metaPath, 'utf8'), beforeText, `${name}: M391 CLI 输入只读`);
  }
});

// ---------------------------------------------------------------------------
// 9. Input read-only, hostile inputs fail closed, options/drivers untouched
// ---------------------------------------------------------------------------

test('m409: input read-only — single-read getters, hostile/cyclic/NaN inputs fail closed in both tools without throwing or mutating; runner options/drivers/probes untouched', async (t) => {
  // Single-read getters: M391 snapshot reads each field exactly once; M360
  // verifyWindowOuterMeta delegates to two validators (evaluateCleanWindow +
  // validateColdDeckOuterMeta) so it reads a field more than once by design.
  {
    let m391Reads = 0;
    const metaM391 = cloneJson(sharedMeta);
    Object.defineProperty(metaM391, 'windowValid', {
      enumerable: true,
      configurable: true,
      get() {
        m391Reads += 1;
        return true;
      },
    });
    const checked = checkOuterMeta(metaM391, { milestone: 'm2', expectedColdSamples: EXPECTED_COLD_SAMPLES });
    assert.equal(checked.ok, true, JSON.stringify(checked.problems));
    assert.equal(m391Reads, 1, 'M391 checkOuterMeta 必须单次读取每个字段');

    let verifyReads = 0;
    const metaVerify = cloneJson(sharedMeta);
    Object.defineProperty(metaVerify, 'windowValid', {
      enumerable: true,
      configurable: true,
      get() {
        verifyReads += 1;
        return true;
      },
    });
    const verified = verifyWindowOuterMeta(metaVerify, { expectedColdSamples: EXPECTED_COLD_SAMPLES });
    assert.equal(verified.ok, true, JSON.stringify(verified.errors));
    assert.equal(verifyReads >= 1, true);
  }

  // Hostile field values (throwing getter, NaN, undefined, null-prototype)
  // fail closed in both tools without throwing; M391 reports input.snapshot.
  {
    const throwingGetter = cloneJson(sharedMeta);
    Object.defineProperty(throwingGetter, 'preChromeCount', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('getter boom');
      },
    });
    const nanMeta = cloneJson(sharedMeta);
    nanMeta.maxLoadPctObserved = NaN;
    const undefinedField = cloneJson(sharedMeta);
    undefinedField.preChromeCount = undefined;
    const nullProto = Object.assign(Object.create(null), { windowValid: true });
    const snapshotHostile = [
      ['throwing-getter', throwingGetter],
      ['NaN', nanMeta],
      ['undefined-field', undefinedField],
      ['object-create-null', nullProto],
    ];
    for (const [name, input] of snapshotHostile) {
      let verified;
      assert.doesNotThrow(() => { verified = verifyWindowOuterMeta(input, { expectedColdSamples: EXPECTED_COLD_SAMPLES }); }, `verify ${name} 不得抛错`);
      let checked;
      assert.doesNotThrow(() => { checked = checkOuterMeta(input, { milestone: 'm2' }); }, `M391 ${name} 不得抛错`);
      assert.equal(verified.ok, false, `verify ${name} 必须拒绝`);
      assert.equal(checked.ok, false, `M391 ${name} 必须拒绝`);
      assert.equal(checked.checks.length, 1, `${name}: 快照失败后不再执行后续检查`);
      assert.equal(checked.checks[0].id, 'input.snapshot', name);
      assert.equal(checked.checks[0].ok, false, `${name}: M391 input.snapshot 必须失败`);
      assert.ok(verified.errors.length > 0, name);
      for (const error of verified.errors) {
        assert.equal(typeof error.code, 'string', name);
        assert.equal(typeof error.message, 'string', name);
      }
    }

    // Valid JSON non-objects pass the M391 snapshot, then fail required fields +
    // verifier identically to verifyWindowOuterMeta.
    for (const [name, input] of [['null', null], ['array', []], ['string', 'outerMeta'], ['number', 42]]) {
      const verified = verifyWindowOuterMeta(input);
      const checked = checkOuterMeta(input, { milestone: 'm2' });
      assert.equal(verified.ok, false, `verify ${name}`);
      assert.equal(checked.ok, false, `M391 ${name}`);
      assert.equal(checked.checks[0].ok, true, `${name}: 合法 JSON 值快照应通过`);
      assert.equal(checked.checks.length, 6, name);
      assert.equal(checkById(checked, 'm2.requiredFields27').ok, false, name);
      const verifyCheck = checkById(checked, 'm2.verifyWindowOuterMeta');
      assert.equal(verifyCheck.ok, false, name);
      assert.deepEqual(
        verifyCheck.problems,
        dedupeStrings(verified.errors.map(formatStructuredError)),
        `${name}: M391 verify problems 必须与 verify errors 逐项一致`,
      );
    }

    // Cyclic extra key: M391 strict JSON snapshot rejects it (input.snapshot);
    // verifyWindowOuterMeta is a field-level 27-field validator (it ignores
    // unknown extras), so M360's strict driver snapshot is the JSON gate that
    // keeps cyclic driver output out of the orchestrator. Pinned boundary.
    const cyclic = cloneJson(sharedMeta);
    cyclic.self = cyclic;
    let cyclicChecked;
    assert.doesNotThrow(() => { cyclicChecked = checkOuterMeta(cyclic, { milestone: 'm2' }); });
    assert.equal(cyclicChecked.ok, false);
    assert.equal(cyclicChecked.checks.length, 1);
    assert.equal(cyclicChecked.checks[0].id, 'input.snapshot');
    assert.equal(cyclicChecked.checks[0].ok, false);
    let cyclicVerify;
    assert.doesNotThrow(() => { cyclicVerify = verifyWindowOuterMeta(cyclic, { expectedColdSamples: EXPECTED_COLD_SAMPLES }); });
    assert.equal(cyclicVerify.ok, true, 'verifyWindowOuterMeta 只校验 27 个字段（未知额外键忽略）；非 JSON 门在 M391 快照/M360 驱动快照层');
    assert.equal(cyclic.self, cyclic, '校验不得修改循环输入');
  }

  // Runner options/drivers/probes/windowTelemetry are not mutated by plan or
  // dry-run; results are independent copies; options fields are single-read.
  {
    const root = makeTempDir(t, 'm409-readonly-');
    const teamDir = path.join(root, 'team');
    const { drivers } = makeDriverSpies();
    let telemetryCalls = 0;
    let probeChromeCalls = 0;
    const windowTelemetry = () => {
      telemetryCalls += 1;
      return { ...VALID_TELEMETRY };
    };
    const probeChrome = async () => {
      probeChromeCalls += 1;
      return 0;
    };
    const options = {
      drivers,
      teamDir,
      probeChrome,
      probeBaseline: PROBE_BASELINE,
      windowTelemetry,
      windowId: WINDOW_ID,
      generatedAt: FIXED_GENERATED_AT,
      phaseTimeoutMs: 5000,
      sampleCounts: { ...SIDE_CAR_COUNTS },
    };
    const snapshot = JSON.stringify({
      keys: Object.keys(options).sort(),
      teamDir: options.teamDir,
      sampleCounts: options.sampleCounts,
      probeBaseline: options.probeBaseline,
      windowId: options.windowId,
      generatedAt: options.generatedAt,
      phaseTimeoutMs: options.phaseTimeoutMs,
      driverKeys: Object.keys(options.drivers).sort(),
    });
    const plan = buildM2FormalWindowRunPlan(options);
    const planJson = JSON.stringify(plan);
    const dry = await runM2FormalWindowEndToEnd(options);
    assert.equal(JSON.stringify({
      keys: Object.keys(options).sort(),
      teamDir: options.teamDir,
      sampleCounts: options.sampleCounts,
      probeBaseline: options.probeBaseline,
      windowId: options.windowId,
      generatedAt: options.generatedAt,
      phaseTimeoutMs: options.phaseTimeoutMs,
      driverKeys: Object.keys(options.drivers).sort(),
    }), snapshot, 'options/drivers/probes/windowTelemetry 不得被修改');
    assert.equal(options.probeChrome, probeChrome);
    assert.equal(options.windowTelemetry, windowTelemetry);
    assert.equal(options.drivers.prepareWindow, drivers.prepareWindow);
    assert.equal(telemetryCalls, 0);
    assert.equal(probeChromeCalls, 0);
    assert.notEqual(dry.plan, plan, 'dry-run result.plan 必须是独立副本，不与外部 plan 共享引用');
    assert.notEqual(dry.errors, plan.errors, 'result.errors 不得与外部 plan.errors 共享数组引用');
    assert.equal(JSON.stringify(plan), planJson, '外部 plan 在 dry-run 后保持不变');
    assert.deepEqual(dry.plan, JSON.parse(planJson));
    assert.equal(fs.existsSync(teamDir), false);
    assert.deepEqual(fs.readdirSync(root), []);
    assertDeepFrozen(plan);
    assertDeepFrozen(dry);

    // Single-read option getter: options.teamDir getter invoked exactly once by plan.
    let teamDirReads = 0;
    const getterOptions = { drivers, probeChrome, probeBaseline: PROBE_BASELINE };
    Object.defineProperty(getterOptions, 'teamDir', {
      enumerable: true,
      configurable: true,
      get() {
        teamDirReads += 1;
        return teamDir;
      },
    });
    const getterPlan = buildM2FormalWindowRunPlan(getterOptions);
    assert.equal(getterPlan.ok, true, JSON.stringify(getterPlan.errors));
    assert.equal(getterPlan.lockProtocol.lockTarget.explicit, true);
    assert.equal(teamDirReads, 1, 'M387 runner plan 对每个 options 字段必须单次读取');
  }

  // Hostile options objects fail closed without throwing.
  {
    const arrayOptions = buildM2FormalWindowRunPlan([]);
    assert.equal(arrayOptions.ok, false);
    assert.ok(arrayOptions.errors.some((error) => error.code === 'invalid-options'));
    const hostileGetter = Object.defineProperty({}, 'teamDir', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('option getter boom');
      },
    });
    const hostilePlan = buildM2FormalWindowRunPlan(hostileGetter);
    assert.equal(hostilePlan.ok, false);
    assert.ok(hostilePlan.errors.some((error) => error.code === 'unreadable-field' && error.path === 'teamDir'));
    const withSymbol = { teamDir: path.join(os.tmpdir(), 'm409-symbol-team') };
    withSymbol[Symbol('extra')] = true;
    const symbolPlan = buildM2FormalWindowRunPlan(withSymbol);
    assert.equal(symbolPlan.ok, false);
    assert.ok(symbolPlan.errors.some((error) => error.code === 'unexpected-symbol-key'));
  }
});

// ---------------------------------------------------------------------------
// 10. No side effects outside temp dirs; pure Node / LF / no browser / no self-lock
// ---------------------------------------------------------------------------

test('m409: no side effects outside temp dirs — audit/reports tree unchanged, temp lock released, runner/orchestrator/CLIs stay pure Node/LF/no browser/no self-lock', () => {
  assert.deepEqual(listTree(AUDIT_REPORTS_ROOT), REPORTS_TREE_AT_LOAD, '仅允许写临时目录：audit/reports 树必须与文件加载时完全一致');
  assert.equal(REPORTS_TREE_AT_LOAD.some((entry) => entry.includes('m409')), false);

  const runnerSource = fs.readFileSync(RUNNER_CLI, 'utf8');
  assert.equal(runnerSource.includes('\r'), false, 'formal-window-run.mjs 必须为纯 LF');
  assert.equal(/\bfrom\s+['"]node:child_process['"]|spawnSync|execSync/.test(runnerSource), false, 'runner 不得启动子进程');
  assert.equal(/\bplaywright\b|\bpuppeteer\b|\.launch\s*\(/.test(runnerSource), false, 'runner 不得启动浏览器');
  assert.equal(/lowpoly-game/.test(runnerSource), false, 'runner 不得硬编码宿主仓库/真实 .team 路径');
  assert.equal(/path\.join\([^)]*['"]\.team/.test(runnerSource), false, 'runner 不得默认解析真实 .team 目录');
  assert.equal(/\bnew Function\b|\beval\s*\(/.test(runnerSource), false, 'runner 不得动态求值');
  assert.equal(/\bprocess\.exit\s*\(/.test(runnerSource), false, 'runner 不得调用 process.exit（设置 exitCode 即可）');
  assert.equal(/\bopenSync\s*\(/.test(runnerSource), false, 'runner 不得自己 openSync 建锁（原子 wx 建锁只能经 M378）');
  assert.equal(/\brmSync\s*\(|\brmdirSync\s*\(/.test(runnerSource), false, 'runner 不得删除文件/目录');
  const unlinkLines = runnerSource.split('\n').filter((line) => line.includes('unlinkSync'));
  assert.equal(unlinkLines.length, 1, 'unlinkSync 只允许出现一次（CLI 临时输出文件清理）');
  assert.ok(unlinkLines[0].includes('tmpPath'), '唯一的 unlinkSync 必须仅用于 CLI 临时输出文件清理（m387tmp）');
  assert.ok(runnerSource.includes('runFormalWindowLockDriver('), '必须委托 M378 runFormalWindowLockDriver 执行锁协议');
  assert.ok(runnerSource.includes('runM2FormalWindow('), '必须委托 M360 runM2FormalWindow 执行编排器');
  assert.ok(runnerSource.includes('verifyWindowOuterMeta('), '必须用 M360 verifyWindowOuterMeta 直接对拍 outerMeta');
  assert.ok(runnerSource.includes('checkWritableTarget('), 'CLI 必须经 M370/M346 共享 checkWritableTarget 守卫输出目标');

  const orchestratorSource = fs.readFileSync(ORCHESTRATOR_SOURCE, 'utf8');
  assert.equal(orchestratorSource.includes('\r'), false, 'formal-window-orchestrator.mjs 必须为纯 LF');
  assert.equal(/from\s+['"]node:/.test(orchestratorSource), false, 'M360 编排器必须 browser-safe（零 node: 导入）');
  assert.equal(/\bplaywright\b|\bpuppeteer\b|child_process|\.launch\s*\(/.test(orchestratorSource), false, 'M360 编排器不得启动浏览器/子进程');
  assert.ok(orchestratorSource.includes('evaluateCleanWindow('), 'M360 必须现场调用 evaluateCleanWindow 复核 outerMeta');
  assert.ok(orchestratorSource.includes('verifyWindowOuterMeta('));

  const checkerSource = fs.readFileSync(CHECK_OUTERMETA_CLI, 'utf8');
  assert.equal(checkerSource.includes('\r'), false, 'check-outermeta.mjs 必须为纯 LF');
  assert.equal(/\bfrom\s+['"]node:child_process['"]|playwright|puppeteer|chromium|webdriver|spawnSync/i.test(checkerSource), false, 'M391 CLI 不得含浏览器/子进程调用');
  const fsCalls = [...checkerSource.matchAll(/\bfs\.([A-Za-z0-9_]+)/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(fsCalls)].sort(), ['readFileSync'], 'M391 CLI 仅允许 fs.readFileSync（只读输入与 stdin）');
  for (const forbidden of [
    'writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'rmSync', 'rmdirSync',
  ]) {
    assert.equal(checkerSource.includes(forbidden), false, `M391 CLI 源码不得含写盘/删除 API：${forbidden}`);
  }

  const assembleSource = fs.readFileSync(ASSEMBLE_SOURCE, 'utf8');
  assert.equal(assembleSource.includes('\r'), false, 'assemble-formal-bundle.mjs 必须为纯 LF');
  assert.equal(/\bplaywright\b|\bpuppeteer\b|child_process|\.launch\s*\(/.test(assembleSource), false, 'M370 CLI 不得启动浏览器/子进程');
  assert.ok(assembleSource.includes('assembleM2FormalMeasurementBundle('));
  assert.ok(assembleSource.includes('produceM2FormalGateReport('));
  assert.ok(assembleSource.includes('evaluateM2FormalGateReport('));
  assert.ok(assembleSource.includes('checkWritableTarget('));

  // Shared real-driver outerMeta team dir: exactly one ownership-renamed release, no lock left.
  if (sharedRoot) {
    const teamDir = path.join(sharedRoot, 'team');
    assert.equal(fs.existsSync(path.join(teamDir, 'chrome.lock')), false, '临时 team 目录不得残留 chrome.lock');
    const released = fs.readdirSync(teamDir).filter((name) => name.startsWith('chrome.lock.released-'));
    assert.equal(released.length, 1);
    assert.deepEqual(fs.readdirSync(path.join(teamDir, 'slots')), []);
  }
});
