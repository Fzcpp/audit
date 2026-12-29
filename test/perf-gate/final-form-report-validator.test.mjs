import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  FINAL_FORM_PERF_SCHEMAS,
  FINAL_FORM_PERF_PHASE_FIELDS,
  FINAL_FORM_ABBA_MIN_PAIRS,
  FINAL_FORM_ABBA_MAX_PAIRS,
  FINAL_FORM_ABBA_SETTLE_JITTER_CAP_MS,
  FINAL_FORM_CPU_DRIFT_TOLERANCE,
  FINAL_FORM_GATE_CHECK_IDS,
  validateFinalFormPerfReport,
} from '../../src/perf-gate/final-form-report-validator.mjs';

const HARDWARE_RENDERER = 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)';

// --- builders (shape-matched to the producing tools, see header citations) --

function abbaOrder(arms, pairs) {
  const order = [];
  for (let i = 0; i < pairs; i += 1) order.push(arms[0], arms[1], arms[1], arms[0]);
  return order;
}

function lcgScheduleRuns(arms, pairs, seed) {
  // Mirror of abba-runner.mjs settle jitter derivation.
  let state = seed >>> 0;
  const runs = [];
  let runIndex = 0;
  for (let pairIndex = 0; pairIndex < pairs; pairIndex += 1) {
    for (let positionInBlock = 0; positionInBlock < 4; positionInBlock += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      runs.push({
        runIndex,
        pairIndex,
        positionInBlock,
        arm: abbaOrder(arms, pairs)[runIndex],
        settleJitterMs: state % (FINAL_FORM_ABBA_SETTLE_JITTER_CAP_MS + 1),
      });
      runIndex += 1;
    }
  }
  return runs;
}

function percentileOf(values, p) {
  const sorted = values.slice().sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}

function measuredValue(timings, field) {
  if (field === 'glUploadMs') {
    const direct = timings.glUploadMs;
    if (typeof direct === 'number') return direct;
    return typeof timings.uploadMs === 'number' ? timings.uploadMs : null;
  }
  return typeof timings[field] === 'number' ? timings[field] : null;
}

function summarizeFor(timingsList, field) {
  const values = timingsList
    .map((timings) => (timings === null ? null : measuredValue(timings, field)))
    .filter((value) => value !== null);
  if (values.length === 0) {
    return { n: 0, count: 0, min: null, max: null, mean: null, p50: null, p95: null, p99: null };
  }
  const sorted = values.slice().sort((a, b) => a - b);
  let sum = 0;
  for (const value of sorted) sum += value;
  return {
    n: values.length,
    count: values.length,
    min: sorted[0],
    max: sorted[values.length - 1],
    mean: sum / values.length,
    p50: percentileOf(values, 50),
    p95: percentileOf(values, 95),
    p99: percentileOf(values, 99),
  };
}

function buildComparison({ arms, pairs, runs, windowValid }) {
  const phases = {};
  for (const field of FINAL_FORM_PERF_PHASE_FIELDS) {
    phases[field] = {
      [arms[0]]: summarizeFor(runs.filter((r) => r.arm === arms[0]).map((r) => r.timings), field),
      [arms[1]]: summarizeFor(runs.filter((r) => r.arm === arms[1]).map((r) => r.timings), field),
    };
  }
  const aRounds = runs.filter((r) => r.arm === arms[0]).length;
  const bRounds = runs.filter((r) => r.arm === arms[1]).length;
  const pairedRounds = Math.min(aRounds, bRounds);
  const hasEnoughPairs = pairedRounds >= pairs;
  return {
    arms: arms.slice(),
    aArm: arms[0],
    bArm: arms[1],
    aRounds,
    bRounds,
    pairedRounds,
    minPairs: pairs,
    hasEnoughPairs,
    windowValid: windowValid === true && hasEnoughPairs,
    valid: true,
    formalGate: false,
    phases,
    reasons: [],
  };
}

function defaultTimingsByArm() {
  return {
    orig: { frameMs: 10, layoutMs: 2, layoutRan: true, buildMs: 0, glUploadMs: 0.5, drawMs: 4, planMs: null },
    air: { frameMs: 20, layoutMs: 3, layoutRan: true, buildMs: 3, glUploadMs: 0.25, uploadMs: 0.25, drawMs: 5, backdropMs: null },
  };
}

function buildSchedule({ arms = ['orig', 'air'], pairs = FINAL_FORM_ABBA_MIN_PAIRS, seed = 42 } = {}) {
  return {
    valid: true,
    reasons: [],
    arms: arms.slice(),
    pairs,
    seed,
    windowValid: false,
    block: [arms[0], arms[1], arms[1], arms[0]],
    order: abbaOrder(arms, pairs),
    runs: lcgScheduleRuns(arms, pairs, seed),
  };
}

