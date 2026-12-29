import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PHASE_TIMING_FIELDS,
  summarizeSamples,
  summarizeAbbaComparison,
  buildAbbaOrder,
  ABBA_PAIRS_CAP,
} from '../../tools/air-perf/pure-stats.mjs';
import {
  ABBA_MIN_PAIRS,
  ABBA_DEFAULT_SEED,
  ABBA_SETTLE_JITTER_CAP_MS,
  ABBA_DEFAULT_ARMS,
  ABBA_TIMINGS_KEYS,
  buildAbbaPairedSchedule,
  runAbbaPairedRunner,
} from '../../tools/air-perf/abba-runner.mjs';

// No browser is launched anywhere in this file: every executor is an in-process
// fake returning lastFrame-shaped phase timings, and sleep is injected as a no-op.

const PAIRS = ABBA_MIN_PAIRS; // 15 -> 60 scheduled runs (30 per arm)

function makeFakeExecutor(opts = {}) {
  const calls = [];
  const armA = opts.aArm || 'orig';
  const armB = opts.bArm || 'air';
  const executeRun = async ({ run, arm, runIndex }) => {
    calls.push({ runIndex, arm, pairIndex: run.pairIndex, positionInBlock: run.positionInBlock, settleJitterMs: run.settleJitterMs });
    if (typeof opts.onRun === 'function') {
      const override = opts.onRun({ run, arm, runIndex });
      if (override !== undefined) return override;
    }
    const pair = run.pairIndex;
    const base = arm === armA
      ? { frameMs: 10 + (pair % 5), layoutMs: 2 + (pair % 3), planMs: 1, buildMs: 3, glUploadMs: 0.5, drawMs: 4, backdropMs: null, wallToSettled: 100 + pair }
      : { frameMs: 20 + (pair % 5), layoutMs: 4 + (pair % 3), planMs: 1.5, buildMs: 6, glUploadMs: 1, drawMs: 8, backdropMs: 5, wallToSettled: 200 + pair };
    return { timings: { ...base, ...(opts.timingsForArm && opts.timingsForArm[arm] ? opts.timingsForArm[arm] : {}) } };
  };
  return { executeRun, calls, armA, armB };
}

function makeSleep() {
  const calls = [];
  return { sleep: async (ms) => { calls.push(ms); }, calls };
}

test('M30 buildAbbaPairedSchedule: defaults (orig/air, n=15, seeded) build an exact A B B A plan', () => {
  assert.equal(ABBA_MIN_PAIRS, 15);
  assert.equal(ABBA_DEFAULT_SEED, 1592594996);
  assert.deepEqual([...ABBA_DEFAULT_ARMS], ['orig', 'air']);

  const schedule = buildAbbaPairedSchedule();
  assert.equal(schedule.valid, true);
  assert.deepEqual(schedule.reasons, []);
  assert.deepEqual(schedule.arms, ['orig', 'air']);
  assert.equal(schedule.pairs, PAIRS);
  assert.equal(schedule.seed, ABBA_DEFAULT_SEED);
  assert.deepEqual(schedule.block, ['orig', 'air', 'air', 'orig']);
  assert.equal(schedule.runs.length, PAIRS * 4);
  assert.equal(schedule.order.length, PAIRS * 4);

  // Order equals the M16 plan exactly (wired to buildAbbaOrder, not re-derived).
  assert.deepEqual(schedule.order, buildAbbaOrder(['orig', 'air'], PAIRS).order);
  assert.deepEqual(schedule.runs.map((r) => r.arm), schedule.order);

  // 30 rounds per arm (n=15 pairs), alternating A B B A inside every pair.
  const counts = { orig: 0, air: 0 };
  for (let i = 0; i < schedule.runs.length; i += 1) {
    const run = schedule.runs[i];
    assert.equal(run.runIndex, i);
    assert.equal(run.pairIndex, Math.floor(i / 4));
    assert.equal(run.positionInBlock, i % 4);
    assert.equal(run.arm, schedule.block[i % 4]);
    assert.ok(Number.isInteger(run.settleJitterMs));
    assert.ok(run.settleJitterMs >= 0 && run.settleJitterMs <= ABBA_SETTLE_JITTER_CAP_MS);
    counts[run.arm] += 1;
  }
  assert.deepEqual(counts, { orig: PAIRS * 2, air: PAIRS * 2 });
  assert.equal(Object.isFrozen(schedule), true);
  assert.equal(Object.isFrozen(schedule.runs), true);
  assert.equal(Object.isFrozen(schedule.runs[0]), true);
});

