// M394: M2 assembly CLI (M370 tools/m2/assemble-formal-bundle.mjs) and the
// standalone M2 producer CLI (M346 tools/m2/produce-formal-gate-report.mjs)
// must stay consistent on the same bundle. Pure Node end-to-end conformance
// test: synthetic fixtures in a temp dir only (t.after cleanup), no browser,
// no reports/ writes, no changes to existing code/thresholds. All fixture
// numbers are synthetic values used only to exercise assembly (M354) /
// schema (M339) / producer (M346) / evaluator (M339) logic; they are NOT
// measured evidence. If the two CLIs ever drift apart, the deepEqual
// assertions below turn red.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  assembleFormalBundle,
  verdictFingerprint,
  verdictFingerprintsMatch,
} from '../../tools/m2/assemble-formal-bundle.mjs';
import {
  assembleM2FormalMeasurementBundle,
} from '../../tools/m2/formal-bundle-assembly.mjs';
import {
  produceM2FormalGateReport,
  M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
  M2_MEASUREMENT_BUNDLE_KIND,
} from '../../tools/m2/formal-gate-producer.mjs';
import {
  evaluateM2FormalGateReport,
  M2_FORMAL_REQUIRED_GATE_COUNT,
} from '../../tools/m2/formal-gate-evaluator.mjs';
import {
  M2_FORMAL_GAMES,
  M2_FORMAL_SCHEMA_VERSION,
  M2_FORMAL_REPORT_KIND,
  validateM2ReportSchema,
} from '../../tools/m2/formal-gate-schema.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const ASSEMBLE_CLI = path.join(AUDIT_DIR, 'tools', 'm2', 'assemble-formal-bundle.mjs');
const PRODUCE_CLI = path.join(AUDIT_DIR, 'tools', 'm2', 'produce-formal-gate-report.mjs');
const FIXED_GENERATED_AT = '2026-12-26T00:00:00.000Z';
const PASS_VERDICT_LINE = `verdict: formalPass=true gates=${M2_FORMAL_REQUIRED_GATE_COUNT}/${M2_FORMAL_REQUIRED_GATE_COUNT} rejected=none`;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  if (!Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen);
    Object.freeze(value);
  }
  return value;
}

function assertDeepFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, '返回对象必须深冻结');
  if (Array.isArray(value)) {
    for (const item of value) assertDeepFrozen(item, seen);
    return;
  }
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], seen);
}

function withTempDir(t, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-m2-m394-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return fn(dir);
}

function writeJson(dir, name, value) {
  const filePath = path.join(dir, name);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value), 'utf8');
  return filePath;
}

function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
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

function fileTextsSnapshot(files) {
  const snap = new Map();
  for (const [name, filePath] of Object.entries(files)) {
    snap.set(name, fs.readFileSync(filePath, 'utf8'));
  }
  return snap;
}

function assertFilesUnchanged(snap, files, label) {
  for (const [name, filePath] of Object.entries(files)) {
    assert.equal(fs.readFileSync(filePath, 'utf8'), snap.get(name), `${label}: 输入文件 ${name} 不得被修改`);
  }
}

function runCliFile(cliPath, args, options = {}) {
  const res = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: options.cwd || AUDIT_DIR,
    encoding: 'utf8',
    input: options.input,
    timeout: 60000,
  });
  assert.equal(res.error, undefined, `spawn ${path.basename(cliPath)} 不得出错: ${res.error && res.error.message}`);
  return res;
}

function runAssemble(args, options) {
  return runCliFile(ASSEMBLE_CLI, args, options);
}

function runProduce(args, options) {
  return runCliFile(PRODUCE_CLI, args, options);
}

function assertVerdictConsistent(left, right, label) {
  assert.deepEqual(left, right, `${label}: verdict 必须逐字段一致`);
  assert.equal(left.verdictSchemaVersion, right.verdictSchemaVersion, `${label}: verdictSchemaVersion`);
  assert.equal(left.reportSchemaVersion, right.reportSchemaVersion, `${label}: reportSchemaVersion`);
  assert.equal(left.formalPass, right.formalPass, `${label}: formalPass`);
  assert.equal(left.accepted, right.accepted, `${label}: accepted`);
  assert.deepEqual(left.schema, right.schema, `${label}: schema`);
  assert.deepEqual(left.gates, right.gates, `${label}: gates`);
  assert.deepEqual(left.thresholds, right.thresholds, `${label}: thresholds`);
  assert.deepEqual(left.summary, right.summary, `${label}: summary`);
  assert.deepEqual(left.rejectedReasons, right.rejectedReasons, `${label}: rejectedReasons`);
  assert.deepEqual(left.window, right.window, `${label}: window`);
  assert.deepEqual(left.interval, right.interval, `${label}: interval`);
  assert.deepEqual(left.disclosure, right.disclosure, `${label}: disclosure`);
  assert.deepEqual(left.verifiedFields, right.verifiedFields, `${label}: verifiedFields`);
}

function gateStatus(verdict, gateId) {
  const gate = verdict.gates.find((g) => g.gateId === gateId);
  assert.ok(gate, `缺少 gate ${gateId}: ${JSON.stringify(verdict.gates.map((g) => g.gateId))}`);
  return gate.status;
}

function reasonCodes(verdict) {
  return verdict.rejectedReasons.map((r) => r.code);
}

// ---------------------------------------------------------------------------
// Fixtures (synthetic; same shapes as the M370 suite, rebuilt locally so this
// conformance file stands on its own if M370 fixtures change).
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

