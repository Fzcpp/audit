import test from 'node:test';
import assert from 'node:assert/strict';

import { validateDiagnosticsSnapshot } from '../../src/air-contracts/diagnostics-contract.mjs';
import { createDiagnosticsCollector } from '../../src/air-runtime/diagnostics.mjs';

const SAMPLE_RUNS = [
  { kind: 'box', rect: [0, 0, 10, 10], instanceIndex: 0 },
  { kind: 'text', rect: [1, 2, 3, 4], text: 'hi', instanceIndex: 1 },
  { kind: 'image', rect: [5, 6, 7, 8], instanceIndex: 2 },
];

test('getCounts view exposes renderedRuns as an own enumerable accessor cloned per read', () => {
  const c = createDiagnosticsCollector();
  c.setCounts({ drawnBoxes: 3, drawnTextRuns: 1, drawnGlyphs: 5, drawCalls: 2, nonBlankAlphaRatio: 0.5, renderedRuns: SAMPLE_RUNS });
  const counts = c.getCounts();

  const descriptor = Object.getOwnPropertyDescriptor(counts, 'renderedRuns');
  assert.ok(descriptor, 'renderedRuns must be an own property of the counts view');
  assert.equal(descriptor.enumerable, true);
  assert.equal(descriptor.configurable, true);
  assert.equal(typeof descriptor.get, 'function');
  assert.equal(descriptor.set, undefined);

  assert.deepEqual(Object.keys(counts), ['drawnBoxes', 'drawnTextRuns', 'drawnGlyphs', 'drawCalls', 'nonBlankSample', 'renderedRuns']);
  assert.deepEqual({ ...counts }, {
    drawnBoxes: 3,
    drawnTextRuns: 1,
    drawnGlyphs: 5,
    drawCalls: 2,
    nonBlankSample: { alphaPixelRatio: 0.5 },
    renderedRuns: SAMPLE_RUNS,
  });
  assert.deepEqual(structuredClone(counts).renderedRuns, SAMPLE_RUNS);
  assert.deepEqual(JSON.parse(JSON.stringify(counts)).renderedRuns, SAMPLE_RUNS);

  const firstRead = counts.renderedRuns;
  const secondRead = counts.renderedRuns;
  assert.deepEqual(firstRead, SAMPLE_RUNS);
  assert.deepEqual(secondRead, SAMPLE_RUNS);
  assert.notEqual(firstRead, secondRead, 'every renderedRuns read must be a fresh array');
  assert.notEqual(firstRead[0], secondRead[0], 'run entries must be fresh objects per read');
  assert.notEqual(firstRead[0].rect, secondRead[0].rect, 'rect arrays must be fresh per read');
});

test('singleton getter: separate counts views share the getter but read their own committed runs', () => {
  const a = createDiagnosticsCollector();
  const b = createDiagnosticsCollector();
  a.setCounts({ renderedRuns: SAMPLE_RUNS });
  b.setCounts({ renderedRuns: [SAMPLE_RUNS[1]] });

  const viewA = a.getCounts();
  const viewB = b.getCounts();
  const descA = Object.getOwnPropertyDescriptor(viewA, 'renderedRuns');
  const descB = Object.getOwnPropertyDescriptor(viewB, 'renderedRuns');
  assert.equal(descA.get, descB.get, 'counts views must reuse one module-level getter (no per-call closure)');

  assert.deepEqual(viewA.renderedRuns, SAMPLE_RUNS);
  assert.deepEqual(viewB.renderedRuns, [SAMPLE_RUNS[1]]);
});

test('getter on a foreign receiver stays safe and returns an empty list', () => {
  const c = createDiagnosticsCollector();
  c.setCounts({ renderedRuns: SAMPLE_RUNS });
  const { get } = Object.getOwnPropertyDescriptor(c.getCounts(), 'renderedRuns');
  assert.deepEqual(get.call({}), []);
  assert.deepEqual(get.call(null), []);
  assert.deepEqual(get.call(undefined), []);
});

