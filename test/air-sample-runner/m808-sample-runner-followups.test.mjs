// M808 (wave19 follow-ups to M738/M762/M766/M715): three concrete in-scope
// gaps in the sample runner.
//  1. Stable-tier wait: M738 settled on a single equal backing pair; an
//     auto-quality tier step lands only after a multi-frame average crosses
//     its threshold (M715), so two equal reads could precede a resize. The
//     settle gate is now a streak of identical reads (width/height/canvasId,
//     DEFAULT_STAGE_SETTLE_STABLE_READS=5) over a larger budget (60 polls).
//  2. Orphan Chrome/profile cleanup: `removeDirWithRetry` results were
//     discarded, so a profile surviving cleanup was invisible, and a killed
//     runner left its temp profile forever. The report now carries
//     `profileCleanup` evidence and dead-owner stale profiles are swept.
//  3. Diagnostics fidelity: M737 held-clock counters + M763 held-clock
//     fields on the gate block, and `compositeCalls` /
//     `compositeBackdropRuns` / `loopTicks` on the frames split, were
//     dropped by shaping (M766 contract extension). Recorded-only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  captureSampleScreenshot,
  parseStageSettleResult,
  buildStageSettleExpression,
  DEFAULT_STAGE_SETTLE_EXPRESSION,
  DEFAULT_STAGE_SETTLE_STABLE_READS,
  DEFAULT_STAGE_SETTLE_MAX_POLLS,
} from '../../tools/air-sample-runner/screenshot.mjs';
import {
  buildSampleReport,
  captureSampleInChrome,
  shapeDiagnosticsSummary,
  shapeProfileCleanupEvidence,
  sweepStaleRunnerProfiles,
} from '../../tools/air-sample-runner/run-sample.mjs';
import {
  createFakeChromeChild,
  createFakeCdpFactory,
  makePassingProbe,
  makePassingSample,
  makePassingScreenshotBytes,
} from './fixtures.mjs';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 8, 9]);
const PNG_B64 = Buffer.from(PNG_BYTES).toString('base64');
const NO_SETTLE = { settleExpression: false };

// ---------------------------------------------------------------------------
// 1. Stable-tier wait (screenshot settle streak)
// ---------------------------------------------------------------------------

test('m808 settle: defaults are a 5-read streak over a 60-poll budget, overridable per call', () => {
  assert.equal(DEFAULT_STAGE_SETTLE_STABLE_READS, 5);
  assert.equal(DEFAULT_STAGE_SETTLE_MAX_POLLS, 60);
  assert.ok(buildStageSettleExpression().includes(`streak >= ${DEFAULT_STAGE_SETTLE_STABLE_READS}`));
  assert.ok(buildStageSettleExpression().includes(`polls >= ${DEFAULT_STAGE_SETTLE_MAX_POLLS}`));
  const custom = buildStageSettleExpression({ stableReads: 2, maxPolls: 30 });
  assert.ok(custom.includes('streak >= 2'));
  assert.ok(custom.includes('polls >= 30'));
  // Junk options fall back to defaults (never a 0-streak instant settle).
  const junk = buildStageSettleExpression({ stableReads: 0, maxPolls: -1 });
  assert.ok(junk.includes(`streak >= ${DEFAULT_STAGE_SETTLE_STABLE_READS}`));
  assert.ok(junk.includes(`polls >= ${DEFAULT_STAGE_SETTLE_MAX_POLLS}`));
  // DEFAULT stays the default-built expression.
  assert.equal(DEFAULT_STAGE_SETTLE_EXPRESSION, buildStageSettleExpression());
});

