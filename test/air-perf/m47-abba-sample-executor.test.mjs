import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  SAMPLE_REPORT_SCHEMA,
  ABBA_SAMPLE_EXECUTOR_OPTION_KEYS,
  ABBA_SAMPLE_EXECUTOR_DEP_KEYS,
  DISALLOWED_SAMPLE_OPTION_KEYS,
  sanitizeArmLabelForPath,
  extractSampleTimings,
  createSampleRunnerExecuteRun,
  createArmDispatchExecuteRun,
} from '../../tools/air-perf/abba-sample-executor.mjs';
import { buildAbbaPairedSchedule, runAbbaPairedRunner } from '../../tools/air-perf/abba-runner.mjs';

// No browser is launched anywhere in this file: runSample is always an
// injected fake returning report-shaped results, and the lazy-import seam is
// exercised with a fake module loader.

function tmpOutDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm47-executor-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

function passingResult(timingsOverrides = {}, extra = {}) {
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
    wallToSettled: 900,
    ...timingsOverrides,
  };
  return {
    exitCode: 0,
    report: {
      schema: SAMPLE_REPORT_SCHEMA,
      pass: true,
      ok: true,
      windowValid: false,
      perfClaim: false,
      timings,
      diagnostics: { timings },
      ...extra,
    },
  };
}