test('M30 buildAbbaPairedSchedule: deterministic seeded scheduling (same seed identical, different seed only changes jitter)', () => {
  const s1 = buildAbbaPairedSchedule({ pairs: 20, seed: 12345 });
  const s2 = buildAbbaPairedSchedule({ pairs: 20, seed: 12345 });
  assert.equal(s1.valid, true);
  assert.deepEqual(s1, s2);

  const s3 = buildAbbaPairedSchedule({ pairs: 20, seed: 12346 });
  assert.equal(s3.valid, true);
  // Seed never reorders arms: the ABBA order is fixed by the plan.
  assert.deepEqual(s3.order, s1.order);
  assert.deepEqual(s3.runs.map((r) => r.arm), s1.runs.map((r) => r.arm));
  // Seed drives the deterministic per-run settle jitter sequence.
  const j1 = s1.runs.map((r) => r.settleJitterMs);
  const j3 = s3.runs.map((r) => r.settleJitterMs);
  assert.notDeepEqual(j1, j3);
  assert.ok(j1.some((v) => v > 0), 'seeded jitter should not degenerate to all zeros');

  // Custom arms still follow A B B A.
  const custom = buildAbbaPairedSchedule({ arms: ['dom', 'air1'], pairs: 15 });
  assert.equal(custom.valid, true);
  assert.deepEqual(custom.runs.slice(0, 4).map((r) => r.arm), ['dom', 'air1', 'air1', 'dom']);
});

test('M30 buildAbbaPairedSchedule: fail-closed bounds (n>=15, cap 1000, arms, seed, unknown keys)', () => {
  // pairs below the n>=15 minimum, at/over the M16 cap, and wrong types.
  for (const badPairs of [1, 4, 14, 0, -1, ABBA_PAIRS_CAP + 1, 1.5, NaN, Infinity, '15', null]) {
    const s = buildAbbaPairedSchedule({ pairs: badPairs });
    assert.equal(s.valid, false, `pairs=${String(badPairs)} must fail closed`);
    assert.deepEqual(s.runs, []);
    assert.deepEqual(s.order, []);
    assert.ok(s.reasons.some((r) => r.includes('pairs')), JSON.stringify(s.reasons));
  }
  // Boundary pairs values that must pass.
  assert.equal(buildAbbaPairedSchedule({ pairs: 15 }).valid, true);
  assert.equal(buildAbbaPairedSchedule({ pairs: ABBA_PAIRS_CAP }).valid, true);
  assert.equal(buildAbbaPairedSchedule({ pairs: ABBA_PAIRS_CAP }).runs.length, ABBA_PAIRS_CAP * 4);

  // Arm validation: exactly two distinct non-empty strings.
  for (const badArms of [[], ['only'], ['a', 'b', 'c'], ['same', 'same'], [1, 2], ['', 'air'], ['orig', ''], null, 'orig,air']) {
    const s = buildAbbaPairedSchedule({ arms: badArms });
    assert.equal(s.valid, false, `arms=${JSON.stringify(badArms)} must fail closed`);
    assert.ok(s.reasons.some((r) => r.includes('arms')), JSON.stringify(s.reasons));
  }

  // Seed must be an unsigned 32-bit integer.
  for (const badSeed of [-1, 1.5, NaN, Infinity, '1', 0x100000000, null]) {
    const s = buildAbbaPairedSchedule({ seed: badSeed });
    assert.equal(s.valid, false, `seed=${String(badSeed)} must fail closed`);
    assert.ok(s.reasons.some((r) => r.includes('seed')));
  }

  // Unknown keys and non-object inputs fail closed.
  const unknown = buildAbbaPairedSchedule({ pairs: 15, mystery: true });
  assert.equal(unknown.valid, false);
  assert.ok(unknown.reasons.some((r) => r.includes('unknown key') && r.includes('mystery')));
  for (const badInput of [null, [], 'x', 42]) {
    const s = buildAbbaPairedSchedule(badInput);
    assert.equal(s.valid, false);
    assert.ok(s.reasons.length > 0);
  }
  assert.equal(buildAbbaPairedSchedule({ pairs: 15, windowValid: 'yes' }).valid, false);
  assert.equal(buildAbbaPairedSchedule({ pairs: 15, windowValid: true }).valid, true);
});

