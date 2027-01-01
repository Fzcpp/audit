import test from 'node:test';
import assert from 'node:assert/strict';

import { createDiagnosticsCollector, sanitizeRenderedRuns } from '../../src/air-runtime/diagnostics.mjs';

const SAMPLE_RUNS = [
  { kind: 'box', rect: [0, 0, 10, 10], instanceIndex: 0 },
  { kind: 'text', rect: [1, 2, 3, 4], text: 'hi', instanceIndex: 1 },
  { kind: 'image', rect: [5, 6, 7, 8], instanceIndex: 2 },
];

function makeCollector() {
  const c = createDiagnosticsCollector();
  c.setCounts({ drawnBoxes: 3, renderedRuns: SAMPLE_RUNS });
  return c;
}

test('sanitizeRenderedRuns returns deep-equal fresh entries and drops invalid runs', () => {
  const input = [
    ...SAMPLE_RUNS,
    { kind: 'box', rect: [0, 0, 1], instanceIndex: 0 },
    { kind: 'box', rect: [0, 0, 1, 1], instanceIndex: -1 },
    { kind: 'nope', rect: [0, 0, 1, 1], instanceIndex: 0 },
    { kind: 'box', rect: [0, 0, 1, 1], instanceIndex: 0, occluded: true, extra: 1 },
  ];
  const first = sanitizeRenderedRuns(input);
  const second = sanitizeRenderedRuns(input);
  assert.deepEqual(first, second);
  assert.deepEqual(first, [
    { kind: 'box', rect: [0, 0, 10, 10], instanceIndex: 0 },
    { kind: 'text', rect: [1, 2, 3, 4], text: 'hi', instanceIndex: 1 },
    { kind: 'image', rect: [5, 6, 7, 8], instanceIndex: 2 },
    { kind: 'box', rect: [0, 0, 1, 1], instanceIndex: 0 },
  ]);
  assert.equal(first.length, 4);
  assert.equal('occluded' in first[3], false);
  assert.equal('extra' in first[3], false);
});

test('sanitizeRenderedRuns output does not alias the caller input arrays or rects', () => {
  const input = [{ kind: 'box', rect: [0, 0, 10, 10], instanceIndex: 0 }];
  const out = sanitizeRenderedRuns(input);
  out[0].rect[0] = 999;
  out[0].instanceIndex = 42;
  out.push({ kind: 'box', rect: [1, 1, 1, 1], instanceIndex: 9 });
  assert.deepEqual(input, [{ kind: 'box', rect: [0, 0, 10, 10], instanceIndex: 0 }]);
});

test('repeated snapshot() calls are deep-equal and independently isolated', () => {
  const c = makeCollector();
  const a = c.snapshot();
  const b = c.snapshot();
  assert.deepEqual(a.renderedRuns, b.renderedRuns);
  assert.notEqual(a.renderedRuns, b.renderedRuns);

  a.renderedRuns[0].rect[0] = 999;
  a.renderedRuns[0].kind = 'image';
  a.renderedRuns[1].text = 'mutated';
  a.renderedRuns.push({ kind: 'box', rect: [1, 1, 1, 1], instanceIndex: 7 });
  a.renderedRuns.length = 1;

  const fresh = c.snapshot();
  assert.deepEqual(fresh.renderedRuns, SAMPLE_RUNS);
  assert.deepEqual(b.renderedRuns, SAMPLE_RUNS);
});

test('getCounts renderedRuns reads are isolated copies of the stored runs', () => {
  const c = makeCollector();
  const counts = c.getCounts();
  assert.deepEqual(counts.renderedRuns, SAMPLE_RUNS);
  counts.renderedRuns[0].rect[0] = 12345;
  counts.renderedRuns[2].rect = [9, 9, 9, 9];
  assert.deepEqual(c.getCounts().renderedRuns, SAMPLE_RUNS);
  assert.deepEqual(c.snapshot().renderedRuns, SAMPLE_RUNS);
});

test('new setCounts renderedRuns input is visible immediately on next read', () => {
  const c = makeCollector();
  assert.deepEqual(c.snapshot().renderedRuns, SAMPLE_RUNS);

  const nextRuns = [
    { kind: 'text', rect: [10, 20, 30, 40], text: 'next', instanceIndex: 5 },
  ];
  c.setCounts({ renderedRuns: nextRuns });
  assert.deepEqual(c.snapshot().renderedRuns, nextRuns);
  assert.deepEqual(c.getCounts().renderedRuns, nextRuns);

  c.setCounts({ renderedRuns: [] });
  assert.deepEqual(c.snapshot().renderedRuns, []);
  assert.deepEqual(c.getCounts().renderedRuns, []);
});

test('setCounts keeps stored runs isolated from later caller mutation of its input', () => {
  const c = createDiagnosticsCollector();
  const input = [{ kind: 'box', rect: [0, 0, 10, 10], instanceIndex: 0 }];
  c.setCounts({ renderedRuns: input });
  input[0].rect[0] = 777;
  input[0].kind = 'image';
  input.push({ kind: 'box', rect: [1, 1, 1, 1], instanceIndex: 1 });
  assert.deepEqual(c.snapshot().renderedRuns, [{ kind: 'box', rect: [0, 0, 10, 10], instanceIndex: 0 }]);
});
