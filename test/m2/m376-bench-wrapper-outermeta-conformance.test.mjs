// M376: bench-baseline wrapper outerMeta conformance guard against the M2
// formal-gate validators (M344 validateColdDeckOuterMeta, M339
// validateM2ReportSchema/validateOuterMeta, M346 produceM2FormalGateReport/
// verifyOuterMeta).
//
// Pure Node: no browser, no network, nothing written under audit/reports/.
// Every outerMeta fixture is produced by the real tools/bench-baseline/wrapper.mjs
// runWrapper() construction path with injected fake deps (mocked child result,
// probes and lock drain), so the shape matches a real wrapper window output:
// preLockProbeRequired:true, probes.preLock probe object, four-block sampleCounts.
// All numbers in the M339/M346 report/bundle fixtures are synthetic schema
// fixtures used only to exercise validator logic; they are NOT measured evidence
// and must never be published as an M2 window result.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  PROTOCOL_POLICY,
  parseWrapperArgs,
  runWrapper,
} from '../../tools/bench-baseline/wrapper.mjs';
import { PROBE_METHOD_SEGMENTED_V2 } from '../../tools/bench-baseline/probe-sampling.mjs';
import { evaluateWindowValid } from '../../tools/bench-baseline/lock-lib.mjs';
import { evaluateCleanWindow } from '../../src/perf-gate/window-validator.mjs';
import {
  COLD_DECK_REQUIRED_OUTER_META_FIELDS,
  validateColdDeckOuterMeta,
} from '../../tools/m2/cold-deck-timing.mjs';
import { M1_FORMAL_REQUIRED_OUTER_META_FIELDS } from '../../tools/m1/formal-gate-schema.mjs';
import {
  M2_FORMAL_SCHEMA_VERSION,
  M2_FORMAL_REPORT_KIND,
  M2_FORMAL_MILESTONE,
  M2_FORMAL_REQUIRED_OUTER_META_FIELDS,
  M2_FORMAL_GAMES,
  validateM2ReportSchema,
} from '../../tools/m2/formal-gate-schema.mjs';
import { evaluateM2FormalGateReport } from '../../tools/m2/formal-gate-evaluator.mjs';
import {
  M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
  M2_MEASUREMENT_BUNDLE_KIND,
  produceM2FormalGateReport,
} from '../../tools/m2/formal-gate-producer.mjs';

const FIXED_GENERATED_AT = '2026-12-26T00:00:00.000Z';
const EXPECTED_COLD_SAMPLES = 16;

// Mirrors the ratios block a passing segmented-median-v2 kernel probe reports.
const CLEAN_RATIOS = Object.freeze({
  timer9MedUs: 1.01,
  elixir3MedUs: 0.99,
  idle16TotalUs: 1.02,
  deckUs: 1.0,
  battleUs: 1.01,
  aggregate18Us: 1.012,
});

const CANONICAL_SAMPLE_COUNTS = Object.freeze({
  'cold-deck': 16,
  'cold-battle': 16,
  'steady-deck': 32,
  'steady-battle': 32,
});

const CUSTOM_SCENARIO_SAMPLE_COUNTS = Object.freeze({
  'm1-cold-mount': 16,
  'm1-hud-l1-burst': 16,
  'm1-scroll-prebaked-backdrop': 32,
  'm1-scroll-live-backdrop': 32,
});

// ---------------------------------------------------------------------------
// Wrapper construction harness (real runWrapper outerMeta path, fake deps)
// ---------------------------------------------------------------------------

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

// Shape mirrors what tools/bench-baseline/probe.mjs summarizeKernelSegments +
// runKernelStepProbeV2 return. includeRatioValues:false exercises the wrapper's
// ratios -> ratioValues normalization in applyOuterWindowVerdict.
function makePassingProbe(label, { primaryUs = 15000, maxDeviationPct = 3.1, ratios = CLEAN_RATIOS, includeRatioValues = true } = {}) {
  const probe = {
    mode: 'kernel_step-38frame-41fca03-segmented-median-v2',
    method: PROBE_METHOD_SEGMENTED_V2,
    label,
    ts: FIXED_GENERATED_AT,
    thresholdPct: 25,
    primaryUs,
    current: { aggregate18Us: primaryUs },
    ratios: { ...ratios },
    maxDeviationPct,
    pass: true,
  };
  if (includeRatioValues) probe.ratioValues = Object.values(ratios);
  return probe;
}

function makeFallbackProbe(label) {
  return {
    mode: 'cpu-loop-v2-fallback',
    method: PROBE_METHOD_SEGMENTED_V2,
    label,
    ts: FIXED_GENERATED_AT,
    fallback: true,
    fallbackFrom: PROBE_METHOD_SEGMENTED_V2,
    fallbackReason: 'kernel-probe-assets-unavailable',
    assetsAvailable: false,
    ratioValues: [],
    primaryMs: null,
    primaryUs: null,
    maxDeviationPct: null,
    pass: false,
  };
}

