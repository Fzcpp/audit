// M360 tests: M2 formal single-window run orchestrator (pure Node, fake drivers).
//
// Every fixture here is a SYNTHETIC test fixture (built from the real arm
// builders so the module contracts stay honest) and is explicitly NOT real
// measured evidence: no Chrome is launched, no reports/ file is written, no
// lock/slot is touched and no hard-gate threshold is relaxed.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  M2_WINDOW_ORCHESTRATOR_SCHEMA_VERSION,
  M2_WINDOW_ORCHESTRATOR_KIND,
  M2_WINDOW_PLAN_SCHEMA_VERSION,
  M2_WINDOW_PLAN_KIND,
  M2_WINDOW_STATE_SCHEMA_VERSION,
  M2_WINDOW_DEFAULT_PHASE_TIMEOUT_MS,
  M2_WINDOW_DEFAULT_WINDOW_ID,
  M2_WINDOW_PHASES,
  M2_WINDOW_PHASE_IDS,
  M2_WINDOW_DRIVER_NAMES,
  M2_WINDOW_DRIVER_PHASE_MAP,
  M2_WINDOW_IN_WINDOW_PHASE_IDS,
  M2_WINDOW_ORCHESTRATOR,
  buildM2WindowPlan,
  createM2WindowStateMachine,
  verifyWindowOuterMeta,
  runM2FormalWindow,
} from '../../tools/m2/formal-window-orchestrator.mjs';

import { buildOptInP0Section } from '../../tools/m2/optin-arm.mjs';
import { expectedColdDeckOrder, buildColdDeckTimingReport } from '../../tools/m2/cold-deck-timing.mjs';
import { buildM2PageErrorSection } from '../../tools/m2/pageerror-formal.mjs';
import {
  buildCircuitDrillSection,
  runNodeCircuitDrill,
  runWindowResetDrill,
} from '../../tools/m2/circuit-drill.mjs';
import {
  M2_FORMAL_GAMES,
  M2_FORMAL_PREFERRED_GAMES,
  M2_THRESHOLDS,
} from '../../tools/m2/formal-gate-schema.mjs';
import { normalizeM2MeasurementBundle, produceM2FormalGateReport } from '../../tools/m2/formal-gate-producer.mjs';
import {
  evaluateM2FormalGateReport,
  M2_FORMAL_REQUIRED_GATE_COUNT,
  M2_FORMAL_VERDICT_SCHEMA_VERSION,
} from '../../tools/m2/formal-gate-evaluator.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const FIXED_GENERATED_AT = '2026-12-26T00:00:00.000Z';
const NINE = [...M2_FORMAL_GAMES];
const SYNTHETIC_DISCLAIMER = 'synthetic fixture only (not real measured evidence)';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (!Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function assertDeepFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, '输出对象必须深冻结');
  if (Array.isArray(value)) {
    for (const item of value) assertDeepFrozen(item, seen);
    return;
  }
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], seen);
}

function collectCodes(result) {
  const codes = new Set();
  const visit = (list) => {
    if (!Array.isArray(list)) return;
    for (const e of list) {
      if (e && typeof e.code === 'string') codes.add(e.code);
    }
  };
  visit(result.errors);
  for (const e of result.errors || []) {
    if (e && e.details) visit(e.details.errors);
  }
  if (result.outerMetaVerification && Array.isArray(result.outerMetaVerification.errors)) {
    visit(result.outerMetaVerification.errors);
  }
  return codes;
}

function assertFailClosed(result, label, expectedCode) {
  assert.equal(result.ok, false, `${label}: ok 必须 false`);
  assert.equal(result.dryRun, false, `${label}: dryRun 必须 false`);
  assert.equal(result.executed, true, `${label}: executed 必须 true`);
  assert.equal(result.formalPass, false, `${label}: formalPass 必须 false`);
  assert.equal(result.overallPass, false, `${label}: overallPass 必须 false`);
  assert.equal(result.bundle, null, `${label}: bundle 必须 null`);
  assert.equal(result.report, null, `${label}: report 必须 null`);
  assert.equal(result.verdict, null, `${label}: verdict 必须 null`);
  assert.equal(result.verdictCrossCheck, null, `${label}: verdictCrossCheck 必须 null`);
  assert.ok(Array.isArray(result.errors) && result.errors.length > 0, `${label}: 必须给出结构化错误`);
  assert.ok(result.state && result.state.status === 'failed', `${label}: 状态机必须 failed`);
  assert.equal(result.state.overallPass, false, label);
  assert.deepEqual(result.state.phases.map((p) => p.status).includes('blocked'), true, `${label}: 失败后的后续阶段必须 blocked`);
  if (expectedCode !== undefined) {
    const codes = collectCodes(result);
    assert.ok(codes.has(expectedCode), `${label}: 期望错误代码 ${expectedCode}，实际 ${JSON.stringify([...codes])}`);
  }
}

// ---------------------------------------------------------------------------
// Synthetic fixtures (built from the real arm builders; NOT measured evidence)
// ---------------------------------------------------------------------------

function makeValidOuterMeta(overrides = {}) {
  return {
    drainTimedOut: false,
    slotsBeforeLock: 0,
    preSlotsBeforeLock: 0,
    postSlotsBeforeRelease: 0,
    preChromeCount: 0,
    postChromeCount: 0,
    foreignChromeMax: 0,
    foreignAccountingConsistent: true,
    lockCreatedByWrapper: true,
    lockHeldThroughout: true,
    lockHeldThroughoutOuterRun: true,
    lockMissingDuringRunCount: 0,
    outerLockMissingCount: 0,
    lockReleased: true,
    lockExistsAfterRelease: false,
    scriptExitCode: 0,
    pageErrorsTotal: 0,
    contextsOpenAtEnd: 0,
    openContextsAfterClose: 0,
    contextLeakMax: 0,
    contextTrackingValid: true,
    probesPass: true,
    preLockProbeRequired: true,
    probes: {
      preLock: { pass: true, maxDeviationPct: 6.2, ratioValues: [1.02, 0.99, 1.01] },
      preWindow: { pass: true, ratioValues: [1.03, 0.98, 1.04, 1.02, 1.01] },
      postWindow: { pass: true, ratioValues: [1.05, 1.02, 1.08, 0.97, 1.03] },
    },
    inLockPostDriftRatio: 1.05,
    outerPostDriftRatio: 0.97,
    postDriftRatio: 1.05,
    allLoadsOk: true,
    maxLoadPctObserved: 8.5,
    functionalPass: true,
    sampleCounts: {
      'cold-deck': 16,
      'cold-battle': 16,
      'steady-deck': 32,
      'steady-battle': 32,
    },
    windowValid: true,
    windowValidFailedChecks: [],
    ...overrides,
  };
}

function makeColdDeckSamples(pairs = 8, values = {}, mutate) {
  const auditFrameMs = values.frameMs ?? 12;
  const auditWall = values.wallToSettled ?? 35;
  const order = expectedColdDeckOrder(pairs * 2);
  const list = order.map((arm, seq) => ({
    arm,
    pairIndex: Math.floor(seq / 2),
    runOrder: seq,
    sampleId: `s${seq}`,
    block: 'cold-deck',
    peak: { frameMs: arm === 'audit' ? auditFrameMs : 9 },
    syncMs: 3,
    rowT: 80,
    wallToSettled: arm === 'audit' ? auditWall : 30,
    assertOk: true,
    targetVisibleEnd: true,
    settled: true,
    cappedOut: false,
    loadPct: 10,
    excluded: false,
  }));
  if (typeof mutate === 'function') mutate(list);
  return list;
}

function makePageErrorTraces(mutate) {
  const traces = [];
  for (const gameId of NINE) {
    for (const arm of ['native', 'bridge-guard']) {
      traces.push({
        gameId,
        arm,
        steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true }],
        flowError: null,
        completedArm: true,
        expectedSteps: 1,
        pageErrors: [],
        http404s: [],
        unhandledRejections: [],
        whiteScreens: [],
        crashes: [],
      });
    }
  }
  if (typeof mutate === 'function') mutate(traces);
  return traces;
}

const BASE_CIRCUIT_SECTION = buildCircuitDrillSection(runNodeCircuitDrill(), runWindowResetDrill(), undefined);
if (BASE_CIRCUIT_SECTION.summary.ok !== true || BASE_CIRCUIT_SECTION.summary.overallOk !== true) {
  throw new Error('m360 synthetic circuit fixture invalid');
}

function makeCircuitSection() {
  return cloneJson(BASE_CIRCUIT_SECTION);
}

function makeFlatCircuitDrill(overrides = {}) {
  return {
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
    ...overrides,
  };
}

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

function makeM343ReportFresh() {
  const report = buildOptInP0Section({
    rawTraces: makeM343Traces(),
    games: ['clash-royale', 'boxhead'],
    environment: { platform: 'win32-x64', fake: true },
    generatedAt: FIXED_GENERATED_AT,
    bundleInjection: { status: 'injected', ok: true, sha256: 'a'.repeat(64) },
  });
  assert.equal(report.ok, true, 'M343 synthetic fixture must be green');
  return cloneJson(report);
}