function buildAbbaReports({ arms = ['orig', 'air'], pairs = FINAL_FORM_ABBA_MIN_PAIRS, seed = 42, cleanWindowValid = true } = {}) {
  const schedule = buildSchedule({ arms, pairs, seed });
  const timingsByArm = defaultTimingsByArm();
  const executedRuns = schedule.runs.map((run) => ({
    runIndex: run.runIndex,
    pairIndex: run.pairIndex,
    arm: run.arm,
    timings: { ...timingsByArm[run.arm] },
  }));
  const comparisonWindowValid = cleanWindowValid === true;
  const comparison = buildComparison({ arms, pairs, runs: executedRuns, windowValid: comparisonWindowValid });
  const measuredPhaseSamples = executedRuns.reduce(
    (total, run) => total + FINAL_FORM_PERF_PHASE_FIELDS.filter(
      (field) => measuredValue(run.timings, field) !== null,
    ).length,
    0,
  );
  const unmeasuredPhases = FINAL_FORM_PERF_PHASE_FIELDS.filter(
    (field) => !executedRuns.some((run) => measuredValue(run.timings, field) !== null),
  );
  const topWindowValid = cleanWindowValid === true && comparison.windowValid === true;
  const hardwareReport = {
    schema: FINAL_FORM_PERF_SCHEMAS.hardwareMeasure,
    tool: 'air-hardware-measure',
    mode: 'executed',
    valid: true,
    windowValid: topWindowValid,
    formalGate: false,
    formalGateNote: 'formalGate=false marks this report as NOT a formal milestone acceptance report',
    cleanWindowClaimed: cleanWindowValid === true,
    generatedAt: new Date(Date.UTC(2026, 11, 29, 1, 2, 3)).toISOString(),
    arms: arms.slice(),
    pairs,
    seed,
    plannedCount: schedule.runs.length,
    executedCount: executedRuns.length,
    measuredPhaseSamples,
    schedule,
    cleanWindow: {
      provided: true,
      windowValid: cleanWindowValid === true,
      reasons: cleanWindowValid ? [] : ['gpuRenderer must be a non-empty hardware GPU renderer'],
      metrics: {
        chromeLockHeld: true,
        measurementCompleted: true,
        preCpuMs: 100,
        postCpuMs: 105,
        cpuDriftTolerance: 0.15,
        cpuDrift: 0.05,
        cpuRatio: 1.05,
        competingSlotsBefore: 0,
        competingSlotsAfter: 0,
        requireHardwareGpu: true,
        gpuRenderer: HARDWARE_RENDERER,
        isHardwareGpu: true,
        bootErrorCount: 0,
        pageErrorCount: 0,
      },
    },
    windowMeta: {
      chromeLockHeld: true,
      measurementCompleted: true,
      preCpuMs: 100,
      postCpuMs: 105,
      competingSlotsBefore: 0,
      competingSlotsAfter: 0,
      gpuRenderer: HARDWARE_RENDERER,
      bootErrors: [],
      pageErrors: [],
    },
    windowMetaProblems: [],
    gpu: { renderer: HARDWARE_RENDERER, isHardwareGpu: true, requireHardwareGpu: true },
    comparison,
    executedRuns,
    unmeasuredPhases,
    reasons: [],
  };
  const abbaReport = {
    schema: FINAL_FORM_PERF_SCHEMAS.abbaDual,
    mode: 'executed',
    executed: true,
    valid: true,
    windowValid: topWindowValid,
    cleanWindowClaimed: cleanWindowValid === true,
    arms: arms.slice(),
    pairs,
    seed,
    plannedCount: schedule.runs.length,
    executedCount: executedRuns.length,
    measuredPhaseSamples,
    runsOutDir: 'X:/tmp/out/runs',
    schedule,
    executedRuns,
    comparison,
    reasons: [],
  };
  return { hardwareReport, abbaReport, schedule, executedRuns, comparison };
}

function buildSampleReport(overrides = {}) {
  const timings = {
    frameMs: 12.5,
    layoutMs: 2,
    layoutRan: true,
    planMs: null,
    buildMs: 3,
    glUploadMs: 0.5,
    uploadMs: 0.5,
    drawMs: 4,
    backdropMs: null,
    wallToSettled: 800,
  };
  return {
    schema: FINAL_FORM_PERF_SCHEMAS.sample,
    pass: true,
    ok: true,
    gameId: 'brick-breaker',
    windowValid: false,
    perfClaim: false,
    timings: { ...timings },
    diagnostics: { timings: { ...timings } },
    phaseTimings: {
      frameMs: { ms: 12.5, measured: true },
      layoutMs: { ms: 2, measured: true },
      planMs: { ms: null, measured: false },
      buildMs: 3,
      glUploadMs: { ms: 0.5, measured: true },
      drawMs: { ms: 4, measured: true },
      backdropMs: { ms: null, measured: false },
      wallToSettledMs: { ms: 800, measured: true },
      layoutRan: true,
      layoutShareOfFramePct: (2 / 12.5) * 100,
      drawShareOfFramePct: (4 / 12.5) * 100,
      planShareOfFramePct: null,
      glUploadShareOfFramePct: (0.5 / 12.5) * 100,
      backdropShareOfFramePct: null,
    },
    ...overrides,
  };
}

function buildFinalFormGateReport(overrides = {}) {
  const checks = {};
  for (const id of FINAL_FORM_GATE_CHECK_IDS) {
    checks[id] = { id, pass: true, status: 'evaluated', reasons: [] };
  }
  return {
    schema: FINAL_FORM_PERF_SCHEMAS.finalFormGate,
    schemaVersion: 1,
    pass: true,
    ok: true,
    windowValid: false,
    perfClaim: false,
    gameId: 'brick-breaker',
    mode: 'webgl2',
    engine: 'air-native',
    thresholds: { maxDiffPixels: 100, maxDiffRatio: 0.01, maxChannelDiff: 8, maxInkMass: 0.15 },
    checks,
    failedChecks: [],
    reasons: [],
    ...overrides,
  };
}