// Default clash-royale runner.mjs result shape: bare uses openContextsAtEnd and
// canonical four-block sampleCounts.
function makeDefaultRunnerResult({
  sampleCounts = CANONICAL_SAMPLE_COUNTS,
  loadMetrics = { allLoadsOk: true, maxLoadPctObserved: 8.5 },
  foreignAccountingConsistent = true,
} = {}) {
  return {
    bare: {
      pageErrorsTotal: 0,
      lockMissingDuringRunCount: 0,
      openContextsAtEnd: 0,
      openContextsAfterClose: 0,
      contextLeakMax: 0,
      contextTrackingValid: true,
      functionalPass: true,
      sampleCounts: { ...sampleCounts },
      baselineIntegrityAfter: { ok: true },
    },
    loadMetrics: { ...loadMetrics },
    foreignSummary: {
      foreignChromeMax: 0,
      foreignCheckCount: 3,
      foreignProcessListFailureCount: 0,
      foreignAccountingConsistent,
    },
    foreignChromeMax: 0,
    environment: {
      chrome: { version: '159.0.8154.113' },
      gpu: { unmaskedRenderer: 'fake-gpu' },
      viewport: { width: 390, height: 844 },
    },
    gameCommit: 'fake-game-commit',
  };
}

// Custom M1 runner result shape: extractCustomRunnerWindowFields reads
// bare.contextsOpenAtEnd and maps M1 scenario sample-count aliases.
function makeCustomRunnerResult({ sampleCounts = CUSTOM_SCENARIO_SAMPLE_COUNTS } = {}) {
  return {
    bare: {
      pageErrorsTotal: 0,
      lockMissingDuringRunCount: 0,
      contextsOpenAtEnd: 0,
      openContextsAfterClose: 0,
      contextLeakMax: 0,
      contextTrackingValid: true,
      functionalPass: true,
      sampleCounts: { ...sampleCounts },
      baselineIntegrityAfter: { ok: true },
    },
    loadMetrics: { allLoadsOk: true, maxLoadPctObserved: 8.5 },
    foreignSummary: {
      foreignChromeMax: 0,
      foreignCheckCount: 3,
      foreignProcessListFailureCount: 0,
      foreignAccountingConsistent: true,
    },
    foreignChromeMax: 0,
    environment: {
      chrome: { version: '159.0.8154.113' },
      gpu: { unmaskedRenderer: 'fake-gpu' },
      viewport: { width: 390, height: 844 },
    },
    gameCommit: 'fake-game-commit',
  };
}

async function runWrapperWithFakeDeps(t, {
  mode = 'default',
  runnerResult = null,
  makeProbe = (spec) => makePassingProbe(spec.label, spec),
  sidecarSampleCounts = null,
} = {}) {
  const root = makeTempDir(t, 'audit-m376-');
  const teamDir = path.join(root, '.team');
  fs.mkdirSync(path.join(teamDir, 'slots'), { recursive: true });
  const workDir = path.join(root, 'work');
  const childResult = runnerResult || (mode === 'custom' ? makeCustomRunnerResult() : makeDefaultRunnerResult());
  let cpuCalls = 0;
  const deps = {
    getMainCheckoutRoot: () => root,
    resolveTyporaRoot: () => path.join(root, 'typora'),
    resolveGamesRoot: () => path.join(root, 'games'),
    loadBaselineManifest: () => ({ commit: 'c8b2f0486828f30492b4a9345bcd1f486a4a868e' }),
    checkTyporaBaselineIntegrity: () => ({ ok: true }),
    runKernelProbeForWindow: (spec) => makeProbe(spec),
    runOuterCpuProbe: ({ label }) => {
      cpuCalls += 1;
      const primaryMs = cpuCalls === 1 ? 1.9 : 1.92;
      return {
        ok: true,
        probe: {
          mode: 'node-cpu-workload-fixed-segmented-median-v2',
          method: PROBE_METHOD_SEGMENTED_V2,
          label,
          primaryMs,
          primaryUs: primaryMs * 1000,
          maxDeviationPct: 2,
          hostLoadPctDuringProbe: 4,
          pass: true,
        },
        error: null,
        exitCode: 0,
        signal: null,
        timedOut: false,
        childPid: 40000 + cpuCalls,
        isolation: 'fresh-node-child-process',
      };
    },
    getChromeProcessCount: () => 0,
    listActiveSlots: () => ({ count: 0 }),
    drainForExclusiveLock: async () => ({
      drained: true,
      drainTimedOut: false,
      waitForQuietSec: 0,
      startMs: Date.now(),
      endMs: Date.now(),
      lastSample: { ts: FIXED_GENERATED_AT, elapsedSec: 0, lockExists: false, activeSlots: 0, chromeProcs: 0, ok: true },
      samples: [],
    }),
    runPostChromeDrain: async () => ({ postChromeCount: 0, postChromeDrainWaitMs: 0 }),
    runNodeChild: async () => {
      fs.mkdirSync(workDir, { recursive: true });
      fs.writeFileSync(path.join(workDir, 'runner-result.json'), JSON.stringify(childResult));
      return { exitCode: 0, signal: null, error: null };
    },
  };
  const argv = [
    'node', 'wrapper.mjs',
    '--run-tag', mode === 'custom' ? 'm376-custom' : 'm376-default',
    '--work-dir', workDir,
    '--chrome', '',
  ];
  if (mode === 'default') {
    argv.push('--skip-build');
  } else {
    const scriptPath = path.join(root, 'fake-m1-runner.mjs');
    fs.writeFileSync(scriptPath, '// M376 fake M1 runner placeholder; runNodeChild is mocked\n', 'utf8');
    argv.push('--runner-script', scriptPath);
    if (sidecarSampleCounts) {
      const sidecarPath = path.join(root, 'sample-counts.json');
      fs.writeFileSync(sidecarPath, JSON.stringify(sidecarSampleCounts), 'utf8');
      argv.push('--sample-counts-json', sidecarPath);
    }
  }
  const cli = parseWrapperArgs(argv);
  const r = await runWrapper(cli, deps);
  const outerMetaPath = path.join(workDir, 'outerMeta.json');
  const reportPath = path.join(workDir, mode === 'custom' ? 'm1-clean-window-result.json' : 'c8b2f04-four-blocks.json');
  return {
    r,
    root,
    workDir,
    outerMetaPath,
    reportPath,
    meta: r.outerMeta,
    // The JSON written to disk is the actual hand-off artifact to the M2 gate.
    writtenMeta: JSON.parse(fs.readFileSync(outerMetaPath, 'utf8')),
    writtenReport: JSON.parse(fs.readFileSync(reportPath, 'utf8')),
  };
}