function makeM343FormalCompliantReport() {
  const report = makeM343ReportFresh();
  assert.equal(report.p0Projection.formalSchemaCompliant, false);
  report.p0Projection.formalSchemaCompliant = true;
  report.p0Projection.snapshot.onlyReference = 0;
  report.p0Projection.snapshot.onlyAdapted = 0;
  report.p0Projection.snapshot.onlyReferenceMeasured = true;
  report.p0Projection.snapshot.onlyAdaptedMeasured = true;
  return report;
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

function makeEnvironment(overrides = {}) {
  return {
    os: { platform: 'win32', arch: 'x64' },
    chrome: { version: '159.0.8154.113' },
    gpu: {
      vendor: 'Google Inc. (AMD)',
      renderer: 'WebKit WebGL',
      unmaskedRenderer: 'ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
    git: { sha: '0123456789abcdef0123456789abcdef01234567' },
    bundles: {
      runtimeSha256: 'a'.repeat(64),
      compatSha256: 'b'.repeat(64),
    },
    wasm: {
      layoutKernelSha256: 'c'.repeat(64),
      fontSha256: 'd'.repeat(64),
    },
    ...overrides,
  };
}

function makeEvidenceLayers(overrides = {}) {
  return {
    measured: [SYNTHETIC_DISCLAIMER],
    estimatedOrInference: [],
    unverified: ['synthetic fixture only; no real browser window claims'],
    ...overrides,
  };
}

function makeDisclosure(overrides = {}) {
  return {
    ignoreRects: false,
    regions: [{ gameId: 'random-dice', selector: '#floaters', scope: 'child-subtree' }],
    liveFields: [
      { probe: 'battleState', field: 'timerText' },
      { probe: 'hudState', field: 'timeText' },
    ],
    ...overrides,
  };
}

function makeTierCounts(overrides = {}) {
  return { slotPatch: 1, componentLocal: 2, domFallback: 3, pinnedL3: 4, ...overrides };
}

function makePrep(overrides = {}) {
  return {
    environment: makeEnvironment(),
    evidenceLayers: makeEvidenceLayers(),
    disclosure: makeDisclosure(),
    tierCounts: makeTierCounts(),
    ...overrides,
  };
}

function makeFakeDrivers(overrides = {}) {
  const calls = [];
  const base = {
    prepareWindow: async (ctx) => { calls.push(['prepareWindow', ctx]); return makePrep(); },
    runColdDeckArm: async (ctx) => { calls.push(['runColdDeckArm', ctx]); return { samples: makeColdDeckSamples(8) }; },
    runOptinDual: async (ctx) => { calls.push(['runOptinDual', ctx]); return makeM343RunReport(makeM343FormalCompliantReport()); },
    runPageErrorSweep: async (ctx) => { calls.push(['runPageErrorSweep', ctx]); return { schemaVersion: 'm2-pageerror-sweep/1', traces: makePageErrorTraces() }; },
    runCircuitDrill: async (ctx) => { calls.push(['runCircuitDrill', ctx]); return makeCircuitSection(); },
    readOuterMeta: async (ctx) => { calls.push(['readOuterMeta', ctx]); return makeValidOuterMeta(); },
  };
  const drivers = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete drivers[key];
    else drivers[key] = value;
  }
  return { drivers, calls };
}

function runWithDrivers(drivers, extra = {}) {
  return runM2FormalWindow({
    dryRun: false,
    generatedAt: FIXED_GENERATED_AT,
    windowId: 'win-m360',
    drivers,
    ...extra,
  });
}

async function runGreen(overrides = {}, extra = {}) {
  const { drivers } = makeFakeDrivers();
  return runWithDrivers(drivers, extra);
}

function phaseStatuses(result) {
  return result.phases.map((p) => `${p.id}:${p.status}`);
}

// ---------------------------------------------------------------------------
// 1. Purity & locked constants
// ---------------------------------------------------------------------------

test('m360: module is pure JS (no node:* imports / disk / browser / lock), LF-only, exports locked constants', () => {
  const source = fs.readFileSync(`${AUDIT_DIR}/tools/m2/formal-window-orchestrator.mjs`, 'utf8');
  assert.ok(!/\bfrom\s+['"]node:/.test(source), '不得导入 node:* 内置模块');
  assert.ok(!/\brequire\s*\(/.test(source), '不得使用 require');
  assert.ok(!/\bwriteFile|\bappendFile|\bmkdir|\bcreateWriteStream|\bchild_process|\bplaywright|\blaunch\s*\(|chrome\.lock/.test(source), '不得写盘/起浏览器/碰锁');
  assert.ok(!source.includes('\r'), 'formal-window-orchestrator.mjs 必须为纯 LF');
  assert.ok(!/process\.env|process\.exit/.test(source), '不得读取环境变量或退出进程');
  assert.ok(!/\bfrom\s+['"](fs|path)['"]/.test(source), '不得导入 fs/path（无写盘能力）');

  assert.equal(M2_WINDOW_ORCHESTRATOR_SCHEMA_VERSION, 'audit-m2-window-orchestrator/1');
  assert.equal(M2_WINDOW_ORCHESTRATOR_KIND, 'audit-m2-window-orchestrator');
  assert.equal(M2_WINDOW_PLAN_SCHEMA_VERSION, 'audit-m2-window-plan/1');
  assert.equal(M2_WINDOW_PLAN_KIND, 'audit-m2-window-plan');
  assert.equal(M2_WINDOW_STATE_SCHEMA_VERSION, 'audit-m2-window-state/1');
  assert.equal(typeof M2_WINDOW_DEFAULT_PHASE_TIMEOUT_MS, 'number');
  assert.ok(M2_WINDOW_DEFAULT_PHASE_TIMEOUT_MS > 0);
  assert.equal(M2_WINDOW_DEFAULT_WINDOW_ID, 'm2-formal-window');

  assert.deepEqual(M2_WINDOW_PHASE_IDS, [
    'pre-lock-prep',
    'timing-abba',
    'p0-dual-run',
    'pageerror-sweep',
    'circuit-drill',
    'outer-meta',
    'cold-deck-binding',
    'bundle-assembly',
    'producer',
    'evaluator',
  ]);
  assert.deepEqual(M2_WINDOW_IN_WINDOW_PHASE_IDS, ['timing-abba', 'p0-dual-run', 'pageerror-sweep', 'circuit-drill']);
  assert.deepEqual(M2_WINDOW_DRIVER_NAMES, [
    'prepareWindow', 'runColdDeckArm', 'runOptinDual', 'runPageErrorSweep', 'runCircuitDrill', 'readOuterMeta',
  ]);
  assert.deepEqual(M2_WINDOW_DRIVER_PHASE_MAP, {
    prepareWindow: 'pre-lock-prep',
    runColdDeckArm: 'timing-abba',
    runOptinDual: 'p0-dual-run',
    runPageErrorSweep: 'pageerror-sweep',
    runCircuitDrill: 'circuit-drill',
    readOuterMeta: 'outer-meta',
  });
  assert.deepEqual(M2_WINDOW_PHASES.map((p) => p.order), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(M2_WINDOW_PHASES.map((p) => p.driver), [
    'prepareWindow', 'runColdDeckArm', 'runOptinDual', 'runPageErrorSweep', 'runCircuitDrill', 'readOuterMeta',
    null, null, null, null,
  ]);
  assert.deepEqual(M2_WINDOW_PHASES.map((p) => p.inWindow), [false, true, true, true, true, false, false, false, false, false]);
  assert.equal(Object.isFrozen(M2_WINDOW_PHASES), true);
  for (const phase of M2_WINDOW_PHASES) {
    assert.equal(Object.isFrozen(phase), true);
    assert.equal(Object.isFrozen(phase.dependsOn), true);
  }
  assert.equal(Object.isFrozen(M2_WINDOW_ORCHESTRATOR), true);
  assert.deepEqual(M2_WINDOW_ORCHESTRATOR.lockedThresholds, {
    frameMs: { target: M2_THRESHOLDS.frameMs.target, upper: M2_THRESHOLDS.frameMs.upper },
    wallToSettled: { target: M2_THRESHOLDS.wallToSettled.target, upper: M2_THRESHOLDS.wallToSettled.upper },
  });
  assert.equal(M2_WINDOW_ORCHESTRATOR.lockedThresholds.frameMs.target, 20);
  assert.equal(M2_WINDOW_ORCHESTRATOR.lockedThresholds.frameMs.upper, 25);
  assert.equal(M2_WINDOW_ORCHESTRATOR.lockedThresholds.wallToSettled.target, 40);
  assert.equal(M2_WINDOW_ORCHESTRATOR.lockedThresholds.wallToSettled.upper, 50);
  assert.equal(typeof buildM2WindowPlan, 'function');
  assert.equal(typeof createM2WindowStateMachine, 'function');
  assert.equal(typeof verifyWindowOuterMeta, 'function');
  assert.equal(typeof runM2FormalWindow, 'function');
});

// ---------------------------------------------------------------------------
// 2. Plan generation & dry-run (never invokes a driver)
// ---------------------------------------------------------------------------

test('m360: buildM2WindowPlan() without drivers is a frozen dry-run plan listing all required drivers as missing', () => {
  const plan = buildM2WindowPlan();
  assert.equal(plan.ok, true);
  assert.equal(plan.ready, false);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.mode, 'dry-run');
  assert.equal(plan.schemaVersion, M2_WINDOW_PLAN_SCHEMA_VERSION);
  assert.equal(plan.kind, M2_WINDOW_PLAN_KIND);
  assert.equal(plan.windowId, M2_WINDOW_DEFAULT_WINDOW_ID);
  assert.equal(plan.generatedAt, null);
  assert.equal(plan.phaseTimeoutMs, M2_WINDOW_DEFAULT_PHASE_TIMEOUT_MS);
  assert.deepEqual(plan.drivers.required, M2_WINDOW_DRIVER_NAMES);
  assert.deepEqual(plan.drivers.missing, M2_WINDOW_DRIVER_NAMES);
  assert.equal(plan.drivers.ready, false);
  for (const name of M2_WINDOW_DRIVER_NAMES) assert.equal(plan.drivers.provided[name], false);
  assert.equal(plan.phases.length, 10);
  assert.deepEqual(plan.phases.map((p) => p.id), M2_WINDOW_PHASE_IDS);
  assert.ok(plan.phases.every((p) => p.status === 'pending' && p.failure === null));
  assert.deepEqual(plan.games.preferred, ['clash-royale', 'boxhead']);
  assert.deepEqual(plan.games.sweep, NINE);
  assert.equal(plan.guards.browserLaunchedByOrchestrator, false);
  assert.equal(plan.guards.reportsWrite, false);
  assert.equal(plan.guards.hardGateOverridesAccepted, false);
  assert.equal(plan.guards.strictPhaseOrder, true);
  assert.deepEqual(plan.errors, []);
  assertDeepFrozen(plan);
});

test('m360: buildM2WindowPlan({ drivers }) reports readiness and NEVER invokes any driver (no chromium launch)', () => {
  const { drivers, calls } = makeFakeDrivers();
  const plan = buildM2WindowPlan({ drivers, windowId: 'win-plan', phaseTimeoutMs: 1234, generatedAt: FIXED_GENERATED_AT });
  assert.equal(plan.ok, true);
  assert.equal(plan.ready, true);
  assert.equal(plan.drivers.ready, true);
  assert.deepEqual(plan.drivers.missing, []);
  for (const name of M2_WINDOW_DRIVER_NAMES) assert.equal(plan.drivers.provided[name], true);
  assert.equal(plan.windowId, 'win-plan');
  assert.equal(plan.phaseTimeoutMs, 1234);
  assert.equal(plan.generatedAt, FIXED_GENERATED_AT);
  assert.equal(calls.length, 0, 'dry-run 计划不得调用任何驱动');
  assertDeepFrozen(plan);
});

test('m360: runM2FormalWindow defaults to dry-run; explicit dryRun also never invokes drivers (even throwing ones)', async () => {
  const { drivers, calls } = makeFakeDrivers();
  const implicit = await runM2FormalWindow({ drivers, windowId: 'win-dry', generatedAt: FIXED_GENERATED_AT });
  assert.equal(implicit.ok, true);
  assert.equal(implicit.dryRun, true);
  assert.equal(implicit.executed, false);
  assert.equal(implicit.ready, true);
  assert.equal(implicit.formalPass, false);
  assert.equal(implicit.overallPass, false);
  assert.equal(implicit.bundle, null);
  assert.equal(implicit.report, null);
  assert.equal(implicit.verdict, null);
  assert.equal(implicit.state, null);
  assert.equal(implicit.plan.mode, 'dry-run');
  assert.deepEqual(implicit.errors, []);
  assert.ok(implicit.phases.every((p) => p.status === 'pending'));
  assert.equal(calls.length, 0, '默认 dry-run 不得调用驱动');
  assertDeepFrozen(implicit);

  const explosive = {};
  let invoked = 0;
  for (const name of M2_WINDOW_DRIVER_NAMES) {
    explosive[name] = () => { invoked += 1; throw new Error(`driver ${name} must not be called in dry-run`); };
  }
  const explicit = await runM2FormalWindow({ dryRun: true, drivers: explosive });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.dryRun, true);
  assert.equal(explicit.executed, false);
  assert.equal(explicit.ready, true);
  assert.equal(invoked, 0, 'dry-run 不得调用任何驱动（即便驱动会抛错）');
  assert.equal(explicit.overallPass, false);
  assert.equal(explicit.formalPass, false);
});

test('m360: dry-run without drivers produces a plan with missing drivers listed and ok=true, overallPass=false', async () => {
  const result = await runM2FormalWindow();
  assert.equal(result.ok, true);
  assert.equal(result.dryRun, true);
  assert.equal(result.executed, false);
  assert.equal(result.ready, false);
  assert.deepEqual(result.plan.drivers.missing, M2_WINDOW_DRIVER_NAMES);
  assert.equal(result.overallPass, false);
  assert.equal(result.formalPass, false);
  assertDeepFrozen(result);
});

test('m360: plan rejects threshold/window-policy overrides, unknown options, bad drivers and bad option types', () => {
  const { drivers } = makeFakeDrivers();

  for (const key of ['thresholds', 'windowPolicy', 'policy', 'maxLoadPct', 'minSampleCounts']) {
    const plan = buildM2WindowPlan({ drivers, [key]: { frameMs: { target: 100, upper: 200 } } });
    assert.equal(plan.ok, false, key);
    assert.equal(plan.ready, false, key);
    assert.equal(plan.errors.some((e) => e.code === 'threshold-override-rejected' && e.path === key), true, `${key}: ${JSON.stringify(plan.errors)}`);
  }

  const unknown = buildM2WindowPlan({ drivers, bogus: 1 });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.errors.some((e) => e.code === 'unexpected-option' && e.path === 'bogus'), true);

  const badDriverName = buildM2WindowPlan({ drivers: { ...drivers, runEverything: () => {} } });
  assert.equal(badDriverName.ok, false);
  assert.equal(badDriverName.errors.some((e) => e.code === 'unexpected-driver' && e.path === 'drivers.runEverything'), true);

  const nonFunction = buildM2WindowPlan({ drivers: { ...drivers, readOuterMeta: 'not-a-function' } });
  assert.equal(nonFunction.ok, false);
  assert.equal(nonFunction.errors.some((e) => e.code === 'invalid-driver' && e.path === 'drivers.readOuterMeta'), true);
  assert.equal(nonFunction.drivers.provided.readOuterMeta, false);
  assert.ok(nonFunction.drivers.missing.includes('readOuterMeta'));

  for (const bad of [0, -5, 1.5, '100', null, Number.NaN]) {
    const plan = buildM2WindowPlan({ drivers, phaseTimeoutMs: bad });
    assert.equal(plan.ok, false, `phaseTimeoutMs=${String(bad)}`);
    assert.equal(plan.errors.some((e) => e.code === 'invalid-option' && e.path === 'phaseTimeoutMs'), true);
  }
  for (const bad of ['', '   ', 7]) {
    const plan = buildM2WindowPlan({ drivers, windowId: bad });
    assert.equal(plan.ok, false, `windowId=${String(bad)}`);
    assert.equal(plan.errors.some((e) => e.code === 'invalid-option' && e.path === 'windowId'), true);
  }
  for (const bad of ['not-a-date', 123, '']) {
    const plan = buildM2WindowPlan({ drivers, generatedAt: bad });
    assert.equal(plan.ok, false, `generatedAt=${String(bad)}`);
    assert.equal(plan.errors.some((e) => e.code === 'invalid-option' && e.path === 'generatedAt'), true);
  }
  for (const bad of ['x', [], 5, null]) {
    const plan = buildM2WindowPlan({ drivers, approvals: bad });
    assert.equal(plan.ok, false, `approvals=${String(bad)}`);
    assert.equal(plan.errors.some((e) => e.code === 'invalid-option' && e.path === 'approvals'), true);
  }
  for (const bad of ['false', 0, 1, null]) {
    const plan = buildM2WindowPlan({ drivers, dryRun: bad });
    assert.equal(plan.ok, false, `dryRun=${String(bad)}`);
    assert.equal(plan.errors.some((e) => e.code === 'invalid-option' && e.path === 'dryRun'), true);
  }
  const nonObjectDrivers = buildM2WindowPlan({ drivers: 'nope' });
  assert.equal(nonObjectDrivers.ok, false);
  assert.equal(nonObjectDrivers.errors.some((e) => e.code === 'invalid-option' && e.path === 'drivers'), true);
  assert.deepEqual(nonObjectDrivers.drivers.missing, M2_WINDOW_DRIVER_NAMES);

  const nonObjectOptions = buildM2WindowPlan(null);
  assert.equal(nonObjectOptions.ok, false);
  assert.equal(nonObjectOptions.ready, false);
  assert.equal(nonObjectOptions.errors.some((e) => e.code === 'invalid-options'), true);
  assert.equal(nonObjectOptions.phases.length, 10);
  assert.equal(nonObjectOptions.dryRun, true);
});

// ---------------------------------------------------------------------------
// 3. Preflight failures (executed mode, before ANY driver is invoked)
// ---------------------------------------------------------------------------

test('m360: executed run with illegal options (threshold override) fails preflight without invoking any driver', async () => {
  const { drivers, calls } = makeFakeDrivers();
  const result = await runM2FormalWindow({
    dryRun: false,
    drivers,
    thresholds: { frameMs: { target: 999, upper: 1000 } },
  });
  assert.equal(result.ok, false);
  assert.equal(result.dryRun, false);
  assert.equal(result.executed, false);
  assert.equal(result.state, null);
  assert.equal(result.bundle, null);
  assert.equal(result.report, null);
  assert.equal(result.verdict, null);
  assert.equal(result.formalPass, false);
  assert.equal(result.overallPass, false);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].phase, 'preflight');
  assert.equal(result.errors[0].code, 'threshold-override-rejected');
  assert.ok(result.phases.every((p) => p.status === 'blocked'));
  assert.equal(calls.length, 0, 'preflight 失败不得调用任何驱动');
  assertDeepFrozen(result);
});

test('m360: executed run with missing driver(s) fails preflight for ALL missing drivers without invoking any driver', async () => {
  const { drivers, calls } = makeFakeDrivers({ readOuterMeta: undefined });
  const partial = await runWithDrivers(drivers);
  assert.equal(partial.ok, false);
  assert.equal(partial.executed, false);
  assert.equal(partial.state, null);
  assert.equal(partial.errors.length, 1);
  assert.equal(partial.errors[0].code, 'missing-driver');
  assert.equal(partial.errors[0].driver, 'readOuterMeta');
  assert.equal(partial.errors[0].phase, 'outer-meta');
  assert.ok(partial.phases.every((p) => p.status === 'blocked'));
  assert.equal(calls.length, 0, '缺驱动时不得先跑前面的驱动');

  const empty = await runM2FormalWindow({ dryRun: false });
  assert.equal(empty.ok, false);
  assert.equal(empty.executed, false);
  assert.equal(empty.errors.length, M2_WINDOW_DRIVER_NAMES.length);
  assert.deepEqual(empty.errors.map((e) => e.driver).sort(), [...M2_WINDOW_DRIVER_NAMES].sort());
  assert.ok(empty.errors.every((e) => e.code === 'missing-driver' && e.phase === M2_WINDOW_DRIVER_PHASE_MAP[e.driver]));
});

test('m360: non-object options fail closed (dry-run failure ok=false; dryRun:false preflight)', async () => {
  const dry = await runM2FormalWindow(null);
  assert.equal(dry.ok, false);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.executed, false);
  assert.equal(dry.overallPass, false);
  assert.equal(dry.errors.some((e) => e.code === 'invalid-options'), true);

  const exec = await runM2FormalWindow('nonsense');
  assert.equal(exec.ok, false);
  assert.equal(exec.dryRun, true);
  assert.equal(exec.executed, false);

  const explicit = await runM2FormalWindow({ dryRun: false, threshold: { x: 1 } });
  assert.equal(explicit.ok, false);
  assert.equal(explicit.dryRun, false);
  assert.equal(explicit.executed, false);
  assert.equal(explicit.errors[0].phase, 'preflight');
  assert.equal(explicit.errors[0].code, 'unexpected-option');
});

test('m360: hostile option getters become structured errors (never thrown)', async () => {
  const hostileDrivers = {};
  Object.defineProperty(hostileDrivers, 'drivers', { enumerable: true, get() { throw new Error('drivers-getter'); } });
  const planA = buildM2WindowPlan(hostileDrivers);
  assert.equal(planA.ok, false);
  assert.equal(planA.ready, false);
  assert.equal(planA.errors.some((e) => e.code === 'invalid-option' && e.path === 'drivers'), true);
  assert.deepEqual(planA.drivers.missing, M2_WINDOW_DRIVER_NAMES);
  const dryA = await runM2FormalWindow(hostileDrivers);
  assert.equal(dryA.ok, false);
  assert.equal(dryA.overallPass, false);
  assert.equal(dryA.dryRun, true);

  const hostileTimeout = {};
  Object.defineProperty(hostileTimeout, 'phaseTimeoutMs', { enumerable: true, get() { throw new Error('timeout-getter'); } });
  const planB = buildM2WindowPlan(hostileTimeout);
  assert.equal(planB.ok, false);
  assert.equal(planB.errors.some((e) => e.code === 'invalid-option' && e.path === 'phaseTimeoutMs'), true);

  const hostileDry = {};
  Object.defineProperty(hostileDry, 'dryRun', { enumerable: true, get() { throw new Error('dry-getter'); } });
  const planC = buildM2WindowPlan(hostileDry);
  assert.equal(planC.ok, false);
  assert.equal(planC.errors.some((e) => e.code === 'invalid-option' && e.path === 'dryRun'), true);
  assert.equal(planC.mode, 'dry-run');
});

// ---------------------------------------------------------------------------
// 4. State machine
// ---------------------------------------------------------------------------

test('m360: state machine starts idle, rejects out-of-order/unknown starts, and never mutates on refusal', () => {
  const plan = buildM2WindowPlan({ drivers: makeFakeDrivers().drivers });
  const sm = createM2WindowStateMachine(plan);
  const initial = sm.state();
  assert.equal(initial.schemaVersion, M2_WINDOW_STATE_SCHEMA_VERSION);
  assert.equal(initial.status, 'idle');
  assert.equal(initial.overallPass, false);
  assert.equal(initial.totalCount, 10);
  assert.equal(initial.pendingCount, 10);
  assert.equal(initial.nextPhaseId, 'pre-lock-prep');
  assert.equal(initial.currentPhaseId, null);
  assert.equal(initial.failedPhaseId, null);
  assertDeepFrozen(initial);

  const skip = sm.start('timing-abba');
  assert.equal(skip.ok, false);
  assert.equal(skip.code, 'phase-order-violation');
  assert.equal(skip.expected, 'pre-lock-prep');
  assert.equal(sm.state().status, 'idle');
  assert.equal(sm.state().pendingCount, 10);

  const unknown = sm.start('no-such-phase');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'unknown-phase');
  assert.equal(sm.start(42).code, 'unknown-phase');
  assert.equal(sm.state().status, 'idle');

  const passBeforeStart = sm.pass('pre-lock-prep');
  assert.equal(passBeforeStart.ok, false);
  assert.equal(passBeforeStart.code, 'phase-not-running');
  const failBeforeStart = sm.fail('pre-lock-prep', { code: 'x', message: 'x' });
  assert.equal(failBeforeStart.ok, false);
  assert.equal(failBeforeStart.code, 'phase-not-running');
  assert.equal(sm.state().status, 'idle');
});

test('m360: state machine rejects repeated start/pass of the same phase and enforces dependencies', () => {
  const plan = buildM2WindowPlan({ drivers: makeFakeDrivers().drivers });
  const sm = createM2WindowStateMachine(plan);

  const started = sm.start('pre-lock-prep');
  assert.equal(started.ok, true);
  assert.equal(sm.state().status, 'running');
  assert.equal(sm.state().currentPhaseId, 'pre-lock-prep');
  const again = sm.start('pre-lock-prep');
  assert.equal(again.ok, false);
  assert.equal(again.code, 'phase-repeat');
  assert.equal(again.status, 'running');

  const passed = sm.pass('pre-lock-prep');
  assert.equal(passed.ok, true);
  assert.equal(passed.runStatus, 'running');
  assert.equal(sm.state().passedCount, 1);
  assert.equal(sm.state().nextPhaseId, 'timing-abba');

  const repeat = sm.start('pre-lock-prep');
  assert.equal(repeat.ok, false);
  assert.equal(repeat.code, 'phase-repeat');
  assert.equal(repeat.status, 'passed');
  const doublePass = sm.pass('pre-lock-prep');
  assert.equal(doublePass.ok, false);
  assert.equal(doublePass.code, 'phase-not-running');

  // Jumping ahead is still refused.
  const jump = sm.start('outer-meta');
  assert.equal(jump.ok, false);
  assert.equal(jump.code, 'phase-order-violation');
  assert.equal(jump.expected, 'timing-abba');
  assert.equal(sm.state().pendingCount, 9);
});

test('m360: after a phase fails the state machine blocks all remaining phases and refuses to continue or fake a pass', () => {
  const plan = buildM2WindowPlan({ drivers: makeFakeDrivers().drivers });
  const sm = createM2WindowStateMachine(plan);
  assert.equal(sm.start('pre-lock-prep').ok, true);
  assert.equal(sm.pass('pre-lock-prep').ok, true);
  assert.equal(sm.start('timing-abba').ok, true);
  const failed = sm.fail('timing-abba', { code: 'driver-threw', message: 'boom', details: { errors: [] } });
  assert.equal(failed.ok, true);

  const st = sm.state();
  assert.equal(st.status, 'failed');
  assert.equal(st.failedPhaseId, 'timing-abba');
  assert.equal(st.overallPass, false);
  assert.equal(st.failedCount, 1);
  assert.equal(st.passedCount, 1);
  assert.equal(st.blockedCount, 8);
  assert.equal(st.pendingCount, 0);
  assert.deepEqual(st.phases.map((p) => p.status), [
    'passed', 'failed', 'blocked', 'blocked', 'blocked', 'blocked', 'blocked', 'blocked', 'blocked', 'blocked',
  ]);
  assert.equal(st.phases[1].failure.code, 'driver-threw');
  assert.equal(Object.isFrozen(st.phases[1].failure), true);

  assert.equal(sm.start('p0-dual-run').code, 'run-failed');
  assert.equal(sm.start('timing-abba').code, 'run-failed');
  assert.equal(sm.pass('p0-dual-run').code, 'run-failed');
  assert.equal(sm.fail('p0-dual-run', { code: 'x', message: 'x' }).code, 'run-failed');
  assert.equal(sm.state().status, 'failed');
  assert.equal(sm.state().passedCount, 1);
});

test('m360: full linear start/pass reaches passed (overallPass=true); post-pass operations are refused', () => {
  const plan = buildM2WindowPlan({ drivers: makeFakeDrivers().drivers });
  const sm = createM2WindowStateMachine(plan);
  for (const phaseId of M2_WINDOW_PHASE_IDS) {
    const started = sm.start(phaseId);
    assert.equal(started.ok, true, phaseId);
    const passed = sm.pass(phaseId);
    assert.equal(passed.ok, true, phaseId);
  }
  const st = sm.state();
  assert.equal(st.status, 'passed');
  assert.equal(st.overallPass, true);
  assert.equal(st.passedCount, 10);
  assert.equal(st.blockedCount, 0);
  assert.equal(st.failedPhaseId, null);
  assert.equal(st.nextPhaseId, null);

  assert.equal(sm.start('pre-lock-prep').code, 'phase-repeat');
  assert.equal(sm.pass('pre-lock-prep').code, 'phase-not-running');
  assert.equal(sm.fail('pre-lock-prep', { code: 'x', message: 'x' }).code, 'phase-not-running');
  assert.equal(sm.state().status, 'passed');
});

test('m360: forged/tampered plans are rejected by createM2WindowStateMachine (TypeError)', () => {
  const plan = buildM2WindowPlan({ drivers: makeFakeDrivers().drivers });
  assert.throws(() => createM2WindowStateMachine(null), TypeError);
  assert.throws(() => createM2WindowStateMachine({}), TypeError);

  const wrongSchema = cloneJson(plan);
  wrongSchema.schemaVersion = 'audit-m2-window-plan/2';
  assert.throws(() => createM2WindowStateMachine(wrongSchema), TypeError);

  const missingPhase = cloneJson(plan);
  missingPhase.phases.pop();
  assert.throws(() => createM2WindowStateMachine(missingPhase), TypeError);

  const reordered = cloneJson(plan);
  [reordered.phases[1].id, reordered.phases[2].id] = [reordered.phases[2].id, reordered.phases[1].id];
  assert.throws(() => createM2WindowStateMachine(reordered), TypeError);

  const tamperedDeps = cloneJson(plan);
  tamperedDeps.phases[1].dependsOn = [];
  assert.throws(() => createM2WindowStateMachine(tamperedDeps), TypeError);

  const tamperedDriver = cloneJson(plan);
  tamperedDriver.phases[1].driver = 'runSomethingElse';
  assert.throws(() => createM2WindowStateMachine(tamperedDriver), TypeError);

  const tamperedWindowFlag = cloneJson(plan);
  tamperedWindowFlag.phases[0].inWindow = true;
  assert.throws(() => createM2WindowStateMachine(tamperedWindowFlag), TypeError);

  const tamperedOrder = cloneJson(plan);
  tamperedOrder.phases[0].order = 3;
  assert.throws(() => createM2WindowStateMachine(tamperedOrder), TypeError);
});

// ---------------------------------------------------------------------------
// 5. Full green path (synthetic fixtures; explicit non-measured disclaimer)
// ---------------------------------------------------------------------------

test('m360: 全绿计划路径（合成夹具，非实测）产出 bundle 通过 M354 装配 / M346 producer / M339 evaluator 15/15', async () => {
  const { drivers, calls } = makeFakeDrivers();
  const options = { dryRun: false, generatedAt: FIXED_GENERATED_AT, windowId: 'win-m360-green', drivers };
  const result = await runM2FormalWindow(options);

  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.schemaVersion, M2_WINDOW_ORCHESTRATOR_SCHEMA_VERSION);
  assert.equal(result.kind, M2_WINDOW_ORCHESTRATOR_KIND);
  assert.equal(result.dryRun, false);
  assert.equal(result.executed, true);
  assert.equal(result.windowId, 'win-m360-green');
  assert.equal(result.generatedAt, FIXED_GENERATED_AT);
  assert.equal(result.formalPass, true);
  assert.equal(result.overallPass, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.state.status, 'passed');
  assert.equal(result.state.overallPass, true);
  assert.equal(result.state.passedCount, 10);
  assert.ok(result.phases.every((p) => p.status === 'passed' && p.failure === null));
  assert.deepEqual(result.phases.map((p) => p.id), M2_WINDOW_PHASE_IDS);
  assert.deepEqual(calls.map(([name]) => name), [
    'prepareWindow', 'runColdDeckArm', 'runOptinDual', 'runPageErrorSweep', 'runCircuitDrill', 'readOuterMeta',
  ]);

  assert.equal(result.outerMetaVerification.ok, true);
  assert.equal(result.outerMetaVerification.windowValid, true);
  assert.equal(result.outerMetaVerification.exclusiveWindow, true);
  assert.equal(result.outerMetaVerification.structureOk, true);
  assert.equal(result.outerMetaVerification.expectedColdSamples, 16);
  assert.deepEqual(result.outerMetaVerification.failedChecks, []);

  assert.equal(result.artifacts.coldDeckReport.schemaVersion, 'audit-m2-cold-deck-timing/1');
  assert.equal(result.artifacts.coldDeckReport.ok, true);
  assert.equal(result.artifacts.coldDeckReport.accepted, true);
  assert.equal(result.artifacts.coldDeckReport.outerMetaCheck.windowValid, true);
  assert.equal(result.artifacts.p0Report.schemaVersion, 'm2-dom-p0-optin/1');
  assert.equal(result.artifacts.pageErrors.ok, true);
  assert.equal(result.artifacts.pageErrors.section.allZero, true);
  assert.equal(result.artifacts.pageErrors.section.missingGames.length, 0);
  assert.equal(result.artifacts.circuitDrill.schemaVersion, 'circuit-drill/1');
  assert.equal(result.artifacts.prep.environment.chrome.version, '159.0.8154.113');

  assert.equal(result.bundle.schemaVersion, 'audit-m2-measurement-bundle/1');
  assert.equal(result.bundle.kind, 'audit-m2-measurement-bundle');
  assert.equal(result.bundle.generatedAt, FIXED_GENERATED_AT);
  assert.equal('outerMeta' in result.bundle, false);
  assert.equal('windowValid' in result.bundle, false);
  assert.equal(result.report.schemaVersion, 'audit-m2-formal-gate-report/1');
  assert.equal(result.report.generatedAt, FIXED_GENERATED_AT);
  assert.equal(result.verdict.verdictSchemaVersion, M2_FORMAL_VERDICT_SCHEMA_VERSION);
  assert.equal(result.verdict.formalPass, true, JSON.stringify(result.verdict.rejectedReasons));
  assert.equal(result.verdict.accepted, true);
  assert.equal(result.verdict.gates.length, M2_FORMAL_REQUIRED_GATE_COUNT);
  assert.equal(result.verdict.summary.passedCount, M2_FORMAL_REQUIRED_GATE_COUNT);
  assert.equal(result.verdict.summary.failedCount, 0);
  assert.equal(result.verdict.summary.notMeasuredCount, 0);
  assert.equal(result.verdict.summary.windowEvidenceSource, 'outerMeta-verified');
  assert.deepEqual(result.verdictCrossCheck, {
    performed: true,
    match: true,
    producerFormalPass: true,
    evaluatorFormalPass: true,
  });
  assertDeepFrozen(result);

  // Independent re-verification of the emitted bundle through the whole chain.
  const normalized = normalizeM2MeasurementBundle(result.bundle);
  assert.equal(normalized.ok, true, JSON.stringify(normalized.errors));
  const produced = produceM2FormalGateReport({
    outerMeta: result.report.outerMeta,
    bundle: result.bundle,
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(produced.ok, true, JSON.stringify(produced.errors));
  assert.equal(produced.schema.ok, true, JSON.stringify(produced.schema.errors));
  assert.equal(produced.verdict.formalPass, true, JSON.stringify(produced.verdict.rejectedReasons));
  assert.equal(produced.verdict.summary.passedCount, M2_FORMAL_REQUIRED_GATE_COUNT);
  const direct = evaluateM2FormalGateReport(result.report);
  assert.equal(direct.formalPass, true);
  assert.equal(direct.gates.length, M2_FORMAL_REQUIRED_GATE_COUNT);
  // Evidence layers keep the synthetic disclaimer (never real evidence).
  assert.deepEqual(result.report.evidenceLayers.measured, [SYNTHETIC_DISCLAIMER]);
  assert.equal(options.drivers === drivers, true);
  assert.equal(options.dryRun, false);
  assertDeepFrozen(result.plan);
});

test('m360: driver context carries windowId / inWindow flags / locked timeout and is frozen; calls stay in order', async () => {
  const { drivers, calls } = makeFakeDrivers();
  const result = await runWithDrivers(drivers, { windowId: 'win-ctx', phaseTimeoutMs: 4321 });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(calls.length, 6);
  const expectedInWindow = {
    prepareWindow: false,
    runColdDeckArm: true,
    runOptinDual: true,
    runPageErrorSweep: true,
    runCircuitDrill: true,
    readOuterMeta: false,
  };
  for (const [name, ctx] of calls) {
    assert.equal(ctx.windowId, 'win-ctx', name);
    assert.equal(ctx.inWindow, expectedInWindow[name], name);
    assert.equal(ctx.phaseId, M2_WINDOW_DRIVER_PHASE_MAP[name], name);
    assert.equal(ctx.timeoutMs, 4321, name);
    assert.deepEqual(ctx.games.preferred, M2_FORMAL_PREFERRED_GAMES, name);
    assert.deepEqual(ctx.games.sweep, NINE, name);
    assertDeepFrozen(ctx);
  }
  assert.deepEqual(calls.map(([name]) => name), M2_WINDOW_DRIVER_NAMES);
});

test('m360: repeated runs with fixed generatedAt are deterministic and do not mutate the plan/drivers', async () => {
  const { drivers: driversA } = makeFakeDrivers();
  const { drivers: driversB } = makeFakeDrivers();
  const r1 = await runWithDrivers(driversA);
  const r2 = await runWithDrivers(driversB);
  assert.equal(r1.formalPass, true);
  assert.equal(r2.formalPass, true);
  assert.equal(JSON.stringify(r1.report), JSON.stringify(r2.report));
  assert.equal(JSON.stringify(r1.bundle), JSON.stringify(r2.bundle));
  assert.equal(JSON.stringify(r1.verdict.summary), JSON.stringify(r2.verdict.summary));
  assert.equal(r1.generatedAt, FIXED_GENERATED_AT);
  assert.equal(r2.generatedAt, FIXED_GENERATED_AT);
});

test('m360: green variants accept a bare samples array, prep without tierCounts, and a flat circuitDrill node', async () => {
  const { drivers: d1 } = makeFakeDrivers({
    runColdDeckArm: async () => makeColdDeckSamples(8),
    prepareWindow: async () => {
      const prep = makePrep();
      delete prep.tierCounts;
      return prep;
    },
  });
  const bare = await runWithDrivers(d1);
  assert.equal(bare.ok, true, JSON.stringify(bare.errors));
  assert.equal(bare.formalPass, true, JSON.stringify(bare.verdict ? bare.verdict.rejectedReasons : bare.errors));
  assert.equal('tierCounts' in bare.bundle, false);

  const { drivers: d2 } = makeFakeDrivers({
    runCircuitDrill: async () => makeFlatCircuitDrill(),
  });
  const flat = await runWithDrivers(d2);
  assert.equal(flat.ok, true, JSON.stringify(flat.errors));
  assert.equal(flat.formalPass, true, JSON.stringify(flat.verdict ? flat.verdict.rejectedReasons : flat.errors));
  assert.equal(flat.artifacts.circuitDrill.windowMs, 1000);
  assert.equal(Object.isFrozen(flat.artifacts.circuitDrill), true);
});

// ---------------------------------------------------------------------------
// 6. Driver failures: throw / reject / timeout / invalid output
// ---------------------------------------------------------------------------

test('m360: async driver throw fails its phase, blocks the rest, and stops calling later drivers', async () => {
  const { drivers, calls } = makeFakeDrivers({
    runColdDeckArm: async () => { throw new Error('timing-boom'); },
  });
  const result = await runWithDrivers(drivers);
  assertFailClosed(result, 'timing throw', 'driver-threw');
  assert.equal(result.errors[0].phase, 'timing-abba');
  assert.equal(result.errors[0].driver, 'runColdDeckArm');
  assert.ok(result.errors[0].message.includes('timing-boom'));
  assert.deepEqual(phaseStatuses(result), [
    'pre-lock-prep:passed',
    'timing-abba:failed',
    'p0-dual-run:blocked',
    'pageerror-sweep:blocked',
    'circuit-drill:blocked',
    'outer-meta:blocked',
    'cold-deck-binding:blocked',
    'bundle-assembly:blocked',
    'producer:blocked',
    'evaluator:blocked',
  ]);
  assert.deepEqual(calls.map(([n]) => n), ['prepareWindow']);
  assert.equal(result.outerMetaVerification, null);
});

test('m360: synchronous driver throw fails the p0 phase fail-closed', async () => {
  const { drivers, calls } = makeFakeDrivers({
    runOptinDual: () => { throw new Error('p0-sync-boom'); },
  });
  const result = await runWithDrivers(drivers);
  assertFailClosed(result, 'p0 sync throw', 'driver-threw');
  assert.equal(result.errors[0].phase, 'p0-dual-run');
  assert.ok(result.errors[0].message.includes('p0-sync-boom'));
  assert.deepEqual(calls.map(([n]) => n), ['prepareWindow', 'runColdDeckArm']);
});

test('m360: driver timeout (over-budget phase) fails closed with phase-timeout and stops the run', async () => {
  let sweepCalls = 0;
  const { drivers, calls } = makeFakeDrivers({
    runPageErrorSweep: () => { sweepCalls += 1; return new Promise(() => {}); },
  });
  const started = Date.now();
  const result = await runWithDrivers(drivers, { phaseTimeoutMs: 30 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 20, `应等待超时预算（elapsed=${elapsed}ms）`);
  assert.equal(sweepCalls, 1, 'runPageErrorSweep 必须被调用一次后超时');
  assertFailClosed(result, 'timeout', 'phase-timeout');
  assert.equal(result.errors[0].phase, 'pageerror-sweep');
  assert.equal(result.errors[0].driver, 'runPageErrorSweep');
  assert.equal(result.errors[0].timeoutMs, 30);
  assert.deepEqual(calls.map(([n]) => n), ['prepareWindow', 'runColdDeckArm', 'runOptinDual']);
  assert.equal(result.phases[3].status, 'failed');
  assert.equal(result.phases[4].status, 'blocked');
  assert.equal(result.phases[5].status, 'blocked');
});

test('m360: a driver that resolves within its phase budget is not timed out (timeout budget is honored)', async () => {
  const { drivers } = makeFakeDrivers({
    runPageErrorSweep: async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { schemaVersion: 'm2-pageerror-sweep/1', traces: makePageErrorTraces() };
    },
  });
  const result = await runWithDrivers(drivers, { phaseTimeoutMs: 600 });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.formalPass, true, JSON.stringify(result.verdict ? result.verdict.rejectedReasons : result.errors));
  assert.equal(result.phases[3].status, 'passed');
});

test('m360: pipeline-complete但 evaluator REJECT 的诚实报告不得转绿（ok=true 仅表示编排完成，formalPass/overallPass 由 evaluator 裁决）', async () => {
  // p0Projection.snapshot.truncated=1: M354 assembly accepts the arm report shape,
  // M346 produces the report, M339 evaluator rejects the truncated P0 snapshot.
  const truncated = makeM343FormalCompliantReport();
  truncated.p0Projection.snapshot.truncated = 1;
  const { drivers } = makeFakeDrivers({
    runOptinDual: async () => makeM343RunReport(truncated),
  });
  const result = await runWithDrivers(drivers);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.state.status, 'passed');
  assert.equal(result.state.passedCount, 10);
  assert.ok(result.report !== null);
  assert.ok(result.verdict !== null);
  assert.equal(result.verdict.formalPass, false);
  assert.equal(result.verdict.accepted, false);
  assert.equal(result.verdictCrossCheck.match, true);
  assert.equal(result.verdictCrossCheck.producerFormalPass, false);
  assert.equal(result.verdictCrossCheck.evaluatorFormalPass, false);
  assert.equal(result.formalPass, false);
  assert.equal(result.overallPass, false);
  assert.ok(
    result.verdict.rejectedReasons.some((r) => r.code === 'p0-not-full-pass'),
    JSON.stringify(result.verdict.rejectedReasons),
  );
  assert.ok(result.verdict.summary.failedCount > 0);
  assertDeepFrozen(result);
});

