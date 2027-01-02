import test from 'node:test';
import assert from 'node:assert/strict';

import { validateDiagnosticsSnapshot } from '../../src/air-contracts/diagnostics-contract.mjs';
import { createDiagnosticsCollector } from '../../src/air-runtime/diagnostics.mjs';

test('zero-delta clock: derived frameMs is measured 0, never null', () => {
  let t = 100;
  const c = createDiagnosticsCollector({ now: () => t });
  c.beginFrame();
  c.endFrame({});
  const snap = c.snapshot();
  assert.equal(snap.lastFrame.frameMs, 0, 'zero delta is a real measurement');
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true);
  // explicit measured 0 in stats also survives as 0
  const c2 = createDiagnosticsCollector();
  c2.endFrame({ frameMs: 0, layoutMs: 0 });
  assert.equal(c2.snapshot().lastFrame.frameMs, 0);
  assert.equal(c2.snapshot().lastFrame.layoutMs, 0);
});

test('non-monotonic clock: negative delta clamps to 0, never negative ms, never NaN', () => {
  let t = 100;
  const c = createDiagnosticsCollector({ now: () => t });
  c.beginFrame();
  t = 40; // clock went backwards
  c.endFrame({});
  const lf = c.snapshot().lastFrame;
  assert.equal(lf.frameMs, 0);
  assert.ok(Number.isFinite(lf.frameMs) && lf.frameMs >= 0);
  assert.equal(validateDiagnosticsSnapshot(c.snapshot()).ok, true);
});

test('throwing clock: beginFrame/endFrame fail closed with DIAGNOSTICS_CLOCK_FAILED and cause, never fabricating 0', () => {
  const boom = new Error('clock exploded');
  const c = createDiagnosticsCollector({
    now: () => {
      throw boom;
    },
  });
  assert.throws(
    () => c.beginFrame(),
    (err) => err.name === 'DiagnosticsError' && err.code === 'DIAGNOSTICS_CLOCK_FAILED' && err.cause === boom,
  );
  assert.equal(c.snapshot().frameInFlight, false);

  let t = 10;
  const c2 = createDiagnosticsCollector({
    now: () => {
      if (t === 10) return 10;
      throw boom;
    },
  });
  c2.beginFrame();
  t = 20;
  assert.throws(
    () => c2.endFrame({ layoutMs: 1 }),
    (err) => err.name === 'DiagnosticsError' && err.code === 'DIAGNOSTICS_CLOCK_FAILED' && err.cause === boom,
  );
  const snap = c2.snapshot();
  assert.equal(snap.lastFrame.frameMs, null, 'throwing clock must not fabricate 0');
  assert.equal(snap.frameCount, 0);
});

test('non-finite / NaN clock readings yield null frameMs, not NaN', () => {
  for (const bad of [Number.NaN, Infinity, -Infinity, '12', null, undefined]) {
    let calls = 0;
    const c = createDiagnosticsCollector({
      now: () => {
        calls += 1;
        return calls === 1 ? 10 : bad;
      },
    });
    c.beginFrame();
    c.endFrame({});
    assert.equal(c.snapshot().lastFrame.frameMs, null, `clock reading ${String(bad)} must be unmeasured`);
    assert.equal(validateDiagnosticsSnapshot(c.snapshot()).ok, true);
  }
});

test('NaN/negative/Infinity timing inputs never propagate into lastFrame or timing', () => {
  const c = createDiagnosticsCollector();
  c.endFrame({ frameMs: Number.NaN, layoutMs: -5, buildMs: Infinity, uploadMs: -0.001, drawMs: 'fast' });
  let lf = c.snapshot().lastFrame;
  assert.deepEqual(
    [lf.frameMs, lf.layoutMs, lf.buildMs, lf.uploadMs, lf.drawMs],
    [null, null, null, null, null],
  );
  c.recordMountTimings({ bootPrewarmMs: Number.NaN, mountMs: -1, firstFrameMs: Infinity });
  assert.deepEqual(c.snapshot().timing, { bootPrewarmMs: null, mountMs: null, firstFrameMs: null });
  assert.equal(validateDiagnosticsSnapshot(c.snapshot()).ok, true);
  // -Infinity layoutMs must not count as a layout run
  assert.equal(c.snapshot().layoutCount, 0);
});

test('throwing getters on stats object fail closed with typed error and never leak defaults', () => {
  const boom = new Error('nope');
  const hostile = {};
  Object.defineProperty(hostile, 'frameMs', {
    enumerable: true,
    get() {
      throw boom;
    },
  });
  Object.defineProperty(hostile, 'instanceCount', {
    enumerable: true,
    get() {
      throw boom;
    },
  });
  const c = createDiagnosticsCollector();
  c.beginFrame();
  assert.throws(
    () => c.endFrame(hostile),
    (err) => err.name === 'DiagnosticsError' && err.code === 'DIAGNOSTICS_STATS_READ_FAILED' && err.cause === boom,
  );
  assert.equal(c.snapshot().frameCount, 0);
  assert.equal(c.snapshot().lastFrame.instanceCount, 0);
  assert.equal(c.snapshot().frameInFlight, true, 'failed endFrame leaves frame open for explicit abort');
  c.abortFrame();
  assert.equal(c.snapshot().frameInFlight, false);
  assert.equal(validateDiagnosticsSnapshot(c.snapshot()).ok, true);
});

test('explicit frameMs wins over clock-derived delta; clock only fills missing frameMs', () => {
  let t = 0;
  const c = createDiagnosticsCollector({ now: () => t });
  c.beginFrame();
  t = 500;
  c.endFrame({ frameMs: 7 });
  assert.equal(c.snapshot().lastFrame.frameMs, 7, 'supplied frameMs must not be overwritten by clock');
  c.beginFrame();
  t = 530;
  c.endFrame({});
  assert.equal(c.snapshot().lastFrame.frameMs, 30, 'missing frameMs derives from clock delta');
});

test('nested beginFrame: only outermost endFrame derives frameMs and clears in-flight', () => {
  let t = 0;
  const c = createDiagnosticsCollector({ now: () => t });
  c.beginFrame();
  c.beginFrame();
  t = 12;
  c.endFrame({}); // inner end: frameCount still increments, clock not consumed yet
  assert.equal(c.snapshot().lastFrame.frameMs, null, 'inner endFrame must not derive frameMs');
  assert.equal(c.snapshot().frameInFlight, true);
  t = 20;
  c.endFrame({}); // outermost end derives from the original begin sample
  assert.equal(c.snapshot().lastFrame.frameMs, 20);
  assert.equal(c.snapshot().frameInFlight, false);
  assert.equal(c.snapshot().frameCount, 2);
});

test('abortFrame releases clock anchor; next frame re-samples', () => {
  let t = 0;
  const c = createDiagnosticsCollector({ now: () => t });
  c.beginFrame();
  t = 999;
  c.abortFrame();
  assert.equal(c.snapshot().frameCount, 0);
  c.beginFrame();
  t = 1005;
  c.endFrame({});
  assert.equal(c.snapshot().lastFrame.frameMs, 6, 'delta must start at the new beginFrame sample');
});
