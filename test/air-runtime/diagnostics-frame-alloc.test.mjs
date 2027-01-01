import test from 'node:test';
import assert from 'node:assert/strict';

import { validateDiagnosticsSnapshot } from '../../src/air-contracts/diagnostics-contract.mjs';
import { createDiagnosticsCollector, sanitizeRenderedRuns } from '../../src/air-runtime/diagnostics.mjs';

const SAMPLE_RUNS = [
  { kind: 'box', rect: [0, 0, 10, 10], instanceIndex: 0 },
  { kind: 'text', rect: [1, 2, 3, 4], text: 'hi', instanceIndex: 1 },
  { kind: 'image', rect: [5, 6, 7, 8], instanceIndex: 2 },
];

test('kind lookup accepts exactly the contract kinds and rejects non-string kinds', () => {
  for (const kind of ['box', 'text', 'image']) {
    const out = sanitizeRenderedRuns([{ kind, rect: [1, 2, 3, 4], instanceIndex: 0 }]);
    assert.equal(out.length, 1);
    assert.equal(out[0].kind, kind);
  }
  const rejected = [
    { kind: ['box'], rect: [0, 0, 1, 1], instanceIndex: 0 },
    { kind: { toString: () => 'box' }, rect: [0, 0, 1, 1], instanceIndex: 0 },
    { kind: 'toString', rect: [0, 0, 1, 1], instanceIndex: 0 },
    { kind: 'BOX', rect: [0, 0, 1, 1], instanceIndex: 0 },
    { kind: undefined, rect: [0, 0, 1, 1], instanceIndex: 0 },
  ];
  assert.deepEqual(sanitizeRenderedRuns(rejected), []);
  assert.deepEqual(sanitizeRenderedRuns(SAMPLE_RUNS), SAMPLE_RUNS);
});

test('setCounts only honors own properties, including null-prototype inputs', () => {
  const proto = { drawnBoxes: 77, drawCalls: 66, renderedRuns: SAMPLE_RUNS };
  const inherited = Object.create(proto);
  inherited.drawnGlyphs = 5;
  const c = createDiagnosticsCollector();
  c.setCounts(inherited);
  let snap = c.snapshot();
  assert.equal(snap.drawnBoxes, 0, 'inherited drawnBoxes must be ignored');
  assert.equal(snap.drawCalls, 0, 'inherited drawCalls must be ignored');
  assert.equal(snap.drawnGlyphs, 5);
  assert.deepEqual(snap.renderedRuns, []);

  const nullProto = Object.create(null);
  nullProto.drawnBoxes = 3;
  nullProto.nonBlankAlphaRatio = 2;
  c.setCounts(nullProto);
  snap = c.snapshot();
  assert.equal(snap.drawnBoxes, 3);
  assert.equal(snap.nonBlankSample.alphaPixelRatio, 1, 'ratio clamps to [0, 1]');
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true);
});