test('m360: non-JSON driver outputs (undefined, NaN, throwing getter, class instance, __proto__, undefined field) are rejected', async () => {
  {
    const { drivers } = makeFakeDrivers({ prepareWindow: async () => undefined });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'undefined prep', 'invalid-output');
    assert.equal(result.errors[0].phase, 'pre-lock-prep');
  }
  {
    const { drivers } = makeFakeDrivers({
      prepareWindow: async () => {
        const prep = makePrep();
        prep.environment = { ...prep.environment, bogusMetric: Number.NaN };
        return prep;
      },
    });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'NaN nested', 'invalid-output');
    assert.equal(result.errors[0].details.errors[0].code, 'invalid-number');
  }
  {
    const { drivers } = makeFakeDrivers({
      prepareWindow: async () => {
        const raw = makePrep();
        Object.defineProperty(raw, 'environment', {
          enumerable: true,
          configurable: true,
          get() { throw new Error('getter-explodes'); },
        });
        return raw;
      },
    });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'throwing getter', 'invalid-output');
    assert.equal(result.errors[0].details.errors[0].code, 'unreadable-field');
  }
  {
    class FakeTimingReport {
      constructor() { this.samples = makeColdDeckSamples(8); }
    }
    const { drivers } = makeFakeDrivers({ runColdDeckArm: async () => new FakeTimingReport() });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'class instance', 'invalid-output');
    assert.equal(result.errors[0].phase, 'timing-abba');
    assert.equal(result.errors[0].details.errors[0].code, 'non-plain-object');
  }
  {
    const withProtoKey = JSON.parse('{"__proto__":{"polluted":true},"windowValid":true}');
    const { drivers } = makeFakeDrivers({ readOuterMeta: async () => withProtoKey });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, '__proto__ key', 'invalid-output');
    assert.equal(result.errors[0].phase, 'outer-meta');
    assert.equal(result.errors[0].details.errors[0].code, 'forbidden-key');
  }
  {
    const { drivers } = makeFakeDrivers({
      prepareWindow: async () => {
        const prep = makePrep();
        prep.tierCounts = undefined;
        return prep;
      },
    });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'undefined field', 'invalid-output');
    assert.equal(result.errors[0].details.errors[0].code, 'invalid-type');
  }
  {
    const { drivers } = makeFakeDrivers({ runOptinDual: async () => null });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'null p0', 'p0-dual-run-invalid-output');
    assert.equal(result.errors[0].phase, 'p0-dual-run');
  }
});