function runSettleExpressionText(expression, canvasesById = {}, allCanvases = []) {
  const queue = [];
  const document = {
    getElementById: (id) => (Object.prototype.hasOwnProperty.call(canvasesById, id) ? canvasesById[id] : null),
    querySelectorAll: (sel) => (sel === 'canvas' ? allCanvases : []),
    querySelector: (sel) => (sel === 'canvas' ? (allCanvases[0] || null) : null),
  };
  const requestAnimationFrame = (cb) => { queue.push(cb); return queue.length; };
  let settledValue = null;
  const promise = new Function('document', 'requestAnimationFrame', `return (${expression});`)(
    document,
    requestAnimationFrame,
  );
  promise.then((v) => { settledValue = v; });
  return {
    queue,
    async drain(maxTicks = 90) {
      for (let i = 0; i < maxTicks && queue.length > 0; i += 1) {
        const cb = queue.shift();
        cb();
        await Promise.resolve();
      }
      await Promise.resolve();
      await Promise.resolve();
      return settledValue === null ? null : JSON.parse(settledValue);
    },
  };
}

function fakeStageCanvas(width, height, id = 'stage') {
  return {
    id,
    width,
    height,
    clientWidth: width,
    clientHeight: height,
    getBoundingClientRect: () => ({ width, height }),
  };
}

test('m808 settle: a tier step after two equal reads does not settle early — the streak restarts', async () => {
  const stage = fakeStageCanvas(700, 525);
  const world = runSettleExpressionText(DEFAULT_STAGE_SETTLE_EXPRESSION, { stage }, [stage]);
  // Polls 1-2 read the pre-step tier (700x525): M738 would have settled here.
  world.queue.shift()();
  world.queue.shift()();
  // The auto-quality average crosses its threshold: tier step resizes backing.
  stage.width = 595;
  stage.height = 446;
  const result = await world.drain(70);
  assert.ok(result, 'settle expression must resolve');
  assert.equal(result.stable, true);
  // 2 pre-step reads (streak 2, then reset) + 5 post-step reads = poll 7.
  assert.equal(result.polls, 7);
  assert.deepEqual(result.stageBacking, { width: 595, height: 446, canvasId: 'stage' });
});

test('m808 settle: canvasId swap resets the streak even at identical size', async () => {
  const stage = fakeStageCanvas(700, 525, 'stage');
  const airCanvas = fakeStageCanvas(700, 525, 'air-canvas');
  const world = runSettleExpressionText(DEFAULT_STAGE_SETTLE_EXPRESSION, { stage, 'air-canvas': airCanvas }, [stage, airCanvas]);
  // Two reads on #stage, then the game removes #stage and only #air-canvas
  // (same size) remains: same dimensions, different picked canvas.
  world.queue.shift()();
  world.queue.shift()();
  // Simulate the swap by hiding #stage (0x0) so the picker falls to #air-canvas.
  stage.width = 0;
  stage.height = 0;
  const result = await world.drain(70);
  assert.ok(result, 'settle expression must resolve');
  assert.equal(result.stable, true);
  assert.equal(result.stageBacking.canvasId, 'air-canvas');
  // 2 reads on stage + 5 reads on air-canvas = poll 7 (no carry-over).
  assert.equal(result.polls, 7);
});

