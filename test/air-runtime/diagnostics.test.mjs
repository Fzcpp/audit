import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AUDIT_ENGINE_TAG,
  LAST_FRAME_REQUIRED_FIELDS,
  TIMING_REQUIRED_FIELDS,
  validateDiagnosticsSnapshot,
} from '../../src/air-contracts/diagnostics-contract.mjs';
import { createDiagnosticsCollector, sanitizeRenderedRuns } from '../../src/air-runtime/diagnostics.mjs';

test('fresh diagnostics snapshot validates ok:true with explicit null timing fields and no omitted fields', () => {
  const collector = createDiagnosticsCollector();
  const snap = collector.snapshot();
  const check = validateDiagnosticsSnapshot(snap);
  assert.deepEqual(check, { ok: true, errors: [] });
  assert.equal(snap.engine, AUDIT_ENGINE_TAG);
  assert.equal(snap.engine, 'air-native');
  assert.equal(snap.ready, false);
  assert.equal(snap.frameCount, 0);
  assert.equal(snap.layoutCount, 0);
  assert.equal(snap.drawnBoxes, 0);
  assert.equal(snap.drawnTextRuns, 0);
  assert.equal(snap.drawnGlyphs, 0);
  assert.equal(snap.drawCalls, 0);
  assert.deepEqual(snap.nonBlankSample, { alphaPixelRatio: 0 });
  assert.deepEqual(snap.renderedRuns, []);
  for (const key of LAST_FRAME_REQUIRED_FIELDS) {
    assert.ok(Object.prototype.hasOwnProperty.call(snap.lastFrame, key), `lastFrame.${key} must exist`);
  }
  assert.equal(snap.lastFrame.frameMs, null);
  assert.equal(snap.lastFrame.layoutMs, null);
  assert.equal(snap.lastFrame.buildMs, null);
  assert.equal(snap.lastFrame.uploadMs, null);
  assert.equal(snap.lastFrame.drawMs, null);
  assert.equal(snap.lastFrame.instanceCount, 0);
  assert.equal(snap.error, null);
  assert.equal(snap.errorCount, 0);
  for (const key of TIMING_REQUIRED_FIELDS) {
    assert.ok(Object.prototype.hasOwnProperty.call(snap.timing, key), `timing.${key} must exist`);
    assert.equal(snap.timing[key], null);
  }
});

test('recordMountTimings keeps unmeasured values explicit null and merges only present keys', () => {
  const collector = createDiagnosticsCollector();
  collector.recordMountTimings({ bootPrewarmMs: 12.5, mountMs: undefined, firstFrameMs: NaN });
  let timing = collector.snapshot().timing;
  assert.deepEqual(timing, { bootPrewarmMs: 12.5, mountMs: null, firstFrameMs: null });

  collector.recordMountTimings({ firstFrameMs: 33 });
  timing = collector.snapshot().timing;
  assert.deepEqual(timing, { bootPrewarmMs: 12.5, mountMs: null, firstFrameMs: 33 });

  collector.recordMountTimings({ mountMs: -4, bootPrewarmMs: 'fast' });
  timing = collector.snapshot().timing;
  assert.deepEqual(timing, { bootPrewarmMs: null, mountMs: null, firstFrameMs: 33 });
  assert.equal(validateDiagnosticsSnapshot(collector.snapshot()).ok, true);
});