// ---------------------------------------------------------------------------
// 7. Per-arm output validation & binding
// ---------------------------------------------------------------------------

test('m360: timing arm samples count / forbidden threshold inputs / unexpected fields are rejected', async () => {
  {
    const { drivers } = makeFakeDrivers({ runColdDeckArm: async () => ({ samples: makeColdDeckSamples(8).slice(0, 10) }) });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'insufficient samples', 'timing-abba-insufficient-samples');
    assert.equal(result.errors[0].phase, 'timing-abba');
  }
  {
    const { drivers } = makeFakeDrivers({ runColdDeckArm: async () => ({ samples: [] }) });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'empty samples', 'timing-abba-empty-samples');
  }
  for (const forbidden of ['thresholds', 'maxLoadPct', 'requireOuterMeta', 'outerMeta', 'windowValid']) {
    const { drivers } = makeFakeDrivers({
      runColdDeckArm: async () => ({ samples: makeColdDeckSamples(8), [forbidden]: { frameMs: { target: 999, upper: 1000 } } }),
    });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, `forbidden ${forbidden}`, 'timing-abba-forbidden-input');
    assert.equal(result.errors[0].details.errors.some((e) => e.code === 'timing-abba-forbidden-input' && e.path === forbidden), true);
  }
  {
    const { drivers } = makeFakeDrivers({
      runColdDeckArm: async () => ({ samples: makeColdDeckSamples(8), extraField: 1 }),
    });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'unexpected timing field', 'timing-abba-unexpected-field');
  }
});