function codesOf(res) {
  return res.errors.map((entry) => entry.code);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

// --- happy paths ----------------------------------------------------------

test('M93 happy path: hardware-measure report with clean window validates, recomputed claims preserved', () => {
  const { hardwareReport, executedRuns } = buildAbbaReports({});
  const res = validateFinalFormPerfReport(hardwareReport);
  assert.equal(res.valid, true, JSON.stringify(res.errors));
  assert.equal(res.kind, 'hardware-measure');
  assert.equal(res.windowValid, true);
  assert.equal(res.perfClaim, true);
  assert.equal(res.claimedWindowValid, true);
  assert.equal(res.claimedPerfClaim, null);
  assert.deepEqual(res.warnings, []);
  assert.equal(res.abba.executedCount, executedRuns.length);
  assert.equal(res.abba.orderOk, true);
  assert.deepEqual(res.unmeasuredPhases, ['planMs', 'backdropMs', 'wallToSettled']);
  assert.ok(Object.isFrozen(res));
  assert.ok(Object.isFrozen(res.abba));
});

test('M93 happy path: abba-dual report validates; reference-only (no window claim) stays valid with windowValid false', () => {
  const { abbaReport } = buildAbbaReports({});
  const res = validateFinalFormPerfReport(abbaReport);
  assert.equal(res.valid, true, JSON.stringify(res.errors));
  assert.equal(res.kind, 'abba-dual');
  assert.equal(res.windowValid, true);
  assert.equal(res.perfClaim, true);

  const ref = buildAbbaReports({ cleanWindowValid: false });
  const refRes = validateFinalFormPerfReport(cloneJson(ref.abbaReport));
  assert.equal(refRes.valid, true, JSON.stringify(refRes.errors));
  assert.equal(refRes.windowValid, false);
  assert.equal(refRes.perfClaim, false);
  assert.equal(refRes.abba.comparisonWindowValid, false);
  assert.ok(refRes.warnings.some((w) => w.code === 'abba-reference-only'));
});

test('M93 happy path: sample report validates with honest nulls; windowValid/perfClaim stay false', () => {
  const res = validateFinalFormPerfReport(buildSampleReport());
  assert.equal(res.valid, true, JSON.stringify(res.errors));
  assert.equal(res.kind, 'sample');
  assert.equal(res.windowValid, false);
  assert.equal(res.perfClaim, false);
  assert.equal(res.timings.planMs.measured, false);
  assert.equal(res.timings.planMs.ms, null);
  assert.equal(res.timings.backdropMs.measured, false);
  assert.equal(res.timings.frameMs.ms, 12.5);
  assert.deepEqual(res.unmeasuredPhases, ['planMs', 'backdropMs']);

  // diagnostics.timings-only shape (no top-level timings mirror) also validates.
  const diagOnly = buildSampleReport();
  diagOnly.diagnostics.timings = diagOnly.timings;
  delete diagOnly.timings;
  const diagRes = validateFinalFormPerfReport(diagOnly);
  assert.equal(diagRes.valid, true, JSON.stringify(diagRes.errors));

  // A measured 0 survives verbatim and is not an honest null.
  const zeroReport = buildSampleReport();
  zeroReport.timings.frameMs = 0;
  zeroReport.timings.buildMs = 0;
  zeroReport.diagnostics.timings = { ...zeroReport.timings };
  zeroReport.phaseTimings.frameMs = { ms: 0, measured: true };
  zeroReport.phaseTimings.buildMs = 0;
  zeroReport.phaseTimings.layoutShareOfFramePct = null;
  zeroReport.phaseTimings.drawShareOfFramePct = null;
  zeroReport.phaseTimings.glUploadShareOfFramePct = null;
  const zeroRes = validateFinalFormPerfReport(zeroReport);
  assert.equal(zeroRes.valid, true, JSON.stringify(zeroRes.errors));
  assert.equal(zeroRes.timings.frameMs.ms, 0);
  assert.equal(zeroRes.timings.frameMs.measured, true);
});

test('M93 happy path: final-form gate report validates and never upgrades to a perf claim', () => {
  const res = validateFinalFormPerfReport(buildFinalFormGateReport());
  assert.equal(res.valid, true, JSON.stringify(res.errors));
  assert.equal(res.kind, 'final-form-gate');
  assert.equal(res.windowValid, false);
  assert.equal(res.perfClaim, false);
});

test('M93 happy path: plan-only hardware-measure and abba-dual reports validate as non-claims', () => {
  const hardwarePlan = {
    schema: FINAL_FORM_PERF_SCHEMAS.hardwareMeasure,
    tool: 'air-hardware-measure',
    mode: 'plan-only',
    executed: false,
    valid: true,
    windowValid: false,
    cleanWindowClaimed: false,
    formalGate: false,
    arms: ['orig', 'air'],
    pairs: FINAL_FORM_ABBA_MIN_PAIRS,
    seed: 1592594996,
    plannedCount: FINAL_FORM_ABBA_MIN_PAIRS * 4,
    executedCount: 0,
    measuredPhaseSamples: null,
    schedule: buildSchedule({ seed: 1592594996 }),
    cleanWindow: null,
    windowMeta: null,
    windowMetaProblems: [],
    gpu: { renderer: null, isHardwareGpu: null, requireHardwareGpu: true },
    comparison: null,
    executedRuns: [],
    unmeasuredPhases: [],
    reasons: ['plan-only: no arm was executed'],
  };
  const hwRes = validateFinalFormPerfReport(hardwarePlan);
  assert.equal(hwRes.valid, true, JSON.stringify(hwRes.errors));
  assert.equal(hwRes.windowValid, false);
  assert.equal(hwRes.abba.executedCount, 0);

  const dualPlan = {
    schema: FINAL_FORM_PERF_SCHEMAS.abbaDual,
    mode: 'plan-only',
    valid: true,
    executed: false,
    windowValid: false,
    cleanWindowClaimed: false,
    arms: ['orig', 'air'],
    pairs: FINAL_FORM_ABBA_MIN_PAIRS,
    seed: 1592594996,
    plannedCount: FINAL_FORM_ABBA_MIN_PAIRS * 4,
    runsOutDir: 'X:/tmp/out/runs',
    schedule: buildSchedule({ seed: 1592594996 }),
    comparison: null,
    reasons: ['plan-only: no arm was executed'],
  };
  const dualRes = validateFinalFormPerfReport(dualPlan);
  assert.equal(dualRes.valid, true, JSON.stringify(dualRes.errors));
  assert.equal(dualRes.windowValid, false);
});

// --- schema / claim forgery -------------------------------------------------

test('M93 forged claims: sample and final-form reports claiming windowValid/perfClaim true fail closed', () => {
  for (const report of [
    buildSampleReport({ windowValid: true }),
    buildSampleReport({ perfClaim: true }),
    buildFinalFormGateReport({ windowValid: true }),
    buildFinalFormGateReport({ perfClaim: true }),
  ]) {
    const res = validateFinalFormPerfReport(report);
    assert.equal(res.valid, false);
    assert.equal(res.windowValid, false);
    assert.equal(res.perfClaim, false);
    assert.ok(
      codesOf(res).some((code) => code.startsWith('claim-')),
      JSON.stringify(res.errors),
    );
  }

  // Non-boolean claims fail closed too (no JS truthiness).
  const truthy = validateFinalFormPerfReport(buildSampleReport({ windowValid: 1, perfClaim: 'yes' }));
  assert.equal(truthy.valid, false);
  assert.ok(codesOf(truthy).includes('windowValid-not-boolean'));
  assert.ok(codesOf(truthy).includes('perfClaim-not-boolean'));

  // Missing explicit claims on non-perf harnesses fail closed.
  const missingSample = buildSampleReport();
  delete missingSample.perfClaim;
  const missingRes = validateFinalFormPerfReport(missingSample);
  assert.equal(missingRes.valid, false);
  assert.ok(codesOf(missingRes).includes('perfClaim-missing'));
});

test('M93 forged claims: hardware report washing a dirty window with self-declared true fails closed', () => {
  const { hardwareReport } = buildAbbaReports({ cleanWindowValid: false });
  const washed = cloneJson(hardwareReport);
  washed.windowValid = true;
  washed.perfClaim = true;
  const res = validateFinalFormPerfReport(washed);
  assert.equal(res.valid, false);
  assert.equal(res.windowValid, false);
  assert.equal(res.perfClaim, false);
  assert.ok(codesOf(res).includes('window-valid-mismatch'));
  assert.ok(codesOf(res).includes('perf-claim-mismatch'));

  // Reverse wash: claim false while every layer proves true must also fail
  // (self-declared false is kept conservative by the caller, never upgraded).
  const conservative = cloneJson(buildAbbaReports({}).hardwareReport);
  conservative.windowValid = false;
  const consRes = validateFinalFormPerfReport(conservative);
  assert.equal(consRes.valid, false);
  assert.equal(consRes.windowValid, false);
  assert.ok(codesOf(consRes).includes('window-valid-mismatch'));

  // Comparison claiming windowValid while the clean window is dirty.
  const compWash = cloneJson(buildAbbaReports({ cleanWindowValid: false }).hardwareReport);
  compWash.comparison.windowValid = true;
  const compRes = validateFinalFormPerfReport(compWash);
  assert.equal(compRes.valid, false);
  assert.ok(codesOf(compRes).includes('window-valid-mismatch'));

  // cleanWindowClaimed disagreeing with the evaluated block.
  const claimedWash = cloneJson(buildAbbaReports({ cleanWindowValid: false }).hardwareReport);
  claimedWash.cleanWindowClaimed = true;
  const claimedRes = validateFinalFormPerfReport(claimedWash);
  assert.equal(claimedRes.valid, false);
  assert.ok(codesOf(claimedRes).includes('clean-window-invalid'));

  // formalGate claims are forged acceptance claims.
  const formal = cloneJson(buildAbbaReports({}).hardwareReport);
  formal.formalGate = true;
  const formalRes = validateFinalFormPerfReport(formal);
  assert.equal(formalRes.valid, false);
  assert.ok(codesOf(formalRes).includes('formal-gate-claimed'));
  const formalComp = cloneJson(buildAbbaReports({}).abbaReport);
  formalComp.comparison.formalGate = true;
  const formalCompRes = validateFinalFormPerfReport(formalComp);
  assert.equal(formalCompRes.valid, false);
  assert.ok(codesOf(formalCompRes).includes('formal-gate-claimed'));
});

test('M93 unknown/missing schema and non-object reports fail closed without throwing', () => {
  for (const bad of [null, undefined, 42, 'report', [], true]) {
    const res = validateFinalFormPerfReport(bad);
    assert.equal(res.valid, false, String(bad));
    assert.equal(res.windowValid, false);
    assert.equal(res.perfClaim, false);
    assert.equal(res.kind, 'unknown');
  }
  const unknownSchema = validateFinalFormPerfReport({
    schema: 'air-invented/9',
    windowValid: true,
    perfClaim: true,
  });
  assert.equal(unknownSchema.valid, false);
  assert.ok(codesOf(unknownSchema).includes('report-schema-unknown'));
  assert.ok(codesOf(unknownSchema).includes('claim-windowValid-forged'));

  const noSchema = validateFinalFormPerfReport({ windowValid: false });
  assert.equal(noSchema.valid, false);
  assert.ok(codesOf(noSchema).includes('report-schema-missing'));
});

// --- ABBA metadata recomputation -------------------------------------------

test('M93 ABBA metadata: arm-order, schedule, pair-count and seed tampering fail closed', () => {
  const base = buildAbbaReports({}).hardwareReport;

  const swapped = cloneJson(base);
  swapped.schedule.runs[0].arm = 'air';
  swapped.schedule.runs[3].arm = 'orig';
  let res = validateFinalFormPerfReport(swapped);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-runs-invalid'));

  const badOrder = cloneJson(base);
  // Note: reversing the full ABBA repetition is a no-op (the block sequence is
  // palindromic), so tamper with a real position instead.
  const orderTmp = badOrder.schedule.order[0];
  badOrder.schedule.order[0] = badOrder.schedule.order[1];
  badOrder.schedule.order[1] = orderTmp;
  res = validateFinalFormPerfReport(badOrder);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-order-invalid'));

  const badExecutedOrder = cloneJson(base);
  badExecutedOrder.executedRuns[0].arm = 'air';
  badExecutedOrder.executedRuns[3].arm = 'orig';
  res = validateFinalFormPerfReport(badExecutedOrder);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-order-invalid') || codesOf(res).includes('abba-comparison-mismatch'));

  const fewPairs = cloneJson(base);
  fewPairs.pairs = 14;
  fewPairs.schedule.pairs = 14;
  res = validateFinalFormPerfReport(fewPairs);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-pairs-invalid'));

  const manyPairs = cloneJson(base);
  manyPairs.pairs = FINAL_FORM_ABBA_MAX_PAIRS + 1;
  manyPairs.schedule.pairs = FINAL_FORM_ABBA_MAX_PAIRS + 1;
  res = validateFinalFormPerfReport(manyPairs);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-pairs-invalid'));

  const badSeed = cloneJson(base);
  badSeed.seed = -1;
  badSeed.schedule.seed = -1;
  res = validateFinalFormPerfReport(badSeed);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-seed-invalid'));

  const fractionalSeed = cloneJson(base);
  fractionalSeed.seed = 1.5;
  fractionalSeed.schedule.seed = 1.5;
  res = validateFinalFormPerfReport(fractionalSeed);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-seed-invalid'));

  const droppedRun = cloneJson(base);
  droppedRun.executedRuns.pop();
  droppedRun.executedCount = droppedRun.executedRuns.length;
  res = validateFinalFormPerfReport(droppedRun);
  assert.equal(res.valid, false);
  assert.ok(
    codesOf(res).includes('abba-count-mismatch') || codesOf(res).includes('abba-comparison-mismatch'),
    JSON.stringify(res.errors),
  );

  const badBlock = cloneJson(base);
  badBlock.schedule.block = ['orig', 'air', 'orig', 'air'];
  res = validateFinalFormPerfReport(badBlock);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-block-invalid'));

  const badJitter = cloneJson(base);
  badJitter.schedule.runs[0].settleJitterMs = FINAL_FORM_ABBA_SETTLE_JITTER_CAP_MS + 1;
  res = validateFinalFormPerfReport(badJitter);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-runs-invalid'));
});

test('M93 ABBA recomputation: tampered comparison statistics and counts fail closed', () => {
  const base = buildAbbaReports({}).hardwareReport;

  const p50Tamper = cloneJson(base);
  p50Tamper.comparison.phases.frameMs.orig.p50 = 1;
  let res = validateFinalFormPerfReport(p50Tamper);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-comparison-mismatch'));

  const meanTamper = cloneJson(base);
  meanTamper.comparison.phases.drawMs.air.mean = 999;
  res = validateFinalFormPerfReport(meanTamper);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-comparison-mismatch'));

  const countTamper = cloneJson(base);
  countTamper.comparison.phases.frameMs.air.n = 29;
  countTamper.comparison.phases.frameMs.air.count = 29;
  res = validateFinalFormPerfReport(countTamper);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-comparison-mismatch'));

  const roundsTamper = cloneJson(base);
  roundsTamper.comparison.aRounds = 31;
  res = validateFinalFormPerfReport(roundsTamper);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-comparison-mismatch'));

  const enoughTamper = cloneJson(base);
  enoughTamper.comparison.hasEnoughPairs = false;
  res = validateFinalFormPerfReport(enoughTamper);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-comparison-mismatch') || codesOf(res).includes('window-valid-mismatch'));

  const measuredTamper = cloneJson(base);
  measuredTamper.measuredPhaseSamples = 1;
  res = validateFinalFormPerfReport(measuredTamper);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-count-mismatch'));

  // A single executed timing value changed without updating the comparison
  // must be caught by recomputation (cherry-pick protection).
  const cherryPick = cloneJson(base);
  cherryPick.executedRuns[0].timings.frameMs = 0.01;
  res = validateFinalFormPerfReport(cherryPick);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-comparison-mismatch'));
});

test('M93 honest nulls: fabricated numbers for unmeasured phases fail closed; measured 0 survives', () => {
  const base = buildAbbaReports({}).hardwareReport;

  const fakedP50 = cloneJson(base);
  fakedP50.comparison.phases.planMs.orig.p50 = 0;
  let res = validateFinalFormPerfReport(fakedP50);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-unmeasured-phase-faked'));

  const fakedN = cloneJson(base);
  fakedN.comparison.phases.backdropMs.air.n = 30;
  fakedN.comparison.phases.backdropMs.air.count = 30;
  res = validateFinalFormPerfReport(fakedN);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-unmeasured-phase-faked'));

  const erasedZero = cloneJson(base);
  erasedZero.comparison.phases.buildMs.orig.p50 = null;
  erasedZero.comparison.phases.buildMs.orig.mean = null;
  erasedZero.comparison.phases.buildMs.orig.min = null;
  erasedZero.comparison.phases.buildMs.orig.max = null;
  erasedZero.comparison.phases.buildMs.orig.p95 = null;
  erasedZero.comparison.phases.buildMs.orig.p99 = null;
  res = validateFinalFormPerfReport(erasedZero);
  assert.equal(res.valid, false, 'a measured 0 erased to null is also fabrication');
  assert.ok(codesOf(res).includes('abba-comparison-mismatch'));

  const missingKey = cloneJson(base);
  delete missingKey.comparison.phases.frameMs.orig.p95;
  res = validateFinalFormPerfReport(missingKey);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-comparison-mismatch'));

  const missingPhase = cloneJson(base);
  delete missingPhase.comparison.phases.drawMs;
  res = validateFinalFormPerfReport(missingPhase);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-comparison-mismatch'));

  const badUnmeasuredList = cloneJson(base);
  badUnmeasuredList.unmeasuredPhases = [];
  res = validateFinalFormPerfReport(badUnmeasuredList);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('unmeasured-phases-mismatch'));
});

