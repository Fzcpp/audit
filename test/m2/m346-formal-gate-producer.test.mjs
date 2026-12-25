// M346: M2 formal gate producer + CLI tests.
// All fixture numbers below are synthetic values used only to exercise
// schema/gate/producer logic; they are NOT measured evidence and must never be
// published as an M2 window result. No browser is launched and nothing is
// written under audit/reports/.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
  M2_MEASUREMENT_BUNDLE_KIND,
  M2_MEASUREMENT_SECTION_NAMES,
  M2_COMPANION_INPUT_NAMES,
  M2_BUNDLE_SECTION_NAMES,
  M2_TIER_COUNT_KEYS,
  M2_FORMAL_PRODUCER,
  normalizeM2MeasurementBundle,
  produceM2FormalGateReport,
} from '../../tools/m2/formal-gate-producer.mjs';
import {
  M2_FORMAL_SCHEMA_VERSION,
  M2_FORMAL_REPORT_KIND,
  M2_FORMAL_MILESTONE,
  M2_FORMAL_GAMES,
  M2_THRESHOLDS,
  validateM2ReportSchema,
} from '../../tools/m2/formal-gate-schema.mjs';
import {
  evaluateM2FormalGateReport,
  M2_FORMAL_REQUIRED_GATE_COUNT,
} from '../../tools/m2/formal-gate-evaluator.mjs';
import {
  runNodeCircuitDrill,
  runWindowResetDrill,
  buildCircuitDrillSection,
} from '../../tools/m2/circuit-drill.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const PRODUCE_CLI = path.join(AUDIT_DIR, 'tools', 'm2', 'produce-formal-gate-report.mjs');
const FIXED_GENERATED_AT = '2026-12-26T00:00:00.000Z';

// ---------------------------------------------------------------------------
// Fixtures (synthetic; mirrored from the M339 evaluator fixture shape).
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

function makeColdDeck(overrides = {}) {
  return {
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
    ...overrides,
  };
}