test('m360: cold-deck binding rejects non-ABBA order, excluded samples and over-gate timing (no threshold relaxation)', async () => {
  {
    const { drivers } = makeFakeDrivers({
      runColdDeckArm: async () => ({
        samples: makeColdDeckSamples(8, {}, (list) => {
          [list[0].arm, list[1].arm] = [list[1].arm, list[0].arm];
        }),
      }),
    });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'abba order', 'cold-deck-report-not-accepted');
    assert.equal(result.errors[0].phase, 'cold-deck-binding');
    assert.equal(result.errors[0].details.accepted, false);
    assert.ok(result.errors[0].details.problems.some((p) => p.includes('abba order mismatch')), JSON.stringify(result.errors[0].details.problems));
    assert.equal(result.phases[6].status, 'failed');
    assert.equal(result.phases[7].status, 'blocked');
  }
  {
    const { drivers } = makeFakeDrivers({
      runColdDeckArm: async () => ({
        samples: makeColdDeckSamples(8, {}, (list) => { list[3].excluded = true; }),
      }),
    });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'excluded sample', 'cold-deck-report-not-accepted');
    assert.ok(result.errors[0].details.problems.some((p) => p.startsWith('excluded-samples-present')), JSON.stringify(result.errors[0].details.problems));
  }
  {
    const { drivers } = makeFakeDrivers({
      runColdDeckArm: async () => ({ samples: makeColdDeckSamples(8, { frameMs: 30, wallToSettled: 60 }) }),
    });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'over-gate timing', 'cold-deck-report-not-accepted');
    assert.ok(result.errors[0].details.problems.some((p) => p.includes('frameMs: no-go')), JSON.stringify(result.errors[0].details.problems));
    assert.ok(result.errors[0].details.problems.some((p) => p.includes('wallToSettled: no-go')), JSON.stringify(result.errors[0].details.problems));
  }
});

