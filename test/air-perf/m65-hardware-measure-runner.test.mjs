import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  HARDWARE_MEASURE_REPORT_SCHEMA,
  HARDWARE_MEASURE_INPUT_KEYS,
  HARDWARE_MEASURE_DEP_KEYS,
  snapshotWindowMeta,
  evaluateCleanWindowMetadata,
  runHardwareMeasurement,
} from '../../tools/air-perf/hardware-measure-runner.mjs';
import {
  HARDWARE_MEASURE_CLI_EXIT,
  HardwareMeasureCliArgumentError,
  isReportsPath,
  resolveHardwareMeasureOutPath,
  parseHardwareMeasureArgs,
  formatHardwareMeasureUsage,
  main,
} from '../../tools/air-perf/run-hardware-measure.mjs';
import {
  ABBA_DEFAULT_SEED,
  ABBA_MIN_PAIRS,
} from '../../tools/air-perf/abba-runner.mjs';
import { createSampleRunnerExecuteRun } from '../../tools/air-perf/abba-sample-executor.mjs';

// No browser is launched anywhere in this file: executeRun / runSampleFn are
// injected mocks, and plan-only mode never imports the sample runner.

const HARDWARE_RENDERER = 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)';
const SOFTWARE_RENDERER = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)';

function validWindowMeta(overrides = {}) {
  return {
    chromeLockHeld: true,
    measurementCompleted: true,
    preCpuMs: 100,
    postCpuMs: 105,
    competingSlotsBefore: 0,
    competingSlotsAfter: 0,
    gpuRenderer: HARDWARE_RENDERER,
    bootErrors: [],
    pageErrors: [],
    // Raw metadata extras that must survive verbatim in the report.
    chromeVersion: '140.0.7339.16',
    startedAt: '2026-12-29T00:00:00.000Z',
    loadAvgMaxPct: 12.5,
    lock: { owner: 'air-perf', lockPath: 'X:/tmp/.team/chrome.lock' },
    ...overrides,
  };
}

function defaultTimings() {
  return {
    orig: { frameMs: 10, layoutMs: 2, layoutRan: true, buildMs: 0, glUploadMs: 0.5, drawMs: 4, planMs: null },
    air: { frameMs: 20, layoutMs: 3, layoutRan: true, buildMs: 3, glUploadMs: 0.25, uploadMs: 0.25, drawMs: 5, backdropMs: null },
  };
}

function makeMockDriver({ timingsByArm = defaultTimings(), throwOnRunIndex = -1, timingsForRun = null } = {}) {
  const calls = [];
  const executeRun = async ({ run, arm, runIndex }) => {
    calls.push({ runIndex, arm, pairIndex: run.pairIndex, positionInBlock: run.positionInBlock, settleJitterMs: run.settleJitterMs });
    if (runIndex === throwOnRunIndex) throw new Error('mock executor boom');
    if (typeof timingsForRun === 'function') return timingsForRun({ run, arm, runIndex });
    const base = timingsByArm && timingsByArm[arm] ? timingsByArm[arm] : { frameMs: 10 };
    return { timings: { ...base } };
  };
  return { executeRun, calls };
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm65-hw-measure-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

function makeIo() {
  const out = [];
  const err = [];
  return {
    deps: { stdout: (line) => out.push(String(line)), stderr: (line) => err.push(String(line)) },
    out,
    err,
  };
}

function writeJsonFile(dir, name, obj) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(obj), 'utf8');
  return file;
}

function passingSampleResult(options) {
  const isOrig = String(options.gameId || '').includes('orig');
  return {
    exitCode: 0,
    report: {
      schema: 'air-sample-runner/1',
      pass: true,
      windowValid: false,
      perfClaim: false,
      timings: {
        frameMs: isOrig ? 10 : 20,
        layoutMs: 2,
        layoutRan: true,
        planMs: null,
        buildMs: 3,
        glUploadMs: 0.5,
        drawMs: 4,
        backdropMs: isOrig ? null : 5,
        wallToSettled: 800,
      },
    },
  };
}

test('M65 snapshotWindowMeta: plain JSON data is deep-cloned; malformed metadata is recorded as problems', () => {
  const raw = validWindowMeta();
  const snap = snapshotWindowMeta(raw);
  assert.equal(snap.provided, true);
  assert.deepEqual(snap.problems, []);
  assert.deepEqual(snap.value, raw);
  assert.notEqual(snap.value, raw);
  assert.notEqual(snap.value.lock, raw.lock);
  // Mutating the caller's object after the snapshot must not change it.
  raw.preCpuMs = 999;
  raw.lock.owner = 'hacked';
  assert.equal(snap.value.preCpuMs, 100);
  assert.equal(snap.value.lock.owner, 'air-perf');

  // Absent/null metadata is not an error: provided=false, honest null.
  assert.deepEqual(snapshotWindowMeta(undefined), { provided: false, value: null, problems: [] });
  assert.deepEqual(snapshotWindowMeta(null), { provided: false, value: null, problems: [] });

  // Non-plain roots fail closed.
  for (const bad of [[1, 2], 'str', 42, new Date(), new Map()]) {
    const res = snapshotWindowMeta(bad);
    assert.equal(res.provided, true);
    assert.equal(res.value, null);
    assert.ok(res.problems.length >= 1, JSON.stringify(bad));
  }

  // Non-finite numbers become null with a problem (JSON-safe honest null).
  const nanSnap = snapshotWindowMeta(validWindowMeta({ preCpuMs: NaN, extraInf: Infinity }));
  assert.equal(nanSnap.value.preCpuMs, null);
  assert.equal(nanSnap.value.extraInf, null);
  assert.ok(nanSnap.problems.some((p) => p.includes('non-finite number')));

  // Nested non-plain values, functions, undefined, sparse arrays, cycles, symbols.
  const nestedBad = validWindowMeta({ nestedDate: new Date(), fn: () => 1, undef: undefined });
  const nestedSnap = snapshotWindowMeta(nestedBad);
  assert.equal(nestedSnap.value.nestedDate, null);
  assert.equal(nestedSnap.value.fn, null);
  assert.equal(nestedSnap.value.undef, null);
  assert.ok(nestedSnap.problems.length >= 3);

  const sparse = [1, , 3];
  const sparseSnap = snapshotWindowMeta({ chromeLockHeld: true, arr: sparse });
  assert.deepEqual(sparseSnap.value.arr, [1, null, 3]);
  assert.ok(sparseSnap.problems.some((p) => p.includes('sparse')));

  const cyclic = validWindowMeta();
  cyclic.self = cyclic;
  const cyclicSnap = snapshotWindowMeta(cyclic);
  assert.equal(cyclicSnap.value.self, null);
  assert.ok(cyclicSnap.problems.some((p) => p.includes('cycle')));

  const sym = validWindowMeta();
  sym[Symbol('secret')] = 1;
  const symSnap = snapshotWindowMeta(sym);
  assert.ok(symSnap.problems.some((p) => p.includes('symbol')));

  // Accessors are skipped WITHOUT invoking the getter.
  let getterInvoked = false;
  const acc = validWindowMeta();
  Object.defineProperty(acc, 'lazy', {
    enumerable: true,
    get() {
      getterInvoked = true;
      return 'nope';
    },
  });
  const accSnap = snapshotWindowMeta(acc);
  assert.equal(getterInvoked, false, 'getters must never be invoked');
  assert.equal(accSnap.problems.some((p) => p.includes('accessor')), true);
  assert.equal(Object.prototype.hasOwnProperty.call(accSnap.value, 'lazy'), false);

  // Depth cap fails closed instead of recursing without bound.
  let deep = { leaf: true };
  for (let i = 0; i < 40; i += 1) deep = { child: deep };
  const deepSnap = snapshotWindowMeta({ chromeLockHeld: true, deep });
  assert.ok(deepSnap.problems.some((p) => p.includes('max metadata depth')));
});