test('beginFrame/endFrame track frameCount, layoutCount, and keep unmeasured durations null instead of 0', () => {
  const collector = createDiagnosticsCollector();
  collector.beginFrame();
  collector.endFrame({ frameMs: 4.5, layoutMs: 1.25, buildMs: 0.75, uploadMs: undefined, drawMs: null, instanceCount: 7, drawCalls: 2, textureUploads: 1 });
  let snap = collector.snapshot();
  assert.equal(snap.frameCount, 1);
  assert.equal(snap.layoutCount, 1, 'non-null layoutMs counts as a layout');
  assert.deepEqual(snap.lastFrame, {
    frameMs: 4.5,
    layoutMs: 1.25,
    buildMs: 0.75,
    uploadMs: null,
    drawMs: null,
    instanceCount: 7,
    drawCalls: 2,
    textureUploads: 1,
  });
  assert.equal(snap.drawCalls, 2, 'endFrame syncs top-level drawCalls');
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true);

  collector.endFrame({ frameMs: 2, instanceCount: 3, drawCalls: 1, textureUploads: 0, layoutRan: false });
  snap = collector.snapshot();
  assert.equal(snap.frameCount, 2);
  assert.equal(snap.layoutCount, 1, 'frame without layout does not increment layoutCount');
  assert.equal(snap.lastFrame.layoutMs, null);
  assert.equal(snap.lastFrame.buildMs, null);
  assert.equal(snap.lastFrame.uploadMs, null);
  assert.equal(snap.lastFrame.drawMs, null);
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true);

  collector.beginFrame();
  collector.endFrame({ layoutRan: true });
  snap = collector.snapshot();
  assert.equal(snap.frameCount, 3);
  assert.equal(snap.layoutCount, 2, 'layoutRan increments layoutCount even with null timing');
  assert.equal(snap.lastFrame.frameMs, null);
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true);
});

test('setCounts sanitizes renderedRuns (drops occluded and extra fields) and clamps alpha ratio', () => {
  const collector = createDiagnosticsCollector();
  collector.setCounts({
    drawnBoxes: 2,
    drawnTextRuns: 1,
    drawnGlyphs: 3,
    drawCalls: 4,
    nonBlankAlphaRatio: 1.7,
    renderedRuns: [
      { kind: 'box', rect: [0, 0, 10, 10], instanceIndex: 0, occluded: true, extra: 'drop-me' },
      { kind: 'text', rect: [1, 2, 30, 12], text: 'score', instanceIndex: 1, occluded: false },
      { kind: 'image', rect: [3, 4, 5, 6], text: 123, instanceIndex: 2 },
      { kind: 'bogus', rect: [0, 0, 1, 1], instanceIndex: 3 },
      { kind: 'box', rect: [0, 0, 1], instanceIndex: 4 },
      { kind: 'box', rect: [0, 0, 1, 1], instanceIndex: -1 },
      null,
    ],
  });
  const snap = collector.snapshot();
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true, JSON.stringify(validateDiagnosticsSnapshot(snap).errors));
  assert.equal(snap.drawnBoxes, 2);
  assert.equal(snap.drawnTextRuns, 1);
  assert.equal(snap.drawnGlyphs, 3);
  assert.equal(snap.drawCalls, 4);
  assert.equal(snap.nonBlankSample.alphaPixelRatio, 1);
  assert.deepEqual(snap.renderedRuns, [
    { kind: 'box', rect: [0, 0, 10, 10], instanceIndex: 0 },
    { kind: 'text', rect: [1, 2, 30, 12], text: 'score', instanceIndex: 1 },
    { kind: 'image', rect: [3, 4, 5, 6], instanceIndex: 2 },
  ]);
  for (const run of snap.renderedRuns) {
    assert.equal('occluded' in run, false);
  }
  collector.setCounts({ nonBlankAlphaRatio: -3 });
  assert.equal(collector.snapshot().nonBlankSample.alphaPixelRatio, 0);
  collector.setCounts({ nonBlankAlphaRatio: Number.NaN, drawnBoxes: -1 });
  assert.equal(collector.snapshot().nonBlankSample.alphaPixelRatio, 0);
  assert.equal(collector.snapshot().drawnBoxes, 0);
  assert.deepEqual(sanitizeRenderedRuns(null), []);
});