test('throwing getters and revoked proxies fall back to safe defaults without throwing', () => {
  const hostileCounts = {
    drawnBoxes: 9,
    get drawnTextRuns() { throw new Error('boom'); },
    get drawnGlyphs() { throw new Error('boom'); },
    get drawCalls() { throw new Error('boom'); },
    get renderedRuns() { throw new Error('boom'); },
    get nonBlankAlphaRatio() { throw new Error('boom'); },
    hasOwnProperty() { throw new Error('shadowed'); },
  };
  const c = createDiagnosticsCollector();
  c.setCounts({ drawnBoxes: 4, drawnTextRuns: 2, drawnGlyphs: 6, drawCalls: 1, renderedRuns: SAMPLE_RUNS, nonBlankAlphaRatio: 0.25 });
  c.setCounts(hostileCounts);
  let snap = c.snapshot();
  assert.equal(snap.drawnBoxes, 9);
  assert.equal(snap.drawnTextRuns, 0, 'throwing getter resets count to 0 like an invalid value');
  assert.equal(snap.drawnGlyphs, 0);
  assert.equal(snap.drawCalls, 0);
  assert.deepEqual(snap.renderedRuns, []);
  assert.equal(snap.nonBlankSample.alphaPixelRatio, 0);

  const endReturn = c.endFrame({
    frameMs: 2.5,
    get layoutMs() { throw new Error('boom'); },
    get buildMs() { return Number.NaN; },
    get uploadMs() { return -1; },
    drawMs: 1,
    get instanceCount() { throw new Error('boom'); },
    get drawCalls() { throw new Error('boom'); },
    drawCallsOverride: 0,
    get textureUploads() { throw new Error('boom'); },
  });
  assert.equal(endReturn.frameMs, 2.5);
  assert.equal(endReturn.layoutMs, null);
  assert.equal(endReturn.buildMs, null);
  assert.equal(endReturn.uploadMs, null);
  assert.equal(endReturn.drawMs, 1);
  assert.equal(endReturn.instanceCount, 0);
  assert.equal(endReturn.drawCalls, 0);
  assert.equal(endReturn.textureUploads, 0);

  const timings = {
    get bootPrewarmMs() { throw new Error('boom'); },
    mountMs: 4,
    firstFrameMs: undefined,
  };
  const timingReturn = c.recordMountTimings(timings);
  assert.equal(timingReturn.bootPrewarmMs, null);
  assert.equal(timingReturn.mountMs, 4);
  assert.equal(timingReturn.firstFrameMs, null);

  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  assert.doesNotThrow(() => c.setCounts(proxy));
  assert.doesNotThrow(() => c.recordMountTimings(proxy));
  const afterProxy = c.endFrame(proxy);
  assert.equal(afterProxy.frameMs, null);
  assert.equal(afterProxy.instanceCount, 0);
  assert.equal(validateDiagnosticsSnapshot(c.snapshot()).ok, true);
});

test('recordMountTimings merges only own timing fields and ignores inherited ones', () => {
  const c = createDiagnosticsCollector();
  const inherited = Object.create({ bootPrewarmMs: 9, mountMs: 8 });
  inherited.firstFrameMs = 12;
  let out = c.recordMountTimings(inherited);
  assert.equal(out.bootPrewarmMs, null, 'inherited bootPrewarmMs must be ignored');
  assert.equal(out.mountMs, null, 'inherited mountMs must be ignored');
  assert.equal(out.firstFrameMs, 12);

  out = c.recordMountTimings({ mountMs: 3 });
  assert.equal(out.bootPrewarmMs, null);
  assert.equal(out.mountMs, 3);
  assert.equal(out.firstFrameMs, 12, 'fields absent from the patch keep their previous value');
  assert.equal(c.snapshot().timing.mountMs, 3);
});

test('per-frame setCounts/endFrame cycle keeps partial updates and snapshot isolation', () => {
  const c = createDiagnosticsCollector();
  const first = c.setCounts({
    drawnBoxes: 5,
    drawnTextRuns: 2,
    drawnGlyphs: 11,
    drawCalls: 3,
    renderedRuns: SAMPLE_RUNS,
    nonBlankAlphaRatio: 0.5,
  });
  first.drawnBoxes = 999;
  first.renderedRuns.length = 0;

  // reused-plan frame: only drawCalls is refreshed
  const reuseView = c.setCounts({ drawCalls: 7 });
  reuseView.drawCalls = 0;
  const snap = c.snapshot();
  assert.equal(snap.drawnBoxes, 5);
  assert.equal(snap.drawnTextRuns, 2);
  assert.equal(snap.drawnGlyphs, 11);
  assert.equal(snap.drawCalls, 7);
  assert.equal(snap.nonBlankSample.alphaPixelRatio, 0.5);
  assert.deepEqual(snap.renderedRuns, SAMPLE_RUNS);

  const endReturn = c.endFrame({ frameMs: 1.5, instanceCount: 4, drawCalls: 7, textureUploads: 2 });
  endReturn.textureUploads = 999;
  const second = c.snapshot();
  assert.notEqual(second.lastFrame, snap.lastFrame);
  assert.equal(second.lastFrame.textureUploads, 2);
  assert.equal(second.drawCalls, 7);
  assert.equal(second.frameCount, 1);
  assert.equal(validateDiagnosticsSnapshot(second).ok, true);
  assert.equal(Object.isFrozen(c.frozenSnapshot()), true);
});