test('M65 evaluateCleanWindowMetadata: valid hardware metadata passes; each protocol failure fails closed with reasons', () => {
  const valid = evaluateCleanWindowMetadata(validWindowMeta(), {});
  assert.equal(valid.provided, true);
  assert.equal(valid.windowValid, true, valid.reasons.join('; '));
  assert.deepEqual(valid.problems, []);
  assert.deepEqual(valid.reasons, []);
  assert.equal(valid.metrics.chromeLockHeld, true);
  assert.equal(valid.metrics.preCpuMs, 100);
  assert.equal(valid.metrics.postCpuMs, 105);
  assert.equal(valid.metrics.gpuRenderer, HARDWARE_RENDERER);
  assert.equal(valid.metrics.isHardwareGpu, true);
  assert.equal(valid.metrics.competingSlotsBefore, 0);
  assert.equal(valid.metrics.competingSlotsAfter, 0);

  // Missing metadata: every required field fails closed with reasons, values stay null.
  const missing = evaluateCleanWindowMetadata(null, {});
  assert.equal(missing.provided, false);
  assert.equal(missing.windowValid, false);
  assert.ok(missing.reasons.some((r) => r.includes('preCpuMs')));
  assert.ok(missing.reasons.some((r) => r.includes('postCpuMs')));
  assert.ok(missing.reasons.some((r) => r.includes('gpuRenderer')));
  assert.equal(missing.snapshot, null);

  // Software GPU refused by default, allowed only when explicitly opted out.
  const software = evaluateCleanWindowMetadata(validWindowMeta({ gpuRenderer: SOFTWARE_RENDERER }), {});
  assert.equal(software.windowValid, false);
  assert.ok(software.reasons.some((r) => r.includes('gpuRenderer')));
  assert.equal(software.metrics.isHardwareGpu, false);
  const softwareAllowed = evaluateCleanWindowMetadata(
    validWindowMeta({ gpuRenderer: SOFTWARE_RENDERER }),
    { requireHardwareGpu: false },
  );
  assert.equal(softwareAllowed.windowValid, true, softwareAllowed.reasons.join('; '));
  assert.equal(softwareAllowed.metrics.isHardwareGpu, false);

  // CPU drift > default 0.15 fails; a caller tolerance override only applies when supplied.
  const drifted = { preCpuMs: 100, postCpuMs: 200 };
  assert.equal(evaluateCleanWindowMetadata(validWindowMeta(drifted), {}).windowValid, false);
  assert.equal(evaluateCleanWindowMetadata(validWindowMeta(drifted), {}).windowValid, false);
  assert.ok(evaluateCleanWindowMetadata(validWindowMeta(drifted), {}).reasons.some((r) => r.includes('CPU calibration drift')));
  assert.equal(evaluateCleanWindowMetadata(validWindowMeta(drifted), { cpuDriftTolerance: 1.5 }).windowValid, true);
  assert.equal(evaluateCleanWindowMetadata(validWindowMeta(drifted), { cpuDriftTolerance: 0.5 }).windowValid, false);
  assert.equal(evaluateCleanWindowMetadata(validWindowMeta({ postCpuMs: 300 }), { cpuDriftTolerance: 2 }).windowValid, true);

  // Individual protocol failures.
  const cases = [
    [{ chromeLockHeld: false }, 'chromeLockHeld'],
    [{ chromeLockHeld: 'yes' }, 'chromeLockHeld'],
    [{ measurementCompleted: false }, 'measurementCompleted'],
    [{ competingSlotsBefore: 1 }, 'competingSlotsBefore'],
    [{ competingSlotsAfter: 2 }, 'competingSlotsAfter'],
    [{ pageErrors: ['boom'] }, 'pageErrors'],
    [{ bootErrors: ['launch failed'] }, 'bootErrors'],
    [{ pageErrors: 'not-array' }, 'pageErrors'],
    [{ preCpuMs: null }, 'preCpuMs'],
    [{ postCpuMs: 0 }, 'postCpuMs'],
    [{ prePageCpuMs: 100, postPageCpuMs: 300 }, 'page CPU calibration drift'],
  ];
  for (const [override, needle] of cases) {
    const res = evaluateCleanWindowMetadata(validWindowMeta(override), {});
    assert.equal(res.windowValid, false, JSON.stringify(override));
    assert.ok(res.reasons.some((r) => r.includes(needle)), `${needle} not in ${res.reasons.join('; ')}`);
  }

  // Malformed metadata fails closed even when the remaining gate fields are valid.
  const malformed = evaluateCleanWindowMetadata(validWindowMeta({ extraBad: NaN }), {});
  assert.equal(malformed.windowValid, false);
  assert.ok(malformed.problems.some((p) => p.includes('non-finite')));
  assert.ok(malformed.reasons.some((r) => r.includes('malformed')));
  assert.equal(malformed.snapshot.extraBad, null);
  // Malformed metadata does not leak getter calls.
  const acc = validWindowMeta();
  Object.defineProperty(acc, 'oops', { enumerable: true, get() { throw new Error('must not run'); } });
  assert.doesNotThrow(() => evaluateCleanWindowMetadata(acc, {}));
  assert.equal(evaluateCleanWindowMetadata(acc, {}).windowValid, false);
});

test('M65 runHardwareMeasurement happy path: ABBA schedule executed, clean window propagated, honest nulls, raw metadata preserved', async () => {
  const driver = makeMockDriver();
  const meta = validWindowMeta();
  const nowMs = Date.UTC(2026, 11, 29, 1, 2, 3);
  const report = await runHardwareMeasurement(
    { arms: ['orig', 'air'], pairs: 15, seed: 42, windowMeta: meta },
    { executeRun: driver.executeRun, sleep: async () => {}, now: () => nowMs },
  );

  assert.equal(report.schema, HARDWARE_MEASURE_REPORT_SCHEMA);
  assert.equal(report.tool, 'air-hardware-measure');
  assert.equal(report.mode, 'executed');
  assert.equal(report.valid, true);
  assert.equal(report.windowValid, true);
  assert.equal(report.cleanWindowClaimed, true);
  assert.equal(report.formalGate, false);
  assert.match(report.formalGateNote, /formalGate=false/);
  assert.equal(report.generatedAt, new Date(nowMs).toISOString());
  assert.deepEqual(report.arms, ['orig', 'air']);
  assert.equal(report.pairs, 15);
  assert.equal(report.seed, 42);
  assert.equal(report.plannedCount, 60);
  assert.equal(report.executedCount, 60);
  assert.equal(report.measuredPhaseSamples, 300, '5 measured phases per run x 60 runs');
  assert.deepEqual(report.reasons, []);
  assert.deepEqual(report.cleanWindow, {
    provided: true,
    windowValid: true,
    reasons: [],
    metrics: report.cleanWindow.metrics,
  });
  assert.equal(report.cleanWindow.metrics.preCpuMs, 100);
  assert.equal(report.cleanWindow.metrics.postCpuMs, 105);
  assert.equal(report.gpu.renderer, HARDWARE_RENDERER);
  assert.equal(report.gpu.isHardwareGpu, true);
  assert.equal(report.gpu.requireHardwareGpu, true);
  assert.deepEqual(report.windowMeta, meta, 'raw window metadata must be preserved verbatim');
  assert.deepEqual(report.windowMetaProblems, []);

  // Driver saw the exact M30 schedule order: A B B A per pair, 30 runs per arm.
  assert.equal(driver.calls.length, 60);
  assert.deepEqual(driver.calls.slice(0, 4).map((c) => c.arm), ['orig', 'air', 'air', 'orig']);
  assert.deepEqual(driver.calls.slice(0, 4).map((c) => c.runIndex), [0, 1, 2, 3]);
  assert.deepEqual(driver.calls.slice(0, 4).map((c) => c.positionInBlock), [0, 1, 2, 3]);
  assert.deepEqual(driver.calls.slice(0, 4).map((c) => c.pairIndex), [0, 0, 0, 0]);
  assert.equal(driver.calls.filter((c) => c.arm === 'orig').length, 30);
  assert.equal(driver.calls.filter((c) => c.arm === 'air').length, 30);
  assert.equal(report.schedule.valid, true);
  assert.equal(report.executedRuns.length, 60);

  const comparison = report.comparison;
  assert.equal(comparison.valid, true);
  assert.equal(comparison.windowValid, true);
  assert.equal(comparison.formalGate, false);
  assert.equal(comparison.aArm, 'orig');
  assert.equal(comparison.bArm, 'air');
  assert.equal(comparison.aRounds, 30);
  assert.equal(comparison.bRounds, 30);
  assert.equal(comparison.pairedRounds, 30);
  assert.equal(comparison.minPairs, 15);
  assert.equal(comparison.phases.frameMs.orig.p50, 10);
  assert.equal(comparison.phases.frameMs.air.p50, 20);
  assert.equal(comparison.phases.layoutMs.orig.p50, 2);
  assert.equal(comparison.phases.layoutMs.air.p50, 3);
  // Measured 0 survives verbatim.
  assert.equal(comparison.phases.buildMs.orig.p50, 0);
  assert.equal(comparison.phases.buildMs.orig.n, 30);
  // Honest nulls: planMs (null) and backdropMs (absent/null) keep n=0 / p50 null.
  assert.equal(comparison.phases.planMs.orig.n, 0);
  assert.equal(comparison.phases.planMs.orig.p50, null);
  assert.equal(comparison.phases.planMs.air.n, 0);
  assert.equal(comparison.phases.planMs.air.p50, null);
  assert.equal(comparison.phases.backdropMs.orig.n, 0);
  assert.equal(comparison.phases.backdropMs.orig.p50, null);
  assert.equal(comparison.phases.backdropMs.air.n, 0);
  assert.equal(comparison.phases.backdropMs.air.p50, null);
  assert.equal(comparison.phases.wallToSettled.orig.n, 0);
  assert.deepEqual(report.unmeasuredPhases, ['planMs', 'backdropMs', 'wallToSettled']);

  // Report is deep-frozen: mutation attempts throw in strict mode.
  assert.equal(Object.isFrozen(report), true);
  assert.equal(Object.isFrozen(report.comparison), true);
  assert.equal(Object.isFrozen(report.windowMeta), true);
  assert.throws(() => { report.valid = false; }, TypeError);
});