function makeP0(overrides = {}) {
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

function makePageErrors() {
  return {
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
}

function makeCircuitDrill(overrides = {}) {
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

function makeEnv(overrides = {}) {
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

function makeGoodBundle(mutator) {
  const bundle = {
    schemaVersion: M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
    kind: M2_MEASUREMENT_BUNDLE_KIND,
    coldDeck: makeColdDeck(),
    p0: makeP0(),
    pageErrors: makePageErrors(),
    circuitDrill: makeCircuitDrill(),
    env: makeEnv(),
    evidenceLayers: makeEvidenceLayers(),
    disclosure: makeDisclosure(),
  };
  if (typeof mutator === 'function') mutator(bundle);
  return bundle;
}

function makeGoodReport(mutator) {
  const report = {
    schemaVersion: M2_FORMAL_SCHEMA_VERSION,
    kind: M2_FORMAL_REPORT_KIND,
    milestone: M2_FORMAL_MILESTONE,
    generatedAt: FIXED_GENERATED_AT,
    windowValid: true,
    exclusiveWindow: true,
    outerMeta: makeValidOuterMeta(),
    coldDeck: makeColdDeck(),
    p0: makeP0(),
    pageErrors: makePageErrors(),
    circuitDrill: makeCircuitDrill(),
    env: makeEnv(),
    evidenceLayers: makeEvidenceLayers(),
    intervalRuling: {
      frameMs: { zone: 'target-pass', upperEdgePass: false },
      wallToSettled: { zone: 'target-pass', upperEdgePass: false },
    },
    disclosure: makeDisclosure(),
  };
  if (typeof mutator === 'function') mutator(report);
  return report;
}

function produce(overrides = {}) {
  return produceM2FormalGateReport({
    outerMeta: makeValidOuterMeta(),
    bundle: makeGoodBundle(),
    generatedAt: FIXED_GENERATED_AT,
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Assertion helpers.
// ---------------------------------------------------------------------------

function hasError(result, code, path) {
  return result.errors.some((e) => e.code === code && (path === undefined || e.path === path));
}

function rejectionCodes(verdict) {
  return verdict.rejectedReasons.map((r) => r.code);
}

function gateById(verdict, gateId) {
  const gate = verdict.gates.find((g) => g.gateId === gateId);
  assert.ok(gate, `gate ${gateId} 必须存在于裁决结果`);
  return gate;
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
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

function toNullProto(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(toNullProto);
  const out = Object.create(null);
  for (const key of Object.keys(value)) out[key] = toNullProto(value[key]);
  return out;
}

function assertProducerRejected(result, code, path) {
  assert.equal(result.ok, false, `期望 producer 拒绝（${code}）`);
  assert.equal(result.report, null, '拒绝时不得产出报告');
  assert.equal(result.verdict, null, '拒绝时不得产出裁决');
  assert.ok(hasError(result, code, path), `期望错误 ${code} @ ${path}，实际 ${JSON.stringify(result.errors)}`);
}

function assertSchemaRejected(result, path, code) {
  assert.equal(result.ok, false, `期望 schema 拒绝 @ ${path}`);
  assert.equal(result.report, null, 'schema 拒绝时不得产出报告');
  assert.equal(result.verdict, null, 'schema 拒绝时不得产出裁决');
  assert.equal(result.schema.ok, false);
  assert.ok(
    result.errors.some((e) => e.source === 'schema' && e.path === path && (code === undefined || e.code === code)),
    `期望 schema 错误 path=${path} code=${code}，实际 ${JSON.stringify(result.errors)}`,
  );
}

function assertHonestReject(result, code, label = '') {
  assert.equal(result.ok, true, `${label}: 诚实报告仍应产出（${JSON.stringify(result.errors)}）`);
  assert.ok(result.report, `${label}: 必须产出报告`);
  assert.ok(result.verdict, `${label}: 必须产出裁决`);
  assert.equal(result.verdict.formalPass, false, `${label}: formalPass 必须 false`);
  assert.equal(result.verdict.accepted, false, `${label}: accepted 必须 false`);
  assert.ok(rejectionCodes(result.verdict).includes(code), `${label}: 拒绝原因应含 ${code}，实际 ${rejectionCodes(result.verdict).join(',')}`);
}

function deriveZoneForTest(coldDeck, metric) {
  const worst = Math.max(coldDeck[metric].median, coldDeck[metric].p95);
  const { target, upper } = M2_THRESHOLDS[metric];
  if (worst <= target) return 'target-pass';
  if (worst <= upper) return 'upper-edge';
  return 'no-go';
}

function expectedRawReport(bundle, outerMeta, intervalRuling) {
  const ir = intervalRuling !== undefined ? intervalRuling : {
    frameMs: { zone: deriveZoneForTest(bundle.coldDeck, 'frameMs'), upperEdgePass: false },
    wallToSettled: { zone: deriveZoneForTest(bundle.coldDeck, 'wallToSettled'), upperEdgePass: false },
  };
  return {
    schemaVersion: M2_FORMAL_SCHEMA_VERSION,
    kind: M2_FORMAL_REPORT_KIND,
    milestone: M2_FORMAL_MILESTONE,
    generatedAt: FIXED_GENERATED_AT,
    windowValid: true,
    exclusiveWindow: true,
    outerMeta,
    coldDeck: bundle.coldDeck,
    p0: bundle.p0,
    pageErrors: bundle.pageErrors,
    circuitDrill: bundle.circuitDrill,
    env: bundle.env,
    evidenceLayers: bundle.evidenceLayers,
    intervalRuling: ir,
    disclosure: bundle.disclosure,
  };
}

// ---------------------------------------------------------------------------
// Producer: happy path / freezing / isolation.
// ---------------------------------------------------------------------------

test('producer: 合法 outerMeta + 合法 bundle 产出 audit-m2-formal-gate-report/1、深冻结并 round-trip 通过 M339 evaluator', () => {
  const input = deepFreeze({
    outerMeta: makeValidOuterMeta(),
    bundle: makeGoodBundle(),
    generatedAt: FIXED_GENERATED_AT,
  });
  const snapshot = JSON.stringify(input);
  const result = produceM2FormalGateReport(input);

  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(JSON.stringify(input), snapshot, 'producer 不得修改输入');

  assert.deepEqual(result.report, makeGoodReport());
  assert.equal(result.report.schemaVersion, 'audit-m2-formal-gate-report/1');
  assert.equal(result.report.kind, 'audit-m2-formal-gate-report');
  assert.equal(result.report.milestone, 'M2');
  assert.equal(result.report.windowValid, true);
  assert.equal(result.report.exclusiveWindow, true);
  assert.deepEqual(result.report.intervalRuling, {
    frameMs: { zone: 'target-pass', upperEdgePass: false },
    wallToSettled: { zone: 'target-pass', upperEdgePass: false },
  });

  assert.equal(result.schema.ok, true, JSON.stringify(result.schema.errors));
  assert.equal(validateM2ReportSchema(result.report).ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(result.report)), makeGoodReport());

  // Output is deep-frozen; input objects are never aliased into the report.
  assertDeepFrozen(result.report);
  assertDeepFrozen(result.schema);
  assertDeepFrozen(result.verdict);
  assert.notEqual(result.report.outerMeta, input.outerMeta);
  assert.notEqual(result.report.coldDeck, input.bundle.coldDeck);
  assert.notEqual(result.report.circuitDrill, input.bundle.circuitDrill);
  assert.notEqual(result.report.env, input.bundle.env);
  assert.notEqual(result.report.disclosure, input.bundle.disclosure);
  assert.throws(() => { result.report.coldDeck.frameMs.median = 1; }, TypeError);
  assert.throws(() => { result.verdict.gates[0].status = 'tampered'; }, TypeError);

  assert.equal(result.verdict.formalPass, true, JSON.stringify(result.verdict.rejectedReasons));
  assert.equal(result.verdict.accepted, true);
  assert.equal(result.verdict.window.source, 'outerMeta-verified');
  assert.equal(result.verdict.window.verifiedWindowValid, true);
  assert.equal(result.verdict.window.verifiedExclusiveWindow, true);
  assert.deepEqual(result.verdict.window.failedChecks, []);
  assert.equal(M2_FORMAL_REQUIRED_GATE_COUNT, 15);
  assert.equal(result.verdict.summary.totalCount, M2_FORMAL_REQUIRED_GATE_COUNT);
  assert.equal(result.verdict.summary.passedCount, M2_FORMAL_REQUIRED_GATE_COUNT);
  assert.equal(result.verdict.summary.failedCount, 0);
  assert.deepEqual(result.verdict.rejectedReasons, []);

  const evaluatedAgain = evaluateM2FormalGateReport(JSON.parse(JSON.stringify(result.report)));
  assert.equal(evaluatedAgain.formalPass, result.verdict.formalPass);
  assert.deepEqual(evaluatedAgain.gates, result.verdict.gates);
  assert.deepEqual(evaluatedAgain.summary, result.verdict.summary);

  assert.deepEqual(M2_FORMAL_PRODUCER.sectionNames, ['coldDeck', 'p0', 'pageErrors', 'circuitDrill']);
  assert.deepEqual(M2_FORMAL_PRODUCER.companionInputNames, ['env', 'evidenceLayers', 'disclosure']);
  assert.equal(M2_FORMAL_PRODUCER.bundleSchemaVersion, 'audit-m2-measurement-bundle/1');
  assert.deepEqual(M2_TIER_COUNT_KEYS, ['slotPatch', 'componentLocal', 'domFallback', 'pinnedL3']);
});

test('producer: 多次调用返回互不共享引用的全新对象图，事后改输入不影响已产出报告', () => {
  const outerMeta = makeValidOuterMeta();
  const bundle = makeGoodBundle();
  const input = { outerMeta, bundle, generatedAt: FIXED_GENERATED_AT };
  const snapshot = JSON.stringify(input);

  const first = produceM2FormalGateReport(input);
  const second = produceM2FormalGateReport(input);
  assert.equal(first.ok, true, JSON.stringify(first.errors));
  assert.equal(second.ok, true, JSON.stringify(second.errors));
  assert.deepEqual(first.report, second.report);
  assert.notEqual(first.report, second.report);
  assert.notEqual(first.report.coldDeck, second.report.coldDeck);
  assert.notEqual(first.report.outerMeta, second.report.outerMeta);
  assert.notEqual(first.report.disclosure, second.report.disclosure);
  assert.notEqual(first.verdict, second.verdict);
  assert.equal(JSON.stringify(input), snapshot, 'produce 不得修改输入');

  outerMeta.scriptExitCode = 9;
  bundle.coldDeck.frameMs.median = 999;
  bundle.disclosure.liveFields.push({ probe: 'x', field: 'y' });
  assert.deepEqual(first.report, makeGoodReport(), '事后修改输入不得污染已产出的冻结报告');
});

// ---------------------------------------------------------------------------
// Producer: companions / nested container / normalization.
// ---------------------------------------------------------------------------

test('producer: 伴随输入 env/evidenceLayers/disclosure 可单独提供，一致接受、冲突拒绝、双向缺失拒绝', () => {
  const good = makeGoodReport();
  const companions = {
    env: makeEnv(),
    evidenceLayers: makeEvidenceLayers(),
    disclosure: makeDisclosure(),
  };
  const bundleOnly = makeGoodBundle((b) => {
    delete b.env;
    delete b.evidenceLayers;
    delete b.disclosure;
  });

  const fromCompanions = produce({ bundle: bundleOnly, ...structuredClone(companions) });
  assert.equal(fromCompanions.ok, true, JSON.stringify(fromCompanions.errors));
  assert.deepEqual(fromCompanions.report, good);

  const sameBoth = produce({ bundle: makeGoodBundle(), ...structuredClone(companions) });
  assert.equal(sameBoth.ok, true, JSON.stringify(sameBoth.errors));
  assert.deepEqual(sameBoth.report, good);

  const conflictEnv = makeEnv({ chrome: { version: '160.0.0.0' } });
  const conflict = produce({ bundle: makeGoodBundle(), env: conflictEnv });
  assertProducerRejected(conflict, 'conflict', 'env');

  const conflictDisclosure = makeDisclosure({ ignoreRects: true });
  const conflictDiscRes = produce({ bundle: makeGoodBundle(), disclosure: conflictDisclosure });
  assertProducerRejected(conflictDiscRes, 'conflict', 'disclosure');

  const missingAll = produce({ bundle: bundleOnly });
  assertProducerRejected(missingAll, 'missing-input', 'env');
  assertProducerRejected(missingAll, 'missing-input', 'evidenceLayers');
  assertProducerRejected(missingAll, 'missing-input', 'disclosure');

  const nullEnv = produce({ bundle: bundleOnly, env: null, evidenceLayers: makeEvidenceLayers(), disclosure: makeDisclosure() });
  assertSchemaRejected(nullEnv, 'env', 'invalid-type');
});

test('producer: bundle.measurements 容器归一化、顶层/容器相等接受、冲突拒绝', () => {
  const nested = makeGoodBundle();
  const sections = {};
  for (const name of M2_BUNDLE_SECTION_NAMES) {
    sections[name] = nested[name];
    delete nested[name];
  }
  nested.measurements = sections;
  const nestedRes = produce({ bundle: nested });
  assert.equal(nestedRes.ok, true, JSON.stringify(nestedRes.errors));
  assert.deepEqual(nestedRes.report, makeGoodReport());

  const bothEqual = makeGoodBundle();
  const mirrored = {};
  for (const name of M2_BUNDLE_SECTION_NAMES) mirrored[name] = structuredClone(bothEqual[name]);
  bothEqual.measurements = mirrored;
  const equalRes = produce({ bundle: bothEqual });
  assert.equal(equalRes.ok, true, JSON.stringify(equalRes.errors));
  assert.deepEqual(equalRes.report, makeGoodReport());

  const conflictColdDeck = makeGoodBundle((b) => {
    b.measurements = { coldDeck: makeColdDeck({ syncMs: 9.9 }) };
  });
  assertProducerRejected(produce({ bundle: conflictColdDeck }), 'bundle-duplicate-conflict', 'coldDeck');

  const conflictTier = makeGoodBundle((b) => {
    b.tierCounts = { slotPatch: 1, componentLocal: 2, domFallback: 3, pinnedL3: 4 };
    b.measurements = { tierCounts: { slotPatch: 1, componentLocal: 2, domFallback: 3, pinnedL3: 5 } };
  });
  assertProducerRejected(produce({ bundle: conflictTier }), 'bundle-duplicate-conflict', 'tierCounts');

  const conflictIrr = makeGoodBundle((b) => {
    b.intervalRuling = {
      frameMs: { zone: 'target-pass', upperEdgePass: false },
      wallToSettled: { zone: 'target-pass', upperEdgePass: false },
    };
    b.measurements = {
      intervalRuling: {
        frameMs: { zone: 'target-pass', upperEdgePass: false },
        wallToSettled: { zone: 'target-pass', upperEdgePass: false, note: 'different' },
      },
    };
  });
  assertProducerRejected(produce({ bundle: conflictIrr }), 'bundle-duplicate-conflict', 'intervalRuling');
});

test('normalizer: normalizeM2MeasurementBundle 克隆并归一化 4 测量段 + 3 伴随段，拒绝非 M2 bundle/旧报告', () => {
  const bundle = makeGoodBundle();
  const norm = normalizeM2MeasurementBundle(bundle);
  assert.equal(norm.ok, true, JSON.stringify(norm.errors));
  assert.equal(norm.schemaVersion, M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION);
  assert.equal(norm.identityOk, true);
  assert.deepEqual(Object.keys(norm.measurements).sort(), [...M2_MEASUREMENT_SECTION_NAMES].sort());
  assert.deepEqual(Object.keys(norm).filter((k) => M2_COMPANION_INPUT_NAMES.includes(k)).sort(), ['disclosure', 'env', 'evidenceLayers']);
  for (const name of M2_BUNDLE_SECTION_NAMES) {
    const fromNorm = name === 'coldDeck' || name === 'p0' || name === 'pageErrors' || name === 'circuitDrill'
      ? norm.measurements[name]
      : norm[name];
    assert.deepEqual(fromNorm, bundle[name]);
  }
  norm.measurements.coldDeck.frameMs.median = 99;
  assert.notEqual(bundle.coldDeck.frameMs.median, 99, 'normalizer 输出必须与输入隔离');

  const legacy = normalizeM2MeasurementBundle(JSON.parse(fs.readFileSync(`${AUDIT_DIR}/reports/baseline/m0b-clean-window-attempt-5-formal.json`, 'utf8')));
  assert.equal(legacy.ok, false);
  assert.equal(legacy.identityOk, false);
  assert.ok(hasError(legacy, 'bundle-schema-unsupported', 'bundle.schemaVersion'));

  const blocks = normalizeM2MeasurementBundle(JSON.parse(fs.readFileSync(`${AUDIT_DIR}/reports/baseline/c8b2f04-four-blocks.json`, 'utf8')));
  assert.equal(blocks.ok, false);
  assert.ok(hasError(blocks, 'bundle-schema-unsupported', 'bundle.schemaVersion'));

  const m1Schema = normalizeM2MeasurementBundle({ schemaVersion: 'audit-m1-measurement-bundle/1' });
  assert.equal(m1Schema.ok, false);
  assert.equal(m1Schema.identityOk, false);
  assert.ok(hasError(m1Schema, 'bundle-schema-unsupported', 'bundle.schemaVersion'));

  const badKind = produce({ bundle: makeGoodBundle((b) => { b.kind = 'audit-m2-measurement-bundle/x'; }) });
  assertProducerRejected(badKind, 'bundle-kind-mismatch', 'bundle.kind');

  for (const name of M2_MEASUREMENT_SECTION_NAMES) {
    const res = produce({ bundle: makeGoodBundle((b) => { delete b[name]; }) });
    assertProducerRejected(res, 'missing-measurement', name);
  }

  const missingContainer = produce({ bundle: makeGoodBundle((b) => { b.measurements = 'nope'; }) });
  assertProducerRejected(missingContainer, 'invalid-type', 'bundle.measurements');
});

// ---------------------------------------------------------------------------
// Producer: circuit-drill/1 adapter (M340 -> M339 flat node).
// ---------------------------------------------------------------------------

test('producer: circuitDrill 接受真实 M340 circuit-drill/1 段并经适配器映射，通过 M339 四道熔断门', () => {
  const section = buildCircuitDrillSection(runNodeCircuitDrill(), runWindowResetDrill(), undefined);
  assert.equal(section.schemaVersion, 'circuit-drill/1');
  assert.equal(section.summary.ok, true);

  const res = produce({ bundle: makeGoodBundle((b) => { b.circuitDrill = section; }) });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.deepEqual(res.report.circuitDrill, {
    windowMs: 1000,
    pinThreshold: 5,
    l3FallbackCount: section.drill.forcedL3Events.length,
    pinnedToL3: true,
    pinnedAtFallback: 6,
    irAttemptsWhilePinned: 0,
    offscreenUnpinVerified: true,
    pinnedAfterOffscreen: false,
    probeComplexity: {
      complexity: 'O(changed-slots)',
      wholeTreeSignaturePerFrame: false,
      changedSlotsCounts: section.probe.rows.map((r) => r.changedSlots),
      probeIterations: section.probe.rows.map((r) => r.strideVisitsPerCall),
    },
  });
  assert.equal(validateM2ReportSchema(res.report).ok, true, JSON.stringify(validateM2ReportSchema(res.report).errors));
  assert.equal(res.verdict.formalPass, true, JSON.stringify(res.verdict.rejectedReasons));
  for (const id of ['circuit-l3-pin', 'circuit-ir-retry-zero', 'circuit-offscreen-unpin', 'circuit-probe-complexity']) {
    assert.equal(gateById(res.verdict, id).status, 'pass', id);
  }
  assertDeepFrozen(res.report.circuitDrill);
});

test('producer: circuit-drill/1 未全绿/探针跳过/浏览器臂矛盾/版本不符全部拒绝（不造绿）', () => {
  const skipped = buildCircuitDrillSection(runNodeCircuitDrill({ skipProbe: true }), runWindowResetDrill(), undefined);
  assert.equal(skipped.summary.ok, false);
  assertProducerRejected(
    produce({ bundle: makeGoodBundle((b) => { b.circuitDrill = skipped; }) }),
    'circuit-drill-not-green',
    'circuitDrill',
  );

  const red = buildCircuitDrillSection(runNodeCircuitDrill(), runWindowResetDrill(), undefined);
  red.checks[0] = { ...red.checks[0], ok: false };
  red.summary.ok = false;
  red.summary.nodeOk = false;
  red.summary.failedChecks = [red.checks[0].id];
  assertProducerRejected(
    produce({ bundle: makeGoodBundle((b) => { b.circuitDrill = red; }) }),
    'circuit-drill-not-green',
    'circuitDrill',
  );

  const browserLie = buildCircuitDrillSection(runNodeCircuitDrill(), runWindowResetDrill(), undefined);
  browserLie.browser = { status: 'not-run', ok: true, reason: 'tampered', checks: [] };
  assertProducerRejected(
    produce({ bundle: makeGoodBundle((b) => { b.circuitDrill = browserLie; }) }),
    'circuit-drill-not-green',
    'circuitDrill',
  );

  const badVersion = produce({
    bundle: makeGoodBundle((b) => { b.circuitDrill = { ...makeCircuitDrill(), schemaVersion: 'circuit-drill/2' }; }),
  });
  assertProducerRejected(badVersion, 'circuit-drill-schema-unsupported', 'circuitDrill.schemaVersion');

  // A flat M339 node claiming circuit-drill/1 identity is not a real drill section.
  const flatClaimingVersion = produce({
    bundle: makeGoodBundle((b) => { b.circuitDrill = { ...makeCircuitDrill(), schemaVersion: 'circuit-drill/1' }; }),
  });
  assertProducerRejected(flatClaimingVersion, 'circuit-drill-not-green', 'circuitDrill');
});

// ---------------------------------------------------------------------------
// Producer: tierCounts disclosure.
// ---------------------------------------------------------------------------

test('producer: tierCounts 披露校验与合并（disclosure/bundle 冲突、NaN/负数/缺键拒绝）', () => {
  const tiers = { slotPatch: 120, componentLocal: 8, domFallback: 0, pinnedL3: 0 };

  const inDisclosure = produce({
    bundle: makeGoodBundle((b) => { b.disclosure.tierCounts = structuredClone(tiers); }),
  });
  assert.equal(inDisclosure.ok, true, JSON.stringify(inDisclosure.errors));
  assert.deepEqual(inDisclosure.report.disclosure.tierCounts, tiers);
  assert.equal(inDisclosure.verdict.formalPass, true, JSON.stringify(inDisclosure.verdict.rejectedReasons));

  const bundleTier = produce({ bundle: makeGoodBundle((b) => { b.tierCounts = structuredClone(tiers); }) });
  assert.equal(bundleTier.ok, true, JSON.stringify(bundleTier.errors));
  assert.deepEqual(bundleTier.report.disclosure.tierCounts, tiers);
  assert.deepEqual({ ...bundleTier.report.disclosure, tierCounts: undefined }, { ...makeDisclosure(), tierCounts: undefined });

  const bothEqual = produce({
    bundle: makeGoodBundle((b) => {
      b.tierCounts = structuredClone(tiers);
      b.disclosure.tierCounts = structuredClone(tiers);
    }),
  });
  assert.equal(bothEqual.ok, true, JSON.stringify(bothEqual.errors));

  const conflict = produce({
    bundle: makeGoodBundle((b) => {
      b.tierCounts = structuredClone(tiers);
      b.disclosure.tierCounts = { ...tiers, slotPatch: 999 };
    }),
  });
  assertProducerRejected(conflict, 'conflict', 'disclosure.tierCounts');

  const nanTier = produce({
    bundle: makeGoodBundle((b) => { b.disclosure.tierCounts = { ...tiers, slotPatch: Number.NaN }; }),
  });
  assertProducerRejected(nanTier, 'invalid-tier-counts', 'disclosure.tierCounts.slotPatch');

  const negTier = produce({ bundle: makeGoodBundle((b) => { b.tierCounts = { ...tiers, componentLocal: -1 }; }) });
  assertProducerRejected(negTier, 'invalid-tier-counts', 'tierCounts.componentLocal');

  const missingKey = produce({
    bundle: makeGoodBundle((b) => {
      b.disclosure.tierCounts = { slotPatch: 1, componentLocal: 2, domFallback: 3 };
    }),
  });
  assertProducerRejected(missingKey, 'invalid-tier-counts', 'disclosure.tierCounts.pinnedL3');

  const notObject = produce({ bundle: makeGoodBundle((b) => { b.disclosure.tierCounts = 'nope'; }) });
  assertProducerRejected(notObject, 'invalid-tier-counts', 'disclosure.tierCounts');
});

// ---------------------------------------------------------------------------
// Producer: intervalRuling derivation / approval / no-go / zone conflict.
// ---------------------------------------------------------------------------

test('producer: intervalRuling 自动推导——上沿未批准诚实拒绝、显式批准通过、缺 approvedBy 被 schema 拒绝', () => {
  const upperBundle = (extra) => makeGoodBundle((b) => {
    b.coldDeck.frameMs = { median: 22, p95: 24, samples: [20.1, 21.0, 22.0, 23.2, 24.0] };
    if (extra) extra(b);
  });

  const bare = produce({ bundle: upperBundle() });
  assert.equal(bare.ok, true, JSON.stringify(bare.errors));
  assert.deepEqual(bare.report.intervalRuling, {
    frameMs: { zone: 'upper-edge', upperEdgePass: false },
    wallToSettled: { zone: 'target-pass', upperEdgePass: false },
  });
  assertHonestReject(bare, 'upper-edge-not-approved', 'upper-edge bare');
  assert.equal(bare.verdict.interval.frameMs.zone, 'upper-edge');
  assert.equal(gateById(bare.verdict, 'cold-deck-frame-ms').reason, 'upper-edge-not-approved');
  assert.equal(gateById(bare.verdict, 'interval-ruling').status, 'fail');

  const approved = produce({
    bundle: upperBundle((b) => {
      b.intervalRuling = {
        frameMs: {
          zone: 'upper-edge',
          upperEdgePass: true,
          approvedBy: 'Chief',
          decisionRef: 'DECISIONS.md#m346-upper-edge-approval',
        },
        wallToSettled: { zone: 'target-pass', upperEdgePass: false },
      };
    }),
  });
  assert.equal(approved.ok, true, JSON.stringify(approved.errors));
  assert.equal(approved.verdict.formalPass, true, JSON.stringify(approved.verdict.rejectedReasons));
  assert.equal(gateById(approved.verdict, 'cold-deck-frame-ms').status, 'pass');
  assert.equal(gateById(approved.verdict, 'cold-deck-frame-ms').reason, 'upper-edge-pass');
  assert.equal(gateById(approved.verdict, 'interval-ruling').status, 'pass');
  assert.ok(approved.verdict.warnings.some((w) => w.includes('upper-edge-pass')));

  const missingApprover = produce({
    bundle: upperBundle((b) => {
      b.intervalRuling = {
        frameMs: { zone: 'upper-edge', upperEdgePass: true, decisionRef: 'DECISIONS.md#x' },
        wallToSettled: { zone: 'target-pass', upperEdgePass: false },
      };
    }),
  });
  assertSchemaRejected(missingApprover, 'intervalRuling.frameMs.approvedBy', 'missing-field');

  const missingDecision = produce({
    bundle: upperBundle((b) => {
      b.intervalRuling = {
        frameMs: { zone: 'upper-edge', upperEdgePass: true, approvedBy: 'Chief' },
        wallToSettled: { zone: 'target-pass', upperEdgePass: false },
      };
    }),
  });
  assertSchemaRejected(missingDecision, 'intervalRuling.frameMs.decisionRef', 'missing-field');
});

test('producer: intervalRuling no-go 一律拒绝、zone 自报矛盾拒绝、target-pass 误报 upperEdgePass 拒绝', () => {
  const noGo = produce({
    bundle: makeGoodBundle((b) => {
      b.coldDeck.frameMs = { median: 26, p95: 28, samples: [25.5, 26.0, 27.1, 28.0] };
    }),
  });
  assert.equal(noGo.ok, true, JSON.stringify(noGo.errors));
  assert.equal(noGo.report.coldDeck.frameMs.median, 26, '诚实报告保留超门实测值');
  assert.deepEqual(noGo.report.intervalRuling.frameMs, { zone: 'no-go', upperEdgePass: false });
  assertHonestReject(noGo, 'interval-no-go', 'no-go');
  assert.equal(gateById(noGo.verdict, 'cold-deck-frame-ms').status, 'fail');
  assert.equal(gateById(noGo.verdict, 'cold-deck-frame-ms').reason, 'threshold-exceeded');
  assert.equal(gateById(noGo.verdict, 'interval-ruling').reason, 'no-go');

  const wallNoGo = produce({
    bundle: makeGoodBundle((b) => {
      b.coldDeck.wallToSettled = { median: 55, p95: 58, samples: [50.0, 52.5, 55.0, 58.2] };
    }),
  });
  assert.equal(wallNoGo.ok, true, JSON.stringify(wallNoGo.errors));
  assert.equal(wallNoGo.report.intervalRuling.wallToSettled.zone, 'no-go');
  assertHonestReject(wallNoGo, 'interval-no-go', 'wallToSettled no-go');

  const zoneLie = produce({
    bundle: makeGoodBundle((b) => {
      b.coldDeck.frameMs = { median: 22, p95: 24, samples: [20.1, 22.0, 24.0] };
      b.intervalRuling = {
        frameMs: { zone: 'target-pass', upperEdgePass: false },
        wallToSettled: { zone: 'target-pass', upperEdgePass: false },
      };
    }),
  });
  assertProducerRejected(zoneLie, 'interval-ruling-zone-mismatch', 'intervalRuling.frameMs.zone');

  const invalidZone = produce({
    bundle: makeGoodBundle((b) => {
      b.intervalRuling = {
        frameMs: { zone: 'mostly-fine', upperEdgePass: false },
        wallToSettled: { zone: 'target-pass', upperEdgePass: false },
      };
    }),
  });
  assertSchemaRejected(invalidZone, 'intervalRuling.frameMs.zone', 'invalid-value');

  const flagOnTarget = produce({
    bundle: makeGoodBundle((b) => {
      b.intervalRuling = {
        frameMs: { zone: 'target-pass', upperEdgePass: true, approvedBy: 'Chief', decisionRef: 'DECISIONS.md#x' },
        wallToSettled: { zone: 'target-pass', upperEdgePass: false },
      };
    }),
  });
  assertSchemaRejected(flagOnTarget, 'intervalRuling.frameMs.upperEdgePass', 'invalid-value');

  const missingWallRuling = produce({
    bundle: makeGoodBundle((b) => {
      b.intervalRuling = { frameMs: { zone: 'target-pass', upperEdgePass: false } };
    }),
  });
  assertSchemaRejected(missingWallRuling, 'intervalRuling.wallToSettled', 'missing-field');
});

test('producer: 区间边界闭区间（20/25/40/50）与越界推导精确', () => {
  const cases = [
    ['frameMs', 20, 'target-pass'],
    ['frameMs', 20.0001, 'upper-edge'],
    ['frameMs', 25, 'upper-edge'],
    ['frameMs', 25.0001, 'no-go'],
    ['wallToSettled', 40, 'target-pass'],
    ['wallToSettled', 40.0001, 'upper-edge'],
    ['wallToSettled', 50, 'upper-edge'],
    ['wallToSettled', 50.0001, 'no-go'],
  ];
  for (const [metric, value, expectedZone] of cases) {
    const res = produce({
      bundle: makeGoodBundle((b) => {
        b.coldDeck[metric] = { median: value, p95: value };
      }),
    });
    assert.equal(res.ok, true, `${metric}=${value}: ${JSON.stringify(res.errors)}`);
    assert.equal(res.report.intervalRuling[metric].zone, expectedZone, `${metric}=${value} 推导区间`);
    assert.equal(res.verdict.interval[metric].zone, expectedZone, `${metric}=${value} evaluator 区间`);
  }
});

// ---------------------------------------------------------------------------
// Producer: coldDeck malformed / NaN / Infinity / -0.
// ---------------------------------------------------------------------------

test('producer: coldDeck 缺失/畸形/NaN/Infinity/乱序 fail-closed，-0 与 schema 语义等价', () => {
  assertProducerRejected(
    produce({ bundle: makeGoodBundle((b) => { delete b.coldDeck; }) }),
    'missing-measurement',
    'coldDeck',
  );
  assertProducerRejected(
    produce({ bundle: makeGoodBundle((b) => { b.coldDeck = null; }) }),
    'invalid-type',
    'coldDeck',
  );
  assertProducerRejected(
    produce({ bundle: makeGoodBundle((b) => { b.coldDeck = 'nope'; }) }),
    'invalid-type',
    'coldDeck',
  );
  assertProducerRejected(
    produce({ bundle: makeGoodBundle((b) => { b.coldDeck.frameMs = { median: Number.NaN, p95: 18 }; }) }),
    'invalid-type',
    'coldDeck.frameMs.median',
  );
  assertProducerRejected(
    produce({ bundle: makeGoodBundle((b) => { b.coldDeck.frameMs = { median: 15, p95: Number.POSITIVE_INFINITY }; }) }),
    'invalid-type',
    'coldDeck.frameMs.p95',
  );
  assertProducerRejected(
    produce({ bundle: makeGoodBundle((b) => { b.coldDeck.frameMs = { median: 20, p95: 10 }; }) }),
    'invalid-order',
    'coldDeck.frameMs',
  );
  assertProducerRejected(
    produce({ bundle: makeGoodBundle((b) => { b.coldDeck.frameMs = { median: 15 }; }) }),
    'missing-field',
    'coldDeck.frameMs.p95',
  );
  assertProducerRejected(
    produce({ bundle: makeGoodBundle((b) => { delete b.coldDeck.frameMs; }) }),
    'missing-field',
    'coldDeck.frameMs',
  );

  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.coldDeck.syncMs = Number.NaN; }) }),
    'coldDeck.syncMs',
    'invalid-type',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.coldDeck.rowT = -1; }) }),
    'coldDeck.rowT',
    'invalid-type',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { delete b.coldDeck.nativeDist; }) }),
    'coldDeck.nativeDist',
    'missing-field',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.coldDeck.nativeDist.frameMs = { median: 30, p95: 20 }; }) }),
    'coldDeck.nativeDist.frameMs',
    'invalid-order',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.coldDeck.frameMs.samples = []; }) }),
    'coldDeck.frameMs.samples',
    'invalid-value',
  );

  const negativeZero = produce({
    bundle: makeGoodBundle((b) => { b.coldDeck.frameMs = { median: -0, p95: 0 }; }),
  });
  assert.equal(negativeZero.ok, true, JSON.stringify(negativeZero.errors));
  assert.equal(Object.is(negativeZero.report.coldDeck.frameMs.median, -0), true, '-0 原样保留（与 schema -0>=0 语义一致）');
  assert.equal(negativeZero.verdict.formalPass, true, JSON.stringify(negativeZero.verdict.rejectedReasons));
  const roundTripped = JSON.parse(JSON.stringify(negativeZero.report));
  assert.equal(Object.is(roundTripped.coldDeck.frameMs.median, 0), true, 'JSON round-trip 后 -0 规范化为 0');
  assert.equal(evaluateM2FormalGateReport(roundTripped).formalPass, true);
});