test('m808 settle: captureSampleScreenshot forwards settleStableReads/settleMaxPolls to the expression', async () => {
  const seen = [];
  const cdp = {
    async send(method, params = {}) {
      seen.push({ method, params });
      const expr = String(params.expression || '');
      if (method === 'Runtime.evaluate' && expr.includes('streak')) {
        seen.push({ settleExpression: expr });
        return { result: { value: JSON.stringify({ ok: true, stable: true, polls: 2, stageBacking: { width: 700, height: 525, canvasId: 'stage' } }) } };
      }
      if (method === 'Runtime.evaluate') return { result: { value: true } };
      if (method === 'Page.captureScreenshot') return { data: PNG_B64 };
      return {};
    },
  };
  const shot = await captureSampleScreenshot(cdp, 'sess', { settleStableReads: 2, settleMaxPolls: 30 });
  assert.equal(shot.via, 'cdp');
  const settleCall = seen.find((c) => c.settleExpression);
  assert.ok(settleCall, 'settle expression must have run');
  assert.ok(settleCall.settleExpression.includes('streak >= 2'));
  assert.ok(settleCall.settleExpression.includes('polls >= 30'));
  // Default capture builds the default streak expression.
  const seenDefault = [];
  const cdpDefault = {
    async send(method, params = {}) {
      const expr = String(params.expression || '');
      if (method === 'Runtime.evaluate' && expr.includes('streak')) {
        seenDefault.push(expr);
        return { result: { value: JSON.stringify({ ok: true, stable: true, polls: 5, stageBacking: { width: 700, height: 525 } }) } };
      }
      if (method === 'Runtime.evaluate') return { result: { value: true } };
      if (method === 'Page.captureScreenshot') return { data: PNG_B64 };
      return {};
    },
  };
  await captureSampleScreenshot(cdpDefault, 'sess');
  assert.ok(seenDefault[0].includes(`streak >= ${DEFAULT_STAGE_SETTLE_STABLE_READS}`));
  // Explicit settleExpression still wins verbatim.
  const seenCustom = [];
  const cdpCustom = {
    async send(method, params = {}) {
      const expr = String(params.expression || '');
      if (method === 'Runtime.evaluate' && expr === 'CUSTOM_SETTLE') {
        seenCustom.push(expr);
        return { result: { value: JSON.stringify({ ok: true, stable: true, polls: 1, stageBacking: { width: 1, height: 1 } }) } };
      }
      if (method === 'Runtime.evaluate') return { result: { value: true } };
      if (method === 'Page.captureScreenshot') return { data: PNG_B64 };
      return {};
    },
  };
  await captureSampleScreenshot(cdpCustom, 'sess', { settleExpression: 'CUSTOM_SETTLE', settleStableReads: 2 });
  assert.deepEqual(seenCustom, ['CUSTOM_SETTLE']);
  void NO_SETTLE;
});

test('m808 settle: parseStageSettleResult still never reports stable on null backing', () => {
  const parsed = parseStageSettleResult(JSON.stringify({
    ok: true, stable: true, polls: 5, stageBacking: { width: null, height: null, canvasId: null },
  }));
  assert.equal(parsed.stable, false);
});

// ---------------------------------------------------------------------------
// 2. Diagnostics fidelity (held clock + composite/loop counters)
// ---------------------------------------------------------------------------

function sampleWithDiagnostics(patch) {
  const base = makePassingSample();
  return { ...base, diagnostics: { ...base.diagnostics, ...patch } };
}

test('m808 diagnostics: M737 held-clock gate counters and M763 held-clock fields are exposed', () => {
  const summary = shapeDiagnosticsSummary(sampleWithDiagnostics({
    imageResources: {
      state: 'ready',
      pending: 0,
      gate: {
        timeoutMs: 5000, pendingSince: null, elapsedMs: 0, timedOut: false,
        oldestPendingAgeMs: null, timeouts: 0, failOpenFrames: 0,
        heldTicks: 12, heldMsLast: 640, heldMsTotal: 2140,
        holdClock: true, clockHeld: false, heldElapsedMs: 0, heldMs: 2140,
      },
    },
  }));
  const gate = summary.imageResources.gate;
  assert.equal(gate.heldTicks, 12);
  assert.equal(gate.heldMsLast, 640);
  assert.equal(gate.heldMsTotal, 2140);
  assert.equal(gate.holdClock, true);
  assert.equal(gate.clockHeld, false);
  assert.equal(gate.heldElapsedMs, 0);
  assert.equal(gate.heldMs, 2140);
});

test('m808 diagnostics: compositeCalls/compositeBackdropRuns/loopTicks mirror the frames split', () => {
  const summary = shapeDiagnosticsSummary(sampleWithDiagnostics({
    frames: {
      renderCalls: 5, renderedFrames: 5, uploadedFrames: 5, presentedFrames: 5,
      compositeCalls: 5, compositeBackdropRuns: 3, loopTicks: 5,
    },
  }));
  assert.equal(summary.compositeCalls, 5);
  assert.equal(summary.compositeBackdropRuns, 3);
  assert.equal(summary.loopTicks, 5);
});