// ---------------------------------------------------------------------------
// Synthetic M339/M346 report + bundle fixtures (schema exercise only)
// ---------------------------------------------------------------------------

function makeColdDeck() {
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
  };
}

function makeP0() {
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

function makeCircuitDrill() {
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
  };
}

function makeEnv() {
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
  };
}

function makeEvidenceLayers() {
  return {
    measured: ['synthetic test fixture only (not real evidence)'],
    estimatedOrInference: [],
    unverified: ['synthetic fixture only; no real browser window claims'],
  };
}

function makeDisclosure() {
  return {
    ignoreRects: false,
    regions: [{ gameId: 'random-dice', selector: '#floaters', scope: 'child-subtree' }],
    liveFields: [
      { probe: 'battleState', field: 'timerText' },
      { probe: 'hudState', field: 'timeText' },
    ],
  };
}

function makeGoodBundle() {
  return {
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
}

function makeM2Report(outerMeta) {
  const bundle = makeGoodBundle();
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
    intervalRuling: {
      frameMs: { zone: 'target-pass', upperEdgePass: false },
      wallToSettled: { zone: 'target-pass', upperEdgePass: false },
    },
    disclosure: bundle.disclosure,
  };
}

// ---------------------------------------------------------------------------
// Validator helpers (M344 / M339 / M346)
// ---------------------------------------------------------------------------

function assertM344Accepts(meta, expectedColdSamples = EXPECTED_COLD_SAMPLES) {
  const v = validateColdDeckOuterMeta(meta, { expectedColdSamples });
  assert.equal(v.structOk, true, `M344 structOk should be true: ${JSON.stringify(v.problems)}`);
  assert.equal(v.windowValid, true, `M344 windowValid should be true: ${JSON.stringify(v.problems)}`);
  assert.equal(v.exclusiveWindow, true, `M344 exclusiveWindow should be true: ${JSON.stringify(v.problems)}`);
  assert.deepEqual(v.missingFields, []);
  assert.deepEqual(v.snapshotFailures, []);
  assert.deepEqual(v.problems, []);
  return v;
}

function assertM339SchemaAccepts(meta) {
  const report = makeM2Report(meta);
  const schema = validateM2ReportSchema(report);
  assert.equal(schema.ok, true, `M339 validateM2ReportSchema should accept: ${JSON.stringify(schema.errors)}`);
  assert.equal(schema.errorCount, 0);
  const verdict = evaluateM2FormalGateReport(report);
  assert.equal(
    verdict.accepted,
    true,
    `M339 evaluator should accept: ${JSON.stringify((verdict.rejectedReasons || []).map((r) => r.code || r))}`,
  );
  assert.equal(verdict.formalPass, true);
  return { schema, verdict };
}