// ---------------------------------------------------------------------------
// Producer: p0 / pageErrors.
// ---------------------------------------------------------------------------

test('producer: p0 缺失/畸形 schema 拒绝，未达 100%/截断/only 泄漏诚实拒绝', () => {
  assertSchemaRejected(produce({ bundle: makeGoodBundle((b) => { b.p0 = null; }) }), 'p0', 'invalid-type');
  assertSchemaRejected(produce({ bundle: makeGoodBundle((b) => { b.p0 = 'x'; }) }), 'p0', 'invalid-type');
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.p0.games = ['clash-royale']; }) }),
    'p0.games',
    'missing-field',
  );
  assertSchemaRejected(produce({ bundle: makeGoodBundle((b) => { b.p0.games = []; }) }), 'p0.games', 'invalid-value');
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.p0.games = ['clash-royale', 'boxhead', 'clash-royale']; }) }),
    'p0.games[2]',
    'duplicate-value',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.p0.games = ['clash-royale', 'boxhead', 'not-a-game']; }) }),
    'p0.games[2]',
    'invalid-value',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.p0.snapshot.ignoreRects = true; }) }),
    'p0.snapshot.ignoreRects',
    'invalid-value',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { delete b.p0.snapshot.ignoreRects; }) }),
    'p0.snapshot.ignoreRects',
    'missing-field',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.p0.snapshot.compared = 0; }) }),
    'p0.snapshot.compared',
    'invalid-value',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.p0.snapshot.passed = 35; }) }),
    'p0.snapshot.passed',
    'invalid-value',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.p0.snapshot.compared = Number.NaN; }) }),
    'p0.snapshot.compared',
    'invalid-type',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.p0.snapshot.compared = Number.POSITIVE_INFINITY; }) }),
    'p0.snapshot.compared',
    'invalid-type',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.p0.events.passed = 29; }) }),
    'p0.events.passed',
    'invalid-value',
  );
  const eventsMismatch = produce({ bundle: makeGoodBundle((b) => { b.p0.events.passed = 27; }) });
  assertHonestReject(eventsMismatch, 'p0-not-full-pass', 'events mismatch');
  assert.equal(gateById(eventsMismatch.verdict, 'p0-events').reason, 'mismatch');

  const mismatch = produce({ bundle: makeGoodBundle((b) => { b.p0.snapshot.passed = 33; }) });
  assertHonestReject(mismatch, 'p0-not-full-pass', 'snapshot mismatch');
  assert.equal(gateById(mismatch.verdict, 'p0-snapshot').reason, 'mismatch');

  const truncatedSnap = produce({ bundle: makeGoodBundle((b) => { b.p0.snapshot.truncated = 1; }) });
  assertHonestReject(truncatedSnap, 'p0-not-full-pass', 'snapshot truncated');
  assert.equal(gateById(truncatedSnap.verdict, 'p0-snapshot').reason, 'truncated');

  const truncatedEvents = produce({ bundle: makeGoodBundle((b) => { b.p0.events.truncated = 2; }) });
  assertHonestReject(truncatedEvents, 'p0-not-full-pass', 'events truncated');
  assert.equal(gateById(truncatedEvents.verdict, 'p0-events').reason, 'truncated');

  const onlyAdapted = produce({ bundle: makeGoodBundle((b) => { b.p0.snapshot.onlyAdapted = 1; }) });
  assertHonestReject(onlyAdapted, 'p0-not-full-pass', 'onlyAdapted');
  assert.equal(gateById(onlyAdapted.verdict, 'p0-snapshot').reason, 'only-adapted');

  const onlyReference = produce({ bundle: makeGoodBundle((b) => { b.p0.snapshot.onlyReference = 2; }) });
  assertHonestReject(onlyReference, 'p0-not-full-pass', 'onlyReference');
  assert.equal(gateById(onlyReference.verdict, 'p0-snapshot').reason, 'only-reference');
});