test('m808 diagnostics: absent/junk held-clock and composite fields stay null (never fabricated)', () => {
  const absent = shapeDiagnosticsSummary(makePassingSample());
  assert.equal(absent.compositeCalls, null);
  assert.equal(absent.compositeBackdropRuns, null);
  assert.equal(absent.loopTicks, null);
  // Default fixture has no imageResources gate at all.
  assert.equal(absent.imageResources, null);

  const junk = shapeDiagnosticsSummary(sampleWithDiagnostics({
    frames: { renderedFrames: 5, compositeCalls: '5', compositeBackdropRuns: Number.NaN, loopTicks: null },
    imageResources: {
      gate: { heldTicks: '12', heldMsLast: '640', heldMsTotal: {}, holdClock: 'true', clockHeld: 1, heldElapsedMs: '0', heldMs: undefined },
    },
  }));
  assert.equal(junk.compositeCalls, null);
  assert.equal(junk.compositeBackdropRuns, null);
  assert.equal(junk.loopTicks, null);
  assert.equal(junk.imageResources.gate.heldTicks, null);
  assert.equal(junk.imageResources.gate.heldMsLast, null);
  assert.equal(junk.imageResources.gate.heldMsTotal, null);
  assert.equal(junk.imageResources.gate.holdClock, null);
  assert.equal(junk.imageResources.gate.clockHeld, null);
  assert.equal(junk.imageResources.gate.heldElapsedMs, null);
  assert.equal(junk.imageResources.gate.heldMs, null);
});

test('m1426 diagnostics: compositeSnapshotCalls/compositeSnapshotBackdropRuns and a bounded backdropGates summary survive projection', () => {
  const summary = shapeDiagnosticsSummary(sampleWithDiagnostics({
    frames: {
      renderCalls: 5, renderedFrames: 5, uploadedFrames: 5, presentedFrames: 5,
      compositeCalls: 0, compositeBackdropRuns: 14,
      compositeSnapshotCalls: 14, compositeSnapshotBackdropRuns: 14,
      loopTicks: 5,
    },
    backdropGates: {
      hasCompositeSnapshotFn: true,
      compositeHookSnapshotCallCount: 14,
      compositeHookSnapshotResultType: 'non-null',
      compositeHookCallCount: 0,
      lastSplitReason: 'root-id',
      fullPlanBackdropBlursLen: 1,
      // Everything below must be dropped by the bounded projection.
      compositeHookLastPresentError: new Error('should not survive'),
      backdropItems: [{ itemIndex: 0 }],
      nested: { present() {} },
      fn: () => {},
    },
  }));
  assert.equal(summary.compositeSnapshotCalls, 14);
  assert.equal(summary.compositeSnapshotBackdropRuns, 14);
  assert.equal(summary.compositeBackdropRuns, 14);
  assert.deepEqual(summary.backdropGates, {
    hasCompositeSnapshotFn: true,
    compositeHookSnapshotCallCount: 14,
    compositeHookSnapshotResultType: 'non-null',
    compositeHookCallCount: 0,
    lastSplitReason: 'root-id',
    fullPlanBackdropBlursLen: 1,
  });
  // Shaped output stays JSON-safe (no functions / Errors leak through).
  assert.deepEqual(JSON.parse(JSON.stringify(summary.backdropGates)), summary.backdropGates);
});