function assertM346Accepts(meta) {
  const prod = produceM2FormalGateReport({
    outerMeta: meta,
    bundle: makeGoodBundle(),
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(prod.ok, true, `M346 producer should accept: ${JSON.stringify(prod.errors)}`);
  assert.deepEqual(prod.errors, []);
  assert.ok(prod.report, 'M346 should emit a report when accepted');
  assert.equal(prod.schema.ok, true, `M346 embedded schema: ${JSON.stringify(prod.schema && prod.schema.errors)}`);
  assert.deepEqual(prod.report.outerMeta, meta);
  assert.equal(prod.verdict.accepted, true);
  assert.equal(prod.verdict.formalPass, true);
  return prod;
}

function m339ReportSchema(meta) {
  return validateM2ReportSchema(makeM2Report(meta));
}

function m339ReportVerdict(meta) {
  return evaluateM2FormalGateReport(makeM2Report(meta));
}

function m346Produce(meta) {
  return produceM2FormalGateReport({
    outerMeta: meta,
    bundle: makeGoodBundle(),
    generatedAt: FIXED_GENERATED_AT,
  });
}

function assertSchemaRejectsOuterMeta(meta, fieldPath = '') {
  const schema = m339ReportSchema(meta);
  assert.equal(schema.ok, false, `M339 validateM2ReportSchema must reject (${fieldPath || 'outerMeta'})`);
  const matches = schema.errors.some((e) => (
    fieldPath
      ? (e.path === `outerMeta.${fieldPath}` || String(e.path).startsWith(`outerMeta.${fieldPath}.`))
      : (e.path === 'outerMeta' || String(e.path).startsWith('outerMeta.'))
  ));
  assert.equal(matches, true, `expected M339 error at outerMeta.${fieldPath}, got ${JSON.stringify(schema.errors)}`);
  return schema;
}

function assertProducerRejectsOuterMeta(meta) {
  const prod = m346Produce(meta);
  assert.equal(prod.ok, false, 'M346 producer must reject');
  assert.equal(prod.report, null, 'M346 rejection must not emit a report');
  assert.equal(prod.verdict, null, 'M346 rejection must not emit a verdict');
  assert.ok(
    prod.errors.some((e) => e.path === 'outerMeta' || String(e.path).startsWith('outerMeta.')),
    `expected M346 outerMeta error, got ${JSON.stringify(prod.errors)}`,
  );
  return prod;
}

// ---------------------------------------------------------------------------
// Clean wrapper output: accepted by M344 + M339 + M346
// ---------------------------------------------------------------------------

test('M376 wrapper 默认路径 outerMeta：覆盖真实默认形状并通过 M344/M339/M346 三方校验', async (t) => {
  const fields = [...COLD_DECK_REQUIRED_OUTER_META_FIELDS];
  assert.equal(fields.length, 27, 'M344 必需 outerMeta 字段必须为 27 个');
  assert.deepEqual(fields, [...M1_FORMAL_REQUIRED_OUTER_META_FIELDS]);
  assert.deepEqual(fields, [...M2_FORMAL_REQUIRED_OUTER_META_FIELDS]);

  const { r, meta, writtenMeta, writtenReport } = await runWrapperWithFakeDeps(t);

  assert.equal(r.exitCode, 0);
  assert.equal(meta.windowValid, true, `failedChecks=${JSON.stringify(meta.windowValidFailedChecks)} fatalError=${meta.fatalError}`);
  assert.deepEqual(meta.windowValidFailedChecks, []);

  // Every required field is an own property of the real wrapper output.
  for (const field of fields) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(meta, field),
      true,
      `wrapper outerMeta 缺少 own 属性 ${field}`,
    );
  }

  // Wrapper real defaults that M344 review called out: preLockProbeRequired is
  // always true and probes.preLock is a probe object (never the legacy
  // preLockProbeRequired:false + preLock:null fixture shape).
  assert.equal(meta.preLockProbeRequired, true);
  assert.equal(meta.probes.preLockAttempts.length, 1, 'first pre-lock probe accepted without retry');
  const preLock = meta.probes.preLock;
  assert.equal(typeof preLock, 'object');
  assert.ok(preLock !== null && !Array.isArray(preLock));
  assert.equal(preLock.pass, true);
  assert.equal(typeof preLock.maxDeviationPct, 'number');
  assert.ok(Number.isFinite(preLock.maxDeviationPct));
  assert.ok(preLock.maxDeviationPct < PROTOCOL_POLICY.preLockProbeMaxDeviationPct);
  assert.deepEqual(preLock.ratioValues, Object.values(CLEAN_RATIOS));
  assert.match(preLock.label, /^pre-lock-/);

  for (const key of ['preWindow', 'postWindow']) {
    const probe = meta.probes[key];
    assert.equal(typeof probe, 'object');
    assert.ok(probe !== null && !Array.isArray(probe));
    assert.equal(probe.pass, true);
    assert.deepEqual(probe.ratioValues, Object.values(CLEAN_RATIOS));
    assert.match(probe.label, new RegExp(`^${key === 'preWindow' ? 'pre-window' : 'post-window'}-`));
  }

  // Wrapper real defaults for the strict boolean/zero/count fields.
  assert.equal(meta.foreignAccountingConsistent, true);
  assert.equal(meta.probesPass, true);
  assert.equal(meta.allLoadsOk, true);
  assert.equal(meta.functionalPass, true);
  assert.equal(meta.contextTrackingValid, true);
  assert.equal(meta.lockCreatedByWrapper, true);
  assert.equal(meta.lockHeldThroughout, true);
  assert.equal(meta.lockHeldThroughoutOuterRun, true);
  assert.equal(meta.lockReleased, true);
  assert.equal(meta.lockExistsAfterRelease, false);
  assert.equal(meta.drainTimedOut, false);
  assert.equal(meta.postSlotsBeforeRelease, 0);
  assert.equal(meta.outerLockMissingCount, 0);
  assert.equal(meta.slotsBeforeLock, 0);
  assert.equal(meta.preSlotsBeforeLock, 0);
  assert.equal(meta.preChromeCount, 0);
  assert.equal(meta.postChromeCount, 0);
  assert.equal(meta.foreignChromeMax, 0);
  assert.equal(meta.lockMissingDuringRunCount, 0);
  assert.equal(meta.scriptExitCode, 0);
  assert.equal(meta.pageErrorsTotal, 0);
  assert.equal(meta.contextsOpenAtEnd, 0);
  assert.equal(meta.openContextsAfterClose, 0);
  assert.equal(meta.contextLeakMax, 0);
  assert.equal(meta.maxLoadPctObserved, 8.5);
  assert.deepEqual(meta.sampleCounts, { ...CANONICAL_SAMPLE_COUNTS });
  assert.equal(meta.inLockPostDriftRatio, 1);
  assert.equal(meta.outerPostDriftRatio, 1.0105);
  assert.equal(meta.postDriftRatio, 1.0105);
  assert.equal(meta.fatalError, null);

  // The JSON actually written to outerMeta.json is what the gate consumes.
  assert.deepEqual(writtenMeta, JSON.parse(JSON.stringify(meta)));
  assert.deepEqual(writtenReport.outerMeta, writtenMeta);
  assert.equal(writtenReport.windowValid, true);

  // Wrapper's own lock-lib verdict matches the browser-safe evaluator.
  assert.deepEqual(evaluateWindowValid(writtenMeta, PROTOCOL_POLICY).failedChecks, []);
  const clean = evaluateCleanWindow({ outerMeta: writtenMeta });
  assert.equal(clean.windowValid, true, JSON.stringify(clean.failedChecks));
  assert.equal(clean.exclusiveWindow, true);
  assert.deepEqual(clean.failedChecks, []);

  // Cross-validator conformance on the exact written wrapper output.
  const beforeValidate = structuredClone(writtenMeta);
  assertM344Accepts(writtenMeta, writtenMeta.sampleCounts['cold-deck']);
  assertM339SchemaAccepts(writtenMeta);
  assertM346Accepts(writtenMeta);
  assert.deepEqual(writtenMeta, beforeValidate, 'validators must not mutate wrapper outerMeta');
});