test('m360: upper-edge timing is rejected without approval and accepted only with explicit approvals; conflicting approval sources reject', async () => {
  const samples = () => makeColdDeckSamples(8, { frameMs: 23, wallToSettled: 44 });
  {
    const { drivers } = makeFakeDrivers({ runColdDeckArm: async () => ({ samples: samples() }) });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'upper-edge unapproved', 'cold-deck-report-not-accepted');
    assert.ok(result.errors[0].details.problems.some((p) => p.includes('upper-edge-not-approved')), JSON.stringify(result.errors[0].details.problems));
  }
  {
    const { drivers } = makeFakeDrivers({ runColdDeckArm: async () => ({ samples: samples() }) });
    const result = await runWithDrivers(drivers, {
      approvals: {
        frameMs: { approvedBy: 'chief', decisionRef: 'DECISIONS ADR-024' },
        wallToSettled: { approvedBy: 'chief', decisionRef: 'DECISIONS ADR-024' },
      },
    });
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(result.formalPass, true, JSON.stringify(result.verdict ? result.verdict.rejectedReasons : []));
    assert.equal(result.verdict.summary.upperEdgeUsed, true);
    assert.equal(result.artifacts.coldDeckReport.intervalRuling.frameMs.zone, 'upper-edge');
    assert.equal(result.artifacts.coldDeckReport.intervalRuling.frameMs.upperEdgePass, true);
    assert.ok(result.warnings.some((w) => w.includes('upper-edge-pass')), JSON.stringify(result.warnings));
  }
  {
    const { drivers } = makeFakeDrivers({
      runColdDeckArm: async () => ({
        samples: samples(),
        approvals: { frameMs: { approvedBy: 'driver', decisionRef: 'ref' }, wallToSettled: { approvedBy: 'driver', decisionRef: 'ref' } },
      }),
    });
    const result = await runWithDrivers(drivers, {
      approvals: {
        frameMs: { approvedBy: 'chief', decisionRef: 'ref-a' },
        wallToSettled: { approvedBy: 'chief', decisionRef: 'ref-a' },
      },
    });
    assertFailClosed(result, 'approvals conflict', 'cold-deck-approvals-conflict');
    assert.equal(result.errors[0].phase, 'timing-abba');
  }
});

test('m360: P0 dual-run report validation rejects non-completed / bad schema / red runs', async () => {
  {
    const base = makeM343RunReport(makeM343FormalCompliantReport());
    const { drivers } = makeFakeDrivers({ runOptinDual: async () => ({ ...base, status: 'pending-integration', ok: false }) });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'p0 pending', 'p0-dual-run-not-completed');
    assert.equal(result.errors[0].phase, 'p0-dual-run');
    assert.equal(collectCodes(result).has('p0-dual-run-not-ok'), true);
  }
  {
    const base = makeM343RunReport(makeM343FormalCompliantReport());
    const { drivers } = makeFakeDrivers({ runOptinDual: async () => ({ ...base, schemaVersion: 'm2-optin-local-dual-run/2' }) });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'p0 schema', 'p0-dual-run-schema-unsupported');
  }
  {
    const base = makeM343RunReport(makeM343FormalCompliantReport());
    const { drivers } = makeFakeDrivers({ runOptinDual: async () => ({ ...base, ok: false }) });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'p0 red', 'p0-dual-run-not-ok');
  }
  {
    const base = makeM343RunReport(makeM343FormalCompliantReport());
    delete base.p0;
    const { drivers } = makeFakeDrivers({ runOptinDual: async () => base });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'p0 missing', 'p0-dual-run-missing-p0');
  }
});

test('m360: P0 partial-projection arm report passes the p0 phase but fails M354 assembly fail-closed', async () => {
  const partial = makeM343ReportFresh();
  assert.equal(partial.p0Projection.formalSchemaCompliant, false);
  const { drivers, calls } = makeFakeDrivers({
    runOptinDual: async () => makeM343RunReport(partial),
  });
  const result = await runWithDrivers(drivers);
  assertFailClosed(result, 'p0 partial projection', 'bundle-assembly-rejected');
  assert.equal(result.errors[0].phase, 'bundle-assembly');
  const inner = result.errors[0].details.errors;
  assert.equal(inner.some((e) => e.code === 'p0-projection-not-formal' && e.path === 'p0.p0Projection.formalSchemaCompliant'), true, JSON.stringify(inner));
  // runOptinDual was overridden without call logging; every other driver logged.
  assert.deepEqual(calls.map(([n]) => n), ['prepareWindow', 'runColdDeckArm', 'runPageErrorSweep', 'runCircuitDrill', 'readOuterMeta']);
  assert.deepEqual(phaseStatuses(result), [
    'pre-lock-prep:passed',
    'timing-abba:passed',
    'p0-dual-run:passed',
    'pageerror-sweep:passed',
    'circuit-drill:passed',
    'outer-meta:passed',
    'cold-deck-binding:passed',
    'bundle-assembly:failed',
    'producer:blocked',
    'evaluator:blocked',
  ]);
});

test('m360: pageErrors sweep rejects missing games, incomplete traces, non-zero counts and unsupported envelopes', async () => {
  {
    const traces = makePageErrorTraces().filter((t) => t.gameId !== 'random-dice');
    const { drivers } = makeFakeDrivers({ runPageErrorSweep: async () => ({ schemaVersion: 'm2-pageerror-sweep/1', traces }) });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'missing game traces', 'pageerror-sweep-incomplete');
    assert.equal(result.errors[0].phase, 'pageerror-sweep');
    assert.equal(result.errors[0].details.errors.some((e) => e.code === 'missing-game'), true);
  }
  {
    const traces = makePageErrorTraces((list) => { list[0].completedArm = false; });
    const { drivers } = makeFakeDrivers({ runPageErrorSweep: async () => ({ schemaVersion: 'm2-pageerror-sweep/1', traces }) });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'incomplete trace', 'pageerror-sweep-incomplete');
    assert.ok(Array.isArray(result.errors[0].details.missingGames));
    assert.ok(result.errors[0].details.missingGames.includes(traces[0].gameId));
  }
  {
    const traces = makePageErrorTraces((list) => { list[0].pageErrors = [{ message: 'synthetic boom' }]; });
    const { drivers } = makeFakeDrivers({ runPageErrorSweep: async () => ({ schemaVersion: 'm2-pageerror-sweep/1', traces }) });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'non-zero pageerrors', 'pageerror-sweep-not-green');
    assert.equal(result.errors[0].details.pageErrorsTotal, 1);
  }
  {
    const { drivers } = makeFakeDrivers({ runPageErrorSweep: async () => ({ schemaVersion: 'm2-dom-p0/1', traces: makePageErrorTraces() }) });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'bad envelope schema', 'pageerror-sweep-invalid');
    assert.equal(result.errors[0].details.errors[0].code, 'unsupported-schema-version');
  }
  {
    // Raw traces array (not wrapped) is accepted.
    const { drivers } = makeFakeDrivers({ runPageErrorSweep: async () => makePageErrorTraces() });
    const result = await runWithDrivers(drivers);
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(result.formalPass, true);
  }
});