function makePageErrorsSection() {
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

function makeBundleInput(mutator) {
  const input = {
    coldDeck: makeColdDeckSection(),
    p0: makeP0Section(),
    pageErrors: makePageErrorsSection(),
    circuitDrill: makeFlatCircuitDrill(),
    environment: makeEnvironment(),
    evidenceLayers: makeEvidenceLayers(),
    disclosure: makeDisclosure(),
  };
  if (typeof mutator === 'function') mutator(input);
  return input;
}

function makeSources(mutator) {
  const sources = {
    outerMeta: makeValidOuterMeta(),
    bundleInput: makeBundleInput(),
    generatedAt: FIXED_GENERATED_AT,
  };
  if (typeof mutator === 'function') mutator(sources);
  return sources;
}

function writeFixtureFiles(dir, sources, prefix = '') {
  return {
    outerMeta: writeJson(dir, `${prefix}outerMeta.json`, sources.outerMeta),
    bundleInput: writeJson(dir, `${prefix}bundle-input.json`, sources.bundleInput),
  };
}

function direct354(sources) {
  return assembleM2FormalMeasurementBundle({
    outerMeta: cloneJson(sources.outerMeta),
    generatedAt: sources.generatedAt,
    ...cloneJson(sources.bundleInput),
  });
}

// ---------------------------------------------------------------------------
// 1. Pure-function cross-tool conformance on the same bundle object
// ---------------------------------------------------------------------------

test('m394: 纯函数装配与独立 producer 在同一 bundle 上 report/schema/verdict 逐字段一致；M354 直调等价；输出深冻结', () => {
  const sources = makeSources();
  const snapshot = JSON.stringify(sources);
  const frozenSources = deepFreeze(cloneJson(sources));

  const assembled = assembleFormalBundle(frozenSources, { report: true });
  assert.equal(assembled.ok, true, JSON.stringify(assembled.errors));
  assert.equal(assembled.stage, 'complete');
  assert.equal(assembled.reportRequested, true);
  assert.equal(assembled.formalPass, true);
  assert.deepEqual(assembled.errors, []);
  assert.deepEqual(assembled.warnings, []);
  assert.equal(JSON.stringify(frozenSources), snapshot, 'assembleFormalBundle 不得修改输入');
  assert.equal(assembled.bundle.schemaVersion, M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION);
  assert.equal(assembled.bundle.kind, M2_MEASUREMENT_BUNDLE_KIND);
  assert.equal(assembled.bundle.generatedAt, FIXED_GENERATED_AT);
  assert.equal('outerMeta' in assembled.bundle, false, 'bundle 不携带 outerMeta');
  assert.equal('windowValid' in assembled.bundle, false, 'bundle 不携带 windowValid 自报');

  // M354 direct assembly must produce the identical bundle.
  const direct = direct354(sources);
  assert.equal(direct.ok, true, JSON.stringify(direct.errors));
  assert.deepEqual(assembled.bundle, direct.bundle, 'M370 装配 bundle 必须与 M354 直调 bundle 逐字段一致');

  // Standalone producer consuming the SAME bundle object (JSON round-trip to
  // drop frozen references) must yield identical report/schema/verdict.
  const standalone = produceM2FormalGateReport({
    outerMeta: cloneJson(sources.outerMeta),
    bundle: cloneJson(assembled.bundle),
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(standalone.ok, true, JSON.stringify(standalone.errors));
  assert.deepEqual(standalone.report, assembled.report, 'report 必须逐字段一致');
  assert.deepEqual(standalone.schema, assembled.schema, 'schema 必须逐字段一致');
  assertVerdictConsistent(standalone.verdict, assembled.verdict, 'producer vs assembly');

  // Independent re-evaluation and schema validation of the produced report agree too.
  const reevaluated = evaluateM2FormalGateReport(cloneJson(assembled.report));
  assertVerdictConsistent(reevaluated, assembled.verdict, 'independent evaluator vs assembly');
  const revalidated = validateM2ReportSchema(cloneJson(assembled.report));
  assert.equal(revalidated.ok, true, JSON.stringify(revalidated.errors));
  assert.deepEqual(revalidated, assembled.schema, '独立 schema 校验必须与 producer schema 逐字段一致');
  assert.equal(assembled.report.schemaVersion, M2_FORMAL_SCHEMA_VERSION);
  assert.equal(assembled.report.kind, M2_FORMAL_REPORT_KIND);
  assert.equal(assembled.verdict.formalPass, true);
  assert.equal(assembled.verdict.accepted, true);
  assert.equal(assembled.verdict.summary.totalCount, M2_FORMAL_REQUIRED_GATE_COUNT);
  assert.equal(assembled.verdict.summary.passedCount, M2_FORMAL_REQUIRED_GATE_COUNT);
  assert.equal(assembled.verdict.gates.length, M2_FORMAL_REQUIRED_GATE_COUNT);
  for (const gate of assembled.verdict.gates) {
    assert.equal(gate.status, 'pass', `${gate.gateId} 必须 pass`);
  }
  assert.deepEqual(assembled.crossCheck, {
    performed: true,
    match: true,
    producerFormalPass: true,
    evaluatorFormalPass: true,
  });

  // Separate arm parts produce the identical bundle/report/verdict.
  const partsRes = assembleFormalBundle({
    outerMeta: cloneJson(sources.outerMeta),
    generatedAt: FIXED_GENERATED_AT,
    ...cloneJson(sources.bundleInput),
  }, { report: true });
  assert.equal(partsRes.ok, true, JSON.stringify(partsRes.errors));
  assert.deepEqual(partsRes.bundle, assembled.bundle, '分离臂装配 bundle 必须与 bundleInput 单文件一致');
  assert.deepEqual(partsRes.report, assembled.report);
  assertVerdictConsistent(partsRes.verdict, assembled.verdict, 'parts vs bundleInput');

  // Frozen outputs are independent copies: mutating a copy must not leak back
  // into the frozen originals, and the originals refuse writes.
  assert.notEqual(standalone.report, assembled.report);
  assert.notEqual(standalone.report.coldDeck, assembled.report.coldDeck);
  assert.notEqual(assembled.bundle.coldDeck, frozenSources.bundleInput.coldDeck);
  const tamperedCopy = cloneJson(assembled.report);
  tamperedCopy.coldDeck.frameMs.median = 999;
  assert.equal(assembled.report.coldDeck.frameMs.median, 15);
  assert.throws(() => { assembled.report.coldDeck.frameMs.median = 1; }, TypeError);
  assert.throws(() => { assembled.bundle.coldDeck.frameMs.median = 1; }, TypeError);
  assert.throws(() => { assembled.verdict.gates[0].status = 'x'; }, TypeError);
  assertDeepFrozen(assembled);
  // M346 producer 只深冻结 report/schema/verdict 本体，不冻结返回包装对象
  // （既有口径，不在本 mission 改）；这里锁定其报告侧深冻结与独立副本。
  assert.equal(Object.isFrozen(standalone), false, '独立 producer 包装对象未冻结（既有口径）');
  assert.deepEqual(Object.isFrozen(standalone.report), true);
  assertDeepFrozen(standalone.report);
  assertDeepFrozen(standalone.schema);
  assertDeepFrozen(standalone.verdict);
  assert.notEqual(standalone.verdict, assembled.verdict);
});

test('m394: 纯函数诚实 REJECT 两路同 bundle 同 report/verdict（interval-no-go / p0-not-full-pass / page-errors-not-green / circuit-drill-failed 一致）', () => {
  const rejectCases = [
    {
      label: 'interval-no-go',
      mutate: (s) => { s.bundleInput.coldDeck = makeColdDeckSection({ frameMs: { median: 26, p95: 28 } }); },
      reason: 'interval-no-go',
      gateId: 'cold-deck-frame-ms',
      preserved: (report) => assert.equal(report.coldDeck.frameMs.median, 26, '诚实保留超门实测值'),
    },
    {
      label: 'p0-not-full-pass',
      mutate: (s) => { s.bundleInput.p0.snapshot.passed = 33; },
      reason: 'p0-not-full-pass',
      gateId: 'p0-snapshot',
      preserved: (report) => assert.equal(report.p0.snapshot.passed, 33),
    },
    {
      label: 'page-errors-not-green',
      mutate: (s) => {
        s.bundleInput.pageErrors.perGame[0].pageErrors = 1;
        s.bundleInput.pageErrors.pageErrorsTotal = 1;
      },
      reason: 'page-errors-not-green',
      gateId: 'page-errors-sweep',
      preserved: (report) => assert.equal(report.pageErrors.pageErrorsTotal, 1),
    },
    {
      label: 'circuit-drill-failed',
      mutate: (s) => { s.bundleInput.circuitDrill.pinnedToL3 = false; },
      reason: 'circuit-drill-failed',
      gateId: 'circuit-l3-pin',
      preserved: (report) => assert.equal(report.circuitDrill.pinnedToL3, false),
    },
  ];

  for (const item of rejectCases) {
    const sources = makeSources(item.mutate);
    const assembled = assembleFormalBundle(cloneJson(sources), { report: true });
    assert.equal(assembled.ok, true, `${item.label}: ${JSON.stringify(assembled.errors)}`);
    assert.equal(assembled.stage, 'complete', item.label);
    assert.equal(assembled.formalPass, false, item.label);
    assert.equal(assembled.verdict.formalPass, false, item.label);
    assert.equal(assembled.verdict.accepted, false, item.label);
    assert.ok(reasonCodes(assembled.verdict).includes(item.reason), `${item.label}: ${JSON.stringify(reasonCodes(assembled.verdict))}`);
    assert.equal(gateStatus(assembled.verdict, item.gateId), 'fail', `${item.label}: ${item.gateId}`);
    item.preserved(assembled.report);

    const standalone = produceM2FormalGateReport({
      outerMeta: cloneJson(sources.outerMeta),
      bundle: cloneJson(assembled.bundle),
      generatedAt: FIXED_GENERATED_AT,
    });
    assert.equal(standalone.ok, true, `${item.label}: ${JSON.stringify(standalone.errors)}`);
    assert.deepEqual(standalone.report, assembled.report, `${item.label}: 两路报告必须逐字段一致`);
    assert.deepEqual(standalone.schema, assembled.schema, `${item.label}: 两路 schema 必须逐字段一致`);
    assertVerdictConsistent(standalone.verdict, assembled.verdict, `${item.label}: REJECT producer vs assembly`);
    assert.equal(standalone.verdict.formalPass, false, item.label);
    assert.equal(standalone.verdict.accepted, false, item.label);
    assert.deepEqual(standalone.crossCheck, undefined);

    const reevaluated = evaluateM2FormalGateReport(cloneJson(assembled.report));
    assertVerdictConsistent(reevaluated, assembled.verdict, `${item.label}: independent evaluator vs assembly`);
    assert.equal(validateM2ReportSchema(cloneJson(assembled.report)).ok, true, `${item.label}: schema 必须合法`);
    assert.deepEqual(assembled.crossCheck, {
      performed: true,
      match: true,
      producerFormalPass: false,
      evaluatorFormalPass: false,
    });
    assertDeepFrozen(assembled);
    assertDeepFrozen(standalone.report);
    assertDeepFrozen(standalone.schema);
    assertDeepFrozen(standalone.verdict);
  }
});

test('m394: 纯函数输入只读——深冻结输入不被修改、返回值与输入不共享引用、空/畸形 generatedAt 两路一致拒绝', () => {
  const sources = makeSources();
  const snapshot = JSON.stringify(sources);
  const frozen = deepFreeze(cloneJson(sources));

  let assembled;
  assert.doesNotThrow(() => { assembled = assembleFormalBundle(frozen, { report: true }); }, '深冻结输入不得抛错');
  assert.equal(assembled.ok, true, JSON.stringify(assembled.errors));
  assert.equal(JSON.stringify(frozen), snapshot, '深冻结输入不得被修改');
  assert.notEqual(assembled.bundle.env, frozen.bundleInput.environment, 'bundle.env 不得与输入共享引用');
  assert.notEqual(assembled.bundle.coldDeck, frozen.bundleInput.coldDeck, 'bundle.coldDeck 不得与输入共享引用');
  assert.notEqual(assembled.bundle.p0, frozen.bundleInput.p0, 'bundle.p0 不得与输入共享引用');
  assert.notEqual(assembled.bundle.disclosure, frozen.bundleInput.disclosure, 'bundle.disclosure 不得与输入共享引用');
  assert.notEqual(assembled.outerMeta, frozen.outerMeta, 'outerMeta 不得与输入共享引用');
  // A JSON round-trip copy is the only way the standalone path sees the same
  // bundle; it must still match field-for-field.
  const roundTripped = cloneJson(assembled.bundle);
  assert.notEqual(roundTripped, assembled.bundle);
  assert.deepEqual(roundTripped, assembled.bundle);

  // Empty and malformed generatedAt: the standalone producer must reject (never
  // substitute now), and the assembly CLI path must reject the same way.
  for (const badGeneratedAt of ['', 'not-a-date']) {
    const standalone = produceM2FormalGateReport({
      outerMeta: cloneJson(sources.outerMeta),
      bundle: cloneJson(assembled.bundle),
      generatedAt: badGeneratedAt,
    });
    assert.equal(standalone.ok, false, `generatedAt=${JSON.stringify(badGeneratedAt)} 必须被 producer 拒绝`);
    assert.equal(standalone.report, null);
    assert.equal(standalone.verdict, null);
    assert.ok(
      standalone.errors.some((e) => e.code === 'invalid-generated-at' && e.path === 'generatedAt'),
      JSON.stringify(standalone.errors),
    );

    const badAssembled = assembleFormalBundle(
      makeSources((s) => { s.generatedAt = badGeneratedAt; }),
      { report: true },
    );
    assert.equal(badAssembled.ok, false, `generatedAt=${JSON.stringify(badGeneratedAt)} 必须被装配拒绝`);
    assert.equal(badAssembled.stage, 'input');
    assert.equal(badAssembled.report, null);
    assert.ok(
      badAssembled.errors.some((e) => e.code === 'invalid-generated-at' && e.path === 'generatedAt'),
      JSON.stringify(badAssembled.errors),
    );
  }
});

test('m394: 纯函数 verdict 交叉复核与篡改检测——独立 evaluator 重评深等；report/verdict 语义字段篡改被识别；注入 evaluator 不一致 stage=evaluate 拒绝', () => {
  const sources = makeSources();
  const base = assembleFormalBundle(cloneJson(sources), { report: true });
  assert.equal(base.ok, true, JSON.stringify(base.errors));
  const baseVerdict = base.verdict;
  assert.equal(baseVerdict.formalPass, true);
  assert.equal(baseVerdict.window.windowValid, true);
  assert.equal(baseVerdict.window.exclusiveWindow, true);
  assert.equal(baseVerdict.window.source, 'outerMeta-verified');
  assert.equal(typeof baseVerdict.interval.frameMs.median, 'number');

  const replayed = evaluateM2FormalGateReport(cloneJson(base.report));
  assertVerdictConsistent(replayed, baseVerdict, 'independent evaluator replay');
  assert.equal(verdictFingerprint(replayed), verdictFingerprint(baseVerdict));
  assert.equal(verdictFingerprint(null), 'invalid');
  assert.equal(
    verdictFingerprint({ formalPass: true }),
    verdictFingerprint({ formalPass: true, unknownFieldIgnored: 'yes' }),
    'fingerprint 只覆盖裁决语义字段',
  );

  // Tamper one measured field in an emitted report copy: independent evaluator
  // must flip to REJECT and the verdict snapshot must diverge.
  const reportTamperCases = [
    ['coldDeck.frameMs', (r) => { r.coldDeck.frameMs.median = 26; r.coldDeck.frameMs.p95 = 28; }, 'interval-no-go'],
    ['p0.snapshot.passed', (r) => { r.p0.snapshot.passed = 33; }, 'p0-not-full-pass'],
    ['pageErrors count', (r) => {
      r.pageErrors.perGame[0].pageErrors = 1;
      r.pageErrors.pageErrorsTotal = 1;
    }, 'page-errors-not-green'],
    ['circuitDrill pinnedToL3', (r) => { r.circuitDrill.pinnedToL3 = false; }, 'circuit-drill-failed'],
    ['circuitDrill irAttemptsWhilePinned', (r) => { r.circuitDrill.irAttemptsWhilePinned = 2; }, 'circuit-drill-failed'],
  ];
  for (const [label, mutate, expectedReason] of reportTamperCases) {
    const tamperedReport = cloneJson(base.report);
    mutate(tamperedReport);
    const tamperedVerdict = evaluateM2FormalGateReport(tamperedReport);
    assert.equal(tamperedVerdict.formalPass, false, `${label}: 篡改后 evaluator 必须 REJECT`);
    assert.equal(tamperedVerdict.accepted, false, label);
    assert.ok(reasonCodes(tamperedVerdict).includes(expectedReason), `${label}: ${JSON.stringify(reasonCodes(tamperedVerdict))}`);
    assert.notDeepEqual(tamperedVerdict, baseVerdict, `${label}: 篡改后 verdict 必须与基线分叉`);
    assert.equal(verdictFingerprintsMatch(baseVerdict, tamperedVerdict), false, `${label}: fingerprint 必须识别漂移`);
  }

  // Tamper one semantic verdict field: the fingerprint helper must see it.
  const verdictMutations = [
    ['formalPass', (v) => { v.formalPass = !v.formalPass; }],
    ['accepted', (v) => { v.accepted = !v.accepted; }],
    ['summary.passedCount', (v) => { v.summary.passedCount -= 1; }],
    ['gate status', (v) => { v.gates[0].status = 'fail'; }],
    ['gate reason', (v) => { v.gates[0].reason = 'synthetic-reason'; }],
    ['gateId', (v) => { v.gates[0].gateId = `${v.gates[0].gateId}-synthetic`; }],
    ['rejectedReasons code', (v) => { v.rejectedReasons.push({ code: 'synthetic-extra-reason', message: 'x' }); }],
    ['window.windowValid', (v) => { v.window.windowValid = false; }],
    ['window.exclusiveWindow', (v) => { v.window.exclusiveWindow = !v.window.exclusiveWindow; }],
    ['window.source', (v) => { v.window.source = `${v.window.source}-synthetic`; }],
    ['window.failedChecks', (v) => { v.window.failedChecks = [...v.window.failedChecks, 'synthetic-check']; }],
    ['window.conflict', (v) => { v.window.conflict = !v.window.conflict; }],
    ['window.outerMetaPresent', (v) => { v.window.outerMetaPresent = !v.window.outerMetaPresent; }],
    ['interval.frameMs.median', (v) => { v.interval.frameMs.median += 1; }],
    ['interval.wallToSettled.median', (v) => { v.interval.wallToSettled.median += 1; }],
    ['interval.upperEdgeUsed', (v) => { v.interval.upperEdgeUsed = !v.interval.upperEdgeUsed; }],
    ['interval.noGo', (v) => { v.interval.noGo = !v.interval.noGo; }],
  ];
  for (const [label, mutate] of verdictMutations) {
    const mutated = cloneJson(baseVerdict);
    mutate(mutated);
    assert.equal(verdictFingerprintsMatch(baseVerdict, mutated), false, `${label}: 必须判 mismatch`);
    assert.equal(verdictFingerprintsMatch(mutated, baseVerdict), false, `${label}: 反向同样 mismatch`);
    assert.notEqual(verdictFingerprint(mutated), verdictFingerprint(baseVerdict), label);
    assert.notDeepEqual(mutated, baseVerdict, label);
  }

  // Injected evaluator that returns a drifted verdict must fail the cross-check
  // (stage=evaluate, evaluator-verdict-mismatch) and emit no report/verdict.
  const mismatchCases = [
    ['gate status mismatch', (v) => { v.gates[0].status = 'fail'; }],
    ['formalPass mismatch', (v) => { v.formalPass = false; }],
    ['window mismatch', (v) => { v.window.windowValid = !v.window.windowValid; }],
    ['rejectedReasons mismatch', (v) => { v.rejectedReasons.push({ code: 'synthetic-extra-reason', message: 'x' }); }],
  ];
  for (const [label, mutateVerdict] of mismatchCases) {
    const mismatch = assembleFormalBundle(cloneJson(sources), {
      report: true,
      evaluator: (report) => {
        const v = cloneJson(evaluateM2FormalGateReport(report));
        mutateVerdict(v);
        return v;
      },
    });
    assert.equal(mismatch.ok, false, `${label}: 必须拒绝`);
    assert.equal(mismatch.stage, 'evaluate', label);
    assert.ok(
      mismatch.errors.some((e) => e.code === 'evaluator-verdict-mismatch' && e.path === 'verdict'),
      `${label}: ${JSON.stringify(mismatch.errors)}`,
    );
    assert.notEqual(mismatch.bundle, null, `${label}: 装配成功的 bundle 仍可诊断`);
    assert.equal(mismatch.report, null, label);
    assert.equal(mismatch.verdict, null, label);
    assertDeepFrozen(mismatch);
  }

  const matched = assembleFormalBundle(cloneJson(sources), {
    report: true,
    evaluator: (report) => evaluateM2FormalGateReport(report),
  });
  assert.equal(matched.ok, true, JSON.stringify(matched.errors));
  assert.deepEqual(matched.report, base.report);
  assert.deepEqual(matched.verdict, base.verdict);
  assert.deepEqual(matched.crossCheck, base.crossCheck);
});

// ---------------------------------------------------------------------------
// 2. CLI end-to-end: --bundle-out consumed by the standalone producer CLI
// ---------------------------------------------------------------------------

test('m394: CLI 端到端 PASS——assemble --report 的 bundle-out 被独立 producer CLI 消费后 report/verdict 深等且 exit 同为 0；分离臂等价', (t) => {
  withTempDir(t, (dir) => {
    const sources = makeSources();
    const files = writeFixtureFiles(dir, sources);
    const armFiles = {
      coldDeck: writeJson(dir, 'arms/coldDeck.json', sources.bundleInput.coldDeck),
      p0: writeJson(dir, 'arms/p0.json', sources.bundleInput.p0),
      pageErrors: writeJson(dir, 'arms/pageErrors.json', sources.bundleInput.pageErrors),
      circuitDrill: writeJson(dir, 'arms/circuitDrill.json', sources.bundleInput.circuitDrill),
      environment: writeJson(dir, 'arms/environment.json', sources.bundleInput.environment),
      evidenceLayers: writeJson(dir, 'arms/evidenceLayers.json', sources.bundleInput.evidenceLayers),
      disclosure: writeJson(dir, 'arms/disclosure.json', sources.bundleInput.disclosure),
    };
    const allInputs = { ...files, ...armFiles };
    const inputSnap = fileTextsSnapshot(allInputs);
    const assembleReport = path.join(dir, 'out', 'assemble-report.json');
    const assembleVerdict = path.join(dir, 'out', 'assemble-verdict.json');
    const assembleBundle = path.join(dir, 'out', 'assemble-bundle.json');

    const assembled = runAssemble([
      '--outer-meta', files.outerMeta,
      '--bundle', files.bundleInput,
      '--report',
      '--out', assembleReport,
      '--verdict-out', assembleVerdict,
      '--bundle-out', assembleBundle,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(assembled.status, 0, `stdout=${assembled.stdout}\nstderr=${assembled.stderr}`);
    assert.equal(assembled.stdout, '');
    assert.ok(assembled.stderr.includes('bundle: ok schema=audit-m2-measurement-bundle/1 warnings=0'), assembled.stderr);
    assert.ok(assembled.stderr.includes(PASS_VERDICT_LINE), assembled.stderr);
    assertFilesUnchanged(inputSnap, allInputs, 'assemble PASS');

    const bundle = readJsonFile(assembleBundle);
    const report = readJsonFile(assembleReport);
    const verdict = readJsonFile(assembleVerdict);
    const direct = direct354(sources);
    assert.equal(direct.ok, true, JSON.stringify(direct.errors));
    assert.deepEqual(bundle, direct.bundle, 'assemble --bundle-out 必须与 M354 直调 bundle 逐字段一致');
    assert.equal(bundle.schemaVersion, M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION);
    assert.equal(bundle.generatedAt, FIXED_GENERATED_AT);
    assert.equal('outerMeta' in bundle, false);
    assert.equal(report.schemaVersion, M2_FORMAL_SCHEMA_VERSION);
    assert.equal(report.kind, M2_FORMAL_REPORT_KIND);
    assert.equal(report.generatedAt, FIXED_GENERATED_AT);
    assert.equal(verdict.formalPass, true);
    assert.equal(verdict.accepted, true);
    assert.equal(verdict.summary.totalCount, M2_FORMAL_REQUIRED_GATE_COUNT);
    assert.equal(verdict.summary.passedCount, M2_FORMAL_REQUIRED_GATE_COUNT);
    assert.equal(validateM2ReportSchema(cloneJson(report)).ok, true);
    const bundleText = fs.readFileSync(assembleBundle, 'utf8');
    assert.equal(bundleText, `${JSON.stringify(bundle, null, 2)}\n`, 'bundle-out 为稳定 pretty JSON');

    // The standalone producer CLI consumes the very same --bundle-out file.
    const produceReport = path.join(dir, 'out', 'produce-report.json');
    const produceVerdict = path.join(dir, 'out', 'produce-verdict.json');
    const produced = runProduce([
      '--outer-meta', files.outerMeta,
      '--bundle', assembleBundle,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', produceReport,
      '--verdict-out', produceVerdict,
    ], { cwd: dir });
    assert.equal(produced.status, 0, `stdout=${produced.stdout}\nstderr=${produced.stderr}`);
    assert.equal(produced.stdout, '');
    assert.equal(produced.stderr.trim(), PASS_VERDICT_LINE);
    assert.ok(assembled.stderr.includes(produced.stderr.trim()), '装配 CLI 的 verdict 摘要行应与 producer CLI 一致');
    const producedReportJson = readJsonFile(produceReport);
    const producedVerdictJson = readJsonFile(produceVerdict);
    assert.deepEqual(producedReportJson, report, '独立 producer CLI 报告必须与 assemble --report 逐字段一致');
    assertVerdictConsistent(producedVerdictJson, verdict, 'CLI PASS producer vs assembly');
    assert.equal(fs.readFileSync(assembleBundle, 'utf8'), bundleText, 'bundle-out 不得被 producer CLI 改写');

    // Independent evaluator on the file-emitted report agrees as well.
    assertVerdictConsistent(
      evaluateM2FormalGateReport(cloneJson(report)),
      verdict,
      'independent evaluator vs assembly CLI verdict',
    );

    // Separate arm files produce the identical report/verdict.
    const armsReport = path.join(dir, 'out', 'arms-report.json');
    const armsVerdict = path.join(dir, 'out', 'arms-verdict.json');
    const arms = runAssemble([
      '--outer-meta', files.outerMeta,
      '--cold-deck', armFiles.coldDeck,
      '--p0', armFiles.p0,
      '--page-errors', armFiles.pageErrors,
      '--circuit-drill', armFiles.circuitDrill,
      '--environment', armFiles.environment,
      '--evidence-layers', armFiles.evidenceLayers,
      '--disclosure', armFiles.disclosure,
      '--report',
      '--out', armsReport,
      '--verdict-out', armsVerdict,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(arms.status, 0, `stdout=${arms.stdout}\nstderr=${arms.stderr}`);
    assert.deepEqual(readJsonFile(armsReport), report, '分离臂装配报告必须与单文件 bundle-input 一致');
    assertVerdictConsistent(readJsonFile(armsVerdict), verdict, 'separate arms vs bundleInput');

    // No reports/ writes and no leftover temp files anywhere in the sandbox.
    assert.equal(fs.existsSync(path.join(dir, 'reports')), false);
    assert.deepEqual(listTree(dir).filter((p) => p.includes('tmp-')), [], '不得残留临时写盘文件');
    assertFilesUnchanged(inputSnap, allInputs, 'PASS 终查');
  });
});

test('m394: CLI 端到端诚实 REJECT——两 CLI 同 bundle 同报告同 verdict 且 exit 同为 1（interval-no-go 与 p0-not-full-pass）', (t) => {
  withTempDir(t, (dir) => {
    const rejectCases = [
      {
        label: 'interval-no-go',
        makeMutator: (b) => { b.coldDeck = makeColdDeckSection({ frameMs: { median: 26, p95: 28 } }); },
        reason: 'interval-no-go',
        gateId: 'cold-deck-frame-ms',
        preserved: (report) => assert.equal(report.coldDeck.frameMs.median, 26, '诚实保留超门实测值'),
      },
      {
        label: 'p0-not-full-pass',
        makeMutator: (b) => { b.p0.snapshot.passed = 33; },
        reason: 'p0-not-full-pass',
        gateId: 'p0-snapshot',
        preserved: (report) => assert.equal(report.p0.snapshot.passed, 33, '诚实保留未满分计数'),
      },
    ];

    for (const item of rejectCases) {
      const sources = makeSources((s) => { item.makeMutator(s.bundleInput); });
      const files = writeFixtureFiles(dir, sources, `${item.label}-`);
      const inputSnap = fileTextsSnapshot(files);
      const assembleReport = path.join(dir, 'out', `${item.label}-assemble-report.json`);
      const assembleVerdict = path.join(dir, 'out', `${item.label}-assemble-verdict.json`);
      const assembleBundle = path.join(dir, 'out', `${item.label}-assemble-bundle.json`);

      const assembled = runAssemble([
        '--outer-meta', files.outerMeta,
        '--bundle', files.bundleInput,
        '--report',
        '--out', assembleReport,
        '--verdict-out', assembleVerdict,
        '--bundle-out', assembleBundle,
        '--generated-at', FIXED_GENERATED_AT,
      ], { cwd: dir });
      assert.equal(assembled.status, 1, `${item.label}: stdout=${assembled.stdout}\nstderr=${assembled.stderr}`);
      assert.ok(assembled.stderr.includes('verdict: formalPass=false'), `${item.label}: ${assembled.stderr}`);
      assert.ok(assembled.stderr.includes(item.reason), `${item.label}: stderr 应含 ${item.reason}\n${assembled.stderr}`);

      const report = readJsonFile(assembleReport);
      const verdict = readJsonFile(assembleVerdict);
      item.preserved(report);
      assert.equal(verdict.formalPass, false, item.label);
      assert.equal(verdict.accepted, false, item.label);
      assert.ok(reasonCodes(verdict).includes(item.reason), `${item.label}: ${JSON.stringify(reasonCodes(verdict))}`);
      assert.equal(gateStatus(verdict, item.gateId), 'fail', `${item.label}: ${item.gateId}`);
      const bundleText = fs.readFileSync(assembleBundle, 'utf8');

      const produceReport = path.join(dir, 'out', `${item.label}-produce-report.json`);
      const produceVerdict = path.join(dir, 'out', `${item.label}-produce-verdict.json`);
      const produced = runProduce([
        '--outer-meta', files.outerMeta,
        '--bundle', assembleBundle,
        '--generated-at', FIXED_GENERATED_AT,
        '--out', produceReport,
        '--verdict-out', produceVerdict,
      ], { cwd: dir });
      assert.equal(produced.status, 1, `${item.label}: stdout=${produced.stdout}\nstderr=${produced.stderr}`);
      assert.ok(produced.stderr.includes('verdict: formalPass=false'), `${item.label}: ${produced.stderr}`);
      assert.ok(produced.stderr.includes(item.reason), `${item.label}: stderr 应含 ${item.reason}\n${produced.stderr}`);
      assert.equal(produced.stderr.trim(), 'verdict: formalPass=false gates=' + verdict.summary.passedCount + '/' + verdict.summary.totalCount + ' rejected=' + reasonCodes(verdict).join(','));
      assert.deepEqual(readJsonFile(produceReport), report, `${item.label}: REJECT 时独立 producer 报告必须与 assemble 逐字段一致`);
      assertVerdictConsistent(readJsonFile(produceVerdict), verdict, `${item.label}: CLI REJECT producer vs assembly`);
      assert.equal(fs.readFileSync(assembleBundle, 'utf8'), bundleText, `${item.label}: bundle-out 不得被 producer CLI 改写`);
      assertVerdictConsistent(
        evaluateM2FormalGateReport(cloneJson(report)),
        verdict,
        `${item.label}: independent evaluator vs assembly CLI verdict`,
      );
      assertFilesUnchanged(inputSnap, files, item.label);
      assert.equal(fs.existsSync(path.join(dir, 'reports')), false);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Mutation teeth: one tampered field must flip BOTH routes to reject
// ---------------------------------------------------------------------------

test('m394: 变异验牙——单字段篡改 bundle 计数/outerMeta/hash/verdict 后两路同翻 reject（exit 1/2 一致）', (t) => {
  withTempDir(t, (dir) => {
    const baseSources = makeSources();
    const baseFiles = writeFixtureFiles(dir, baseSources, 'base-');
    const baseReportOut = path.join(dir, 'out', 'base-report.json');
    const baseVerdictOut = path.join(dir, 'out', 'base-verdict.json');
    const baseBundleOut = path.join(dir, 'out', 'base-bundle.json');
    const baseRun = runAssemble([
      '--outer-meta', baseFiles.outerMeta,
      '--bundle', baseFiles.bundleInput,
      '--report',
      '--out', baseReportOut,
      '--verdict-out', baseVerdictOut,
      '--bundle-out', baseBundleOut,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(baseRun.status, 0, `stdout=${baseRun.stdout}\nstderr=${baseRun.stderr}`);
    const baseReport = readJsonFile(baseReportOut);
    const baseVerdict = readJsonFile(baseVerdictOut);
    const baseBundle = readJsonFile(baseBundleOut);
    assert.equal(baseVerdict.formalPass, true);

    // Bundle-level tamper cases: both the bundle-input (assembly route) and the
    // emitted measurement bundle (producer route) are mutated identically; both
    // routes must flip from exit 0, and for honest-reject (exit 1) cases the two
    // routes must produce field-for-field identical report/verdict.
    const tamperCases = [
      {
        label: 'coldDeck-frameMs',
        exit: 1,
        mutateBundleInput: (b) => { b.coldDeck = makeColdDeckSection({ frameMs: { median: 26, p95: 28 } }); },
        mutateEmittedBundle: (b) => { b.coldDeck.frameMs.median = 26; b.coldDeck.frameMs.p95 = 28; },
        reason: 'interval-no-go',
        gateId: 'cold-deck-frame-ms',
        preserved: (report) => assert.equal(report.coldDeck.frameMs.median, 26),
      },
      {
        label: 'p0-snapshot-count',
        exit: 1,
        mutateBundleInput: (b) => { b.p0.snapshot.passed = 33; },
        mutateEmittedBundle: (b) => { b.p0.snapshot.passed = 33; },
        reason: 'p0-not-full-pass',
        gateId: 'p0-snapshot',
        preserved: (report) => assert.equal(report.p0.snapshot.passed, 33),
      },
      {
        label: 'pageErrors-count',
        exit: 1,
        mutateBundleInput: (b) => {
          b.pageErrors.perGame[0].pageErrors = 1;
          b.pageErrors.pageErrorsTotal = 1;
        },
        mutateEmittedBundle: (b) => {
          b.pageErrors.perGame[0].pageErrors = 1;
          b.pageErrors.pageErrorsTotal = 1;
        },
        reason: 'page-errors-not-green',
        gateId: 'page-errors-sweep',
        preserved: (report) => assert.equal(report.pageErrors.pageErrorsTotal, 1),
      },
      {
        label: 'circuit-l3-pin',
        exit: 1,
        mutateBundleInput: (b) => { b.circuitDrill.pinnedToL3 = false; },
        mutateEmittedBundle: (b) => { b.circuitDrill.pinnedToL3 = false; },
        reason: 'circuit-drill-failed',
        gateId: 'circuit-l3-pin',
        preserved: (report) => assert.equal(report.circuitDrill.pinnedToL3, false),
      },
      {
        label: 'env-layout-hash',
        exit: 2,
        mutateBundleInput: (b) => { b.environment.wasm.layoutKernelSha256 = 'z'.repeat(64); },
        mutateEmittedBundle: (b) => { b.env.wasm.layoutKernelSha256 = 'z'.repeat(64); },
        assemblyNeedles: ['M2 formal bundle assembly rejected input', 'layoutKernelSha256'],
        producerNeedles: ['M2 formal report producer rejected input', 'layoutKernelSha256'],
      },
      {
        label: 'verdict-self-attestation',
        exit: 2,
        mutateBundleInput: (b) => { b.formalPass = true; },
        mutateEmittedBundle: (b) => { b.formalPass = true; },
        assemblyNeedles: ['forbidden-self-attestation-field', '"path": "formalPass"'],
        producerNeedles: ['forbidden-self-attestation-field', '"path": "bundle.formalPass"'],
      },
    ];

    for (const item of tamperCases) {
      const tamperedSources = makeSources((s) => { item.mutateBundleInput(s.bundleInput); });
      const tamperedFiles = writeFixtureFiles(dir, tamperedSources, `${item.label}-`);
      const assembleReportOut = path.join(dir, 'out', `${item.label}-assemble-report.json`);
      const assembleVerdictOut = path.join(dir, 'out', `${item.label}-assemble-verdict.json`);
      const assembleBundleOut = path.join(dir, 'out', `${item.label}-assemble-bundle.json`);

      const assembled = runAssemble([
        '--outer-meta', tamperedFiles.outerMeta,
        '--bundle', tamperedFiles.bundleInput,
        '--report',
        '--out', assembleReportOut,
        '--verdict-out', assembleVerdictOut,
        '--bundle-out', assembleBundleOut,
        '--generated-at', FIXED_GENERATED_AT,
      ], { cwd: dir });
      assert.equal(assembled.status, item.exit, `${item.label} assembly: stdout=${assembled.stdout}\nstderr=${assembled.stderr}`);

      const tamperedEmitted = cloneJson(baseBundle);
      item.mutateEmittedBundle(tamperedEmitted);
      const tamperedEmittedPath = writeJson(dir, `${item.label}-tampered-bundle.json`, tamperedEmitted);
      const produceReportOut = path.join(dir, 'out', `${item.label}-produce-report.json`);
      const produceVerdictOut = path.join(dir, 'out', `${item.label}-produce-verdict.json`);
      const produced = runProduce([
        '--outer-meta', baseFiles.outerMeta,
        '--bundle', tamperedEmittedPath,
        '--generated-at', FIXED_GENERATED_AT,
        '--out', produceReportOut,
        '--verdict-out', produceVerdictOut,
      ], { cwd: dir });
      assert.equal(produced.status, item.exit, `${item.label} producer: stdout=${produced.stdout}\nstderr=${produced.stderr}`);

      if (item.exit === 1) {
        const assemblyVerdict = readJsonFile(assembleVerdictOut);
        const assemblyReport = readJsonFile(assembleReportOut);
        const producerVerdict = readJsonFile(produceVerdictOut);
        const producerReport = readJsonFile(produceReportOut);
        assert.equal(assemblyVerdict.formalPass, false, item.label);
        assert.equal(baseVerdict.formalPass, true, `${item.label}: 基线必须为 PASS（否则变异无牙）`);
        assert.notDeepEqual(assemblyReport, baseReport, `${item.label}: 篡改后报告必须与基线分叉`);
        assert.notDeepEqual(producerReport, baseReport, `${item.label}: 篡改后报告必须与基线分叉`);
        assert.deepEqual(producerReport, assemblyReport, `${item.label}: 两路报告必须逐字段一致`);
        assertVerdictConsistent(producerVerdict, assemblyVerdict, `${item.label}: 两路 verdict`);
        assert.ok(reasonCodes(assemblyVerdict).includes(item.reason), `${item.label}: ${JSON.stringify(reasonCodes(assemblyVerdict))}`);
        assert.equal(gateStatus(assemblyVerdict, item.gateId), 'fail', `${item.label}: ${item.gateId}`);
        assert.notDeepEqual(assemblyVerdict.gates, baseVerdict.gates, `${item.label}: gates 必须与基线分叉`);
        item.preserved(assemblyReport);
        item.preserved(producerReport);
        assert.ok(assembled.stderr.includes('verdict: formalPass=false'), `${item.label}: ${assembled.stderr}`);
        assert.ok(produced.stderr.includes('verdict: formalPass=false'), `${item.label}: ${produced.stderr}`);
        // Independent evaluator on the tampered report agrees with the flip.
        assert.equal(evaluateM2FormalGateReport(cloneJson(assemblyReport)).formalPass, false, item.label);
      } else {
        for (const outPath of [assembleReportOut, assembleVerdictOut, assembleBundleOut, produceReportOut, produceVerdictOut]) {
          assert.equal(fs.existsSync(outPath), false, `${item.label}: 拒绝路径不得落盘 ${outPath}`);
        }
        for (const needle of item.assemblyNeedles) {
          assert.ok(assembled.stderr.includes(needle), `${item.label} assembly stderr 应含 ${needle}\n${assembled.stderr}`);
        }
        for (const needle of item.producerNeedles) {
          assert.ok(produced.stderr.includes(needle), `${item.label} producer stderr 应含 ${needle}\n${produced.stderr}`);
        }
        assert.ok(assembled.stderr.includes('no output emitted'), `${item.label}: ${assembled.stderr}`);
        assert.ok(produced.stderr.includes('no report emitted'), `${item.label}: ${produced.stderr}`);
      }
    }

    // outerMeta tamper cases: same tampered outerMeta fed to both routes.
    const outerMetaCases = [
      {
        label: 'outerMeta-windowValid-false',
        outerMeta: makeValidOuterMeta({ windowValid: false }),
        needles: ['outer-meta-window-declaration-conflict', '"path": "outerMeta.windowValid"'],
        headline: { assembly: 'M2 formal bundle assembly rejected input', producer: 'M2 formal report producer rejected input' },
      },
      {
        label: 'outerMeta-dirty-load',
        outerMeta: (() => {
          const dirty = makeValidOuterMeta();
          delete dirty.windowValid;
          delete dirty.windowValidFailedChecks;
          dirty.maxLoadPctObserved = 70;
          dirty.allLoadsOk = false;
          return dirty;
        })(),
        needles: ['M2 formal report producer rejected input', 'outer-meta-window-invalid', '"path": "outerMeta"'],
        headline: { assembly: 'M2 formal report producer rejected input', producer: 'M2 formal report producer rejected input' },
      },
    ];
    for (const item of outerMetaCases) {
      const outerPath = writeJson(dir, `${item.label}-outerMeta.json`, item.outerMeta);
      const assembleReportOut = path.join(dir, 'out', `${item.label}-assemble-report.json`);
      const assembleVerdictOut = path.join(dir, 'out', `${item.label}-assemble-verdict.json`);
      const assembleBundleOut = path.join(dir, 'out', `${item.label}-assemble-bundle.json`);
      const assembled = runAssemble([
        '--outer-meta', outerPath,
        '--bundle', baseFiles.bundleInput,
        '--report',
        '--out', assembleReportOut,
        '--verdict-out', assembleVerdictOut,
        '--bundle-out', assembleBundleOut,
        '--generated-at', FIXED_GENERATED_AT,
      ], { cwd: dir });
      assert.equal(assembled.status, 2, `${item.label} assembly: stdout=${assembled.stdout}\nstderr=${assembled.stderr}`);
      assert.ok(assembled.stderr.includes(item.headline.assembly), `${item.label}: ${assembled.stderr}`);
      for (const needle of item.needles) {
        assert.ok(assembled.stderr.includes(needle), `${item.label} assembly stderr 应含 ${needle}\n${assembled.stderr}`);
      }

      const produceReportOut = path.join(dir, 'out', `${item.label}-produce-report.json`);
      const produceVerdictOut = path.join(dir, 'out', `${item.label}-produce-verdict.json`);
      const produced = runProduce([
        '--outer-meta', outerPath,
        '--bundle', baseBundleOut,
        '--generated-at', FIXED_GENERATED_AT,
        '--out', produceReportOut,
        '--verdict-out', produceVerdictOut,
      ], { cwd: dir });
      assert.equal(produced.status, 2, `${item.label} producer: stdout=${produced.stdout}\nstderr=${produced.stderr}`);
      assert.ok(produced.stderr.includes(item.headline.producer), `${item.label}: ${produced.stderr}`);
      for (const needle of item.needles) {
        assert.ok(produced.stderr.includes(needle), `${item.label} producer stderr 应含 ${needle}\n${produced.stderr}`);
      }
      for (const outPath of [assembleReportOut, assembleVerdictOut, assembleBundleOut, produceReportOut, produceVerdictOut]) {
        assert.equal(fs.existsSync(outPath), false, `${item.label}: 拒绝路径不得落盘 ${outPath}`);
      }
    }

    // Verdict-field tamper (not a bundle field): flipping one semantic verdict
    // field must break the fingerprint / deepEqual consistency checks and be
    // caught by the evaluator cross-check seam.
    const tamperedVerdict = cloneJson(baseVerdict);
    tamperedVerdict.gates[0].status = 'fail';
    assert.equal(verdictFingerprintsMatch(baseVerdict, tamperedVerdict), false, 'verdict gate 状态篡改必须被识别');
    assert.throws(
      () => assertVerdictConsistent(tamperedVerdict, baseVerdict, 'tampered verdict'),
      (error) => error && error.code === 'ERR_ASSERTION',
      '篡改 verdict 必须使一致性断言转红（断言有牙）',
    );
    const reappraised = evaluateM2FormalGateReport(cloneJson(baseReport));
    assertVerdictConsistent(reappraised, baseVerdict, 'reappraised verdict vs baseline');
    const verdictTamperedCrossCheck = assembleFormalBundle(cloneJson(baseSources), {
      report: true,
      evaluator: (report) => tamperedVerdict,
    });
    assert.equal(verdictTamperedCrossCheck.ok, false, '注入篡改 verdict 必须被装配交叉复核拒绝');
    assert.equal(verdictTamperedCrossCheck.stage, 'evaluate');
    assert.ok(
      verdictTamperedCrossCheck.errors.some((e) => e.code === 'evaluator-verdict-mismatch'),
      JSON.stringify(verdictTamperedCrossCheck.errors),
    );
    assert.equal(fs.existsSync(path.join(dir, 'reports')), false);
  });
});

// ---------------------------------------------------------------------------
// 4. Input read-only & reports/ refusal parity
// ---------------------------------------------------------------------------

test('m394: CLI 输入只读与 reports/ 拒绝——两 CLI 均拒绝写 reports/ 且输入文件逐字节不变', (t) => {
  withTempDir(t, (dir) => {
    const sources = makeSources();
    const files = writeFixtureFiles(dir, sources);
    const inputSnap = fileTextsSnapshot(files);
    const assembleBundleOut = path.join(dir, 'out', 'ro-bundle.json');
    const assembled = runAssemble([
      '--outer-meta', files.outerMeta,
      '--bundle', files.bundleInput,
      '--report',
      '--out', path.join(dir, 'out', 'ro-report.json'),
      '--verdict-out', path.join(dir, 'out', 'ro-verdict.json'),
      '--bundle-out', assembleBundleOut,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(assembled.status, 0, `stdout=${assembled.stdout}\nstderr=${assembled.stderr}`);
    const bundleText = fs.readFileSync(assembleBundleOut, 'utf8');

    // Standalone producer must refuse a reports/ target by default, writing nothing.
    const reportsReport = path.join(dir, 'reports', 'm2', 'm394-never-write.json');
    const refused = runProduce([
      '--outer-meta', files.outerMeta,
      '--bundle', assembleBundleOut,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', reportsReport,
    ], { cwd: dir });
    assert.equal(refused.status, 2, `stdout=${refused.stdout}\nstderr=${refused.stderr}`);
    assert.ok(refused.stderr.includes('reports/'), refused.stderr);
    assert.equal(fs.existsSync(reportsReport), false);

    // Producer must validate every target before writing: --out OK + --verdict-out reports/ => nothing written.
    const produceOkOut = path.join(dir, 'out', 'ro-produce-ok.json');
    const refusedVerdict = runProduce([
      '--outer-meta', files.outerMeta,
      '--bundle', assembleBundleOut,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', produceOkOut,
      '--verdict-out', path.join(dir, 'reports', 'm2', 'm394-verdict-never-write.json'),
    ], { cwd: dir });
    assert.equal(refusedVerdict.status, 2, `stdout=${refusedVerdict.stdout}\nstderr=${refusedVerdict.stderr}`);
    assert.ok(refusedVerdict.stderr.includes('reports/'), refusedVerdict.stderr);
    assert.equal(fs.existsSync(produceOkOut), false, '拒绝必须先于任何落盘');
    assert.equal(fs.existsSync(path.join(dir, 'reports')), false);

    // Assembly CLI must likewise refuse reports/ for --bundle-out by default.
    const refusedBundle = path.join(dir, 'reports', 'm2', 'm394-bundle-never-write.json');
    const assembleOkOut = path.join(dir, 'out', 'ro-assemble-ok.json');
    const refusedAssemble = runAssemble([
      '--outer-meta', files.outerMeta,
      '--bundle', files.bundleInput,
      '--report',
      '--out', assembleOkOut,
      '--bundle-out', refusedBundle,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(refusedAssemble.status, 2, `stdout=${refusedAssemble.stdout}\nstderr=${refusedAssemble.stderr}`);
    assert.ok(refusedAssemble.stderr.includes('reports/'), refusedAssemble.stderr);
    assert.equal(fs.existsSync(refusedBundle), false);
    assert.equal(fs.existsSync(assembleOkOut), false, '拒绝必须先于任何落盘');

    // Assembly CLI --out reports/ also refuses.
    const refusedAssembleOut = path.join(dir, 'reports', 'm2', 'm394-assemble-never-write.json');
    const refusedAssembleMain = runAssemble([
      '--outer-meta', files.outerMeta,
      '--bundle', files.bundleInput,
      '--report',
      '--out', refusedAssembleOut,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(refusedAssembleMain.status, 2, `stdout=${refusedAssembleMain.stdout}\nstderr=${refusedAssembleMain.stderr}`);
    assert.ok(refusedAssembleMain.stderr.includes('reports/'), refusedAssembleMain.stderr);
    assert.equal(fs.existsSync(refusedAssembleOut), false);

    assertFilesUnchanged(inputSnap, files, 'reports 拒绝');
    assert.equal(fs.readFileSync(assembleBundleOut, 'utf8'), bundleText, 'bundle-out 输入只读');
    assert.equal(fs.existsSync(path.join(dir, 'reports')), false);
  });
});