test('M65 runHardwareMeasurement fails closed on invalid arms/bounds/unknown keys/accessors without calling the driver', async () => {
  const badInputs = [
    { arms: ['orig', 'orig'] },
    { arms: ['orig'] },
    { arms: ['orig', 'air', 'third'] },
    { arms: ['orig', ''] },
    { arms: ['orig', 3] },
    { arms: 'orig' },
    { pairs: 14 },
    { pairs: 1001 },
    { pairs: 15.5 },
    { pairs: '15' },
    { pairs: null },
    { seed: -1 },
    { seed: 0x100000000 },
    { seed: 1.5 },
    { seed: null },
    { bogus: 1 },
    { windowValid: true },
    { requireHardwareGpu: 'yes' },
    { cpuDriftTolerance: -1 },
    { cpuDriftTolerance: NaN },
    { cpuDriftTolerance: '0.1' },
    [1, 2],
    null,
  ];
  for (const input of badInputs) {
    let called = 0;
    const deps = { executeRun: async () => { called += 1; return { timings: { frameMs: 1 } }; }, sleep: async () => {} };
    const report = await runHardwareMeasurement(input, deps);
    const label = JSON.stringify(input);
    assert.equal(report.valid, false, label);
    assert.equal(report.windowValid, false, label);
    assert.equal(report.comparison, null, label);
    assert.equal(report.executedCount, 0, label);
    assert.equal(report.executedRuns.length, 0, label);
    assert.ok(report.reasons.length > 0, label);
    assert.equal(called, 0, `driver must not run for invalid input ${label}`);
  }

  // Accessor and symbol-keyed inputs are refused without invoking getters.
  let getterInvoked = false;
  const accessorInput = {};
  Object.defineProperty(accessorInput, 'arms', {
    enumerable: true,
    get() { getterInvoked = true; return ['orig', 'air']; },
  });
  let called = 0;
  const accReport = await runHardwareMeasurement(accessorInput, { executeRun: async () => { called += 1; return { timings: { frameMs: 1 } }; } });
  assert.equal(accReport.valid, false);
  assert.equal(getterInvoked, false);
  assert.equal(called, 0);

  const symInput = { arms: ['orig', 'air'] };
  symInput[Symbol('x')] = 1;
  const symReport = await runHardwareMeasurement(symInput, { executeRun: async () => { called += 1; return { timings: { frameMs: 1 } }; } });
  assert.equal(symReport.valid, false);
  assert.ok(symReport.reasons.some((r) => r.includes('symbol')));
  assert.equal(called, 0);

  // Defaults apply when omitted: 15 pairs, seed 1592594996, arms orig/air.
  const driver = makeMockDriver();
  const defaultsReport = await runHardwareMeasurement(
    { windowMeta: validWindowMeta() },
    { executeRun: driver.executeRun, sleep: async () => {} },
  );
  assert.equal(defaultsReport.valid, true);
  assert.equal(defaultsReport.windowValid, true);
  assert.deepEqual(defaultsReport.arms, ['orig', 'air']);
  assert.equal(defaultsReport.pairs, ABBA_MIN_PAIRS);
  assert.equal(defaultsReport.seed, ABBA_DEFAULT_SEED);
  assert.equal(defaultsReport.executedCount, ABBA_MIN_PAIRS * 4);
  assert.equal(HARDWARE_MEASURE_INPUT_KEYS.includes('windowValid'), false);
  assert.equal(HARDWARE_MEASURE_DEP_KEYS.includes('executeRun'), true);
});

test('M65 runHardwareMeasurement fails closed on invalid deps', async () => {
  const goodExecuteRun = async () => ({ timings: { frameMs: 1 } });
  const badDepCases = [
    {},
    { executeRun: 'nope' },
    { executeRun: goodExecuteRun, bogus: 1 },
    { executeRun: goodExecuteRun, sleep: 'nope' },
    { executeRun: goodExecuteRun, now: 123 },
    { executeRun: goodExecuteRun, extra: true },
    [1],
    null,
  ];
  for (const deps of badDepCases) {
    const report = await runHardwareMeasurement({ windowMeta: validWindowMeta() }, deps);
    const label = JSON.stringify(deps);
    assert.equal(report.valid, false, label);
    assert.equal(report.windowValid, false, label);
    assert.equal(report.comparison, null, label);
    assert.equal(report.executedCount, 0, label);
    assert.ok(report.reasons.length > 0, label);
  }
});

test('M65 runHardwareMeasurement: invalid clean-window metadata yields reference-only numbers with windowValid false and reasons', async () => {
  const scenarios = [
    { meta: undefined, needles: ['gpuRenderer', 'preCpuMs', 'window metadata not provided'] },
    { meta: validWindowMeta({ gpuRenderer: SOFTWARE_RENDERER }), needles: ['gpuRenderer'] },
    { meta: validWindowMeta({ preCpuMs: null }), needles: ['preCpuMs'] },
    { meta: validWindowMeta({ postCpuMs: 0 }), needles: ['postCpuMs'] },
    { meta: validWindowMeta({ postCpuMs: 200 }), needles: ['CPU calibration drift'] },
    { meta: validWindowMeta({ competingSlotsBefore: 1 }), needles: ['competingSlotsBefore'] },
    { meta: validWindowMeta({ competingSlotsAfter: 1 }), needles: ['competingSlotsAfter'] },
    { meta: validWindowMeta({ pageErrors: ['boom'] }), needles: ['pageErrors'] },
    { meta: validWindowMeta({ bootErrors: ['boot failed'] }), needles: ['bootErrors'] },
    { meta: validWindowMeta({ chromeLockHeld: false }), needles: ['chromeLockHeld'] },
    { meta: validWindowMeta({ measurementCompleted: false }), needles: ['measurementCompleted'] },
  ];
  for (const { meta, needles } of scenarios) {
    const driver = makeMockDriver();
    const report = await runHardwareMeasurement(
      { windowMeta: meta },
      { executeRun: driver.executeRun, sleep: async () => {} },
    );
    const label = JSON.stringify(meta);
    assert.equal(report.valid, true, label);
    assert.equal(report.windowValid, false, label);
    assert.equal(report.cleanWindowClaimed, false, label);
    assert.equal(report.formalGate, false, label);
    assert.equal(driver.calls.length, 60, label);
    // Numbers are retained reference-only; reducer never fabricates windowValid.
    assert.equal(report.comparison.valid, true, label);
    assert.equal(report.comparison.windowValid, false, label);
    assert.equal(report.comparison.formalGate, false, label);
    assert.equal(report.comparison.phases.frameMs.orig.p50, 10, label);
    assert.equal(report.comparison.phases.frameMs.air.p50, 20, label);
    const allReasons = `${report.reasons.join(' | ')} || ${report.cleanWindow ? report.cleanWindow.reasons.join(' | ') : ''}`;
    for (const needle of needles) {
      assert.ok(allReasons.includes(needle), `${needle} missing for ${label}: ${allReasons}`);
    }
    assert.ok(report.reasons.some((r) => r.includes('reference-only')), label);
  }

  // Caller cpuDriftTolerance override allows a drift the default tolerance rejects.
  const drifted = validWindowMeta({ preCpuMs: 100, postCpuMs: 200 });
  const strictDriver = makeMockDriver();
  const strict = await runHardwareMeasurement(
    { windowMeta: drifted },
    { executeRun: strictDriver.executeRun, sleep: async () => {} },
  );
  assert.equal(strict.windowValid, false);
  const looseDriver = makeMockDriver();
  const loose = await runHardwareMeasurement(
    { windowMeta: drifted, cpuDriftTolerance: 1.5 },
    { executeRun: looseDriver.executeRun, sleep: async () => {} },
  );
  assert.equal(loose.valid, true);
  assert.equal(loose.windowValid, true);

  // Explicit opt-out of the hardware GPU requirement accepts a software renderer.
  const swDriver = makeMockDriver();
  const sw = await runHardwareMeasurement(
    { windowMeta: validWindowMeta({ gpuRenderer: SOFTWARE_RENDERER }), requireHardwareGpu: false },
    { executeRun: swDriver.executeRun, sleep: async () => {} },
  );
  assert.equal(sw.valid, true);
  assert.equal(sw.windowValid, true);
  assert.equal(sw.gpu.isHardwareGpu, false);
  assert.equal(sw.gpu.requireHardwareGpu, false);

  // Malformed metadata (NaN field) fails closed with problems + honest null in snapshot.
  const nanDriver = makeMockDriver();
  const nan = await runHardwareMeasurement(
    { windowMeta: validWindowMeta({ preCpuMs: NaN }) },
    { executeRun: nanDriver.executeRun, sleep: async () => {} },
  );
  assert.equal(nan.valid, true);
  assert.equal(nan.windowValid, false);
  assert.equal(nan.gpu.renderer, HARDWARE_RENDERER);
  assert.equal(nan.windowMeta.preCpuMs, null);
  assert.ok(nan.windowMetaProblems.some((p) => p.includes('non-finite')));
  assert.ok(nan.cleanWindow.reasons.some((r) => r.includes('malformed')));
});