test('producer: pageErrors 9 款巡检缺项/畸形拒绝，measured=false/非零/合计不一致诚实拒绝', () => {
  assertProducerRejected(
    produce({ bundle: makeGoodBundle((b) => { delete b.pageErrors; }) }),
    'missing-measurement',
    'pageErrors',
  );
  assertSchemaRejected(produce({ bundle: makeGoodBundle((b) => { b.pageErrors = null; }) }), 'pageErrors', 'invalid-type');

  const missingGame = produce({
    bundle: makeGoodBundle((b) => {
      b.pageErrors.perGame = b.pageErrors.perGame.filter((g) => g.gameId !== 'boxhead');
    }),
  });
  assertSchemaRejected(missingGame, 'pageErrors.perGame', 'missing-game');

  const duplicateGame = produce({
    bundle: makeGoodBundle((b) => {
      b.pageErrors.perGame.push(structuredClone(b.pageErrors.perGame[0]));
    }),
  });
  assertSchemaRejected(duplicateGame, 'pageErrors.perGame[9].gameId', 'duplicate-value');

  const unknownGame = produce({
    bundle: makeGoodBundle((b) => {
      b.pageErrors.perGame[0].gameId = 'not-a-game';
    }),
  });
  assertSchemaRejected(unknownGame, 'pageErrors.perGame[0].gameId', 'invalid-value');

  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.pageErrors.pageErrorsTotal = Number.NaN; }) }),
    'pageErrors.pageErrorsTotal',
    'invalid-type',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.pageErrors.missingGames = 'boxhead'; }) }),
    'pageErrors.missingGames',
    'invalid-type',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.pageErrors.perGame[0].measured = 'yes'; }) }),
    'pageErrors.perGame[0].measured',
    'invalid-type',
  );

  const unknown = produce({
    bundle: makeGoodBundle((b) => {
      const entry = b.pageErrors.perGame.find((g) => g.gameId === 'random-dice');
      entry.measured = false;
      b.pageErrors.missingGames = ['random-dice'];
    }),
  });
  assertHonestReject(unknown, 'page-errors-not-green', 'measured=false unknown');
  assert.equal(gateById(unknown.verdict, 'page-errors-sweep').reason, 'unknown');

  const inconsistentMissing = produce({
    bundle: makeGoodBundle((b) => {
      const entry = b.pageErrors.perGame.find((g) => g.gameId === 'random-dice');
      entry.measured = false;
      b.pageErrors.missingGames = [];
    }),
  });
  assertHonestReject(inconsistentMissing, 'page-errors-not-green', 'missingGames mismatch');
  assert.equal(gateById(inconsistentMissing.verdict, 'page-errors-sweep').reason, 'inconsistent');

  const oneError = produce({
    bundle: makeGoodBundle((b) => {
      b.pageErrors.perGame.find((g) => g.gameId === 'boxhead').pageErrors = 1;
      b.pageErrors.pageErrorsTotal = 1;
    }),
  });
  assertHonestReject(oneError, 'page-errors-not-green', 'pageErrors=1');
  assert.equal(gateById(oneError.verdict, 'page-errors-sweep').reason, 'nonzero');

  const totalsMismatch = produce({
    bundle: makeGoodBundle((b) => {
      b.pageErrors.pageErrorsTotal = 2;
    }),
  });
  assertHonestReject(totalsMismatch, 'page-errors-not-green', 'totals mismatch');
  assert.equal(gateById(totalsMismatch.verdict, 'page-errors-sweep').reason, 'inconsistent');
});

// ---------------------------------------------------------------------------
// Producer: circuitDrill flat node malformed / honest rejects.
// ---------------------------------------------------------------------------

test('producer: circuitDrill 扁平节点畸形 schema 拒绝，熔断/IR 重试/复杂度不达标诚实拒绝', () => {
  assertProducerRejected(
    produce({ bundle: makeGoodBundle((b) => { delete b.circuitDrill; }) }),
    'missing-measurement',
    'circuitDrill',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.circuitDrill.windowMs = 500; }) }),
    'circuitDrill.windowMs',
    'invalid-value',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.circuitDrill.pinThreshold = 4; }) }),
    'circuitDrill.pinThreshold',
    'invalid-value',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { delete b.circuitDrill.probeComplexity; }) }),
    'circuitDrill.probeComplexity',
    'missing-field',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.circuitDrill.probeComplexity.complexity = 'O(N)'; }) }),
    'circuitDrill.probeComplexity.complexity',
    'invalid-value',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.circuitDrill.probeComplexity.wholeTreeSignaturePerFrame = true; }) }),
    'circuitDrill.probeComplexity.wholeTreeSignaturePerFrame',
    'invalid-value',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.circuitDrill.probeComplexity.changedSlotsCounts = [1, 100, 200, 400]; }) }),
    'circuitDrill.probeComplexity.changedSlotsCounts[0]',
    'invalid-value',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.circuitDrill.probeComplexity.changedSlotsCounts = [0, 100, 100, 400]; }) }),
    'circuitDrill.probeComplexity.changedSlotsCounts[2]',
    'invalid-order',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.circuitDrill.probeComplexity.changedSlotsCounts = [0, 100]; }) }),
    'circuitDrill.probeComplexity.changedSlotsCounts',
    'invalid-value',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.circuitDrill.probeComplexity.probeIterations = [0, 100]; }) }),
    'circuitDrill.probeComplexity.probeIterations',
    'invalid-value',
  );

  const notPinned = produce({ bundle: makeGoodBundle((b) => { b.circuitDrill.pinnedToL3 = false; }) });
  assertHonestReject(notPinned, 'circuit-drill-failed', 'not pinned');
  assert.equal(gateById(notPinned.verdict, 'circuit-l3-pin').reason, 'not-pinned');

  const tooFewFallbacks = produce({ bundle: makeGoodBundle((b) => { b.circuitDrill.l3FallbackCount = 5; }) });
  assertHonestReject(tooFewFallbacks, 'circuit-drill-failed', 'too few fallbacks');
  assert.equal(gateById(tooFewFallbacks.verdict, 'circuit-l3-pin').reason, 'pin-not-triggered');

  const wrongOrdinal = produce({ bundle: makeGoodBundle((b) => { b.circuitDrill.pinnedAtFallback = 5; }) });
  assertHonestReject(wrongOrdinal, 'circuit-drill-failed', 'pin ordinal');
  assert.equal(gateById(wrongOrdinal.verdict, 'circuit-l3-pin').reason, 'pin-ordinal');

  const irRetry = produce({ bundle: makeGoodBundle((b) => { b.circuitDrill.irAttemptsWhilePinned = 2; }) });
  assertHonestReject(irRetry, 'circuit-drill-failed', 'IR retry while pinned');
  assert.equal(gateById(irRetry.verdict, 'circuit-ir-retry-zero').reason, 'nonzero');

  const noUnpin = produce({ bundle: makeGoodBundle((b) => { b.circuitDrill.offscreenUnpinVerified = false; }) });
  assertHonestReject(noUnpin, 'circuit-drill-failed', 'unpin unverified');
  assert.equal(gateById(noUnpin.verdict, 'circuit-offscreen-unpin').reason, 'unpin-not-verified');

  const staticProbe = produce({
    bundle: makeGoodBundle((b) => { b.circuitDrill.probeComplexity.probeIterations = [1, 100, 200, 400]; }),
  });
  assertHonestReject(staticProbe, 'circuit-drill-failed', 'static probe nonzero');
  assert.equal(gateById(staticProbe.verdict, 'circuit-probe-complexity').reason, 'static-not-zero');

  const nonLinear = produce({
    bundle: makeGoodBundle((b) => { b.circuitDrill.probeComplexity.probeIterations = [0, 101, 200, 400]; }),
  });
  assertHonestReject(nonLinear, 'circuit-drill-failed', 'non-linear probe');
  assert.equal(gateById(nonLinear.verdict, 'circuit-probe-complexity').reason, 'not-linear');
});

