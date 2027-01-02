import test from 'node:test';
import assert from 'node:assert/strict';

import { validateDiagnosticsSnapshot } from '../../src/air-contracts/diagnostics-contract.mjs';
import { createDiagnosticsCollector } from '../../src/air-runtime/diagnostics.mjs';

function seededCollector(extraOptions = {}) {
  const c = createDiagnosticsCollector(extraOptions);
  c.recordMountTimings({ mountMs: 5 });
  c.setCounts({
    drawnBoxes: 2,
    drawnTextRuns: 1,
    drawnGlyphs: 3,
    drawCalls: 1,
    renderedRuns: [{ kind: 'box', rect: [0, 0, 10, 10], instanceIndex: 0 }],
  });
  c.beginFrame();
  c.endFrame({ frameMs: 4, layoutMs: 1, instanceCount: 2, drawCalls: 1, textureUploads: 0 });
  return c;
}

test('snapshot() copies are isolated: caller mutation cannot corrupt collector state', () => {
  const c = seededCollector();
  const snap = c.snapshot();
  snap.frameCount = 999;
  snap.layoutCount = 999;
  snap.drawnBoxes = 999;
  snap.drawCalls = 999;
  snap.lastFrame.frameMs = 999;
  snap.lastFrame.instanceCount = 999;
  snap.timing.mountMs = 999;
  snap.nonBlankSample.alphaPixelRatio = 0.999;
  snap.renderedRuns[0].rect[0] = 999;
  snap.renderedRuns.push({ kind: 'box', rect: [0, 0, 1, 1], instanceIndex: 5 });
  snap.engine = 'hacked';

  const fresh = c.snapshot();
  assert.equal(fresh.frameCount, 1);
  assert.equal(fresh.layoutCount, 1);
  assert.equal(fresh.drawnBoxes, 2);
  assert.equal(fresh.drawCalls, 1);
  assert.equal(fresh.lastFrame.frameMs, 4);
  assert.equal(fresh.lastFrame.instanceCount, 2);
  assert.equal(fresh.timing.mountMs, 5);
  assert.equal(fresh.nonBlankSample.alphaPixelRatio, 0);
  assert.deepEqual(fresh.renderedRuns, [{ kind: 'box', rect: [0, 0, 10, 10], instanceIndex: 0 }]);
  assert.equal(fresh.engine, 'air-native');
  assert.equal(validateDiagnosticsSnapshot(fresh).ok, true);
});

test('caller-supplied renderedRuns/rect arrays are copied, not aliased', () => {
  const c = createDiagnosticsCollector();
  const rect = [1, 2, 3, 4];
  const runs = [{ kind: 'text', rect, text: 'hi', instanceIndex: 0 }];
  c.setCounts({ renderedRuns: runs });
  rect[0] = 999;
  runs[0].instanceIndex = 999;
  runs.push({ kind: 'box', rect: [0, 0, 1, 1], instanceIndex: 1 });
  const snap = c.snapshot();
  assert.deepEqual(snap.renderedRuns, [{ kind: 'text', rect: [1, 2, 3, 4], text: 'hi', instanceIndex: 0 }]);
});

test('frozenSnapshot() is deep-frozen: mutation attempts fail and state stays intact', () => {
  const c = seededCollector();
  const frozen = c.frozenSnapshot();
  assert.equal(Object.isFrozen(frozen), true);
  assert.equal(Object.isFrozen(frozen.lastFrame), true);
  assert.equal(Object.isFrozen(frozen.timing), true);
  assert.equal(Object.isFrozen(frozen.nonBlankSample), true);
  assert.equal(Object.isFrozen(frozen.renderedRuns), true);
  assert.equal(Object.isFrozen(frozen.renderedRuns[0]), true);
  assert.equal(Object.isFrozen(frozen.renderedRuns[0].rect), true);
  // strict-mode modules: writes/deletes/pushes on frozen objects throw TypeError
  assert.throws(() => {
    frozen.frameCount = 999;
  }, TypeError);
  assert.throws(() => {
    frozen.lastFrame.frameMs = 999;
  }, TypeError);
  assert.throws(() => {
    frozen.renderedRuns[0].rect[0] = 999;
  }, TypeError);
  assert.throws(() => {
    frozen.renderedRuns.push({ kind: 'box', rect: [0, 0, 1, 1], instanceIndex: 9 });
  }, TypeError);
  assert.equal(frozen.frameCount, 1);
  assert.equal(frozen.lastFrame.frameMs, 4);
  assert.equal(validateDiagnosticsSnapshot(frozen).ok, true);
  // and the collector itself is untouched
  assert.equal(c.snapshot().frameCount, 1);
  assert.equal(c.snapshot().lastFrame.frameMs, 4);
});

test('publish() propagates throwing publisher as typed DiagnosticsError without fallback and keeps snapshots isolated', () => {
  const seen = [];
  const boom = new Error('publisher exploded');
  let fallbackCalls = 0;
  const c = seededCollector({
    publish: (snap) => {
      seen.push(snap);
      throw boom;
    },
  });
  assert.throws(
    () => c.publish(),
    (err) => err.name === 'DiagnosticsError' && err.code === 'DIAGNOSTICS_PUBLISH_FAILED' && err.cause === boom,
  );
  assert.equal(fallbackCalls, 0);
  assert.equal(seen.length, 1);
  assert.equal(validateDiagnosticsSnapshot(seen[0]).ok, true);
  // publisher-side mutation of the handed snapshot still cannot corrupt collector state
  seen[0].lastFrame.frameMs = 12345;
  seen[0].renderedRuns[0].rect[0] = 12345;
  assert.equal(c.snapshot().lastFrame.frameMs, 4);
  assert.deepEqual(c.snapshot().renderedRuns[0].rect, [0, 0, 10, 10]);
  // getLastPublished returns an isolated copy
  const lp = c.getLastPublished();
  lp.drawnBoxes = 777;
  assert.equal(c.snapshot().drawnBoxes, 2);
});

test('endFrame/recordMountTimings return copies that cannot mutate internal state', () => {
  const c = createDiagnosticsCollector();
  const lf = c.endFrame({ frameMs: 3, instanceCount: 2, drawCalls: 1 });
  lf.frameMs = 999;
  lf.instanceCount = 999;
  assert.equal(c.snapshot().lastFrame.frameMs, 3);
  assert.equal(c.snapshot().lastFrame.instanceCount, 2);
  const timing = c.recordMountTimings({ mountMs: 9 });
  timing.mountMs = 999;
  assert.equal(c.snapshot().timing.mountMs, 9);
  const counts = c.getCounts();
  counts.drawnBoxes = 999;
  counts.renderedRuns.push({ kind: 'box', rect: [0, 0, 1, 1], instanceIndex: 0 });
  assert.equal(c.snapshot().drawnBoxes, 0);
  assert.equal(c.snapshot().renderedRuns.length, 0);
});