test('M65 runHardwareMeasurement: executor throws, malformed records and zero measured phases fail closed', async () => {
  // Throw mid-schedule: stops immediately, no partial comparison.
  const throwDriver = makeMockDriver({ throwOnRunIndex: 7 });
  const thrown = await runHardwareMeasurement(
    { windowMeta: validWindowMeta() },
    { executeRun: throwDriver.executeRun, sleep: async () => {} },
  );
  assert.equal(thrown.valid, false);
  assert.equal(thrown.windowValid, false);
  assert.equal(thrown.comparison, null);
  assert.equal(thrown.executedCount, 7);
  assert.equal(thrown.executedRuns.length, 7);
  assert.equal(throwDriver.calls.length, 8, 'execution stops on the first failing run');
  assert.ok(thrown.reasons.some((r) => r.includes('run 7') && r.includes('mock executor boom')));
  assert.equal(thrown.cleanWindow.windowValid, true);
  assert.deepEqual(thrown.windowMeta, validWindowMeta());

  // Malformed timings records fail closed.
  const malformedCases = [
    { timings: { frameMs: -5 } },
    { timings: { frameMs: NaN } },
    { timings: { frameMs: '10' } },
    { timings: { unknownPhase: 1 } },
    { timings: 'nope' },
    {},
    null,
  ];
  for (const badRecord of malformedCases) {
    const driver = makeMockDriver({ timingsForRun: () => badRecord });
    const report = await runHardwareMeasurement(
      { windowMeta: validWindowMeta() },
      { executeRun: driver.executeRun, sleep: async () => {} },
    );
    const label = JSON.stringify(badRecord);
    assert.equal(report.valid, false, label);
    assert.equal(report.windowValid, false, label);
    assert.equal(report.comparison, null, label);
    assert.equal(report.executedCount, 0, label);
    assert.equal(driver.calls.length, 1, `execution stops on the first malformed record ${label}`);
    assert.ok(report.reasons.length > 0, label);
  }

  // Zero measured phase samples across all runs fail closed (all-unmeasured is meaningless).
  for (const allUnmeasured of [
    { timings: null },
    { timings: { planMs: null, layoutRan: false } },
  ]) {
    const driver = makeMockDriver({ timingsForRun: () => allUnmeasured });
    const report = await runHardwareMeasurement(
      { windowMeta: validWindowMeta() },
      { executeRun: driver.executeRun, sleep: async () => {} },
    );
    assert.equal(report.valid, false, JSON.stringify(allUnmeasured));
    assert.equal(report.windowValid, false);
    assert.equal(report.comparison, null);
    assert.equal(report.executedCount, 60);
    assert.ok(report.reasons.some((r) => r.includes('zero measured phase samples')));
    assert.equal(report.measuredPhaseSamples, null);
  }
});

test('M65 runHardwareMeasurement: a forged sample report claiming windowValid=true is refused by the M47 adapter pipeline', async (t) => {
  const outDir = tmpDir(t);
  const sampleExecutor = createSampleRunnerExecuteRun(
    { outDir, baseOptions: { gameId: 'forged-game' } },
    {
      runSampleFn: async () => ({
        exitCode: 0,
        report: {
          schema: 'air-sample-runner/1',
          pass: true,
          windowValid: true,
          timings: { frameMs: 5 },
        },
      }),
    },
  );
  const report = await runHardwareMeasurement(
    { windowMeta: validWindowMeta() },
    { executeRun: sampleExecutor.executeRun, sleep: async () => {} },
  );
  assert.equal(report.valid, false);
  assert.equal(report.windowValid, false);
  assert.equal(report.comparison, null);
  assert.equal(report.executedCount, 0);
  assert.ok(report.reasons.some((r) => r.includes('run 0') && /windowValid|perfClaim|forged/i.test(r)));
});

test('M65 runHardwareMeasurement: caller input mutation during async execution cannot change the report', async () => {
  const driver = makeMockDriver();
  const input = { arms: ['orig', 'air'], pairs: 15, seed: 7, windowMeta: validWindowMeta() };
  const promise = runHardwareMeasurement(
    input,
    { executeRun: driver.executeRun, sleep: async () => {}, now: () => Date.UTC(2026, 0, 1) },
  );
  // Mutate the caller-owned objects right after the call returns (before awaiting).
  input.arms[0] = 'hacked';
  input.pairs = 999;
  input.seed = 1;
  input.windowMeta.preCpuMs = 999999;
  input.windowMeta.gpuRenderer = SOFTWARE_RENDERER;
  const report = await promise;
  assert.deepEqual(report.arms, ['orig', 'air']);
  assert.equal(report.pairs, 15);
  assert.equal(report.seed, 7);
  assert.equal(report.windowMeta.preCpuMs, 100);
  assert.equal(report.windowMeta.gpuRenderer, HARDWARE_RENDERER);
  assert.equal(report.valid, true);
  assert.equal(report.windowValid, true);
  assert.equal(report.comparison.aRounds, 30);
  assert.equal(report.comparison.bRounds, 30);
});