test('M376 wrapper 自定义 M1 runner 路径 outerMeta（场景别名样本数）同样通过三方校验', async (t) => {
  const { r, meta, writtenMeta, writtenReport } = await runWrapperWithFakeDeps(t, { mode: 'custom' });

  assert.equal(r.exitCode, 0);
  assert.equal(meta.windowValid, true, `failedChecks=${JSON.stringify(meta.windowValidFailedChecks)} fatalError=${meta.fatalError}`);
  assert.equal(meta.runnerKind, 'custom-m1');
  assert.equal(meta.preLockProbeRequired, true);
  assert.deepEqual(meta.sampleCounts, { ...CANONICAL_SAMPLE_COUNTS });
  assert.equal(meta.m1Hook.runnerKind, 'custom-m1');
  assert.deepEqual(meta.m1Hook.problems, []);
  assert.equal(meta.m1SchemaValidation.ok, true, JSON.stringify(meta.m1SchemaValidation.errors));
  assert.deepEqual(writtenReport.outerMeta, writtenMeta);
  assert.deepEqual(writtenMeta, JSON.parse(JSON.stringify(meta)));

  assertM344Accepts(writtenMeta, writtenMeta.sampleCounts['cold-deck']);
  assertM339SchemaAccepts(writtenMeta);
  assertM346Accepts(writtenMeta);
});

test('M376 wrapper 为仅含 ratios 的探针补出 ratioValues，严格校验器仍接受', async (t) => {
  const { r, meta, writtenMeta } = await runWrapperWithFakeDeps(t, {
    makeProbe: (spec) => makePassingProbe(spec.label, { ...spec, includeRatioValues: false }),
  });

  assert.equal(r.exitCode, 0);
  assert.equal(meta.windowValid, true, `failedChecks=${JSON.stringify(meta.windowValidFailedChecks)}`);
  assert.equal(meta.preLockProbeRequired, true);
  // applyOuterWindowVerdict normalizes ratios -> ratioValues for all three probes.
  for (const key of ['preLock', 'preWindow', 'postWindow']) {
    assert.deepEqual(meta.probes[key].ratioValues, Object.values(CLEAN_RATIOS), `probes.${key}.ratioValues`);
  }
  assertM344Accepts(writtenMeta, writtenMeta.sampleCounts['cold-deck']);
  assertM339SchemaAccepts(writtenMeta);
  assertM346Accepts(writtenMeta);
});

test('M376 wrapper pre-lock 探针诚实拒绝路径输出被 M344/M339/M346 fail-closed 拒绝', async (t) => {
  const { r, meta, writtenMeta } = await runWrapperWithFakeDeps(t, {
    makeProbe: (spec) => makeFallbackProbe(spec.label),
  });

  assert.equal(r.exitCode, 95);
  assert.equal(meta.windowValid, false);
  assert.equal(meta.lockCreatedByWrapper, false);
  assert.equal(meta.preLockProbeRequired, true);
  assert.equal(meta.probes.preLock, null);
  assert.equal(meta.probes.preLockAttempts.length, 1, 'fallback probe hard-refuses without retry');
  assert.match(String(meta.fatalError), /pre-lock/);
  assert.equal(evaluateWindowValid(writtenMeta, PROTOCOL_POLICY).windowValid, false);

  const m344 = validateColdDeckOuterMeta(writtenMeta, { expectedColdSamples: EXPECTED_COLD_SAMPLES });
  assert.equal(m344.windowValid, false);
  assert.equal(m344.structOk, false);
  assert.ok(m344.problems.some((p) => p.includes('outerMeta.probes.preLock')));

  const m339Schema = m339ReportSchema(writtenMeta);
  assert.equal(m339Schema.ok, false);
  assert.ok(m339Schema.errors.some((e) => e.path === 'outerMeta.probes.preLock' && e.code === 'invalid-type'));
  assert.equal(m339ReportVerdict(writtenMeta).accepted, false);

  const m346 = assertProducerRejectsOuterMeta(writtenMeta);
  assert.ok(m346.errors.some((e) => e.code === 'outer-meta-window-invalid'));
});

// ---------------------------------------------------------------------------
// Missing required field counterexamples: each of the 27 fields
// ---------------------------------------------------------------------------

