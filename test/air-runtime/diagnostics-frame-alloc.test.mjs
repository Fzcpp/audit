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

test('throwing getters and revoked proxies fail closed with typed errors and never fabricate defaults', () => {
  const boom = new Error('boom');
  const fallbackCalls = 0;
  const hostileCounts = {
    drawnBoxes: 9,
    get drawnTextRuns() { throw boom; },
    get drawnGlyphs() { throw boom; },
    get drawCalls() { throw boom; },
    get renderedRuns() { throw boom; },
    get nonBlankAlphaRatio() { throw boom; },
    hasOwnProperty() { throw new Error('shadowed'); },
  };
  const c = createDiagnosticsCollector();
  c.setCounts({ drawnBoxes: 4, drawnTextRuns: 2, drawnGlyphs: 6, drawCalls: 1, renderedRuns: SAMPLE_RUNS, nonBlankAlphaRatio: 0.25 });
  assert.throws(
    () => c.setCounts(hostileCounts),
    (err) => err.name === 'DiagnosticsError' && err.code === 'DIAGNOSTICS_COUNTS_READ_FAILED' && err.cause === boom,
  );
  let snap = c.snapshot();
  assert.equal(snap.drawnBoxes, 4, 'failed setCounts must not partially overwrite committed counts');
  assert.equal(snap.drawnTextRuns, 2);
  assert.deepEqual(snap.renderedRuns, SAMPLE_RUNS);
  assert.equal(snap.nonBlankSample.alphaPixelRatio, 0.25);

  assert.throws(
    () => c.endFrame({
      frameMs: 2.5,
      get layoutMs() { throw boom; },
      buildMs: Number.NaN,
      uploadMs: -1,
      drawMs: 1,
      get instanceCount() { throw boom; },
      get drawCalls() { throw boom; },
      get textureUploads() { throw boom; },
    }),
    (err) => err.name === 'DiagnosticsError' && err.code === 'DIAGNOSTICS_STATS_READ_FAILED' && err.cause === boom,
  );
  assert.equal(c.snapshot().frameCount, 0, 'failed endFrame must not increment frameCount');
  assert.equal(c.snapshot().lastFrame.frameMs, null);

  assert.throws(
    () => c.recordMountTimings({
      get bootPrewarmMs() { throw boom; },
      mountMs: 4,
      firstFrameMs: undefined,
    }),
    (err) => err.name === 'DiagnosticsError' && err.code === 'DIAGNOSTICS_TIMINGS_READ_FAILED' && err.cause === boom,
  );
  assert.equal(c.snapshot().timing.mountMs, null);

  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  for (const run of [
    () => c.setCounts(proxy),
    () => c.recordMountTimings(proxy),
    () => c.endFrame(proxy),
  ]) {
    assert.throws(run, (err) => err instanceof Error && typeof err.code === 'string' && err.code.startsWith('DIAGNOSTICS_') && err.cause !== undefined);
  }
  assert.equal(fallbackCalls, 0);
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