test('m1426 diagnostics: absent/junk snapshot counters and backdropGates stay null (never fabricated)', () => {
  const absent = shapeDiagnosticsSummary(makePassingSample());
  assert.equal(absent.compositeSnapshotCalls, null);
  assert.equal(absent.compositeSnapshotBackdropRuns, null);
  assert.equal(absent.backdropGates, null);

  const junk = shapeDiagnosticsSummary(sampleWithDiagnostics({
    frames: {
      renderedFrames: 5,
      compositeSnapshotCalls: '14', compositeSnapshotBackdropRuns: Number.NaN,
    },
    backdropGates: {
      hasCompositeSnapshotFn: 'yes',
      compositeHookSnapshotCallCount: '14',
      compositeHookSnapshotResultType: 42,
      compositeHookCallCount: Number.POSITIVE_INFINITY,
      lastSplitReason: { reason: 'root-id' },
      fullPlanBackdropBlursLen: '1',
      extraArray: [1, 2, 3],
    },
  }));
  assert.equal(junk.compositeSnapshotCalls, null);
  assert.equal(junk.compositeSnapshotBackdropRuns, null);
  assert.deepEqual(junk.backdropGates, {
    hasCompositeSnapshotFn: null,
    compositeHookSnapshotCallCount: null,
    compositeHookSnapshotResultType: null,
    compositeHookCallCount: null,
    lastSplitReason: null,
    fullPlanBackdropBlursLen: null,
  });

  // A non-object gates source (array/string) shapes to null, never copied.
  const arrayGates = shapeDiagnosticsSummary(sampleWithDiagnostics({ backdropGates: [1, 2] }));
  assert.equal(arrayGates.backdropGates, null);
});

test('m1426 report: snapshot counters + backdropGates summary are recorded-only (never fail a passing report)', () => {
  const report = buildSampleReport({
    gameId: 'clash-royale',
    baseUrl: 'http://127.0.0.1:0',
    sample: sampleWithDiagnostics({
      frames: {
        renderCalls: 5, renderedFrames: 5, uploadedFrames: 5, presentedFrames: 5,
        compositeCalls: 0, compositeBackdropRuns: 14,
        compositeSnapshotCalls: 14, compositeSnapshotBackdropRuns: 14,
        loopTicks: 5,
      },
      backdropGates: {
        hasCompositeSnapshotFn: true,
        compositeHookSnapshotCallCount: 14,
        compositeHookSnapshotResultType: 'non-null',
        compositeHookCallCount: 0,
        lastSplitReason: 'root-id',
        fullPlanBackdropBlursLen: 1,
      },
    }),
    probe: makePassingProbe(),
    screenshotBytes: makePassingScreenshotBytes(),
    consoleMessages: [],
    pageErrors: [],
  }, { minFrames: 3 });
  assert.equal(report.diagnostics.compositeSnapshotCalls, 14);
  assert.equal(report.diagnostics.compositeSnapshotBackdropRuns, 14);
  assert.equal(report.diagnostics.backdropGates.hasCompositeSnapshotFn, true);
  assert.equal(report.diagnostics.backdropGates.compositeHookSnapshotCallCount, 14);
  assert.equal(report.pass, true);
});

test('m808 report: held-clock/composite evidence is recorded but never fails a passing report', () => {
  const report = buildSampleReport({
    gameId: 'boxhead',
    baseUrl: 'http://127.0.0.1:0',
    sample: sampleWithDiagnostics({
      frames: {
        renderCalls: 5, renderedFrames: 5, uploadedFrames: 5, presentedFrames: 5,
        compositeCalls: 4, compositeBackdropRuns: 0, loopTicks: 5,
      },
      imageResources: {
        state: 'pending', pending: 1, gatedFrames: 9,
        gate: { heldTicks: 9, heldMsLast: 3000, heldMsTotal: 3000, holdClock: false, clockHeld: true, heldElapsedMs: 1200, heldMs: 3000 },
      },
    }),
    probe: makePassingProbe(),
    screenshotBytes: makePassingScreenshotBytes(),
    consoleMessages: [],
    pageErrors: [],
  }, { minFrames: 3 });
  assert.equal(report.diagnostics.imageResources.gate.heldMsTotal, 3000);
  assert.equal(report.diagnostics.imageResources.gate.clockHeld, true);
  assert.equal(report.diagnostics.compositeBackdropRuns, 0);
  assert.equal(report.diagnostics.loopTicks, 5);
  assert.equal(report.pass, true);
});