test('M376 删除 27 个必需 outerMeta 字段中任意一个都被三方校验器拒绝', async (t) => {
  const { writtenMeta } = await runWrapperWithFakeDeps(t);

  for (const field of COLD_DECK_REQUIRED_OUTER_META_FIELDS) {
    const meta = structuredClone(writtenMeta);
    delete meta[field];
    // M339/M346 validateOuterMeta allow lockHeldThroughoutOuterRun as an alias
    // for lockHeldThroughout; deleting both exercises the missing-field guard.
    if (field === 'lockHeldThroughout') delete meta.lockHeldThroughoutOuterRun;

    const m344 = validateColdDeckOuterMeta(meta, { expectedColdSamples: EXPECTED_COLD_SAMPLES });
    assert.equal(m344.structOk, false, `M344 缺 ${field}: structOk`);
    assert.equal(m344.windowValid, false, `M344 缺 ${field}: windowValid`);
    assert.ok(m344.missingFields.includes(field), `M344 missingFields 应含 ${field}`);

    assertSchemaRejectsOuterMeta(meta, field);
    assertProducerRejectsOuterMeta(meta);
  }
});

// ---------------------------------------------------------------------------
// Type/value counterexamples: rejected at the shape layer by all three
// ---------------------------------------------------------------------------

test('M376 类型/取值畸形 outerMeta 被 M344/M339/M346 全部拒绝', async (t) => {
  const { writtenMeta } = await runWrapperWithFakeDeps(t);

  const cases = [
    ['drainTimedOut-number', (m) => { m.drainTimedOut = 0; }],
    ['lockCreatedByWrapper-string', (m) => { m.lockCreatedByWrapper = 'true'; }],
    ['lockHeldThroughout-null', (m) => { m.lockHeldThroughout = null; }],
    ['lockHeldThroughoutOuterRun-number', (m) => { m.lockHeldThroughoutOuterRun = 1; }],
    ['lockReleased-zero', (m) => { m.lockReleased = 0; }],
    ['lockExistsAfterRelease-string', (m) => { m.lockExistsAfterRelease = 'false'; }],
    ['contextTrackingValid-number', (m) => { m.contextTrackingValid = 1; }],
    ['functionalPass-null', (m) => { m.functionalPass = null; }],
    ['foreignAccountingConsistent-null', (m) => { m.foreignAccountingConsistent = null; }],
    ['foreignAccountingConsistent-false', (m) => { m.foreignAccountingConsistent = false; }],
    ['foreignAccountingConsistent-string', (m) => { m.foreignAccountingConsistent = 'true'; }],
    ['preLockProbeRequired-false', (m) => { m.preLockProbeRequired = false; }],
    ['preLockProbeRequired-null', (m) => { m.preLockProbeRequired = null; }],
    ['probesPass-string', (m) => { m.probesPass = 'true'; }],
    ['allLoadsOk-string', (m) => { m.allLoadsOk = 'true'; }],
    ['maxLoadPctObserved-null', (m) => { m.maxLoadPctObserved = null; }],
    ['maxLoadPctObserved-negative', (m) => { m.maxLoadPctObserved = -1; }],
    ['maxLoadPctObserved-string', (m) => { m.maxLoadPctObserved = '8.5'; }],
    ['postSlotsBeforeRelease-null', (m) => { m.postSlotsBeforeRelease = null; }],
    ['postSlotsBeforeRelease-one', (m) => { m.postSlotsBeforeRelease = 1; }],
    ['outerLockMissingCount-one', (m) => { m.outerLockMissingCount = 1; }],
    ['outerLockMissingCount-null', (m) => { m.outerLockMissingCount = null; }],
    ['slotsBeforeLock-negative', (m) => { m.slotsBeforeLock = -1; }],
    ['preSlotsBeforeLock-fraction', (m) => { m.preSlotsBeforeLock = 0.5; }],
    ['preChromeCount-negative', (m) => { m.preChromeCount = -1; }],
    ['postChromeCount-string', (m) => { m.postChromeCount = '0'; }],
    ['foreignChromeMax-negative', (m) => { m.foreignChromeMax = -1; }],
    ['lockMissingDuringRunCount-negative', (m) => { m.lockMissingDuringRunCount = -1; }],
    ['scriptExitCode-negative', (m) => { m.scriptExitCode = -1; }],
    ['pageErrorsTotal-fraction', (m) => { m.pageErrorsTotal = 0.5; }],
    ['contextsOpenAtEnd-negative', (m) => { m.contextsOpenAtEnd = -1; }],
    ['openContextsAfterClose-negative', (m) => { m.openContextsAfterClose = -1; }],
    ['contextLeakMax-negative', (m) => { m.contextLeakMax = -1; }],
    ['sampleCounts-not-object', (m) => { m.sampleCounts = 'bad'; }],
    ['sampleCounts-cold-deck-string', (m) => { m.sampleCounts['cold-deck'] = '16'; }],
    ['sampleCounts-cold-battle-fraction', (m) => { m.sampleCounts['cold-battle'] = 1.5; }],
    ['sampleCounts-steady-deck-negative', (m) => { m.sampleCounts['steady-deck'] = -1; }],
    ['sampleCounts-steady-battle-missing', (m) => { delete m.sampleCounts['steady-battle']; }],
    ['sampleCounts-cold-battle-missing', (m) => { delete m.sampleCounts['cold-battle']; }],
    ['probes-preLock-null', (m) => { m.probes.preLock = null; }],
    ['probes-preLock-string', (m) => { m.probes.preLock = 'probe'; }],
    ['probes-preLock-missing', (m) => { delete m.probes.preLock; }],
    ['probes-preWindow-null', (m) => { m.probes.preWindow = null; }],
    ['probes-postWindow-array', (m) => { m.probes.postWindow = []; }],
    ['probes-preLock-maxDeviationPct-missing', (m) => { delete m.probes.preLock.maxDeviationPct; }],
    ['probes-preLock-maxDeviationPct-string', (m) => { m.probes.preLock.maxDeviationPct = '3.1'; }],
    ['probes-preLock-ratioValues-empty', (m) => { m.probes.preLock.ratioValues = []; }],
    ['probes-preLock-ratioValues-non-number', (m) => { m.probes.preLock.ratioValues = [1.02, 'x']; }],
    ['probes-preLock-pass-string', (m) => { m.probes.preLock.pass = 'true'; }],
    ['probes-preWindow-pass-string', (m) => { m.probes.preWindow.pass = 'true'; }],
    ['probes-preWindow-pass-missing', (m) => { delete m.probes.preWindow.pass; }],
    ['probes-postWindow-ratioValues-empty', (m) => { m.probes.postWindow.ratioValues = []; }],
    ['inLockPostDriftRatio-null', (m) => { m.inLockPostDriftRatio = null; }],
    ['outerPostDriftRatio-null', (m) => { m.outerPostDriftRatio = null; }],
    ['postDriftRatio-negative', (m) => { m.postDriftRatio = -1; delete m.inLockPostDriftRatio; delete m.outerPostDriftRatio; }],
    ['postDriftRatio-all-missing', (m) => { delete m.postDriftRatio; delete m.inLockPostDriftRatio; delete m.outerPostDriftRatio; }],
  ];

  for (const [name, mutate] of cases) {
    const meta = structuredClone(writtenMeta);
    mutate(meta);
    const m344 = validateColdDeckOuterMeta(meta, { expectedColdSamples: EXPECTED_COLD_SAMPLES });
    assert.equal(m344.structOk, false, `${name}: M344 structOk 应 false（problems=${JSON.stringify(m344.problems)}）`);
    assert.equal(m344.windowValid, false, `${name}: M344 windowValid 应 false`);
    assertSchemaRejectsOuterMeta(meta);
    assertProducerRejectsOuterMeta(meta);
  }
});