test('M65 CLI parseHardwareMeasureArgs: plan-only defaults, flags, bounds and --execute requirements fail closed', () => {
  const defaults = parseHardwareMeasureArgs([]);
  assert.equal(defaults.execute, false);
  assert.deepEqual([defaults.abbaA, defaults.abbaB], ['orig', 'air']);
  assert.equal(defaults.pairs, ABBA_MIN_PAIRS);
  assert.equal(defaults.seed, ABBA_DEFAULT_SEED);
  assert.equal(defaults.requireValidWindow, false);
  assert.equal(defaults.windowMetaPath, null);

  const custom = parseHardwareMeasureArgs([
    '--pairs', '20', '--seed', '42', '--abba-a', 'dom', '--abba-b', 'air1',
    '--window-meta', 'w.json', '--execute',
    '--arm-a-options', 'a.json', '--arm-b-options', 'b.json',
    '--require-valid-window',
  ]);
  assert.equal(custom.pairs, 20);
  assert.equal(custom.seed, 42);
  assert.deepEqual([custom.abbaA, custom.abbaB], ['dom', 'air1']);
  assert.equal(custom.windowMetaPath, 'w.json');
  assert.equal(custom.execute, true);
  assert.equal(custom.requireValidWindow, true);

  assert.throws(() => parseHardwareMeasureArgs(['--execute']), /both --arm-a-options/);
  assert.throws(() => parseHardwareMeasureArgs(['--execute', '--arm-a-options', 'a.json']), /both --arm-a-options/);
  assert.throws(() => parseHardwareMeasureArgs(['--execute', '--arm-b-options', 'b.json']), /both --arm-a-options/);
  assert.throws(() => parseHardwareMeasureArgs(['--arm-a-options', 'a.json']), /require --execute/);
  assert.throws(() => parseHardwareMeasureArgs(['--arm-b-options', 'b.json']), /require --execute/);
  assert.throws(() => parseHardwareMeasureArgs(['--window-meta', 'w.json']), /require --execute/);
  assert.throws(() => parseHardwareMeasureArgs(['--abba-a', 'same', '--abba-b', 'same']), /distinct arm labels/);
  assert.throws(() => parseHardwareMeasureArgs(['--pairs', '0']), /out of range/);
  assert.throws(() => parseHardwareMeasureArgs(['--pairs', '3']), /out of range/);
  assert.throws(() => parseHardwareMeasureArgs(['--pairs', '14']), /out of range/);
  assert.throws(() => parseHardwareMeasureArgs(['--pairs', '1001']), /out of range/);
  assert.throws(() => parseHardwareMeasureArgs(['--pairs', '1.5']), /expects an integer/);
  assert.throws(() => parseHardwareMeasureArgs(['--pairs', 'abc']), /expects an integer/);
  assert.throws(() => parseHardwareMeasureArgs(['--pairs']), /requires a non-empty value/);
  // --execute with out-of-range pairs refuses in argument parsing too.
  assert.throws(
    () => parseHardwareMeasureArgs(['--execute', '--pairs', '3', '--arm-a-options', 'a.json', '--arm-b-options', 'b.json']),
    /out of range/,
  );
  assert.throws(
    () => parseHardwareMeasureArgs(['--execute', '--pairs', '1001', '--arm-a-options', 'a.json', '--arm-b-options', 'b.json']),
    /out of range/,
  );
  assert.equal(parseHardwareMeasureArgs(['--pairs', '15']).pairs, ABBA_MIN_PAIRS);
  assert.equal(parseHardwareMeasureArgs(['--pairs', '1000']).pairs, 1000);
  assert.throws(() => parseHardwareMeasureArgs(['--seed', '-1']), /out of range/);
  assert.throws(() => parseHardwareMeasureArgs(['--seed', '4294967296']), /out of range/);
  assert.throws(() => parseHardwareMeasureArgs(['--nope']), /Unknown argument/);
  assert.throws(() => parseHardwareMeasureArgs(['--out', 'out/reports/x.json']), /reports/);
  assert.throws(() => parseHardwareMeasureArgs(['--out', 'out/REPORTS/x.json']), /reports/);
  assert.throws(() => parseHardwareMeasureArgs('nope'), /must be an array/);
  assert.equal(parseHardwareMeasureArgs(['--help']).help, true);
  assert.equal(new HardwareMeasureCliArgumentError('x').exitCode, 2);
});

test('M65 CLI out path resolution: defaults under out/air-perf/hardware-measure; reports/ refused case-insensitively', () => {
  const auditDir = path.join(os.tmpdir(), 'm65-audit-root');
  const def = resolveHardwareMeasureOutPath(null, Date.UTC(2027, 0, 2, 3, 4, 5), auditDir);
  assert.ok(def.startsWith(path.join(auditDir, 'out', 'air-perf', 'hardware-measure')));
  assert.ok(def.endsWith('.json'));
  assert.equal(
    resolveHardwareMeasureOutPath(path.join(os.tmpdir(), 'o', 'result.json')),
    path.join(os.tmpdir(), 'o', 'result.json'),
  );
  assert.equal(
    resolveHardwareMeasureOutPath(path.join(os.tmpdir(), 'o')),
    path.join(os.tmpdir(), 'o', 'hardware-measure-result.json'),
  );
  assert.throws(() => resolveHardwareMeasureOutPath(path.join(os.tmpdir(), 'reports', 'x.json')), /reports/);
  assert.throws(() => resolveHardwareMeasureOutPath(path.join(os.tmpdir(), 'out', 'Reports', 'x')), /reports/);
  assert.equal(isReportsPath(path.join('x', 'Reports', 'y.json')), true);
  assert.equal(isReportsPath(''), false);
  const usage = formatHardwareMeasureUsage();
  assert.match(usage, /plan-only/);
  assert.match(usage, /--execute/);
  assert.match(usage, /--window-meta/);
});

test('M65 CLI plan-only default: prints schedule, writes plan result, launches nothing', async (t) => {
  const dir = tmpDir(t);
  const outPath = path.join(dir, 'plan.json');
  const { deps, out, err } = makeIo();
  let sampled = 0;
  const code = await main(['--out', outPath], {
    ...deps,
    nowImpl: () => Date.UTC(2026, 11, 29, 0, 0, 0),
    runSampleFn: async () => { sampled += 1; return passingSampleResult({}); },
  });
  assert.equal(code, HARDWARE_MEASURE_CLI_EXIT.OK, err.join('\n'));
  assert.equal(sampled, 0, 'plan-only mode must not execute any arm');
  const result = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  assert.equal(result.schema, HARDWARE_MEASURE_REPORT_SCHEMA);
  assert.equal(result.mode, 'plan-only');
  assert.equal(result.executed, false);
  assert.equal(result.valid, true);
  assert.equal(result.windowValid, false);
  assert.equal(result.cleanWindowClaimed, false);
  assert.equal(result.formalGate, false);
  assert.equal(result.generatedAt, new Date(Date.UTC(2026, 11, 29, 0, 0, 0)).toISOString());
  assert.equal(result.comparison, null);
  assert.equal(result.cleanWindow, null);
  assert.equal(result.windowMeta, null);
  assert.equal(result.plannedCount, ABBA_MIN_PAIRS * 4);
  assert.equal(result.schedule.valid, true);
  assert.deepEqual(result.schedule.runs.slice(0, 4).map((r) => r.arm), ['orig', 'air', 'air', 'orig']);
  assert.equal(result.runsOutDir, path.join(dir, 'runs'));
  assert.ok(result.reasons.some((r) => r.includes('plan-only')));
  assert.ok(out.some((l) => l.includes('plan-only')));
  assert.deepEqual(err, []);

  // --require-valid-window fails a plan-only run (plan is never windowValid).
  const io2 = makeIo();
  const code2 = await main(['--out', path.join(dir, 'plan-req.json'), '--require-valid-window'], io2.deps);
  assert.equal(code2, HARDWARE_MEASURE_CLI_EXIT.INVALID_RESULT);
});

test('M65 CLI pairs outside the ABBA bounds [15, 1000] refuse (exit 2, no write) in both plan-only and --execute mode', async (t) => {
  const dir = tmpDir(t);
  const fileA = writeJsonFile(dir, 'a.json', { gameId: 'orig-game' });
  const fileB = writeJsonFile(dir, 'b.json', { gameId: 'air-game' });
  const windowFile = writeJsonFile(dir, 'window.json', validWindowMeta());
  let sampled = 0;
  const runSampleFn = async () => { sampled += 1; return passingSampleResult({}); };

  for (const pairs of ['3', '1001']) {
    // Plan-only: refused before any schedule is built or written.
    const planOut = path.join(dir, `plan-too-${pairs}.json`);
    const ioPlan = makeIo();
    const planCode = await main(
      ['--pairs', pairs, '--out', planOut],
      { ...ioPlan.deps, runSampleFn },
    );
    assert.equal(planCode, HARDWARE_MEASURE_CLI_EXIT.INVALID_ARGUMENTS, pairs);
    assert.equal(fs.existsSync(planOut), false, pairs);
    assert.ok(ioPlan.err.some((l) => l.includes('out of range')), `${pairs}: ${ioPlan.err.join('; ')}`);

    // Execute mode: refused during argument parsing, before executor
    // construction or any arm run; no report is written (never mode:'executed').
    const execOut = path.join(dir, `exec-too-${pairs}.json`);
    const ioExec = makeIo();
    const execCode = await main(
      [
        '--execute', '--pairs', pairs,
        '--arm-a-options', fileA, '--arm-b-options', fileB,
        '--window-meta', windowFile, '--out', execOut,
      ],
      { ...ioExec.deps, runSampleFn, sleep: async () => {} },
    );
    assert.equal(execCode, HARDWARE_MEASURE_CLI_EXIT.INVALID_ARGUMENTS, pairs);
    assert.equal(fs.existsSync(execOut), false, pairs);
    assert.ok(ioExec.err.some((l) => l.includes('out of range')), `${pairs}: ${ioExec.err.join('; ')}`);
  }
  assert.equal(sampled, 0, 'out-of-range pairs must not execute any arm');
});

