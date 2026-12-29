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
  assert.equal(schedule.windowValid, false);
  assert.equal(buildAbbaPairedSchedule({ pairs: 15, windowValid: true }).windowValid, true);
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
    assert.equal(s.windowValid, false);
    assert.ok(s.reasons.length > 0);
  }
  assert.equal(buildAbbaPairedSchedule({ pairs: 15, windowValid: 'yes' }).valid, false);
  assert.equal(buildAbbaPairedSchedule({ pairs: 15, windowValid: true }).valid, true);
});

test('M30 buildAbbaPairedSchedule: non-plain objects, accessors, symbol keys and throwing proxies fail closed', () => {
  class ArmConfig { constructor() { this.pairs = 15; } }
  const withAccessor = { pairs: 15 };
  Object.defineProperty(withAccessor, 'seed', { enumerable: true, get() { return 7; } });
  const withSymbol = { pairs: 15, [Symbol('mystery')]: 1 };
  const throwingProxy = new Proxy({}, { getPrototypeOf() { throw new Error('prototype trap'); } });
  const ownKeysProxy = new Proxy({ pairs: 15 }, {
    getPrototypeOf() { return Object.prototype; },
    ownKeys() { throw new Error('ownKeys trap'); },
  });

  const cases = [
    ['Date', new Date()],
    ['Map', new Map([['pairs', 15]])],
    ['Set', new Set([15])],
    ['RegExp', /x/],
    ['class instance', new ArmConfig()],
    ['custom prototype (inherited props)', Object.create({ pairs: 15 })],
    ['accessor key', withAccessor],
    ['symbol key', withSymbol],
    ['throwing getPrototypeOf proxy', throwingProxy],
    ['throwing ownKeys proxy', ownKeysProxy],
  ];
  for (const [label, badInput] of cases) {
    const s = buildAbbaPairedSchedule(badInput);
    assert.equal(s.valid, false, `${label} input must fail closed`);
    assert.deepEqual(s.runs, [], label);
    assert.deepEqual(s.order, [], label);
    assert.equal(s.windowValid, false, label);
    assert.ok(s.reasons.length > 0, label);
  }

  // Inherited keys are never read as input: a plain object only has its own
  // enumerable data keys, so defaults apply when none are present.
  const empty = buildAbbaPairedSchedule({});
  assert.equal(empty.valid, true);
  assert.equal(empty.pairs, ABBA_MIN_PAIRS);
  assert.equal(empty.windowValid, false);

  // A null-prototype plain object is accepted (own data keys only).
  const nullProto = Object.assign(Object.create(null), { pairs: 15, seed: 7, windowValid: true });
  const ok = buildAbbaPairedSchedule(nullProto);
  assert.equal(ok.valid, true);
  assert.equal(ok.pairs, 15);
  assert.equal(ok.seed, 7);
  assert.equal(ok.windowValid, true);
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

test('M30 runAbbaPairedRunner: explicit timings:null is accepted per run, but zero measured phase samples across both arms fails closed', async () => {
  const allNull = await runAbbaPairedRunner(
    { pairs: 15, windowValid: true },
    { executeRun: async () => ({ timings: null }), sleep: async () => {} },
  );
  // Every scheduled run executed and the record was not treated as malformed
  // (explicit null is an all-unmeasured run), but an all-unmeasured comparison
  // must not claim valid/windowValid:true.
  assert.equal(allNull.valid, false);
  assert.equal(allNull.windowValid, false);
  assert.equal(allNull.comparison, null);
  assert.equal(allNull.executedCount, 60);
  assert.equal(allNull.plannedCount, 60);
  assert.ok(allNull.reasons.some((r) => r.includes('zero measured phase samples')), JSON.stringify(allNull.reasons));
  assert.ok(!allNull.reasons.some((r) => r.includes('must be') || r.includes('unknown key') || r.includes('malformed')));

  // {} timings (own key present, no phase published) is likewise accepted per
  // run and fails closed only at the zero-measured gate.
  const emptyTimings = await runAbbaPairedRunner(
    { pairs: 15, windowValid: true },
    { executeRun: async () => ({ timings: {} }), sleep: async () => {} },
  );
  assert.equal(emptyTimings.valid, false);
  assert.equal(emptyTimings.windowValid, false);
  assert.equal(emptyTimings.comparison, null);
  assert.equal(emptyTimings.executedCount, 60);
  assert.ok(emptyTimings.reasons.some((r) => r.includes('zero measured phase samples')));

  // layoutRan is a boolean flag, not a phase timing: alone it is still zero
  // measured phase samples -> fail closed.
  const layoutRanOnly = await runAbbaPairedRunner(
    { pairs: 15, windowValid: true },
    { executeRun: async () => ({ timings: { layoutRan: false } }), sleep: async () => {} },
  );
  assert.equal(layoutRanOnly.valid, false);
  assert.equal(layoutRanOnly.windowValid, false);
  assert.equal(layoutRanOnly.comparison, null);
  assert.ok(layoutRanOnly.reasons.some((r) => r.includes('zero measured phase samples')));

  // One measured phase sample anywhere across both arms (even a measured 0)
  // is enough to run the comparison.
  const oneSample = await runAbbaPairedRunner(
    { pairs: 15, windowValid: true },
    {
      executeRun: async ({ runIndex }) => (runIndex === 59 ? { timings: { frameMs: 0, layoutRan: false } } : { timings: null }),
      sleep: async () => {},
    },
  );
  assert.equal(oneSample.valid, true);
  assert.equal(oneSample.windowValid, true);
  assert.equal(oneSample.measuredPhaseSamples, 1);
  // runIndex 59 is position 3 of the ABBA block -> arm A ('orig').
  assert.equal(oneSample.comparison.phases.frameMs.orig.n, 1);
  assert.equal(oneSample.comparison.phases.frameMs.orig.p50, 0);
  assert.equal(oneSample.comparison.phases.frameMs.air.n, 0);
  assert.equal(oneSample.comparison.phases.layoutMs.orig.n, 0);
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
test('M30 runAbbaPairedRunner: validated windowValid is snapshotted before async execution (caller mutation cannot flip the claim)', async () => {
  // windowValid:false mutated to true by the executor on its first call.
  const inputFalse = { pairs: 15, windowValid: false };
  const mutatedFalse = await runAbbaPairedRunner(inputFalse, {
    executeRun: async ({ runIndex }) => {
      inputFalse.windowValid = true;
      return { timings: { frameMs: 1 + (runIndex % 4) } };
    },
    sleep: async () => {},
  });
  assert.equal(mutatedFalse.valid, true);
  assert.equal(mutatedFalse.cleanWindowClaimed, false);
  assert.equal(mutatedFalse.windowValid, false);
  assert.equal(mutatedFalse.comparison.windowValid, false);
  assert.equal(mutatedFalse.schedule.windowValid, false);
  assert.ok(mutatedFalse.reasons.some((r) => r.includes('reference-only')));

  // windowValid absent, mutated to true mid-run.
  const inputAbsent = { pairs: 15 };
  const mutatedAbsent = await runAbbaPairedRunner(inputAbsent, {
    executeRun: async ({ runIndex }) => {
      inputAbsent.windowValid = true;
      return { timings: { frameMs: 1 + (runIndex % 4) } };
    },
    sleep: async () => {},
  });
  assert.equal(mutatedAbsent.valid, true);
  assert.equal(mutatedAbsent.cleanWindowClaimed, false);
  assert.equal(mutatedAbsent.windowValid, false);
  assert.equal(mutatedAbsent.comparison.windowValid, false);
  assert.equal(mutatedAbsent.schedule.windowValid, false);

  // windowValid:true mutated to false mid-run must not revoke the validated claim.
  const inputTrue = { pairs: 15, windowValid: true };
  const mutatedTrue = await runAbbaPairedRunner(inputTrue, {
    executeRun: async ({ runIndex }) => {
      inputTrue.windowValid = false;
      return { timings: { frameMs: 1 + (runIndex % 4) } };
    },
    sleep: async () => {},
  });
  assert.equal(mutatedTrue.valid, true);
  assert.equal(mutatedTrue.cleanWindowClaimed, true);
  assert.equal(mutatedTrue.windowValid, true);
  assert.equal(mutatedTrue.comparison.windowValid, true);
  assert.equal(mutatedTrue.schedule.windowValid, true);

  // The caller's input object is not frozen by the runner, but its post-run
  // state is irrelevant: the result always reflects the validated snapshot.
  assert.equal(inputFalse.windowValid, true);
  assert.equal(inputTrue.windowValid, false);
});

test('M30 runAbbaPairedRunner: non-plain records/timings, missing timings, accessors and symbol keys fail closed (never reject)', async () => {
  const runWith = (executeRun) => runAbbaPairedRunner(
    { pairs: 15, windowValid: true },
    { executeRun, sleep: async () => {} },
  );

  class RecordLike { constructor() { this.timings = { frameMs: 1 }; } }
  const accessorRecord = { get timings() { throw new Error('getter exploded'); } };
  const accessorTimings = { timings: { get frameMs() { throw new Error('inner getter'); } } };
  const symbolRecord = { timings: { frameMs: 1 }, [Symbol('extra')]: true };
  const symbolTimings = { timings: { frameMs: 1, [Symbol('extra')]: true } };
  const throwingProxyRecord = new Proxy({}, { getPrototypeOf() { throw new Error('prototype trap'); } });
  const throwingOwnKeysRecord = new Proxy({ timings: { frameMs: 1 } }, {
    getPrototypeOf() { return Object.prototype; },
    ownKeys() { throw new Error('ownKeys trap'); },
  });

  const cases = [
    ['Date record', new Date()],
    ['Map record', new Map([['timings', { frameMs: 1 }]])],
    ['Set record', new Set()],
    ['class instance record', new RecordLike()],
    ['missing timings key', {}],
    ['timings: undefined', { timings: undefined }],
    ['Map timings', { timings: new Map([['frameMs', 5]]) }],
    ['Date timings', { timings: new Date() }],
    ['accessor record', accessorRecord],
    ['accessor timings', accessorTimings],
    ['symbol key on record', symbolRecord],
    ['symbol key on timings', symbolTimings],
    ['throwing getPrototypeOf proxy record', throwingProxyRecord],
    ['throwing ownKeys proxy record', throwingOwnKeysRecord],
  ];

  for (const [label, badRecord] of cases) {
    // Awaiting directly asserts the API promise resolves (getters/traps must
    // not reject out of the runner).
    const res = await runWith(async () => badRecord);
    assert.equal(res.valid, false, `${label} must fail closed`);
    assert.equal(res.windowValid, false, label);
    assert.equal(res.comparison, null, label);
    assert.equal(res.executedCount, 0, label);
    assert.equal(res.abbaRuns.length, 0, label);
    assert.ok(res.reasons.length > 0, label);
  }

  // Missing own timings key is reported distinctly from an explicit null.
  const missing = await runWith(async () => ({}));
  assert.ok(missing.reasons.some((r) => r.includes('own `timings` property')), JSON.stringify(missing.reasons));
  const mapTimings = await runWith(async () => ({ timings: new Map([['frameMs', 5]]) }));
  assert.ok(mapTimings.reasons.some((r) => r.includes('timings must be a plain object')), JSON.stringify(mapTimings.reasons));
  const getter = await runWith(async () => accessorRecord);
  assert.ok(getter.reasons.some((r) => r.includes('accessor') && r.includes('timings')), JSON.stringify(getter.reasons));

  // A non-plain record arriving mid-run aborts at that run with no comparison.
  const midRun = await runWith(async ({ runIndex }) => (runIndex === 3 ? new Date() : { timings: { frameMs: 1 } }));
  assert.equal(midRun.valid, false);
  assert.equal(midRun.windowValid, false);
  assert.equal(midRun.comparison, null);
  assert.equal(midRun.executedCount, 3);
  assert.equal(midRun.plannedCount, 60);
  assert.ok(midRun.reasons.some((r) => r.includes('run 3')));

  // Non-plain modules / input for the runner fail closed before any run.
  let called = 0;
  const executeRun = async () => { called += 1; return { timings: { frameMs: 1 } }; };
  for (const badInput of [new Date(), new Map([['pairs', 15]]), new Set()]) {
    const res = await runAbbaPairedRunner(badInput, { executeRun, sleep: async () => {} });
    assert.equal(res.valid, false);
    assert.equal(res.windowValid, false);
    assert.equal(res.comparison, null);
    assert.equal(res.plannedCount, 0);
  }
  // deps with accessor / symbol keys / class instance fail closed.
  const accessorDeps = { sleep: async () => {} };
  Object.defineProperty(accessorDeps, 'executeRun', {
    enumerable: true,
    get() { return executeRun; },
  });
  const symbolDeps = { executeRun, [Symbol('extra')]: 1 };
  class DepsClass { constructor() { this.executeRun = executeRun; this.sleep = async () => {}; } }
  for (const badDeps of [accessorDeps, symbolDeps, new DepsClass(), new Map()]) {
    const res = await runAbbaPairedRunner({ pairs: 15 }, badDeps);
    assert.equal(res.valid, false);
    assert.equal(res.windowValid, false);
    assert.equal(res.comparison, null);
  }
  assert.equal(called, 0);
});