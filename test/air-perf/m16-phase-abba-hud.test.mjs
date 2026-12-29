import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  PHASE_TIMING_FIELDS,
  shapePhaseTimings,
  buildAbbaOrder,
  summarizeAbbaComparison,
  ABBA_PAIRS_CAP,
} from '../../tools/air-perf/pure-stats.mjs';
import { computeWindowSummary } from '../../tools/air-perf/harness.mjs';
import { measureScenario } from '../../tools/air-perf/measure.mjs';
import { parseArgs, main, CliArgumentError } from '../../tools/air-perf/run-air-perf.mjs';
import { FLIPPY_KNIFE_HUD_STRESS_HTML, writeHudStressFixture } from '../../tools/air-perf/fixture.mjs';

// No browser is launched anywhere in this file: measureScenario runs against
// a mock page, the HUD fixture is string-checked / written to a temp dir,
// and the CLI is exercised through parseArgs + an injected harness.

test('M16 shapePhaseTimings: measured phases, upload alias, honest nulls and shares', () => {
  assert.deepEqual([...PHASE_TIMING_FIELDS], [
    'frameMs', 'layoutMs', 'planMs', 'buildMs', 'glUploadMs', 'drawMs', 'backdropMs', 'wallToSettled',
  ]);
  const shaped = shapePhaseTimings({
    frameMs: 20, layoutMs: 5, layoutRan: true, planMs: null, buildMs: 4,
    uploadMs: 2, drawMs: 10, backdropMs: 'x', wallToSettled: 999,
  });
  assert.deepEqual(shaped.frameMs, { ms: 20, measured: true });
  assert.deepEqual(shaped.glUploadMs, { ms: 2, measured: true });
  assert.deepEqual(shaped.planMs, { ms: null, measured: false });
  assert.deepEqual(shaped.backdropMs, { ms: null, measured: false });
  assert.equal(shaped.layoutRan, true);
  assert.equal(shaped.sharesOfFramePct.layout, 25);
  assert.equal(shaped.sharesOfFramePct.draw, 50);
  assert.equal(shaped.sharesOfFramePct.plan, null);
  assert.equal(shaped.sharesOfFramePct.backdrop, null);

  // Measured 0 (idle frame) stays measured; frameMs 0 makes shares null.
  const idle = shapePhaseTimings({ frameMs: 0, layoutMs: 0, layoutRan: false, drawMs: 0 });
  assert.equal(idle.frameMs.measured, true);
  assert.equal(idle.layoutMs.ms, 0);
  assert.equal(idle.sharesOfFramePct.layout, null);

  const empty = shapePhaseTimings(null);
  assert.equal(empty.frameMs.measured, false);
  assert.equal(empty.layoutRan, null);
});

test('M16 buildAbbaOrder (plan stub): A B B A blocks per pair, invalid inputs fail closed', () => {
  assert.deepEqual(buildAbbaOrder(['orig', 'air'], 1), {
    order: ['orig', 'air', 'air', 'orig'], pairs: 1, valid: true, reasons: [],
  });
  assert.deepEqual(buildAbbaOrder(['orig', 'air'], 2).order,
    ['orig', 'air', 'air', 'orig', 'orig', 'air', 'air', 'orig']);
  for (const bad of [[], ['only'], ['a', 'b', 'c'], [1, 2], null]) {
    const plan = buildAbbaOrder(bad, 1);
    assert.equal(plan.valid, false, JSON.stringify(bad));
    assert.deepEqual(plan.order, []);
    assert.ok(plan.reasons.length > 0);
  }
  for (const badPairs of [0, -1, 1.5, NaN, '2']) {
    assert.equal(buildAbbaOrder(['a', 'b'], badPairs).valid, false, String(badPairs));
  }
});