test('M93 ABBA runs: junk timings, unknown phases, upload conflicts and missing runs fail closed', () => {
  const base = buildAbbaReports({}).hardwareReport;

  for (const badTimings of [
    { frameMs: -5 },
    { frameMs: NaN },
    { frameMs: '10' },
    { unknownPhase: 1 },
    'nope',
  ]) {
    const mutated = cloneJson(base);
    mutated.executedRuns[0].timings = badTimings;
    const res = validateFinalFormPerfReport(mutated);
    assert.equal(res.valid, false, JSON.stringify(badTimings));
  }

  const conflict = cloneJson(base);
  conflict.executedRuns[1].timings.glUploadMs = 0.25;
  conflict.executedRuns[1].timings.uploadMs = 0.26;
  const conflictRes = validateFinalFormPerfReport(conflict);
  assert.equal(conflictRes.valid, false);
  assert.ok(codesOf(conflictRes).includes('timing-conflict'));

  const noTimingsKey = cloneJson(base);
  delete noTimingsKey.executedRuns[0].timings;
  const noKeyRes = validateFinalFormPerfReport(noTimingsKey);
  assert.equal(noKeyRes.valid, false);
  assert.ok(codesOf(noKeyRes).includes('abba-runs-invalid'));

  const noRuns = cloneJson(base);
  delete noRuns.executedRuns;
  const noRunsRes = validateFinalFormPerfReport(noRuns);
  assert.equal(noRunsRes.valid, false);
  assert.ok(codesOf(noRunsRes).includes('abba-missing-executed-runs'));

  const noComparison = cloneJson(base);
  noComparison.comparison = null;
  const noCompRes = validateFinalFormPerfReport(noComparison);
  assert.equal(noCompRes.valid, false);
  assert.ok(codesOf(noCompRes).includes('abba-comparison-missing'));

  const fakeComparison = cloneJson(base);
  delete fakeComparison.executedRuns;
  fakeComparison.comparison = buildComparison({
    arms: ['orig', 'air'],
    pairs: FINAL_FORM_ABBA_MIN_PAIRS,
    runs: base.executedRuns,
    windowValid: true,
  });
  const fakeRes = validateFinalFormPerfReport(fakeComparison);
  assert.equal(fakeRes.valid, false);
  assert.ok(codesOf(fakeRes).includes('abba-missing-executed-runs'));
});