// ---------------------------------------------------------------------------
// Producer: env / evidenceLayers / disclosure.
// ---------------------------------------------------------------------------

test('producer: env manifest 畸形 schema 拒绝，Linux/Chrome160/SwiftShader 参考环境诚实拒绝', () => {
  assertProducerRejected(
    produce({ bundle: makeGoodBundle((b) => { delete b.env; }) }),
    'missing-input',
    'env',
  );
  assertSchemaRejected(produce({ bundle: makeGoodBundle((b) => { b.env = null; }) }), 'env', 'invalid-type');
  assertSchemaRejected(produce({ bundle: makeGoodBundle((b) => { b.env.os = []; }) }), 'env.os', 'invalid-type');
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.env.chrome.version = '159.0'; }) }),
    'env.chrome.version',
    'invalid-value',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.env.git.sha = 'xyz'; }) }),
    'env.git.sha',
    'invalid-value',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.env.bundles.runtimeSha256 = 'a'.repeat(63); }) }),
    'env.bundles.runtimeSha256',
    'invalid-value',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { delete b.env.wasm.fontSha256; }) }),
    'env.wasm.fontSha256',
    'missing-field',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { delete b.env.gpu.unmaskedRenderer; delete b.env.gpu.renderer; }) }),
    'env.gpu',
    'missing-field',
  );

  const linux = produce({ bundle: makeGoodBundle((b) => { b.env.os.platform = 'linux'; }) });
  assertHonestReject(linux, 'env-manifest-invalid', 'linux platform');
  assert.equal(gateById(linux.verdict, 'env-manifest').reason, 'os-mismatch');

  const chrome160 = produce({ bundle: makeGoodBundle((b) => { b.env.chrome.version = '160.0.0.0'; }) });
  assertHonestReject(chrome160, 'env-manifest-invalid', 'chrome 160');
  assert.equal(gateById(chrome160.verdict, 'env-manifest').reason, 'chrome-mismatch');

  const swiftshader = produce({
    bundle: makeGoodBundle((b) => {
      b.env.gpu = { unmaskedRenderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)' };
    }),
  });
  assertHonestReject(swiftshader, 'env-manifest-invalid', 'swiftshader');
  assert.equal(gateById(swiftshader.verdict, 'env-manifest').reason, 'gpu-mismatch');
});

test('producer: evidenceLayers / disclosure 畸形 schema 拒绝，缺区域/多报/live 字段缺失诚实拒绝', () => {
  assertProducerRejected(
    produce({ bundle: makeGoodBundle((b) => { delete b.evidenceLayers; }) }),
    'missing-input',
    'evidenceLayers',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.evidenceLayers.measured = []; }) }),
    'evidenceLayers.measured',
    'invalid-value',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { delete b.evidenceLayers.unverified; }) }),
    'evidenceLayers.unverified',
    'missing-field',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.evidenceLayers.measured = [123]; }) }),
    'evidenceLayers.measured',
    'invalid-type',
  );

  assertProducerRejected(
    produce({ bundle: makeGoodBundle((b) => { delete b.disclosure; }) }),
    'missing-input',
    'disclosure',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.disclosure.ignoreRects = true; }) }),
    'disclosure.ignoreRects',
    'invalid-value',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { delete b.disclosure.ignoreRects; }) }),
    'disclosure.ignoreRects',
    'missing-field',
  );
  assertSchemaRejected(
    produce({ bundle: makeGoodBundle((b) => { b.disclosure.regions[0].scope = 'whole-subtree'; }) }),
    'disclosure.regions[0].scope',
    'invalid-value',
  );
  assertSchemaRejected(
    produce({
      bundle: makeGoodBundle((b) => {
        b.disclosure.regions.push({ gameId: 'random-dice', selector: '#floaters', scope: 'child-subtree' });
      }),
    }),
    'disclosure.regions[1]',
    'duplicate-value',
  );

  const noRegion = produce({ bundle: makeGoodBundle((b) => { b.disclosure.regions = []; }) });
  assertHonestReject(noRegion, 'disclosure-invalid', 'missing region');
  assert.equal(gateById(noRegion.verdict, 'disclosure-declared').reason, 'missing-region');

  const extraRegion = produce({
    bundle: makeGoodBundle((b) => {
      b.disclosure.regions.push({ gameId: 'clash-royale', selector: '#screen-deck', scope: 'child-subtree' });
    }),
  });
  assertHonestReject(extraRegion, 'disclosure-invalid', 'extra region');
  assert.equal(gateById(extraRegion.verdict, 'disclosure-declared').reason, 'extra-region');

  const noLive = produce({ bundle: makeGoodBundle((b) => { b.disclosure.liveFields = []; }) });
  assertHonestReject(noLive, 'disclosure-invalid', 'missing live fields');
  assert.equal(gateById(noLive.verdict, 'disclosure-declared').reason, 'missing-live-field');

  const extraLive = produce({
    bundle: makeGoodBundle((b) => {
      b.disclosure.liveFields.push({ probe: 'battleState', field: 'zombiesText' });
    }),
  });
  assertHonestReject(extraLive, 'disclosure-invalid', 'extra live field');
  assert.equal(gateById(extraLive.verdict, 'disclosure-declared').reason, 'extra-live-field');
});

// ---------------------------------------------------------------------------
// Producer: outerMeta live re-verification / conflicts.
// ---------------------------------------------------------------------------

test('producer: outerMeta 缺失/探针失败/锁证据不足/自报冲突全部 fail-closed', () => {
  assertProducerRejected(produce({ outerMeta: undefined }), 'missing-input', 'outerMeta');
  assertProducerRejected(produce({ outerMeta: null }), 'invalid-type', 'outerMeta');

  const baseProbes = makeValidOuterMeta().probes;
  const badProbe = produce({
    outerMeta: makeValidOuterMeta({
      probes: { ...baseProbes, postWindow: { pass: true, ratioValues: [1.4] } },
    }),
  });
  assertProducerRejected(badProbe, 'outer-meta-window-invalid', 'outerMeta');
  const windowErr = badProbe.errors.find((e) => e.code === 'outer-meta-window-invalid');
  assert.ok(windowErr.failedChecks.includes('postWindowProbeWithin25Pct'), JSON.stringify(windowErr.failedChecks));

  const preProbe = produce({
    outerMeta: makeValidOuterMeta({
      probes: { ...baseProbes, preWindow: { pass: true, ratioValues: [0.5, 1.0] } },
    }),
  });
  assertProducerRejected(preProbe, 'outer-meta-window-invalid', 'outerMeta');

  const declaredFalse = produce({ outerMeta: makeValidOuterMeta({ windowValid: false }) });
  assertProducerRejected(declaredFalse, 'outer-meta-window-declaration-conflict', 'outerMeta.windowValid');

  const exclusiveFalse = produce({ outerMeta: makeValidOuterMeta({ exclusiveWindow: false }) });
  assertProducerRejected(exclusiveFalse, 'outer-meta-window-declaration-conflict', 'outerMeta.exclusiveWindow');

  const failedList = produce({ outerMeta: makeValidOuterMeta({ windowValidFailedChecks: ['probesPass'] }) });
  assertProducerRejected(failedList, 'outer-meta-failed-checks-conflict', 'outerMeta.windowValidFailedChecks');

  const checksFalse = produce({ outerMeta: makeValidOuterMeta({ windowValidChecks: { probesPass: false } }) });
  assertProducerRejected(checksFalse, 'outer-meta-failed-checks-conflict', 'outerMeta.windowValidChecks.probesPass');

  const fatal = produce({ outerMeta: makeValidOuterMeta({ fatalError: 'boom' }) });
  assertProducerRejected(fatal, 'outer-meta-fatal-error', 'outerMeta.fatalError');

  const noLock = produce({ outerMeta: makeValidOuterMeta({ lockCreatedByWrapper: false }) });
  assertProducerRejected(noLock, 'outer-meta-window-invalid', 'outerMeta');
  assertProducerRejected(noLock, 'outer-meta-exclusive-window-invalid', 'outerMeta');

  const lockDropped = produce({
    outerMeta: makeValidOuterMeta({ lockHeldThroughout: false, lockHeldThroughoutOuterRun: false }),
  });
  assertProducerRejected(lockDropped, 'outer-meta-window-invalid', 'outerMeta');
  assertProducerRejected(lockDropped, 'outer-meta-exclusive-window-invalid', 'outerMeta');

  const badExit = produce({ outerMeta: makeValidOuterMeta({ scriptExitCode: 1 }) });
  assertProducerRejected(badExit, 'outer-meta-window-invalid', 'outerMeta');

  const attempt1 = JSON.parse(fs.readFileSync(`${AUDIT_DIR}/reports/baseline/outerMeta-attempt-1.json`, 'utf8'));
  const attempt1Res = produce({ outerMeta: attempt1 });
  assert.equal(attempt1Res.ok, false);
  assert.equal(attempt1Res.report, null);
  assert.ok(
    hasError(attempt1Res, 'outer-meta-window-invalid') || hasError(attempt1Res, 'outer-meta-failed-checks-conflict'),
    JSON.stringify(attempt1Res.errors),
  );
});