test('M376 M344 复审点名的旧 fixture 形状（preLockProbeRequired:false + probes.preLock:null）被三方拒绝', async (t) => {
  const { writtenMeta } = await runWrapperWithFakeDeps(t);
  const legacy = structuredClone(writtenMeta);
  legacy.preLockProbeRequired = false;
  legacy.probes.preLock = null;

  const m344 = validateColdDeckOuterMeta(legacy, { expectedColdSamples: EXPECTED_COLD_SAMPLES });
  assert.equal(m344.structOk, false);
  assert.equal(m344.windowValid, false);
  assert.ok(m344.problems.some((p) => p.includes('preLockProbeRequired')));
  assert.ok(m344.problems.some((p) => p.includes('probes.preLock')));

  const schema = m339ReportSchema(legacy);
  assert.equal(schema.ok, false);
  assert.ok(schema.errors.some((e) => e.path === 'outerMeta.preLockProbeRequired'));
  assert.ok(schema.errors.some((e) => e.path === 'outerMeta.probes.preLock'));
  assert.equal(m339ReportVerdict(legacy).accepted, false);

  assertProducerRejectsOuterMeta(legacy);
});

// ---------------------------------------------------------------------------
// Self-reported windowValid / exclusiveWindow false or malformed
// ---------------------------------------------------------------------------

test('M376 自报 windowValid/exclusiveWindow=false 或异形值：M344/M346 与 M339 裁决器拒绝', async (t) => {
  const { writtenMeta } = await runWrapperWithFakeDeps(t);

  const selfWinFalse = structuredClone(writtenMeta);
  selfWinFalse.windowValid = false;
  const a = validateColdDeckOuterMeta(selfWinFalse, { expectedColdSamples: EXPECTED_COLD_SAMPLES });
  assert.equal(a.structOk, true);
  assert.equal(a.windowValid, false);
  assert.ok(a.problems.some((p) => p.includes('self-report-conflict')));
  // M339 validateOuterMeta is a 27-field shape validator; its report schema does
  // not read outerMeta.windowValid (the evaluator ANDs the self-report).
  assert.equal(m339ReportSchema(selfWinFalse).ok, true);
  assert.equal(m339ReportVerdict(selfWinFalse).accepted, false);
  const prodA = assertProducerRejectsOuterMeta(selfWinFalse);
  assert.ok(prodA.errors.some((e) => e.code === 'outer-meta-window-declaration-conflict' && e.path === 'outerMeta.windowValid'));

  for (const bad of ['yes', 1, null]) {
    const meta = structuredClone(writtenMeta);
    meta.windowValid = bad;
    const v = validateColdDeckOuterMeta(meta, { expectedColdSamples: EXPECTED_COLD_SAMPLES });
    assert.equal(v.structOk, false, `windowValid=${JSON.stringify(bad)}: M344 structOk`);
    assert.equal(v.windowValid, false);
    assert.ok(v.problems.some((p) => p.includes('self-report-invalid')));
    assert.equal(m339ReportVerdict(meta).accepted, false);
    const prod = assertProducerRejectsOuterMeta(meta);
    assert.ok(prod.errors.some((e) => e.code === 'outer-meta-window-declaration-conflict' && e.path === 'outerMeta.windowValid'));
  }

  const selfExclFalse = structuredClone(writtenMeta);
  selfExclFalse.exclusiveWindow = false;
  const b = validateColdDeckOuterMeta(selfExclFalse, { expectedColdSamples: EXPECTED_COLD_SAMPLES });
  assert.equal(b.structOk, true);
  assert.equal(b.windowValid, false);
  assert.equal(b.exclusiveWindow, false);
  assert.ok(b.problems.some((p) => p.includes('self-report-conflict')));
  assert.equal(m339ReportSchema(selfExclFalse).ok, true);
  const verdictB = m339ReportVerdict(selfExclFalse);
  assert.equal(verdictB.accepted, false);
  assert.ok((verdictB.rejectedReasons || []).some((r) => r.code === 'exclusive-window-unverified'));
  const prodB = assertProducerRejectsOuterMeta(selfExclFalse);
  assert.ok(prodB.errors.some((e) => e.code === 'outer-meta-window-declaration-conflict' && e.path === 'outerMeta.exclusiveWindow'));
});