// --- sample timings ---------------------------------------------------------

test('M93 sample timings: junk values, upload conflicts, mirror and phaseTimings drift fail closed', () => {
  for (const badValue of [NaN, Infinity, -1, '12', true, {}, []]) {
    const report = buildSampleReport();
    report.timings.frameMs = badValue;
    report.diagnostics.timings = { ...report.timings };
    const res = validateFinalFormPerfReport(report);
    assert.equal(res.valid, false, `frameMs=${String(badValue)}`);
    assert.equal(res.perfClaim, false);
  }

  const uploadConflict = buildSampleReport();
  uploadConflict.timings.glUploadMs = 0.5;
  uploadConflict.timings.uploadMs = 0.75;
  uploadConflict.diagnostics.timings = { ...uploadConflict.timings };
  let res = validateFinalFormPerfReport(uploadConflict);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('timing-conflict'));

  const mirrorDrift = buildSampleReport();
  mirrorDrift.diagnostics.timings.frameMs = 999;
  res = validateFinalFormPerfReport(mirrorDrift);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('timing-conflict'));

  const phaseDrift = buildSampleReport();
  phaseDrift.phaseTimings.frameMs = { ms: 1, measured: true };
  res = validateFinalFormPerfReport(phaseDrift);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('timing-conflict'));

  const shareDrift = buildSampleReport();
  shareDrift.phaseTimings.layoutShareOfFramePct = 99;
  res = validateFinalFormPerfReport(shareDrift);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('timing-conflict'));

  // Faking a measured flag for an honest null.
  const fakeMeasured = buildSampleReport();
  fakeMeasured.phaseTimings.planMs = { ms: 0, measured: true };
  res = validateFinalFormPerfReport(fakeMeasured);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('timing-conflict'));

  // A failed sample boot's timings are never trusted.
  const failed = buildSampleReport({ pass: false, ok: false });
  res = validateFinalFormPerfReport(failed);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('verdict-not-passed'));

  const noTimings = buildSampleReport();
  delete noTimings.timings;
  delete noTimings.diagnostics;
  res = validateFinalFormPerfReport(noTimings);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('timing-block-missing'));
});