test('M16 summarizeAbbaComparison: per-arm phase medians, honest nulls, window gating', () => {
  const runs = [
    { arm: 'air', timings: { frameMs: 10, layoutMs: 2, drawMs: 5 } },
    { arm: 'orig', timings: { frameMs: 20, layoutMs: 4, drawMs: 9 } },
    { arm: 'air', timings: { frameMs: 12, layoutMs: null, drawMs: 7 } },
    { arm: 'orig', timings: { frameMs: 22, layoutMs: 6, drawMs: 11 } },
  ];
  const cmp = summarizeAbbaComparison(runs, { windowValid: true, minPairs: 2 });
  assert.equal(cmp.valid, true);
  assert.equal(cmp.windowValid, true);
  assert.equal(cmp.formalGate, false);
  assert.equal(cmp.pairedRounds, 2);
  assert.equal(cmp.phases.frameMs.air.p50, 11);
  assert.equal(cmp.phases.frameMs.orig.p50, 21);
  // layoutMs has one measured air sample only (the null is not a 0).
  assert.equal(cmp.phases.layoutMs.air.n, 1);
  assert.equal(cmp.phases.layoutMs.air.p50, 2);
  // backdropMs was never published on either arm -> honest null stats.
  assert.equal(cmp.phases.backdropMs.air.p50, null);
  assert.equal(cmp.phases.backdropMs.air.n, 0);

  // A dirty/unclaimed window downgrades to reference-only, numbers kept.
  const dirty = summarizeAbbaComparison(runs, { windowValid: false, minPairs: 2 });
  assert.equal(dirty.windowValid, false);
  assert.equal(dirty.phases.frameMs.air.p50, 11);
  assert.ok(dirty.reasons.some((r) => r.includes('reference-only')));

  // Not enough pairs -> no window claim even with a clean window.
  const thin = summarizeAbbaComparison(runs, { windowValid: true, minPairs: 3 });
  assert.equal(thin.windowValid, false);
  assert.equal(thin.hasEnoughPairs, false);

  // Empty / malformed runs fail closed without throwing.
  const empty = summarizeAbbaComparison(null);
  assert.equal(empty.windowValid, false);
  assert.equal(empty.valid, false);
  assert.deepEqual(empty.phases, {});
  assert.deepEqual(empty.arms, []);
});

test('M16 summarizeAbbaComparison: >2 or <2 arms fail closed, no windowValid claim', () => {
  const three = summarizeAbbaComparison([
    { arm: 'a', timings: { frameMs: 1 } },
    { arm: 'b', timings: { frameMs: 2 } },
    { arm: 'c', timings: { frameMs: 3 } },
  ], { windowValid: true, minPairs: 1 });
  assert.equal(three.windowValid, false);
  assert.equal(three.valid, false);
  assert.equal(three.hasEnoughPairs, false);
  assert.deepEqual(three.phases, {});
  assert.ok(three.reasons.some((r) => r.includes('exactly two')));
  assert.deepEqual(three.arms, ['a', 'b', 'c']);

  const one = summarizeAbbaComparison([{ arm: 'a', timings: { frameMs: 1 } }], { windowValid: true });
  assert.equal(one.windowValid, false);
  assert.equal(one.valid, false);
  assert.deepEqual(one.phases, {});
});

test('M16 computeWindowSummary: phase fields join the cross-round timing summary', () => {
  const rounds = [10, 20].map((frameMs, i) => ({
    timing: {
      bootPrewarmMs: 5, mountMs: 6, firstFrameMs: 3, mountWallMs: 9,
      frameMs, layoutMs: null, planMs: 1, buildMs: 2, glUploadMs: 0.5, drawMs: 4, backdropMs: null, wallToSettled: 100 + i,
    },
    frameStats: { p50: 16 },
    interaction: { eventCount: 1, clickToNextPaintMs: { n: 1 } },
    idle: { rafCallbacksIn1s: 60 },
    memory: { retainedSlopeBytesPerCycle: 0 },
    cpu: { prePageCpuMs: 5, postPageCpuMs: 5 },
  }));
  const summary = computeWindowSummary(rounds);
  assert.equal(summary.timing.frameMs.p50, 15);
  assert.equal(summary.timing.frameMs.n, 2);
  assert.equal(summary.timing.layoutMs.n, 0);
  assert.equal(summary.timing.layoutMs.p50, null);
  assert.equal(summary.timing.wallToSettled.p50, 100.5);
  assert.equal(summary.timing.layoutMs.n, 0);
  assert.ok(summary.timingNotes.some((n) => n.includes('frameMs')));
});