test('M30 runAbbaPairedRunner: executes the ABBA schedule in order and reduces via the M16 reducer', async () => {
  const fake = makeFakeExecutor();
  const sleeper = makeSleep();
  const res = await runAbbaPairedRunner(
    { pairs: 15, seed: 777, windowValid: true },
    { executeRun: fake.executeRun, sleep: sleeper.sleep },
  );

  assert.equal(res.valid, true, JSON.stringify(res.reasons));
  assert.equal(res.windowValid, true);
  assert.equal(res.cleanWindowClaimed, true);
  assert.equal(res.plannedCount, 60);
  assert.equal(res.executedCount, 60);
  assert.equal(fake.calls.length, 60);
  // Executor saw the exact A B B A order and the arm label from the plan.
  const expectedOrder = buildAbbaOrder(['orig', 'air'], 15).order;
  assert.deepEqual(fake.calls.map((c) => c.arm), expectedOrder);
  assert.deepEqual(fake.calls.map((c) => c.runIndex), expectedOrder.map((_, i) => i));
  // Sleep is called with exactly the schedule's seeded jitter sequence (skipping zero).
  const expectedSleeps = res.schedule.runs.map((r) => r.settleJitterMs).filter((v) => v > 0);
  assert.deepEqual(sleeper.calls, expectedSleeps);

  // Aggregation: per-arm median p50 and p95 from the reducer over 15 rounds/arm.
  const cmp = res.comparison;
  assert.equal(cmp.valid, true);
  assert.equal(cmp.aArm, 'orig');
  assert.equal(cmp.bArm, 'air');
  assert.equal(cmp.aRounds, 30);
  assert.equal(cmp.bRounds, 30);
  assert.equal(cmp.pairedRounds, 30);
  assert.equal(cmp.minPairs, 15);
  assert.equal(cmp.hasEnoughPairs, true);
  assert.equal(cmp.formalGate, false);
  assert.ok(Array.isArray(cmp.reasons) && cmp.reasons.length === 0);

  // Expected values straight from summarizeSamples on the values the fake emitted.
  const origFrames = [];
  const airFrames = [];
  for (let p = 0; p < 15; p += 1) {
    origFrames.push(10 + (p % 5), 10 + (p % 5));
    airFrames.push(20 + (p % 5), 20 + (p % 5));
  }
  const origSummary = summarizeSamples(origFrames);
  const airSummary = summarizeSamples(airFrames);
  assert.equal(cmp.phases.frameMs.orig.p50, origSummary.p50);
  assert.equal(cmp.phases.frameMs.orig.p95, origSummary.p95);
  assert.equal(cmp.phases.frameMs.air.p50, airSummary.p50);
  assert.equal(cmp.phases.frameMs.air.p95, airSummary.p95);
  assert.equal(cmp.phases.frameMs.orig.n, 30);
  assert.equal(cmp.phases.frameMs.air.n, 30);
  // Backdrop: orig published null (unmeasured) every round -> honest null/n=0, never 0.
  assert.equal(cmp.phases.backdropMs.orig.n, 0);
  assert.equal(cmp.phases.backdropMs.orig.p50, null);
  assert.equal(cmp.phases.backdropMs.orig.p95, null);
  // Air measured backdropMs -> 5 for every round.
  assert.equal(cmp.phases.backdropMs.air.n, 30);
  assert.equal(cmp.phases.backdropMs.air.p50, 5);
  // Every phase field is present in the comparison.
  for (const field of PHASE_TIMING_FIELDS) {
    assert.ok(Object.prototype.hasOwnProperty.call(cmp.phases, field), `phase ${field} must be reported`);
  }
  assert.equal(Object.isFrozen(res), true);
  assert.equal(Object.isFrozen(res.comparison), true);
});