test('M47 extractSampleTimings: measured phases survive, unmeasured stay omitted (never fabricated 0), measured 0 survives', () => {
  const timings = extractSampleTimings(passingResult({ buildMs: 0, planMs: null, backdropMs: undefined }).report);
  assert.equal(timings.frameMs, 12.5);
  assert.equal(timings.layoutMs, 2);
  assert.equal(timings.buildMs, 0);
  assert.equal(timings.glUploadMs, 0.5);
  assert.equal(timings.drawMs, 4);
  assert.equal(timings.wallToSettled, 900);
  assert.equal(timings.layoutRan, true);
  // Absent/null/junk phases are omitted, not zeroed.
  assert.equal(Object.prototype.hasOwnProperty.call(timings, 'planMs'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(timings, 'backdropMs'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(timings, 'uploadMs'), false);

  // Junk values (string/negative/NaN/Infinity) are unmeasured, never coerced.
  const junk = extractSampleTimings({
    schema: SAMPLE_REPORT_SCHEMA,
    pass: true,
    timings: { frameMs: '12', layoutMs: -1, drawMs: NaN, planMs: Infinity, wallToSettled: null, layoutRan: 'yes' },
  });
  assert.deepEqual(junk, {});
});

test('M47 extractSampleTimings: glUploadMs/uploadMs alias resolves one phase; conflicting values fail closed', () => {
  assert.deepEqual(
    extractSampleTimings({ pass: true, timings: { uploadMs: 2.5 } }),
    { glUploadMs: 2.5 },
  );
  assert.deepEqual(
    extractSampleTimings({ pass: true, timings: { glUploadMs: 3, uploadMs: 3 } }),
    { glUploadMs: 3 },
  );
  assert.throws(
    () => extractSampleTimings({ pass: true, timings: { glUploadMs: 3, uploadMs: 4 } }),
    /conflicting glUploadMs/,
  );
});

test('M47 extractSampleTimings: diagnostics.timings fallback, and foreign evidence (schema/windowValid/timings block) throws', () => {
  assert.deepEqual(
    extractSampleTimings({ pass: true, diagnostics: { timings: { frameMs: 7 } } }),
    { frameMs: 7 },
  );
  assert.throws(() => extractSampleTimings(null), /must be an object/);
  assert.throws(() => extractSampleTimings({ schema: 'other/9', pass: true, timings: {} }), /foreign report refused/);
  assert.throws(
    () => extractSampleTimings({ schema: SAMPLE_REPORT_SCHEMA, pass: true, windowValid: true, timings: { frameMs: 1 } }),
    /never makes that claim/,
  );
  assert.throws(
    () => extractSampleTimings({ schema: SAMPLE_REPORT_SCHEMA, pass: true, perfClaim: true, timings: { frameMs: 1 } }),
    /never makes that claim/,
  );
  assert.throws(
    () => extractSampleTimings({ schema: SAMPLE_REPORT_SCHEMA, pass: true }),
    /no timings block/,
  );
  assert.throws(
    () => extractSampleTimings({ schema: SAMPLE_REPORT_SCHEMA, pass: true, timings: null }),
    /no timings block/,
  );
});

test('M47 createSampleRunnerExecuteRun: config validation fails fast (outDir, arms coverage, refused keys, unknown keys)', (t) => {
  const dir = tmpOutDir(t);
  const base = { outDir: dir, baseOptions: { gameId: 'brick-breaker' } };

  assert.equal(typeof createSampleRunnerExecuteRun(base, { runSampleFn: async () => passingResult() }).executeRun, 'function');

  for (const bad of [
    [{}, /outDir/],
    [{ outDir: '' }, /outDir/],
    [{ outDir: 42 }, /outDir/],
    [{ outDir: path.join(dir, 'reports') }, /reports/],
    [{ outDir: path.join(dir, 'REPORTS', 'x') }, /reports/],
    [{ outDir: dir }, /at least one of/],
    [{ ...base, mystery: 1 }, /unknown key/],
    [{ outDir: dir, baseOptions: { reportPath: 'x.json' } }, /reportPath/],
    [{ outDir: dir, baseOptions: { screenshotPath: 'x.png' } }, /screenshotPath/],
    [{ outDir: dir, armOptions: { orig: { outDir: 'x' } } }, /outDir/],
    [{ outDir: dir, armOptions: { orig: { positional: ['x'] } } }, /positional/],
    [{ outDir: dir, armOptions: 42 }, /armOptions/],
    [{ outDir: dir, armOptions: { '': {} } }, /non-empty arm labels/],
    [{ outDir: dir, baseOptions: 'nope' }, /baseOptions/],
    [{ ...base, runSampleFn: 'nope' }, /runSampleFn/],
  ]) {
    assert.throws(
      () => createSampleRunnerExecuteRun(...(Array.isArray(bad[0]) ? bad[0] : [bad[0]])),
      (err) => err instanceof TypeError && err.code === 'ABBA_SAMPLE_EXECUTOR_CONFIG_INVALID' && bad[1].test(err.message),
      JSON.stringify(bad[0]),
    );
  }
  assert.throws(() => createSampleRunnerExecuteRun(base, { nope: 1 }), /unknown key/);
  assert.throws(() => createSampleRunnerExecuteRun(base, { runSampleFn: 1 }), /runSampleFn/);
  assert.throws(() => createSampleRunnerExecuteRun(null), /options must be a plain object/);
  assert.throws(() => createSampleRunnerExecuteRun(base, null), /deps must be a plain object/);
  // Frozen allowlists document the surface.
  assert.deepEqual([...ABBA_SAMPLE_EXECUTOR_OPTION_KEYS], ['armOptions', 'baseOptions', 'outDir', 'runSampleFn']);
  assert.deepEqual([...ABBA_SAMPLE_EXECUTOR_DEP_KEYS], ['runSampleFn', 'importModuleFn', 'moduleUrl']);
  assert.deepEqual([...DISALLOWED_SAMPLE_OPTION_KEYS], ['reportPath', 'screenshotPath', 'outDir', 'positional']);
});

test('M47 executor: per-run options merge (base < arm map), derived reportPath, records log, honest timings', async (t) => {
  const dir = tmpOutDir(t);
  const seen = [];
  const runSampleFn = async (options) => {
    seen.push({ ...options });
    // Orig arm: backdrop unmeasured; air arm: backdrop measured.
    const isOrig = options.gameId === 'orig-game';
    return passingResult(isOrig ? { backdropMs: null } : { backdropMs: 5, frameMs: 20 });
  };
  const { executeRun, records } = createSampleRunnerExecuteRun(
    {
      outDir: dir,
      baseOptions: { timeoutMs: 5000, width: 800 },
      armOptions: {
        orig: { gameId: 'orig-game', width: 1024 },
        air: { gameId: 'air-game' },
      },
    },
    { runSampleFn },
  );

  const orig = await executeRun({ run: { pairIndex: 0 }, arm: 'orig', runIndex: 0 });
  const air = await executeRun({ run: { pairIndex: 0 }, arm: 'air', runIndex: 1 });

  assert.equal(seen.length, 2);
  // Base options under arm options; derived reportPath wins over everything.
  assert.equal(seen[0].timeoutMs, 5000);
  assert.equal(seen[0].width, 1024);
  assert.equal(seen[0].gameId, 'orig-game');
  assert.equal(seen[1].width, 800);
  assert.equal(seen[1].gameId, 'air-game');
  assert.equal(seen[0].reportPath, path.join(dir, 'run-0000-orig', 'report.json'));
  assert.equal(seen[1].reportPath, path.join(dir, 'run-0001-air', 'report.json'));
  // Honest timings: orig backdrop omitted, air backdrop present.
  assert.equal(Object.prototype.hasOwnProperty.call(orig.timings, 'backdropMs'), false);
  assert.equal(air.timings.backdropMs, 5);
  assert.equal(orig.timings.frameMs, 12.5);
  assert.equal(air.timings.frameMs, 20);
  // Records log carries evidence pointers, not fabricated measurements.
  assert.equal(records.length, 2);
  assert.equal(records[0].arm, 'orig');
  assert.equal(records[0].pass, true);
  assert.equal(records[0].reportPath, seen[0].reportPath);
  assert.ok(records[0].measuredPhases >= 5);
});

test('M47 executor: function armOptions (verbatim + per-arm), unknown arm and refused function-result keys throw', async (t) => {
  const dir = tmpOutDir(t);
  const seen = [];
  const runSampleFn = async (options) => {
    seen.push({ ...options });
    return passingResult();
  };

  const fnExecutor = createSampleRunnerExecuteRun(
    {
      outDir: dir,
      armOptions: ({ arm, runIndex }) => ({ gameId: `${arm}-game`, timeoutMs: 1000 + runIndex }),
    },
    { runSampleFn },
  );
  await fnExecutor.executeRun({ run: {}, arm: 'air', runIndex: 3 });
  assert.equal(seen[0].gameId, 'air-game');
  assert.equal(seen[0].timeoutMs, 1003);
  assert.ok(seen[0].reportPath.endsWith(path.join('run-0003-air', 'report.json')));

  // Unknown arm in a map-configured executor throws (never falls back).
  const mapExecutor = createSampleRunnerExecuteRun(
    { outDir: dir, armOptions: { orig: { gameId: 'g' } } },
    { runSampleFn },
  );
  await assert.rejects(mapExecutor.executeRun({ run: {}, arm: 'air', runIndex: 0 }), /no sample options configured for arm/);
  assert.equal(mapExecutor.records.length, 1);
  assert.match(mapExecutor.records[0].error, /no sample options configured/);

  // A function arm resolver returning a refused key throws at run time.
  const badExecutor = createSampleRunnerExecuteRun(
    { outDir: dir, armOptions: () => ({ reportPath: '/tmp/evil.json' }) },
    { runSampleFn },
  );
  await assert.rejects(badExecutor.executeRun({ run: {}, arm: 'orig', runIndex: 0 }), /must not set "reportPath"/);

  // Bad executeRun arguments throw before any sample launches.
  const before = seen.length;
  await assert.rejects(fnExecutor.executeRun({ arm: '', runIndex: 0 }), /non-empty arm label/);
  await assert.rejects(fnExecutor.executeRun({ arm: 'orig', runIndex: -1 }), /runIndex/);
  await assert.rejects(fnExecutor.executeRun(null), /non-empty arm label/);
  assert.equal(seen.length, before);
});

test('M47 executor: failed sample reports and throwing runSample fail closed (throw + error records)', async (t) => {
  const dir = tmpOutDir(t);
  const failedPass = createSampleRunnerExecuteRun(
    { outDir: dir, baseOptions: { gameId: 'brick-breaker' } },
    {
      runSampleFn: async () => ({
        exitCode: 1,
        report: {
          schema: SAMPLE_REPORT_SCHEMA,
          pass: false,
          windowValid: false,
          timings: { frameMs: 1 },
          failedChecks: ['zero-dom'],
          reasons: ['zero-dom: canvasCount must be 1'],
        },
      }),
    },
  );
  await assert.rejects(
    failedPass.executeRun({ run: {}, arm: 'orig', runIndex: 0 }),
    /did not pass its hard gate.*zero-dom/,
  );
  assert.equal(failedPass.records.length, 1);
  assert.match(failedPass.records[0].error, /hard gate/);
  assert.equal(failedPass.records[0].pass, undefined);

  const throwing = createSampleRunnerExecuteRun(
    { outDir: dir, baseOptions: { gameId: 'brick-breaker' } },
    { runSampleFn: async () => { throw new Error('chrome died'); } },
  );
  await assert.rejects(throwing.executeRun({ run: {}, arm: 'air', runIndex: 1 }), /chrome died/);
  assert.match(throwing.records[0].error, /chrome died/);

  // A bare report (no { report } envelope) is accepted only when it passes.
  const bare = createSampleRunnerExecuteRun(
    { outDir: dir, baseOptions: { gameId: 'brick-breaker' } },
    { runSampleFn: async () => passingResult().report },
  );
  const bareRecord = await bare.executeRun({ run: {}, arm: 'orig', runIndex: 2 });
  assert.equal(bareRecord.timings.frameMs, 12.5);
  assert.equal(bare.records[0].exitCode, null);

  for (const junk of [null, 'x', 42, { report: null }, { report: 'x' }]) {
    const exec = createSampleRunnerExecuteRun(
      { outDir: dir, baseOptions: { gameId: 'brick-breaker' } },
      { runSampleFn: async () => junk },
    );
    await assert.rejects(exec.executeRun({ run: {}, arm: 'orig', runIndex: 0 }), /sample runner|no report object/);
  }
  // A bare {} result is treated as a bare (non-envelope) report: it has no
  // report object semantics and fails the pass gate -- still fail-closed.
  const bareObj = createSampleRunnerExecuteRun(
    { outDir: dir, baseOptions: { gameId: 'brick-breaker' } },
    { runSampleFn: async () => ({}) },
  );
  await assert.rejects(bareObj.executeRun({ run: {}, arm: 'orig', runIndex: 0 }), /did not pass its hard gate/);
});

test('M47 executor: lazy import seam loads the module once, only on first execution', async (t) => {
  const dir = tmpOutDir(t);
  let importCalls = 0;
  let runCalls = 0;
  const importModuleFn = async (url) => {
    importCalls += 1;
    assert.match(url, /air-sample-runner\/run-sample\.mjs$/);
    return {
      runSample: async () => {
        runCalls += 1;
        return passingResult();
      },
    };
  };
  const { executeRun } = createSampleRunnerExecuteRun(
    { outDir: dir, baseOptions: { gameId: 'brick-breaker' } },
    { importModuleFn },
  );
  assert.equal(importCalls, 0, 'creation must not import (and must not launch anything)');
  await executeRun({ run: {}, arm: 'orig', runIndex: 0 });
  assert.equal(importCalls, 1);
  await executeRun({ run: {}, arm: 'air', runIndex: 1 });
  assert.equal(importCalls, 1, 'module is cached after first load');
  assert.equal(runCalls, 2);

  // A module without runSample fails closed at execution, not creation.
  const broken = createSampleRunnerExecuteRun(
    { outDir: dir, baseOptions: { gameId: 'brick-breaker' } },
    { importModuleFn: async () => ({ nope: true }) },
  );
  await assert.rejects(broken.executeRun({ run: {}, arm: 'orig', runIndex: 0 }), /does not export a runSample/);
});

test('M47 executor drives runAbbaPairedRunner end-to-end (mocked): honest nulls, windowValid only from the caller claim', async (t) => {
  const dir = tmpOutDir(t);
  const makeExecutor = () => createSampleRunnerExecuteRun(
    {
      outDir: dir,
      armOptions: {
        orig: (ctx) => ({ gameId: 'orig-game', markerRunIndex: ctx.runIndex }),
        air: (ctx) => ({ gameId: 'air-game', markerRunIndex: ctx.runIndex }),
      },
    },
    {
      runSampleFn: async (options) => passingResult(
        options.gameId === 'orig-game'
          ? { frameMs: 10, backdropMs: null }
          : { frameMs: 20, backdropMs: 5 },
      ),
    },
  );

  // With the explicit clean-window claim: windowValid propagates.
  const claimedExec = makeExecutor();
  const claimed = await runAbbaPairedRunner(
    { pairs: 15, seed: 777, windowValid: true },
    { executeRun: claimedExec.executeRun, sleep: async () => {} },
  );
  assert.equal(claimed.valid, true, JSON.stringify(claimed.reasons));
  assert.equal(claimed.windowValid, true);
  assert.equal(claimed.executedCount, 60);
  assert.equal(claimedExec.records.length, 60);
  assert.equal(claimed.comparison.phases.frameMs.orig.p50, 10);
  assert.equal(claimed.comparison.phases.frameMs.air.p50, 20);
  // Orig never published backdropMs -> honest null/n=0 through the whole stack.
  assert.equal(claimed.comparison.phases.backdropMs.orig.n, 0);
  assert.equal(claimed.comparison.phases.backdropMs.orig.p50, null);
  assert.equal(claimed.comparison.phases.backdropMs.air.p50, 5);
  assert.equal(claimed.comparison.formalGate, false);

  // Without the claim: numbers stay reference-only even though every sample passed.
  const refExec = makeExecutor();
  const reference = await runAbbaPairedRunner(
    { pairs: 15, seed: 777 },
    { executeRun: refExec.executeRun, sleep: async () => {} },
  );
  assert.equal(reference.valid, true);
  assert.equal(reference.windowValid, false);
  assert.equal(reference.comparison.windowValid, false);
  assert.equal(reference.comparison.phases.frameMs.orig.n, 30);

  // One failed sample mid-schedule aborts the whole comparison (no partial).
  let calls = 0;
  const flaky = createSampleRunnerExecuteRun(
    { outDir: dir, baseOptions: { gameId: 'brick-breaker' } },
    {
      runSampleFn: async () => {
        calls += 1;
        if (calls === 8) {
          return { exitCode: 1, report: { schema: SAMPLE_REPORT_SCHEMA, pass: false, timings: { frameMs: 1 }, reasons: ['boom'] } };
        }
        return passingResult();
      },
    },
  );
  const aborted = await runAbbaPairedRunner(
    { pairs: 15, windowValid: true },
    { executeRun: flaky.executeRun, sleep: async () => {} },
  );
  assert.equal(aborted.valid, false);
  assert.equal(aborted.windowValid, false);
  assert.equal(aborted.comparison, null);
  assert.equal(aborted.executedCount, 7);
  assert.ok(aborted.reasons.some((r) => r.includes('run 7') && r.includes('hard gate')));
});

test('M47 createArmDispatchExecuteRun: dispatches by planned arm, refuses unknown arms, validates config', async () => {
  const seen = [];
  const mk = (label) => async ({ arm, runIndex }) => {
    seen.push({ label, arm, runIndex });
    return { timings: { frameMs: label === 'a' ? 1 : 2 } };
  };
  const { executeRun, records } = createArmDispatchExecuteRun({ orig: mk('a'), air: mk('b') });
  assert.deepEqual(await executeRun({ run: {}, arm: 'orig', runIndex: 0 }), { timings: { frameMs: 1 } });
  assert.deepEqual(await executeRun({ run: {}, arm: 'air', runIndex: 1 }), { timings: { frameMs: 2 } });
  assert.deepEqual(seen.map((s) => s.label), ['a', 'b']);
  assert.equal(records.length, 2);
  await assert.rejects(executeRun({ run: {}, arm: 'mystery', runIndex: 2 }), /no executor configured for arm/);
  await assert.rejects(executeRun(null), /no executor configured/);
  assert.throws(() => createArmDispatchExecuteRun({}), /at least one arm executor/);
  assert.throws(() => createArmDispatchExecuteRun(null), /plain map/);
  assert.throws(() => createArmDispatchExecuteRun({ orig: 'nope' }), /executeRun function/);
});

test('M47 sanitizeArmLabelForPath: folds traversal/unsafe characters, empty falls back', () => {
  assert.equal(sanitizeArmLabelForPath('orig'), 'orig');
  assert.equal(sanitizeArmLabelForPath('dom-baseline_v2'), 'dom-baseline_v2');
  assert.equal(sanitizeArmLabelForPath('../reports/evil'), '_reports_evil');
  assert.equal(sanitizeArmLabelForPath('a/b\\c:d'), 'a_b_c_d');
  assert.equal(sanitizeArmLabelForPath(''), 'arm');
  assert.equal(sanitizeArmLabelForPath(42), 'arm');
  // Schedule integration: a hostile arm label still lands inside outDir.
  const schedule = buildAbbaPairedSchedule({ arms: ['../evil', 'air'], pairs: 15 });
  assert.equal(schedule.valid, true);
  assert.equal(sanitizeArmLabelForPath(schedule.arms[0]), '_evil');
});
