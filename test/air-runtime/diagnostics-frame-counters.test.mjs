import test from 'node:test';
import assert from 'node:assert/strict';

import { validateDiagnosticsSnapshot } from '../../src/air-contracts/diagnostics-contract.mjs';
import { createDiagnosticsCollector } from '../../src/air-runtime/diagnostics.mjs';

test('per-frame counters reset every endFrame while cumulative counters only grow', () => {
  const c = createDiagnosticsCollector();
  c.beginFrame();
  c.endFrame({ frameMs: 3, layoutMs: 1, instanceCount: 9, drawCalls: 4, textureUploads: 2 });
  let snap = c.snapshot();
  assert.equal(snap.lastFrame.instanceCount, 9);
  assert.equal(snap.lastFrame.drawCalls, 4);
  assert.equal(snap.lastFrame.textureUploads, 2);
  assert.equal(snap.drawCalls, 4);
  assert.equal(snap.frameCount, 1);
  assert.equal(snap.layoutCount, 1);

  c.beginFrame();
  c.endFrame({}); // idle-ish frame: no stats at all
  snap = c.snapshot();
  assert.equal(snap.lastFrame.instanceCount, 0, 'per-frame instanceCount resets, not sticky');
  assert.equal(snap.lastFrame.drawCalls, 0, 'per-frame drawCalls resets');
  assert.equal(snap.lastFrame.textureUploads, 0, 'per-frame textureUploads resets');
  assert.equal(snap.lastFrame.frameMs, null, 'unmeasured frameMs resets to null, not previous value');
  assert.equal(snap.drawCalls, 0, 'top-level drawCalls mirrors the latest frame');
  assert.equal(snap.frameCount, 2, 'cumulative frameCount accumulates');
  assert.equal(snap.layoutCount, 1, 'cumulative layoutCount stays flat without layout');
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true);
});

test('idle frame semantics: no layoutMs and layoutRan absent/false keeps layoutCount flat', () => {
  const c = createDiagnosticsCollector();
  c.endFrame({ layoutMs: 2 });
  assert.equal(c.snapshot().layoutCount, 1);
  c.endFrame({ frameMs: 1, layoutRan: false });
  c.endFrame({ frameMs: 1, layoutMs: null, layoutRan: false });
  c.endFrame({ layoutMs: Number.NaN });
  c.endFrame({ layoutMs: -3 });
  assert.equal(c.snapshot().layoutCount, 1, 'idle frames must not increment layoutCount');
  assert.equal(c.snapshot().frameCount, 5);

  c.endFrame({ layoutRan: true });
  assert.equal(c.snapshot().layoutCount, 2, 'layoutRan:true counts even with null layoutMs');
  c.endFrame({ layoutMs: 0 });
  assert.equal(c.snapshot().layoutCount, 3, 'measured layoutMs 0 still counts as a layout run');
  assert.equal(validateDiagnosticsSnapshot(c.snapshot()).ok, true);
});

test('idle frame does not fabricate draw work: setCounts values persist until explicitly replaced', () => {
  const c = createDiagnosticsCollector();
  c.setCounts({ drawnBoxes: 5, drawnTextRuns: 2, drawnGlyphs: 11, drawCalls: 3 });
  // idle frame with no layout/draw stats: drawn* work counters stay as last measured
  c.endFrame({ frameMs: 0.5 });
  let snap = c.snapshot();
  assert.equal(snap.drawnBoxes, 5);
  assert.equal(snap.drawnTextRuns, 2);
  assert.equal(snap.drawnGlyphs, 11);
  assert.equal(snap.frameCount, 1);
  assert.equal(snap.layoutCount, 0);
  // note: endFrame without drawCalls mirrors per-frame 0 into top-level drawCalls (existing contract)
  assert.equal(snap.drawCalls, 0);
  // a real draw frame updates them
  c.setCounts({ drawnBoxes: 1, drawnTextRuns: 0, drawnGlyphs: 0, drawCalls: 1 });
  c.endFrame({ frameMs: 1, drawCalls: 1, instanceCount: 2 });
  snap = c.snapshot();
  assert.equal(snap.drawnBoxes, 1);
  assert.equal(snap.drawCalls, 1);
});

test('aborted frames count neither frameCount nor layoutCount and keep lastFrame intact', () => {
  const c = createDiagnosticsCollector();
  c.beginFrame();
  c.endFrame({ frameMs: 2, layoutMs: 1, instanceCount: 4, drawCalls: 2 });
  c.beginFrame();
  c.abortFrame();
  const snap = c.snapshot();
  assert.equal(snap.frameCount, 1);
  assert.equal(snap.layoutCount, 1);
  assert.equal(snap.lastFrame.instanceCount, 4, 'abort must not reset lastFrame to empty');
  assert.equal(snap.lastFrame.frameMs, 2);
  assert.equal(snap.frameInFlight, false);
});

test('invalid per-frame counts sanitize to 0 integers, never NaN/negative/float', () => {
  const c = createDiagnosticsCollector();
  c.endFrame({ instanceCount: Number.NaN, drawCalls: -2, textureUploads: 1.5 });
  let lf = c.snapshot().lastFrame;
  assert.deepEqual([lf.instanceCount, lf.drawCalls, lf.textureUploads], [0, 0, 0]);
  c.endFrame({ instanceCount: Infinity, drawCalls: '3', textureUploads: null });
  lf = c.snapshot().lastFrame;
  assert.deepEqual([lf.instanceCount, lf.drawCalls, lf.textureUploads], [0, 0, 0]);
  c.setCounts({ drawnBoxes: -1, drawnTextRuns: Number.NaN, drawnGlyphs: 2.7, drawCalls: Infinity });
  const counts = c.getCounts();
  assert.deepEqual(
    [counts.drawnBoxes, counts.drawnTextRuns, counts.drawnGlyphs, counts.drawCalls],
    [0, 0, 0, 0],
  );
  assert.equal(validateDiagnosticsSnapshot(c.snapshot()).ok, true);
});

test('counters stay monotonic across many mixed frames', () => {
  const c = createDiagnosticsCollector();
  let prevFrames = 0;
  let prevLayouts = 0;
  for (let i = 0; i < 20; i++) {
    c.beginFrame();
    if (i % 3 === 0) c.endFrame({ layoutMs: 1, instanceCount: i });
    else if (i % 3 === 1) c.endFrame({});
    else c.abortFrame();
    const snap = c.snapshot();
    assert.ok(snap.frameCount >= prevFrames, 'frameCount must never decrease');
    assert.ok(snap.layoutCount >= prevLayouts, 'layoutCount must never decrease');
    prevFrames = snap.frameCount;
    prevLayouts = snap.layoutCount;
  }
  assert.equal(prevFrames, 14, '20 frames minus 6 aborted = 14 counted');
  assert.equal(prevLayouts, 7, 'layout ran on i%3==0 non-aborted frames: 0,3,6,9,12,15,18 minus none aborted there');
});
