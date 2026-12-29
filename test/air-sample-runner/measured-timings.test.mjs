import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildSampleReport,
  parseSamplePollValue,
  shapeDiagnosticsSummary,
  shapeTimingsSummary,
  summarizePhaseTimings,
} from '../../tools/air-sample-runner/run-sample.mjs';
import { shapeBootTimings } from '../../tools/air-sample-runner/browser-boot.mjs';
import { makePassingProbe, makePassingSample, makePassingScreenshotBytes } from './fixtures.mjs';

function sampleWithTimings(diagnosticsExtra = {}, sampleExtra = {}) {
  const base = makePassingSample();
  return {
    ...base,
    ...sampleExtra,
    diagnostics: { ...base.diagnostics, ...diagnosticsExtra },
  };
}

test('timings: measured lastFrame values shape through (glUploadMs aliases uploadMs)', () => {
  const sample = sampleWithTimings({
    lastFrame: {
      frameMs: 12.5, layoutMs: 3.25, layoutRan: true, buildMs: 4.5,
      uploadMs: 1.75, drawMs: 6.5, instanceCount: 9, drawCalls: 2, textureUploads: 1,
    },
    timing: { frameMs: 99, layoutMs: 88 },
  });
  const timings = shapeTimingsSummary(sample);
  assert.equal(timings.frameMs, 12.5);
  assert.equal(timings.layoutMs, 3.25);
  assert.equal(timings.layoutRan, true);
  assert.equal(timings.buildMs, 4.5);
  assert.equal(timings.glUploadMs, 1.75);
  assert.equal(timings.uploadMs, 1.75);
  assert.equal(timings.drawMs, 6.5);
  // No dedicated plan/backdrop phase timer is published: honest nulls,
  // with the retained buildMs trace beside them.
  assert.equal(timings.planMs, null);
  assert.equal(timings.backdropMs, null);
  assert.equal(timings.wallToSettled, null);
});

test('timings: timing summary and assembly mirrors are fallback sources', () => {
  const sample = sampleWithTimings({
    timing: { frameMs: 20, layoutMs: 2, uploadMs: 1, drawMs: 5, buildMs: 3 },
    assembly: {
      diagnostics: {
        lastFrame: { frameMs: 30, drawMs: 7 },
      },
    },
  });
  const timings = shapeTimingsSummary(sample);
  assert.equal(timings.frameMs, 20);
  assert.equal(timings.layoutMs, 2);
  assert.equal(timings.glUploadMs, 1);
  assert.equal(timings.drawMs, 5);
  assert.equal(timings.buildMs, 3);

  const assemblyOnly = sampleWithTimings({
    assembly: { stats: { lastFrame: { frameMs: 30.5, layoutMs: 1.5, uploadMs: 0.5, drawMs: 7.5 } } },
  });
  const asmTimings = shapeTimingsSummary(assemblyOnly);
  assert.equal(asmTimings.frameMs, 30.5);
  assert.equal(asmTimings.layoutMs, 1.5);
  assert.equal(asmTimings.glUploadMs, 0.5);
  assert.equal(asmTimings.drawMs, 7.5);
});

test('timings: published planMs/backdropMs pass through when a boot measures them', () => {
  const sample = sampleWithTimings({
    lastFrame: { frameMs: 10, planMs: 2.5, backdropMs: 1.25, uploadMs: 0.75 },
  }, { wallToSettled: 4321.5 });
  const timings = shapeTimingsSummary(sample);
  assert.equal(timings.planMs, 2.5);
  assert.equal(timings.backdropMs, 1.25);
  assert.equal(timings.wallToSettled, 4321.5);
});

