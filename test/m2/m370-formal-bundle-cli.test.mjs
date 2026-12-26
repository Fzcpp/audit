// M370: pure-Node toothy tests for the M2 formal bundle assembly CLI
// (tools/m2/assemble-formal-bundle.mjs). No browser is launched and nothing is
// written under audit/reports/. All fixture numbers are synthetic values used
// only to exercise assembly / schema / gate / producer logic; they are NOT
// measured evidence.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  USAGE,
  ARM_INPUT_KEYS,
  parseArgs,
  assembleFormalBundle,
  verdictFingerprint,
  verdictFingerprintsMatch,
  runCli,
} from '../../tools/m2/assemble-formal-bundle.mjs';
import { assembleM2FormalMeasurementBundle } from '../../tools/m2/formal-bundle-assembly.mjs';
import {
  M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
  M2_MEASUREMENT_BUNDLE_KIND,
  produceM2FormalGateReport,
} from '../../tools/m2/formal-gate-producer.mjs';
import {
  M2_FORMAL_GAMES,
  M2_FORMAL_SCHEMA_VERSION,
  M2_FORMAL_REPORT_KIND,
  validateM2ReportSchema,
} from '../../tools/m2/formal-gate-schema.mjs';
import {
  evaluateM2FormalGateReport,
  M2_FORMAL_REQUIRED_GATE_COUNT,
} from '../../tools/m2/formal-gate-evaluator.mjs';
import { buildColdDeckTimingReport, expectedColdDeckOrder } from '../../tools/m2/cold-deck-timing.mjs';
import { buildM2PageErrorSection } from '../../tools/m2/pageerror-formal.mjs';
import {
  runNodeCircuitDrill,
  runWindowResetDrill,
  buildCircuitDrillSection,
} from '../../tools/m2/circuit-drill.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const ASSEMBLE_CLI = path.join(AUDIT_DIR, 'tools', 'm2', 'assemble-formal-bundle.mjs');
const PRODUCE_CLI = path.join(AUDIT_DIR, 'tools', 'm2', 'produce-formal-gate-report.mjs');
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

function hasError(result, code, errorPath) {
  return result.errors.some((e) => (code === undefined || e.code === code)
    && (errorPath === undefined || e.path === errorPath));
}

function rejectionSummary(result) {
  return JSON.stringify(result.errors.map((e) => `${e.code}@${e.path}`));
}