test('m360: circuit drill rejects red/tampered/skipped/browser-not-run sections and incompatible schemas', async () => {
  {
    const red = makeCircuitSection();
    red.summary.ok = false;
    const { drivers } = makeFakeDrivers({ runCircuitDrill: async () => red });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'circuit red summary', 'circuit-drill-not-green');
    assert.equal(result.errors[0].phase, 'circuit-drill');
  }
  {
    const tampered = makeCircuitSection();
    tampered.checks[0].ok = false;
    const { drivers } = makeFakeDrivers({ runCircuitDrill: async () => tampered });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'circuit failed check', 'circuit-drill-not-green');
  }
  {
    const skipped = buildCircuitDrillSection(runNodeCircuitDrill({ skipProbe: true }), runWindowResetDrill(), undefined);
    assert.equal(skipped.summary.ok, false);
    const { drivers } = makeFakeDrivers({ runCircuitDrill: async () => cloneJson(skipped) });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'circuit skipped probe', 'circuit-drill-not-green');
  }
  {
    const notRun = buildCircuitDrillSection(runNodeCircuitDrill(), runWindowResetDrill(), {
      status: 'not-run',
      ok: false,
      requested: true,
      reason: 'browser not available',
    });
    assert.equal(notRun.summary.overallOk, false);
    const { drivers } = makeFakeDrivers({ runCircuitDrill: async () => cloneJson(notRun) });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'circuit browser requested not-run', 'circuit-drill-not-green');
  }
  {
    const badSchema = makeCircuitSection();
    badSchema.schemaVersion = 'circuit-drill/2';
    const { drivers } = makeFakeDrivers({ runCircuitDrill: async () => badSchema });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'circuit schema', 'circuit-drill-schema-unsupported');
  }
  {
    const flatBad = makeFlatCircuitDrill();
    delete flatBad.probeComplexity;
    const { drivers } = makeFakeDrivers({ runCircuitDrill: async () => flatBad });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'flat circuit missing field', 'circuit-drill-invalid');
    assert.equal(result.errors[0].details.errors.some((e) => e.code === 'circuit-drill-invalid' && e.path === 'probeComplexity'), true);
  }
});

// ---------------------------------------------------------------------------
// 8. outerMeta verification & same-window binding
// ---------------------------------------------------------------------------

test('m360: clean outerMeta without expectedColdSamples verifies; frozen summary; direct unit checks', () => {
  const clean = verifyWindowOuterMeta(makeValidOuterMeta());
  assert.equal(clean.ok, true, JSON.stringify(clean.errors));
  assert.equal(clean.windowValid, true);
  assert.equal(clean.exclusiveWindow, true);
  assert.equal(clean.structureOk, true);
  assert.equal(clean.expectedColdSamples, null);
  assert.deepEqual(clean.failedChecks, []);
  assert.deepEqual(clean.errors, []);
  assertDeepFrozen(clean);

  const mismatch = verifyWindowOuterMeta(makeValidOuterMeta({ sampleCounts: { 'cold-deck': 14, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 } }), { expectedColdSamples: 16 });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.errors[0].code, 'outer-meta-sample-count-mismatch');
  assertDeepFrozen(mismatch);

  const badOptions = verifyWindowOuterMeta(makeValidOuterMeta(), { expectedColdSamples: -1 });
  assert.equal(badOptions.ok, false);
  assert.equal(badOptions.errors.some((e) => e.code === 'invalid-option'), true);

  const notObject = verifyWindowOuterMeta(null);
  assert.equal(notObject.ok, false);
  assert.equal(notObject.errors[0].code, 'outer-meta-invalid-type');
  assert.deepEqual(notObject.errors[0].code, 'outer-meta-invalid-type');
  assertDeepFrozen(notObject);
});

test('m360: outerMeta window invalid (self-report true contradicted) fails outer-meta phase with structured conflicts', async () => {
  const { drivers, calls } = makeFakeDrivers({
    readOuterMeta: async () => makeValidOuterMeta({ preChromeCount: 2 }),
  });
  const result = await runWithDrivers(drivers);
  assertFailClosed(result, 'dirty window self-report true', 'outer-meta-self-report-conflict');
  assert.equal(result.errors[0].phase, 'outer-meta');
  const codes = collectCodes(result);
  assert.equal(codes.has('outer-meta-window-invalid'), true);
  assert.equal(codes.has('outer-meta-self-report-conflict'), true);
  assert.equal(result.outerMetaVerification.ok, false);
  assert.equal(result.outerMetaVerification.windowValid, false);
  assert.equal(result.outerMetaVerification.failedChecks.includes('preChromeCountZero'), true);
  // readOuterMeta was overridden without call logging; every other driver logged.
  assert.deepEqual(calls.map(([n]) => n), ['prepareWindow', 'runColdDeckArm', 'runOptinDual', 'runPageErrorSweep', 'runCircuitDrill']);
  assert.deepEqual(phaseStatuses(result), [
    'pre-lock-prep:passed',
    'timing-abba:passed',
    'p0-dual-run:passed',
    'pageerror-sweep:passed',
    'circuit-drill:passed',
    'outer-meta:failed',
    'cold-deck-binding:blocked',
    'bundle-assembly:blocked',
    'producer:blocked',
    'evaluator:blocked',
  ]);
});

test('m360: outerMeta self-reported windowValid=false (even on a clean window) is rejected as a declaration conflict', async () => {
  const { drivers } = makeFakeDrivers({
    readOuterMeta: async () => makeValidOuterMeta({ windowValid: false }),
  });
  const result = await runWithDrivers(drivers);
  assertFailClosed(result, 'windowValid false', 'outer-meta-window-declaration-conflict');
  assert.equal(result.outerMetaVerification.windowValid, true, 'recompute itself is clean');
  assert.equal(result.outerMetaVerification.ok, false, 'self-report conflict still rejects');

  const { drivers: d2 } = makeFakeDrivers({
    readOuterMeta: async () => makeValidOuterMeta({ preChromeCount: 3, windowValid: false }),
  });
  const result2 = await runWithDrivers(d2);
  assertFailClosed(result2, 'windowValid false + dirty', 'outer-meta-window-declaration-conflict');
  assert.equal(collectCodes(result2).has('outer-meta-window-invalid'), true);
});

test('m360: outerMeta exclusive-window conflicts and self-reported check-list conflicts are rejected', async () => {
  {
    const { drivers } = makeFakeDrivers({
      readOuterMeta: async () => makeValidOuterMeta({ exclusiveWindow: true, lockCreatedByWrapper: false }),
    });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'exclusive conflict', 'outer-meta-self-report-conflict');
    assert.equal(result.outerMetaVerification.exclusiveWindow, false);
    assert.equal(result.outerMetaVerification.failedChecks.includes('lockCreatedByWrapper'), true);
  }
  {
    const { drivers } = makeFakeDrivers({
      readOuterMeta: async () => makeValidOuterMeta({ exclusiveWindow: false }),
    });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'exclusive false declaration', 'outer-meta-exclusive-window-declaration-conflict');
  }
  {
    const { drivers } = makeFakeDrivers({
      readOuterMeta: async () => makeValidOuterMeta({ windowValidFailedChecks: ['preChromeCountZero'] }),
    });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'failed checks list non-empty', 'outer-meta-failed-checks-conflict');
  }
  {
    const { drivers } = makeFakeDrivers({
      readOuterMeta: async () => makeValidOuterMeta({ windowValidChecks: { preChromeCountZero: false } }),
    });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'self checks false', 'outer-meta-failed-checks-conflict');
  }
  {
    const { drivers } = makeFakeDrivers({
      readOuterMeta: async () => makeValidOuterMeta({ preChromeCount: 5, windowValidChecks: { preChromeCountZero: true } }),
    });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'self checks true contradicted', 'outer-meta-self-report-conflict');
    assert.equal(result.outerMetaVerification.failedChecks.includes('preChromeCountZero'), true);
  }
  {
    const { drivers } = makeFakeDrivers({
      readOuterMeta: async () => makeValidOuterMeta({ fatalError: 'drain failed' }),
    });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'fatalError', 'outer-meta-fatal-error');
  }
});

test('m360: outerMeta probe / load self-report conflicts and window-invalid probes fail closed', async () => {
  {
    const meta = makeValidOuterMeta();
    meta.probes = { ...meta.probes, preWindow: { pass: false, ratioValues: [1.03, 0.98, 1.04, 1.02, 1.01] } };
    const { drivers } = makeFakeDrivers({ readOuterMeta: async () => meta });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'preWindow probe fail', 'outer-meta-self-report-conflict');
    assert.equal(result.outerMetaVerification.failedChecks.includes('probesPass'), true);
    assert.equal(result.outerMetaVerification.failedChecks.includes('preWindowProbeWithin25Pct'), true);
  }
  {
    const meta = makeValidOuterMeta({ allLoadsOk: true, maxLoadPctObserved: 75 });
    const { drivers } = makeFakeDrivers({ readOuterMeta: async () => meta });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'load over threshold', 'outer-meta-self-report-conflict');
    assert.equal(result.outerMetaVerification.failedChecks.includes('allLoadsOk'), true);
  }
  {
    const meta = makeValidOuterMeta();
    meta.probes = { ...meta.probes, postWindow: { pass: true, ratioValues: [1.6, 1.7] } };
    const { drivers } = makeFakeDrivers({ readOuterMeta: async () => meta });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'postWindow drift ratio out of range');
    assert.equal(result.outerMetaVerification.failedChecks.includes('postWindowProbeWithin25Pct'), true);
  }
});