test('timings: junk and absent values stay null (never fabricated 0)', () => {
  const junk = shapeTimingsSummary(sampleWithTimings({
    lastFrame: { frameMs: -1, layoutMs: Number.NaN, buildMs: 'x', uploadMs: Infinity, drawMs: null },
  }, { wallToSettled: -5 }));
  assert.deepEqual(junk, {
    frameMs: null, layoutMs: null, layoutRan: null, planMs: null, buildMs: null,
    glUploadMs: null, uploadMs: null, drawMs: null, backdropMs: null, wallToSettled: null,
  });

  const legacy = shapeDiagnosticsSummary(makePassingSample());
  assert.deepEqual(legacy.timings, {
    frameMs: null, layoutMs: null, layoutRan: null, planMs: null, buildMs: null,
    glUploadMs: null, uploadMs: null, drawMs: null, backdropMs: null, wallToSettled: null,
  });

  const empty = shapeDiagnosticsSummary(null);
  assert.equal(empty.timings.frameMs, null);
  assert.equal(empty.timings.wallToSettled, null);

  // A measured 0 (idle frame, layout did not run) survives as 0, distinct
  // from an unmeasured null.
  const idle = shapeTimingsSummary(sampleWithTimings({
    lastFrame: { frameMs: 0, layoutMs: 0, layoutRan: false, drawMs: 0 },
  }));
  assert.equal(idle.frameMs, 0);
  assert.equal(idle.layoutMs, 0);
  assert.equal(idle.layoutRan, false);
  assert.equal(idle.drawMs, 0);
});

test('timings: shapeBootTimings mirrors the same honest shaping in-page', () => {
  const timings = shapeBootTimings({
    lastFrame: { frameMs: 11, layoutMs: 2, layoutRan: true, buildMs: 3, uploadMs: 1, drawMs: 4 },
  });
  assert.equal(timings.frameMs, 11);
  assert.equal(timings.glUploadMs, 1);
  assert.equal(timings.planMs, null);
  assert.equal(timings.backdropMs, null);
  assert.equal(timings.wallToSettled, null);

  const junk = shapeBootTimings({ lastFrame: { frameMs: -2, layoutMs: 'x' } });
  assert.equal(junk.frameMs, null);
  assert.equal(junk.layoutMs, null);
  assert.equal(shapeBootTimings(null).drawMs, null);
});

test('timings: buildSampleReport mirrors timings at top level and inside diagnostics', () => {
  const sample = sampleWithTimings({
    lastFrame: { frameMs: 9.5, layoutMs: 1.5, layoutRan: true, uploadMs: 0.25, drawMs: 4 },
  }, { wallToSettled: 1234 });
  const report = buildSampleReport({
    gameId: 'brick-breaker',
    baseUrl: sample.baseUrl,
    sample,
    probe: makePassingProbe(),
    screenshotBytes: makePassingScreenshotBytes(),
    consoleMessages: [],
    pageErrors: [],
  }, { minFrames: 3 });
  assert.equal(report.pass, true);
  assert.equal(report.timings.frameMs, 9.5);
  assert.equal(report.timings.layoutMs, 1.5);
  assert.equal(report.timings.glUploadMs, 0.25);
  assert.equal(report.timings.drawMs, 4);
  assert.equal(report.timings.planMs, null);
  assert.equal(report.timings.backdropMs, null);
  assert.equal(report.timings.wallToSettled, 1234);
  assert.deepEqual(report.diagnostics.timings, report.timings);
  // Honest-diagnostics contract is untouched.
  assert.equal(report.windowValid, false);
  assert.equal(report.perfClaim, false);
});