// ---------------------------------------------------------------------------
// Shape-valid but window-invalid values: M344 recompute / M346 / M339 evaluator
// ---------------------------------------------------------------------------

test('M376 形状合法但窗口不成立的变异被 M344 复核、M346 与 M339 裁决器拒绝', async (t) => {
  const { writtenMeta } = await runWrapperWithFakeDeps(t);

  const cases = [
    ['probesPass-false', (m) => { m.probesPass = false; }, false],
    ['allLoadsOk-false', (m) => { m.allLoadsOk = false; }, false],
    ['preWindow-pass-false', (m) => { m.probes.preWindow.pass = false; }, true],
    ['postWindow-pass-false', (m) => { m.probes.postWindow.pass = false; }, true],
    ['preLock-maxDeviationPct-at-threshold', (m) => { m.probes.preLock.maxDeviationPct = 25; }, true],
    ['preLock-ratio-out-of-range', (m) => { m.probes.preLock.ratioValues = [1.4]; }, true],
    ['preWindow-ratio-out-of-range', (m) => { m.probes.preWindow.ratioValues = [0.5]; }, true],
    ['sampleCounts-cold-battle-below-minimum', (m) => { m.sampleCounts['cold-battle'] = 0; }, true],
    ['inLockPostDriftRatio-out-of-range', (m) => { m.inLockPostDriftRatio = 1.5; }, true],
    ['postDriftRatio-only-out-of-range', (m) => { m.postDriftRatio = 1.5; delete m.inLockPostDriftRatio; delete m.outerPostDriftRatio; }, true],
    ['maxLoadPctObserved-at-limit', (m) => { m.maxLoadPctObserved = 60; }, true],
  ];

  for (const [name, mutate, expectedStructOk] of cases) {
    const meta = structuredClone(writtenMeta);
    mutate(meta);
    const m344 = validateColdDeckOuterMeta(meta, { expectedColdSamples: EXPECTED_COLD_SAMPLES });
    assert.equal(m344.structOk, expectedStructOk, `${name}: M344 structOk`);
    assert.equal(m344.windowValid, false, `${name}: M344 windowValid 应 false`);
    assert.ok(
      m344.problems.some((p) => p.includes('recomputation-window-invalid')),
      `${name}: M344 复核应记录 recomputation-window-invalid，实际 ${JSON.stringify(m344.problems)}`,
    );
    assert.equal(m339ReportVerdict(meta).accepted, false, `${name}: M339 evaluator 应拒绝`);
    const prod = assertProducerRejectsOuterMeta(meta);
    assert.ok(
      prod.errors.some((e) => e.code === 'outer-meta-window-invalid'),
      `${name}: M346 应给出 outer-meta-window-invalid，实际 ${JSON.stringify(prod.errors)}`,
    );
  }
});

test('M376 M344 期望冷样本数核对：wrapper 真实样本数通过，错配被 M344 拒绝', async (t) => {
  const { writtenMeta } = await runWrapperWithFakeDeps(t);

  assert.equal(writtenMeta.sampleCounts['cold-deck'], EXPECTED_COLD_SAMPLES);
  assertM344Accepts(writtenMeta, EXPECTED_COLD_SAMPLES);

  const mismatch = validateColdDeckOuterMeta(writtenMeta, { expectedColdSamples: EXPECTED_COLD_SAMPLES + 1 });
  assert.equal(mismatch.structOk, false);
  assert.equal(mismatch.windowValid, false);
  assert.ok(
    mismatch.problems.some((p) => p.includes('sampleCounts.cold-deck=16 != expectedColdSamples=17')),
    JSON.stringify(mismatch.problems),
  );

  // Cross-validator layering: M339/M346 only enforce the non-negative integer
  // shape + minimum; the exact kept-sample equality is M344's own guard.
  assertM339SchemaAccepts(writtenMeta);
  assertM346Accepts(writtenMeta);
});

test('M376 fatalError 只在 M346 producer 层拒绝，不污染 M344/M339 的 27 字段判定', async (t) => {
  const { writtenMeta } = await runWrapperWithFakeDeps(t);
  const meta = structuredClone(writtenMeta);
  meta.fatalError = 'runner 未产出结果';

  assertM344Accepts(meta, EXPECTED_COLD_SAMPLES);
  assertM339SchemaAccepts(meta);

  const prod = m346Produce(meta);
  assert.equal(prod.ok, false);
  assert.equal(prod.report, null);
  assert.ok(prod.errors.some((e) => e.code === 'outer-meta-fatal-error' && e.path === 'outerMeta.fatalError'));
});