test('m360: outerMeta structure gaps and same-window sampleCounts mismatch are rejected (fail-closed same-window binding)', async () => {
  {
    const meta = makeValidOuterMeta();
    delete meta.foreignChromeMax;
    const { drivers } = makeFakeDrivers({ readOuterMeta: async () => meta });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'missing required outerMeta field', 'outer-meta-structure-invalid');
    assert.equal(result.outerMetaVerification.failedChecks.includes('foreignChromeMaxZero'), true);
  }
  {
    const { drivers } = makeFakeDrivers({
      readOuterMeta: async () => makeValidOuterMeta({ sampleCounts: { 'cold-deck': 14, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 } }),
    });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'cross-window sampleCounts', 'outer-meta-sample-count-mismatch');
    assert.equal(result.errors[0].phase, 'outer-meta');
    assert.equal(result.outerMetaVerification.expectedColdSamples, 16);
    assert.equal(result.outerMetaVerification.ok, false);
    assert.equal(result.phases[6].status, 'blocked');
  }
  {
    const { drivers } = makeFakeDrivers({
      readOuterMeta: async () => makeValidOuterMeta({ sampleCounts: { 'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 4, 'steady-battle': 32 } }),
    });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'sampleCountsMeetMinimum');
    assert.equal(result.outerMetaVerification.failedChecks.includes('sampleCountsMeetMinimum'), true);
  }
  {
    const { drivers } = makeFakeDrivers({ readOuterMeta: async () => null });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'null outerMeta', 'outer-meta-invalid-type');
    assert.equal(result.outerMetaVerification.ok, false);
  }
});

// ---------------------------------------------------------------------------
// 9. Pre-lock prep forgery & environment conflicts
// ---------------------------------------------------------------------------

test('m360: prepareWindow cannot smuggle window/threshold/arm data or unknown fields', async () => {
  for (const forbidden of ['outerMeta', 'thresholds', 'windowValid', 'coldDeck', 'p0', 'verdict', 'intervalRuling']) {
    const { drivers } = makeFakeDrivers({
      prepareWindow: async () => ({ ...makePrep(), [forbidden]: forbidden === 'thresholds' ? { frameMs: { target: 100 } } : makeValidOuterMeta() }),
    });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, `prep forbidden ${forbidden}`, 'pre-lock-prep-forbidden-field');
    assert.equal(result.errors[0].phase, 'pre-lock-prep');
    assert.equal(result.errors[0].details.errors.some((e) => e.code === 'pre-lock-prep-forbidden-field' && e.path === forbidden), true);
  }
  {
    const { drivers } = makeFakeDrivers({
      prepareWindow: async () => ({ ...makePrep(), extra: true }),
    });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'prep unexpected field', 'pre-lock-prep-unexpected-field');
  }
  {
    const prep = makePrep();
    delete prep.disclosure;
    const { drivers } = makeFakeDrivers({ prepareWindow: async () => prep });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'prep missing field', 'pre-lock-prep-missing-field');
  }
  {
    const { drivers } = makeFakeDrivers({ prepareWindow: async () => 'not-an-object' });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'prep non-object', 'pre-lock-prep-invalid-output');
  }
});

test('m360: prep environment that violates the formal env manifest fails closed at M354 assembly', async () => {
  {
    const prep = makePrep();
    prep.environment = makeEnvironment({ chrome: { version: '140.0.7339.16' } });
    const { drivers } = makeFakeDrivers({ prepareWindow: async () => prep });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'wrong chrome version', 'bundle-assembly-rejected');
    assert.equal(result.errors[0].phase, 'bundle-assembly');
    assert.ok(result.errors[0].details.errors.length > 0);
    assert.equal(result.phases[8].status, 'blocked');
  }
  {
    const prep = makePrep();
    prep.environment = makeEnvironment({ os: { platform: 'linux', arch: 'x64' } });
    const { drivers } = makeFakeDrivers({ prepareWindow: async () => prep });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'wrong os platform', 'bundle-assembly-rejected');
  }
  {
    const prep = makePrep();
    prep.disclosure = makeDisclosure({ ignoreRects: true });
    const { drivers } = makeFakeDrivers({ prepareWindow: async () => prep });
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, 'ignoreRects true smuggle', 'bundle-assembly-rejected');
  }
});

// ---------------------------------------------------------------------------
// 10. Mutation table: every green-path fixture mutation must fail closed
// ---------------------------------------------------------------------------

test('m360: 变异表——对全绿假驱动逐项注入缺陷，全部 fail-closed 且不产出 bundle/report/verdict', async () => {
  const mutations = [
    {
      label: 'prep: chrome 140 环境冲突',
      override: {
        prepareWindow: async () => ({ ...makePrep(), environment: makeEnvironment({ chrome: { version: '140.0.7339.16' } }) }),
      },
      expected: 'bundle-assembly-rejected',
    },
    {
      label: 'prep: ignoreRects=true',
      override: {
        prepareWindow: async () => ({ ...makePrep(), disclosure: makeDisclosure({ ignoreRects: true }) }),
      },
      expected: 'bundle-assembly-rejected',
    },
    {
      label: 'timing: ABBA 顺序被交换',
      override: {
        runColdDeckArm: async () => ({
          samples: makeColdDeckSamples(8, {}, (list) => { [list[0].arm, list[1].arm] = [list[1].arm, list[0].arm]; }),
        }),
      },
      expected: 'cold-deck-report-not-accepted',
    },
    {
      label: 'timing: 超硬门（frameMs 30 / wall 60）',
      override: {
        runColdDeckArm: async () => ({ samples: makeColdDeckSamples(8, { frameMs: 30, wallToSettled: 60 }) }),
      },
      expected: 'cold-deck-report-not-accepted',
    },
    {
      label: 'p0: 局部投影 formalSchemaCompliant=false',
      override: {
        runOptinDual: async () => makeM343RunReport(makeM343ReportFresh()),
      },
      expected: 'bundle-assembly-rejected',
    },
    {
      label: 'pageErrors: 缺 random-dice',
      override: {
        runPageErrorSweep: async () => ({ schemaVersion: 'm2-pageerror-sweep/1', traces: makePageErrorTraces().filter((t) => t.gameId !== 'random-dice') }),
      },
      expected: 'pageerror-sweep-incomplete',
    },
    {
      label: 'pageErrors: 非零 pageerror',
      override: {
        runPageErrorSweep: async () => ({ schemaVersion: 'm2-pageerror-sweep/1', traces: makePageErrorTraces((list) => { list[4].pageErrors = [{ message: 'x' }]; }) }),
      },
      expected: 'pageerror-sweep-not-green',
    },
    {
      label: 'circuit: summary.ok=false',
      override: {
        runCircuitDrill: async () => {
          const red = makeCircuitSection();
          red.summary.ok = false;
          return red;
        },
      },
      expected: 'circuit-drill-not-green',
    },
    {
      label: 'outerMeta: preChromeCount=2',
      override: {
        readOuterMeta: async () => makeValidOuterMeta({ preChromeCount: 2 }),
      },
      expected: 'outer-meta-self-report-conflict',
    },
    {
      label: 'outerMeta: windowValid=false',
      override: {
        readOuterMeta: async () => makeValidOuterMeta({ windowValid: false }),
      },
      expected: 'outer-meta-window-declaration-conflict',
    },
    {
      label: 'outerMeta: 跨窗 sampleCounts 14 != 16',
      override: {
        readOuterMeta: async () => makeValidOuterMeta({ sampleCounts: { 'cold-deck': 14, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 } }),
      },
      expected: 'outer-meta-sample-count-mismatch',
    },
  ];

  for (const mutation of mutations) {
    const { drivers, calls } = makeFakeDrivers(mutation.override);
    const result = await runWithDrivers(drivers);
    assertFailClosed(result, mutation.label, mutation.expected);
    assert.equal(result.state.overallPass, false, mutation.label);
    assert.ok(calls.length >= 1 && calls.length <= 6, mutation.label);
    assert.equal(result.formalPass, false, mutation.label);
  }
});

// ---------------------------------------------------------------------------
// 11. Copy / freeze discipline: driver fixtures stay untouched, result is independent
// ---------------------------------------------------------------------------

test('m360: driver-returned fixtures are snapshotted (never mutated or frozen); the frozen result holds independent copies', async () => {
  const prep = makePrep();
  const coldDeck = { samples: makeColdDeckSamples(8) };
  const p0 = makeM343RunReport(makeM343FormalCompliantReport());
  const sweep = { schemaVersion: 'm2-pageerror-sweep/1', traces: makePageErrorTraces() };
  const circuit = makeCircuitSection();
  const outerMeta = makeValidOuterMeta();
  const before = JSON.stringify({ prep, coldDeck, p0, sweep, circuit, outerMeta });
  const drivers = {
    prepareWindow: async () => prep,
    runColdDeckArm: async () => coldDeck,
    runOptinDual: async () => p0,
    runPageErrorSweep: async () => sweep,
    runCircuitDrill: async () => circuit,
    readOuterMeta: async () => outerMeta,
  };
  const result = await runWithDrivers(drivers);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.formalPass, true, JSON.stringify(result.verdict.rejectedReasons));
  assert.equal(JSON.stringify({ prep, coldDeck, p0, sweep, circuit, outerMeta }), before, '驱动返回对象不得被编排器修改');
  for (const obj of [prep, coldDeck, p0, sweep, circuit, outerMeta]) {
    assert.equal(Object.isFrozen(obj), false, '编排器不得冻结调用方/驱动持有的对象');
  }
  assertDeepFrozen(result);

  // Post-run mutations of the driver fixtures must not leak into the frozen result.
  outerMeta.preChromeCount = 9;
  circuit.summary.ok = false;
  prep.disclosure.ignoreRects = true;
  coldDeck.samples.length = 0;
  assert.equal(result.report.outerMeta.preChromeCount, 0);
  assert.equal(result.artifacts.circuitDrill.summary.ok, true);
  assert.equal(result.bundle.disclosure.ignoreRects, false);
  assert.equal(result.artifacts.coldDeckReport.keptSamples, 16);
  assert.equal(result.state.overallPass, true);
});

// ---------------------------------------------------------------------------
// 12. Sanity: the fixtures themselves are what makes the green path green
// ---------------------------------------------------------------------------

test('m360: 夹具自检——M344 buildColdDeckTimingReport / M349 buildM2PageErrorSection / M340 section 对绿色合成夹具自洽', () => {
  const coldDeck = buildColdDeckTimingReport({
    samples: makeColdDeckSamples(8),
    outerMeta: makeValidOuterMeta(),
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(coldDeck.ok, true, JSON.stringify(coldDeck.problems));
  assert.equal(coldDeck.accepted, true);
  assert.equal(coldDeck.outerMetaCheck.windowValid, true);

  const pageErrors = buildM2PageErrorSection({ schemaVersion: 'm2-pageerror-sweep/1', traces: makePageErrorTraces() });
  assert.equal(pageErrors.ok, true);
  assert.equal(pageErrors.section.allZero, true);
  assert.deepEqual(pageErrors.section.missingGames, []);

  assert.equal(BASE_CIRCUIT_SECTION.summary.ok, true);
  assert.equal(BASE_CIRCUIT_SECTION.summary.overallOk, true);
  assert.equal(BASE_CIRCUIT_SECTION.summary.browserStatus, 'not-run');

  const p0 = makeM343FormalCompliantReport();
  assert.equal(p0.ok, true);
  assert.equal(p0.p0Projection.formalSchemaCompliant, true);
  assert.deepEqual(p0.p0Projection.games, ['clash-royale', 'boxhead']);
});
