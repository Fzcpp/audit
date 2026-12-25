// M354: pure-Node toothy tests for the M2 formal measurement bundle assembler.
// No browser is launched and nothing is written under audit/reports/.
// All fixture numbers are synthetic values used only to exercise assembly /
// schema / gate / producer logic; they are NOT measured evidence.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  assembleM2FormalMeasurementBundle,
  M2_BUNDLE_ASSEMBLY,
  M2_BUNDLE_ASSEMBLY_SCHEMA_VERSION,
  M2_BUNDLE_ASSEMBLY_KIND,
  M2_ASSEMBLY_SECTION_NAMES,
  M2_ASSEMBLY_COMPANION_INPUT_NAMES,
  M2_ASSEMBLY_ROOT_KEYS,
  M2_ASSEMBLY_REQUIRED_ROOT_KEYS,
  M2_COLD_DECK_ARM_SCHEMA_VERSION,
  M2_OPTIN_P0_SCHEMA_VERSION,
  M2_CIRCUIT_DRILL_SOURCE_SCHEMA_VERSION,
} from '../../tools/m2/formal-bundle-assembly.mjs';
import {
  M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
  M2_MEASUREMENT_BUNDLE_KIND,
  normalizeM2MeasurementBundle,
  produceM2FormalGateReport,
} from '../../tools/m2/formal-gate-producer.mjs';
import {
  M2_FORMAL_GAMES,
  M2_FORMAL_PREFERRED_GAMES,
  validateM2ReportSchema,
} from '../../tools/m2/formal-gate-schema.mjs';
import { evaluateM2FormalGateReport, M2_FORMAL_REQUIRED_GATE_COUNT } from '../../tools/m2/formal-gate-evaluator.mjs';
import { buildColdDeckTimingReport, expectedColdDeckOrder } from '../../tools/m2/cold-deck-timing.mjs';
import { buildM2PageErrorSection } from '../../tools/m2/pageerror-formal.mjs';
import { buildOptInP0Section } from '../../tools/m2/optin-arm.mjs';
import {
  runNodeCircuitDrill,
  runWindowResetDrill,
  buildCircuitDrillSection,
} from '../../tools/m2/circuit-drill.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const FIXED_GENERATED_AT = '2026-12-26T00:00:00.000Z';
const NINE = [...M2_FORMAL_GAMES];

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

function hasError(result, code, path) {
  return result.errors.some((e) => (code === undefined || e.code === code)
    && (path === undefined || e.path === path));
}

function rejectionSummary(result) {
  return JSON.stringify(result.errors.map((e) => `${e.code}@${e.path}`));
}

// ---------------------------------------------------------------------------
// Fixtures (synthetic).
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

function makeColdDeckReport(options = {}) {
  const pairs = options.pairs ?? 8;
  const outerMeta = options.outerMeta ?? makeValidOuterMeta({
    sampleCounts: {
      'cold-deck': pairs * 2,
      'cold-battle': 16,
      'steady-deck': 32,
      'steady-battle': 32,
    },
  });
  const report = buildColdDeckTimingReport({
    samples: makeColdDeckSamples(pairs, options.values, options.mutateSamples),
    outerMeta,
    generatedAt: FIXED_GENERATED_AT,
    approvals: options.approvals,
  });
  return report;
}

const BASE_COLD_DECK_REPORT = makeColdDeckReport();
// BASE must be fully green (sanity guard on the fixture itself).
if (BASE_COLD_DECK_REPORT.ok !== true || BASE_COLD_DECK_REPORT.accepted !== true) {
  throw new Error(`m354 fixture invalid: ${JSON.stringify(BASE_COLD_DECK_REPORT.problems)}`);
}

function makeColdDeckSection(overrides = {}) {
  return {
    frameMs: { median: 15, p95: 18 },
    wallToSettled: { median: 30, p95: 38 },
    syncMs: 5.5,
    rowT: 23.4,
    nativeDist: {
      frameMs: { median: 18, p95: 21 },
      wallToSettled: { median: 24, p95: 29 },
      syncMs: 4.2,
      rowT: 19.8,
    },
    ...overrides,
  };
}

function makeIntervalRulingTargetPass() {
  return {
    frameMs: { zone: 'target-pass', upperEdgePass: false },
    wallToSettled: { zone: 'target-pass', upperEdgePass: false },
  };
}

function makeP0Section(overrides = {}) {
  return {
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
    ...overrides,
  };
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

const BASE_PAGE_ERRORS_RESULT = buildM2PageErrorSection({
  schemaVersion: 'm2-pageerror-sweep/1',
  traces: makePageErrorTraces(),
});
if (BASE_PAGE_ERRORS_RESULT.ok !== true) throw new Error('m354 pageErrors fixture invalid');

function makeCircuitSectionFixture() {
  return buildCircuitDrillSection(runNodeCircuitDrill(), runWindowResetDrill(), undefined);
}

const BASE_CIRCUIT_SECTION = makeCircuitSectionFixture();
if (BASE_CIRCUIT_SECTION.summary.ok !== true) throw new Error('m354 circuit fixture invalid');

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
    measured: ['synthetic test fixture only (not real evidence)'],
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

function makeBaseInput(mutator, options = {}) {
  const input = {
    outerMeta: makeValidOuterMeta(),
    generatedAt: FIXED_GENERATED_AT,
    coldDeck: cloneJson(BASE_COLD_DECK_REPORT),
    p0: makeP0Section(),
    pageErrors: cloneJson(BASE_PAGE_ERRORS_RESULT),
    circuitDrill: cloneJson(BASE_CIRCUIT_SECTION),
    environment: makeEnvironment(),
    evidenceLayers: makeEvidenceLayers(),
    disclosure: makeDisclosure(),
    tierCounts: makeTierCounts(),
  };
  if (options.canonicalColdDeck) {
    input.coldDeck = makeColdDeckSection();
    input.intervalRuling = makeIntervalRulingTargetPass();
  }
  if (typeof mutator === 'function') mutator(input);
  return input;
}

function expectedBundle() {
  return {
    schemaVersion: M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
    kind: M2_MEASUREMENT_BUNDLE_KIND,
    generatedAt: FIXED_GENERATED_AT,
    coldDeck: {
      frameMs: { median: 12, p95: 12 },
      wallToSettled: { median: 35, p95: 35 },
      syncMs: 3,
      rowT: 80,
      nativeDist: {
        frameMs: { median: 9, p95: 9 },
        wallToSettled: { median: 30, p95: 30 },
        syncMs: 3,
        rowT: 80,
      },
    },
    p0: makeP0Section(),
    pageErrors: cloneJson(BASE_PAGE_ERRORS_RESULT.section),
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
        changedSlotsCounts: [0, 100, 1000],
        probeIterations: [0, 100, 1000],
      },
    },
    env: makeEnvironment(),
    evidenceLayers: makeEvidenceLayers(),
    disclosure: makeDisclosure(),
    tierCounts: makeTierCounts(),
    intervalRuling: makeIntervalRulingTargetPass(),
  };
}

function expectReject(input, expected, label) {
  let result;
  assert.doesNotThrow(() => {
    result = assembleM2FormalMeasurementBundle(input);
  }, `${label}: 不得抛异常`);
  assert.equal(result.ok, false, `${label}: 必须 fail-closed 拒绝`);
  assert.equal(result.bundle, null, label);
  assert.equal(result.outerMeta, null, label);
  assert.ok(result.errors.length > 0, `${label}: 必须给出结构化错误`);
  if (expected && expected.code !== undefined) {
    assert.ok(
      result.errors.some((e) => e.code === expected.code && (expected.path === undefined || e.path === expected.path)),
      `${label}: 期望错误 ${expected.code}${expected.path ? ` @ ${expected.path}` : ''}，实际 ${rejectionSummary(result)}`,
    );
  }
  return result;
}

function rejectWithMutation(label, mutate, expected, options = {}) {
  return expectReject(makeBaseInput(mutate, options), expected, label);
}

// ---------------------------------------------------------------------------
// P0 fixtures built from real arm modules (M343).
// ---------------------------------------------------------------------------