test('producer: 归档 reports/baseline/outerMeta-attempt-5.json 现场复核通过并产出 schema 合法正式报告', () => {
  const archived = JSON.parse(fs.readFileSync(`${AUDIT_DIR}/reports/baseline/outerMeta-attempt-5.json`, 'utf8'));
  const result = produceM2FormalGateReport({
    outerMeta: archived,
    bundle: makeGoodBundle(),
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.report.outerMeta, archived);
  assert.equal(validateM2ReportSchema(result.report).ok, true);
  assert.equal(result.verdict.formalPass, true, JSON.stringify(result.verdict.rejectedReasons));
  assert.equal(result.verdict.window.source, 'outerMeta-verified');
  assert.equal(result.verdict.window.verifiedWindowValid, true);
  assert.equal(result.verdict.window.verifiedExclusiveWindow, true);
  assert.deepEqual(result.verdict.window.failedChecks, []);
});

test('producer: bundle 窗口声明冲突 / 自报裁决字段 / 内嵌 outerMeta 矛盾全部拒绝', () => {
  const conflictMutations = [
    ['windowValid=false', (b) => { b.windowValid = false; }, 'bundle.windowValid'],
    ['exclusiveWindow=false', (b) => { b.exclusiveWindow = false; }, 'bundle.exclusiveWindow'],
    ['chromeLockHeld=false', (b) => { b.chromeLockHeld = false; }, 'bundle.chromeLockHeld'],
    ['exclusivity.chromeLockHeld=false', (b) => { b.exclusivity = { chromeLockHeld: false, exclusiveWindowValid: true }; }, 'bundle.exclusivity.chromeLockHeld'],
    ['non-exclusive declaration', (b) => { b.windowDeclaration = '非独占参考窗'; }, 'bundle.windowDeclaration'],
    ['reference-only declaration', (b) => { b.windowDeclaration = 'reference-only window'; }, 'bundle.windowDeclaration'],
    ['windowValidFailedChecks non-empty', (b) => { b.windowValidFailedChecks = ['probesPass']; }, 'bundle.windowValidFailedChecks'],
  ];
  for (const [label, mutate, errorPath] of conflictMutations) {
    const res = produce({ bundle: makeGoodBundle(mutate) });
    assertProducerRejected(res, 'bundle-window-conflict', errorPath);
    assert.equal(res.ok, false, label);
  }

  const declaredTrue = produce({ bundle: makeGoodBundle((b) => { b.windowValid = true; b.windowDeclaration = '正式干净窗'; }) });
  assert.equal(declaredTrue.ok, true, JSON.stringify(declaredTrue.errors));

  for (const [key, value] of [['formalPass', true], ['accepted', true], ['pass', true], ['verdict', { formalPass: true }]]) {
    const res = produce({ bundle: makeGoodBundle((b) => { b[key] = value; }) });
    assertProducerRejected(res, 'forbidden-self-attestation-field', `bundle.${key}`);
  }

  const embeddedConflict = produce({
    bundle: makeGoodBundle((b) => {
      b.outerMeta = makeValidOuterMeta();
      b.outerMeta.note = 'different-from-input';
    }),
  });
  assertProducerRejected(embeddedConflict, 'outer-meta-conflict', 'bundle.outerMeta');

  const embeddedEqual = produce({ bundle: makeGoodBundle((b) => { b.outerMeta = makeValidOuterMeta(); }) });
  assert.equal(embeddedEqual.ok, true, JSON.stringify(embeddedEqual.errors));

  const embeddedWithoutInput = produce({
    outerMeta: undefined,
    bundle: makeGoodBundle((b) => { b.outerMeta = makeValidOuterMeta(); }),
  });
  assertProducerRejected(embeddedWithoutInput, 'outer-meta-conflict', 'bundle.outerMeta');
});

// ---------------------------------------------------------------------------
// Producer: malformed input hardening (prototypes, getters, cycles, snake_case).
// ---------------------------------------------------------------------------

test('producer: 原型继承/类实例/Object.create(null) 语义——只接受纯 JSON 对象，null 原型合法', () => {
  for (const bad of [null, undefined, [], 'x', 42]) {
    const res = produceM2FormalGateReport(bad);
    assert.equal(res.ok, false);
    assert.equal(res.report, null);
    assert.ok(res.errors.length > 0);
  }

  const inheritedBundle = Object.create(makeGoodBundle());
  const inheritedRes = produce({ bundle: inheritedBundle });
  assertProducerRejected(inheritedRes, 'invalid-type', 'bundle');

  const inheritedSection = makeGoodBundle();
  inheritedSection.coldDeck = Object.create(makeColdDeck());
  assertProducerRejected(produce({ bundle: inheritedSection }), 'invalid-type', 'bundle.coldDeck');

  class FakeBundle {}
  const classInstance = Object.assign(new FakeBundle(), makeGoodBundle());
  assertProducerRejected(produce({ bundle: classInstance }), 'invalid-type', 'bundle');

  const inheritedOuter = Object.create(makeValidOuterMeta());
  assertProducerRejected(produce({ outerMeta: inheritedOuter }), 'invalid-type', 'outerMeta');

  const nullProtoInput = toNullProto({
    outerMeta: makeValidOuterMeta(),
    bundle: makeGoodBundle(),
    generatedAt: FIXED_GENERATED_AT,
  });
  const nullProtoRes = produceM2FormalGateReport(nullProtoInput);
  assert.equal(nullProtoRes.ok, true, JSON.stringify(nullProtoRes.errors));
  assert.deepEqual(nullProtoRes.report, makeGoodReport());
});

test('producer: getter 抛错/循环/__proto__/非 JSON 类型安全拒绝且不抛异常', () => {
  const throwingMeta = makeValidOuterMeta();
  Object.defineProperty(throwingMeta, 'drainTimedOut', {
    enumerable: true,
    get() { throw new Error('boom'); },
  });
  let threw = false;
  let throwingRes;
  try {
    throwingRes = produce({ outerMeta: throwingMeta });
  } catch {
    threw = true;
  }
  assert.equal(threw, false, '抛错 getter 不得穿透 producer');
  assertProducerRejected(throwingRes, 'unreadable-field', 'outerMeta.drainTimedOut');

  const nestedThrowing = makeGoodBundle();
  Object.defineProperty(nestedThrowing.coldDeck, 'frameMs', {
    enumerable: true,
    get() { throw new Error('nested boom'); },
  });
  assertProducerRejected(produce({ bundle: nestedThrowing }), 'unreadable-field', 'bundle.coldDeck.frameMs');

  const proxyGames = new Proxy(['boxhead'], {
    get(target, key, receiver) {
      if (key === 'length') throw new Error('len boom');
      return Reflect.get(target, key, receiver);
    },
  });
  const proxyBundle = makeGoodBundle((b) => { b.p0.games = proxyGames; });
  let proxyRes;
  let proxyThrew = false;
  try {
    proxyRes = produce({ bundle: proxyBundle });
  } catch {
    proxyThrew = true;
  }
  assert.equal(proxyThrew, false, 'Proxy 数组 length 抛错不得穿透 producer');
  assertProducerRejected(proxyRes, 'unreadable-field', 'bundle.p0.games');

  const cyclicMeta = makeValidOuterMeta();
  cyclicMeta.self = cyclicMeta;
  assertProducerRejected(produce({ outerMeta: cyclicMeta }), 'cyclic-input', 'outerMeta.self');

  const cyclicBundle = makeGoodBundle();
  cyclicBundle.self = cyclicBundle;
  assertProducerRejected(produce({ bundle: cyclicBundle }), 'cyclic-input', 'bundle.self');

  const cyclicEnv = makeEnv();
  cyclicEnv.self = cyclicEnv;
  const cyclicCompanion = produce({ bundle: makeGoodBundle((b) => { delete b.env; }), env: cyclicEnv });
  assertProducerRejected(cyclicCompanion, 'cyclic-input', 'env.self');

  const protoMeta = JSON.parse('{"__proto__":{"polluted":true},"drainTimedOut":false}');
  assertProducerRejected(produce({ outerMeta: protoMeta }), 'forbidden-key', 'outerMeta.__proto__');
  assert.equal({}.polluted, undefined, '不得污染 Object.prototype');

  const protoBundleRaw = JSON.stringify(makeGoodBundle()).replace('{"schemaVersion"', '{"__proto__":{"polluted":true},"schemaVersion"');
  const protoBundle = JSON.parse(protoBundleRaw);
  assertProducerRejected(produce({ bundle: protoBundle }), 'forbidden-key', 'bundle.__proto__');

  const fnBundle = makeGoodBundle((b) => { b.coldDeck.syncMs = () => 1; });
  assertProducerRejected(produce({ bundle: fnBundle }), 'invalid-type', 'bundle.coldDeck.syncMs');

  const symbolMeta = makeValidOuterMeta();
  symbolMeta.note = Symbol('x');
  assertProducerRejected(produce({ outerMeta: symbolMeta }), 'invalid-type', 'outerMeta.note');

  const bigintBundle = makeGoodBundle((b) => { b.env.git.sha = 1n; });
  assertProducerRejected(produce({ bundle: bigintBundle }), 'invalid-type', 'bundle.env.git.sha');

  const undefinedDropped = makeGoodBundle((b) => { b.p0.note = undefined; });
  const undefinedRes = produce({ bundle: undefinedDropped });
  assert.equal(undefinedRes.ok, true, JSON.stringify(undefinedRes.errors));
  assert.equal(Object.prototype.hasOwnProperty.call(undefinedRes.report.p0, 'note'), false);
});

test('producer: stateful getter 只被读取一次（single-read 快照，无 TOCTOU）', () => {
  let metaReads = 0;
  const outerMeta = makeValidOuterMeta();
  delete outerMeta.functionalPass;
  Object.defineProperty(outerMeta, 'functionalPass', {
    enumerable: true,
    configurable: true,
    get() {
      metaReads += 1;
      return metaReads === 1 ? true : false;
    },
  });

  let bundleReads = 0;
  const bundle = makeGoodBundle();
  const goodColdDeck = structuredClone(bundle.coldDeck);
  delete bundle.coldDeck;
  Object.defineProperty(bundle, 'coldDeck', {
    enumerable: true,
    configurable: true,
    get() {
      bundleReads += 1;
      return bundleReads === 1 ? goodColdDeck : null;
    },
  });

  const res = produce({ outerMeta, bundle });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(metaReads, 1, 'outerMeta.functionalPass getter 必须只读一次');
  assert.equal(bundleReads, 1, 'bundle.coldDeck getter 必须只读一次');
  assert.equal(res.report.outerMeta.functionalPass, true);
  assert.deepEqual(res.report.coldDeck, goodColdDeck);
  assert.equal(res.verdict.formalPass, true, JSON.stringify(res.verdict.rejectedReasons));
});

test('producer: snake_case 字段不当作别名采信（缺失字段按规范名报错）', () => {
  const snakeVersion = makeGoodBundle();
  delete snakeVersion.schemaVersion;
  snakeVersion.schema_version = M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION;
  assertProducerRejected(produce({ bundle: snakeVersion }), 'bundle-schema-unsupported', 'bundle.schemaVersion');

  const snakeColdDeck = makeGoodBundle();
  snakeColdDeck.cold_deck = snakeColdDeck.coldDeck;
  delete snakeColdDeck.coldDeck;
  assertProducerRejected(produce({ bundle: snakeColdDeck }), 'missing-measurement', 'coldDeck');

  const snakeOnlyRef = produce({
    bundle: makeGoodBundle((b) => {
      b.p0.snapshot.only_reference = 0;
      delete b.p0.snapshot.onlyReference;
    }),
  });
  assertSchemaRejected(snakeOnlyRef, 'p0.snapshot.onlyReference', 'missing-field');

  const snakePageTotal = produce({
    bundle: makeGoodBundle((b) => {
      b.pageErrors.page_errors_total = 0;
      delete b.pageErrors.pageErrorsTotal;
    }),
  });
  assertSchemaRejected(snakePageTotal, 'pageErrors.pageErrorsTotal', 'missing-field');

  const snakeWindow = produce({
    bundle: makeGoodBundle((b) => {
      b.circuitDrill.window_ms = 1000;
      delete b.circuitDrill.windowMs;
    }),
  });
  assertSchemaRejected(snakeWindow, 'circuitDrill.windowMs', 'missing-field');

  const snakeIgnoreRects = produce({
    bundle: makeGoodBundle((b) => {
      b.disclosure.ignore_rects = false;
      delete b.disclosure.ignoreRects;
    }),
  });
  assertSchemaRejected(snakeIgnoreRects, 'disclosure.ignoreRects', 'missing-field');

  const snakeFlag = produce({
    bundle: makeGoodBundle((b) => {
      b.intervalRuling = {
        frameMs: { zone: 'target-pass', upper_edge_pass: false },
        wallToSettled: { zone: 'target-pass', upperEdgePass: false },
      };
    }),
  });
  assertSchemaRejected(snakeFlag, 'intervalRuling.frameMs.upperEdgePass', 'missing-field');

  const snakeMeta = makeValidOuterMeta();
  delete snakeMeta.lockHeldThroughout;
  delete snakeMeta.lockHeldThroughoutOuterRun;
  snakeMeta.lock_held_throughout = true;
  const snakeMetaRes = produce({ outerMeta: snakeMeta });
  assert.equal(snakeMetaRes.ok, false);
  assert.ok(hasError(snakeMetaRes, 'outer-meta-window-invalid', 'outerMeta'), JSON.stringify(snakeMetaRes.errors));
});

// ---------------------------------------------------------------------------
// Producer: end-to-end equivalence with direct M339 evaluator; no relaxation.
// ---------------------------------------------------------------------------

test('producer: 与 M339 evaluator 直接裁决等价对拍（正常/上沿批准/no-go/pageErrors 非零/p0 不过/env 不符）', () => {
  const cases = [
    {
      label: 'clean target-pass',
      bundle: makeGoodBundle(),
    },
    {
      label: 'frameMs upper-edge approved',
      bundle: makeGoodBundle((b) => {
        b.coldDeck.frameMs = { median: 22, p95: 24, samples: [20.1, 22.0, 24.0] };
        b.intervalRuling = {
          frameMs: { zone: 'upper-edge', upperEdgePass: true, approvedBy: 'Chief', decisionRef: 'DECISIONS.md#m346' },
          wallToSettled: { zone: 'target-pass', upperEdgePass: false },
        };
      }),
      explicitIntervalRuling: {
        frameMs: { zone: 'upper-edge', upperEdgePass: true, approvedBy: 'Chief', decisionRef: 'DECISIONS.md#m346' },
        wallToSettled: { zone: 'target-pass', upperEdgePass: false },
      },
    },
    {
      label: 'frameMs no-go',
      bundle: makeGoodBundle((b) => { b.coldDeck.frameMs = { median: 26, p95: 28, samples: [25.5, 26.0, 28.0] }; }),
    },
    {
      label: 'pageErrors nonzero',
      bundle: makeGoodBundle((b) => {
        b.pageErrors.perGame.find((g) => g.gameId === 'boxhead').pageErrors = 1;
        b.pageErrors.pageErrorsTotal = 1;
      }),
    },
    {
      label: 'p0 snapshot mismatch',
      bundle: makeGoodBundle((b) => { b.p0.snapshot.passed = 33; }),
    },
    {
      label: 'env linux reference',
      bundle: makeGoodBundle((b) => { b.env.os.platform = 'linux'; }),
    },
  ];

  for (const { label, bundle, explicitIntervalRuling } of cases) {
    const outerMeta = makeValidOuterMeta();
    const res = produceM2FormalGateReport({ outerMeta, bundle: makeGoodBundle((b) => {
      for (const key of Object.keys(b)) delete b[key];
      Object.assign(b, structuredClone(bundle));
    }), generatedAt: FIXED_GENERATED_AT });
    assert.equal(res.ok, true, `${label}: ${JSON.stringify(res.errors)}`);
    const expectedReport = expectedRawReport(bundle, outerMeta, explicitIntervalRuling);
    assert.deepEqual(res.report, expectedReport, `${label}: 产出报告应与直接构造的等价报告一致`);
    const directVerdict = evaluateM2FormalGateReport(expectedReport);
    assert.deepEqual(res.verdict, directVerdict, `${label}: producer 裁决必须与 M339 evaluator 直接裁决逐字段等价`);
  }
});

test('producer: options 不参与阈值/窗口放宽（thresholds/requireExclusiveWindow/outerMeta 覆盖无效）', () => {
  const slowBundle = makeGoodBundle((b) => {
    b.coldDeck.frameMs = { median: 26, p95: 28, samples: [25.5, 26.0, 28.0] };
  });
  const res = produceM2FormalGateReport(
    { outerMeta: makeValidOuterMeta(), bundle: slowBundle, generatedAt: FIXED_GENERATED_AT },
    {
      thresholds: { frameMs: { target: 100, upper: 100 }, wallToSettled: { target: 100, upper: 100 } },
      requireExclusiveWindow: false,
      outerMeta: makeValidOuterMeta({ scriptExitCode: 1 }),
    },
  );
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.verdict.formalPass, false);
  assert.deepEqual(res.verdict.thresholds, M2_THRESHOLDS);
  assert.equal(res.verdict.thresholds.frameMs.target, 20);
  assert.equal(res.verdict.thresholds.frameMs.upper, 25);
  assert.equal(res.verdict.thresholds.wallToSettled.target, 40);
  assert.equal(res.verdict.thresholds.wallToSettled.upper, 50);
  assert.equal(res.warnings.length, 3);
  assert.ok(res.warnings.some((w) => w.includes('options.thresholds')));
  assert.ok(res.warnings.some((w) => w.includes('options.requireExclusiveWindow')));
  assert.ok(res.warnings.some((w) => w.includes('options.outerMeta')));
  assert.equal(gateById(res.verdict, 'cold-deck-frame-ms').status, 'fail');
});