test('M16 computeWindowSummary: measured 0ms phase survives (idle frame), boot/mount 0 still dropped', () => {
  const rounds = [
    {
      timing: {
        bootPrewarmMs: 0, mountMs: 0, firstFrameMs: 0, mountWallMs: 0,
        frameMs: 0, layoutMs: 0, layoutRan: false, planMs: 0, buildMs: 0,
        glUploadMs: 0, drawMs: 0, backdropMs: 0, wallToSettled: 0,
      },
      frameStats: { p50: 16 },
      interaction: { eventCount: 1, clickToNextPaintMs: { n: 1 } },
      idle: { rafCallbacksIn1s: 60 },
      memory: { retainedSlopeBytesPerCycle: 0 },
      cpu: { prePageCpuMs: 5, postPageCpuMs: 5 },
    },
  ];
  const summary = computeWindowSummary(rounds);
  for (const field of PHASE_TIMING_FIELDS) {
    assert.equal(summary.timing[field].n, 1, `${field} measured 0 must survive as n=1`);
    assert.equal(summary.timing[field].p50, 0, `${field} p50 must be 0, not null`);
  }
  for (const field of ['bootPrewarmMs', 'mountMs', 'firstFrameMs', 'mountWallMs']) {
    assert.equal(summary.timing[field].n, 0, `${field} 0 stays dropped (pre-existing >0 filter)`);
    assert.equal(summary.timing[field].p50, null);
  }
  // Mixed idle/active rounds: the 0 is a real sample in the median, not dropped.
  const mixed = computeWindowSummary([0, 10].map((v) => ({
    timing: { frameMs: v, layoutMs: 0, drawMs: 6 },
    frameStats: { p50: 16 },
    interaction: { eventCount: 1, clickToNextPaintMs: { n: 1 } },
    idle: { rafCallbacksIn1s: 60 },
    memory: { retainedSlopeBytesPerCycle: 0 },
    cpu: { prePageCpuMs: 5, postPageCpuMs: 5 },
  })));
  assert.equal(mixed.timing.frameMs.n, 2);
  assert.equal(mixed.timing.frameMs.p50, 5);
  assert.equal(mixed.timing.layoutMs.n, 2);
});

test('M16 measureScenario mock: per-phase timings flow through, absent phases null', async () => {
  let closed = false;
  const page = {
    on() {},
    async goto() {},
    async waitForFunction() { return true; },
    async waitForSelector() { return null; },
    async waitForTimeout() {},
    async evaluate(fn) {
      const name = fn && fn.name ? fn.name : '';
      if (name === 'readTimingMarksInPage') {
        return {
          timing: {
            bootPrewarmMs: 12.5, mountMs: 8.25, firstFrameMs: 3.5, mountWallMs: 44.1,
            frameMs: 11.5, layoutMs: 2.5, layoutRan: true, planMs: null, buildMs: 3.25,
            glUploadMs: null, uploadMs: 1.5, drawMs: 6, backdropMs: null,
          },
          hasAuditTiming: true,
          auditReady: true,
        };
      }
      if (name === 'readPerfProbeSnapshotInPage') {
        return { frames: [16.6, 16.7], eventDurations: [], longTasks: [], observerReady: true, rafTicks: 2 };
      }
      if (name === 'readIdleWindowInPage') {
        return {
          windowMs: 10, rafCallbacksIn1s: 60, rafTicksInWindow: 60,
          layoutCountDelta: 0, drawCallsDelta: 1, frameCountDelta: 2,
          cpuBusyMsIn2s: 0, cpuBusyBasis: 'longtask-duration-sum', missingCounters: [],
        };
      }
      if (name === 'runPageCalibration') return 5.5;
      return null;
    },
    async close() { closed = true; },
  };
  const context = {
    async addInitScript() {},
    async newCDPSession() { throw new Error('no CDP in mock'); },
    async newPage() { return page; },
    async close() { closed = true; },
  };
  const browser = { async newContext() { return context; } };
  const res = await measureScenario({
    browser,
    url: 'http://127.0.0.1:9/',
    scenario: { name: 'm16-phases', interactions: [] },
    options: { soakCycles: 0 },
  });
  assert.equal(res.timing.frameMs, 11.5);
  assert.equal(res.timing.layoutMs, 2.5);
  assert.equal(res.timing.layoutRan, true);
  assert.equal(res.timing.planMs, null);
  assert.equal(res.timing.glUploadMs, 1.5);
  assert.equal(res.timing.drawMs, 6);
  assert.equal(res.timing.backdropMs, null);
  assert.equal(closed, true);
});