test('M65 CLI --execute with mock runSample + window meta: clean window propagated, comparison reduced, evidence recorded', async (t) => {
  const dir = tmpDir(t);
  const fileA = writeJsonFile(dir, 'orig.json', { gameId: 'orig-game', timeoutMs: 5000 });
  const fileB = writeJsonFile(dir, 'air.json', { gameId: 'air-game', timeoutMs: 5000 });
  const windowFile = writeJsonFile(dir, 'window.json', validWindowMeta());
  const seen = [];
  const runSampleFn = async (options) => {
    seen.push({ ...options });
    return passingSampleResult(options);
  };

  const outPath = path.join(dir, 'executed.json');
  const io = makeIo();
  const code = await main(
    [
      '--execute', '--arm-a-options', fileA, '--arm-b-options', fileB,
      '--window-meta', windowFile, '--out', outPath, '--require-valid-window',
    ],
    { ...io.deps, runSampleFn, sleep: async () => {}, nowImpl: () => Date.UTC(2026, 11, 29) },
  );
  assert.equal(code, HARDWARE_MEASURE_CLI_EXIT.OK, io.err.join('\n'));
  assert.equal(seen.length, ABBA_MIN_PAIRS * 4);
  assert.ok(seen[0].reportPath.endsWith(path.join('runs', 'run-0000-orig', 'report.json')));
  assert.ok(seen[1].reportPath.endsWith(path.join('runs', 'run-0001-air', 'report.json')));
  assert.equal(new Set(seen.map((s) => s.reportPath)).size, seen.length, 'per-run paths must be unique');
  assert.equal(seen[0].gameId, 'orig-game');
  assert.equal(seen[1].gameId, 'air-game');

  const result = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  assert.equal(result.schema, HARDWARE_MEASURE_REPORT_SCHEMA);
  assert.equal(result.mode, 'executed');
  assert.equal(result.executed, true);
  assert.equal(result.valid, true);
  assert.equal(result.windowValid, true);
  assert.equal(result.cleanWindowClaimed, true);
  assert.equal(result.formalGate, false);
  assert.equal(result.executedCount, ABBA_MIN_PAIRS * 4);
  assert.equal(result.comparison.valid, true);
  assert.equal(result.comparison.windowValid, true);
  assert.equal(result.comparison.formalGate, false);
  assert.equal(result.comparison.phases.frameMs.orig.p50, 10);
  assert.equal(result.comparison.phases.frameMs.air.p50, 20);
  assert.equal(result.comparison.phases.planMs.orig.n, 0);
  assert.equal(result.comparison.phases.planMs.orig.p50, null);
  assert.equal(result.comparison.phases.backdropMs.orig.n, 0);
  assert.equal(result.comparison.phases.backdropMs.orig.p50, null);
  assert.equal(result.comparison.phases.backdropMs.air.p50, 5);
  assert.deepEqual(result.unmeasuredPhases, ['planMs']);
  assert.equal(result.gpu.renderer, HARDWARE_RENDERER);
  assert.equal(result.gpu.isHardwareGpu, true);
  assert.equal(result.windowMeta.chromeVersion, '140.0.7339.16');
  assert.deepEqual(result.windowMetaProblems, []);
  assert.equal(result.runsOutDir, path.join(dir, 'runs'));
  assert.equal(result.evidence.armA.length, 30);
  assert.equal(result.evidence.armB.length, 30);
  assert.equal(result.evidence.dispatched.length, 60);
  assert.equal(result.evidence.armA[0].pass, true);
  assert.ok(io.out.some((l) => l.includes('valid=true') && l.includes('windowValid=true')));
});

test('M65 CLI --execute without --window-meta is reference-only; software GPU metadata fails the window', async (t) => {
  const dir = tmpDir(t);
  const fileA = writeJsonFile(dir, 'a.json', { gameId: 'orig-game' });
  const fileB = writeJsonFile(dir, 'b.json', { gameId: 'air-game' });
  const runSampleFn = async (options) => passingSampleResult(options);
  const baseDeps = { runSampleFn, sleep: async () => {} };

  // No --window-meta: numbers valid, windowValid false, exit 0 without require.
  const outNoMeta = path.join(dir, 'no-meta.json');
  const io1 = makeIo();
  const code1 = await main(
    ['--execute', '--arm-a-options', fileA, '--arm-b-options', fileB, '--out', outNoMeta],
    { ...io1.deps, ...baseDeps },
  );
  assert.equal(code1, HARDWARE_MEASURE_CLI_EXIT.OK, io1.err.join('\n'));
  const noMeta = JSON.parse(fs.readFileSync(outNoMeta, 'utf8'));
  assert.equal(noMeta.valid, true);
  assert.equal(noMeta.windowValid, false);
  assert.equal(noMeta.cleanWindowClaimed, false);
  assert.equal(noMeta.windowMeta, null);
  assert.equal(noMeta.comparison.valid, true);
  assert.equal(noMeta.comparison.windowValid, false);
  assert.equal(noMeta.comparison.phases.frameMs.orig.p50, 10);
  assert.ok(noMeta.reasons.some((r) => r.includes('reference-only')));
  assert.ok(noMeta.reasons.some((r) => r.includes('window metadata not provided')));
  assert.equal(noMeta.cleanWindow.provided, false);

  // --require-valid-window without metadata: executed but exit 1.
  const io2 = makeIo();
  const code2 = await main(
    ['--execute', '--arm-a-options', fileA, '--arm-b-options', fileB, '--out', path.join(dir, 'no-meta-req.json'), '--require-valid-window'],
    { ...io2.deps, ...baseDeps },
  );
  assert.equal(code2, HARDWARE_MEASURE_CLI_EXIT.INVALID_RESULT);

  // Software GPU metadata: windowValid false with GPU reason, exit 1 with require.
  const swWindow = writeJsonFile(dir, 'sw-window.json', validWindowMeta({ gpuRenderer: SOFTWARE_RENDERER }));
  const outSw = path.join(dir, 'sw.json');
  const io3 = makeIo();
  const code3 = await main(
    ['--execute', '--arm-a-options', fileA, '--arm-b-options', fileB, '--window-meta', swWindow, '--out', outSw, '--require-valid-window'],
    { ...io3.deps, ...baseDeps },
  );
  assert.equal(code3, HARDWARE_MEASURE_CLI_EXIT.INVALID_RESULT);
  const sw = JSON.parse(fs.readFileSync(outSw, 'utf8'));
  assert.equal(sw.valid, true);
  assert.equal(sw.windowValid, false);
  assert.equal(sw.gpu.isHardwareGpu, false);
  assert.ok(sw.reasons.some((r) => r.includes('gpuRenderer')));
});

test('M65 CLI --execute refuses bad arm/window files and refused configs before any run (exit 2)', async (t) => {
  const dir = tmpDir(t);
  const goodA = writeJsonFile(dir, 'good-a.json', { gameId: 'orig-game' });
  const goodB = writeJsonFile(dir, 'good-b.json', { gameId: 'air-game' });
  const goodWindow = writeJsonFile(dir, 'good-window.json', validWindowMeta());
  const badJson = path.join(dir, 'bad.json');
  fs.writeFileSync(badJson, '{not json', 'utf8');
  const arrayJson = path.join(dir, 'array.json');
  fs.writeFileSync(arrayJson, '[1,2]', 'utf8');
  const refusedArm = writeJsonFile(dir, 'evil.json', { reportPath: '/tmp/evil.json' });
  let sampled = 0;
  const runSampleFn = async () => { sampled += 1; return passingSampleResult({}); };
  let counter = 0;
  const attempt = async (argvExtra) => {
    counter += 1;
    const outPath = path.join(dir, `out-${counter}.json`);
    const io = makeIo();
    const code = await main(
      [...argvExtra, '--out', outPath],
      { ...io.deps, runSampleFn, sleep: async () => {} },
    );
    return { code, errText: io.err.join('\n'), outPath };
  };

  // Plan-mode refusals.
  assert.equal((await attempt(['--bogus'])).code, HARDWARE_MEASURE_CLI_EXIT.INVALID_ARGUMENTS);
  const ioReports = makeIo();
  const reportsPath = path.join(dir, 'reports', 'x.json');
  assert.equal(
    await main(['--out', reportsPath], { ...ioReports.deps, runSampleFn, sleep: async () => {} }),
    HARDWARE_MEASURE_CLI_EXIT.INVALID_ARGUMENTS,
  );
  assert.equal(fs.existsSync(reportsPath), false);
  assert.equal((await attempt(['--window-meta', goodWindow])).code, HARDWARE_MEASURE_CLI_EXIT.INVALID_ARGUMENTS);
  assert.equal((await attempt(['--execute'])).code, HARDWARE_MEASURE_CLI_EXIT.INVALID_ARGUMENTS);
  assert.equal((await attempt(['--execute', '--arm-a-options', goodA])).code, HARDWARE_MEASURE_CLI_EXIT.INVALID_ARGUMENTS);

  // Bad JSON / shape / refused keys.
  for (const extra of [
    ['--execute', '--arm-a-options', path.join(dir, 'missing.json'), '--arm-b-options', goodB, '--window-meta', goodWindow],
    ['--execute', '--arm-a-options', badJson, '--arm-b-options', goodB, '--window-meta', goodWindow],
    ['--execute', '--arm-a-options', arrayJson, '--arm-b-options', goodB, '--window-meta', goodWindow],
    ['--execute', '--arm-a-options', refusedArm, '--arm-b-options', goodB, '--window-meta', goodWindow],
    ['--execute', '--arm-a-options', goodA, '--arm-b-options', goodB, '--window-meta', path.join(dir, 'missing-window.json')],
    ['--execute', '--arm-a-options', goodA, '--arm-b-options', goodB, '--window-meta', badJson],
    ['--execute', '--arm-a-options', goodA, '--arm-b-options', goodB, '--window-meta', arrayJson],
  ]) {
    const res = await attempt(extra);
    assert.equal(res.code, HARDWARE_MEASURE_CLI_EXIT.INVALID_ARGUMENTS, JSON.stringify(extra));
    assert.equal(fs.existsSync(res.outPath), false, JSON.stringify(extra));
  }
  assert.equal(sampled, 0, 'refused configurations must not execute any arm');

  // Non-function injected deps refuse with exit 2.
  assert.equal(
    await main([], { stdout: 'nope', stderr: () => {} }),
    HARDWARE_MEASURE_CLI_EXIT.INVALID_ARGUMENTS,
  );
  for (const badDep of [{ runSampleFn: 'nope' }, { importModuleFn: 'nope' }, { runMeasurement: 'nope' }]) {
    const io = makeIo();
    const code = await main([], { ...io.deps, ...badDep });
    assert.equal(code, HARDWARE_MEASURE_CLI_EXIT.INVALID_ARGUMENTS, JSON.stringify(badDep));
  }
  const ioHelp = makeIo();
  assert.equal(await main(['--help'], ioHelp.deps), HARDWARE_MEASURE_CLI_EXIT.OK);
  assert.ok(ioHelp.out.some((l) => l.includes('Usage:')));
});

