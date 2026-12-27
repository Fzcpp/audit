import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseSampleArgs,
  shapeDiagnosticsSummary,
  buildSampleReport,
} from '../../tools/air-sample-runner/run-sample.mjs';
import {
  makePassingProbe,
  makePassingSample,
  makePassingScreenshotBytes,
} from './fixtures.mjs';

function sampleWithFrames(mode, frames) {
  const base = makePassingSample();
  return {
    ...base,
    mode,
    frameCount: typeof frames.renderedFrames === 'number' ? frames.renderedFrames : base.frameCount,
    diagnostics: {
      ...base.diagnostics,
      mode,
      frames,
    },
  };
}

test('m622 diagnostics: canvas2d presenter counters are copied verbatim', () => {
  const summary = shapeDiagnosticsSummary(sampleWithFrames('canvas2d', {
    renderCalls: 7,
    renderedFrames: 7,
    uploadCalls: 7,
    uploadedFrames: 7,
    presentCalls: 7,
    presentedFrames: 7,
    sharedGlFrames: 0,
    sharedGlPresentedFrames: 7,
    presentSkipped: 0,
    presentErrors: 0,
  }));
  assert.equal(summary.renderCalls, 7);
  assert.equal(summary.uploadCalls, 7);
  assert.equal(summary.uploadedFrames, 7);
  assert.equal(summary.presentCalls, 7);
  assert.equal(summary.presentedFrames, 7);
  assert.equal(summary.sharedGlFrames, 0);
  assert.equal(summary.sharedGlPresentedFrames, 7);
  assert.equal(summary.presentSkipped, 0);
  assert.equal(summary.presentErrors, 0);
});

test('m622 diagnostics: webgl2-3d zero presenter counters stay zero and shared-GL split is surfaced', () => {
  const summary = shapeDiagnosticsSummary(sampleWithFrames('webgl2-3d', {
    renderCalls: 16,
    renderedFrames: 16,
    uploadCalls: 0,
    uploadedFrames: 0,
    presentCalls: 0,
    presentedFrames: 0,
    sharedGlFrames: 16,
    sharedGlPresentedFrames: 16,
    presentSkipped: 0,
    presentErrors: 0,
  }));
  assert.equal(summary.mode, 'webgl2-3d');
  assert.equal(summary.uploadedFrames, 0);
  assert.equal(summary.presentedFrames, 0);
  assert.equal(summary.sharedGlFrames, 16);
  assert.equal(summary.sharedGlPresentedFrames, 16);
});

test('m622 diagnostics: absent or non-finite frame fields stay null (never fabricated)', () => {
  const legacy = shapeDiagnosticsSummary(sampleWithFrames('canvas2d', {
    renderCalls: 5,
    renderedFrames: 5,
    uploadedFrames: 5,
    presentedFrames: 5,
  }));
  assert.equal(legacy.uploadCalls, null);
  assert.equal(legacy.presentCalls, null);
  assert.equal(legacy.sharedGlFrames, null);
  assert.equal(legacy.sharedGlPresentedFrames, null);
  assert.equal(legacy.presentSkipped, null);
  assert.equal(legacy.presentErrors, null);

  const junk = shapeDiagnosticsSummary(sampleWithFrames('canvas2d', {
    renderCalls: Number.NaN,
    renderedFrames: 5,
    uploadedFrames: Number.POSITIVE_INFINITY,
    presentedFrames: '5',
    sharedGlFrames: 3,
  }));
  assert.equal(junk.renderCalls, null);
  assert.equal(junk.uploadedFrames, null);
  assert.equal(junk.presentedFrames, null);
  assert.equal(junk.sharedGlFrames, 3);
});

test('m622 diagnostics: presentErrors/presentSkipped are recorded but do not fail the report by themselves', () => {
  const sample = sampleWithFrames('canvas2d', {
    renderCalls: 7,
    renderedFrames: 7,
    uploadCalls: 7,
    uploadedFrames: 7,
    presentCalls: 7,
    presentedFrames: 7,
    sharedGlFrames: 0,
    sharedGlPresentedFrames: 7,
    presentSkipped: 2,
    presentErrors: 1,
  });
  const report = buildSampleReport({
    gameId: 'brick-breaker',
    baseUrl: 'http://127.0.0.1:0',
    sample,
    probe: makePassingProbe(),
    screenshotBytes: makePassingScreenshotBytes(),
    consoleMessages: [],
    pageErrors: [],
  }, { minFrames: 3 });
  assert.equal(report.diagnostics.presentSkipped, 2);
  assert.equal(report.diagnostics.presentErrors, 1);
  assert.equal(report.pass, true);
});

test('m622 CLI: junk viewport/dpr/timeout/min-frames values are usage errors, valid values pass through', () => {
  for (const [flag, bad] of [
    ['--width', 'abc'],
    ['--width', '0'],
    ['--width', '-5'],
    ['--width', '100.7'],
    ['--height', ''],
    ['--dpr', '0'],
    ['--dpr', '-1'],
    ['--dpr', 'NaN'],
    ['--timeout-ms', 'soon'],
    ['--timeout-ms', '12.5'],
    ['--min-frames', '0'],
    ['--min-frames', '-2'],
  ]) {
    assert.throws(
      () => parseSampleArgs([flag, bad]),
      new RegExp(flag.replaceAll('-', '\\-')),
      `${flag} ${JSON.stringify(bad)} must be refused`,
    );
  }
  const ok = parseSampleArgs(['--width', '800', '--height', '600', '--dpr', '1.5', '--timeout-ms', '1234', '--min-frames', '2']);
  assert.equal(ok.width, 800);
  assert.equal(ok.height, 600);
  assert.equal(ok.dpr, 1.5);
  assert.equal(ok.timeoutMs, 1234);
  assert.equal(ok.minFrames, 2);
});