// --- final-form gate checks -------------------------------------------------

test('M93 final-form gate: check/failedChecks/reasons tampering fails closed', () => {
  const skipped = buildFinalFormGateReport();
  skipped.checks.pixel.status = 'skipped';
  let res = validateFinalFormPerfReport(skipped);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('final-form-checks-invalid'));

  const failedCheckHidden = buildFinalFormGateReport();
  failedCheckHidden.checks.recall = { id: 'recall', pass: false, status: 'evaluated', reasons: ['recall miss'] };
  res = validateFinalFormPerfReport(failedCheckHidden);
  assert.equal(res.valid, false);
  assert.ok(
    codesOf(res).includes('final-form-failed-checks-mismatch') || codesOf(res).includes('verdict-not-passed'),
    JSON.stringify(res.errors),
  );

  const reasonsWash = buildFinalFormGateReport({ reasons: ['recall: miss'] });
  res = validateFinalFormPerfReport(reasonsWash);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('final-form-reasons-mismatch'));

  const unknownCheck = buildFinalFormGateReport();
  unknownCheck.checks.extra = { id: 'extra', pass: true, status: 'evaluated', reasons: [] };
  res = validateFinalFormPerfReport(unknownCheck);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('final-form-checks-invalid'));

  const missingCheck = buildFinalFormGateReport();
  delete missingCheck.checks.pixel;
  res = validateFinalFormPerfReport(missingCheck);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('final-form-checks-invalid'));

  const passingWithReasons = buildFinalFormGateReport();
  passingWithReasons.checks.pixel = { id: 'pixel', pass: true, status: 'evaluated', reasons: ['diff too large'] };
  res = validateFinalFormPerfReport(passingWithReasons);
  assert.equal(res.valid, false);

  const wrongVersion = buildFinalFormGateReport({ schemaVersion: 2 });
  res = validateFinalFormPerfReport(wrongVersion);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('schema-version-mismatch'));
});