test('M65 CLI --execute: failed sample aborts the comparison (exit 1, valid:false, comparison null); fatal runner error exits 1', async (t) => {
  const dir = tmpDir(t);
  const fileA = writeJsonFile(dir, 'a.json', { gameId: 'orig-game' });
  const fileB = writeJsonFile(dir, 'b.json', { gameId: 'air-game' });
  const windowFile = writeJsonFile(dir, 'window.json', validWindowMeta());
  let calls = 0;
  const runSampleFn = async () => {
    calls += 1;
    if (calls === 5) {
      return {
        exitCode: 1,
        report: { schema: 'air-sample-runner/1', pass: false, timings: { frameMs: 1 }, reasons: ['sample not ready: boom'] },
      };
    }
    return passingSampleResult({});
  };
  const outPath = path.join(dir, 'aborted.json');
  const io = makeIo();
  const code = await main(
    ['--execute', '--arm-a-options', fileA, '--arm-b-options', fileB, '--window-meta', windowFile, '--out', outPath],
    { ...io.deps, runSampleFn, sleep: async () => {} },
  );
  assert.equal(code, HARDWARE_MEASURE_CLI_EXIT.INVALID_RESULT);
  const result = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  assert.equal(result.valid, false);
  assert.equal(result.windowValid, false);
  assert.equal(result.comparison, null);
  assert.equal(result.executedCount, 4);
  assert.equal(calls, 5);
  assert.ok(result.reasons.some((r) => r.includes('run 4')));
  assert.equal(result.cleanWindow.windowValid, true);

  // Forged sample report claiming windowValid=true fails the same way.
  const forgedOut = path.join(dir, 'forged.json');
  const ioForged = makeIo();
  const forgedCode = await main(
    ['--execute', '--arm-a-options', fileA, '--arm-b-options', fileB, '--window-meta', windowFile, '--out', forgedOut],
    {
      ...ioForged.deps,
      sleep: async () => {},
      runSampleFn: async () => ({
        exitCode: 0,
        report: { schema: 'air-sample-runner/1', pass: true, windowValid: true, timings: { frameMs: 5 } },
      }),
    },
  );
  assert.equal(forgedCode, HARDWARE_MEASURE_CLI_EXIT.INVALID_RESULT);
  const forged = JSON.parse(fs.readFileSync(forgedOut, 'utf8'));
  assert.equal(forged.valid, false);
  assert.equal(forged.windowValid, false);
  assert.equal(forged.comparison, null);

  // Fatal runner throw is caught by the CLI as exit 1 with no report written.
  const fatalOut = path.join(dir, 'fatal.json');
  const ioFatal = makeIo();
  const fatalCode = await main(
    ['--execute', '--arm-a-options', fileA, '--arm-b-options', fileB, '--window-meta', windowFile, '--out', fatalOut],
    { ...ioFatal.deps, runMeasurement: async () => { throw new Error('mock fatal runner'); } },
  );
  assert.equal(fatalCode, HARDWARE_MEASURE_CLI_EXIT.INVALID_RESULT);
  assert.ok(ioFatal.err.some((l) => l.includes('mock fatal runner')));
  assert.equal(fs.existsSync(fatalOut), false);
});

test('M65 CLI --execute custom arm labels drive per-arm dispatch and per-run paths', async (t) => {
  const dir = tmpDir(t);
  const fileA = writeJsonFile(dir, 'dom.json', { gameId: 'orig-game' });
  const fileB = writeJsonFile(dir, 'air1.json', { gameId: 'air-game' });
  const windowFile = writeJsonFile(dir, 'window.json', validWindowMeta());
  const seen = [];
  const outPath = path.join(dir, 'custom.json');
  const io = makeIo();
  const code = await main(
    [
      '--execute', '--pairs', '15', '--seed', '99',
      '--abba-a', 'dom', '--abba-b', 'air1',
      '--arm-a-options', fileA, '--arm-b-options', fileB,
      '--window-meta', windowFile, '--out', outPath,
    ],
    {
      ...io.deps,
      sleep: async () => {},
      runSampleFn: async (options) => {
        seen.push({ ...options });
        return passingSampleResult(options);
      },
    },
  );
  assert.equal(code, HARDWARE_MEASURE_CLI_EXIT.OK, io.err.join('\n'));
  assert.ok(seen[0].reportPath.endsWith(path.join('runs', 'run-0000-dom', 'report.json')));
  assert.ok(seen[1].reportPath.endsWith(path.join('runs', 'run-0001-air1', 'report.json')));
  assert.equal(new Set(seen.map((s) => s.reportPath)).size, seen.length);
  const result = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  assert.deepEqual(result.arms, ['dom', 'air1']);
  assert.equal(result.seed, 99);
  assert.equal(result.valid, true);
  assert.equal(result.windowValid, true);
  assert.equal(result.comparison.aArm, 'dom');
  assert.equal(result.comparison.bArm, 'air1');
  assert.equal(result.comparison.phases.frameMs.dom.p50, 10);
  assert.equal(result.comparison.phases.frameMs.air1.p50, 20);
});
test('M65 P2-1: raw windowMeta cpuDriftTolerance is ignored; tolerance only from the explicit caller option', async (t) => {
  // Evidence JSON self-supplying a huge tolerance must NOT turn a 100%-drift
  // window valid: only the explicit caller option can set the tolerance.
  const driftedWithSelfTolerance = validWindowMeta({ preCpuMs: 100, postCpuMs: 200, cpuDriftTolerance: 1000 });
  const direct = evaluateCleanWindowMetadata(driftedWithSelfTolerance, {});
  assert.equal(direct.windowValid, false);
  assert.equal(direct.metrics.cpuDrift, 1);
  assert.equal(direct.metrics.cpuDriftTolerance, 0.15, 'protocol default 0.15 must apply');
  assert.ok(direct.reasons.some((r) => r.includes('CPU calibration drift') && r.includes('0.15')));
  assert.ok(direct.reasons.some((r) => r.includes('cpuDriftTolerance') && r.includes('ignored')));
  // The raw field survives verbatim in the snapshot for auditability.
  assert.equal(direct.snapshot.cpuDriftTolerance, 1000);

  // Metadata cannot tighten the gate either (tolerance 0 ignored, default 0.15 applies).
  const tightenedByMeta = evaluateCleanWindowMetadata(validWindowMeta({ preCpuMs: 100, postCpuMs: 105, cpuDriftTolerance: 0 }), {});
  assert.equal(tightenedByMeta.windowValid, true, tightenedByMeta.reasons.join('; '));
  assert.equal(tightenedByMeta.metrics.cpuDriftTolerance, 0.15);

  // An explicit caller option still overrides the protocol default.
  const explicit = evaluateCleanWindowMetadata(driftedWithSelfTolerance, { cpuDriftTolerance: 1.5 });
  assert.equal(explicit.windowValid, true, explicit.reasons.join('; '));
  assert.equal(explicit.metrics.cpuDriftTolerance, 1.5);

  // runHardwareMeasurement: metadata self-tolerance cannot make the window valid.
  const driver = makeMockDriver();
  const report = await runHardwareMeasurement(
    { windowMeta: driftedWithSelfTolerance },
    { executeRun: driver.executeRun, sleep: async () => {} },
  );
  assert.equal(report.valid, true);
  assert.equal(report.windowValid, false);
  assert.equal(report.cleanWindowClaimed, false);
  assert.equal(report.cleanWindow.windowValid, false);
  assert.equal(report.cleanWindow.metrics.cpuDriftTolerance, 0.15);
  assert.equal(report.windowMeta.cpuDriftTolerance, 1000, 'raw metadata extra preserved verbatim');
  assert.ok(report.reasons.some((r) => r.includes('CPU calibration drift')));
  assert.ok(report.reasons.some((r) => r.includes('cpuDriftTolerance') && r.includes('ignored')));

  // Caller programmatic tolerance still works end-to-end.
  const looseDriver = makeMockDriver();
  const loose = await runHardwareMeasurement(
    { windowMeta: driftedWithSelfTolerance, cpuDriftTolerance: 1.5 },
    { executeRun: looseDriver.executeRun, sleep: async () => {} },
  );
  assert.equal(loose.valid, true);
  assert.equal(loose.windowValid, true);
  assert.equal(loose.cleanWindow.metrics.cpuDriftTolerance, 1.5);

  // CLI: a --window-meta JSON cannot self-supply the tolerance either;
  // --require-valid-window exits 1 and the report stays windowValid:false.
  const dir = tmpDir(t);
  const fileA = writeJsonFile(dir, 'a.json', { gameId: 'orig-game' });
  const fileB = writeJsonFile(dir, 'b.json', { gameId: 'air-game' });
  const windowFile = writeJsonFile(dir, 'self-tolerance-window.json', driftedWithSelfTolerance);
  const outPath = path.join(dir, 'self-tolerance-out.json');
  const io = makeIo();
  let calls = 0;
  const code = await main(
    [
      '--execute', '--arm-a-options', fileA, '--arm-b-options', fileB,
      '--window-meta', windowFile, '--out', outPath, '--require-valid-window',
    ],
    {
      ...io.deps,
      sleep: async () => {},
      runSampleFn: async (options) => { calls += 1; return passingSampleResult(options); },
    },
  );
  assert.equal(code, HARDWARE_MEASURE_CLI_EXIT.INVALID_RESULT, io.err.join('\n'));
  assert.equal(calls, ABBA_MIN_PAIRS * 4);
  const result = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  assert.equal(result.valid, true);
  assert.equal(result.windowValid, false);
  assert.equal(result.cleanWindow.metrics.cpuDriftTolerance, 0.15);
  assert.equal(result.windowMeta.cpuDriftTolerance, 1000);
});