test('M30 runAbbaPairedRunner: comparison equals M16 summarizeAbbaComparison on the same runs (reducer wiring)', async () => {
  const fake = makeFakeExecutor();
  const res = await runAbbaPairedRunner(
    { pairs: 15, seed: 4242, windowValid: false },
    { executeRun: fake.executeRun, sleep: async () => {} },
  );
  assert.equal(res.valid, true);
  const direct = summarizeAbbaComparison(res.abbaRuns, { windowValid: false, minPairs: 15 });
  assert.deepEqual(res.comparison, direct);
  assert.equal(res.comparison.windowValid, false);
  assert.ok(res.comparison.reasons.some((r) => r.includes('reference-only')));
  assert.ok(res.reasons.some((r) => r.includes('reference-only')));
});

test('M30 runAbbaPairedRunner: clean-window claim is required for windowValid; numbers stay reference-only otherwise', async () => {
  const fake = makeFakeExecutor();
  const res = await runAbbaPairedRunner(
    { pairs: 15 },
    { executeRun: fake.executeRun, sleep: async () => {} },
  );
  assert.equal(res.valid, true);
  assert.equal(res.windowValid, false);
  assert.equal(res.cleanWindowClaimed, false);
  assert.equal(res.comparison.windowValid, false);
  assert.equal(res.comparison.phases.frameMs.orig.n, 30);
  assert.equal(res.comparison.phases.frameMs.air.p50, 22);
  assert.ok(res.reasons.some((r) => r.includes('reference-only')));

  const claimed = await runAbbaPairedRunner(
    { pairs: 15, windowValid: true },
    { executeRun: fake.executeRun, sleep: async () => {} },
  );
  assert.equal(claimed.windowValid, true);
  assert.equal(claimed.comparison.windowValid, true);
  assert.deepEqual(claimed.reasons, []);
});