function withTempDir(t, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-m2-m370-'));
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

function runAssemble(args, options = {}) {
  return spawnSync(process.execPath, [ASSEMBLE_CLI, ...args], {
    cwd: options.cwd || AUDIT_DIR,
    encoding: 'utf8',
    input: options.input,
    timeout: 60000,
  });
}

function runProduce(args, options = {}) {
  return spawnSync(process.execPath, [PRODUCE_CLI, ...args], {
    cwd: options.cwd || AUDIT_DIR,
    encoding: 'utf8',
    input: options.input,
    timeout: 60000,
  });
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

function makeColdDeckSamples(pairs = 8, values = {}) {
  const auditFrameMs = values.frameMs ?? 12;
  const auditWall = values.wallToSettled ?? 35;
  const order = expectedColdDeckOrder(pairs * 2);
  return order.map((arm, seq) => ({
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
  return buildColdDeckTimingReport({
    samples: makeColdDeckSamples(pairs, options.values),
    outerMeta,
    generatedAt: FIXED_GENERATED_AT,
    approvals: options.approvals,
  });
}

const BASE_COLD_DECK_REPORT = makeColdDeckReport();
if (BASE_COLD_DECK_REPORT.ok !== true || BASE_COLD_DECK_REPORT.accepted !== true) {
  throw new Error(`m370 fixture invalid: ${JSON.stringify(BASE_COLD_DECK_REPORT.problems)}`);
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

function makePageErrorTraces() {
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
  return traces;
}

const BASE_PAGE_ERRORS_RESULT = buildM2PageErrorSection({
  schemaVersion: 'm2-pageerror-sweep/1',
  traces: makePageErrorTraces(),
});
if (BASE_PAGE_ERRORS_RESULT.ok !== true) throw new Error('m370 pageErrors fixture invalid');

const BASE_CIRCUIT_SECTION = buildCircuitDrillSection(runNodeCircuitDrill(), runWindowResetDrill(), undefined);
if (BASE_CIRCUIT_SECTION.summary.ok !== true) throw new Error('m370 circuit fixture invalid');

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

function assembleDirect(bundleInput, outerMeta = makeValidOuterMeta(), generatedAt = FIXED_GENERATED_AT) {
  return assembleM2FormalMeasurementBundle({
    outerMeta,
    generatedAt,
    ...cloneJson(bundleInput),
  });
}

// ---------------------------------------------------------------------------
// 1. Module purity, constants & parseArgs
// ---------------------------------------------------------------------------

test('m370: 模块纯 Node（仅 fs/path/url，无浏览器/chrome.lock/子进程，纯 LF），USAGE 覆盖关键参数', () => {
  const source = fs.readFileSync(ASSEMBLE_CLI, 'utf8');
  assert.equal(source.includes('\r'), false, 'assemble-formal-bundle.mjs 必须为纯 LF');
  assert.equal(/playwright|child_process|chrome\.lock|\.team\/slots|webdriver/i.test(source), false, '不得含浏览器/锁/子进程');
  const stripped = source.replace(/from 'node:(?:fs|path|url)'/g, '');
  assert.equal(/\bfrom\s+['"]node:/.test(stripped), false, 'node: 导入仅限 fs/path/url');
  assert.ok(/from 'node:fs'/.test(source));
  assert.ok(source.includes('assembleM2FormalMeasurementBundle'));
  assert.ok(source.includes('produceM2FormalGateReport'));
  assert.ok(source.includes('evaluateM2FormalGateReport'));
  assert.ok(source.includes('checkWritableTarget'));
  for (const needle of [
    '--outer-meta', '--bundle', '--cold-deck', '--p0', '--page-errors', '--circuit-drill',
    '--environment', '--evidence-layers', '--disclosure', '--report', '--bundle-out',
    '--verdict-out', '--verdict-format', '--allow-reports-write', '--help',
  ]) {
    assert.ok(USAGE.includes(needle), `USAGE 必须包含 ${needle}`);
  }
  assert.deepEqual(ARM_INPUT_KEYS, [
    'coldDeck', 'p0', 'pageErrors', 'circuitDrill', 'environment', 'evidenceLayers', 'disclosure',
  ]);
  assert.equal(typeof parseArgs, 'function');
  assert.equal(typeof assembleFormalBundle, 'function');
  assert.equal(typeof verdictFingerprint, 'function');
  assert.equal(typeof verdictFingerprintsMatch, 'function');
  assert.equal(typeof runCli, 'function');
});

test('m370: parseArgs 解析单文件与分离臂参数及默认值；未知/缺值/互斥/缺必需臂/非 report 附加输出抛错', () => {
  const full = parseArgs([
    '--outer-meta', 'outer.json',
    '--bundle', 'bundle.json',
    '--report',
    '--out', 'report.json',
    '--bundle-out', 'b.json',
    '--verdict-out', 'v.json',
    '--verdict-format', 'markdown',
    '--generated-at', FIXED_GENERATED_AT,
    '--allow-reports-write',
  ]);
  assert.equal(full.outerMetaPath, 'outer.json');
  assert.equal(full.bundlePath, 'bundle.json');
  assert.equal(full.report, true);
  assert.equal(full.outPath, 'report.json');
  assert.equal(full.bundleOutPath, 'b.json');
  assert.equal(full.verdictOutPath, 'v.json');
  assert.equal(full.verdictFormat, 'markdown');
  assert.equal(full.verdictFormatSet, true);
  assert.equal(full.generatedAt, FIXED_GENERATED_AT);
  assert.equal(full.allowReportsWrite, true);

  const defaults = parseArgs(['--outer-meta', '-', '--bundle', '-']);
  assert.equal(defaults.report, false);
  assert.equal(defaults.outPath, null);
  assert.equal(defaults.verdictFormat, 'json');
  assert.equal(defaults.allowReportsWrite, false);

  const arms = parseArgs([
    '--outer-meta', 'o',
    '--cold-deck', 'c', '--p0', 'p', '--page-errors', 'e',
    '--circuit-drill', 'd', '--environment', 'env', '--evidence-layers', 'ev', '--disclosure', 'di',
    '--tier-counts', 't', '--interval-ruling', 'ir',
  ]);
  assert.equal(arms.bundlePath, null);
  assert.equal(arms.coldDeckPath, 'c');
  assert.equal(arms.p0Path, 'p');
  assert.equal(arms.pageErrorsPath, 'e');
  assert.equal(arms.circuitDrillPath, 'd');
  assert.equal(arms.environmentPath, 'env');
  assert.equal(arms.evidenceLayersPath, 'ev');
  assert.equal(arms.disclosurePath, 'di');
  assert.equal(arms.tierCountsPath, 't');
  assert.equal(arms.intervalRulingPath, 'ir');

  const envAlias = parseArgs([
    '--outer-meta', 'o', '--cold-deck', 'c', '--p0', 'p', '--page-errors', 'e',
    '--circuit-drill', 'd', '--env', 'env', '--evidence-layers', 'ev', '--disclosure', 'di',
  ]);
  assert.equal(envAlias.environmentPath, 'env');

  assert.throws(() => parseArgs([]), /missing --outer-meta/);
  assert.throws(() => parseArgs(['--outer-meta', 'o']), /missing --bundle/);
  assert.throws(() => parseArgs(['--outer-meta', 'o', '--cold-deck', 'c']), /missing --p0/);
  assert.throws(() => parseArgs(['--outer-meta', 'o', '--bundle', 'b', '--cold-deck', 'c']), /不能与/);
  assert.throws(() => parseArgs(['--outer-meta', 'o', '--bundle', 'b', '--nope']), /unknown argument --nope/);
  assert.throws(() => parseArgs(['--outer-meta']), /requires a value/);
  assert.throws(() => parseArgs(['--outer-meta', '--bundle', 'b']), /requires a value/);
  assert.throws(
    () => parseArgs(['--outer-meta', 'o', '--bundle', 'b', '--report', '--verdict-format', 'xml']),
    /must be json or markdown/,
  );
  assert.throws(
    () => parseArgs(['--outer-meta', 'o', '--bundle', 'b', '--verdict-out', 'v']),
    /requires --report/,
  );
  assert.throws(
    () => parseArgs(['--outer-meta', 'o', '--bundle', 'b', '--bundle-out', 'b2']),
    /requires --report/,
  );
  assert.throws(
    () => parseArgs(['--outer-meta', 'o', '--bundle', 'b', '--verdict-format', 'markdown']),
    /requires --report/,
  );
  assert.throws(
    () => parseArgs([
      '--outer-meta', 'o', '--cold-deck', 'c', '--p0', 'p', '--page-errors', 'e',
      '--circuit-drill', 'd', '--environment', 'x', '--env', 'y', '--evidence-layers', 'ev', '--disclosure', 'di',
    ]),
    /不能同时提供/,
  );
  const dupEnvPrefix = [
    '--outer-meta', 'o', '--cold-deck', 'c', '--p0', 'p', '--page-errors', 'e',
    '--circuit-drill', 'd',
  ];
  const dupEnvSuffix = ['--evidence-layers', 'ev', '--disclosure', 'di'];
  assert.throws(
    () => parseArgs([...dupEnvPrefix, '--env', 'env1', '--environment', 'env2', ...dupEnvSuffix]),
    /不能同时提供/,
    '--env env1 --environment env2 两个顺序都必须拒绝',
  );
  assert.throws(
    () => parseArgs([...dupEnvPrefix, '--environment', 'env1', '--env', 'env2', ...dupEnvSuffix]),
    /不能同时提供/,
    '--environment env1 --env env2 两个顺序都必须拒绝',
  );
  assert.throws(
    () => parseArgs([...dupEnvPrefix, '--env', 'env1', '--env', 'env2', ...dupEnvSuffix]),
    /不能同时提供/,
    '重复 --env 同样拒绝',
  );
  assert.throws(
    () => parseArgs([...dupEnvPrefix, '--environment', 'env1', '--environment', 'env2', ...dupEnvSuffix]),
    /不能同时提供/,
    '重复 --environment 同样拒绝',
  );
  assert.equal(parseArgs(['--help']).help, true);
  assert.equal(parseArgs(['-h']).help, true);
});

// ---------------------------------------------------------------------------
// 2. Pure function: happy path / isolation / freezing
// ---------------------------------------------------------------------------

test('m370: 纯函数 assembleFormalBundle 正常装配——单文件与分离臂等价、与 M354+M346 直接调用逐字段一致、输出深冻结', () => {
  const outerMeta = makeValidOuterMeta();
  const bundleInput = makeBundleInput();
  const snapshot = JSON.stringify({ outerMeta, bundleInput });
  const frozenSources = deepFreeze({ outerMeta, bundleInput, generatedAt: FIXED_GENERATED_AT });
  const res = assembleFormalBundle(frozenSources, { report: true });

  assert.equal(res.ok, true, rejectionSummary(res));
  assert.equal(res.stage, 'complete');
  assert.equal(res.reportRequested, true);
  assert.equal(res.formalPass, true);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.warnings, []);
  assert.equal(JSON.stringify({ outerMeta, bundleInput }), snapshot, '不得修改输入');

  const directAssembled = assembleDirect(bundleInput, outerMeta, FIXED_GENERATED_AT);
  assert.equal(directAssembled.ok, true, rejectionSummary(directAssembled));
  assert.deepEqual(res.bundle, directAssembled.bundle);
  assert.equal(res.bundle.schemaVersion, M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION);
  assert.equal(res.bundle.kind, M2_MEASUREMENT_BUNDLE_KIND);
  assert.equal(res.bundle.generatedAt, FIXED_GENERATED_AT);
  assert.equal('outerMeta' in res.bundle, false, 'bundle 不携带 outerMeta / 窗口自报');
  assert.equal('windowValid' in res.bundle, false);
  assert.deepEqual(res.outerMeta, outerMeta);

  const directProduced = produceM2FormalGateReport({
    outerMeta,
    bundle: directAssembled.bundle,
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(directProduced.ok, true, JSON.stringify(directProduced.errors));
  assert.deepEqual(res.report, directProduced.report);
  assert.deepEqual(res.verdict, directProduced.verdict);
  assert.equal(res.report.schemaVersion, M2_FORMAL_SCHEMA_VERSION);
  assert.equal(res.report.kind, M2_FORMAL_REPORT_KIND);
  assert.equal(res.verdict.formalPass, true);
  assert.equal(res.verdict.summary.totalCount, M2_FORMAL_REQUIRED_GATE_COUNT);
  assert.equal(res.verdict.summary.passedCount, M2_FORMAL_REQUIRED_GATE_COUNT);
  assert.deepEqual(res.crossCheck, {
    performed: true,
    match: true,
    producerFormalPass: true,
    evaluatorFormalPass: true,
  });
  assertDeepFrozen(res);
  assert.throws(() => { res.bundle.p0.snapshot.passed = 1; }, TypeError);
  assert.throws(() => { res.report.p0.snapshot.passed = 1; }, TypeError);
  assert.throws(() => { res.verdict.gates[0].status = 'x'; }, TypeError);
  assert.notEqual(res.bundle.env, bundleInput.environment, '输出不得与输入共享引用');

  // Separate arm parts produce the identical bundle/report/verdict.
  const partsRes = assembleFormalBundle({
    outerMeta,
    coldDeck: bundleInput.coldDeck,
    p0: bundleInput.p0,
    pageErrors: bundleInput.pageErrors,
    circuitDrill: bundleInput.circuitDrill,
    environment: bundleInput.environment,
    evidenceLayers: bundleInput.evidenceLayers,
    disclosure: bundleInput.disclosure,
    generatedAt: FIXED_GENERATED_AT,
  }, { report: true });
  assert.equal(partsRes.ok, true, rejectionSummary(partsRes));
  assert.deepEqual(partsRes.bundle, res.bundle);
  assert.deepEqual(partsRes.report, res.report);
  assert.deepEqual(partsRes.verdict, res.verdict);

  // Bundle-only mode (no report requested).
  const bundleOnly = assembleFormalBundle({ outerMeta, bundleInput, generatedAt: FIXED_GENERATED_AT });
  assert.equal(bundleOnly.ok, true, rejectionSummary(bundleOnly));
  assert.equal(bundleOnly.reportRequested, false);
  assert.equal(bundleOnly.report, null);
  assert.equal(bundleOnly.verdict, null);
  assert.equal(bundleOnly.formalPass, null);
  assert.equal(bundleOnly.crossCheck, null);
  assert.deepEqual(bundleOnly.bundle, res.bundle);
  assertDeepFrozen(bundleOnly);

  // Embedded outerMeta + generatedAt equal to the CLI inputs is accepted.
  const embedded = assembleFormalBundle({
    outerMeta,
    generatedAt: FIXED_GENERATED_AT,
    bundleInput: {
      ...cloneJson(bundleInput),
      outerMeta: cloneJson(outerMeta),
      generatedAt: FIXED_GENERATED_AT,
    },
  });
  assert.equal(embedded.ok, true, rejectionSummary(embedded));
  assert.deepEqual(embedded.bundle, res.bundle);
});

// ---------------------------------------------------------------------------
// 3. Pure function: wrapper-level input hardening / conflicts
// ---------------------------------------------------------------------------

test('m370: 纯函数输入校验与冲突拒绝（内嵌 outerMeta/generatedAt、重复来源、未知键/snake/自报、非普通对象、getter、symbol、__proto__）', () => {
  const outerMeta = makeValidOuterMeta();
  const bundleInput = makeBundleInput();

  function expectFail(sources, expected, options = {}, label = '') {
    let res;
    assert.doesNotThrow(() => { res = assembleFormalBundle(sources, options); }, `${label}: 不得抛异常`);
    assert.equal(res.ok, false, `${label}: 必须拒绝`);
    assert.equal(res.stage, 'input', `${label}: stage 必须为 input（实际 ${res.stage}）`);
    assert.equal(res.bundle, null, label);
    assert.equal(res.report, null, label);
    assert.equal(res.verdict, null, label);
    assert.equal(res.formalPass, null, label);
    assert.ok(res.errors.length > 0, `${label}: 必须给出结构化错误`);
    if (expected) {
      assert.ok(
        res.errors.some((e) => e.code === expected.code && (expected.path === undefined || e.path === expected.path)),
        `${label}: 期望 ${expected.code}@${expected.path}，实际 ${rejectionSummary(res)}`,
      );
    }
    assertDeepFrozen(res);
    return res;
  }

  expectFail(
    { outerMeta, bundleInput: { ...cloneJson(bundleInput), outerMeta: makeValidOuterMeta({ maxLoadPctObserved: 1 }) } },
    { code: 'outer-meta-conflict', path: 'bundleInput.outerMeta' },
    {},
    'embedded outerMeta conflict',
  );
  expectFail(
    {
      outerMeta,
      bundleInput: { ...cloneJson(bundleInput), outerMeta: makeValidOuterMeta(), generatedAt: FIXED_GENERATED_AT },
      generatedAt: '2026-12-27T00:00:00.000Z',
    },
    { code: 'conflict', path: 'generatedAt' },
    {},
    'generatedAt conflict',
  );
  expectFail(
    { outerMeta, bundleInput, generatedAt: 'not-a-date' },
    { code: 'invalid-generated-at', path: 'generatedAt' },
    {},
    'invalid generatedAt',
  );
  expectFail(
    { outerMeta, bundleInput, coldDeck: cloneJson(bundleInput.coldDeck) },
    { code: 'duplicate-input', path: 'coldDeck' },
    {},
    'bundleInput + separate parts',
  );
  expectFail(
    { outerMeta, bundleInput, extra: 1 },
    { code: 'unexpected-field', path: 'extra' },
    {},
    'unknown source key',
  );
  expectFail(
    { outerMeta, bundleInput, cold_deck: cloneJson(bundleInput.coldDeck) },
    { code: 'snake-case-alias', path: 'cold_deck' },
    {},
    'snake_case source key',
  );
  expectFail(
    { outerMeta, bundleInput, formalPass: true },
    { code: 'forbidden-self-attestation-field', path: 'formalPass' },
    {},
    'self-attestation source key',
  );
  expectFail({ bundleInput }, { code: 'missing-input', path: 'outerMeta' }, {}, 'missing outerMeta');
  expectFail([], { code: 'invalid-type', path: '$' }, {}, 'array sources');
  expectFail(null, { code: 'invalid-type', path: '$' }, {}, 'null sources');
  expectFail({ outerMeta, bundleInput: null }, { code: 'invalid-type', path: 'bundleInput' }, {}, 'null bundleInput');
  expectFail({ outerMeta, bundleInput }, undefined, { nope: true }, 'unknown option');
  expectFail({ outerMeta, bundleInput }, undefined, { report: 'yes' }, 'non-boolean report option');
  expectFail(
    { outerMeta, bundleInput },
    { code: 'invalid-option', path: 'options.evaluator' },
    { report: true, evaluator: 'not-a-function' },
    'non-function evaluator option',
  );
  expectFail(
    { outerMeta, bundleInput },
    { code: 'invalid-option', path: 'options.evaluator' },
    { report: false, evaluator: () => ({}) },
    'evaluator without report',
  );

  const throwing = { outerMeta, bundleInput };
  Object.defineProperty(throwing, 'generatedAt', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('boom'); },
  });
  expectFail(throwing, { code: 'unreadable-field', path: 'generatedAt' }, {}, 'throwing getter');

  const protoRaw = JSON.parse(`{"__proto__":{"polluted":true},${JSON.stringify(bundleInput).slice(1)}`);
  expectFail({ outerMeta, bundleInput: protoRaw }, { code: 'forbidden-key', path: 'bundleInput.__proto__' }, {}, '__proto__ key');
  assert.equal({}.polluted, undefined, '不得污染 Object.prototype');

  const withSymbol = cloneJson(bundleInput);
  withSymbol[Symbol('x')] = 1;
  expectFail({ outerMeta, bundleInput: withSymbol }, { code: 'unexpected-symbol-key', path: 'bundleInput' }, {}, 'symbol key');

  const nullProto = Object.create(null);
  for (const key of Object.keys(bundleInput)) nullProto[key] = cloneJson(bundleInput[key]);
  expectFail({ outerMeta, bundleInput: nullProto }, { code: 'invalid-type', path: 'bundleInput' }, {}, 'null-proto bundleInput');
});

// ---------------------------------------------------------------------------
// 4. Pure function: assembly rejects / honest rejects / producer rejects
// ---------------------------------------------------------------------------

test('m370: 纯函数 fail-closed——缺段/坏 outerMeta/M343 局部投影装配拒绝；红项诚实报告 formalPass=false；producer 拒绝 stage=producer', () => {
  const outerMeta = makeValidOuterMeta();

  const missing = makeBundleInput((b) => { delete b.pageErrors; });
  const missingRes = assembleFormalBundle({ outerMeta, bundleInput: missing, generatedAt: FIXED_GENERATED_AT }, { report: true });
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.stage, 'assemble');
  assert.ok(hasError(missingRes, 'missing-input', 'pageErrors'), rejectionSummary(missingRes));
  assert.equal(missingRes.bundle, null);
  assert.equal(missingRes.report, null);
  assert.equal(missingRes.verdict, null);
  assertDeepFrozen(missingRes);

  const badMeta = assembleFormalBundle({
    outerMeta: makeValidOuterMeta({ windowValid: false }),
    bundleInput: makeBundleInput(),
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(badMeta.ok, false);
  assert.equal(badMeta.stage, 'assemble');
  assert.ok(
    hasError(badMeta, 'outer-meta-window-declaration-conflict', 'outerMeta.windowValid'),
    rejectionSummary(badMeta),
  );

  const partialP0 = assembleFormalBundle({
    outerMeta,
    generatedAt: FIXED_GENERATED_AT,
    bundleInput: makeBundleInput((b) => {
      b.p0 = {
        schemaVersion: 'm2-dom-p0-optin/1',
        p0Projection: { formalSchemaCompliant: false, snapshot: { onlyReference: null, onlyAdapted: null } },
      };
    }),
  });
  assert.equal(partialP0.ok, false);
  assert.equal(partialP0.stage, 'assemble');
  assert.ok(
    hasError(partialP0, 'p0-projection-not-formal', 'p0.p0Projection.formalSchemaCompliant'),
    rejectionSummary(partialP0),
  );

  // Honest red timing: assembly + producer succeed, evaluator REJECTs (formalPass=false).
  const red = assembleFormalBundle({
    outerMeta,
    generatedAt: FIXED_GENERATED_AT,
    bundleInput: makeBundleInput((b) => {
      b.coldDeck = makeColdDeckSection({ frameMs: { median: 26, p95: 28 } });
    }),
  }, { report: true });
  assert.equal(red.ok, true, rejectionSummary(red));
  assert.equal(red.stage, 'complete');
  assert.equal(red.formalPass, false);
  assert.equal(red.verdict.formalPass, false);
  assert.ok(red.verdict.rejectedReasons.some((r) => r.code === 'interval-no-go'), JSON.stringify(red.verdict.rejectedReasons));
  assert.equal(red.report.coldDeck.frameMs.median, 26, '诚实保留超门实测值');
  assert.deepEqual(red.crossCheck, {
    performed: true,
    match: true,
    producerFormalPass: false,
    evaluatorFormalPass: false,
  });

  // Dirty but self-consistent outerMeta: assembly warns + passes, producer rejects.
  const dirtyMeta = makeValidOuterMeta();
  delete dirtyMeta.windowValid;
  delete dirtyMeta.windowValidFailedChecks;
  dirtyMeta.maxLoadPctObserved = 70;
  dirtyMeta.allLoadsOk = false;
  const producerReject = assembleFormalBundle({
    outerMeta: dirtyMeta,
    bundleInput: makeBundleInput(),
    generatedAt: FIXED_GENERATED_AT,
  }, { report: true });
  assert.equal(producerReject.ok, false);
  assert.equal(producerReject.stage, 'producer');
  assert.ok(producerReject.bundle !== null, '装配成功但 producer 拒绝时 bundle 仍可诊断');
  assert.equal(producerReject.report, null);
  assert.equal(producerReject.verdict, null);
  assert.equal(producerReject.formalPass, null);
  assert.ok(hasError(producerReject, 'outer-meta-window-invalid', 'outerMeta'), rejectionSummary(producerReject));
  assert.ok(producerReject.warnings.some((w) => /windowValid=false/.test(w)), JSON.stringify(producerReject.warnings));
  assertDeepFrozen(producerReject);
});

// ---------------------------------------------------------------------------
// 4B. Pure function: evaluator verdict cross-check (fingerprint + injection)
// ---------------------------------------------------------------------------

test('m370: verdict 交叉复核——fingerprint 识别 gate 状态/拒绝码/窗口字段不一致；注入 evaluator 不一致返回 evaluator-verdict-mismatch，抛错返回 evaluator-threw', () => {
  const outerMeta = makeValidOuterMeta();
  const sources = { outerMeta, bundleInput: makeBundleInput(), generatedAt: FIXED_GENERATED_AT };
  const base = assembleFormalBundle(sources, { report: true });
  assert.equal(base.ok, true, rejectionSummary(base));
  const producedVerdict = base.verdict;
  assert.equal(producedVerdict.formalPass, true);
  assert.equal(producedVerdict.gates[0].status, 'pass');
  assert.equal(producedVerdict.window.windowValid, true);
  assert.equal(typeof producedVerdict.interval.frameMs.median, 'number');
  assert.equal(verdictFingerprint(null), 'invalid');
  assert.equal(verdictFingerprint([]), 'invalid');
  assert.equal(
    verdictFingerprint({ formalPass: true }),
    verdictFingerprint({ formalPass: true, unknownFieldIgnored: 'yes' }),
    'fingerprint 只覆盖裁决语义字段',
  );

  const clone = cloneJson(producedVerdict);
  assert.equal(verdictFingerprintsMatch(producedVerdict, clone), true);
  assert.equal(verdictFingerprint(producedVerdict), verdictFingerprint(clone));

  const mutations = [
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
  for (const [label, mutate] of mutations) {
    const mutated = cloneJson(producedVerdict);
    mutate(mutated);
    assert.equal(verdictFingerprintsMatch(producedVerdict, mutated), false, `${label}: 必须判 mismatch`);
    assert.equal(verdictFingerprintsMatch(mutated, producedVerdict), false, `${label}: 反向同样 mismatch`);
    assert.notEqual(verdictFingerprint(mutated), verdictFingerprint(producedVerdict), label);
  }

  const mismatchEval = (report) => {
    const v = cloneJson(evaluateM2FormalGateReport(report));
    v.gates[0].status = 'fail';
    return v;
  };
  const mismatch = assembleFormalBundle(sources, { report: true, evaluator: mismatchEval });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.stage, 'evaluate');
  assert.ok(hasError(mismatch, 'evaluator-verdict-mismatch', 'verdict'), rejectionSummary(mismatch));
  assert.notEqual(mismatch.bundle, null, '装配成功的 bundle 仍可诊断');
  assert.notEqual(mismatch.outerMeta, null);
  assert.equal(mismatch.report, null);
  assert.equal(mismatch.verdict, null);
  assert.equal(mismatch.formalPass, null);
  assert.equal(mismatch.crossCheck, null);
  assertDeepFrozen(mismatch);

  const windowMismatch = assembleFormalBundle(sources, {
    report: true,
    evaluator: (report) => {
      const v = cloneJson(evaluateM2FormalGateReport(report));
      v.window.windowValid = !v.window.windowValid;
      return v;
    },
  });
  assert.equal(windowMismatch.ok, false);
  assert.equal(windowMismatch.stage, 'evaluate');
  assert.ok(hasError(windowMismatch, 'evaluator-verdict-mismatch', 'verdict'), rejectionSummary(windowMismatch));

  const reasonMismatch = assembleFormalBundle(sources, {
    report: true,
    evaluator: (report) => {
      const v = cloneJson(evaluateM2FormalGateReport(report));
      v.rejectedReasons.push({ code: 'synthetic-extra-reason', message: 'x' });
      return v;
    },
  });
  assert.equal(reasonMismatch.ok, false);
  assert.equal(reasonMismatch.stage, 'evaluate');
  assert.ok(hasError(reasonMismatch, 'evaluator-verdict-mismatch', 'verdict'), rejectionSummary(reasonMismatch));

  const throwing = assembleFormalBundle(sources, {
    report: true,
    evaluator: () => { throw new Error('synthetic-evaluator-boom'); },
  });
  assert.equal(throwing.ok, false);
  assert.equal(throwing.stage, 'evaluate');
  assert.ok(hasError(throwing, 'evaluator-threw', '$'), rejectionSummary(throwing));
  assert.ok(throwing.errors.some((e) => e.message.includes('synthetic-evaluator-boom')), rejectionSummary(throwing));
  assert.equal(throwing.report, null);
  assert.equal(throwing.verdict, null);
  assertDeepFrozen(throwing);

  const nonObject = assembleFormalBundle(sources, { report: true, evaluator: () => null });
  assert.equal(nonObject.ok, false);
  assert.equal(nonObject.stage, 'evaluate');
  assert.ok(hasError(nonObject, 'evaluator-verdict-mismatch', 'verdict'), rejectionSummary(nonObject));

  const matched = assembleFormalBundle(sources, {
    report: true,
    evaluator: (report) => evaluateM2FormalGateReport(report),
  });
  assert.equal(matched.ok, true, rejectionSummary(matched));
  assert.deepEqual(matched.report, base.report);
  assert.deepEqual(matched.verdict, base.verdict);
  assert.deepEqual(matched.crossCheck, base.crossCheck);
});

// ---------------------------------------------------------------------------
// 5. CLI: default mode (single-file bundle-input -> stdout / out/ / stdin)
// ---------------------------------------------------------------------------

test('m370: CLI 默认单文件装配 stdout bundle exit 0 且零落盘；--out 写普通 out/ 路径；stdin 输入；默认 generatedAt 可解析', (t) => {
  withTempDir(t, (dir) => {
    const outerMeta = makeValidOuterMeta();
    const bundleInput = makeBundleInput();
    const outerPath = writeJson(dir, 'outerMeta.json', outerMeta);
    const bundlePath = writeJson(dir, 'bundle-input.json', bundleInput);
    const before = listTree(dir);

    const res = runAssemble(['--outer-meta', outerPath, '--bundle', bundlePath, '--generated-at', FIXED_GENERATED_AT], { cwd: dir });
    assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    const direct = assembleDirect(bundleInput, outerMeta, FIXED_GENERATED_AT);
    assert.equal(direct.ok, true, rejectionSummary(direct));
    assert.deepEqual(JSON.parse(res.stdout), direct.bundle);
    assert.ok(res.stderr.includes('bundle: ok schema=audit-m2-measurement-bundle/1 warnings=0'), res.stderr);
    assert.deepEqual(listTree(dir), before, '默认 stdout 输出不得落盘或写 reports/');

    const outPath = path.join(dir, 'out', 'bundle.json');
    const toFile = runAssemble([
      '--outer-meta', outerPath, '--bundle', bundlePath,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', outPath,
    ], { cwd: dir });
    assert.equal(toFile.status, 0, `stdout=${toFile.stdout}\nstderr=${toFile.stderr}`);
    assert.equal(toFile.stdout, '');
    assert.deepEqual(JSON.parse(fs.readFileSync(outPath, 'utf8')), direct.bundle);
    assert.equal(fs.existsSync(path.join(dir, 'reports')), false);

    const viaStdin = runAssemble([
      '--outer-meta', outerPath, '--bundle', '-', '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir, input: JSON.stringify(bundleInput) });
    assert.equal(viaStdin.status, 0, `stdout=${viaStdin.stdout}\nstderr=${viaStdin.stderr}`);
    assert.deepEqual(JSON.parse(viaStdin.stdout), direct.bundle);

    const auto = runAssemble(['--outer-meta', outerPath, '--bundle', bundlePath], { cwd: dir });
    assert.equal(auto.status, 0, `stderr=${auto.stderr}`);
    assert.ok(!Number.isNaN(Date.parse(JSON.parse(auto.stdout).generatedAt)));
  });
});

// ---------------------------------------------------------------------------
// 6. CLI: separate real arm files + --report -> exit 0, M346 shape parity
// ---------------------------------------------------------------------------

test('m370: CLI 分离臂（真实 M344/M349/M340 产物）+ --report 产出报告/裁决 exit 0，与 M346 producer CLI 逐字段一致', (t) => {
  withTempDir(t, (dir) => {
    const outerMeta = makeValidOuterMeta();
    const coldDeck = cloneJson(BASE_COLD_DECK_REPORT);
    assert.equal(coldDeck.schemaVersion, 'audit-m2-cold-deck-timing/1');
    assert.equal(coldDeck.accepted, true);
    const pageErrors = cloneJson(BASE_PAGE_ERRORS_RESULT);
    assert.equal(pageErrors.ok, true);
    const circuitDrill = cloneJson(BASE_CIRCUIT_SECTION);
    assert.equal(circuitDrill.schemaVersion, 'circuit-drill/1');
    assert.equal(circuitDrill.summary.ok, true);
    const p0 = makeP0Section();
    const environment = makeEnvironment();
    const evidenceLayers = makeEvidenceLayers();
    const disclosure = makeDisclosure();

    const outerPath = writeJson(dir, 'outerMeta.json', outerMeta);
    const coldPath = writeJson(dir, 'coldDeck.json', coldDeck);
    const p0Path = writeJson(dir, 'p0.json', p0);
    const pePath = writeJson(dir, 'pageErrors.json', pageErrors);
    const circuitPath = writeJson(dir, 'circuitDrill.json', circuitDrill);
    const envPath = writeJson(dir, 'environment.json', environment);
    const layersPath = writeJson(dir, 'evidenceLayers.json', evidenceLayers);
    const disclosurePath = writeJson(dir, 'disclosure.json', disclosure);

    const armArgs = [
      '--outer-meta', outerPath,
      '--cold-deck', coldPath,
      '--p0', p0Path,
      '--page-errors', pePath,
      '--circuit-drill', circuitPath,
      '--environment', envPath,
      '--evidence-layers', layersPath,
      '--disclosure', disclosurePath,
    ];
    const reportOut = path.join(dir, 'out', 'report.json');
    const verdictOut = path.join(dir, 'out', 'verdict.json');
    const bundleOut = path.join(dir, 'out', 'bundle.json');
    const res = runAssemble([
      ...armArgs,
      '--report',
      '--out', reportOut,
      '--verdict-out', verdictOut,
      '--bundle-out', bundleOut,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.equal(res.stdout, '');
    assert.ok(res.stderr.includes('verdict: formalPass=true gates=15/15 rejected=none'), res.stderr);

    const report = JSON.parse(fs.readFileSync(reportOut, 'utf8'));
    const verdict = JSON.parse(fs.readFileSync(verdictOut, 'utf8'));
    const bundle = JSON.parse(fs.readFileSync(bundleOut, 'utf8'));

    const directAssembled = assembleM2FormalMeasurementBundle({
      outerMeta,
      generatedAt: FIXED_GENERATED_AT,
      coldDeck: cloneJson(coldDeck),
      p0: cloneJson(p0),
      pageErrors: cloneJson(pageErrors),
      circuitDrill: cloneJson(circuitDrill),
      environment: cloneJson(environment),
      evidenceLayers: cloneJson(evidenceLayers),
      disclosure: cloneJson(disclosure),
    });
    assert.equal(directAssembled.ok, true, rejectionSummary(directAssembled));
    assert.deepEqual(bundle, directAssembled.bundle);
    const directProduced = produceM2FormalGateReport({
      outerMeta,
      bundle: directAssembled.bundle,
      generatedAt: FIXED_GENERATED_AT,
    });
    assert.equal(directProduced.ok, true, JSON.stringify(directProduced.errors));
    assert.deepEqual(report, directProduced.report);
    assert.deepEqual(verdict, directProduced.verdict);
    assert.equal(report.schemaVersion, 'audit-m2-formal-gate-report/1');
    assert.equal(report.kind, 'audit-m2-formal-gate-report');
    assert.equal(validateM2ReportSchema(report).ok, true);
    assert.equal(verdict.formalPass, true);
    assert.equal(verdict.summary.passedCount, M2_FORMAL_REQUIRED_GATE_COUNT);
    assert.equal(verdict.summary.totalCount, M2_FORMAL_REQUIRED_GATE_COUNT);
    assert.equal(evaluateM2FormalGateReport(report).formalPass, true);

    // M346 producer CLI accepts the emitted bundle and yields the same report/verdict & exit code.
    const m346ReportOut = path.join(dir, 'out', 'm346-report.json');
    const m346VerdictOut = path.join(dir, 'out', 'm346-verdict.json');
    const m346 = runProduce([
      '--outer-meta', outerPath,
      '--bundle', bundleOut,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', m346ReportOut,
      '--verdict-out', m346VerdictOut,
    ], { cwd: dir });
    assert.equal(m346.status, 0, `stdout=${m346.stdout}\nstderr=${m346.stderr}`);
    assert.equal(m346.stderr.trim(), 'verdict: formalPass=true gates=15/15 rejected=none');
    assert.ok(res.stderr.includes(m346.stderr.trim()), `stderr 摘要行应与 M346 一致: ${res.stderr}`);
    assert.deepEqual(JSON.parse(fs.readFileSync(m346ReportOut, 'utf8')), report);
    assert.deepEqual(JSON.parse(fs.readFileSync(m346VerdictOut, 'utf8')), verdict);

    // --env alias works for arm input.
    const aliasRes = runAssemble([
      '--outer-meta', outerPath,
      '--cold-deck', coldPath,
      '--p0', p0Path,
      '--page-errors', pePath,
      '--circuit-drill', circuitPath,
      '--env', envPath,
      '--evidence-layers', layersPath,
      '--disclosure', disclosurePath,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', '-',
    ], { cwd: dir });
    assert.equal(aliasRes.status, 0, `stdout=${aliasRes.stdout}\nstderr=${aliasRes.stderr}`);
    assert.deepEqual(JSON.parse(aliasRes.stdout), bundle);

    const envOrderBase = [
      '--outer-meta', outerPath,
      '--cold-deck', coldPath,
      '--p0', p0Path,
      '--page-errors', pePath,
      '--circuit-drill', circuitPath,
    ];
    const envOrderTail = [
      '--evidence-layers', layersPath,
      '--disclosure', disclosurePath,
      '--generated-at', FIXED_GENERATED_AT,
    ];
    for (const [label, envPair] of [
      ['--env then --environment', ['--env', envPath, '--environment', envPath]],
      ['--environment then --env', ['--environment', envPath, '--env', envPath]],
    ]) {
      const dupEnv = runAssemble([...envOrderBase, ...envPair, ...envOrderTail], { cwd: dir });
      assert.equal(dupEnv.status, 2, `${label}: stdout=${dupEnv.stdout}\nstderr=${dupEnv.stderr}`);
      assert.equal(dupEnv.stdout, '', label);
      assert.ok(dupEnv.stderr.includes('不能同时提供'), `${label}: ${dupEnv.stderr}`);
    }

    // Markdown verdict to stdout (report written to file).
    const bundleInputPath = writeJson(dir, 'bundle-input.json', makeBundleInput());
    const mdOut = path.join(dir, 'out', 'md-report.json');
    const mdRes = runAssemble([
      '--outer-meta', outerPath,
      '--bundle', bundleInputPath,
      '--report',
      '--out', mdOut,
      '--verdict-out', '-',
      '--verdict-format', 'markdown',
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(mdRes.status, 0, `stdout=${mdRes.stdout}\nstderr=${mdRes.stderr}`);
    assert.ok(mdRes.stdout.includes('# M2 正式门报告 dry 裁决'));
    assert.ok(mdRes.stdout.includes('PASS'));
    assert.ok(mdRes.stdout.includes('m2-window-valid'));
    assert.ok(fs.existsSync(mdOut));
  });
});

// ---------------------------------------------------------------------------
// 7. CLI: honest REJECT exit 1 + M346 exit parity
// ---------------------------------------------------------------------------

test('m370: CLI 红项/未批准上沿 honest REJECT exit 1 并落盘诚实报告；M346 producer CLI 同输入同报告同 exit 1', (t) => {
  withTempDir(t, (dir) => {
    const outerMeta = makeValidOuterMeta();
    const outerPath = writeJson(dir, 'outerMeta.json', outerMeta);

    const upperPath = writeJson(dir, 'upper-bundle-input.json', makeBundleInput((b) => {
      b.coldDeck = makeColdDeckSection({ frameMs: { median: 22, p95: 24 } });
    }));
    const upperReportOut = path.join(dir, 'out', 'upper-report.json');
    const upperVerdictOut = path.join(dir, 'out', 'upper-verdict.json');
    const upperBundleOut = path.join(dir, 'out', 'upper-bundle.json');
    const upper = runAssemble([
      '--outer-meta', outerPath,
      '--bundle', upperPath,
      '--report',
      '--out', upperReportOut,
      '--verdict-out', upperVerdictOut,
      '--bundle-out', upperBundleOut,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(upper.status, 1, `stdout=${upper.stdout}\nstderr=${upper.stderr}`);
    assert.ok(upper.stderr.includes('verdict: formalPass=false'), upper.stderr);
    assert.ok(upper.stderr.includes('upper-edge-not-approved'), upper.stderr);
    const upperReport = JSON.parse(fs.readFileSync(upperReportOut, 'utf8'));
    assert.equal(upperReport.intervalRuling.frameMs.zone, 'upper-edge');
    assert.equal(upperReport.intervalRuling.frameMs.upperEdgePass, false);
    const upperVerdict = JSON.parse(fs.readFileSync(upperVerdictOut, 'utf8'));
    assert.equal(upperVerdict.formalPass, false);
    assert.equal(upperVerdict.accepted, false);
    assert.ok(upperVerdict.rejectedReasons.some((r) => r.code === 'upper-edge-not-approved'));

    const m346Upper = runProduce([
      '--outer-meta', outerPath,
      '--bundle', upperBundleOut,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', path.join(dir, 'out', 'upper-m346-report.json'),
      '--verdict-out', path.join(dir, 'out', 'upper-m346-verdict.json'),
    ], { cwd: dir });
    assert.equal(m346Upper.status, 1, `stdout=${m346Upper.stdout}\nstderr=${m346Upper.stderr}`);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'out', 'upper-m346-report.json'), 'utf8')), upperReport);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'out', 'upper-m346-verdict.json'), 'utf8')), upperVerdict);

    const noGoPath = writeJson(dir, 'nogo-bundle-input.json', makeBundleInput((b) => {
      b.coldDeck = makeColdDeckSection({ frameMs: { median: 26, p95: 28 } });
    }));
    const noGo = runAssemble([
      '--outer-meta', outerPath, '--bundle', noGoPath, '--report', '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(noGo.status, 1, `stdout=${noGo.stdout}\nstderr=${noGo.stderr}`);
    assert.ok(noGo.stderr.includes('interval-no-go'), noGo.stderr);
    const noGoReport = JSON.parse(noGo.stdout);
    assert.equal(noGoReport.coldDeck.frameMs.median, 26);
    assert.equal(noGoReport.intervalRuling.frameMs.zone, 'no-go');

    const approvedPath = writeJson(dir, 'approved-bundle-input.json', makeBundleInput((b) => {
      b.coldDeck = makeColdDeckSection({ frameMs: { median: 22, p95: 24 } });
      b.intervalRuling = {
        frameMs: { zone: 'upper-edge', upperEdgePass: true, approvedBy: 'Chief', decisionRef: 'DECISIONS.md ADR-x' },
        wallToSettled: { zone: 'target-pass', upperEdgePass: false },
      };
    }));
    const approved = runAssemble([
      '--outer-meta', outerPath, '--bundle', approvedPath, '--report', '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(approved.status, 0, `stdout=${approved.stdout}\nstderr=${approved.stderr}`);
    assert.ok(approved.stderr.includes('verdict: formalPass=true gates=15/15 rejected=none'), approved.stderr);
    assert.equal(JSON.parse(approved.stdout).intervalRuling.frameMs.upperEdgePass, true);
  });
});

// ---------------------------------------------------------------------------
// 8. CLI: usage / IO / JSON / unknown arg / conflicts -> exit 2, no writes
// ---------------------------------------------------------------------------

test('m370: CLI 用法错误/缺文件/坏 JSON/未知参数/stdout 与 stdin 冲突/同目标/输入覆盖 exit 2 且零落盘，--help 退出 0', (t) => {
  withTempDir(t, (dir) => {
    const outerPath = writeJson(dir, 'outerMeta.json', makeValidOuterMeta());
    const bundlePath = writeJson(dir, 'bundle-input.json', makeBundleInput());
    const before = listTree(dir);

    const noArgs = runAssemble([], { cwd: dir });
    assert.equal(noArgs.status, 2);
    assert.ok(noArgs.stderr.includes('missing --outer-meta'), noArgs.stderr);

    const noInputs = runAssemble(['--outer-meta', outerPath], { cwd: dir });
    assert.equal(noInputs.status, 2);
    assert.ok(noInputs.stderr.includes('missing --bundle'), noInputs.stderr);

    const partialArms = runAssemble(['--outer-meta', outerPath, '--cold-deck', bundlePath], { cwd: dir });
    assert.equal(partialArms.status, 2);
    assert.ok(partialArms.stderr.includes('missing --p0'), partialArms.stderr);

    const mixed = runAssemble(['--outer-meta', outerPath, '--bundle', bundlePath, '--cold-deck', bundlePath], { cwd: dir });
    assert.equal(mixed.status, 2);
    assert.ok(mixed.stderr.includes('不能与'), mixed.stderr);

    const unknown = runAssemble(['--outer-meta', outerPath, '--bundle', bundlePath, '--nope'], { cwd: dir });
    assert.equal(unknown.status, 2);
    assert.ok(unknown.stderr.includes('unknown argument --nope'), unknown.stderr);

    const missingValue = runAssemble(['--outer-meta'], { cwd: dir });
    assert.equal(missingValue.status, 2);
    assert.ok(missingValue.stderr.includes('requires a value'), missingValue.stderr);

    const badFormat = runAssemble([
      '--outer-meta', outerPath, '--bundle', bundlePath, '--report', '--verdict-format', 'xml',
    ], { cwd: dir });
    assert.equal(badFormat.status, 2);
    assert.ok(badFormat.stderr.includes('must be json or markdown'), badFormat.stderr);

    const verdictWithoutReport = runAssemble([
      '--outer-meta', outerPath, '--bundle', bundlePath, '--verdict-out', path.join(dir, 'v.json'),
    ], { cwd: dir });
    assert.equal(verdictWithoutReport.status, 2);
    assert.ok(verdictWithoutReport.stderr.includes('requires --report'), verdictWithoutReport.stderr);

    const bundleOutWithoutReport = runAssemble([
      '--outer-meta', outerPath, '--bundle', bundlePath, '--bundle-out', path.join(dir, 'b.json'),
    ], { cwd: dir });
    assert.equal(bundleOutWithoutReport.status, 2);
    assert.ok(bundleOutWithoutReport.stderr.includes('requires --report'), bundleOutWithoutReport.stderr);

    const missingFile = runAssemble([
      '--outer-meta', path.join(dir, 'nope.json'),
      '--bundle', bundlePath,
      '--out', path.join(dir, 'out', 'x.json'),
    ], { cwd: dir });
    assert.equal(missingFile.status, 2);
    assert.ok(missingFile.stderr.includes('cannot read input'), missingFile.stderr);
    assert.equal(fs.existsSync(path.join(dir, 'out')), false);

    const malformedPath = path.join(dir, 'bad.json');
    fs.writeFileSync(malformedPath, '{not json', 'utf8');
    const beforeMalformed = listTree(dir);
    const malformed = runAssemble([
      '--outer-meta', outerPath,
      '--bundle', malformedPath,
      '--out', path.join(dir, 'out', 'x.json'),
    ], { cwd: dir });
    assert.equal(malformed.status, 2);
    assert.ok(malformed.stderr.includes('invalid JSON'), malformed.stderr);
    assert.equal(fs.existsSync(path.join(dir, 'out')), false);
    assert.deepEqual(listTree(dir), beforeMalformed);

    const bothStdout = runAssemble([
      '--outer-meta', outerPath, '--bundle', bundlePath, '--report', '--out', '-', '--verdict-out', '-',
    ], { cwd: dir });
    assert.equal(bothStdout.status, 2);
    assert.ok(bothStdout.stderr.includes('stdout'), bothStdout.stderr);

    const twoStdin = runAssemble(['--outer-meta', '-', '--bundle', '-'], { cwd: dir });
    assert.equal(twoStdin.status, 2);
    assert.ok(twoStdin.stderr.includes('stdin'), twoStdin.stderr);

    const sameTarget = path.join(dir, 'same.json');
    const sameRes = runAssemble([
      '--outer-meta', outerPath, '--bundle', bundlePath, '--report',
      '--out', sameTarget, '--verdict-out', sameTarget,
    ], { cwd: dir });
    assert.equal(sameRes.status, 2);
    assert.ok(sameRes.stderr.includes('同一文件'), sameRes.stderr);
    assert.equal(fs.existsSync(sameTarget), false);

    const overwrite = runAssemble([
      '--outer-meta', outerPath, '--bundle', bundlePath, '--out', bundlePath,
    ], { cwd: dir });
    assert.equal(overwrite.status, 2);
    assert.ok(overwrite.stderr.includes('overwrite input'), overwrite.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(bundlePath, 'utf8')), makeBundleInput(), '输入文件只读不得被覆盖');

    const help = runAssemble(['--help'], { cwd: dir });
    assert.equal(help.status, 0);
    for (const flag of ['--outer-meta', '--bundle', '--cold-deck', '--report', '--allow-reports-write']) {
      assert.ok(help.stdout.includes(flag), flag);
    }
    const helpShort = runAssemble(['-h'], { cwd: dir });
    assert.equal(helpShort.status, 0);

    assert.equal(fs.existsSync(path.join(dir, 'out')), false);
    assert.equal(fs.existsSync(path.join(dir, 'v.json')), false);
    assert.equal(fs.existsSync(path.join(dir, 'b.json')), false);
    assert.deepEqual(listTree(dir).filter((p) => p !== 'bad.json'), before, '失败路径不得产生任何输出文件');
  });
});

// ---------------------------------------------------------------------------
// 9. CLI: assembly / producer rejection -> exit 2, structured errors, zero writes
// ---------------------------------------------------------------------------

test('m370: CLI 装配/producer 拒绝 exit 2、结构化错误且零落盘（缺段/自报/内嵌冲突/坏 generatedAt/M343 局部投影/脏 outerMeta producer 拒绝/旧报告）', (t) => {
  withTempDir(t, (dir) => {
    const outerPath = writeJson(dir, 'outerMeta.json', makeValidOuterMeta());
    const baseBundleInput = makeBundleInput();
    const legacyBundlePath = path.join(AUDIT_DIR, 'reports', 'baseline', 'c8b2f04-four-blocks.json');
    assert.equal(fs.existsSync(legacyBundlePath), true, 'fixture: 旧报告 JSON 必须存在（只读输入）');

    const cases = [
      {
        label: 'missing pageErrors',
        bundleInput: makeBundleInput((b) => { delete b.pageErrors; }),
        need: ['M2 formal bundle assembly rejected input', 'missing-input', '"path": "pageErrors"'],
      },
      {
        label: 'outerMeta windowValid=false',
        outerMeta: makeValidOuterMeta({ windowValid: false }),
        bundleInput: baseBundleInput,
        need: ['M2 formal bundle assembly rejected input', 'outer-meta-window-declaration-conflict', '"path": "outerMeta.windowValid"'],
      },
      {
        label: 'embedded outerMeta conflict',
        bundleInput: { ...cloneJson(baseBundleInput), outerMeta: makeValidOuterMeta({ maxLoadPctObserved: 1 }) },
        need: ['M2 formal bundle assembly input rejected', 'outer-meta-conflict', '"path": "bundleInput.outerMeta"'],
      },
      {
        label: 'M343 partial p0 projection',
        bundleInput: makeBundleInput((b) => {
          b.p0 = {
            schemaVersion: 'm2-dom-p0-optin/1',
            p0Projection: { formalSchemaCompliant: false, snapshot: { onlyReference: null, onlyAdapted: null } },
          };
        }),
        need: ['p0-projection-not-formal', '"path": "p0.p0Projection.formalSchemaCompliant"'],
      },
      {
        label: 'self attestation smuggled in bundleInput',
        bundleInput: { ...cloneJson(baseBundleInput), formalPass: true },
        need: ['forbidden-self-attestation-field', '"path": "formalPass"'],
      },
      {
        label: 'legacy non-M2 report passed as bundle-input',
        legacy: true,
        need: ['unexpected-field', '"path": "schemaVersion"'],
      },
    ];

    let index = 0;
    for (const item of cases) {
      index += 1;
      const oPath = item.outerMeta ? writeJson(dir, `outer-${index}.json`, item.outerMeta) : outerPath;
      const bPath = item.legacy ? legacyBundlePath : writeJson(dir, `bundle-${index}.json`, item.bundleInput);
      const outPath = path.join(dir, 'out', `reject-${index}.json`);
      const verdictPath = path.join(dir, 'out', `reject-verdict-${index}.json`);
      const bundleOut = path.join(dir, 'out', `reject-bundle-${index}.json`);
      const res = runAssemble([
        '--outer-meta', oPath,
        '--bundle', bPath,
        '--report',
        '--out', outPath,
        '--verdict-out', verdictPath,
        '--bundle-out', bundleOut,
      ], { cwd: dir });
      assert.equal(res.status, 2, `${item.label}: stdout=${res.stdout}\nstderr=${res.stderr}`);
      for (const needle of item.need) {
        assert.ok(res.stderr.includes(needle), `${item.label}: stderr 应含 ${needle}\n${res.stderr}`);
      }
      assert.equal(fs.existsSync(outPath), false, `${item.label}: 拒绝时不得落盘报告`);
      assert.equal(fs.existsSync(verdictPath), false, `${item.label}: 拒绝时不得落盘裁决`);
      assert.equal(fs.existsSync(bundleOut), false, `${item.label}: 拒绝时不得落盘 bundle`);
    }

    // Assembly passes with a warning, producer rejects a dirty but self-consistent outerMeta -> exit 2.
    const dirtyMeta = makeValidOuterMeta();
    delete dirtyMeta.windowValid;
    delete dirtyMeta.windowValidFailedChecks;
    dirtyMeta.maxLoadPctObserved = 70;
    dirtyMeta.allLoadsOk = false;
    const dirtyOuterPath = writeJson(dir, 'outer-dirty.json', dirtyMeta);
    const dirtyBundlePath = writeJson(dir, 'bundle-dirty.json', baseBundleInput);
    const dirtyOut = path.join(dir, 'out', 'dirty-report.json');
    const dirtyVerdict = path.join(dir, 'out', 'dirty-verdict.json');
    const dirtyBundleOut = path.join(dir, 'out', 'dirty-bundle.json');
    const dirtyRes = runAssemble([
      '--outer-meta', dirtyOuterPath,
      '--bundle', dirtyBundlePath,
      '--report',
      '--out', dirtyOut,
      '--verdict-out', dirtyVerdict,
      '--bundle-out', dirtyBundleOut,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(dirtyRes.status, 2, `stdout=${dirtyRes.stdout}\nstderr=${dirtyRes.stderr}`);
    assert.ok(dirtyRes.stderr.includes('M2 formal report producer rejected input'), dirtyRes.stderr);
    assert.ok(dirtyRes.stderr.includes('outer-meta-window-invalid'), dirtyRes.stderr);
    assert.ok(dirtyRes.stderr.includes('"stage": "producer"'), dirtyRes.stderr);
    assert.equal(fs.existsSync(dirtyOut), false);
    assert.equal(fs.existsSync(dirtyVerdict), false);
    assert.equal(fs.existsSync(dirtyBundleOut), false);
    assert.equal(fs.existsSync(path.join(dir, 'out')), false, '拒绝路径不得创建输出目录/半成品');

    const badGenPath = writeJson(dir, 'bundle-gen.json', baseBundleInput);
    const badGen = runAssemble([
      '--outer-meta', outerPath,
      '--bundle', badGenPath,
      '--generated-at', 'not-a-date',
      '--out', path.join(dir, 'out', 'gen.json'),
    ], { cwd: dir });
    assert.equal(badGen.status, 2, `stdout=${badGen.stdout}\nstderr=${badGen.stderr}`);
    assert.ok(badGen.stderr.includes('invalid-generated-at'), badGen.stderr);
    assert.equal(fs.existsSync(path.join(dir, 'out')), false);
  });
});

// ---------------------------------------------------------------------------
// 10. CLI: reports/ write gate + --allow-reports-write
// ---------------------------------------------------------------------------

test('m370: 默认拒绝写 reports/（相对/绝对/verdict-out/bundle-out/audit reports），先校验后落盘；--allow-reports-write 显式放行', (t) => {
  withTempDir(t, (dir) => {
    const outerPath = writeJson(dir, 'outerMeta.json', makeValidOuterMeta());
    const bundlePath = writeJson(dir, 'bundle-input.json', makeBundleInput());
    const baseArgs = ['--outer-meta', outerPath, '--bundle', bundlePath, '--generated-at', FIXED_GENERATED_AT];

    const relTarget = path.join('reports', 'm2', 'm370-should-not-exist.json');
    const relRes = runAssemble([...baseArgs, '--out', relTarget], { cwd: dir });
    assert.equal(relRes.status, 2, `stdout=${relRes.stdout}\nstderr=${relRes.stderr}`);
    assert.ok(relRes.stderr.includes('reports/'), relRes.stderr);
    assert.equal(fs.existsSync(path.join(dir, relTarget)), false);

    const absTarget = path.join(dir, 'reports', 'm2', 'm370-abs.json');
    const absRes = runAssemble([...baseArgs, '--out', absTarget], { cwd: dir });
    assert.equal(absRes.status, 2, `stdout=${absRes.stdout}\nstderr=${absRes.stderr}`);
    assert.ok(absRes.stderr.includes('reports/'), absRes.stderr);
    assert.equal(fs.existsSync(absTarget), false);

    const okOut = path.join(dir, 'out', 'ok-report.json');
    const verdictRel = path.join('reports', 'm2', 'm370-verdict-should-not-exist.json');
    const mixedRes = runAssemble([...baseArgs, '--report', '--out', okOut, '--verdict-out', verdictRel], { cwd: dir });
    assert.equal(mixedRes.status, 2, `stdout=${mixedRes.stdout}\nstderr=${mixedRes.stderr}`);
    assert.equal(fs.existsSync(okOut), false, 'verdict-out 被拒绝时不得先写出 --out');
    assert.equal(fs.existsSync(path.join(dir, verdictRel)), false);

    const bundleRel = path.join(dir, 'reports', 'm2', 'm370-bundle.json');
    const mixedBundle = runAssemble([...baseArgs, '--report', '--out', okOut, '--bundle-out', bundleRel], { cwd: dir });
    assert.equal(mixedBundle.status, 2, `stdout=${mixedBundle.stdout}\nstderr=${mixedBundle.stderr}`);
    assert.equal(fs.existsSync(okOut), false, 'bundle-out 被拒绝时不得先写出 --out');
    assert.equal(fs.existsSync(bundleRel), false);

    const auditReportsTarget = path.join(AUDIT_DIR, 'reports', 'm2', 'm370-never-write.json');
    assert.equal(fs.existsSync(auditReportsTarget), false);
    try {
      const auditRes = runAssemble([...baseArgs, '--out', auditReportsTarget]);
      assert.equal(auditRes.status, 2, `stdout=${auditRes.stdout}\nstderr=${auditRes.stderr}`);
      assert.ok(auditRes.stderr.includes('reports/'), auditRes.stderr);
      assert.equal(fs.existsSync(auditReportsTarget), false);
    } finally {
      if (fs.existsSync(auditReportsTarget)) fs.rmSync(auditReportsTarget, { force: true });
    }

    const plainOut = path.join(dir, 'out', 'plain-bundle.json');
    const plain = runAssemble([...baseArgs, '--out', plainOut], { cwd: dir });
    assert.equal(plain.status, 0, `stdout=${plain.stdout}\nstderr=${plain.stderr}`);
    assert.ok(fs.existsSync(plainOut));

    const allowedOut = path.join(dir, 'reports', 'allowed-bundle.json');
    const refused = runAssemble([...baseArgs, '--out', allowedOut], { cwd: dir });
    assert.equal(refused.status, 2, `stdout=${refused.stdout}\nstderr=${refused.stderr}`);
    assert.equal(fs.existsSync(allowedOut), false);
    const allowed = runAssemble([...baseArgs, '--out', allowedOut, '--allow-reports-write'], { cwd: dir });
    assert.equal(allowed.status, 0, `stdout=${allowed.stdout}\nstderr=${allowed.stderr}`);
    assert.equal(JSON.parse(fs.readFileSync(allowedOut, 'utf8')).schemaVersion, 'audit-m2-measurement-bundle/1');

    const allowedReport = path.join(dir, 'reports', 'm2', 'allowed-report.json');
    const allowedVerdict = path.join(dir, 'reports', 'm2', 'allowed-verdict.json');
    const allowedRep = runAssemble([
      ...baseArgs,
      '--report',
      '--out', allowedReport,
      '--verdict-out', allowedVerdict,
      '--allow-reports-write',
    ], { cwd: dir });
    assert.equal(allowedRep.status, 0, `stdout=${allowedRep.stdout}\nstderr=${allowedRep.stderr}`);
    assert.equal(JSON.parse(fs.readFileSync(allowedReport, 'utf8')).schemaVersion, 'audit-m2-formal-gate-report/1');
    assert.equal(JSON.parse(fs.readFileSync(allowedVerdict, 'utf8')).formalPass, true);
    assert.deepEqual(
      listTree(path.join(dir, 'reports')).filter((p) => p.includes('m370-')),
      [],
      '拒绝用例不得留下任何 reports/ 文件',
    );
  });
});

// ---------------------------------------------------------------------------
// 10B. CLI: Windows case-insensitive path guards (win32-only; skipped elsewhere)
// ---------------------------------------------------------------------------

test('m370: Windows 大小写不敏感路径不得绕过同目标/输入覆盖保护（win32-only）', { skip: process.platform !== 'win32' ? 'win32 case-insensitive filesystem test' : false }, (t) => {
  withTempDir(t, (dir) => {
    const outerPath = writeJson(dir, 'outerMeta.json', makeValidOuterMeta());
    const bundlePath = writeJson(dir, 'bundle-input.json', makeBundleInput());
    const beforeTree = listTree(dir);

    const sameCaseOut = path.join(dir, 'out', 'Case.json');
    const sameCaseBundleOut = path.join(dir, 'out', 'case.json');
    const sameRes = runAssemble([
      '--outer-meta', outerPath,
      '--bundle', bundlePath,
      '--report',
      '--out', sameCaseOut,
      '--bundle-out', sameCaseBundleOut,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(sameRes.status, 2, `stdout=${sameRes.stdout}\nstderr=${sameRes.stderr}`);
    assert.equal(sameRes.stdout, '');
    assert.ok(sameRes.stderr.includes('同一文件'), sameRes.stderr);
    assert.equal(fs.existsSync(path.join(dir, 'out')), false, '同目标（大小写变体）拒绝不得落盘/建目录');

    const verdictCaseOut = path.join(dir, 'out', 'Verdict.json');
    const verdictCaseVerdict = path.join(dir, 'out', 'verdict.JSON');
    const verdictSame = runAssemble([
      '--outer-meta', outerPath,
      '--bundle', bundlePath,
      '--report',
      '--out', verdictCaseOut,
      '--verdict-out', verdictCaseVerdict,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(verdictSame.status, 2, `stdout=${verdictSame.stdout}\nstderr=${verdictSame.stderr}`);
    assert.equal(verdictSame.stdout, '');
    assert.ok(verdictSame.stderr.includes('同一文件'), verdictSame.stderr);
    assert.equal(fs.existsSync(path.join(dir, 'out')), false);

    const lowerInput = writeJson(dir, 'bundle-lower.json', makeBundleInput());
    const lowerInputOriginal = fs.readFileSync(lowerInput, 'utf8');
    const upperInput = path.join(dir, 'BUNDLE-LOWER.JSON');
    assert.equal(fs.existsSync(upperInput), true, '夹具：Windows 文件系统大小写不敏感');
    const overwriteBundle = runAssemble([
      '--outer-meta', outerPath,
      '--bundle', upperInput,
      '--out', lowerInput,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(overwriteBundle.status, 2, `stdout=${overwriteBundle.stdout}\nstderr=${overwriteBundle.stderr}`);
    assert.equal(overwriteBundle.stdout, '');
    assert.ok(overwriteBundle.stderr.includes('overwrite input'), overwriteBundle.stderr);
    assert.equal(fs.readFileSync(lowerInput, 'utf8'), lowerInputOriginal, '输入文件不得被大小写变体 --out 覆盖');
    assert.equal(JSON.parse(fs.readFileSync(lowerInput, 'utf8')).environment.os.platform, 'win32');

    const upperOuter = path.join(dir, 'OUTERMETA.JSON');
    assert.equal(fs.existsSync(upperOuter), true, '夹具：Windows 文件系统大小写不敏感');
    const overwriteOuter = runAssemble([
      '--outer-meta', upperOuter,
      '--bundle', bundlePath,
      '--out', outerPath,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(overwriteOuter.status, 2, `stdout=${overwriteOuter.stdout}\nstderr=${overwriteOuter.stderr}`);
    assert.equal(overwriteOuter.stdout, '');
    assert.ok(overwriteOuter.stderr.includes('overwrite input'), overwriteOuter.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(outerPath, 'utf8')), makeValidOuterMeta(), 'outerMeta 输入不得被覆盖');

    const reportOut = path.join(dir, 'out', 'report.json');
    const bundleOutHitInput = runAssemble([
      '--outer-meta', outerPath,
      '--bundle', upperInput,
      '--report',
      '--out', reportOut,
      '--bundle-out', lowerInput,
      '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(bundleOutHitInput.status, 2, `stdout=${bundleOutHitInput.stdout}\nstderr=${bundleOutHitInput.stderr}`);
    assert.equal(bundleOutHitInput.stdout, '');
    assert.ok(bundleOutHitInput.stderr.includes('overwrite input'), bundleOutHitInput.stderr);
    assert.equal(fs.existsSync(path.join(dir, 'out')), false, '输入覆盖拒绝先于任何落盘');
    assert.equal(fs.readFileSync(lowerInput, 'utf8'), lowerInputOriginal);

    assert.deepEqual(
      listTree(dir).filter((p) => p !== 'bundle-lower.json'),
      beforeTree,
      '除夹具外不得产生任何文件',
    );
  });
});

// ---------------------------------------------------------------------------
// 11. runCli exported function (in-process, real return codes)
// ---------------------------------------------------------------------------

test('m370: 导出函数 runCli 直接调用返回真实退出码并写 stdout/stderr（bundle 0 / report 0 / reject 1 / usage 2 / help 0）', (t) => {
  withTempDir(t, (dir) => {
    const outerPath = writeJson(dir, 'outerMeta.json', makeValidOuterMeta());
    const bundlePath = writeJson(dir, 'bundle-input.json', makeBundleInput());
    const makeIo = () => {
      const io = { out: '', err: '', cwd: dir };
      io.stdout = { write(chunk) { io.out += chunk; } };
      io.stderr = { write(chunk) { io.err += chunk; } };
      return io;
    };

    const ioBundle = makeIo();
    const codeBundle = runCli([
      '--outer-meta', outerPath, '--bundle', bundlePath, '--generated-at', FIXED_GENERATED_AT,
    ], ioBundle);
    assert.equal(codeBundle, 0, ioBundle.err);
    assert.equal(JSON.parse(ioBundle.out).schemaVersion, 'audit-m2-measurement-bundle/1');
    assert.ok(ioBundle.err.includes('bundle: ok'));

    const ioReport = makeIo();
    const codeReport = runCli([
      '--outer-meta', outerPath, '--bundle', bundlePath, '--report', '--generated-at', FIXED_GENERATED_AT,
    ], ioReport);
    assert.equal(codeReport, 0, ioReport.err);
    assert.equal(JSON.parse(ioReport.out).schemaVersion, 'audit-m2-formal-gate-report/1');
    assert.ok(ioReport.err.includes('verdict: formalPass=true gates=15/15 rejected=none'));

    const rejectPath = writeJson(dir, 'reject-bundle.json', makeBundleInput((b) => {
      b.coldDeck = makeColdDeckSection({ frameMs: { median: 26, p95: 28 } });
    }));
    const ioReject = makeIo();
    const codeReject = runCli([
      '--outer-meta', outerPath, '--bundle', rejectPath, '--report', '--generated-at', FIXED_GENERATED_AT,
    ], ioReject);
    assert.equal(codeReject, 1, ioReject.err);
    assert.ok(ioReject.err.includes('verdict: formalPass=false'));

    const ioBad = makeIo();
    assert.equal(runCli(['--nope'], ioBad), 2);
    assert.ok(ioBad.err.includes('unknown argument --nope'));

    const ioHelp = makeIo();
    assert.equal(runCli(['--help'], ioHelp), 0);
    assert.ok(ioHelp.out.includes('usage: node tools/m2/assemble-formal-bundle.mjs'));
  });
});

// ---------------------------------------------------------------------------
// 11B. CLI: injected evaluator mismatch -> exit 2 zero writes
// ---------------------------------------------------------------------------

test('m370: runCli 注入 evaluator 不一致 → exit 2 零落盘（evaluator-verdict-mismatch）；注入一致 evaluator → exit 0', (t) => {
  withTempDir(t, (dir) => {
    const outerPath = writeJson(dir, 'outerMeta.json', makeValidOuterMeta());
    const bundlePath = writeJson(dir, 'bundle-input.json', makeBundleInput());
    const makeIo = (extra = {}) => {
      const io = { out: '', err: '', cwd: dir, ...extra };
      io.stdout = { write(chunk) { io.out += chunk; } };
      io.stderr = { write(chunk) { io.err += chunk; } };
      return io;
    };
    const reportOut = path.join(dir, 'out', 'report.json');
    const verdictOut = path.join(dir, 'out', 'verdict.json');
    const bundleOut = path.join(dir, 'out', 'bundle.json');
    const args = [
      '--outer-meta', outerPath,
      '--bundle', bundlePath,
      '--report',
      '--out', reportOut,
      '--verdict-out', verdictOut,
      '--bundle-out', bundleOut,
      '--generated-at', FIXED_GENERATED_AT,
    ];

    const mismatchIo = makeIo({
      evaluator: (report) => {
        const v = cloneJson(evaluateM2FormalGateReport(report));
        v.gates[0].status = 'fail';
        return v;
      },
    });
    const mismatchCode = runCli(args, mismatchIo);
    assert.equal(mismatchCode, 2, mismatchIo.err);
    assert.equal(mismatchIo.out, '');
    assert.ok(mismatchIo.err.includes('M2 evaluator cross-check rejected report'), mismatchIo.err);
    assert.ok(mismatchIo.err.includes('evaluator-verdict-mismatch'), mismatchIo.err);
    assert.ok(mismatchIo.err.includes('"stage": "evaluate"'), mismatchIo.err);
    assert.equal(fs.existsSync(path.join(dir, 'out')), false, '交叉复核不一致不得创建输出目录/半成品');
    assert.deepEqual(JSON.parse(fs.readFileSync(bundlePath, 'utf8')), makeBundleInput(), '输入文件只读');

    const okIo = makeIo({ evaluator: (report) => evaluateM2FormalGateReport(report) });
    const okCode = runCli(args, okIo);
    assert.equal(okCode, 0, okIo.err);
    assert.ok(okIo.err.includes('verdict: formalPass=true gates=15/15 rejected=none'), okIo.err);
    assert.equal(JSON.parse(fs.readFileSync(reportOut, 'utf8')).schemaVersion, 'audit-m2-formal-gate-report/1');
    assert.equal(JSON.parse(fs.readFileSync(verdictOut, 'utf8')).formalPass, true);
    assert.equal(JSON.parse(fs.readFileSync(bundleOut, 'utf8')).schemaVersion, 'audit-m2-measurement-bundle/1');
  });
});

// ---------------------------------------------------------------------------
// 12. Mutation teeth: control PASS vs mutated fixtures (exit 1 / exit 2)
// ---------------------------------------------------------------------------

test('m370: 变异验牙——基线 exit 0 对照下，多类篡改/红项分别 exit 1（honest reject）或 exit 2（fail-closed 拒绝）', (t) => {
  withTempDir(t, (dir) => {
    const outerMeta = makeValidOuterMeta();
    const outerPath = writeJson(dir, 'outerMeta.json', outerMeta);

    const controlPath = writeJson(dir, 'control.json', makeBundleInput());
    const control = runAssemble([
      '--outer-meta', outerPath, '--bundle', controlPath, '--report', '--generated-at', FIXED_GENERATED_AT,
    ], { cwd: dir });
    assert.equal(control.status, 0, `stdout=${control.stdout}\nstderr=${control.stderr}`);

    const exitTwoCases = [
      ['p0 ignoreRects=true', (b) => { b.p0.snapshot.ignoreRects = true; }, ['p0-ignore-rects-conflict', '"path": "p0.snapshot.ignoreRects"']],
      ['disclosure ignoreRects=true', (b) => { b.disclosure.ignoreRects = true; }, ['disclosure-ignore-rects-forbidden', '"path": "disclosure.ignoreRects"']],
      ['disclosure missing required region', (b) => { b.disclosure.regions = []; }, ['disclosure-missing-region', '"path": "disclosure.regions"']],
      ['evidenceLayers.measured empty', (b) => { b.evidenceLayers.measured = []; }, ['invalid-value', '"path": "evidenceLayers.measured"']],
      ['environment linux', (b) => { b.environment.os.platform = 'linux'; }, ['env-rule-mismatch', '"path": "environment.os.platform"']],
      ['environment chrome 140', (b) => { b.environment.chrome.version = '140.0.7339.16'; }, ['env-rule-mismatch', '"path": "environment.chrome.version"']],
      ['declared zone contradicts upper-edge data', (b) => {
        b.coldDeck = makeColdDeckSection({ frameMs: { median: 22, p95: 24 } });
        b.intervalRuling = {
          frameMs: { zone: 'target-pass', upperEdgePass: false },
          wallToSettled: { zone: 'target-pass', upperEdgePass: false },
        };
      }, ['interval-ruling-zone-mismatch', '"path": "intervalRuling.frameMs.zone"']],
      ['p0 missing preferred game boxhead', (b) => { b.p0.games = ['clash-royale']; }, ['missing-field', '"path": "p0.games"']],
      ['coldDeck median > p95', (b) => { b.coldDeck.frameMs = { median: 20, p95: 10 }; }, ['invalid-order', '"path": "coldDeck.frameMs"']],
      ['circuit probe whole-tree signature', (b) => { b.circuitDrill.probeComplexity.wholeTreeSignaturePerFrame = true; }, ['invalid-value', '"path": "circuitDrill.probeComplexity.wholeTreeSignaturePerFrame"']],
      ['snake_case cold_deck', (b) => { b.cold_deck = b.coldDeck; delete b.coldDeck; }, ['missing-input', '"path": "coldDeck"']],
    ];
    let i = 0;
    for (const [label, mutate, need] of exitTwoCases) {
      i += 1;
      const inputPath = writeJson(dir, `case2-${i}.json`, makeBundleInput(mutate));
      const outPath = path.join(dir, 'out', `case2-${i}.json`);
      const res = runAssemble([
        '--outer-meta', outerPath, '--bundle', inputPath, '--report',
        '--out', outPath, '--generated-at', FIXED_GENERATED_AT,
      ], { cwd: dir });
      assert.equal(res.status, 2, `${label}: stdout=${res.stdout}\nstderr=${res.stderr}`);
      for (const needle of need) {
        assert.ok(res.stderr.includes(needle), `${label}: stderr 应含 ${needle}\n${res.stderr}`);
      }
      assert.equal(fs.existsSync(outPath), false, `${label}: 拒绝路径不得落盘`);
    }

    const exitOneCases = [
      ['coldDeck frameMs no-go 26ms', (b) => { b.coldDeck = makeColdDeckSection({ frameMs: { median: 26, p95: 28 } }); }, 'interval-no-go'],
      ['p0 snapshot mismatch passed=33', (b) => { b.p0.snapshot.passed = 33; }, 'p0-not-full-pass'],
      ['p0 events mismatch passed=27', (b) => { b.p0.events.passed = 27; }, 'p0-not-full-pass'],
      ['pageErrors nonzero boxhead=1', (b) => {
        b.pageErrors.perGame[0].pageErrors = 1;
        b.pageErrors.pageErrorsTotal = 1;
      }, 'page-errors-not-green'],
      ['circuitDrill pinnedToL3=false', (b) => { b.circuitDrill.pinnedToL3 = false; }, 'circuit-drill-failed'],
      ['circuitDrill irAttemptsWhilePinned=2', (b) => { b.circuitDrill.irAttemptsWhilePinned = 2; }, 'circuit-drill-failed'],
    ];
    let j = 0;
    for (const [label, mutate, reasonCode] of exitOneCases) {
      j += 1;
      const inputPath = writeJson(dir, `case1-${j}.json`, makeBundleInput(mutate));
      const outPath = path.join(dir, 'out', `case1-${j}.json`);
      const res = runAssemble([
        '--outer-meta', outerPath, '--bundle', inputPath, '--report',
        '--out', outPath, '--generated-at', FIXED_GENERATED_AT,
      ], { cwd: dir });
      assert.equal(res.status, 1, `${label}: stdout=${res.stdout}\nstderr=${res.stderr}`);
      assert.ok(res.stderr.includes('verdict: formalPass=false'), `${label}: ${res.stderr}`);
      assert.ok(res.stderr.includes(reasonCode), `${label}: 期望拒绝原因 ${reasonCode}\n${res.stderr}`);
      const report = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      assert.equal(validateM2ReportSchema(report).ok, true, `${label}: schema 必须合法`);
      assert.equal(evaluateM2FormalGateReport(report).formalPass, false, `${label}: evaluator 必须 REJECT`);
    }
  });
});
