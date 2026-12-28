// M364 E2E tests: M2 formal window default driver bindings + M360 orchestrator
// + REAL M354 assembly / M346 producer / M339 evaluator chain.
//
// Every fixture here is a SYNTHETIC test fixture (fake arm deps / fake
// Playwright pages; never real measured evidence): no Chrome/Playwright process
// is launched, no reports/ or out/ file is written (only a temp outerMeta JSON
// under os.tmpdir(), removed in t.after), no lock/slot is touched and no
// hard-gate threshold is relaxed.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

import {
  createM2FormalWindowDrivers,
  M2FormalWindowDriverError,
} from '../../tools/m2/formal-window-drivers.mjs';
import {
  runM2FormalWindow,
  M2_WINDOW_PHASE_IDS,
  M2_WINDOW_ORCHESTRATOR_SCHEMA_VERSION,
} from '../../tools/m2/formal-window-orchestrator.mjs';
import { buildOptInP0Section } from '../../tools/m2/optin-arm.mjs';
import {
  M2_FORMAL_GAMES,
  M2_FORMAL_REQUIRED_REGION,
  M2_FORMAL_REQUIRED_LIVE_FIELDS,
} from '../../tools/m2/formal-gate-schema.mjs';
import {
  evaluateM2FormalGateReport,
  M2_FORMAL_REQUIRED_GATE_COUNT,
  M2_FORMAL_VERDICT_SCHEMA_VERSION,
} from '../../tools/m2/formal-gate-evaluator.mjs';
import {
  normalizeM2MeasurementBundle,
  produceM2FormalGateReport,
} from '../../tools/m2/formal-gate-producer.mjs';
import {
  installUnhandledRejectionHookInPage,
  readUnhandledRejectionsInPage,
  whiteScreenProbeInPage,
} from '../../tools/m2/pageerror-collect.mjs';

const FIXED_GENERATED_AT = '2026-12-26T00:00:00.000Z';
const NINE = [...M2_FORMAL_GAMES];
const SYNTHETIC_DISCLAIMER = 'synthetic m364 e2e fixture only (not real measured evidence)';