test('M30 runAbbaPairedRunner: unmeasured phases stay honest null, measured 0 survives, uploadMs alias maps to glUploadMs', async () => {
  const executor = makeFakeExecutor();
  const res = await runAbbaPairedRunner(
    { pairs: 15, windowValid: true },
    {
      executeRun: async ({ run }) => {
        if (run.arm === 'orig') {
          return { timings: { frameMs: 0, layoutMs: 0, layoutRan: false, uploadMs: 2, drawMs: null } };
        }
        // Minimal record: everything else absent -> unmeasured.
        return { timings: {} };
      },
      sleep: async () => {},
    },
  );
  assert.equal(res.valid, true);
  const cmp = res.comparison;
  // Measured 0 frameMs/layoutMs on orig survives as 0 (idle frame contract from M16).
  assert.equal(cmp.phases.frameMs.orig.n, 30);
  assert.equal(cmp.phases.frameMs.orig.p50, 0);
  assert.equal(cmp.phases.layoutMs.orig.p50, 0);
  // uploadMs alias feeds glUploadMs in the reducer.
  assert.equal(cmp.phases.glUploadMs.orig.n, 30);
  assert.equal(cmp.phases.glUploadMs.orig.p50, 2);
  // Null / absent phases remain unmeasured for both arms (n=0, null -- never 0).
  for (const field of ['planMs', 'buildMs', 'backdropMs', 'wallToSettled']) {
    assert.equal(cmp.phases[field].orig.n, 0, `orig ${field}`);
    assert.equal(cmp.phases[field].orig.p50, null, `orig ${field}`);
    assert.equal(cmp.phases[field].air.n, 0, `air ${field}`);
    assert.equal(cmp.phases[field].air.p50, null, `air ${field}`);
  }
  // Timings snapshot keeps layoutRan boolean passthrough.
  assert.equal(res.executedRuns[0].timings.layoutRan, false);
  // Allowed timing keys include the eight phase fields plus layoutRan/uploadMs alias.
  assert.deepEqual([...ABBA_TIMINGS_KEYS], [...PHASE_TIMING_FIELDS, 'layoutRan', 'uploadMs']);
  assert.equal(executor.calls.length, 0);
});

test('M30 runAbbaPairedRunner: malformed timing values fail closed (no silent coercion)', async () => {
  for (const badTimings of [
    { frameMs: '10' },
    { frameMs: NaN },
    { frameMs: Infinity },
    { frameMs: -1 },
    { layoutMs: -0.1 },
    { layoutRan: 'yes' },
    { uploadMs: '2' },
  ]) {
    const res = await runAbbaPairedRunner(
      { pairs: 15, windowValid: true },
      {
        executeRun: async ({ run }) => (run.runIndex === 0 ? { timings: badTimings } : { timings: { frameMs: 1 } }),
        sleep: async () => {},
      },
    );
    assert.equal(res.valid, false, JSON.stringify(badTimings));
    assert.equal(res.windowValid, false);
    assert.equal(res.comparison, null);
    assert.equal(res.executedCount, 0);
    assert.ok(res.reasons.length > 0);
  }
});

test('M30 runAbbaPairedRunner: unknown keys in timings / record / input / deps fail closed', async () => {
  const run = (executeRun, input = { pairs: 15, windowValid: true }, deps = {}) => runAbbaPairedRunner(
    input,
    { executeRun, sleep: async () => {}, ...deps },
  );

  const unknownTiming = await run(async () => ({ timings: { frameMs: 1, mysteryMs: 2 } }));
  assert.equal(unknownTiming.valid, false);
  assert.ok(unknownTiming.reasons.some((r) => r.includes('unknown key') && r.includes('mysteryMs')));

  const unknownRecord = await run(async () => ({ timings: { frameMs: 1 }, extra: true }));
  assert.equal(unknownRecord.valid, false);
  assert.ok(unknownRecord.reasons.some((r) => r.includes('unknown key') && r.includes('extra')));

  const unknownInput = await run(async () => ({ timings: {} }), { pairs: 15, n: 15 });
  assert.equal(unknownInput.valid, false);
  assert.ok(unknownInput.reasons.some((r) => r.includes('unknown key') && r.includes('"n"')));

  const unknownDep = await run(async () => ({ timings: {} }), { pairs: 15 }, { extraDep: 1 });
  assert.equal(unknownDep.valid, false);
  assert.ok(unknownDep.reasons.some((r) => r.includes('unknown key') && r.includes('extraDep')));
});