test('M65 P2-3: snapshotWindowMeta inspects array index descriptors/symbols and preserves own __proto__ keys without prototype mutation', () => {
  // Array index accessor: getter must NOT be invoked; element is recorded as
  // null with an accessor problem (fail-closed downstream).
  let indexGetterInvoked = 0;
  const accArr = [1, 2];
  Object.defineProperty(accArr, 0, {
    enumerable: true,
    configurable: true,
    get() {
      indexGetterInvoked += 1;
      return 5;
    },
  });
  const accSnap = snapshotWindowMeta({ chromeLockHeld: true, arr: accArr });
  assert.equal(indexGetterInvoked, 0, 'array index getters must never be invoked');
  assert.deepEqual(accSnap.value.arr, [null, 2]);
  assert.ok(accSnap.problems.some((p) => p.includes('arr[0]') && p.includes('accessor')));
  assert.equal(evaluateCleanWindowMetadata({ chromeLockHeld: true, arr: accArr }, {}).windowValid, false);

  // Symbol keys on arrays are flagged (and not copied).
  const symArr = [1];
  symArr[Symbol('s')] = 1;
  const symSnap = snapshotWindowMeta({ chromeLockHeld: true, arr: symArr });
  assert.ok(symSnap.problems.some((p) => p.includes('symbol')));
  assert.deepEqual(symSnap.value.arr, [1]);

  // Extra non-index own properties on arrays are flagged and skipped.
  let extraGetterInvoked = 0;
  const extraArr = [1, 2];
  extraArr.foo = 'bar';
  Object.defineProperty(extraArr, 'hidden', {
    enumerable: true,
    get() {
      extraGetterInvoked += 1;
      return 1;
    },
  });
  const extraSnap = snapshotWindowMeta({ arr: extraArr });
  assert.equal(extraGetterInvoked, 0, 'extra array accessors must never be invoked');
  assert.deepEqual(extraSnap.value.arr, [1, 2]);
  assert.equal(Object.prototype.hasOwnProperty.call(extraSnap.value.arr, 'foo'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(extraSnap.value.arr, 'hidden'), false);
  assert.ok(extraSnap.problems.some((p) => p.includes('extra own property') && p.includes('foo')));
  assert.ok(extraSnap.problems.some((p) => p.includes('hidden') && p.includes('accessor')));

  // Own __proto__ key (reachable via JSON.parse) is preserved as an own data
  // property and does not mutate the snapshot's prototype.
  const parsed = JSON.parse('{"__proto__":{"x":1},"chromeLockHeld":true}');
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, '__proto__'), true);
  const protoSnap = snapshotWindowMeta(parsed);
  assert.deepEqual(protoSnap.problems, []);
  assert.equal(Object.getPrototypeOf(protoSnap.value), Object.prototype, 'snapshot prototype must not be mutated');
  assert.equal(Object.prototype.hasOwnProperty.call(protoSnap.value, '__proto__'), true);
  assert.deepEqual(protoSnap.value.__proto__, { x: 1 });
  assert.equal(Object.prototype.hasOwnProperty.call(protoSnap.value, 'x'), false);
  assert.equal(Object.getPrototypeOf(protoSnap.value).x, undefined);

  // Nested own __proto__ keys are equally preserved.
  const nested = JSON.parse('{"lock":{"__proto__":{"polluted":true}},"chromeLockHeld":true}');
  const nestedSnap = snapshotWindowMeta(nested);
  assert.deepEqual(nestedSnap.problems, []);
  assert.equal(Object.getPrototypeOf(nestedSnap.value.lock), Object.prototype);
  assert.equal(Object.prototype.hasOwnProperty.call(nestedSnap.value.lock, '__proto__'), true);
  assert.deepEqual(nestedSnap.value.lock.__proto__, { polluted: true });
  assert.equal(({}).polluted, undefined);

  // A complete metadata object carrying an own __proto__ key still evaluates
  // normally (no prototype pollution, own key preserved in the snapshot).
  const protoMetaJson = '{"__proto__":{"x":1},"chromeLockHeld":true,"measurementCompleted":true,"preCpuMs":100,"postCpuMs":105,"competingSlotsBefore":0,"competingSlotsAfter":0,"gpuRenderer":'
    + JSON.stringify(HARDWARE_RENDERER)
    + ',"bootErrors":[],"pageErrors":[]}';
  const protoMeta = JSON.parse(protoMetaJson);
  const evalRes = evaluateCleanWindowMetadata(protoMeta, {});
  assert.equal(evalRes.windowValid, true, evalRes.reasons.join('; '));
  assert.equal(Object.getPrototypeOf(evalRes.snapshot), Object.prototype);
  assert.equal(Object.prototype.hasOwnProperty.call(evalRes.snapshot, '__proto__'), true);
  assert.deepEqual(evalRes.snapshot.__proto__, { x: 1 });

  // Same through runHardwareMeasurement: snapshot preserved verbatim with the
  // own __proto__ key and the window evaluates cleanly.
  return runHardwareMeasurement(
    { windowMeta: protoMeta },
    { executeRun: makeMockDriver().executeRun, sleep: async () => {} },
  ).then((report) => {
    assert.equal(report.valid, true);
    assert.equal(report.windowValid, true);
    assert.equal(Object.prototype.hasOwnProperty.call(report.windowMeta, '__proto__'), true);
    assert.deepEqual(report.windowMeta.__proto__, { x: 1 });
    assert.equal(Object.getPrototypeOf(report.windowMeta), Object.prototype);
  });
});