const BUNDLE_FILES = Object.freeze({
  'compat/typora-compat.js': '/* synthetic compat fixture (m364 e2e) */ globalThis.__compat = 1;',
  'runtime/typora-runtime.js': '/* synthetic runtime fixture (m364 e2e) */ globalThis.__runtime = 1;',
});
const BUNDLE_ROLES = Object.freeze({ runtime: 'runtime/typora-runtime.js', compat: 'compat/typora-compat.js' });
const BUNDLE_INPUT = Object.freeze({ files: BUNDLE_FILES, roles: BUNDLE_ROLES });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tmpDir(t, prefix = 'm364-e2e-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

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

function sha256HexLocal(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function expectedBundleHashes() {
  const runtimeSha256 = sha256HexLocal(BUNDLE_FILES[BUNDLE_ROLES.runtime]);
  const compatSha256 = sha256HexLocal(BUNDLE_FILES[BUNDLE_ROLES.compat]);
  const files = Object.keys(BUNDLE_FILES).sort().map((p) => [
    p,
    Buffer.byteLength(BUNDLE_FILES[p], 'utf8'),
    sha256HexLocal(BUNDLE_FILES[p]),
  ]);
  const bundleSha256 = sha256HexLocal(JSON.stringify({
    schemaVersion: 'm2-audit-bundle-binding/1',
    algorithm: 'sha256',
    files,
  }));
  return { runtimeSha256, compatSha256, bundleSha256 };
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

// ---------------------------------------------------------------------------
// Synthetic fixtures (same contracts as M360/M354/M346/M339)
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

function makeHostEnvironment(overrides = {}) {
  return {
    os: { platform: 'win32', arch: 'x64' },
    chrome: { version: '159.0.8154.113' },
    gpu: {
      vendor: 'Google Inc. (AMD)',
      renderer: 'WebKit WebGL',
      unmaskedRenderer: 'ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
    git: { sha: '0123456789abcdef0123456789abcdef01234567' },
    wasm: {
      layoutKernelSha256: 'c'.repeat(64),
      fontSha256: 'd'.repeat(64),
    },
    fixture: SYNTHETIC_DISCLAIMER,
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

function makeM343PartialReport() {
  const report = buildOptInP0Section({
    rawTraces: makeM343Traces(),
    games: ['clash-royale', 'boxhead'],
    environment: { platform: 'win32-x64', fake: true, fixture: SYNTHETIC_DISCLAIMER },
    generatedAt: FIXED_GENERATED_AT,
    bundleInjection: { status: 'injected', ok: true, sha256: 'a'.repeat(64) },
  });
  assert.equal(report.ok, true, 'M343 synthetic fixture must be green');
  assert.equal(report.p0Projection.formalSchemaCompliant, false);
  return cloneJson(report);
}

function makeM343FormalCompliantReport() {
  const report = makeM343PartialReport();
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

function makeColdDeckDeps(options = {}) {
  const state = { newContexts: 0, closed: 0, measures: 0 };
  const auditFrameMs = options.auditFrameMs ?? 12;
  const auditWall = options.auditWall ?? 35;
  const coldDeck = {
    newContext: async () => {
      state.newContexts += 1;
      const id = state.newContexts;
      return {
        id,
        async close() { state.closed += 1; },
      };
    },
    measure: async (_context, step) => {
      state.measures += 1;
      return {
        sampleId: `cd-${step.seq}`,
        peak: { frameMs: step.arm === 'audit' ? auditFrameMs : 9 },
        syncMs: 3,
        rowT: 80,
        wallToSettled: step.arm === 'audit' ? auditWall : 30,
        assertOk: true,
        targetVisibleEnd: true,
        settled: true,
        cappedOut: false,
        loadPct: 10,
        excluded: false,
      };
    },
  };
  return { coldDeck, state };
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

function makePageErrorDeps(options = {}) {
  const state = { newContexts: 0, closed: 0, pages: [], driveCalls: 0 };
  const browser = {
    async newContext(opts) {
      state.newContexts += 1;
      const context = new EventEmitter();
      context.opts = opts;
      context.closed = false;
      context.newPage = async () => {
        const page = new E2EPage();
        state.pages.push(page);
        return page;
      };
      context.close = async () => {
        if (context.closed) return;
        context.closed = true;
        context.emit('close');
        state.closed += 1;
      };
      return context;
    },
  };
  const drivePage = async ({ page, gameId }) => {
    state.driveCalls += 1;
    if (options.emitPageError === true && gameId === 'boxhead') {
      page.emit('pageerror', new Error('synthetic pageerror for mutation'));
    }
    return {
      steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true }],
      flowError: null,
      completedArm: true,
      expectedSteps: 1,
    };
  };
  return { pageErrorSweep: { browser, drivePage }, state };
}

function makeFlatCircuit(overrides = {}) {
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

function makeRedBrowserDriver() {
  // F-6b: runner returns a red flat node (schemaVersion-bearing nested
  // sections are rejected earlier as circuit-drill-schema-unsupported).
  return async () => makeFlatCircuit({ pinnedToL3: false });
}

function makeE2EDeps(overrides = {}) {
  const cold = makeColdDeckDeps(overrides.coldDeck);
  const pe = makePageErrorDeps(overrides.pageError);
  const dualSeen = { calls: 0, options: null, ctx: null };
  const dualRunner = overrides.dualRunner ?? (async (options, ctx) => {
    dualSeen.calls += 1;
    dualSeen.options = options;
    dualSeen.ctx = ctx;
    return makeM343RunReport(makeM343FormalCompliantReport());
  });
  const prepare = { bundle: BUNDLE_INPUT, environment: makeHostEnvironment() };
  for (const key of Object.keys(overrides.prepare || {})) prepare[key] = overrides.prepare[key];
  const deps = {
    prepare,
    coldDeck: cold.coldDeck,
    dualRun: { runner: dualRunner, games: ['clash-royale', 'boxhead'] },
    pageErrorSweep: pe.pageErrorSweep,
    circuitDrill: overrides.circuitDrill || { runner: async () => makeFlatCircuit() },
  };
  if (overrides.outerMetaPath !== undefined) deps.outerMetaPath = overrides.outerMetaPath;
  else deps.outerMeta = overrides.outerMeta === undefined ? makeValidOuterMeta() : overrides.outerMeta;
  return { deps, coldState: cold.state, peState: pe.state, dualSeen };
}

function phaseStatus(result, phaseId) {
  const row = result.phases.find((p) => p.id === phaseId);
  return row ? row.status : null;
}

// ---------------------------------------------------------------------------
// 1. Full green E2E through real M354 / M346 / M339 (synthetic fixture)
// ---------------------------------------------------------------------------

test('m364 e2e: default drivers + M360 real chain (M354/M346/M339) passes all 10 phases / 15 gates using a JSON-path outerMeta (synthetic fixture)', async (t) => {
  const dir = tmpDir(t, 'm364-e2e-green-');
  const outerPath = path.join(dir, 'outerMeta.json');
  const outerMetaFixture = makeValidOuterMeta();
  fs.writeFileSync(outerPath, JSON.stringify(outerMetaFixture, null, 2), 'utf8');

  const { deps, coldState, peState, dualSeen } = makeE2EDeps({ outerMetaPath: outerPath });
  const drivers = createM2FormalWindowDrivers(deps);
  assert.deepEqual(Object.keys(drivers), [
    'prepareWindow', 'runColdDeckArm', 'runOptinDual', 'runPageErrorSweep', 'runCircuitDrill', 'readOuterMeta',
  ]);

  const result = await runM2FormalWindow({
    dryRun: false,
    generatedAt: FIXED_GENERATED_AT,
    windowId: 'win-m364-e2e',
    drivers,
  });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.schemaVersion, M2_WINDOW_ORCHESTRATOR_SCHEMA_VERSION);
  assert.equal(result.dryRun, false);
  assert.equal(result.executed, true);
  assert.equal(result.windowId, 'win-m364-e2e');
  assert.equal(result.generatedAt, FIXED_GENERATED_AT);
  assert.equal(result.formalPass, true, JSON.stringify(result.verdict && result.verdict.rejectedReasons));
  assert.equal(result.overallPass, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.state.status, 'passed');
  assert.equal(result.state.passedCount, 10);
  assert.ok(result.phases.every((p) => p.status === 'passed' && p.failure === null));
  assert.deepEqual(result.phases.map((p) => p.id), M2_WINDOW_PHASE_IDS);

  // Driver delegation side effects: every context closed, no Chrome launched.
  assert.equal(coldState.newContexts, 16);
  assert.equal(coldState.measures, 16);
  assert.equal(coldState.closed, 16);
  assert.equal(peState.newContexts, NINE.length);
  assert.equal(peState.driveCalls, NINE.length);
  assert.equal(peState.closed, NINE.length);
  assert.equal(peState.pages.every((p) => p.listenerCount('pageerror') === 0 && p.listenerCount('response') === 0 && p.listenerCount('requestfailed') === 0), true);
  assert.equal(dualSeen.calls, 1);
  assert.equal(dualSeen.ctx.windowId, 'win-m364-e2e');
  assert.equal(Object.isFrozen(dualSeen.ctx), true);
  assert.deepEqual(dualSeen.options.games, ['clash-royale', 'boxhead']);

  // prepareWindow: M359 real bundle binding + schema disclosure constants.
  const expectedHashes = expectedBundleHashes();
  assert.equal(result.artifacts.prep.environment.chrome.version, '159.0.8154.113');
  assert.equal(result.artifacts.prep.environment.bundles.runtimeSha256, expectedHashes.runtimeSha256);
  assert.equal(result.artifacts.prep.environment.bundles.compatSha256, expectedHashes.compatSha256);
  assert.equal(result.artifacts.prep.disclosure.ignoreRects, false);
  assert.equal(result.bundle.env.bundles.runtimeSha256, expectedHashes.runtimeSha256);
  assert.equal(result.bundle.env.bundles.compatSha256, expectedHashes.compatSha256);
  assert.ok(result.bundle.evidenceLayers.measured.length >= 1);
  assert.ok(result.bundle.evidenceLayers.measured[0].includes('audit-bundle-binding'));
  assert.ok(result.bundle.evidenceLayers.measured[0].includes(`bundleSha256=${expectedHashes.bundleSha256}`));
  assert.equal(result.bundle.evidenceLayers.unverified.length >= 1, true, 'pending marker readback stays disclosed, never silently dropped');
  assert.equal(result.report.disclosure.ignoreRects, false);
  assert.deepEqual(result.report.disclosure.regions, [{
    gameId: M2_FORMAL_REQUIRED_REGION.gameId,
    selector: M2_FORMAL_REQUIRED_REGION.selector,
    scope: M2_FORMAL_REQUIRED_REGION.scope,
  }]);
  assert.deepEqual(result.report.disclosure.liveFields, M2_FORMAL_REQUIRED_LIVE_FIELDS.map((f) => ({ probe: f.probe, field: f.field })));

  // Arm artifacts built by real M344 / M343 / M356+M349 / injected flat circuit runner.
  assert.equal(result.artifacts.coldDeckReport.schemaVersion, 'audit-m2-cold-deck-timing/1');
  assert.equal(result.artifacts.coldDeckReport.ok, true);
  assert.equal(result.artifacts.coldDeckReport.accepted, true);
  assert.equal(result.artifacts.coldDeckReport.outerMetaCheck.windowValid, true);
  assert.equal(result.artifacts.p0Report.schemaVersion, 'm2-dom-p0-optin/1');
  assert.equal(result.artifacts.p0Report.ok, true);
  assert.equal(result.artifacts.pageErrors.ok, true);
  assert.equal(result.artifacts.pageErrors.section.allZero, true);
  assert.equal(result.artifacts.pageErrors.section.missingGames.length, 0);
  assert.equal(result.artifacts.pageErrors.section.perGame.length, NINE.length);
  assert.equal('schemaVersion' in result.artifacts.circuitDrill, false, 'F-6b: flat node only');
  assert.equal(result.artifacts.circuitDrill.pinnedToL3, true);
  assert.equal(result.artifacts.circuitDrill.pinThreshold, 5);

  // outerMeta came from the JSON path, verified + same-window sampleCounts bound.
  assert.equal(result.outerMetaVerification.ok, true);
  assert.equal(result.outerMetaVerification.windowValid, true);
  assert.equal(result.outerMetaVerification.exclusiveWindow, true);
  assert.equal(result.outerMetaVerification.structureOk, true);
  assert.equal(result.outerMetaVerification.expectedColdSamples, 16);
  assert.deepEqual(result.report.outerMeta, outerMetaFixture);

  // Real M354 bundle -> real M346 producer -> real M339 verdict.
  assert.equal(result.bundle.schemaVersion, 'audit-m2-measurement-bundle/1');
  assert.equal(result.bundle.kind, 'audit-m2-measurement-bundle');
  assert.equal(result.bundle.generatedAt, FIXED_GENERATED_AT);
  assert.equal('outerMeta' in result.bundle, false);
  assert.equal('windowValid' in result.bundle, false);
  assert.equal(result.report.schemaVersion, 'audit-m2-formal-gate-report/1');
  assert.equal(result.report.generatedAt, FIXED_GENERATED_AT);
  assert.equal(result.report.windowValid, true);
  assert.equal(result.report.exclusiveWindow, true);
  assert.equal(result.report.intervalRuling.frameMs.zone, 'target-pass');
  assert.equal(result.report.intervalRuling.wallToSettled.zone, 'target-pass');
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

  // Independent re-verification of bundle/report through the real chain.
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
});

// ---------------------------------------------------------------------------
// 2. Mutation table: broken driver deps fail closed inside M360 (no bundle/report/verdict)
// ---------------------------------------------------------------------------

test('m364 e2e: 变异表——任一真实依赖畸形都在 M360 中失败关闭（无 bundle/report/verdict，后续阶段 blocked）', async () => {
  const mutations = [
    {
      label: 'prep: host chrome 140 环境冲突',
      build: () => makeE2EDeps({ prepare: { environment: makeHostEnvironment({ chrome: { version: '140.0.7339.16' } }) } }),
      failedPhase: 'bundle-assembly',
      expectedCode: 'bundle-assembly-rejected',
    },
    {
      label: 'timing: 超硬门（frameMs 30 / wall 60）',
      build: () => makeE2EDeps({ coldDeck: { auditFrameMs: 30, auditWall: 60 } }),
      failedPhase: 'cold-deck-binding',
      expectedCode: 'cold-deck-report-not-accepted',
    },
    {
      label: 'p0: 局部投影 formalSchemaCompliant=false（driver 放行，M354 拒绝）',
      build: () => makeE2EDeps({ dualRunner: async () => makeM343RunReport(makeM343PartialReport()) }),
      failedPhase: 'bundle-assembly',
      expectedCode: 'bundle-assembly-rejected',
    },
    {
      label: 'pageErrors: boxhead pageerror 事件（M356 收集 -> driver not-green -> M360 driver-threw）',
      build: () => makeE2EDeps({ pageError: { emitPageError: true } }),
      failedPhase: 'pageerror-sweep',
      expectedCode: 'driver-threw',
      messageIncludes: '[m2-driver:pageerror-sweep-not-green] runPageErrorSweep:',
    },
    {
      label: 'circuit: runner returns nested circuit-drill/1 section (F-6b removed adapter)',
      build: () => makeE2EDeps({ circuitDrill: { runner: async () => ({ schemaVersion: 'circuit-drill/1', summary: { ok: true } }) } }),
      failedPhase: 'circuit-drill',
      expectedCode: 'driver-threw',
      messageIncludes: '[m2-driver:circuit-drill-schema-unsupported] runCircuitDrill:',
    },
    {
      label: 'outerMeta: preChromeCount=2（自报 windowValid=true 与复核矛盾）',
      build: () => makeE2EDeps({ outerMeta: makeValidOuterMeta({ preChromeCount: 2, windowValid: true }) }),
      failedPhase: 'outer-meta',
      expectedCode: 'outer-meta-self-report-conflict',
    },
  ];

  for (const mutation of mutations) {
    const { deps } = mutation.build();
    const result = await runM2FormalWindow({
      dryRun: false,
      generatedAt: FIXED_GENERATED_AT,
      windowId: 'win-m364-mut',
      drivers: createM2FormalWindowDrivers(deps),
    });
    assert.equal(result.ok, false, `${mutation.label}: ok 必须 false`);
    assert.equal(result.dryRun, false, mutation.label);
    assert.equal(result.executed, true, mutation.label);
    assert.equal(result.formalPass, false, `${mutation.label}: formalPass 必须 false`);
    assert.equal(result.overallPass, false, `${mutation.label}: overallPass 必须 false`);
    assert.equal(result.bundle, null, `${mutation.label}: bundle 必须 null`);
    assert.equal(result.report, null, `${mutation.label}: report 必须 null`);
    assert.equal(result.verdict, null, `${mutation.label}: verdict 必须 null`);
    assert.equal(result.verdictCrossCheck, null, mutation.label);
    assert.equal(result.state.status, 'failed', mutation.label);
    assert.equal(result.state.overallPass, false, mutation.label);
    assert.equal(result.state.failedPhaseId, mutation.failedPhase, `${mutation.label}: failedPhaseId`);
    assert.equal(phaseStatus(result, mutation.failedPhase), 'failed', mutation.label);
    const failedIndex = M2_WINDOW_PHASE_IDS.indexOf(mutation.failedPhase);
    for (let i = failedIndex + 1; i < M2_WINDOW_PHASE_IDS.length; i += 1) {
      assert.equal(phaseStatus(result, M2_WINDOW_PHASE_IDS[i]), 'blocked', `${mutation.label}: ${M2_WINDOW_PHASE_IDS[i]} must be blocked`);
    }
    for (let i = 0; i < failedIndex; i += 1) {
      assert.equal(phaseStatus(result, M2_WINDOW_PHASE_IDS[i]), 'passed', `${mutation.label}: ${M2_WINDOW_PHASE_IDS[i]} must have passed before failure`);
    }
    assert.ok(Array.isArray(result.errors) && result.errors.length > 0, `${mutation.label}: 必须给出结构化错误`);
    const codes = collectCodes(result);
    assert.ok(codes.has(mutation.expectedCode), `${mutation.label}: 期望错误代码 ${mutation.expectedCode}，实际 ${JSON.stringify([...codes])}`);
    if (mutation.messageIncludes) {
      assert.ok(
        JSON.stringify(result.errors).includes(mutation.messageIncludes),
        `${mutation.label}: 错误消息须包含 ${mutation.messageIncludes}，实际 ${JSON.stringify(result.errors).slice(0, 600)}`,
      );
    }
    assertDeepFrozen(result);
  }
});

test('m364 e2e: thrown driver error is reported as M360 driver-threw with the structured prefix (no silent phase skip)', async () => {
  const { deps } = makeE2EDeps({ pageError: { emitPageError: true } });
  const drivers = createM2FormalWindowDrivers(deps);
  const result = await runM2FormalWindow({
    dryRun: false,
    generatedAt: FIXED_GENERATED_AT,
    windowId: 'win-m364-throw',
    drivers,
  });
  const err = result.errors.find((e) => e.phase === 'pageerror-sweep');
  assert.ok(err, 'pageerror-sweep phase error must exist');
  assert.equal(err.code, 'driver-threw');
  assert.equal(err.driver, 'runPageErrorSweep');
  assert.ok(err.message.includes('[m2-driver:pageerror-sweep-not-green] runPageErrorSweep:'));
  // Direct driver invocation throws the structured class (not a plain Error).
  const direct = makeE2EDeps({ pageError: { emitPageError: true } });
  const directDrivers = createM2FormalWindowDrivers(direct.deps);
  let caught = null;
  try {
    await directDrivers.runPageErrorSweep({ games: { sweep: NINE } });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof M2FormalWindowDriverError);
  assert.equal(caught.code, 'pageerror-sweep-not-green');
  assert.equal(caught.driver, 'runPageErrorSweep');
  assert.equal(caught.details.pageErrorsTotal, 1);
});