test('M30 runAbbaPairedRunner: invalid inputs / deps fail closed before any run executes', async () => {
  let called = 0;
  const executeRun = async () => { called += 1; return { timings: {} }; };

  for (const input of [
    { pairs: 14 },
    { pairs: ABBA_PAIRS_CAP + 1 },
    { pairs: 15, arms: ['same', 'same'] },
    { pairs: 15, arms: ['only'] },
    { pairs: 15, seed: -5 },
    { pairs: 15, bogus: 1 },
    null,
  ]) {
    const res = await runAbbaPairedRunner(input, { executeRun, sleep: async () => {} });
    assert.equal(res.valid, false, JSON.stringify(input));
    assert.equal(res.windowValid, false);
    assert.equal(res.comparison, null);
    assert.equal(res.executedCount, 0);
    assert.equal(res.plannedCount, 0);
  }
  assert.equal(called, 0);

  // Missing / wrong-typed deps.
  for (const deps of [{}, { executeRun: 'nope' }, { executeRun, sleep: 'nope' }, null, []]) {
    const res = await runAbbaPairedRunner({ pairs: 15 }, deps);
    assert.equal(res.valid, false);
    assert.equal(res.comparison, null);
    assert.equal(res.windowValid, false);
  }
  assert.equal(called, 0);
});

test('M30 runAbbaPairedRunner: executor throw or malformed record mid-run aborts and returns no comparison', async () => {
  const thrown = await runAbbaPairedRunner(
    { pairs: 15, windowValid: true },
    {
      executeRun: async ({ runIndex }) => {
        if (runIndex === 7) throw new Error('boom arm crashed');
        return { timings: { frameMs: 5 } };
      },
      sleep: async () => {},
    },
  );
  assert.equal(thrown.valid, false);
  assert.equal(thrown.windowValid, false);
  assert.equal(thrown.comparison, null);
  assert.equal(thrown.executedCount, 7);
  assert.equal(thrown.plannedCount, 60);
  assert.ok(thrown.reasons.some((r) => r.includes('run 7') && r.includes('boom arm crashed')));
  assert.deepEqual(thrown.abbaRuns, []);

  for (const badRecord of [null, 'x', 42, [], { timings: 'nope' }, { timings: [1, 2] }]) {
    const res = await runAbbaPairedRunner(
      { pairs: 15, windowValid: true },
      { executeRun: async () => badRecord, sleep: async () => {} },
    );
    assert.equal(res.valid, false, JSON.stringify(badRecord));
    assert.equal(res.comparison, null);
    assert.equal(res.windowValid, false);
    assert.ok(res.reasons.length > 0);
  }
});

test('M30 runAbbaPairedRunner: missing/null timings object is an all-unmeasured run (honest null, not malformed)', async () => {
  const res = await runAbbaPairedRunner(
    { pairs: 15, windowValid: true },
    { executeRun: async () => ({ timings: null }), sleep: async () => {} },
  );
  assert.equal(res.valid, true);
  assert.equal(res.windowValid, true);
  for (const field of PHASE_TIMING_FIELDS) {
    assert.equal(res.comparison.phases[field].orig.n, 0);
    assert.equal(res.comparison.phases[field].orig.p50, null);
    assert.equal(res.comparison.phases[field].air.n, 0);
  }
});

test('M30 runAbbaPairedRunner: custom arm labels are carried through plan, executor and reducer', async () => {
  const seen = [];
  const res = await runAbbaPairedRunner(
    { arms: ['dom-baseline', 'air'], pairs: 15, windowValid: true },
    {
      executeRun: async ({ arm, runIndex }) => {
        seen.push(arm);
        return { timings: { frameMs: arm === 'dom-baseline' ? 40 + (runIndex % 4) : 12 + (runIndex % 4) } };
      },
      sleep: async () => {},
    },
  );
  assert.equal(res.valid, true);
  assert.equal(res.windowValid, true);
  assert.equal(res.comparison.aArm, 'dom-baseline');
  assert.equal(res.comparison.bArm, 'air');
  assert.deepEqual(seen.slice(0, 4), ['dom-baseline', 'air', 'air', 'dom-baseline']);
  assert.equal(seen.length, 60);
  assert.ok(res.comparison.phases.frameMs['dom-baseline'].p50 > res.comparison.phases.frameMs.air.p50);
});