// --- malformed evidence -----------------------------------------------------

test('M93 malformed evidence: getters, cycles, class instances and non-finite numbers fail closed without throwing', () => {
  const { hardwareReport } = buildAbbaReports({});

  let getterInvoked = 0;
  const withGetter = cloneJson(hardwareReport);
  Object.defineProperty(withGetter, 'windowValid', {
    enumerable: true,
    get() {
      getterInvoked += 1;
      return true;
    },
  });
  let res;
  assert.doesNotThrow(() => { res = validateFinalFormPerfReport(withGetter); });
  assert.equal(getterInvoked, 0, 'getters must never be invoked by the validator');
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('report-malformed'));

  const cyclic = cloneJson(hardwareReport);
  cyclic.self = cyclic;
  assert.doesNotThrow(() => { res = validateFinalFormPerfReport(cyclic); });
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('report-malformed'));

  const withDate = cloneJson(hardwareReport);
  withDate.when = new Date();
  assert.doesNotThrow(() => { res = validateFinalFormPerfReport(withDate); });
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('report-malformed'));

  const withNaN = cloneJson(hardwareReport);
  withNaN.executedRuns[0].timings.frameMs = NaN;
  assert.doesNotThrow(() => { res = validateFinalFormPerfReport(withNaN); });
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('report-malformed'));

  const withSymbol = cloneJson(hardwareReport);
  withSymbol[Symbol('secret')] = 1;
  assert.doesNotThrow(() => { res = validateFinalFormPerfReport(withSymbol); });
  assert.equal(res.valid, false);
  assert.equal(res.windowValid, false);
});

test('M93 P2-1: comparison.minPairs must equal schedule.pairs (lowering to 1 fails closed)', () => {
  const base = buildAbbaReports({}).hardwareReport;

  const lowered = cloneJson(base);
  lowered.comparison.minPairs = 1;
  let res = validateFinalFormPerfReport(lowered);
  assert.equal(res.valid, false);
  assert.equal(res.windowValid, false);
  assert.ok(codesOf(res).includes('abba-comparison-mismatch'), JSON.stringify(res.errors));

  const belowFloor = cloneJson(base);
  belowFloor.comparison.minPairs = 14;
  res = validateFinalFormPerfReport(belowFloor);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-comparison-mismatch'));

  const wrongPairs = cloneJson(base);
  wrongPairs.comparison.minPairs = FINAL_FORM_ABBA_MIN_PAIRS + 1;
  res = validateFinalFormPerfReport(wrongPairs);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-comparison-mismatch'));

  // The abba-dual producer path is pinned the same way.
  const dual = cloneJson(buildAbbaReports({}).abbaReport);
  dual.comparison.minPairs = 1;
  res = validateFinalFormPerfReport(dual);
  assert.equal(res.valid, false);
  assert.equal(res.windowValid, false);
  assert.ok(codesOf(res).includes('abba-comparison-mismatch'));
});

test('M93 P2-2: settleJitterMs recomputed from the seeded LCG (all-zero schedule fails closed)', () => {
  const base = buildAbbaReports({}).hardwareReport;

  const allZero = cloneJson(base);
  for (const run of allZero.schedule.runs) run.settleJitterMs = 0;
  let res = validateFinalFormPerfReport(allZero);
  assert.equal(res.valid, false);
  assert.equal(res.windowValid, false);
  assert.ok(codesOf(res).includes('abba-runs-invalid'), JSON.stringify(res.errors));

  const shifted = cloneJson(base);
  shifted.schedule.runs[10].settleJitterMs = (shifted.schedule.runs[10].settleJitterMs + 1) % 51;
  res = validateFinalFormPerfReport(shifted);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-runs-invalid'));

  const missingJitter = cloneJson(base);
  delete missingJitter.schedule.runs[3].settleJitterMs;
  res = validateFinalFormPerfReport(missingJitter);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-runs-invalid'));

  // Re-seeding without re-deriving the jitter stream also fails closed.
  const reseeded = cloneJson(base);
  reseeded.seed = 1234567;
  reseeded.schedule.seed = 1234567;
  res = validateFinalFormPerfReport(reseeded);
  assert.equal(res.valid, false);
  assert.ok(codesOf(res).includes('abba-runs-invalid'));
});