test('M16 HUD stress fixture: deterministic 10Hz bucket, no randomness, writer round-trips', (t) => {
  assert.ok(FLIPPY_KNIFE_HUD_STRESS_HTML.includes('Math.floor(now / 100)'));
  assert.ok(FLIPPY_KNIFE_HUD_STRESS_HTML.includes("'score ' + bucket"));
  assert.ok(!FLIPPY_KNIFE_HUD_STRESS_HTML.includes('Math.random'));
  assert.ok(FLIPPY_KNIFE_HUD_STRESS_HTML.includes('hudUpdates'));
  assert.ok(FLIPPY_KNIFE_HUD_STRESS_HTML.includes('layoutMs: layoutMs'));
  assert.ok(FLIPPY_KNIFE_HUD_STRESS_HTML.includes('planMs: null'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-perf-hud-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const written = writeHudStressFixture(dir);
  assert.equal(written.urlPath, '/index.html');
  assert.equal(fs.readFileSync(written.htmlPath, 'utf8'), FLIPPY_KNIFE_HUD_STRESS_HTML);
});

test('M16 CLI: --hud-stress and --abba-* parsing (plan stub), conflicts and over-cap pairs fail closed with exit 2', async () => {
  assert.equal(parseArgs(['--hud-stress']).hudStress, true);
  const abba = parseArgs(['--hud-stress', '--abba-pairs', '2', '--abba-a', 'orig', '--abba-b', 'air']);
  assert.equal(abba.abbaPairs, 2);
  assert.equal(abba.abbaA, 'orig');
  // Cap boundary: exactly ABBA_PAIRS_CAP parses (plan order built lazily in main).
  assert.equal(parseArgs(['--hud-stress', '--abba-pairs', String(ABBA_PAIRS_CAP)]).abbaPairs, ABBA_PAIRS_CAP);

  const badArgvs = [
    ['--hud-stress', '--self-test'],
    ['--hud-stress', '--url', 'http://x/'],
    ['--hud-stress', '--serve-dir', '/tmp'],
    ['--hud-stress', '--abba-pairs', '0'],
    ['--hud-stress', '--abba-pairs', 'nope'],
    ['--hud-stress', '--abba-pairs', String(ABBA_PAIRS_CAP + 1)],
    ['--hud-stress', '--abba-pairs', '1000000'],
    ['--hud-stress', '--abba-a', 'same', '--abba-b', 'same'],
    ['--hud-stress', '--out'],
  ];
  for (const argv of badArgvs) {
    assert.throws(() => parseArgs(argv), CliArgumentError, JSON.stringify(argv));
  }

  // main() with an injected harness: exit 2 paths never invoke the harness.
  let called = 0;
  const fakeRun = async () => { called += 1; return { report: { windowValid: true } }; };
  for (const argv of badArgvs) {
    const code = await main(argv, { runPerfHarness: fakeRun, stdout: () => {}, stderr: () => {} });
    assert.equal(code, 2, JSON.stringify(argv));
  }
  assert.equal(called, 0);
});

test('M16 CLI --hud-stress (plan stub): injected harness receives HUD scenario + ABBA plan, fixture exists during run', async (t) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-perf-hud-cli-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  let seen = null;
  const fakeRun = async (opts) => {
    seen = opts;
    assert.equal(opts.scenario.name, 'air-perf-hud-stress-10hz');
    assert.deepEqual(opts.scenario.viewport, { width: 390, height: 844 });
    assert.ok(opts.serveDir && fs.existsSync(path.join(opts.serveDir, 'index.html')), 'HUD fixture must exist while harness runs');
    assert.ok(fs.readFileSync(path.join(opts.serveDir, 'index.html'), 'utf8').includes('Math.floor(now / 100)'));
    assert.deepEqual(opts.abbaPlan.order, ['orig', 'air', 'air', 'orig']);
    return {
      report: {
        schema: 'air-perf-window/1',
        windowValid: false,
        formalGate: false,
        windowValidReasons: ['reference window'],
        gpu: { renderer: 'ANGLE (AMD)', isHardwareGpu: true },
        chrome: { usedHeadless: true },
        abbaPlan: opts.abbaPlan,
        summary: {
          timing: {},
          frameStats: { n: 0, p50: null, p95: null },
          interaction: { clickToNextPaintMs: { p50: null, p95: null } },
        },
      },
      windowValid: false,
    };
  };
  const code = await main(
    ['--hud-stress', '--abba-pairs', '1', '--out', outDir],
    { runPerfHarness: fakeRun, stdout: () => {}, stderr: () => {} },
  );
  assert.equal(code, 0);
  assert.ok(seen !== null);
  const written = JSON.parse(fs.readFileSync(path.join(outDir, 'report.json'), 'utf8'));
  assert.equal(written.windowValid, false);
  assert.deepEqual(written.abbaPlan.order, ['orig', 'air', 'air', 'orig']);
});