function makeM343Traces(games) {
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

function makeM343Report(overrides = {}) {
  return buildOptInP0Section({
    rawTraces: makeM343Traces(overrides.games ?? ['clash-royale', 'boxhead']),
    games: overrides.games ?? ['clash-royale', 'boxhead'],
    environment: overrides.environment ?? { platform: 'win32-x64', fake: true },
    generatedAt: FIXED_GENERATED_AT,
    bundleInjection: { status: 'injected', ok: true, sha256: 'a'.repeat(64) },
  });
}

function makeM343FormalCompliantReport() {
  const report = cloneJson(makeM343Report());
  assert.equal(report.ok, true, 'M343 report fixture must be green');
  assert.equal(report.p0Projection.formalSchemaCompliant, false);
  report.p0Projection.formalSchemaCompliant = true;
  report.p0Projection.snapshot.onlyReference = 0;
  report.p0Projection.snapshot.onlyAdapted = 0;
  report.p0Projection.snapshot.onlyReferenceMeasured = true;
  report.p0Projection.snapshot.onlyAdaptedMeasured = true;
  return report;
}

// ---------------------------------------------------------------------------
// 1. Module purity & constants
// ---------------------------------------------------------------------------

test('m354: module is pure JS (no node:* imports, no disk/browser/lock access), LF-only, exports constants', () => {
  const source = fs.readFileSync(`${AUDIT_DIR}/tools/m2/formal-bundle-assembly.mjs`, 'utf8');
  assert.ok(!/\bfrom\s+['"]node:/.test(source), '不得导入 node:* 内置模块');
  assert.ok(!/\brequire\s*\(/.test(source), '不得使用 require');
  assert.ok(!/\bwriteFile|\bappendFile|\bmkdir|\bcreateWriteStream|\bchild_process|\bplaywright|\bchrome\.lock/.test(source), '不得写盘/起浏览器/碰锁');
  assert.ok(!source.includes('\r'), 'formal-bundle-assembly.mjs 必须为纯 LF');
  assert.ok(!/process\.env|process\.exit/.test(source), '不得读取环境变量或退出进程');
  assert.equal(M2_BUNDLE_ASSEMBLY_SCHEMA_VERSION, 'audit-m2-bundle-assembly/1');
  assert.equal(M2_BUNDLE_ASSEMBLY_KIND, 'audit-m2-bundle-assembly');
  assert.equal(M2_COLD_DECK_ARM_SCHEMA_VERSION, 'audit-m2-cold-deck-timing/1');
  assert.equal(M2_OPTIN_P0_SCHEMA_VERSION, 'm2-dom-p0-optin/1');
  assert.equal(M2_CIRCUIT_DRILL_SOURCE_SCHEMA_VERSION, 'circuit-drill/1');
  assert.deepEqual(M2_ASSEMBLY_SECTION_NAMES, ['coldDeck', 'p0', 'pageErrors', 'circuitDrill']);
  assert.deepEqual(M2_ASSEMBLY_COMPANION_INPUT_NAMES, ['environment', 'evidenceLayers', 'disclosure']);
  assert.ok(M2_ASSEMBLY_ROOT_KEYS.includes('outerMeta'));
  assert.ok(M2_ASSEMBLY_ROOT_KEYS.includes('tierCounts'));
  assert.ok(M2_ASSEMBLY_ROOT_KEYS.includes('intervalRuling'));
  assert.deepEqual(M2_ASSEMBLY_REQUIRED_ROOT_KEYS, [
    'outerMeta', 'coldDeck', 'p0', 'pageErrors', 'circuitDrill', 'environment', 'evidenceLayers', 'disclosure',
  ]);
  assert.ok(Object.isFrozen(M2_BUNDLE_ASSEMBLY));
  assert.equal(M2_BUNDLE_ASSEMBLY.bundleSchemaVersion, 'audit-m2-measurement-bundle/1');
  assert.equal(typeof assembleM2FormalMeasurementBundle, 'function');
});

// ---------------------------------------------------------------------------
// 2. Happy path: arms -> bundle -> producer -> evaluator 15/15
// ---------------------------------------------------------------------------

test('m354: 正常装配（M344 报告 + M340 section + M349 结果 + 正式 p0 节）产出 canonical bundle 并通过 producer/schema/evaluator 15/15', () => {
  const input = makeBaseInput();
  const snapshot = JSON.stringify(input);
  deepFreeze(input);
  const result = assembleM2FormalMeasurementBundle(input);

  assert.equal(result.ok, true, rejectionSummary(result));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.schemaVersion, 'audit-m2-bundle-assembly/1');
  assert.equal(result.bundleSchemaVersion, 'audit-m2-measurement-bundle/1');
  assert.equal(JSON.stringify(input), snapshot, '装配不得修改输入');
  assert.deepEqual(result.outerMeta, makeValidOuterMeta());

  assert.deepEqual(result.bundle, expectedBundle());
  assert.deepEqual(Object.keys(result.bundle), [
    'schemaVersion',
    'kind',
    'generatedAt',
    'coldDeck',
    'p0',
    'pageErrors',
    'circuitDrill',
    'env',
    'evidenceLayers',
    'disclosure',
    'tierCounts',
    'intervalRuling',
  ]);
  assert.equal(result.bundle.schemaVersion, 'audit-m2-measurement-bundle/1');
  assert.equal(result.bundle.kind, 'audit-m2-measurement-bundle');
  assert.equal('outerMeta' in result.bundle, false, 'outerMeta 必须由 producer 单独传入');
  assert.equal('windowValid' in result.bundle, false);
  assert.equal('exclusiveWindow' in result.bundle, false);
  assert.equal('windowValid' in result, false, '装配不得重算/输出 windowValid');

  const normalized = normalizeM2MeasurementBundle(result.bundle);
  assert.equal(normalized.ok, true, JSON.stringify(normalized.errors));

  const produced = produceM2FormalGateReport({
    outerMeta: result.outerMeta,
    bundle: result.bundle,
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(produced.ok, true, JSON.stringify(produced.errors));
  assert.equal(produced.schema.ok, true, JSON.stringify(produced.schema.errors));
  assert.equal(validateM2ReportSchema(produced.report).ok, true);
  assert.equal(produced.verdict.formalPass, true, JSON.stringify(produced.verdict.rejectedReasons));
  assert.equal(produced.verdict.summary.totalCount, M2_FORMAL_REQUIRED_GATE_COUNT);
  assert.equal(produced.verdict.summary.passedCount, M2_FORMAL_REQUIRED_GATE_COUNT);
  assert.equal(produced.verdict.gates.length, 15);
  assert.deepEqual(produced.report.coldDeck, expectedBundle().coldDeck);
  assert.deepEqual(produced.report.disclosure.tierCounts, makeTierCounts());
  assert.deepEqual(produced.report.pageErrors, BASE_PAGE_ERRORS_RESULT.section);
  assert.deepEqual(produced.report.intervalRuling, makeIntervalRulingTargetPass());
  assert.equal(evaluateM2FormalGateReport(produced.report).formalPass, true);
});

test('m354: 真 arm 输出集成（M344 buildColdDeckTimingReport + M349 buildM2PageErrorSection + M340 buildCircuitDrillSection）', () => {
  const input = makeBaseInput();
  assert.equal(input.coldDeck.schemaVersion, 'audit-m2-cold-deck-timing/1');
  assert.equal(input.circuitDrill.schemaVersion, 'circuit-drill/1');
  assert.equal(input.pageErrors.ok, true);
  const result = assembleM2FormalMeasurementBundle(input);
  assert.equal(result.ok, true, rejectionSummary(result));
  const produced = produceM2FormalGateReport({
    outerMeta: result.outerMeta,
    bundle: result.bundle,
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(produced.ok, true, JSON.stringify(produced.errors));
  assert.equal(produced.verdict.formalPass, true, JSON.stringify(produced.verdict.rejectedReasons));
});

// ---------------------------------------------------------------------------
// 3. Canonical coldDeck section + intervalRuling paths
// ---------------------------------------------------------------------------

test('m354: canonical coldDeck 节 + 显式 intervalRuling 通过；省略 intervalRuling 由 producer 推导 target-pass', () => {
  const withRuling = makeBaseInput(undefined, { canonicalColdDeck: true });
  const res = assembleM2FormalMeasurementBundle(withRuling);
  assert.equal(res.ok, true, rejectionSummary(res));
  assert.deepEqual(res.bundle.coldDeck, makeColdDeckSection());
  assert.deepEqual(res.bundle.intervalRuling, makeIntervalRulingTargetPass());
  const produced = produceM2FormalGateReport({ outerMeta: res.outerMeta, bundle: res.bundle, generatedAt: FIXED_GENERATED_AT });
  assert.equal(produced.ok, true, JSON.stringify(produced.errors));
  assert.equal(produced.verdict.formalPass, true, JSON.stringify(produced.verdict.rejectedReasons));

  const noRuling = makeBaseInput((inp) => { delete inp.intervalRuling; }, { canonicalColdDeck: true });
  const res2 = assembleM2FormalMeasurementBundle(noRuling);
  assert.equal(res2.ok, true, rejectionSummary(res2));
  assert.equal('intervalRuling' in res2.bundle, false, '不得自行填默认 ruling');
  const produced2 = produceM2FormalGateReport({ outerMeta: res2.outerMeta, bundle: res2.bundle, generatedAt: FIXED_GENERATED_AT });
  assert.equal(produced2.ok, true, JSON.stringify(produced2.errors));
  assert.deepEqual(produced2.report.intervalRuling, makeIntervalRulingTargetPass());
  assert.equal(produced2.verdict.formalPass, true, JSON.stringify(produced2.verdict.rejectedReasons));
});

test('m354: canonical coldDeck 可携带 samples（校验后原样保留）；nativeDist 可选 syncMs/rowT 校验', () => {
  const input = makeBaseInput((inp) => {
    inp.coldDeck = makeColdDeckSection({
      frameMs: { median: 15, p95: 18, samples: [12, 14, 15, 16.8, 18] },
      wallToSettled: { median: 30, p95: 38, samples: [25, 28, 30, 33.7, 38] },
    });
  }, { canonicalColdDeck: true });
  const res = assembleM2FormalMeasurementBundle(input);
  assert.equal(res.ok, true, rejectionSummary(res));
  assert.deepEqual(res.bundle.coldDeck.frameMs.samples, [12, 14, 15, 16.8, 18]);
  const produced = produceM2FormalGateReport({ outerMeta: res.outerMeta, bundle: res.bundle, generatedAt: FIXED_GENERATED_AT });
  assert.equal(produced.ok, true, JSON.stringify(produced.errors));
  assert.equal(produced.verdict.formalPass, true);
});

test('m354: M344 upper-edge 已准入报告映射 approval 并过评估；canonical 未准入 upper-edge 由 evaluator 拒绝', () => {
  const approvals = {
    frameMs: { approvedBy: 'Chief', decisionRef: 'DECISIONS.md ADR-x' },
    wallToSettled: { approvedBy: 'Chief', decisionRef: 'DECISIONS.md ADR-y' },
  };
  const upperReport = makeColdDeckReport({ values: { frameMs: 22, wallToSettled: 45 }, approvals });
  assert.equal(upperReport.ok, true, JSON.stringify(upperReport.problems));
  assert.equal(upperReport.accepted, true);
  const input = makeBaseInput((inp) => { inp.coldDeck = cloneJson(upperReport); });
  const res = assembleM2FormalMeasurementBundle(input);
  assert.equal(res.ok, true, rejectionSummary(res));
  assert.deepEqual(res.bundle.intervalRuling, {
    frameMs: { zone: 'upper-edge', upperEdgePass: true, approvedBy: 'Chief', decisionRef: 'DECISIONS.md ADR-x' },
    wallToSettled: { zone: 'upper-edge', upperEdgePass: true, approvedBy: 'Chief', decisionRef: 'DECISIONS.md ADR-y' },
  });
  const produced = produceM2FormalGateReport({ outerMeta: res.outerMeta, bundle: res.bundle, generatedAt: FIXED_GENERATED_AT });
  assert.equal(produced.ok, true, JSON.stringify(produced.errors));
  assert.equal(produced.verdict.formalPass, true, JSON.stringify(produced.verdict.rejectedReasons));
  assert.equal(produced.verdict.summary.upperEdgeUsed, true);
  assert.ok(produced.verdict.warnings.some((w) => w.includes('upper-edge-pass')));

  // canonical upper-edge without approval: assembled honestly, evaluator rejects.
  const canonicalUpper = makeBaseInput((inp) => {
    inp.coldDeck = makeColdDeckSection({
      frameMs: { median: 22, p95: 24 },
      wallToSettled: { median: 45, p95: 48 },
    });
    inp.intervalRuling = {
      frameMs: { zone: 'upper-edge', upperEdgePass: false },
      wallToSettled: { zone: 'upper-edge', upperEdgePass: false },
    };
  }, { canonicalColdDeck: true });
  const resUpper = assembleM2FormalMeasurementBundle(canonicalUpper);
  assert.equal(resUpper.ok, true, rejectionSummary(resUpper));
  assert.deepEqual(resUpper.bundle.intervalRuling, {
    frameMs: { zone: 'upper-edge', upperEdgePass: false },
    wallToSettled: { zone: 'upper-edge', upperEdgePass: false },
  });
  const prodUpper = produceM2FormalGateReport({ outerMeta: resUpper.outerMeta, bundle: resUpper.bundle, generatedAt: FIXED_GENERATED_AT });
  assert.equal(prodUpper.ok, true, JSON.stringify(prodUpper.errors));
  assert.equal(prodUpper.verdict.formalPass, false);
  assert.ok(prodUpper.verdict.rejectedReasons.some((r) => r.code === 'upper-edge-not-approved'));
});

test('m354: canonical upper-edge 显式 upperEdgePass=true + approvedBy/decisionRef 过评估；缺审批/篡改区间接拒绝', () => {
  const approved = makeBaseInput((inp) => {
    inp.coldDeck = makeColdDeckSection({
      frameMs: { median: 22, p95: 24 },
      wallToSettled: { median: 45, p95: 48 },
    });
    inp.intervalRuling = {
      frameMs: { zone: 'upper-edge', upperEdgePass: true, approvedBy: 'Chief', decisionRef: 'DECISIONS.md ADR-x' },
      wallToSettled: { zone: 'upper-edge', upperEdgePass: false },
    };
  }, { canonicalColdDeck: true });
  const res = assembleM2FormalMeasurementBundle(approved);
  assert.equal(res.ok, true, rejectionSummary(res));
  const produced = produceM2FormalGateReport({ outerMeta: res.outerMeta, bundle: res.bundle, generatedAt: FIXED_GENERATED_AT });
  assert.equal(produced.ok, true, JSON.stringify(produced.errors));
  assert.equal(produced.verdict.formalPass, false, 'wallToSettled 上沿未准入仍应拒绝');
  const wallGate = produced.verdict.gates.find((g) => g.gateId === 'cold-deck-wall-to-settled');
  assert.equal(wallGate.status, 'fail');
  assert.equal(wallGate.reason, 'upper-edge-not-approved');
  const frameGate = produced.verdict.gates.find((g) => g.gateId === 'cold-deck-frame-ms');
  assert.equal(frameGate.status, 'pass');
  assert.equal(frameGate.reason, 'upper-edge-pass');

  rejectWithMutation('upperEdgePass=true 缺 approvedBy/decisionRef', (inp) => {
    inp.intervalRuling.frameMs = { zone: 'upper-edge', upperEdgePass: true };
  }, { code: 'missing-field', path: 'intervalRuling.frameMs.approvedBy' }, { canonicalColdDeck: true });

  rejectWithMutation('target-pass 声称 upperEdgePass=true', (inp) => {
    inp.intervalRuling.frameMs = { zone: 'target-pass', upperEdgePass: true };
  }, { code: 'invalid-value', path: 'intervalRuling.frameMs.upperEdgePass' }, { canonicalColdDeck: true });

  rejectWithMutation('声明 zone 与实测分布不符（篡改 upper-edge→target-pass）', (inp) => {
    inp.coldDeck.frameMs = { median: 22, p95: 24 };
    inp.intervalRuling.frameMs = { zone: 'target-pass', upperEdgePass: false };
  }, { code: 'interval-ruling-zone-mismatch', path: 'intervalRuling.frameMs.zone' }, { canonicalColdDeck: true });
});

test('m354: 已锁 M2 区间边界（20/25/40/50，含小数）由 producer 推导并裁决，无任何放宽', () => {
  const boundaryCases = [
    [{ frameMs: { median: 20, p95: 20 }, wallToSettled: { median: 40, p95: 40 } }, 'target-pass', 'target-pass', true],
    [{ frameMs: { median: 20.0001, p95: 20.0001 }, wallToSettled: { median: 40, p95: 40 } }, 'upper-edge', 'target-pass', false],
    [{ frameMs: { median: 25, p95: 25 }, wallToSettled: { median: 50, p95: 50 } }, 'upper-edge', 'upper-edge', false],
    [{ frameMs: { median: 25.0001, p95: 25.0001 }, wallToSettled: { median: 50, p95: 50 } }, 'no-go', 'upper-edge', false],
    [{ frameMs: { median: 20, p95: 20 }, wallToSettled: { median: 50.0001, p95: 50.0001 } }, 'target-pass', 'no-go', false],
  ];
  for (const [dist, frameZone, wallZone, shouldPass] of boundaryCases) {
    const input = makeBaseInput((inp) => {
      inp.coldDeck = makeColdDeckSection({ frameMs: dist.frameMs, wallToSettled: dist.wallToSettled });
      delete inp.intervalRuling;
    }, { canonicalColdDeck: true });
    const res = assembleM2FormalMeasurementBundle(input);
    assert.equal(res.ok, true, rejectionSummary(res));
    assert.equal('intervalRuling' in res.bundle, false, '省略 ruling 时不得自行填默认值');
    const prod = produceM2FormalGateReport({ outerMeta: res.outerMeta, bundle: res.bundle, generatedAt: FIXED_GENERATED_AT });
    assert.equal(prod.ok, true, JSON.stringify(prod.errors));
    assert.equal(prod.report.intervalRuling.frameMs.zone, frameZone);
    assert.equal(prod.report.intervalRuling.wallToSettled.zone, wallZone);
    assert.equal(prod.report.intervalRuling.frameMs.upperEdgePass, false);
    assert.equal(prod.report.intervalRuling.wallToSettled.upperEdgePass, false);
    assert.equal(prod.verdict.formalPass, shouldPass, `${frameZone}/${wallZone}: ${JSON.stringify(prod.verdict.rejectedReasons)}`);
  }
});

// ---------------------------------------------------------------------------
// 4. Honest red measurements pass assembly, evaluator rejects (no gate washing)
// ---------------------------------------------------------------------------

test('m354: M344 报告超硬门（no-go）照实装配，producer 产出诚实报告但 evaluator REJECT（阈值不放宽）', () => {
  const noGo = makeColdDeckReport({ values: { frameMs: 26, wallToSettled: 60 } });
  assert.equal(noGo.ok, false);
  assert.equal(noGo.accepted, false);
  assert.ok(noGo.problems.length > 0);
  const input = makeBaseInput((inp) => { inp.coldDeck = cloneJson(noGo); });
  const res = assembleM2FormalMeasurementBundle(input);
  assert.equal(res.ok, true, rejectionSummary(res));
  assert.equal(res.bundle.coldDeck.frameMs.median, 26);
  assert.equal(res.bundle.coldDeck.wallToSettled.median, 60);
  assert.deepEqual(res.bundle.intervalRuling, {
    frameMs: { zone: 'no-go', upperEdgePass: false },
    wallToSettled: { zone: 'no-go', upperEdgePass: false },
  });
  const produced = produceM2FormalGateReport({ outerMeta: res.outerMeta, bundle: res.bundle, generatedAt: FIXED_GENERATED_AT });
  assert.equal(produced.ok, true, JSON.stringify(produced.errors));
  assert.equal(produced.schema.ok, true, JSON.stringify(produced.schema.errors));
  assert.equal(produced.verdict.formalPass, false);
  assert.ok(produced.verdict.rejectedReasons.some((r) => r.code === 'interval-no-go'));
  assert.deepEqual(produced.verdict.thresholds, {
    frameMs: { target: 20, upper: 25 },
    wallToSettled: { target: 40, upper: 50 },
  });
  const frameGate = produced.verdict.gates.find((g) => g.gateId === 'cold-deck-frame-ms');
  assert.equal(frameGate.status, 'fail');
  assert.equal(frameGate.reason, 'threshold-exceeded');
});

test('m354: p0 红项（passed<compared / onlyReference / truncated）照实装配，evaluator 拒绝', () => {
  const redSnapshot = makeBaseInput((inp) => {
    inp.p0 = makeP0Section({ snapshot: { ignoreRects: false, compared: 34, passed: 33, onlyReference: 0, onlyAdapted: 0, truncated: 0 } });
  });
  const res = assembleM2FormalMeasurementBundle(redSnapshot);
  assert.equal(res.ok, true, rejectionSummary(res));
  const prod = produceM2FormalGateReport({ outerMeta: res.outerMeta, bundle: res.bundle, generatedAt: FIXED_GENERATED_AT });
  assert.equal(prod.ok, true, JSON.stringify(prod.errors));
  assert.equal(prod.verdict.formalPass, false);
  const gate = prod.verdict.gates.find((g) => g.gateId === 'p0-snapshot');
  assert.equal(gate.status, 'fail');
  assert.equal(gate.reason, 'mismatch');
  assert.ok(prod.verdict.rejectedReasons.some((r) => r.code === 'p0-not-full-pass'));

  const withOnly = makeBaseInput((inp) => {
    inp.p0.snapshot.onlyReference = 1;
  });
  const resOnly = assembleM2FormalMeasurementBundle(withOnly);
  assert.equal(resOnly.ok, true, rejectionSummary(resOnly));
  const prodOnly = produceM2FormalGateReport({ outerMeta: resOnly.outerMeta, bundle: resOnly.bundle, generatedAt: FIXED_GENERATED_AT });
  assert.equal(prodOnly.verdict.formalPass, false);
  assert.equal(prodOnly.verdict.gates.find((g) => g.gateId === 'p0-snapshot').reason, 'only-reference');

  const truncated = makeBaseInput((inp) => {
    inp.p0.snapshot.truncated = 1;
    inp.p0.events.truncated = 1;
  });
  const resTrunc = assembleM2FormalMeasurementBundle(truncated);
  assert.equal(resTrunc.ok, true, rejectionSummary(resTrunc));
  const prodTrunc = produceM2FormalGateReport({ outerMeta: resTrunc.outerMeta, bundle: resTrunc.bundle, generatedAt: FIXED_GENERATED_AT });
  assert.equal(prodTrunc.verdict.formalPass, false);
  assert.equal(prodTrunc.verdict.gates.find((g) => g.gateId === 'p0-snapshot').reason, 'truncated');
  assert.equal(prodTrunc.verdict.gates.find((g) => g.gateId === 'p0-events').reason, 'truncated');

  const redEvents = makeBaseInput((inp) => {
    inp.p0.events = { compared: 28, passed: 27, truncated: 0 };
  });
  const resEv = assembleM2FormalMeasurementBundle(redEvents);
  assert.equal(resEv.ok, true, rejectionSummary(resEv));
  const prodEv = produceM2FormalGateReport({ outerMeta: resEv.outerMeta, bundle: resEv.bundle, generatedAt: FIXED_GENERATED_AT });
  assert.equal(prodEv.verdict.formalPass, false);
  assert.equal(prodEv.verdict.gates.find((g) => g.gateId === 'p0-events').reason, 'mismatch');
});

test('m354: pageErrors 红计数（非零）照实装配，evaluator REJECT；不伪造全零', () => {
  const red = makeBaseInput((inp) => {
    inp.pageErrors = { ok: true, section: cloneJson(BASE_PAGE_ERRORS_RESULT.section), errors: [], warnings: [] };
    redMutate(inp.pageErrors.section);
  });
  function redMutate(section) {
    section.perGame[0].pageErrors = 2;
    section.pageErrorsTotal = 2;
    section.allZero = false;
  }
  const res = assembleM2FormalMeasurementBundle(red);
  assert.equal(res.ok, true, rejectionSummary(res));
  assert.equal(res.bundle.pageErrors.pageErrorsTotal, 2);
  assert.equal(res.bundle.pageErrors.allZero, false);
  const prod = produceM2FormalGateReport({ outerMeta: res.outerMeta, bundle: res.bundle, generatedAt: FIXED_GENERATED_AT });
  assert.equal(prod.ok, true, JSON.stringify(prod.errors));
  assert.equal(prod.verdict.formalPass, false);
  const gate = prod.verdict.gates.find((g) => g.gateId === 'page-errors-sweep');
  assert.equal(gate.status, 'fail');
  assert.equal(gate.reason, 'nonzero');
  assert.ok(prod.verdict.rejectedReasons.some((r) => r.code === 'page-errors-not-green'));
});

test('m354: 扁平 circuitDrill 红项（pin 后 IR 重试非 0）照实装配，evaluator 拒绝', () => {
  const redFlat = makeBaseInput((inp) => {
    inp.circuitDrill = makeFlatCircuitDrill({ irAttemptsWhilePinned: 2 });
  });
  const res = assembleM2FormalMeasurementBundle(redFlat);
  assert.equal(res.ok, true, rejectionSummary(res));
  assert.equal(res.bundle.circuitDrill.irAttemptsWhilePinned, 2);
  const prod = produceM2FormalGateReport({ outerMeta: res.outerMeta, bundle: res.bundle, generatedAt: FIXED_GENERATED_AT });
  assert.equal(prod.ok, true, JSON.stringify(prod.errors));
  assert.equal(prod.verdict.formalPass, false);
  const gate = prod.verdict.gates.find((g) => g.gateId === 'circuit-ir-retry-zero');
  assert.equal(gate.status, 'fail');
  assert.equal(gate.reason, 'nonzero');
  assert.ok(prod.verdict.rejectedReasons.some((r) => r.code === 'circuit-drill-failed'));
});

// ---------------------------------------------------------------------------
// 5. M343 P0 report: partial projection rejected; formal-compliant reported accepted; tamper rejected
// ---------------------------------------------------------------------------

test('m354: M343 buildOptInP0Section 局部投影（formalSchemaCompliant=false，onlyReference/onlyAdapted=null）拒绝，绝不填默认 0', () => {
  const report = makeM343Report();
  assert.equal(report.ok, true);
  assert.equal(report.p0Projection.formalSchemaCompliant, false);
  assert.equal(report.p0Projection.snapshot.onlyReference, null);
  assert.equal(report.p0Projection.snapshot.onlyAdapted, null);
  const res = rejectWithMutation('M343 局部投影', (inp) => { inp.p0 = cloneJson(report); }, {
    code: 'p0-projection-not-formal',
    path: 'p0.p0Projection.formalSchemaCompliant',
  });
  assert.ok(hasError(res, 'p0-only-reference-unmeasured', 'p0.p0Projection.snapshot.onlyReference'), rejectionSummary(res));
  assert.ok(hasError(res, 'p0-only-reference-unmeasured', 'p0.p0Projection.snapshot.onlyAdapted'), rejectionSummary(res));
  assert.equal(res.bundle, null);

  // M343 env platform (linux-x64) conflicts with formal win32 environment: rejected as conflict.
  const linuxReport = makeM343Report({ environment: { platform: 'linux-x64', fake: true } });
  const resLinux = rejectWithMutation('M343 linux 环境', (inp) => { inp.p0 = cloneJson(linuxReport); }, {
    code: 'environment-conflict',
    path: 'p0.environment.platform',
  });
  assert.ok(hasError(resLinux, 'p0-projection-not-formal'), rejectionSummary(resLinux));
});

test('m354: M343 正式兼容投影（formalSchemaCompliant=true + onlyReference/Adapted 实测 0）可装配并通过 producer/evaluator', () => {
  const report = makeM343FormalCompliantReport();
  const input = makeBaseInput((inp) => { inp.p0 = report; });
  const res = assembleM2FormalMeasurementBundle(input);
  assert.equal(res.ok, true, rejectionSummary(res));
  assert.deepEqual(res.bundle.p0, {
    games: ['clash-royale', 'boxhead'],
    snapshot: { ignoreRects: false, compared: 2, passed: 2, onlyReference: 0, onlyAdapted: 0, truncated: 0 },
    events: { compared: 2, passed: 2, truncated: 0 },
  });
  const prod = produceM2FormalGateReport({ outerMeta: res.outerMeta, bundle: res.bundle, generatedAt: FIXED_GENERATED_AT });
  assert.equal(prod.ok, true, JSON.stringify(prod.errors));
  assert.equal(prod.verdict.formalPass, true, JSON.stringify(prod.verdict.rejectedReasons));
});

test('m354: M343 报告自报门值/跨臂游戏集/pageErrors 矛盾拒绝（ok=false、passed 篡改、games 不一致、跨臂 pageErrors 不一致）', () => {
  rejectWithMutation('M343 ok=false（红项）', (inp) => {
    inp.p0 = makeM343FormalCompliantReport();
    inp.p0.ok = false;
  }, { code: 'p0-arm-not-ok', path: 'p0.ok' });

  rejectWithMutation('M343 顶层 games 与 p0Projection.games 不一致', (inp) => {
    inp.p0 = makeM343FormalCompliantReport();
    inp.p0.games = ['boxhead', 'clash-royale'];
  }, { code: 'cross-arm-game-set-mismatch', path: 'p0.games' });

  rejectWithMutation('M343 onlyReference 回到 null', (inp) => {
    inp.p0 = makeM343FormalCompliantReport();
    inp.p0.p0Projection.snapshot.onlyReference = null;
  }, { code: 'p0-only-reference-unmeasured', path: 'p0.p0Projection.snapshot.onlyReference' });

  rejectWithMutation('M343 onlyReferenceMeasured=false', (inp) => {
    inp.p0 = makeM343FormalCompliantReport();
    inp.p0.p0Projection.snapshot.onlyReferenceMeasured = false;
  }, { code: 'p0-only-reference-unmeasured', path: 'p0.p0Projection.snapshot.onlyReferenceMeasured' });

  rejectWithMutation('M343 snapshot.passed < compared（自报 ok 矛盾）', (inp) => {
    inp.p0 = makeM343FormalCompliantReport();
    inp.p0.p0Projection.snapshot.passed = 1;
  }, { code: 'p0-claim-mismatch', path: 'p0.p0Projection.snapshot.passed' });

  rejectWithMutation('M343 events.passed < compared（自报 ok 矛盾）', (inp) => {
    inp.p0 = makeM343FormalCompliantReport();
    inp.p0.p0Projection.events.passed = 1;
  }, { code: 'p0-claim-mismatch', path: 'p0.p0Projection.events.passed' });

  rejectWithMutation('M343 stats.allP0Passed=false 与 ok=true 矛盾', (inp) => {
    inp.p0 = makeM343FormalCompliantReport();
    inp.p0.stats.allP0Passed = false;
  }, { code: 'p0-claim-mismatch', path: 'p0.stats.allP0Passed' });

  rejectWithMutation('M343 跨臂 pageErrors 矛盾（p0 声称 1，正式节为 0）', (inp) => {
    inp.p0 = makeM343FormalCompliantReport();
    inp.p0.p0Projection.pageErrors.perGame[0].pageErrors = 1;
    inp.p0.p0Projection.pageErrors.pageErrorsTotal = 1;
  }, { code: 'cross-arm-page-errors-mismatch', path: 'p0.p0Projection.pageErrors.perGame[0].pageErrors' });

  rejectWithMutation('M343 ignoreRects=true 篡改', (inp) => {
    inp.p0 = makeM343FormalCompliantReport();
    inp.p0.p0Projection.snapshot.ignoreRects = true;
  }, { code: 'p0-ignore-rects-conflict', path: 'p0.p0Projection.snapshot.ignoreRects' });

  rejectWithMutation('M343 p0Projection.games 缺首选游戏 boxhead', (inp) => {
    inp.p0 = makeM343FormalCompliantReport();
    inp.p0.p0Projection.games = ['clash-royale'];
  }, { code: 'missing-field', path: 'p0.p0Projection.games' });

  rejectWithMutation('M343 schemaVersion 不支持', (inp) => {
    inp.p0 = makeM343FormalCompliantReport();
    inp.p0.schemaVersion = 'm2-dom-p0-optin/2';
  }, { code: 'p0-schema-unsupported', path: 'p0.schemaVersion' });
});

// ---------------------------------------------------------------------------
// 6. coldDeck M344 arm report rejections & tampering
// ---------------------------------------------------------------------------

test('m354: M344 报告剔除样本/ABBA/native 不足/outerMeta 缺失/跨窗不匹配一律拒绝', () => {
  rejectWithMutation('M344 excludedCount>0', (inp) => {
    inp.coldDeck.excludedCount = 1;
    inp.coldDeck.excludedSamples = [{ index: 0, reasons: ['loadPct>=60'] }];
    inp.coldDeck.keptSamples = 15;
  }, { code: 'cold-deck-arm-incomplete', path: 'coldDeck.excludedCount' });

  rejectWithMutation('M344 excludedSamples 非空且 keptSamples=totalRecordsInput', (inp) => {
    inp.coldDeck.excludedSamples = [{ index: 0, reasons: ['loadPct>=60'] }];
  }, { code: 'cold-deck-arm-incomplete', path: 'coldDeck.excludedSamples' });

  rejectWithMutation('M344 abba.ok=false', (inp) => {
    inp.coldDeck.abba.ok = false;
  }, { code: 'cold-deck-abba-invalid', path: 'coldDeck.abba.ok' });

  rejectWithMutation('M344 abba.orderOk=false', (inp) => {
    inp.coldDeck.abba.orderOk = false;
  }, { code: 'cold-deck-abba-invalid', path: 'coldDeck.abba.orderOk' });

  rejectWithMutation('M344 nativeCheck.ok=false', (inp) => {
    inp.coldDeck.nativeCheck.ok = false;
  }, { code: 'cold-deck-native-insufficient', path: 'coldDeck.nativeCheck.ok' });

  rejectWithMutation('M344 arms.audit.n 少于 8', (inp) => {
    const small = cloneJson(makeColdDeckReport({ pairs: 4 }));
    // 4 pairs (8 samples total) => arms n=4 < 8 and nativeCheck.ok=false
    inp.coldDeck = small;
    inp.outerMeta = makeValidOuterMeta({ sampleCounts: { 'cold-deck': 8, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 } });
  }, { code: 'cold-deck-arm-incomplete', path: 'coldDeck.arms.audit.n' });

  rejectWithMutation('M344 outerMetaCheck=null（未消费干净窗 outerMeta）', (inp) => {
    const noMeta = buildColdDeckTimingReport({
      samples: makeColdDeckSamples(),
      requireOuterMeta: false,
      generatedAt: FIXED_GENERATED_AT,
    });
    assert.equal(noMeta.outerMetaCheck, null);
    inp.coldDeck = cloneJson(noMeta);
  }, { code: 'cold-deck-outer-meta-missing', path: 'coldDeck.outerMetaCheck' });

  rejectWithMutation('M344 报告与所传 outerMeta 非同一窗（outerMetaCheck 与现场复核矛盾）', (inp) => {
    const dirty = makeValidOuterMeta();
    delete dirty.windowValid;
    delete dirty.windowValidFailedChecks;
    dirty.maxLoadPctObserved = 70;
    dirty.allLoadsOk = false;
    inp.outerMeta = dirty;
  }, { code: 'cross-arm-window-mismatch', path: 'coldDeck.outerMetaCheck.windowValid' });

  rejectWithMutation('M344 keptSamples 与 outerMeta.sampleCounts cold-deck 不一致', (inp) => {
    inp.outerMeta.sampleCounts['cold-deck'] = 15;
  }, { code: 'cross-arm-window-mismatch', path: 'coldDeck.keptSamples' });

  rejectWithMutation('M344 outerMetaCheck.missingFields 非空', (inp) => {
    inp.coldDeck.outerMetaCheck.missingFields = ['preLockProbeRequired'];
  }, { code: 'cold-deck-outer-meta-invalid', path: 'coldDeck.outerMetaCheck.missingFields' });

  rejectWithMutation('M344 outerMetaCheck.windowValid=false 与现场复核 true 矛盾', (inp) => {
    inp.coldDeck.outerMetaCheck.windowValid = false;
  }, { code: 'cross-arm-window-mismatch', path: 'coldDeck.outerMetaCheck.windowValid' });

  rejectWithMutation('M344 schemaVersion 不支持', (inp) => {
    inp.coldDeck.schemaVersion = 'audit-m2-cold-deck-timing/2';
  }, { code: 'cold-deck-schema-unsupported', path: 'coldDeck.schemaVersion' });

  rejectWithMutation('M344 block 非 cold-deck', (inp) => {
    inp.coldDeck.block = 'cold-battle';
  }, { code: 'cold-deck-invalid', path: 'coldDeck.block' });

  rejectWithMutation('M344 缺 arms', (inp) => {
    delete inp.coldDeck.arms;
  }, { code: 'missing-field', path: 'coldDeck.arms' });

  rejectWithMutation('臂报告 + 顶层 intervalRuling 重复来源', (inp) => {
    inp.intervalRuling = makeIntervalRulingTargetPass();
  }, { code: 'duplicate-input', path: 'intervalRuling' });
});

test('m354: M344 门值篡改（zone/stats/threshold/upperEdgePass/accepted/ok）一律拒绝', () => {
  rejectWithMutation('篡改 intervalRuling.frameMs.zone target-pass→no-go', (inp) => {
    inp.coldDeck.intervalRuling.frameMs.zone = 'no-go';
  }, { code: 'interval-ruling-zone-mismatch', path: 'coldDeck.intervalRuling.frameMs.zone' });

  rejectWithMutation('篡改 intervalRuling.frameMs.median', (inp) => {
    inp.coldDeck.intervalRuling.frameMs.median = 19;
  }, { code: 'interval-ruling-stats-mismatch', path: 'coldDeck.intervalRuling.frameMs.median' });

  rejectWithMutation('篡改 intervalRuling.frameMs.worst', (inp) => {
    inp.coldDeck.intervalRuling.frameMs.worst = 19;
  }, { code: 'interval-ruling-stats-mismatch', path: 'coldDeck.intervalRuling.frameMs.worst' });

  rejectWithMutation('篡改锁定阈值 target=99', (inp) => {
    inp.coldDeck.intervalRuling.frameMs.target = 99;
    inp.coldDeck.intervalRuling.thresholds.frameMs.target = 99;
  }, { code: 'interval-ruling-threshold-mismatch', path: 'coldDeck.intervalRuling.thresholds.frameMs' });

  rejectWithMutation('篡改 clampedThresholdKeys 非空', (inp) => {
    inp.coldDeck.intervalRuling.clampedThresholdKeys = ['frameMs'];
  }, { code: 'interval-ruling-threshold-mismatch', path: 'coldDeck.intervalRuling.clampedThresholdKeys' });

  rejectWithMutation('target-pass 篡改 upperEdgePass=true', (inp) => {
    inp.coldDeck.intervalRuling.frameMs.upperEdgePass = true;
    inp.coldDeck.intervalRuling.frameMs.approvedBy = 'Chief';
    inp.coldDeck.intervalRuling.frameMs.decisionRef = 'DECISIONS.md ADR-x';
  }, { code: 'interval-ruling-claim-mismatch', path: 'coldDeck.intervalRuling.frameMs.upperEdgePass' });

  rejectWithMutation('target-pass 篡改 accepted=false', (inp) => {
    inp.coldDeck.intervalRuling.frameMs.accepted = false;
  }, { code: 'interval-ruling-claim-mismatch', path: 'coldDeck.intervalRuling.frameMs.accepted' });

  rejectWithMutation('intervalRuling.accepted 篡改 false', (inp) => {
    inp.coldDeck.intervalRuling.accepted = false;
    inp.coldDeck.intervalRuling.problems = ['tampered'];
    inp.coldDeck.accepted = false;
    inp.coldDeck.ok = false;
    inp.coldDeck.problems = ['tampered'];
  }, { code: 'interval-ruling-claim-mismatch', path: 'coldDeck.intervalRuling.accepted' });

  rejectWithMutation('ok=true 但 problems 非空', (inp) => {
    inp.coldDeck.problems = ['fabricated problem'];
  }, { code: 'cold-deck-claim-mismatch', path: 'coldDeck.ok' });

  rejectWithMutation('ok=false 但 problems 为空', (inp) => {
    inp.coldDeck.ok = false;
    inp.coldDeck.accepted = false;
  }, { code: 'cold-deck-claim-mismatch', path: 'coldDeck.ok' });

  rejectWithMutation('accepted=true 与 ok=false 矛盾', (inp) => {
    inp.coldDeck.ok = false;
    inp.coldDeck.problems = ['x'];
  }, { code: 'cold-deck-claim-mismatch', path: 'coldDeck.accepted' });

  rejectWithMutation('篡改 arms.audit.frameMs.worst 与 median/p95 矛盾', (inp) => {
    inp.coldDeck.arms.audit.frameMs.worst = 11;
  }, { code: 'invalid-value', path: 'coldDeck.arms.audit.frameMs.worst' });

  rejectWithMutation('篡改 arms.audit.frameMs 乱序 median>p95', (inp) => {
    inp.coldDeck.arms.audit.frameMs.median = 20;
    inp.coldDeck.arms.audit.frameMs.p95 = 10;
  }, { code: 'invalid-order', path: 'coldDeck.arms.audit.frameMs' });

  rejectWithMutation('篡改 nativeCheck.requiredNative', (inp) => {
    inp.coldDeck.nativeCheck.requiredNative = 1;
  }, { code: 'cold-deck-native-insufficient', path: 'coldDeck.nativeCheck.requiredNative' });
});

// ---------------------------------------------------------------------------
// 7. Canonical coldDeck malformed / boundaries
// ---------------------------------------------------------------------------

test('m354: canonical coldDeck 节畸形/边界/类型错误/snake_case 拒绝', () => {
  const canon = (mut) => (inp) => {
    inp.coldDeck = makeColdDeckSection();
    delete inp.tierCounts;
    mut(inp);
  };
  const cases = [
    ['coldDeck 非对象', (inp) => { inp.coldDeck = 'cold'; }, { code: 'invalid-type', path: 'coldDeck' }],
    ['缺 frameMs', (inp) => { delete inp.coldDeck.frameMs; }, { code: 'missing-field', path: 'coldDeck.frameMs' }],
    ['缺 wallToSettled', (inp) => { delete inp.coldDeck.wallToSettled; }, { code: 'missing-field', path: 'coldDeck.wallToSettled' }],
    ['frameMs.median 缺失', (inp) => { delete inp.coldDeck.frameMs.median; }, { code: 'missing-field', path: 'coldDeck.frameMs.median' }],
    ['frameMs.median 字符串', (inp) => { inp.coldDeck.frameMs.median = '15'; }, { code: 'invalid-type', path: 'coldDeck.frameMs.median' }],
    ['frameMs.median 负值', (inp) => { inp.coldDeck.frameMs.median = -1; }, { code: 'invalid-value', path: 'coldDeck.frameMs.median' }],
    ['frameMs 乱序', (inp) => { inp.coldDeck.frameMs.median = 20; inp.coldDeck.frameMs.p95 = 10; }, { code: 'invalid-order', path: 'coldDeck.frameMs' }],
    ['syncMs 字符串', (inp) => { inp.coldDeck.syncMs = '5'; }, { code: 'invalid-type', path: 'coldDeck.syncMs' }],
    ['rowT 负值', (inp) => { inp.coldDeck.rowT = -0.1; }, { code: 'invalid-value', path: 'coldDeck.rowT' }],
    ['缺 nativeDist', (inp) => { delete inp.coldDeck.nativeDist; }, { code: 'missing-field', path: 'coldDeck.nativeDist' }],
    ['nativeDist 缺 wallToSettled', (inp) => { delete inp.coldDeck.nativeDist.wallToSettled; }, { code: 'missing-field', path: 'coldDeck.nativeDist.wallToSettled' }],
    ['nativeDist.syncMs 负值', (inp) => { inp.coldDeck.nativeDist.syncMs = -2; }, { code: 'invalid-value', path: 'coldDeck.nativeDist.syncMs' }],
    ['samples 空数组', (inp) => { inp.coldDeck.frameMs.samples = []; }, { code: 'invalid-value', path: 'coldDeck.frameMs.samples' }],
    ['samples 含字符串', (inp) => { inp.coldDeck.frameMs.samples = [1, '2']; }, { code: 'invalid-type', path: 'coldDeck.frameMs.samples[1]' }],
    ['samples 含负值', (inp) => { inp.coldDeck.frameMs.samples = [1, -2]; }, { code: 'invalid-type', path: 'coldDeck.frameMs.samples[1]' }],
    ['schemaVersion 出现在 canonical 节（走臂报告分支被拒）', (inp) => { inp.coldDeck.schemaVersion = 'x'; }, { code: 'cold-deck-schema-unsupported', path: 'coldDeck.schemaVersion' }],
  ];
  for (const [label, mutate, expected] of cases) {
    rejectWithMutation(label, canon(mutate), expected);
  }
  rejectWithMutation('canonical frame_ms snake_case', (inp) => {
    inp.coldDeck = { ...makeColdDeckSection(), frame_ms: { median: 15, p95: 18 } };
  }, { code: 'snake-case-alias', path: 'coldDeck.frame_ms' });
  rejectWithMutation('canonical native_dist snake_case', (inp) => {
    inp.coldDeck = makeColdDeckSection();
    inp.coldDeck.native_dist = inp.coldDeck.nativeDist;
    delete inp.coldDeck.nativeDist;
  }, { code: 'snake-case-alias', path: 'coldDeck.native_dist' });
  rejectWithMutation('canonical 未知字段', (inp) => {
    inp.coldDeck = makeColdDeckSection();
    inp.coldDeck.extra = 1;
  }, { code: 'unexpected-field', path: 'coldDeck.extra' });
});

test('m354: intervalRuling 畸形（缺指标/坏 zone/缺旗标/非布尔/未知字段/snake）拒绝', () => {
  const opts = { canonicalColdDeck: true };
  const cases = [
    ['intervalRuling 非对象', (inp) => { inp.intervalRuling = []; }, { code: 'invalid-type', path: 'intervalRuling' }],
    ['缺 wallToSettled', (inp) => { delete inp.intervalRuling.wallToSettled; }, { code: 'missing-field', path: 'intervalRuling.wallToSettled' }],
    ['zone 非法', (inp) => { inp.intervalRuling.frameMs.zone = 'pass'; }, { code: 'invalid-value', path: 'intervalRuling.frameMs.zone' }],
    ['upperEdgePass 非布尔', (inp) => { inp.intervalRuling.frameMs.upperEdgePass = 'false'; }, { code: 'invalid-type', path: 'intervalRuling.frameMs.upperEdgePass' }],
    ['缺 upperEdgePass', (inp) => { delete inp.intervalRuling.frameMs.upperEdgePass; }, { code: 'missing-field', path: 'intervalRuling.frameMs.upperEdgePass' }],
    ['approvedBy 空白', (inp) => { inp.intervalRuling.frameMs.approvedBy = '  '; }, { code: 'invalid-type', path: 'intervalRuling.frameMs.approvedBy' }],
    ['未知字段', (inp) => { inp.intervalRuling.frameMs.extra = 1; }, { code: 'unexpected-field', path: 'intervalRuling.frameMs.extra' }],
    ['snake upper_edge_pass', (inp) => { inp.intervalRuling.frameMs.upper_edge_pass = false; }, { code: 'snake-case-alias', path: 'intervalRuling.frameMs.upper_edge_pass' }],
  ];
  for (const [label, mutate, expected] of cases) {
    rejectWithMutation(label, mutate, expected, opts);
  }
});

// ---------------------------------------------------------------------------
// 8. p0 canonical section malformed / red
// ---------------------------------------------------------------------------

test('m354: p0 正式节缺失/畸形/类型错误/snake/重复拒绝', () => {
  const cases = [
    ['p0 非对象', (inp) => { inp.p0 = []; }, { code: 'invalid-type', path: 'p0' }],
    ['缺 games', (inp) => { delete inp.p0.games; }, { code: 'missing-field', path: 'p0.games' }],
    ['games 非数组', (inp) => { inp.p0.games = 'clash-royale'; }, { code: 'invalid-type', path: 'p0.games' }],
    ['games 空数组', (inp) => { inp.p0.games = []; }, { code: 'invalid-value', path: 'p0.games' }],
    ['games 未知游戏', (inp) => { inp.p0.games = ['clash-royale', 'boxhead', 'switch-lab']; }, { code: 'invalid-value', path: 'p0.games[2]' }],
    ['games 重复', (inp) => { inp.p0.games = ['clash-royale', 'boxhead', 'boxhead']; }, { code: 'duplicate-value', path: 'p0.games[2]' }],
    ['games 含空串', (inp) => { inp.p0.games = ['clash-royale', 'boxhead', '']; }, { code: 'invalid-type', path: 'p0.games[2]' }],
    ['games 缺首选游戏 boxhead', (inp) => { inp.p0.games = ['clash-royale']; }, { code: 'missing-field', path: 'p0.games' }],
    ['缺 snapshot', (inp) => { delete inp.p0.snapshot; }, { code: 'missing-field', path: 'p0.snapshot' }],
    ['snapshot.ignoreRects=true', (inp) => { inp.p0.snapshot.ignoreRects = true; }, { code: 'p0-ignore-rects-conflict', path: 'p0.snapshot.ignoreRects' }],
    ['snapshot.ignoreRects 非布尔', (inp) => { inp.p0.snapshot.ignoreRects = 'false'; }, { code: 'invalid-type', path: 'p0.snapshot.ignoreRects' }],
    ['snapshot.compared=0', (inp) => { inp.p0.snapshot.compared = 0; inp.p0.snapshot.passed = 0; }, { code: 'invalid-value', path: 'p0.snapshot.compared' }],
    ['snapshot.passed>compared', (inp) => { inp.p0.snapshot.passed = 35; }, { code: 'invalid-value', path: 'p0.snapshot.passed' }],
    ['snapshot.onlyReference=null', (inp) => { inp.p0.snapshot.onlyReference = null; }, { code: 'invalid-type', path: 'p0.snapshot.onlyReference' }],
    ['snapshot 缺 onlyAdapted', (inp) => { delete inp.p0.snapshot.onlyAdapted; }, { code: 'missing-field', path: 'p0.snapshot.onlyAdapted' }],
    ['snapshot.onlyAdapted 负值', (inp) => { inp.p0.snapshot.onlyAdapted = -1; }, { code: 'invalid-value', path: 'p0.snapshot.onlyAdapted' }],
    ['snapshot.truncated 非整数', (inp) => { inp.p0.snapshot.truncated = 1.5; }, { code: 'invalid-value', path: 'p0.snapshot.truncated' }],
    ['snapshot 未知字段', (inp) => { inp.p0.snapshot.extra = 1; }, { code: 'unexpected-field', path: 'p0.snapshot.extra' }],
    ['snapshot.only_reference snake', (inp) => { inp.p0.snapshot.only_reference = 0; }, { code: 'snake-case-alias', path: 'p0.snapshot.only_reference' }],
    ['缺 events', (inp) => { delete inp.p0.events; }, { code: 'missing-field', path: 'p0.events' }],
    ['events.compared=0', (inp) => { inp.p0.events = { compared: 0, passed: 0, truncated: 0 }; }, { code: 'invalid-value', path: 'p0.events.compared' }],
    ['events.passed>compared', (inp) => { inp.p0.events.passed = 29; }, { code: 'invalid-value', path: 'p0.events.passed' }],
    ['events 缺 truncated', (inp) => { delete inp.p0.events.truncated; }, { code: 'missing-field', path: 'p0.events.truncated' }],
    ['events 未知字段', (inp) => { inp.p0.events.extra = 1; }, { code: 'unexpected-field', path: 'p0.events.extra' }],
    ['p0 未知字段', (inp) => { inp.p0.pageErrors = {}; }, { code: 'unexpected-field', path: 'p0.pageErrors' }],
  ];
  for (const [label, mutate, expected] of cases) {
    rejectWithMutation(label, mutate, expected);
  }
});

// ---------------------------------------------------------------------------
// 9. pageErrors malformed / missing / tampering / red
// ---------------------------------------------------------------------------

test('m354: pageErrors 畸形/缺失/跨臂游戏集/汇总篡改/未知数据拒绝；canonical 节直接可用', () => {
  const directSection = makeBaseInput((inp) => {
    inp.pageErrors = cloneJson(BASE_PAGE_ERRORS_RESULT.section);
  });
  const directRes = assembleM2FormalMeasurementBundle(directSection);
  assert.equal(directRes.ok, true, rejectionSummary(directRes));
  const prodDirect = produceM2FormalGateReport({ outerMeta: directRes.outerMeta, bundle: directRes.bundle, generatedAt: FIXED_GENERATED_AT });
  assert.equal(prodDirect.verdict.formalPass, true, JSON.stringify(prodDirect.verdict.rejectedReasons));

  const withSection = (mut) => (inp) => {
    inp.pageErrors = { ok: true, section: cloneJson(BASE_PAGE_ERRORS_RESULT.section), errors: [], warnings: [] };
    mut(inp.pageErrors, inp);
  };
  const cases = [
    ['envelope ok=false', (pe) => { pe.ok = false; }, { code: 'page-errors-builder-not-ok', path: 'pageErrors.ok' }],
    ['envelope ok 非布尔', (pe) => { pe.ok = 'true'; }, { code: 'invalid-type', path: 'pageErrors.ok' }],
    ['envelope errors 非空', (pe) => { pe.errors = [{ code: 'x', path: 'x', message: 'x' }]; }, { code: 'page-errors-builder-errors', path: 'pageErrors.errors' }],
    ['envelope 缺 section', (pe) => { delete pe.section; }, { code: 'missing-field', path: 'pageErrors.section' }],
    ['section 非对象', (pe) => { pe.section = []; }, { code: 'invalid-type', path: 'pageErrors.section' }],
    ['perGame 非数组', (pe) => { pe.section.perGame = {}; }, { code: 'invalid-type', path: 'pageErrors.section.perGame' }],
    ['perGame 缺游戏 boxhead', (pe) => { pe.section.perGame = pe.section.perGame.filter((e) => e.gameId !== 'boxhead'); }, { code: 'page-errors-missing-game', path: 'pageErrors.section.perGame' }],
    ['perGame 重复游戏', (pe) => { pe.section.perGame.push(cloneJson(pe.section.perGame[0])); }, { code: 'duplicate-value', path: 'pageErrors.section.perGame[9].gameId' }],
    ['perGame 未知游戏', (pe) => { pe.section.perGame[0].gameId = 'switch-lab'; }, { code: 'invalid-value', path: 'pageErrors.section.perGame[0].gameId' }],
    ['perGame.measured 非布尔', (pe) => { pe.section.perGame[0].measured = 'true'; }, { code: 'invalid-type', path: 'pageErrors.section.perGame[0].measured' }],
    ['perGame.measured=false（unknown 缺失）', (pe) => { pe.section.perGame[0].measured = false; pe.section.missingGames = ['clash-royale']; }, { code: 'page-errors-missing-data', path: 'pageErrors.section.perGame[0].measured' }],
    ['perGame.pageErrors 负值', (pe) => { pe.section.perGame[0].pageErrors = -1; }, { code: 'invalid-value', path: 'pageErrors.section.perGame[0].pageErrors' }],
    ['perGame.pageErrors 非整数', (pe) => { pe.section.perGame[0].pageErrors = 1.5; }, { code: 'invalid-value', path: 'pageErrors.section.perGame[0].pageErrors' }],
    ['perGame.pageErrors 字符串', (pe) => { pe.section.perGame[0].pageErrors = '0'; }, { code: 'invalid-type', path: 'pageErrors.section.perGame[0].pageErrors' }],
    ['perGame 缺 crashes', (pe) => { delete pe.section.perGame[0].crashes; }, { code: 'missing-field', path: 'pageErrors.section.perGame[0].crashes' }],
    ['totals 与 perGame 不一致', (pe) => { pe.section.pageErrorsTotal = 1; }, { code: 'page-errors-total-mismatch', path: 'pageErrors.section.pageErrorsTotal' }],
    ['totals 缺失', (pe) => { delete pe.section.crashCount; }, { code: 'missing-field', path: 'pageErrors.section.crashCount' }],
    ['missingGames 与 measured 不一致（宣称缺失但全 measured）', (pe) => { pe.section.missingGames = ['boxhead']; }, { code: 'page-errors-missing-mismatch', path: 'pageErrors.section.missingGames' }],
    ['missingGames 非数组', (pe) => { pe.section.missingGames = 'boxhead'; }, { code: 'invalid-type', path: 'pageErrors.section.missingGames' }],
    ['missingGames 未知游戏', (pe) => { pe.section.missingGames = ['switch-lab']; }, { code: 'invalid-value', path: 'pageErrors.section.missingGames[0]' }],
    ['allZero 篡改 true 但计数非零', (pe) => {
      pe.section.perGame[0].pageErrors = 2;
      pe.section.pageErrorsTotal = 2;
    }, { code: 'page-errors-allzero-mismatch', path: 'pageErrors.section.allZero' }],
    ['allZero 非布尔', (pe) => { pe.section.allZero = 'true'; }, { code: 'invalid-type', path: 'pageErrors.section.allZero' }],
    ['missingReasons 键集不一致', (pe) => { pe.section.missingReasons = { boxhead: ['no-trace'] }; }, { code: 'page-errors-missing-mismatch', path: 'pageErrors.section.missingReasons' }],
    ['snake per_game', (pe) => { pe.section.per_game = []; }, { code: 'snake-case-alias', path: 'pageErrors.section.per_game' }],
    ['snake game_id', (pe) => { pe.section.perGame[0].game_id = 'x'; }, { code: 'snake-case-alias', path: 'pageErrors.section.perGame[0].game_id' }],
    ['envelope 未知字段', (pe) => { pe.extra = 1; }, { code: 'unexpected-field', path: 'pageErrors.extra' }],
  ];
  for (const [label, mutate, expected] of cases) {
    rejectWithMutation(label, withSection(mutate), expected);
  }

  // Real M349 output for an incomplete sweep (boxhead arm with zero steps) is ok=true with
  // measured=false; assembly rejects it instead of accepting 0 placeholders as green.
  const incompleteTraces = makePageErrorTraces((traces) => {
    const target = traces.find((t) => t.gameId === 'boxhead' && t.arm === 'native');
    target.steps = [];
  });
  const missingSection = buildM2PageErrorSection({ schemaVersion: 'm2-pageerror-sweep/1', traces: incompleteTraces });
  assert.equal(missingSection.ok, true);
  assert.deepEqual(missingSection.section.missingGames, ['boxhead']);
  rejectWithMutation('M349 缺 boxhead 的真实结果', (inp) => {
    inp.pageErrors = cloneJson(missingSection);
  }, { code: 'page-errors-missing-data', path: 'pageErrors.section.perGame[1].measured' });
});

// ---------------------------------------------------------------------------
// 10. circuitDrill section & flat node rejections
// ---------------------------------------------------------------------------

test('m354: M340 段红项/跳过探针/浏览器臂篡改/内部矛盾拒绝；驱动浏览器臂全绿可接受', () => {
  rejectWithMutation('skipProbe 段', (inp) => {
    inp.circuitDrill = cloneJson(buildCircuitDrillSection(runNodeCircuitDrill({ skipProbe: true }), runWindowResetDrill(), undefined));
  }, { code: 'circuit-drill-not-green', path: 'circuitDrill' });

  rejectWithMutation('check ok=false 但 summary.ok=true', (inp) => {
    inp.circuitDrill.checks[0].ok = false;
  }, { code: 'circuit-drill-not-green', path: 'circuitDrill' });

  rejectWithMutation('summary.ok=false', (inp) => {
    inp.circuitDrill.summary.ok = false;
  }, { code: 'circuit-drill-not-green', path: 'circuitDrill' });

  rejectWithMutation('summary.failedChecks 非空', (inp) => {
    inp.circuitDrill.summary.failedChecks = ['pin-at-sixth'];
  }, { code: 'circuit-drill-not-green', path: 'circuitDrill' });

  rejectWithMutation('browser not-run 却 ok=true', (inp) => {
    inp.circuitDrill.browser.ok = true;
  }, { code: 'circuit-drill-not-green', path: 'circuitDrill' });

  rejectWithMutation('browser driven ok=false', (inp) => {
    inp.circuitDrill = cloneJson(buildCircuitDrillSection(runNodeCircuitDrill(), runWindowResetDrill(), {
      status: 'driven', ok: false, checks: [{ id: 'browser-pin', ok: true, detail: 'ok' }],
    }));
  }, { code: 'circuit-drill-not-green', path: 'circuitDrill' });

  rejectWithMutation('browser driven 有 check ok=false', (inp) => {
    inp.circuitDrill = cloneJson(buildCircuitDrillSection(runNodeCircuitDrill(), runWindowResetDrill(), {
      status: 'driven', ok: true, checks: [{ id: 'browser-pin', ok: false, detail: 'bad' }],
    }));
  }, { code: 'circuit-drill-not-green', path: 'circuitDrill' });

  rejectWithMutation('schemaVersion 不支持', (inp) => {
    inp.circuitDrill.schemaVersion = 'circuit-drill/2';
  }, { code: 'circuit-drill-schema-unsupported', path: 'circuitDrill.schemaVersion' });

  rejectWithMutation('config.skipProbe=true', (inp) => {
    inp.circuitDrill.config.skipProbe = true;
  }, { code: 'circuit-drill-not-green', path: 'circuitDrill' });

  rejectWithMutation('probe.skipped=true', (inp) => {
    inp.circuitDrill.probe.skipped = true;
  }, { code: 'circuit-drill-not-green', path: 'circuitDrill' });

  rejectWithMutation('firstPinnedIndex 篡改 5（与 check pin-at-sixth 矛盾）', (inp) => {
    inp.circuitDrill.drill.firstPinnedIndex = 5;
  }, { code: 'circuit-drill-inconsistent', path: 'circuitDrill.pinnedAtFallback' });

  rejectWithMutation('pinnedPhase.irAttemptsDelta 篡改 1', (inp) => {
    inp.circuitDrill.drill.pinnedPhase.irAttemptsDelta = 1;
  }, { code: 'circuit-drill-inconsistent', path: 'circuitDrill.irAttemptsWhilePinned' });

  rejectWithMutation('probe row strideVisits 篡改 0', (inp) => {
    inp.circuitDrill.probe.rows[1].strideVisitsPerCall = 0;
  }, { code: 'circuit-drill-inconsistent', path: 'circuitDrill.probeComplexity.probeIterations[1]' });

  rejectWithMutation('forcedL3Events 被删至 5 条', (inp) => {
    inp.circuitDrill.drill.forcedL3Events = inp.circuitDrill.drill.forcedL3Events.slice(0, 5);
  }, { code: 'circuit-drill-inconsistent', path: 'circuitDrill.drill.forcedL3Events' });

  rejectWithMutation('第 1 条事件 pinnedL3 篡改 true', (inp) => {
    inp.circuitDrill.drill.forcedL3Events[0].pinnedL3 = true;
  }, { code: 'circuit-drill-inconsistent', path: 'circuitDrill.drill.forcedL3Events[0].pinnedL3' });

  rejectWithMutation('circuitDrill 顶层 snake window_ms', (inp) => {
    inp.circuitDrill.window_ms = 1000;
  }, { code: 'snake-case-alias', path: 'circuitDrill.window_ms' });

  // Genuinely driven, all-green browser arm (M352 shape) is accepted.
  const driven = makeBaseInput((inp) => {
    inp.circuitDrill = cloneJson(buildCircuitDrillSection(runNodeCircuitDrill(), runWindowResetDrill(), {
      status: 'driven', ok: true, checks: [{ id: 'browser-pin', ok: true, detail: 'ok' }],
    }));
  });
  const drivenRes = assembleM2FormalMeasurementBundle(driven);
  assert.equal(drivenRes.ok, true, rejectionSummary(drivenRes));
  const drivenProd = produceM2FormalGateReport({ outerMeta: drivenRes.outerMeta, bundle: drivenRes.bundle, generatedAt: FIXED_GENERATED_AT });
  assert.equal(drivenProd.verdict.formalPass, true, JSON.stringify(drivenProd.verdict.rejectedReasons));
});

test('m354: 扁平 circuitDrill 节畸形/锁定常量篡改/snake 拒绝', () => {
  const flat = (mut) => (inp) => {
    inp.circuitDrill = makeFlatCircuitDrill();
    mut(inp.circuitDrill);
  };
  const cases = [
    ['circuitDrill 非对象', (inp) => { inp.circuitDrill = []; }, { code: 'invalid-type', path: 'circuitDrill' }],
    ['缺 windowMs', (inp) => { inp.circuitDrill = makeFlatCircuitDrill(); delete inp.circuitDrill.windowMs; }, { code: 'missing-field', path: 'circuitDrill.windowMs' }],
    ['windowMs=999', (inp) => { inp.circuitDrill = makeFlatCircuitDrill({ windowMs: 999 }); }, { code: 'invalid-value', path: 'circuitDrill.windowMs' }],
    ['pinThreshold=6', (inp) => { inp.circuitDrill = makeFlatCircuitDrill({ pinThreshold: 6 }); }, { code: 'invalid-value', path: 'circuitDrill.pinThreshold' }],
    ['l3FallbackCount 负值', (inp) => { inp.circuitDrill = makeFlatCircuitDrill({ l3FallbackCount: -1 }); }, { code: 'invalid-value', path: 'circuitDrill.l3FallbackCount' }],
    ['l3FallbackCount 非整数', (inp) => { inp.circuitDrill = makeFlatCircuitDrill({ l3FallbackCount: 1.5 }); }, { code: 'invalid-value', path: 'circuitDrill.l3FallbackCount' }],
    ['pinnedToL3 非布尔', (inp) => { inp.circuitDrill = makeFlatCircuitDrill({ pinnedToL3: 'true' }); }, { code: 'invalid-type', path: 'circuitDrill.pinnedToL3' }],
    ['pinnedAtFallback=null', (inp) => { inp.circuitDrill = makeFlatCircuitDrill({ pinnedAtFallback: null }); }, { code: 'invalid-type', path: 'circuitDrill.pinnedAtFallback' }],
    ['offscreenUnpinVerified 非布尔', (inp) => { inp.circuitDrill = makeFlatCircuitDrill({ offscreenUnpinVerified: 1 }); }, { code: 'invalid-type', path: 'circuitDrill.offscreenUnpinVerified' }],
    ['缺 probeComplexity', (inp) => { inp.circuitDrill = makeFlatCircuitDrill(); delete inp.circuitDrill.probeComplexity; }, { code: 'missing-field', path: 'circuitDrill.probeComplexity' }],
    ['probeComplexity 非对象', (inp) => { inp.circuitDrill = makeFlatCircuitDrill({ probeComplexity: null }); }, { code: 'invalid-type', path: 'circuitDrill.probeComplexity' }],
    ['complexity 标签错', (inp) => { inp.circuitDrill = makeFlatCircuitDrill(); inp.circuitDrill.probeComplexity.complexity = 'O(slots)'; }, { code: 'invalid-value', path: 'circuitDrill.probeComplexity.complexity' }],
    ['wholeTreeSignaturePerFrame=true', (inp) => { inp.circuitDrill = makeFlatCircuitDrill(); inp.circuitDrill.probeComplexity.wholeTreeSignaturePerFrame = true; }, { code: 'invalid-value', path: 'circuitDrill.probeComplexity.wholeTreeSignaturePerFrame' }],
    ['changedSlotsCounts 少于 3 点', (inp) => { inp.circuitDrill = makeFlatCircuitDrill(); inp.circuitDrill.probeComplexity.changedSlotsCounts = [0, 100]; inp.circuitDrill.probeComplexity.probeIterations = [0, 100]; }, { code: 'invalid-value', path: 'circuitDrill.probeComplexity.changedSlotsCounts' }],
    ['changedSlotsCounts 首点非 0', (inp) => { inp.circuitDrill = makeFlatCircuitDrill(); inp.circuitDrill.probeComplexity.changedSlotsCounts = [1, 100, 200]; }, { code: 'invalid-value', path: 'circuitDrill.probeComplexity.changedSlotsCounts[0]' }],
    ['changedSlotsCounts 非递增', (inp) => { inp.circuitDrill = makeFlatCircuitDrill(); inp.circuitDrill.probeComplexity.changedSlotsCounts = [0, 100, 100]; }, { code: 'invalid-order', path: 'circuitDrill.probeComplexity.changedSlotsCounts[2]' }],
    ['probeIterations 长度不一致', (inp) => { inp.circuitDrill = makeFlatCircuitDrill(); inp.circuitDrill.probeComplexity.probeIterations = [0, 100]; }, { code: 'invalid-value', path: 'circuitDrill.probeComplexity.probeIterations' }],
    ['probeIterations 非整数', (inp) => { inp.circuitDrill = makeFlatCircuitDrill(); inp.circuitDrill.probeComplexity.probeIterations = [0, 100, 'x', 400]; }, { code: 'invalid-value', path: 'circuitDrill.probeComplexity.probeIterations[2]' }],
    ['未知字段', (inp) => { inp.circuitDrill = makeFlatCircuitDrill(); inp.circuitDrill.extra = 1; }, { code: 'unexpected-field', path: 'circuitDrill.extra' }],
    ['snake window_ms', (inp) => { inp.circuitDrill = makeFlatCircuitDrill(); inp.circuitDrill.window_ms = 1000; }, { code: 'snake-case-alias', path: 'circuitDrill.window_ms' }],
    ['snake probe wildcard', (inp) => { inp.circuitDrill = makeFlatCircuitDrill(); inp.circuitDrill.probe_complexity = inp.circuitDrill.probeComplexity; }, { code: 'snake-case-alias', path: 'circuitDrill.probe_complexity' }],
    ['probe 内 snake whole_tree_signature_per_frame', (inp) => { inp.circuitDrill = makeFlatCircuitDrill(); inp.circuitDrill.probeComplexity.whole_tree_signature_per_frame = false; }, { code: 'snake-case-alias', path: 'circuitDrill.probeComplexity.whole_tree_signature_per_frame' }],
  ];
  for (const [label, mutate, expected] of cases) {
    if (mutate.length === 1 && label.startsWith('缺 ')) rejectWithMutation(label, mutate, expected);
    else rejectWithMutation(label, mutate, expected);
  }
  // flat() helper sanity: also exercise replacing via flat() for one case.
  rejectWithMutation('flat 路径 pinnedToL3 缺字段', flat((c) => { delete c.pinnedToL3; }), { code: 'missing-field', path: 'circuitDrill.pinnedToL3' });
});

// ---------------------------------------------------------------------------
// 11. environment rules & arm environment conflicts
// ---------------------------------------------------------------------------

test('m354: environment 正式规则/类型/snake_case/缺失全部拒绝；允许额外 camelCase 元数据', () => {
  const extraMeta = makeBaseInput((inp) => {
    inp.environment.viewport = { width: 1000, height: 900 };
    inp.environment.fonts = { family: 'Arial' };
  });
  const extraRes = assembleM2FormalMeasurementBundle(extraMeta);
  assert.equal(extraRes.ok, true, rejectionSummary(extraRes));
  assert.deepEqual(extraRes.bundle.env.fonts, { family: 'Arial' });

  const cases = [
    ['environment 非对象', (inp) => { inp.environment = 'env'; }, { code: 'invalid-type', path: 'environment' }],
    ['缺 os', (inp) => { delete inp.environment.os; }, { code: 'missing-field', path: 'environment.os' }],
    ['os 非对象', (inp) => { inp.environment.os = 'win32'; }, { code: 'invalid-type', path: 'environment.os' }],
    ['os.platform=linux', (inp) => { inp.environment.os.platform = 'linux'; }, { code: 'env-rule-mismatch', path: 'environment.os.platform' }],
    ['os.platform 空串', (inp) => { inp.environment.os.platform = ''; }, { code: 'invalid-type', path: 'environment.os.platform' }],
    ['os.arch 非字符串', (inp) => { inp.environment.os.arch = 64; }, { code: 'invalid-type', path: 'environment.os.arch' }],
    ['缺 chrome', (inp) => { delete inp.environment.chrome; }, { code: 'missing-field', path: 'environment.chrome' }],
    ['chrome.version=140', (inp) => { inp.environment.chrome.version = '140.0.7339.16'; }, { code: 'env-rule-mismatch', path: 'environment.chrome.version' }],
    ['chrome.version 非四段', (inp) => { inp.environment.chrome.version = '159.0'; }, { code: 'invalid-value', path: 'environment.chrome.version' }],
    ['chrome.version 非字符串', (inp) => { inp.environment.chrome.version = 159; }, { code: 'invalid-type', path: 'environment.chrome.version' }],
    ['缺 gpu', (inp) => { delete inp.environment.gpu; }, { code: 'missing-field', path: 'environment.gpu' }],
    ['gpu 无 renderer 指纹', (inp) => { inp.environment.gpu = { vendor: 'AMD' }; }, { code: 'missing-field', path: 'environment.gpu' }],
    ['gpu SwiftShader', (inp) => { inp.environment.gpu.unmaskedRenderer = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device), SwiftShader driver)'; }, { code: 'env-rule-mismatch', path: 'environment.gpu' }],
    ['gpu Linux 参考环境', (inp) => { inp.environment.gpu.unmaskedRenderer = 'ANGLE (AMD, Mesa D3D11, Linux)'; }, { code: 'env-rule-mismatch', path: 'environment.gpu' }],
    ['gpu 缺 AMD', (inp) => { inp.environment.gpu = { unmaskedRenderer: 'ANGLE (NVIDIA, D3D11)' }; }, { code: 'env-rule-mismatch', path: 'environment.gpu' }],
    ['gpu 缺 D3D11', (inp) => { inp.environment.gpu = { unmaskedRenderer: 'ANGLE (AMD, Radeon)' }; }, { code: 'env-rule-mismatch', path: 'environment.gpu' }],
    ['gpu.renderer 非字符串', (inp) => { inp.environment.gpu.renderer = 42; }, { code: 'invalid-type', path: 'environment.gpu.renderer' }],
    ['缺 git', (inp) => { delete inp.environment.git; }, { code: 'missing-field', path: 'environment.git' }],
    ['git.sha 长度错', (inp) => { inp.environment.git.sha = 'abc'; }, { code: 'invalid-value', path: 'environment.git.sha' }],
    ['git.sha 非字符串', (inp) => { inp.environment.git.sha = 123; }, { code: 'invalid-type', path: 'environment.git.sha' }],
    ['git.gameSha 格式错', (inp) => { inp.environment.git.gameSha = 'xyz'; }, { code: 'invalid-value', path: 'environment.git.gameSha' }],
    ['缺 bundles', (inp) => { delete inp.environment.bundles; }, { code: 'missing-field', path: 'environment.bundles' }],
    ['runtimeSha256 格式错', (inp) => { inp.environment.bundles.runtimeSha256 = 'a'.repeat(63); }, { code: 'invalid-value', path: 'environment.bundles.runtimeSha256' }],
    ['compatSha256 缺失', (inp) => { delete inp.environment.bundles.compatSha256; }, { code: 'missing-field', path: 'environment.bundles.compatSha256' }],
    ['缺 wasm', (inp) => { delete inp.environment.wasm; }, { code: 'missing-field', path: 'environment.wasm' }],
    ['layoutKernelSha256 格式错', (inp) => { inp.environment.wasm.layoutKernelSha256 = 'nothex'; }, { code: 'invalid-value', path: 'environment.wasm.layoutKernelSha256' }],
    ['fontSha256 非字符串', (inp) => { inp.environment.wasm.fontSha256 = 123; }, { code: 'invalid-type', path: 'environment.wasm.fontSha256' }],
    ['snake gpu.unmasked_renderer', (inp) => { inp.environment.gpu.unmasked_renderer = 'x'; }, { code: 'snake-case-alias', path: 'environment.gpu.unmasked_renderer' }],
    ['snake bundles.runtime_sha256', (inp) => { inp.environment.bundles.runtime_sha256 = 'a'.repeat(64); }, { code: 'snake-case-alias', path: 'environment.bundles.runtime_sha256' }],
    ['snake 顶层 os_platform', (inp) => { inp.environment.os_platform = 'win32'; }, { code: 'snake-case-alias', path: 'environment.os_platform' }],
    ['environment 自报 formalPass', (inp) => { inp.environment.formalPass = true; }, { code: 'forbidden-self-attestation-field', path: 'environment.formalPass' }],
  ];
  for (const [label, mutate, expected] of cases) {
    rejectWithMutation(label, mutate, expected);
  }
});

test('m354: 臂环境声明与正式 environment 冲突拒绝（平台/Chrome 版本/UA/GPU/raw）；一致臂环境通过', () => {
  const withBrowserEnv = (env) => makeBaseInput((inp) => {
    inp.circuitDrill.browser.environment = env;
  });
  const conflictCases = [
    ['platform linux-x64', { platform: 'linux-x64' }, 'environment-conflict', 'circuitDrill.browser.environment.platform'],
    ['platform 非字符串', { platform: 64 }, 'invalid-type', 'circuitDrill.browser.environment.platform'],
    ['chromeVersion 140', { platform: 'win32-x64', chromeVersion: '140.0.7339.16' }, 'environment-conflict', 'circuitDrill.browser.environment.chromeVersion'],
    ['chrome.version 140', { platform: 'win32-x64', chrome: { version: '140.0.7339.16' } }, 'environment-conflict', 'circuitDrill.browser.environment.chrome.version'],
    ['userAgent Chrome/140', { platform: 'win32-x64', userAgent: 'Mozilla/5.0 Chrome/140.0.7339.16 Safari/537.36' }, 'environment-conflict', 'circuitDrill.browser.environment.userAgent'],
    ['gpu SwiftShader', { platform: 'win32-x64', gpu: { unmaskedRenderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))' } }, 'environment-conflict', 'circuitDrill.browser.environment.gpu'],
    ['gpu unmaskedRenderer 不同', { platform: 'win32-x64', gpu: { unmaskedRenderer: 'ANGLE (AMD, Other D3D11)' } }, 'environment-conflict', 'circuitDrill.browser.environment.gpu.unmaskedRenderer'],
    ['os.platform linux', { os: { platform: 'linux' } }, 'environment-conflict', 'circuitDrill.browser.environment.os.platform'],
  ];
  for (const [label, env, code, path] of conflictCases) {
    const res = assembleM2FormalMeasurementBundle(withBrowserEnv(env));
    assert.equal(res.ok, false, `${label}: 必须拒绝`);
    assert.ok(hasError(res, code, path), `${label}: ${rejectionSummary(res)}`);
  }

  rejectWithMutation('臂环境非对象', (inp) => { inp.circuitDrill.browser.environment = 'linux'; }, {
    code: 'invalid-type',
    path: 'circuitDrill.browser.environment',
  });

  rejectWithMutation('browser.raw.environment UA 冲突', (inp) => {
    inp.circuitDrill.browser.raw = { environment: { userAgent: 'Mozilla/5.0 HeadlessChrome/140.0.7339.16 Safari/537.36' } };
  }, { code: 'environment-conflict', path: 'circuitDrill.browser.raw.environment.userAgent' });

  const matching = makeBaseInput((inp) => {
    inp.circuitDrill.browser.environment = {
      platform: 'win32-x64',
      userAgent: 'Mozilla/5.0 HeadlessChrome/159.0.8154.113 Safari/537.36',
      chrome: { version: '159.0.8154.113' },
      gpu: { unmaskedRenderer: makeEnvironment().gpu.unmaskedRenderer },
    };
    inp.circuitDrill.browser.raw = { environment: { userAgent: 'Mozilla/5.0 HeadlessChrome/159.0.8154.113 Safari/537.36' } };
  });
  const matchRes = assembleM2FormalMeasurementBundle(matching);
  assert.equal(matchRes.ok, true, rejectionSummary(matchRes));
});

// ---------------------------------------------------------------------------
// 12. outerMeta pass-through / self-report conflicts / no windowValid recompute
// ---------------------------------------------------------------------------

test('m354: outerMeta 缺失/自报冲突/类型错误/致命错误/snake_case 拒绝', () => {
  rejectWithMutation('缺 outerMeta', (inp) => { delete inp.outerMeta; }, { code: 'missing-input', path: 'outerMeta' });
  rejectWithMutation('outerMeta null', (inp) => { inp.outerMeta = null; }, { code: 'invalid-type', path: 'outerMeta' });
  rejectWithMutation('outerMeta 数组', (inp) => { inp.outerMeta = []; }, { code: 'invalid-type', path: 'outerMeta' });

  rejectWithMutation('outerMeta.windowValid=false', (inp) => { inp.outerMeta.windowValid = false; }, { code: 'outer-meta-window-declaration-conflict', path: 'outerMeta.windowValid' });
  rejectWithMutation('outerMeta.windowValid 非布尔', (inp) => { inp.outerMeta.windowValid = 'true'; }, { code: 'invalid-type', path: 'outerMeta.windowValid' });
  rejectWithMutation('outerMeta.exclusiveWindow=false', (inp) => { inp.outerMeta.exclusiveWindow = false; }, { code: 'outer-meta-window-declaration-conflict', path: 'outerMeta.exclusiveWindow' });
  rejectWithMutation('outerMeta 自报 windowValid=true 但 postWindow 探针超限', (inp) => {
    inp.outerMeta.probes.postWindow = { pass: true, ratioValues: [1.4] };
  }, { code: 'outer-meta-self-report-conflict', path: 'outerMeta.windowValid' });
  rejectWithMutation('outerMeta 自报 probesPass=true 但 postWindow 超限', (inp) => {
    inp.outerMeta.probes.postWindow = { pass: true, ratioValues: [1.4] };
  }, { code: 'outer-meta-self-report-conflict', path: 'outerMeta.probesPass' });
  rejectWithMutation('outerMeta 自报 allLoadsOk=true 但 load 70%', (inp) => {
    inp.outerMeta.maxLoadPctObserved = 70;
  }, { code: 'outer-meta-self-report-conflict', path: 'outerMeta.allLoadsOk' });
  rejectWithMutation('outerMeta.windowValidChecks 含 false', (inp) => {
    inp.outerMeta.windowValidChecks = { probesPass: false };
  }, { code: 'outer-meta-failed-checks-conflict', path: 'outerMeta.windowValidChecks.probesPass' });
  rejectWithMutation('outerMeta.windowValidChecks 自报 true 与复核失败矛盾', (inp) => {
    inp.outerMeta.probes.postWindow = { pass: true, ratioValues: [1.4] };
    inp.outerMeta.windowValidChecks = { postWindowProbeWithin25Pct: true };
  }, { code: 'outer-meta-self-report-conflict', path: 'outerMeta.windowValidChecks.postWindowProbeWithin25Pct' });
  rejectWithMutation('outerMeta.windowValidFailedChecks 非空', (inp) => {
    inp.outerMeta.windowValidFailedChecks = ['probesPass'];
  }, { code: 'outer-meta-failed-checks-conflict', path: 'outerMeta.windowValidFailedChecks' });
  rejectWithMutation('outerMeta.windowValidFailedChecks 空但复核失败', (inp) => {
    inp.outerMeta.probes.postWindow = { pass: true, ratioValues: [1.4] };
    inp.outerMeta.windowValidFailedChecks = [];
  }, { code: 'outer-meta-self-report-conflict', path: 'outerMeta.windowValidFailedChecks' });
  rejectWithMutation('outerMeta.windowValidFailedChecks 非数组', (inp) => {
    inp.outerMeta.windowValidFailedChecks = 'none';
  }, { code: 'outer-meta-failed-checks-conflict', path: 'outerMeta.windowValidFailedChecks' });
  rejectWithMutation('outerMeta.fatalError 非空', (inp) => {
    inp.outerMeta.fatalError = 'boom';
  }, { code: 'outer-meta-fatal-error', path: 'outerMeta.fatalError' });

  rejectWithMutation('outerMeta 缺 preLockProbeRequired（schema 校验拒绝）', (inp) => {
    delete inp.outerMeta.preLockProbeRequired;
  }, { code: 'missing-field', path: 'outerMeta.preLockProbeRequired' });
  rejectWithMutation('outerMeta 缺 probes（probesPass=true 与复核冲突）', (inp) => {
    delete inp.outerMeta.probes;
  }, { code: 'outer-meta-self-report-conflict', path: 'outerMeta.probesPass' });

  const snakeCases = [
    ['outerMeta.window_valid', (inp) => { inp.outerMeta.window_valid = true; }, 'outerMeta.window_valid'],
    ['outerMeta.probes.pre_window', (inp) => { inp.outerMeta.probes.pre_window = cloneJson(inp.outerMeta.probes.preWindow); }, 'outerMeta.probes.pre_window'],
    ['outerMeta.probes.preWindow.ratio_values', (inp) => { inp.outerMeta.probes.preWindow.ratio_values = [1]; }, 'outerMeta.probes.preWindow.ratio_values'],
  ];
  for (const [label, mutate, path] of snakeCases) {
    rejectWithMutation(label, mutate, { code: 'snake-case-alias', path });
  }
});

test('m354: 一致的脏 outerMeta 只透传+告警，不重算 windowValid，由 producer 裁决拒绝', () => {
  const input = makeBaseInput((inp) => {
    const dirty = makeValidOuterMeta();
    delete dirty.windowValid;
    delete dirty.windowValidFailedChecks;
    dirty.maxLoadPctObserved = 70;
    dirty.allLoadsOk = false;
    inp.outerMeta = dirty;
  }, { canonicalColdDeck: true });
  const res = assembleM2FormalMeasurementBundle(input);
  assert.equal(res.ok, true, rejectionSummary(res));
  assert.equal(res.warnings.length, 1);
  assert.match(res.warnings[0], /windowValid=false/);
  assert.equal('windowValid' in res.bundle, false);
  assert.equal('windowValid' in res, false);
  const produced = produceM2FormalGateReport({
    outerMeta: res.outerMeta,
    bundle: res.bundle,
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(produced.ok, false);
  assert.ok(produced.errors.some((e) => e.code === 'outer-meta-window-invalid'), JSON.stringify(produced.errors));
});

test('m354: 归档 outerMeta-attempt-5 现场复核通过并过 producer/evaluator；attempt-1 脏窗拒绝', () => {
  const archived = JSON.parse(fs.readFileSync(`${AUDIT_DIR}/reports/baseline/outerMeta-attempt-5.json`, 'utf8'));
  const input = makeBaseInput((inp) => {
    inp.outerMeta = archived;
    inp.coldDeck = makeColdDeckSection();
    inp.intervalRuling = makeIntervalRulingTargetPass();
  });
  const res = assembleM2FormalMeasurementBundle(input);
  assert.equal(res.ok, true, rejectionSummary(res));
  assert.deepEqual(res.warnings, []);
  assert.deepEqual(res.outerMeta, archived);
  const produced = produceM2FormalGateReport({ outerMeta: res.outerMeta, bundle: res.bundle, generatedAt: FIXED_GENERATED_AT });
  assert.equal(produced.ok, true, JSON.stringify(produced.errors));
  assert.equal(produced.verdict.formalPass, true, JSON.stringify(produced.verdict.rejectedReasons));
  assert.equal(produced.verdict.window.source, 'outerMeta-verified');

  const attempt1 = JSON.parse(fs.readFileSync(`${AUDIT_DIR}/reports/baseline/outerMeta-attempt-1.json`, 'utf8'));
  const attempt1Res = expectReject(makeBaseInput((inp) => {
    inp.outerMeta = cloneJson(attempt1);
    inp.coldDeck = makeColdDeckSection();
    inp.intervalRuling = makeIntervalRulingTargetPass();
  }), undefined, 'archived attempt-1 脏窗');
  assert.ok(
    hasError(attempt1Res, 'outer-meta-window-declaration-conflict', 'outerMeta.windowValid')
      || hasError(attempt1Res, 'outer-meta-failed-checks-conflict', 'outerMeta.windowValidFailedChecks'),
    rejectionSummary(attempt1Res),
  );
});

// ---------------------------------------------------------------------------
// 13. evidenceLayers / disclosure / tierCounts
// ---------------------------------------------------------------------------

test('m354: evidenceLayers / disclosure / tierCounts 畸形、篡改、冲突拒绝', () => {
  const cases = [
    ['evidenceLayers 非对象', (inp) => { inp.evidenceLayers = []; }, { code: 'invalid-type', path: 'evidenceLayers' }],
    ['evidenceLayers.measured 空数组', (inp) => { inp.evidenceLayers.measured = []; }, { code: 'invalid-value', path: 'evidenceLayers.measured' }],
    ['evidenceLayers 缺 measured', (inp) => { delete inp.evidenceLayers.measured; }, { code: 'missing-field', path: 'evidenceLayers.measured' }],
    ['evidenceLayers.unverified 非数组', (inp) => { inp.evidenceLayers.unverified = 'x'; }, { code: 'invalid-type', path: 'evidenceLayers.unverified' }],
    ['evidenceLayers.measured 含非字符串', (inp) => { inp.evidenceLayers.measured = [123]; }, { code: 'invalid-type', path: 'evidenceLayers.measured[0]' }],
    ['evidenceLayers 缺 estimatedOrInference', (inp) => { delete inp.evidenceLayers.estimatedOrInference; }, { code: 'missing-field', path: 'evidenceLayers.estimatedOrInference' }],
    ['evidenceLayers 未知字段', (inp) => { inp.evidenceLayers.extra = []; }, { code: 'unexpected-field', path: 'evidenceLayers.extra' }],
    ['evidenceLayers snake estimated_or_inference', (inp) => { inp.evidenceLayers.estimated_or_inference = []; }, { code: 'snake-case-alias', path: 'evidenceLayers.estimated_or_inference' }],
    ['evidenceLayers 自报 accepted', (inp) => { inp.evidenceLayers.accepted = true; }, { code: 'forbidden-self-attestation-field', path: 'evidenceLayers.accepted' }],

    ['disclosure 非对象', (inp) => { inp.disclosure = []; }, { code: 'invalid-type', path: 'disclosure' }],
    ['disclosure.ignoreRects=true（取消零几何容差）', (inp) => { inp.disclosure.ignoreRects = true; }, { code: 'disclosure-ignore-rects-forbidden', path: 'disclosure.ignoreRects' }],
    ['disclosure.ignoreRects 非布尔', (inp) => { inp.disclosure.ignoreRects = 'false'; }, { code: 'invalid-type', path: 'disclosure.ignoreRects' }],
    ['disclosure.regions 非数组', (inp) => { inp.disclosure.regions = {}; }, { code: 'invalid-type', path: 'disclosure.regions' }],
    ['disclosure.regions 缺必需区域', (inp) => { inp.disclosure.regions = []; }, { code: 'disclosure-missing-region', path: 'disclosure.regions' }],
    ['disclosure.regions 额外区域', (inp) => { inp.disclosure.regions.push({ gameId: 'clash-royale', selector: '.x', scope: 'child-subtree' }); }, { code: 'disclosure-extra-region', path: 'disclosure.regions[1]' }],
    ['disclosure.regions scope 放宽', (inp) => { inp.disclosure.regions[0].scope = 'subtree'; }, { code: 'invalid-value', path: 'disclosure.regions[0].scope' }],
    ['disclosure.regions 重复', (inp) => { inp.disclosure.regions.push(cloneJson(inp.disclosure.regions[0])); }, { code: 'duplicate-value', path: 'disclosure.regions[1]' }],
    ['disclosure.regions gameId 非字符串', (inp) => { inp.disclosure.regions[0].gameId = 7; }, { code: 'invalid-type', path: 'disclosure.regions[0].gameId' }],
    ['disclosure.regions label 空串', (inp) => { inp.disclosure.regions[0].label = ''; }, { code: 'invalid-type', path: 'disclosure.regions[0].label' }],
    ['disclosure.liveFields 非数组', (inp) => { inp.disclosure.liveFields = 'x'; }, { code: 'invalid-type', path: 'disclosure.liveFields' }],
    ['disclosure.liveFields 缺必需字段', (inp) => { inp.disclosure.liveFields = [{ probe: 'battleState', field: 'timerText' }]; }, { code: 'disclosure-missing-live-field', path: 'disclosure.liveFields' }],
    ['disclosure.liveFields 额外字段', (inp) => { inp.disclosure.liveFields.push({ probe: 'x', field: 'y' }); }, { code: 'disclosure-extra-live-field', path: 'disclosure.liveFields[2]' }],
    ['disclosure.liveFields 重复', (inp) => { inp.disclosure.liveFields.push(cloneJson(inp.disclosure.liveFields[0])); }, { code: 'duplicate-value', path: 'disclosure.liveFields[2]' }],
    ['disclosure.liveFields probe 非字符串', (inp) => { inp.disclosure.liveFields[0].probe = null; }, { code: 'invalid-type', path: 'disclosure.liveFields[0].probe' }],
    ['disclosure.regions snake game_id', (inp) => { inp.disclosure.regions[0].game_id = 'x'; }, { code: 'snake-case-alias', path: 'disclosure.regions[0].game_id' }],
    ['disclosure.ignore_rects snake', (inp) => { inp.disclosure.ignore_rects = false; }, { code: 'snake-case-alias', path: 'disclosure.ignore_rects' }],
    ['disclosure 未知字段', (inp) => { inp.disclosure.extra = 1; }, { code: 'unexpected-field', path: 'disclosure.extra' }],

    ['tierCounts 非对象', (inp) => { inp.tierCounts = 'x'; }, { code: 'invalid-type', path: 'tierCounts' }],
    ['tierCounts 负值', (inp) => { inp.tierCounts.pinnedL3 = -1; }, { code: 'invalid-value', path: 'tierCounts.pinnedL3' }],
    ['tierCounts 非整数', (inp) => { inp.tierCounts.componentLocal = 1.5; }, { code: 'invalid-value', path: 'tierCounts.componentLocal' }],
    ['tierCounts 字符串', (inp) => { inp.tierCounts.slotPatch = '1'; }, { code: 'invalid-type', path: 'tierCounts.slotPatch' }],
    ['tierCounts 缺 pinnedL3', (inp) => { delete inp.tierCounts.pinnedL3; }, { code: 'missing-field', path: 'tierCounts.pinnedL3' }],
    ['tierCounts 未知键', (inp) => { inp.tierCounts.extra = 1; }, { code: 'unexpected-field', path: 'tierCounts.extra' }],
    ['tierCounts snake slot_patch', (inp) => { inp.tierCounts.slot_patch = 1; }, { code: 'snake-case-alias', path: 'tierCounts.slot_patch' }],
    ['tierCounts 顶层与 disclosure 冲突', (inp) => { inp.disclosure.tierCounts = { ...makeTierCounts(), slotPatch: 9 }; }, { code: 'conflict', path: 'tierCounts' }],
  ];
  for (const [label, mutate, expected] of cases) {
    rejectWithMutation(label, mutate, expected);
  }

  // tierCounts inside disclosure (no top-level) is normalized into bundle.tierCounts.
  const inDisclosure = makeBaseInput((inp) => {
    delete inp.tierCounts;
    inp.disclosure.tierCounts = makeTierCounts();
  });
  const resIn = assembleM2FormalMeasurementBundle(inDisclosure);
  assert.equal(resIn.ok, true, rejectionSummary(resIn));
  assert.deepEqual(resIn.bundle.tierCounts, makeTierCounts());
  assert.equal('tierCounts' in resIn.bundle.disclosure, false);
  const prodIn = produceM2FormalGateReport({ outerMeta: resIn.outerMeta, bundle: resIn.bundle, generatedAt: FIXED_GENERATED_AT });
  assert.equal(prodIn.verdict.formalPass, true, JSON.stringify(prodIn.verdict.rejectedReasons));
  assert.deepEqual(prodIn.report.disclosure.tierCounts, makeTierCounts());

  // Both equal sources accepted; no tierCounts at all also accepted (optional per M346).
  const bothEqual = makeBaseInput((inp) => {
    inp.disclosure.tierCounts = makeTierCounts();
  });
  const resBoth = assembleM2FormalMeasurementBundle(bothEqual);
  assert.equal(resBoth.ok, true, rejectionSummary(resBoth));

  const noTier = makeBaseInput((inp) => {
    delete inp.tierCounts;
  });
  const resNoTier = assembleM2FormalMeasurementBundle(noTier);
  assert.equal(resNoTier.ok, true, rejectionSummary(resNoTier));
  assert.equal('tierCounts' in resNoTier.bundle, false);
});

// ---------------------------------------------------------------------------
// 14. Root input hygiene: missing/unknown/snake/forbidden
// ---------------------------------------------------------------------------

test('m354: 必需根输入缺失一律 fail-closed；未知/snake/自报/豁免根字段拒绝', () => {
  const requiredRoot = [
    'outerMeta', 'coldDeck', 'p0', 'pageErrors', 'circuitDrill', 'environment', 'evidenceLayers', 'disclosure',
  ];
  for (const key of requiredRoot) {
    rejectWithMutation(`缺 ${key}`, (inp) => { delete inp[key]; }, { code: 'missing-input', path: key });
  }
  for (const bad of [null, [], 'x', 42, new Date(), () => {}]) {
    let res;
    assert.doesNotThrow(() => { res = assembleM2FormalMeasurementBundle(bad); });
    assert.equal(res.ok, false);
    assert.ok(res.errors.length > 0);
  }
  const undefRes = assembleM2FormalMeasurementBundle(undefined);
  assert.equal(undefRes.ok, false);
  assert.ok(hasError(undefRes, 'missing-input'));

  const rootCases = [
    ['未知根字段 windowValid', (inp) => { inp.windowValid = true; }, { code: 'unexpected-field', path: 'windowValid' }],
    ['未知根字段 exclusiveWindow', (inp) => { inp.exclusiveWindow = true; }, { code: 'unexpected-field', path: 'exclusiveWindow' }],
    ['未知根字段 env', (inp) => { inp.env = cloneJson(inp.environment); }, { code: 'unexpected-field', path: 'env' }],
    ['根 snake cold_deck', (inp) => { inp.cold_deck = cloneJson(inp.coldDeck); }, { code: 'snake-case-alias', path: 'cold_deck' }],
    ['根 snake outer_meta', (inp) => { inp.outer_meta = cloneJson(inp.outerMeta); }, { code: 'snake-case-alias', path: 'outer_meta' }],
    ['根 snake generated_at', (inp) => { inp.generated_at = FIXED_GENERATED_AT; }, { code: 'snake-case-alias', path: 'generated_at' }],
    ['根 snake page_errors', (inp) => { inp.page_errors = cloneJson(inp.pageErrors); }, { code: 'snake-case-alias', path: 'page_errors' }],
    ['根 snake circuit_drill', (inp) => { inp.circuit_drill = cloneJson(inp.circuitDrill); }, { code: 'snake-case-alias', path: 'circuit_drill' }],
    ['根 snake evidence_layers', (inp) => { inp.evidence_layers = cloneJson(inp.evidenceLayers); }, { code: 'snake-case-alias', path: 'evidence_layers' }],
    ['根 snake tier_counts', (inp) => { inp.tier_counts = cloneJson(inp.tierCounts); }, { code: 'snake-case-alias', path: 'tier_counts' }],
    ['根 snake interval_ruling', (inp) => { inp.interval_ruling = makeIntervalRulingTargetPass(); }, { code: 'snake-case-alias', path: 'interval_ruling' }],
    ['根自报 formalPass', (inp) => { inp.formalPass = true; }, { code: 'forbidden-self-attestation-field', path: 'formalPass' }],
    ['根自报 accepted', (inp) => { inp.accepted = true; }, { code: 'forbidden-self-attestation-field', path: 'accepted' }],
    ['根自报 pass', (inp) => { inp.pass = true; }, { code: 'forbidden-self-attestation-field', path: 'pass' }],
    ['根自报 verdict', (inp) => { inp.verdict = { formalPass: true }; }, { code: 'forbidden-self-attestation-field', path: 'verdict' }],
    ['根豁免 capabilities', (inp) => { inp.capabilities = { textRendering: false }; }, { code: 'forbidden-exemption-field', path: 'capabilities' }],
  ];
  for (const [label, mutate, expected] of rootCases) {
    rejectWithMutation(label, mutate, expected);
  }
});

test('m354: 多臂错误同时汇总（不提前吞错）；generatedAt 可注入/默认/非法拒绝', () => {
  const multi = assembleM2FormalMeasurementBundle(makeBaseInput((inp) => {
    inp.p0.snapshot.compared = 0;
    inp.pageErrors.section.pageErrorsTotal = 5;
    inp.circuitDrill = makeFlatCircuitDrill({ windowMs: 999 });
    inp.environment.os.platform = 'linux';
    inp.disclosure.ignoreRects = true;
    inp.tierCounts.slotPatch = -1;
  }));
  assert.equal(multi.ok, false);
  assert.ok(multi.errors.length >= 6, rejectionSummary(multi));
  assert.ok(hasError(multi, 'invalid-value', 'p0.snapshot.compared'));
  assert.ok(hasError(multi, 'page-errors-total-mismatch', 'pageErrors.section.pageErrorsTotal'));
  assert.ok(hasError(multi, 'invalid-value', 'circuitDrill.windowMs'));
  assert.ok(hasError(multi, 'env-rule-mismatch', 'environment.os.platform'));
  assert.ok(hasError(multi, 'disclosure-ignore-rects-forbidden', 'disclosure.ignoreRects'));
  assert.ok(hasError(multi, 'invalid-value', 'tierCounts.slotPatch'));

  const noGeneratedAt = makeBaseInput((inp) => { delete inp.generatedAt; });
  const autoRes = assembleM2FormalMeasurementBundle(noGeneratedAt);
  assert.equal(autoRes.ok, true, rejectionSummary(autoRes));
  assert.equal(typeof autoRes.bundle.generatedAt, 'string');
  assert.ok(!Number.isNaN(Date.parse(autoRes.bundle.generatedAt)));

  const viaOptions = assembleM2FormalMeasurementBundle(noGeneratedAt, { generatedAt: FIXED_GENERATED_AT });
  assert.equal(viaOptions.ok, true, rejectionSummary(viaOptions));
  assert.equal(viaOptions.bundle.generatedAt, FIXED_GENERATED_AT);

  rejectWithMutation('generatedAt 不可解析', (inp) => { inp.generatedAt = 'not-a-date'; }, { code: 'invalid-generated-at', path: 'generatedAt' });
  rejectWithMutation('generatedAt 空串', (inp) => { inp.generatedAt = '   '; }, { code: 'invalid-generated-at', path: 'generatedAt' });
  rejectWithMutation('generatedAt 非字符串', (inp) => { inp.generatedAt = 123; }, { code: 'invalid-generated-at', path: 'generatedAt' });
  rejectWithMutation('generatedAt NaN', (inp) => { inp.generatedAt = NaN; }, { code: 'invalid-number', path: 'generatedAt' });
});

// ---------------------------------------------------------------------------
// 15. Input hygiene: prototypes / null-proto / getters / cycles / dangerous keys / NaN/Infinity
// ---------------------------------------------------------------------------

test('m354: 原型继承 / Object.create(null) / 类实例 / 抛错 getter / 循环 / 危险键 / 稀疏数组 / 非 JSON 值全部拒绝', () => {
  const base = makeBaseInput();
  expectReject(Object.create(base), { code: 'non-plain-object', path: '$' }, '根对象原型继承');
  expectReject(Object.assign(Object.create(null), base), { code: 'non-plain-object', path: '$' }, '根 Object.create(null)');
  class InputClass { constructor() { Object.assign(this, makeBaseInput()); } }
  expectReject(new InputClass(), { code: 'non-plain-object', path: '$' }, '根类实例');

  const objectKeys = ['outerMeta', 'coldDeck', 'p0', 'pageErrors', 'circuitDrill', 'environment', 'evidenceLayers', 'disclosure', 'tierCounts'];
  for (const key of objectKeys) {
    rejectWithMutation(`${key} 原型继承`, (inp) => { inp[key] = Object.create(inp[key]); }, { code: 'non-plain-object', path: key });
    rejectWithMutation(`${key} Object.create(null)`, (inp) => {
      const nullProto = Object.create(null);
      for (const k of Object.keys(inp[key])) nullProto[k] = inp[key][k];
      inp[key] = nullProto;
    }, { code: 'non-plain-object', path: key });
  }

  rejectWithMutation('嵌套 p0.snapshot 原型继承', (inp) => { inp.p0.snapshot = Object.create(inp.p0.snapshot); }, { code: 'non-plain-object', path: 'p0.snapshot' });
  rejectWithMutation('嵌套 environment.gpu Object.create(null)', (inp) => {
    const nullProto = Object.create(null);
    for (const k of Object.keys(inp.environment.gpu)) nullProto[k] = inp.environment.gpu[k];
    inp.environment.gpu = nullProto;
  }, { code: 'non-plain-object', path: 'environment.gpu' });

  rejectWithMutation('抛错 getter (p0.snapshot)', (inp) => {
    Object.defineProperty(inp.p0, 'snapshot', { enumerable: true, configurable: true, get() { throw new Error('boom'); } });
  }, { code: 'unreadable-field', path: 'p0.snapshot' });
  rejectWithMutation('抛错 getter (根 disclosure)', (inp) => {
    Object.defineProperty(inp, 'disclosure', { enumerable: true, configurable: true, get() { throw new Error('boom'); } });
  }, { code: 'unreadable-field', path: 'disclosure' });
  rejectWithMutation('抛错 getter (outerMeta.probesPass)', (inp) => {
    Object.defineProperty(inp.outerMeta, 'probesPass', { enumerable: true, configurable: true, get() { throw new Error('boom'); } });
  }, { code: 'unreadable-field', path: 'outerMeta.probesPass' });

  rejectWithMutation('循环引用', (inp) => { inp.coldDeck.self = inp.coldDeck; }, { code: 'cyclic-input', path: 'coldDeck.self' });
  rejectWithMutation('__proto__ 自有键', (inp) => {
    Object.defineProperty(inp, '__proto__', { value: { polluted: true }, enumerable: true, configurable: true, writable: true });
  }, { code: 'forbidden-key', path: '__proto__' });
  rejectWithMutation('嵌套 constructor 键', (inp) => {
    Object.defineProperty(inp.coldDeck, 'constructor', { value: 1, enumerable: true, configurable: true, writable: true });
  }, { code: 'forbidden-key', path: 'coldDeck.constructor' });
  rejectWithMutation('嵌套 prototype 键', (inp) => {
    Object.defineProperty(inp.p0, 'prototype', { value: 1, enumerable: true, configurable: true, writable: true });
  }, { code: 'forbidden-key', path: 'p0.prototype' });
  rejectWithMutation('own undefined 值', (inp) => { inp.coldDeck.syncMs = undefined; }, { code: 'invalid-type', path: 'coldDeck.syncMs' });
  rejectWithMutation('函数值', (inp) => { inp.coldDeck.arms.audit.frameMs.median = () => 1; }, { code: 'invalid-type', path: 'coldDeck.arms.audit.frameMs.median' });
  rejectWithMutation('BigInt 值', (inp) => { inp.tierCounts.slotPatch = 1n; }, { code: 'invalid-type', path: 'tierCounts.slotPatch' });
  rejectWithMutation('symbol 键', (inp) => { inp.p0.snapshot[Symbol('tag')] = 'x'; }, { code: 'unexpected-symbol-key', path: 'p0.snapshot' });
  rejectWithMutation('稀疏数组（samples 空洞）', (inp) => {
    inp.coldDeck = makeColdDeckSection();
    // eslint-disable-next-line no-sparse-arrays
    inp.coldDeck.frameMs.samples = [1, , 2];
  }, { code: 'invalid-type', path: 'coldDeck.frameMs.samples[1]' });
  rejectWithMutation('数组额外属性', (inp) => {
    inp.coldDeck = makeColdDeckSection();
    const samples = [1, 2];
    samples.extra = 'x';
    inp.coldDeck.frameMs.samples = samples;
  }, { code: 'unexpected-field', path: 'coldDeck.frameMs.samples.extra' });

  // Non-throwing getter is read exactly once and keeps its value.
  let reads = 0;
  const getterInput = makeBaseInput((inp) => {
    Object.defineProperty(inp.coldDeck, 'ok', { enumerable: true, configurable: true, get() { reads += 1; return true; } });
  });
  const getterRes = assembleM2FormalMeasurementBundle(getterInput);
  assert.equal(getterRes.ok, true, rejectionSummary(getterRes));
  assert.equal(reads, 1, 'getter 必须只读一次');
});

test('m354: 每段 NaN/Infinity 都在 clone 阶段按路径拒绝', () => {
  const cases = [
    ['p0.snapshot.compared NaN', (inp) => { inp.p0.snapshot.compared = NaN; }, 'p0.snapshot.compared'],
    ['p0.events.passed Infinity', (inp) => { inp.p0.events.passed = Infinity; }, 'p0.events.passed'],
    ['pageErrors.section.perGame[0].pageErrors NaN', (inp) => { inp.pageErrors.section.perGame[0].pageErrors = NaN; }, 'pageErrors.section.perGame[0].pageErrors'],
    ['circuitDrill.l3FallbackCount Infinity', (inp) => { inp.circuitDrill.l3FallbackCount = Infinity; }, 'circuitDrill.l3FallbackCount'],
    ['coldDeck 报告 arms.audit.frameMs.median NaN', (inp) => { inp.coldDeck.arms.audit.frameMs.median = NaN; }, 'coldDeck.arms.audit.frameMs.median'],
    ['environment 无可测数值字段，改 coldDeck syncMs Infinity', (inp) => { inp.coldDeck.syncMs = Infinity; }, 'coldDeck.syncMs'],
    ['tierCounts.slotPatch NaN', (inp) => { inp.tierCounts.slotPatch = NaN; }, 'tierCounts.slotPatch'],
    ['outerMeta.probes.preWindow.ratioValues[0] NaN', (inp) => { inp.outerMeta.probes.preWindow.ratioValues[0] = NaN; }, 'outerMeta.probes.preWindow.ratioValues[0]'],
    ['outerMeta.inLockPostDriftRatio -Infinity', (inp) => { inp.outerMeta.inLockPostDriftRatio = -Infinity; }, 'outerMeta.inLockPostDriftRatio'],
  ];
  for (const [label, mutate, path] of cases) {
    rejectWithMutation(label, mutate, { code: 'invalid-number', path });
  }
});

// ---------------------------------------------------------------------------
// 16. Output immutability / deep freeze / return copy
// ---------------------------------------------------------------------------

test('m354: 输出为深冻结独立副本；输入不被变异；拒绝结果同样冻结', () => {
  const input = makeBaseInput();
  const snapshot = JSON.stringify(input);
  const result = assembleM2FormalMeasurementBundle(input);
  assert.equal(result.ok, true, rejectionSummary(result));
  assert.equal(JSON.stringify(input), snapshot);

  assertDeepFrozen(result);
  assert.throws(() => { result.bundle.coldDeck.frameMs.median = 0; }, TypeError);
  assert.throws(() => { result.bundle.p0.snapshot.compared = 0; }, TypeError);
  assert.throws(() => { result.bundle.pageErrors.perGame[0].pageErrors = 0; }, TypeError);
  assert.throws(() => { result.bundle.circuitDrill.probeComplexity.changedSlotsCounts.push(1); }, TypeError);
  assert.throws(() => { result.bundle.env.gpu.unmaskedRenderer = 'x'; }, TypeError);
  assert.throws(() => { result.bundle.disclosure.regions.push({}); }, TypeError);
  assert.throws(() => { result.outerMeta.probes.preWindow.ratioValues.push(1); }, TypeError);

  assert.notEqual(result.bundle, input);
  assert.notEqual(result.bundle.coldDeck, input.coldDeck);
  assert.notEqual(result.bundle.coldDeck.frameMs, input.coldDeck.arms.audit.frameMs);
  assert.notEqual(result.bundle.p0, input.p0);
  assert.notEqual(result.bundle.p0.snapshot, input.p0.snapshot);
  assert.notEqual(result.bundle.pageErrors, input.pageErrors);
  assert.notEqual(result.bundle.circuitDrill, input.circuitDrill);
  assert.notEqual(result.bundle.env, input.environment);
  assert.notEqual(result.bundle.evidenceLayers, input.evidenceLayers);
  assert.notEqual(result.bundle.disclosure, input.disclosure);
  assert.notEqual(result.bundle.disclosure.regions, input.disclosure.regions);
  assert.notEqual(result.outerMeta, input.outerMeta);

  input.p0.snapshot.compared = 0;
  input.coldDeck.arms.audit.frameMs.median = 99;
  input.environment.gpu.unmaskedRenderer = 'changed';
  input.disclosure.regions[0].scope = 'changed';
  input.outerMeta.maxLoadPctObserved = 99;
  assert.deepEqual(result.bundle, expectedBundle());
  assert.deepEqual(result.outerMeta, makeValidOuterMeta());

  const failResult = assembleM2FormalMeasurementBundle(makeBaseInput((inp) => {
    inp.disclosure.ignoreRects = true;
  }));
  assert.equal(failResult.ok, false);
  assert.equal(failResult.bundle, null);
  assert.equal(failResult.outerMeta, null);
  assertDeepFrozen(failResult);
  assert.ok(failResult.errors.every((e) => e.source === 'bundle-assembly' && typeof e.code === 'string' && typeof e.path === 'string' && typeof e.message === 'string'));
});

test('m354: 输入冻结时也可装配（不依赖可变输入）；重复调用结果一致（无缓存/状态泄漏）', () => {
  const input = makeBaseInput();
  deepFreeze(input);
  const r1 = assembleM2FormalMeasurementBundle(input);
  const r2 = assembleM2FormalMeasurementBundle(input);
  assert.equal(r1.ok, true, rejectionSummary(r1));
  assert.equal(r2.ok, true, rejectionSummary(r2));
  assert.deepEqual(r1.bundle, r2.bundle);
  assert.deepEqual(r1.outerMeta, r2.outerMeta);
  assert.notEqual(r1.bundle, r2.bundle);

  // Options cannot relax anything; unknown option keys are ignored.
  const loose = assembleM2FormalMeasurementBundle(makeBaseInput((inp) => {
    inp.disclosure.ignoreRects = true;
  }), { thresholds: { frameMs: { target: 999 } }, requireExclusiveWindow: false, generatedAt: FIXED_GENERATED_AT });
  assert.equal(loose.ok, false);
  assert.ok(hasError(loose, 'disclosure-ignore-rects-forbidden'), rejectionSummary(loose));
});

// ---------------------------------------------------------------------------
// 17. Mutation table: tampered/missing evidence never stays green
// ---------------------------------------------------------------------------

test('m354: 变异表——对绿色基线逐项注入缺陷，全部 fail-closed 拒绝（无假绿）', () => {
  const mutations = [
    ['coldDeck 缺 arms.audit', (inp) => { delete inp.coldDeck.arms.audit; }, { code: 'missing-field', path: 'coldDeck.arms.audit' }],
    ['coldDeck 报告 outerMetaCheck 缺失', (inp) => { inp.coldDeck.outerMetaCheck = null; }, { code: 'cold-deck-outer-meta-missing', path: 'coldDeck.outerMetaCheck' }],
    ['p0 缺 onlyReference', (inp) => { delete inp.p0.snapshot.onlyReference; }, { code: 'missing-field', path: 'p0.snapshot.onlyReference' }],
    ['p0 ignoreRects=true', (inp) => { inp.p0.snapshot.ignoreRects = true; }, { code: 'p0-ignore-rects-conflict', path: 'p0.snapshot.ignoreRects' }],
    ['pageErrors 缺游戏', (inp) => { inp.pageErrors.section.perGame[0].gameId = 'switch-lab'; }, { code: 'invalid-value', path: 'pageErrors.section.perGame[0].gameId' }],
    ['pageErrors 汇总错', (inp) => { inp.pageErrors.section.crashCount = 1; }, { code: 'page-errors-total-mismatch', path: 'pageErrors.section.crashCount' }],
    ['circuitDrill summary 与 check 矛盾', (inp) => { inp.circuitDrill.checks[0].ok = false; }, { code: 'circuit-drill-not-green', path: 'circuitDrill' }],
    ['environment 非正式 OS', (inp) => { inp.environment.os.platform = 'linux'; }, { code: 'env-rule-mismatch', path: 'environment.os.platform' }],
    ['environment 非正式 Chrome', (inp) => { inp.environment.chrome.version = '140.0.7339.16'; }, { code: 'env-rule-mismatch', path: 'environment.chrome.version' }],
    ['environment 参考 GPU', (inp) => { inp.environment.gpu.unmaskedRenderer = 'SwiftShader'; }, { code: 'env-rule-mismatch', path: 'environment.gpu' }],
    ['evidenceLayers 空 measured', (inp) => { inp.evidenceLayers.measured = []; }, { code: 'invalid-value', path: 'evidenceLayers.measured' }],
    ['disclosure ignoreRects=true', (inp) => { inp.disclosure.ignoreRects = true; }, { code: 'disclosure-ignore-rects-forbidden', path: 'disclosure.ignoreRects' }],
    ['disclosure 额外忽略区域', (inp) => { inp.disclosure.regions.push({ gameId: 'clash-royale', selector: '.deck', scope: 'child-subtree' }); }, { code: 'disclosure-extra-region', path: 'disclosure.regions[1]' }],
    ['tierCounts 负值', (inp) => { inp.tierCounts.domFallback = -1; }, { code: 'invalid-value', path: 'tierCounts.domFallback' }],
    ['outerMeta windowValid=false', (inp) => { inp.outerMeta.windowValid = false; }, { code: 'outer-meta-window-declaration-conflict', path: 'outerMeta.windowValid' }],
    ['outerMeta 探针超限自报通过', (inp) => { inp.outerMeta.probes.postWindow = { pass: true, ratioValues: [1.4] }; }, { code: 'outer-meta-self-report-conflict', path: 'outerMeta.windowValid' }],
    ['generatedAt 非法', (inp) => { inp.generatedAt = 'bad'; }, { code: 'invalid-generated-at', path: 'generatedAt' }],
  ];
  for (const [label, mutate, expected] of mutations) {
    rejectWithMutation(label, mutate, expected);
  }
});