test('producer: generatedAt 默认生成可解析时间，非法值拒绝', () => {
  const auto = produceM2FormalGateReport({ outerMeta: makeValidOuterMeta(), bundle: makeGoodBundle() });
  assert.equal(auto.ok, true, JSON.stringify(auto.errors));
  assert.equal(typeof auto.report.generatedAt, 'string');
  assert.ok(!Number.isNaN(Date.parse(auto.report.generatedAt)));

  const bad = produce({ generatedAt: 'not-a-date' });
  assertProducerRejected(bad, 'invalid-generated-at', 'generatedAt');

  const viaOptions = produceM2FormalGateReport(
    { outerMeta: makeValidOuterMeta(), bundle: makeGoodBundle() },
    { generatedAt: FIXED_GENERATED_AT },
  );
  assert.equal(viaOptions.ok, true, JSON.stringify(viaOptions.errors));
  assert.equal(viaOptions.report.generatedAt, FIXED_GENERATED_AT);
});

test('producer 源码纯 JS：无 node:* 导入、无 process/fs 文件写入', () => {
  const source = fs.readFileSync(path.join(AUDIT_DIR, 'tools', 'm2', 'formal-gate-producer.mjs'), 'utf8');
  assert.equal(/from\s+['"]node:/.test(source), false, '不得 import node:*');
  assert.equal(/import\(\s*['"]node:/.test(source), false, '不得动态 import node:*');
  assert.equal(/\bprocess\./.test(source), false, '不得访问 process');
  assert.equal(/\bfs\./.test(source), false, '不得访问 fs');
  assert.equal(/writeFile|mkdirSync/.test(source), false, '不得包含文件写入');
});

// ---------------------------------------------------------------------------
// CLI: tools/m2/produce-formal-gate-report.mjs.
// ---------------------------------------------------------------------------

function withTempDir(t, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-m2-producer-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return fn(dir);
}

function runProduce(args, options = {}) {
  return spawnSync(process.execPath, [PRODUCE_CLI, ...args], {
    cwd: options.cwd || AUDIT_DIR,
    encoding: 'utf8',
    input: options.input,
    timeout: 30000,
  });
}

function writeInputs(dir, { outerMeta = makeValidOuterMeta(), bundle = makeGoodBundle() } = {}) {
  const outerPath = path.join(dir, 'outerMeta.json');
  const bundlePath = path.join(dir, 'bundle.json');
  fs.writeFileSync(outerPath, JSON.stringify(outerMeta), 'utf8');
  fs.writeFileSync(bundlePath, JSON.stringify(bundle), 'utf8');
  return { outerPath, bundlePath };
}

test('CLI: 合法输入写出报告与 verdict（exit 0），产出报告可被 M339 evaluator 判 PASS', (t) => {
  withTempDir(t, (dir) => {
    const { outerPath, bundlePath } = writeInputs(dir);
    const outPath = path.join(dir, 'out', 'report.json');
    const verdictPath = path.join(dir, 'out', 'verdict.json');
    const res = runProduce([
      '--outer-meta', outerPath,
      '--bundle', bundlePath,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', outPath,
      '--verdict-out', verdictPath,
    ]);
    assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.ok(res.stderr.includes('verdict: formalPass=true gates=15/15 rejected=none'), res.stderr);
    assert.equal(res.stdout, '');

    const report = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.deepEqual(report, makeGoodReport());
    const verdict = JSON.parse(fs.readFileSync(verdictPath, 'utf8'));
    assert.equal(verdict.formalPass, true);
    assert.equal(verdict.summary.totalCount, 15);
    assert.equal(verdict.summary.passedCount, 15);
    assert.deepEqual(verdict.rejectedReasons, []);

    const evalRes = evaluateM2FormalGateReport(report);
    assert.equal(evalRes.formalPass, true, JSON.stringify(evalRes.rejectedReasons));
    assert.deepEqual(evalRes.rejectedReasons, []);
  });
});

test('CLI: --out - 输出报告到 stdout；--verdict-out - markdown；--bundle - 从 stdin 读取', (t) => {
  withTempDir(t, (dir) => {
    const { outerPath, bundlePath } = writeInputs(dir);

    const toStdout = runProduce([
      '--outer-meta', outerPath,
      '--bundle', bundlePath,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', '-',
    ]);
    assert.equal(toStdout.status, 0, `stdout=${toStdout.stdout}\nstderr=${toStdout.stderr}`);
    assert.deepEqual(JSON.parse(toStdout.stdout), makeGoodReport());
    assert.ok(toStdout.stderr.includes('verdict: formalPass=true'));

    const outPath = path.join(dir, 'report.json');
    const markdown = runProduce([
      '--outer-meta', outerPath,
      '--bundle', bundlePath,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', outPath,
      '--verdict-out', '-',
      '--verdict-format', 'markdown',
    ]);
    assert.equal(markdown.status, 0, `stdout=${markdown.stdout}\nstderr=${markdown.stderr}`);
    assert.ok(markdown.stdout.includes('# M2 正式门报告 dry 裁决'));
    assert.ok(markdown.stdout.includes('PASS'));
    assert.ok(markdown.stdout.includes('m2-window-valid'));
    assert.ok(fs.existsSync(outPath));

    const stdinRes = runProduce(
      ['--outer-meta', outerPath, '--bundle', '-', '--generated-at', FIXED_GENERATED_AT, '--out', '-'],
      { input: JSON.stringify(makeGoodBundle()) },
    );
    assert.equal(stdinRes.status, 0, `stdout=${stdinRes.stdout}\nstderr=${stdinRes.stderr}`);
    assert.deepEqual(JSON.parse(stdinRes.stdout), makeGoodReport());
  });
});

test('CLI: 伴随 --env --evidence-layers --disclosure 补齐缺失段，冲突伴随输入 exit 2', (t) => {
  withTempDir(t, (dir) => {
    const bundleOnly = makeGoodBundle((b) => {
      delete b.env;
      delete b.evidenceLayers;
      delete b.disclosure;
    });
    const { outerPath, bundlePath } = writeInputs(dir, { bundle: bundleOnly });
    const envPath = path.join(dir, 'env.json');
    const evidencePath = path.join(dir, 'evidenceLayers.json');
    const disclosurePath = path.join(dir, 'disclosure.json');
    fs.writeFileSync(envPath, JSON.stringify(makeEnv()), 'utf8');
    fs.writeFileSync(evidencePath, JSON.stringify(makeEvidenceLayers()), 'utf8');
    fs.writeFileSync(disclosurePath, JSON.stringify(makeDisclosure()), 'utf8');

    const res = runProduce([
      '--outer-meta', outerPath,
      '--bundle', bundlePath,
      '--env', envPath,
      '--evidence-layers', evidencePath,
      '--disclosure', disclosurePath,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', '-',
    ]);
    assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.deepEqual(JSON.parse(res.stdout), makeGoodReport());

    const { outerPath: outer2, bundlePath: bundle2 } = writeInputs(dir);
    const conflictEnvPath = path.join(dir, 'conflict-env.json');
    fs.writeFileSync(conflictEnvPath, JSON.stringify(makeEnv({ chrome: { version: '160.0.0.0' } })), 'utf8');
    const conflictRes = runProduce([
      '--outer-meta', outer2,
      '--bundle', bundle2,
      '--env', conflictEnvPath,
      '--out', path.join(dir, 'should-not-exist.json'),
    ]);
    assert.equal(conflictRes.status, 2, `stdout=${conflictRes.stdout}\nstderr=${conflictRes.stderr}`);
    assert.ok(conflictRes.stderr.includes('conflict'), conflictRes.stderr);
    assert.ok(conflictRes.stderr.includes('"path": "env"'), conflictRes.stderr);
    assert.equal(fs.existsSync(path.join(dir, 'should-not-exist.json')), false);
  });
});

test('CLI: 默认拒绝写 reports/（相对/绝对 --out、--verdict-out、覆盖输入），exit 2 且零落盘；--allow-reports-write 显式放行', (t) => {
  withTempDir(t, (dir) => {
    const { outerPath, bundlePath } = writeInputs(dir);
    const baseArgs = ['--outer-meta', outerPath, '--bundle', bundlePath, '--generated-at', FIXED_GENERATED_AT];

    const relativeTarget = path.join('reports', 'm2', 'm346-should-not-exist.json');
    const relRes = runProduce([...baseArgs, '--out', relativeTarget]);
    assert.equal(relRes.status, 2, `stdout=${relRes.stdout}\nstderr=${relRes.stderr}`);
    assert.ok(relRes.stderr.includes('reports/'), relRes.stderr);
    assert.equal(fs.existsSync(path.join(AUDIT_DIR, relativeTarget)), false);

    const absTarget = path.join(AUDIT_DIR, 'reports', 'm2', 'm346-should-not-exist-abs.json');
    const absRes = runProduce([...baseArgs, '--out', absTarget]);
    assert.equal(absRes.status, 2, `stdout=${absRes.stdout}\nstderr=${absRes.stderr}`);
    assert.equal(fs.existsSync(absTarget), false);

    const okOut = path.join(dir, 'ok-report.json');
    const verdictRel = path.join('reports', 'm2', 'm346-verdict-should-not-exist.json');
    const mixedRes = runProduce([...baseArgs, '--out', okOut, '--verdict-out', verdictRel]);
    assert.equal(mixedRes.status, 2, `stdout=${mixedRes.stdout}\nstderr=${mixedRes.stderr}`);
    assert.equal(fs.existsSync(okOut), false, 'verdict-out 被拒绝时不应先写出 --out');
    assert.equal(fs.existsSync(path.join(AUDIT_DIR, verdictRel)), false);

    const overwriteRes = runProduce([...baseArgs, '--out', bundlePath]);
    assert.equal(overwriteRes.status, 2, `stdout=${overwriteRes.stdout}\nstderr=${overwriteRes.stderr}`);
    assert.ok(overwriteRes.stderr.includes('overwrite input'), overwriteRes.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(bundlePath, 'utf8')), makeGoodBundle());

    // Explicit opt-in: a `reports` segment inside a temp dir succeeds only with the flag.
    const allowedOut = path.join(dir, 'reports', 'allowed-report.json');
    const refused = runProduce([...baseArgs, '--out', allowedOut]);
    assert.equal(refused.status, 2, `stdout=${refused.stdout}\nstderr=${refused.stderr}`);
    assert.equal(fs.existsSync(allowedOut), false);
    const allowed = runProduce([...baseArgs, '--out', allowedOut, '--allow-reports-write']);
    assert.equal(allowed.status, 0, `stdout=${allowed.stdout}\nstderr=${allowed.stderr}`);
    assert.ok(fs.existsSync(allowedOut));
    assert.deepEqual(JSON.parse(fs.readFileSync(allowedOut, 'utf8')), makeGoodReport());
  });
});

test('CLI: 生产器/schema 拒绝输入 exit 2、结构化报错且不落盘（缺段/窗口冲突/自报/畸形/旧报告）', (t) => {
  withTempDir(t, (dir) => {
    const outPath = path.join(dir, 'rejected.json');

    const cases = [
      {
        label: 'missing p0',
        bundle: makeGoodBundle((b) => { delete b.p0; }),
        expect: ['missing-measurement', '"path": "p0"'],
      },
      {
        label: 'bundle window conflict',
        bundle: makeGoodBundle((b) => { b.windowValid = false; }),
        expect: ['bundle-window-conflict', '"path": "bundle.windowValid"'],
      },
      {
        label: 'self attestation',
        bundle: makeGoodBundle((b) => { b.formalPass = true; }),
        expect: ['forbidden-self-attestation-field', '"path": "bundle.formalPass"'],
      },
      {
        label: 'schema invalid p0.games',
        bundle: makeGoodBundle((b) => { b.p0.games = ['clash-royale']; }),
        expect: ['"source": "schema"', '"path": "p0.games"'],
      },
      {
        label: 'circuit-drill not green',
        bundle: makeGoodBundle((b) => {
          b.circuitDrill = buildCircuitDrillSection(runNodeCircuitDrill({ skipProbe: true }), runWindowResetDrill(), undefined);
        }),
        expect: ['circuit-drill-not-green'],
      },
    ];
    for (const { label, bundle, expect } of cases) {
      const { outerPath, bundlePath } = writeInputs(dir, { bundle });
      const res = runProduce(['--outer-meta', outerPath, '--bundle', bundlePath, '--out', outPath]);
      assert.equal(res.status, 2, `${label}: stdout=${res.stdout}\nstderr=${res.stderr}`);
      for (const needle of expect) {
        assert.ok(res.stderr.includes(needle), `${label}: stderr 应含 ${needle}\n${res.stderr}`);
      }
      assert.equal(fs.existsSync(outPath), false, `${label}: 拒绝时不得落盘`);
    }

    const { outerPath, bundlePath } = writeInputs(dir, { outerMeta: makeValidOuterMeta({ windowValid: false }) });
    const metaConflict = runProduce(['--outer-meta', outerPath, '--bundle', bundlePath, '--out', outPath]);
    assert.equal(metaConflict.status, 2, `stdout=${metaConflict.stdout}\nstderr=${metaConflict.stderr}`);
    assert.ok(metaConflict.stderr.includes('outer-meta-window-declaration-conflict'), metaConflict.stderr);
    assert.equal(fs.existsSync(outPath), false);

    const badGen = runProduce([
      '--outer-meta', path.join(dir, 'outerMeta.json'),
      '--bundle', path.join(dir, 'bundle.json'),
      '--generated-at', 'not-a-date',
      '--out', outPath,
    ]);
    assert.equal(badGen.status, 2, `stdout=${badGen.stdout}\nstderr=${badGen.stderr}`);
    assert.ok(badGen.stderr.includes('invalid-generated-at'), badGen.stderr);
    assert.equal(fs.existsSync(outPath), false);

    for (const rel of [
      'reports/baseline/m0b-clean-window-attempt-5-formal.json',
      'reports/baseline/c8b2f04-four-blocks.json',
    ]) {
      const legacy = runProduce(['--outer-meta', 'reports/baseline/outerMeta-attempt-5.json', '--bundle', rel, '--out', outPath]);
      assert.equal(legacy.status, 2, `${rel}: stdout=${legacy.stdout}\nstderr=${legacy.stderr}`);
      assert.ok(legacy.stderr.includes('bundle-schema-unsupported'), `${rel}: ${legacy.stderr}`);
      assert.equal(fs.existsSync(outPath), false, rel);
    }
  });
});

test('CLI: 硬门超阈/未批准上沿仍产出诚实报告但 exit 1，verdict 标 REJECT', (t) => {
  withTempDir(t, (dir) => {
    const outPath = path.join(dir, 'report-reject.json');
    const verdictPath = path.join(dir, 'verdict-reject.json');

    const noGoBundle = makeGoodBundle((b) => {
      b.coldDeck.frameMs = { median: 26, p95: 28, samples: [25.5, 26.0, 28.0] };
    });
    const { outerPath: o1, bundlePath: b1 } = writeInputs(dir, { bundle: noGoBundle });
    const noGo = runProduce([
      '--outer-meta', o1,
      '--bundle', b1,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', outPath,
      '--verdict-out', verdictPath,
    ]);
    assert.equal(noGo.status, 1, `stdout=${noGo.stdout}\nstderr=${noGo.stderr}`);
    assert.ok(noGo.stderr.includes('verdict: formalPass=false'), noGo.stderr);
    assert.ok(noGo.stderr.includes('interval-no-go'), noGo.stderr);
    const report = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(report.coldDeck.frameMs.median, 26);
    assert.deepEqual(report.intervalRuling.frameMs, { zone: 'no-go', upperEdgePass: false });
    const verdict = JSON.parse(fs.readFileSync(verdictPath, 'utf8'));
    assert.equal(verdict.formalPass, false);
    assert.equal(verdict.accepted, false);
    assert.ok(verdict.rejectedReasons.some((r) => r.code === 'interval-no-go'), JSON.stringify(verdict.rejectedReasons));

    const upperBundle = makeGoodBundle((b) => {
      b.coldDeck.frameMs = { median: 22, p95: 24, samples: [20.1, 22.0, 24.0] };
    });
    const { outerPath: o2, bundlePath: b2 } = writeInputs(dir, { bundle: upperBundle });
    const upperOut = path.join(dir, 'upper.json');
    const upper = runProduce([
      '--outer-meta', o2,
      '--bundle', b2,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', upperOut,
    ]);
    assert.equal(upper.status, 1, `stdout=${upper.stdout}\nstderr=${upper.stderr}`);
    assert.ok(upper.stderr.includes('upper-edge-not-approved'), upper.stderr);
    assert.equal(JSON.parse(fs.readFileSync(upperOut, 'utf8')).intervalRuling.frameMs.zone, 'upper-edge');

    const approvedBundle = makeGoodBundle((b) => {
      b.coldDeck.frameMs = { median: 22, p95: 24, samples: [20.1, 22.0, 24.0] };
      b.intervalRuling = {
        frameMs: { zone: 'upper-edge', upperEdgePass: true, approvedBy: 'Chief', decisionRef: 'DECISIONS.md#m346' },
        wallToSettled: { zone: 'target-pass', upperEdgePass: false },
      };
    });
    const { outerPath: o3, bundlePath: b3 } = writeInputs(dir, { bundle: approvedBundle });
    const approved = runProduce([
      '--outer-meta', o3,
      '--bundle', b3,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', '-',
    ]);
    assert.equal(approved.status, 0, `stdout=${approved.stdout.slice(0, 200)}\nstderr=${approved.stderr}`);
    assert.ok(approved.stderr.includes('verdict: formalPass=true'), approved.stderr);

    const pageErrBundle = makeGoodBundle((b) => {
      b.pageErrors.perGame.find((g) => g.gameId === 'boxhead').pageErrors = 1;
      b.pageErrors.pageErrorsTotal = 1;
    });
    const { outerPath: o4, bundlePath: b4 } = writeInputs(dir, { bundle: pageErrBundle });
    const pageErr = runProduce([
      '--outer-meta', o4,
      '--bundle', b4,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', path.join(dir, 'page-err.json'),
    ]);
    assert.equal(pageErr.status, 1, `stdout=${pageErr.stdout}\nstderr=${pageErr.stderr}`);
    assert.ok(pageErr.stderr.includes('page-errors-not-green'), pageErr.stderr);
  });
});

test('CLI: 用法错误/文件缺失/非法 JSON/stdout 冲突/未知参数 exit 2，--help 返回 0', (t) => {
  withTempDir(t, (dir) => {
    const noArgs = runProduce([]);
    assert.equal(noArgs.status, 2);
    assert.ok(noArgs.stderr.includes('missing --outer-meta'));

    const noBundle = runProduce(['--outer-meta', 'x']);
    assert.equal(noBundle.status, 2);
    assert.ok(noBundle.stderr.includes('missing --bundle'));

    const unknown = runProduce(['--outer-meta', 'x', '--bundle', 'y', '--nope']);
    assert.equal(unknown.status, 2);
    assert.ok(unknown.stderr.includes('unknown argument'));

    const missingValue = runProduce(['--outer-meta']);
    assert.equal(missingValue.status, 2);
    assert.ok(missingValue.stderr.includes('requires a value'));

    const badFormat = runProduce(['--outer-meta', 'x', '--bundle', 'y', '--verdict-format', 'xml']);
    assert.equal(badFormat.status, 2);
    assert.ok(badFormat.stderr.includes('must be json or markdown'));

    const missingFile = runProduce(['--outer-meta', path.join(dir, 'nope.json'), '--bundle', 'reports/baseline/c8b2f04-four-blocks.json']);
    assert.equal(missingFile.status, 2);
    assert.ok(missingFile.stderr.includes('cannot read input'));

    const malformedPath = path.join(dir, 'bad.json');
    fs.writeFileSync(malformedPath, '{not json', 'utf8');
    const malformed = runProduce(['--outer-meta', malformedPath, '--bundle', 'reports/baseline/c8b2f04-four-blocks.json']);
    assert.equal(malformed.status, 2);
    assert.ok(malformed.stderr.includes('invalid JSON'));

    const { outerPath, bundlePath } = writeInputs(dir);
    const bothStdout = runProduce(['--outer-meta', outerPath, '--bundle', bundlePath, '--out', '-', '--verdict-out', '-']);
    assert.equal(bothStdout.status, 2);
    assert.ok(bothStdout.stderr.includes('stdout'));

    const twoStdin = runProduce(['--outer-meta', '-', '--bundle', '-']);
    assert.equal(twoStdin.status, 2);
    assert.ok(twoStdin.stderr.includes('stdin'));

    const sameTarget = path.join(dir, 'same.json');
    const sameRes = runProduce(['--outer-meta', outerPath, '--bundle', bundlePath, '--out', sameTarget, '--verdict-out', sameTarget]);
    assert.equal(sameRes.status, 2);
    assert.ok(sameRes.stderr.includes('同一文件'));
    assert.equal(fs.existsSync(sameTarget), false);

    const help = runProduce(['--help']);
    assert.equal(help.status, 0);
    assert.ok(help.stdout.includes('produce-formal-gate-report.mjs'));
    assert.ok(help.stdout.includes('--outer-meta'));
    assert.ok(help.stdout.includes('--bundle'));
    assert.ok(help.stdout.includes('--allow-reports-write'));

    const helpShort = runProduce(['-h']);
    assert.equal(helpShort.status, 0);
    assert.ok(helpShort.stdout.includes('--outer-meta'));
  });
});