test('M93 P2-3: dirty cleanWindow.metrics cannot wash a hardware window claim green', () => {
  const base = buildAbbaReports({}).hardwareReport;

  const dirty = cloneJson(base);
  dirty.cleanWindow.metrics.chromeLockHeld = false;
  dirty.cleanWindow.metrics.measurementCompleted = false;
  dirty.cleanWindow.metrics.cpuDrift = 9;
  dirty.cleanWindow.metrics.competingSlotsBefore = 5;
  dirty.cleanWindow.metrics.bootErrorCount = 1;
  dirty.cleanWindow.metrics.pageErrorCount = 2;
  dirty.cleanWindow.metrics.gpuRenderer = 'ANGLE (Google, SwiftShader WebGL, SwiftShader)';
  dirty.cleanWindow.metrics.isHardwareGpu = false;
  dirty.cleanWindow.metrics.requireHardwareGpu = false;
  dirty.gpu.renderer = dirty.cleanWindow.metrics.gpuRenderer;
  dirty.gpu.isHardwareGpu = false;
  dirty.gpu.requireHardwareGpu = false;
  let res = validateFinalFormPerfReport(dirty);
  assert.equal(res.valid, false);
  assert.equal(res.windowValid, false);
  assert.equal(res.perfClaim, false);
  assert.ok(codesOf(res).includes('clean-window-invalid'), JSON.stringify(res.errors));

  // Each individual dirty metric also blocks the claim on its own.
  for (const mutate of [
    (m) => { m.chromeLockHeld = false; },
    (m) => { m.measurementCompleted = false; },
    (m) => { m.competingSlotsBefore = 1; },
    (m) => { m.competingSlotsAfter = 1; },
    (m) => { m.bootErrorCount = 1; },
    (m) => { m.pageErrorCount = 1; },
    (m) => { m.postCpuMs = 1000; m.cpuDrift = 9; m.cpuRatio = 10; },
    (m) => { m.cpuDrift = 0.01; },
    (m) => { m.gpuRenderer = 'ANGLE (Google, SwiftShader WebGL, SwiftShader)'; m.isHardwareGpu = false; },
  ]) {
    const one = cloneJson(base);
    mutate(one.cleanWindow.metrics);
    // Keep the gpu block coherent so only the metrics wash is exercised.
    one.gpu.renderer = one.cleanWindow.metrics.gpuRenderer;
    one.gpu.isHardwareGpu = one.cleanWindow.metrics.isHardwareGpu;
    const oneRes = validateFinalFormPerfReport(one);
    assert.equal(oneRes.valid, false, JSON.stringify(one.cleanWindow.metrics));
    assert.equal(oneRes.windowValid, false);
    assert.ok(codesOf(oneRes).includes('clean-window-invalid'), JSON.stringify(oneRes.errors));
  }

  // A dirty window honestly claimed (windowValid=false everywhere) stays a
  // valid reference-only report: the numbers are kept, no claim is made.
  const honest = cloneJson(buildAbbaReports({ cleanWindowValid: false }).hardwareReport);
  honest.cleanWindow.metrics.chromeLockHeld = false;
  honest.cleanWindow.metrics.measurementCompleted = false;
  honest.cleanWindow.metrics.cpuDrift = 9;
  honest.cleanWindow.metrics.competingSlotsBefore = 5;
  honest.cleanWindow.metrics.bootErrorCount = 1;
  honest.cleanWindow.metrics.pageErrorCount = 2;
  honest.cleanWindow.metrics.gpuRenderer = 'ANGLE (Google, SwiftShader WebGL, SwiftShader)';
  honest.cleanWindow.metrics.isHardwareGpu = false;
  honest.cleanWindow.metrics.requireHardwareGpu = false;
  honest.gpu.renderer = honest.cleanWindow.metrics.gpuRenderer;
  honest.gpu.isHardwareGpu = false;
  honest.gpu.requireHardwareGpu = false;
  honest.cleanWindow.reasons = ['dirty window'];
  const honestRes = validateFinalFormPerfReport(honest);
  assert.equal(honestRes.valid, true, JSON.stringify(honestRes.errors));
  assert.equal(honestRes.windowValid, false);
  assert.equal(honestRes.perfClaim, false);
});

test('M93 constants mirror producer bounds (no relaxation surface)', () => {
  assert.equal(FINAL_FORM_PERF_SCHEMAS.sample, 'air-sample-runner/1');
  assert.equal(FINAL_FORM_PERF_SCHEMAS.hardwareMeasure, 'air-hardware-measure/1');
  assert.equal(FINAL_FORM_PERF_SCHEMAS.abbaDual, 'air-abba-dual/1');
  assert.equal(FINAL_FORM_PERF_SCHEMAS.finalFormGate, 'air-final-form-gate/1');
  assert.equal(FINAL_FORM_ABBA_MIN_PAIRS, 15);
  assert.equal(FINAL_FORM_ABBA_MAX_PAIRS, 1000);
  assert.equal(FINAL_FORM_ABBA_SETTLE_JITTER_CAP_MS, 50);
  assert.equal(FINAL_FORM_CPU_DRIFT_TOLERANCE, 0.15);
  assert.deepEqual([...FINAL_FORM_PERF_PHASE_FIELDS], [
    'frameMs', 'layoutMs', 'planMs', 'buildMs', 'glUploadMs', 'drawMs', 'backdropMs', 'wallToSettled',
  ]);
  assert.deepEqual([...FINAL_FORM_GATE_CHECK_IDS], [
    'config', 'sample', 'zero-dom', 'mode', 'diagnostics', 'render-runs', 'recall', 'pixel',
  ]);
  assert.ok(Object.isFrozen(FINAL_FORM_PERF_SCHEMAS));
  assert.ok(Object.isFrozen(FINAL_FORM_PERF_PHASE_FIELDS));
  assert.ok(Object.isFrozen(FINAL_FORM_GATE_CHECK_IDS));
});

test('M93 src/perf-gate stays browser-safe with the new validator (no node:, no process, LF)', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const srcDir = path.resolve(here, '..', '..', 'src', 'perf-gate');
  const files = fs.readdirSync(srcDir).filter((f) => f.endsWith('.mjs'));
  assert.ok(files.includes('final-form-report-validator.mjs'));
  for (const file of files) {
    const raw = fs.readFileSync(path.join(srcDir, file), 'utf8');
    assert.ok(!raw.includes('\r'), `${file} must be pure LF`);
    assert.doesNotMatch(raw, /from\s+['"]node:/, `${file} must not import node:`);
    assert.doesNotMatch(raw, /\bprocess\b/, `${file} must not reference process`);
    assert.doesNotMatch(raw, /\beval\s*\(/);
    assert.doesNotMatch(raw, /new\s+Function\b/);
    assert.doesNotMatch(raw, /\bwindow\s*\./);
    assert.doesNotMatch(raw, /\bdocument\s*\./);
  }
});