// ---------------------------------------------------------------------------
// 3. Orphan profile cleanup evidence + stale sweep
// ---------------------------------------------------------------------------

test('m808 profileCleanup shaping: attempted/removed/kept/callerOwned, junk stays null-safe', () => {
  assert.deepEqual(
    shapeProfileCleanupEvidence({ removed: true, path: '/tmp/x' }, { userDataDir: '/tmp/x' }),
    { attempted: true, removed: true, keptProfile: false, callerOwned: false, path: '/tmp/x' },
  );
  assert.deepEqual(
    shapeProfileCleanupEvidence({ removed: false }, { userDataDir: '/tmp/x' }),
    { attempted: true, removed: false, keptProfile: false, callerOwned: false, path: '/tmp/x' },
  );
  // No cleanup result (captureFn flow / pre-M808): no attempt fabricated.
  assert.deepEqual(
    shapeProfileCleanupEvidence(null, {}),
    { attempted: false, removed: null, keptProfile: false, callerOwned: false, path: null },
  );
  // Kept on purpose: not an attempt, keptProfile flagged.
  assert.deepEqual(
    shapeProfileCleanupEvidence(null, { keepProfile: true, userDataDir: '/tmp/keep' }),
    { attempted: false, removed: null, keptProfile: true, callerOwned: false, path: '/tmp/keep' },
  );
  // Caller-owned dir: never attempted by the runner.
  assert.deepEqual(
    shapeProfileCleanupEvidence(null, { ownsUserDataDir: false, userDataDir: '/tmp/theirs' }),
    { attempted: false, removed: null, keptProfile: false, callerOwned: true, path: '/tmp/theirs' },
  );
  // Junk cleanup result: attempted only when a result object exists.
  assert.equal(shapeProfileCleanupEvidence({ removed: 'yes' }, {}).removed, null);
  assert.equal(shapeProfileCleanupEvidence('junk', {}).attempted, true);
  assert.equal(shapeProfileCleanupEvidence('junk', {}).removed, null);
});

test('m808 report: profileCleanup block is recorded-only (survivor does not fail a passing report)', () => {
  const report = buildSampleReport({
    gameId: 'brick-breaker',
    baseUrl: 'http://127.0.0.1:0',
    sample: makePassingSample(),
    probe: makePassingProbe(),
    screenshotBytes: makePassingScreenshotBytes(),
    consoleMessages: [],
    pageErrors: [],
    profileCleanup: { removed: false, path: '/tmp/leftover' },
    profileCleanupPath: '/tmp/leftover',
  }, { minFrames: 3 });
  assert.deepEqual(report.profileCleanup, {
    attempted: true, removed: false, keptProfile: false, callerOwned: false, path: '/tmp/leftover',
  });
  assert.equal(report.pass, true);
});

function withTempRoot(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm808-sweep-'));
  try {
    return fn(root);
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function makeSweepProfile(root, name, pidText) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'marker.txt'), 'x', 'utf8');
  if (pidText !== null) fs.writeFileSync(path.join(dir, 'air-sample-runner.pid'), pidText, 'utf8');
  return dir;
}

test('m808 sweep: dead-owner profiles removed, live-owner and untagged profiles kept', () => {
  withTempRoot((root) => {
    const dead = makeSweepProfile(root, 'air-sample-runner-dead', '999999\n');
    const liveOwn = makeSweepProfile(root, 'air-sample-runner-live', '111\n');
    const untagged = makeSweepProfile(root, 'air-sample-runner-untagged', null);
    const foreign = makeSweepProfile(root, 'other-tool-profile', '999999\n');
    const summary = sweepStaleRunnerProfiles({
      tempRoot: root,
      isAlive: (pid) => pid === 111,
    });
    assert.equal(summary.scanned, 3);
    assert.equal(summary.removed, 1);
    assert.equal(summary.skippedLive, 1);
    assert.equal(summary.skippedNoPid, 1);
    assert.equal(summary.errors, 0);
    assert.equal(fs.existsSync(dead), false);
    assert.equal(fs.existsSync(liveOwn), true);
    assert.equal(fs.existsSync(untagged), true);
    assert.equal(fs.existsSync(foreign), true);
  });
});

