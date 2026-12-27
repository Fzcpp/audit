// M713: sample report diagnostics must expose the boot's media-gate evidence
// (mediaGatedFrames from frames, pendingGameCallbacks from the gated lastFrame /
// frameQueue fallback) instead of dropping both. Recorded-only: a gated frame is
// visible in the report but does not fail it by itself (M622 precedent).
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  shapeDiagnosticsSummary,
  buildSampleReport,
} from '../../tools/air-sample-runner/run-sample.mjs';
import {
  makePassingProbe,
  makePassingSample,
  makePassingScreenshotBytes,
} from './fixtures.mjs';

function sampleWithMediaGate({ frames = {}, lastFrame, frameQueue } = {}) {
  const base = makePassingSample();
  const diagnostics = {
    ...base.diagnostics,
    frames: {
      renderCalls: 5,
      renderedFrames: 5,
      uploadedFrames: 5,
      presentedFrames: 5,
      mediaGatedFrames: 0,
      ...frames,
    },
  };
  if (lastFrame !== undefined) diagnostics.lastFrame = lastFrame;
  if (frameQueue !== undefined) diagnostics.frameQueue = frameQueue;
  return { ...base, diagnostics };
}

test('m713 diagnostics: mediaGatedFrames is copied verbatim from frames', () => {
  const summary = shapeDiagnosticsSummary(sampleWithMediaGate({
    frames: { mediaGatedFrames: 2 },
  }));
  assert.equal(summary.mediaGatedFrames, 2);

  const zero = shapeDiagnosticsSummary(sampleWithMediaGate({}));
  assert.equal(zero.mediaGatedFrames, 0);
});

test('m713 diagnostics: pendingGameCallbacks prefers the gated lastFrame count', () => {
  const summary = shapeDiagnosticsSummary(sampleWithMediaGate({
    frames: { mediaGatedFrames: 1 },
    lastFrame: {
      rendered: false,
      pending: true,
      reason: 'images-pending',
      pendingGameCallbacks: 3,
      drainedCallbacks: 0,
    },
    frameQueue: { pending: 3, added: 4, invoked: 1 },
  }));
  assert.equal(summary.pendingGameCallbacks, 3);
});

test('m713 diagnostics: pendingGameCallbacks falls back to frameQueue.pending when the last frame is not gated', () => {
  const summary = shapeDiagnosticsSummary(sampleWithMediaGate({
    frames: { mediaGatedFrames: 1 },
    lastFrame: { rendered: true, drainedCallbacks: 2 },
    frameQueue: { pending: 1, added: 5, invoked: 4 },
  }));
  assert.equal(summary.pendingGameCallbacks, 1);

  const noLastFrame = shapeDiagnosticsSummary(sampleWithMediaGate({
    frameQueue: { pending: 0 },
  }));
  assert.equal(noLastFrame.pendingGameCallbacks, 0);
});

test('m713 diagnostics: absent or junk media-gate fields stay null (never fabricated)', () => {
  const base = makePassingSample();
  const legacy = shapeDiagnosticsSummary({
    ...base,
    diagnostics: {
      ...base.diagnostics,
      frames: { renderCalls: 5, renderedFrames: 5, uploadedFrames: 5, presentedFrames: 5 },
    },
  });
  assert.equal(legacy.mediaGatedFrames, null);
  assert.equal(legacy.pendingGameCallbacks, null);

  const junk = shapeDiagnosticsSummary(sampleWithMediaGate({
    frames: { mediaGatedFrames: Number.NaN },
    lastFrame: { pendingGameCallbacks: '3' },
    frameQueue: { pending: Number.POSITIVE_INFINITY },
  }));
  assert.equal(junk.mediaGatedFrames, null);
  assert.equal(junk.pendingGameCallbacks, null);

  const empty = shapeDiagnosticsSummary(null);
  assert.equal(empty.mediaGatedFrames, null);
  assert.equal(empty.pendingGameCallbacks, null);
});

test('m713 report: gated frames are recorded but do not fail the report by themselves', () => {
  const sample = sampleWithMediaGate({
    frames: { mediaGatedFrames: 2 },
    lastFrame: {
      rendered: false,
      pending: true,
      reason: 'images-pending',
      pendingGameCallbacks: 1,
      drainedCallbacks: 0,
    },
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
  assert.equal(report.diagnostics.mediaGatedFrames, 2);
  assert.equal(report.diagnostics.pendingGameCallbacks, 1);
  assert.equal(report.pass, true);
});