test('tampering with counts/snapshot return values never pollutes the committed cache', () => {
  const c = createDiagnosticsCollector();
  const input = SAMPLE_RUNS.map((run) => ({ ...run, rect: [...run.rect] }));
  c.setCounts({ drawnBoxes: 3, drawCalls: 2, renderedRuns: input });

  const counts = c.getCounts();
  counts.drawnBoxes = 999;
  counts.renderedRuns[0].rect[0] = 999;
  counts.renderedRuns[0].kind = 'image';
  counts.renderedRuns[1].text = 'mutated';
  counts.renderedRuns.push({ kind: 'box', rect: [0, 0, 1, 1], instanceIndex: 9 });
  counts.renderedRuns.length = 0;
  counts.nonBlankSample.alphaPixelRatio = 0.99;

  const snap = c.snapshot();
  snap.renderedRuns[0].rect[1] = 12345;
  snap.renderedRuns[2].instanceIndex = 42;
  snap.drawnBoxes = 0;

  // caller input mutated after setCounts must not leak into stored runs either
  input[0].rect[0] = -1;
  input[0].kind = 'nope';
  input.push({ kind: 'box', rect: [7, 7, 7, 7], instanceIndex: 7 });

  const freshCounts = c.getCounts();
  const freshSnap = c.snapshot();
  assert.deepEqual(freshCounts.renderedRuns, SAMPLE_RUNS);
  assert.deepEqual(freshSnap.renderedRuns, SAMPLE_RUNS);
  assert.equal(freshCounts.drawnBoxes, 3);
  assert.equal(freshSnap.drawnBoxes, 3);
  assert.equal(freshSnap.nonBlankSample.alphaPixelRatio, 0);
  assert.equal(validateDiagnosticsSnapshot(freshSnap).ok, true);
});

test('repeated setCounts/getCounts/snapshot cycles stay isolated and equivalent', () => {
  const c = createDiagnosticsCollector();
  const seen = [];
  for (let i = 0; i < 50; i += 1) {
    const runs = SAMPLE_RUNS.map((run, j) => ({ ...run, rect: [i, j, i + j, j], instanceIndex: i * 10 + j }));
    c.setCounts({ drawnBoxes: i, drawnTextRuns: i + 1, drawnGlyphs: i + 2, drawCalls: i + 3, renderedRuns: runs });
    const counts = c.getCounts();
    // discarding the returned counts view (the runtime's per-frame pattern) must not disturb state
    if (i % 2 === 0) counts.renderedRuns[0].rect[0] = -999;
    const snap = c.snapshot();
    assert.deepEqual(snap.renderedRuns, runs);
    assert.equal(snap.drawnBoxes, i);
    seen.push(c.getCounts().renderedRuns);
  }
  assert.equal(seen.length, 50);
  for (let i = 0; i < 50; i += 1) {
    assert.equal(seen[i][0].rect[0], i, 'each committed run list is independent of later setCounts calls');
  }
  assert.equal(new Set(seen).size, 50, 'each read must produce a distinct array instance');
});

test('endFrame/abortFrame/snapshot copies stay isolated with flat lastFrame state', () => {
  const c = createDiagnosticsCollector();
  const endReturn = c.endFrame({ frameMs: 4.5, layoutMs: 1.25, buildMs: 0.75, uploadMs: 2, drawMs: 3, instanceCount: 7, drawCalls: 2, textureUploads: 1 });
  endReturn.frameMs = 999;
  endReturn.instanceCount = 999;

  const snapA = c.snapshot();
  snapA.lastFrame.uploadMs = 999;
  snapA.timing.mountMs = 999;
  const snapB = c.snapshot();
  assert.deepEqual(snapB.lastFrame, {
    frameMs: 4.5,
    layoutMs: 1.25,
    buildMs: 0.75,
    uploadMs: 2,
    drawMs: 3,
    instanceCount: 7,
    drawCalls: 2,
    textureUploads: 1,
  });
  assert.equal(snapB.timing.mountMs, null);
  assert.notEqual(snapB.lastFrame, snapA.lastFrame);

  c.beginFrame();
  const abortReturn = c.abortFrame();
  abortReturn.frameMs = -1;
  const snapC = c.snapshot();
  assert.equal(snapC.lastFrame.frameMs, 4.5, 'abort leaves the stored lastFrame untouched');
  assert.equal(snapC.frameCount, 1);

  c.endFrame();
  const snapD = c.snapshot();
  assert.equal(snapD.frameCount, 2);
  assert.deepEqual(snapD.lastFrame, {
    frameMs: null,
    layoutMs: null,
    buildMs: null,
    uploadMs: null,
    drawMs: null,
    instanceCount: 0,
    drawCalls: 0,
    textureUploads: 0,
  });
  assert.equal(snapD.drawCalls, 0);
  assert.equal(validateDiagnosticsSnapshot(snapD).ok, true);
});

test('repeated endFrame calls with shared defaults keep independent lastFrame copies', () => {
  const c = createDiagnosticsCollector();
  const first = c.endFrame({ frameMs: 1, instanceCount: 1, drawCalls: 1 });
  first.frameMs = 777;
  const second = c.endFrame();
  second.instanceCount = 777;
  const snap = c.snapshot();
  assert.equal(snap.frameCount, 2);
  assert.equal(snap.lastFrame.frameMs, null);
  assert.equal(snap.lastFrame.instanceCount, 0);
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true);
  assert.equal(validateDiagnosticsSnapshot(c.frozenSnapshot()).ok, true);
  assert.equal(Object.isFrozen(c.frozenSnapshot()), true);
});