test('m808 sweep: junk pid markers count as no-pid; remove failure counts as error, never throws', () => {
  withTempRoot((root) => {
    const junkPid = makeSweepProfile(root, 'air-sample-runner-junkpid', 'not-a-pid\n');
    const stubborn = makeSweepProfile(root, 'air-sample-runner-stubborn', '424242\n');
    const summary = sweepStaleRunnerProfiles({
      tempRoot: root,
      isAlive: () => false,
      removeDirFn: (dir) => {
        if (dir === stubborn) return { removed: false, path: dir };
        return { removed: true, path: dir };
      },
    });
    assert.equal(summary.skippedNoPid, 1);
    assert.equal(summary.errors, 1);
    assert.equal(summary.removed, 0);
    assert.equal(fs.existsSync(junkPid), true);
    assert.equal(fs.existsSync(stubborn), true);
  });
  // Missing temp root: zero summary, no throw.
  const missing = sweepStaleRunnerProfiles({ tempRoot: path.join(os.tmpdir(), 'm808-no-such-dir-xyz') });
  assert.deepEqual(missing, { scanned: 0, removed: 0, skippedLive: 0, skippedNoPid: 0, errors: 0 });
});

test('m808 capture: fresh profile gets an owner-pid marker, cleanup result rides back to the caller', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm808-profile-'));
  try {
    const child = createFakeChromeChild();
    const cdpFactory = createFakeCdpFactory({});
    const result = await captureSampleInChrome({
      chromePath: 'C:/fake/chrome.exe',
      url: 'http://127.0.0.1:0/runner',
      timeoutMs: 5000,
      tempRoot: tmpRoot,
      sweepStaleProfiles: false,
    }, {
      spawn: () => child,
      fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
      cdpFactory,
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 2))),
    });
    assert.ok(result.profileCleanupPath && result.profileCleanupPath.startsWith(tmpRoot));
    // Owned profile removed in finally; the result object carries the verdict.
    assert.equal(result.profileCleanup && result.profileCleanup.removed, true);
    assert.equal(result.profileCleanupKept, false);
    assert.equal(result.profileCleanupCallerOwned, false);
    assert.equal(fs.existsSync(result.profileCleanupPath), false);

    // The pid marker is written at profile creation: observe it mid-run by
    // capturing with keepProfile and reading the surviving dir.
    const child2 = createFakeChromeChild();
    const cdpFactory2 = createFakeCdpFactory({});
    const kept = await captureSampleInChrome({
      chromePath: 'C:/fake/chrome.exe',
      url: 'http://127.0.0.1:0/runner',
      timeoutMs: 5000,
      tempRoot: tmpRoot,
      keepProfile: true,
      sweepStaleProfiles: false,
    }, {
      spawn: () => child2,
      fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
      cdpFactory: cdpFactory2,
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 2))),
    });
    assert.equal(kept.profileCleanup, null);
    assert.equal(kept.profileCleanupKept, true);
    const marker = path.join(kept.profileCleanupPath, 'air-sample-runner.pid');
    assert.equal(fs.existsSync(marker), true);
    assert.equal(Number(fs.readFileSync(marker, 'utf8').trim()), process.pid);
    const shaped = shapeProfileCleanupEvidence(kept.profileCleanup, {
      keepProfile: kept.profileCleanupKept,
      ownsUserDataDir: !kept.profileCleanupCallerOwned,
      userDataDir: kept.profileCleanupPath,
    });
    assert.deepEqual(shaped, {
      attempted: false, removed: null, keptProfile: true, callerOwned: false, path: kept.profileCleanupPath,
    });
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