test('validateDiagnosticsSnapshot rejects omitted lastFrame/timing fields and self-reported occluded runs', () => {
  const collector = createDiagnosticsCollector();
  const snap = collector.snapshot();
  for (const key of LAST_FRAME_REQUIRED_FIELDS) {
    const bad = JSON.parse(JSON.stringify(snap));
    delete bad.lastFrame[key];
    assert.equal(validateDiagnosticsSnapshot(bad).ok, false, `omitting lastFrame.${key} must be rejected`);
  }
  for (const key of TIMING_REQUIRED_FIELDS) {
    const bad = JSON.parse(JSON.stringify(snap));
    delete bad.timing[key];
    assert.equal(validateDiagnosticsSnapshot(bad).ok, false, `omitting timing.${key} must be rejected`);
  }
  const occluded = JSON.parse(JSON.stringify(snap));
  occluded.renderedRuns = [{ kind: 'box', rect: [0, 0, 1, 1], instanceIndex: 0, occluded: true }];
  assert.equal(validateDiagnosticsSnapshot(occluded).ok, false);
  const zeroed = JSON.parse(JSON.stringify(snap));
  zeroed.lastFrame.frameMs = '0';
  assert.equal(validateDiagnosticsSnapshot(zeroed).ok, false);
});

test('publish invokes publisher with the snapshot, returns it, and snapshot copies are isolated', () => {
  const published = [];
  const collector = createDiagnosticsCollector({ publish: (snap) => published.push(snap) });
  collector.setCounts({ drawnBoxes: 1, renderedRuns: [{ kind: 'box', rect: [0, 0, 5, 5], instanceIndex: 0 }] });
  const snap = collector.publish();
  assert.equal(published.length, 1);
  assert.equal(published[0], snap);
  assert.equal(validateDiagnosticsSnapshot(published[0]).ok, true);
  assert.equal(collector.getLastPublished().drawnBoxes, 1);
  const beforeMutation = collector.snapshot();
  published[0].renderedRuns[0].rect[0] = 999;
  published[0].drawnBoxes = 42;
  published[0].lastFrame.frameMs = 999;
  const fresh = collector.snapshot();
  assert.equal(fresh.drawnBoxes, 1);
  assert.deepEqual(fresh.renderedRuns[0].rect, [0, 0, 5, 5]);
  assert.equal(fresh.lastFrame.frameMs, null);
  assert.equal(validateDiagnosticsSnapshot(fresh).ok, true);
  assert.equal(validateDiagnosticsSnapshot(beforeMutation).ok, true);
  const silent = createDiagnosticsCollector();
  assert.equal(validateDiagnosticsSnapshot(silent.publish()).ok, true);
});

test('recordError/clearError and abortFrame keep snapshots valid without counting aborted frames', () => {
  const collector = createDiagnosticsCollector();
  collector.beginFrame();
  collector.abortFrame();
  assert.equal(collector.snapshot().frameCount, 0);
  collector.beginFrame();
  collector.endFrame({ frameMs: 1, instanceCount: 2, drawCalls: 1, textureUploads: 0 });
  collector.recordError(new Error('layout exploded'), { phase: 'layout' });
  let snap = collector.snapshot();
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true);
  assert.equal(snap.error, 'layout exploded');
  assert.equal(snap.errorCount, 1);
  assert.equal(snap.errorPhase, 'layout');
  assert.equal(snap.frameCount, 1);
  assert.equal(snap.lastFrame.instanceCount, 2, 'aborted frame leaves lastFrame intact');
  collector.recordError('plain string failure');
  snap = collector.snapshot();
  assert.equal(snap.error, 'plain string failure');
  assert.equal(snap.errorCount, 2);
  assert.equal(snap.errorPhase, null);
  collector.clearError();
  assert.equal(collector.snapshot().error, null);
  assert.equal(collector.snapshot().errorCount, 2);
  collector.setReady(true);
  assert.equal(collector.snapshot().ready, true);
  collector.setReady('yes');
  assert.equal(collector.snapshot().ready, false);
});