test('M16 phase timings: measured, absent and junk phases stay honestly distinguished', () => {
  const s = summarizePhaseTimings({
    frameMs: 20, layoutMs: 5, layoutRan: true, planMs: null, buildMs: 4,
    glUploadMs: 2, drawMs: 10, backdropMs: -1, wallToSettled: 1234,
  });
  assert.deepEqual(s.frameMs, { ms: 20, measured: true });
  assert.deepEqual(s.layoutMs, { ms: 5, measured: true });
  assert.deepEqual(s.planMs, { ms: null, measured: false });
  assert.equal(s.buildMs, 4);
  assert.deepEqual(s.glUploadMs, { ms: 2, measured: true });
  assert.deepEqual(s.backdropMs, { ms: null, measured: false });
  assert.deepEqual(s.wallToSettledMs, { ms: 1234, measured: true });
  assert.equal(s.layoutRan, true);
  assert.equal(s.layoutShareOfFramePct, 25);
  assert.equal(s.drawShareOfFramePct, 50);
  assert.equal(s.planShareOfFramePct, null);
  assert.equal(s.backdropShareOfFramePct, null);

  // uploadMs alias + junk/null inputs never fabricate a measured 0.
  assert.equal(summarizePhaseTimings({ uploadMs: 3 }).glUploadMs.ms, 3);
  const empty = summarizePhaseTimings(null);
  assert.equal(empty.frameMs.measured, false);
  assert.equal(empty.layoutShareOfFramePct, null);

  // buildSampleReport mirrors phaseTimings beside timings, recorded-only.
  const sample = sampleWithTimings({
    lastFrame: { frameMs: 10, layoutMs: 2, layoutRan: true, uploadMs: 1, drawMs: 5 },
  }, { wallToSettled: 999 });
  const report = buildSampleReport({
    gameId: 'brick-breaker',
    baseUrl: sample.baseUrl,
    sample,
    probe: makePassingProbe(),
    screenshotBytes: makePassingScreenshotBytes(),
    consoleMessages: [],
    pageErrors: [],
  }, { minFrames: 3 });
  assert.equal(report.pass, true);
  assert.equal(report.phaseTimings.frameMs.ms, 10);
  assert.equal(report.phaseTimings.planMs.measured, false);
  assert.equal(report.phaseTimings.drawShareOfFramePct, 50);
  assert.equal(report.windowValid, false);
});

test('M16 partial/timeout: fail-closed report keeps the measured wallToSettled span', () => {
  const report = buildSampleReport({
    gameId: 'brick-breaker',
    baseUrl: 'http://127.0.0.1:0/game/',
    sample: makePassingSample(),
    probe: makePassingProbe(),
    screenshotBytes: makePassingScreenshotBytes(),
    consoleMessages: [],
    pageErrors: [],
    timedOut: true,
    wallToSettled: 4321,
  }, { minFrames: 3 });
  assert.equal(report.pass, false);
  assert.equal(report.timedOut, true);
  assert.ok(report.failedChecks.includes('timeout'));
  assert.equal(report.timings.wallToSettled, 4321);
  assert.equal(report.phaseTimings.wallToSettledMs.ms, 4321);
});

test('timings: parseSamplePollValue carries runner timings and wall span without fabricating', () => {
  const raw = JSON.stringify({
    present: true,
    ready: true,
    diagnostics: makePassingSample().diagnostics,
    timings: { frameMs: 7.5, layoutMs: null, glUploadMs: 1 },
    wallToSettled: 987.5,
    gameAgePumpedFrames: 0,
  });
  const parsed = parseSamplePollValue(raw);
  assert.equal(parsed.wallToSettled, 987.5);
  assert.deepEqual(parsed.timings, { frameMs: 7.5, layoutMs: null, glUploadMs: 1 });

  // M16: junk phase values in the boot timings mirror normalize to null.
  const junkPhases = parseSamplePollValue(JSON.stringify({
    present: true,
    ready: true,
    timings: { frameMs: -5, layoutMs: 'x', drawMs: 8, layoutRan: 'yes' },
  }));
  assert.deepEqual(junkPhases.timings, { frameMs: null, layoutMs: null, layoutRan: null, drawMs: 8 });

  const junk = parseSamplePollValue(JSON.stringify({
    present: true,
    ready: true,
    wallToSettled: -1,
    timings: 'not-an-object',
  }));
  assert.equal(junk.wallToSettled, null);
  assert.equal(junk.timings, null);
});
