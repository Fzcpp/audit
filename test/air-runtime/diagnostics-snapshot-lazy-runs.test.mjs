// M862: diagnostics snapshot() exposes renderedRuns as an own enumerable accessor
// cloned lazily per read (same shared getter + WeakMap binding as the M50 counts
// view), so an internal snapshot/publish that nobody reads pays no per-run clone,
// while every external read stays an isolated deep copy bound to the run list
// committed when that snapshot was taken. setCounts reuses unchanged private run
// entries structurally instead of re-allocating every run, without changing the
// exported pure sanitizeRenderedRuns.
import test from 'node:test';
import assert from 'node:assert/strict';

import { validateDiagnosticsSnapshot } from '../../src/air-contracts/diagnostics-contract.mjs';
import { createDiagnosticsCollector, sanitizeRenderedRuns } from '../../src/air-runtime/diagnostics.mjs';

const SNAPSHOT_KEYS = [
  'engine',
  'ready',
  'frameCount',
  'layoutCount',
  'drawnBoxes',
  'drawnTextRuns',
  'drawnGlyphs',
  'drawCalls',
  'nonBlankSample',
  'renderedRuns',
  'lastFrame',
  'timing',
  'error',
  'errorCount',
  'errorPhase',
  'frameInFlight',
];

const SAMPLE_RUNS = [
  { kind: 'box', rect: [0, 0, 10, 10], instanceIndex: 0 },
  { kind: 'text', rect: [1, 2, 3, 4], text: 'hi', instanceIndex: 1 },
  { kind: 'image', rect: [5, 6, 7, 8], instanceIndex: 2 },
];

function cloneRuns(runs) {
  return runs.map((run) => ({ ...run, rect: [...run.rect] }));
}

test('snapshot() exposes renderedRuns as an own enumerable accessor cloned per read', () => {
  const c = createDiagnosticsCollector();
  c.setCounts({ drawnBoxes: 3, drawnTextRuns: 1, drawnGlyphs: 5, drawCalls: 2, nonBlankAlphaRatio: 0.5, renderedRuns: SAMPLE_RUNS });
  const snap = c.snapshot();

  const descriptor = Object.getOwnPropertyDescriptor(snap, 'renderedRuns');
  assert.ok(descriptor, 'renderedRuns must be an own property of the snapshot view');
  assert.equal(descriptor.enumerable, true);
  assert.equal(descriptor.configurable, true);
  assert.equal(typeof descriptor.get, 'function');
  assert.equal(descriptor.set, undefined);
  assert.equal('value' in descriptor, false, 'snapshot renderedRuns must be an accessor, not a data property');

  assert.deepEqual(Object.keys(snap), SNAPSHOT_KEYS);

  const counts = c.getCounts();
  assert.equal(
    descriptor.get,
    Object.getOwnPropertyDescriptor(counts, 'renderedRuns').get,
    'snapshot views must reuse the same module-level singleton getter as counts views',
  );

  const firstRead = snap.renderedRuns;
  const secondRead = snap.renderedRuns;
  assert.deepEqual(firstRead, SAMPLE_RUNS);
  assert.deepEqual(secondRead, SAMPLE_RUNS);
  assert.notEqual(firstRead, secondRead, 'every renderedRuns read must be a fresh array');
  assert.notEqual(firstRead[0], secondRead[0], 'run entries must be fresh objects per read');
  assert.notEqual(firstRead[0].rect, secondRead[0].rect, 'rect arrays must be fresh per read');
  assert.equal(firstRead === SAMPLE_RUNS[0], false);
});

test('snapshot() keeps plain-object enumeration semantics (spread/assign/JSON/structuredClone/deepEqual)', () => {
  const c = createDiagnosticsCollector();
  c.setCounts({ drawnBoxes: 3, drawnTextRuns: 1, drawnGlyphs: 5, drawCalls: 2, nonBlankAlphaRatio: 0.5, renderedRuns: SAMPLE_RUNS });
  const snap = c.snapshot();

  const expectedRuns = cloneRuns(SAMPLE_RUNS);
  const spread = { ...snap };
  assert.deepEqual(Object.keys(spread), SNAPSHOT_KEYS);
  assert.deepEqual(spread.renderedRuns, expectedRuns);
  const assigned = Object.assign({}, snap);
  assert.deepEqual(assigned.renderedRuns, expectedRuns);
  assert.deepEqual(JSON.parse(JSON.stringify(snap)).renderedRuns, expectedRuns);
  assert.deepEqual(structuredClone(snap).renderedRuns, expectedRuns);
  assert.deepEqual(
    snap,
    {
      engine: 'air-native',
      ready: false,
      frameCount: 0,
      layoutCount: 0,
      drawnBoxes: 3,
      drawnTextRuns: 1,
      drawnGlyphs: 5,
      drawCalls: 2,
      nonBlankSample: { alphaPixelRatio: 0.5 },
      renderedRuns: expectedRuns,
      lastFrame: snap.lastFrame,
      timing: snap.timing,
      error: null,
      errorCount: 0,
      errorPhase: null,
      frameInFlight: false,
    },
    'deep-strict equality against a plain object holds',
  );
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true);
  assert.equal(validateDiagnosticsSnapshot(structuredClone(snap)).ok, true);
});

test('snapshot-view renderedRuns binds the run list committed at snapshot time across later setCounts', () => {
  const c = createDiagnosticsCollector();
  c.setCounts({ renderedRuns: SAMPLE_RUNS });
  const oldSnap = c.snapshot();
  const oldCounts = c.getCounts();
  assert.deepEqual(oldSnap.renderedRuns, SAMPLE_RUNS);

  const nextRuns = [
    { kind: 'text', rect: [10, 20, 30, 40], text: 'next', instanceIndex: 5 },
    { kind: 'box', rect: [1, 1, 2, 2], instanceIndex: 6 },
  ];
  c.setCounts({ renderedRuns: nextRuns });

  assert.deepEqual(oldSnap.renderedRuns, SAMPLE_RUNS, 'an older snapshot keeps reading the runs committed at its snapshot time');
  assert.deepEqual(oldCounts.renderedRuns, SAMPLE_RUNS, 'an older counts view keeps its own committed runs too');
  const newSnap = c.snapshot();
  assert.deepEqual(newSnap.renderedRuns, nextRuns);
  assert.notEqual(oldSnap.renderedRuns[0], newSnap.renderedRuns[0]);

  c.setCounts({ renderedRuns: [] });
  assert.deepEqual(newSnap.renderedRuns, nextRuns, 'clearing the collector does not clear already-taken views');
  assert.deepEqual(oldSnap.renderedRuns, SAMPLE_RUNS);
  assert.deepEqual(c.snapshot().renderedRuns, []);
});

test('per-read mutation of snapshot renderedRuns never leaks to the collector or other reads', () => {
  const c = createDiagnosticsCollector();
  c.setCounts({ drawnBoxes: 2, renderedRuns: SAMPLE_RUNS });
  const a = c.snapshot();
  const b = c.snapshot();

  const read = a.renderedRuns;
  read[0].rect[0] = 999;
  read[0].kind = 'image';
  read[1].text = 'mutated';
  read[2].instanceIndex = 42;
  read.push({ kind: 'box', rect: [0, 0, 1, 1], instanceIndex: 7 });
  read.length = 1;

  assert.deepEqual(a.renderedRuns, SAMPLE_RUNS);
  assert.deepEqual(b.renderedRuns, SAMPLE_RUNS);
  assert.deepEqual(c.snapshot().renderedRuns, SAMPLE_RUNS);
  assert.deepEqual(c.getCounts().renderedRuns, SAMPLE_RUNS);
  assert.equal(validateDiagnosticsSnapshot(c.snapshot()).ok, true);
});

test('caller input mutation after setCounts (array, entry and rect) never reaches stored runs', () => {
  const c = createDiagnosticsCollector();
  const runs = cloneRuns(SAMPLE_RUNS);
  c.setCounts({ renderedRuns: runs });
  const before = c.snapshot();

  runs[0].rect[0] = 777;
  runs[0].kind = 'image';
  runs[1].text = 'changed';
  runs.pop();
  runs.push({ kind: 'box', rect: [9, 9, 9, 9], instanceIndex: 9 });

  assert.deepEqual(c.snapshot().renderedRuns, SAMPLE_RUNS);
  assert.deepEqual(before.renderedRuns, SAMPLE_RUNS);
});

test('repeated setCounts runs stay equivalent to the pure sanitizeRenderedRuns across grow/shrink/text toggles', () => {
  const c = createDiagnosticsCollector();
  const sequences = [
    [],
    SAMPLE_RUNS,
    [SAMPLE_RUNS[1]],
    [],
    [
      { kind: 'text', rect: [1, 1, 1, 1], text: 'a', instanceIndex: 0 },
      { kind: 'box', rect: [2, 2, 2, 2], instanceIndex: 1 },
      { kind: 'image', rect: [3, 3, 3, 3], instanceIndex: 2 },
      { kind: 'box', rect: [4, 4, 4, 4], text: 123, occluded: true, extra: 'drop', instanceIndex: 3 },
      { kind: 'bogus', rect: [0, 0, 0, 0], instanceIndex: 4 },
      { kind: 'box', rect: [0, 0, 1], instanceIndex: 5 },
      { kind: 'box', rect: [0, 0, 1, 1], instanceIndex: -1 },
      { kind: 'text', rect: [5, 5, 5, 5], text: 'b', instanceIndex: 6 },
    ],
    // text present -> absent on the same slot (kind/rect/instanceIndex unchanged)
    [{ kind: 'text', rect: [1, 1, 1, 1], instanceIndex: 0 }],
    // absent -> present again on the same slot
    [{ kind: 'text', rect: [1, 1, 1, 1], text: 'again', instanceIndex: 0 }],
    // unchanged resubmission of the same list
    [{ kind: 'text', rect: [1, 1, 1, 1], text: 'again', instanceIndex: 0 }],
  ];
  const earlier = [];
  for (const seq of sequences) {
    const input = cloneRuns(seq);
    c.setCounts({ renderedRuns: input });
    const snap = c.snapshot();
    const expected = sanitizeRenderedRuns(seq);
    assert.deepEqual(snap.renderedRuns, expected);
    assert.equal(validateDiagnosticsSnapshot(snap).ok, true);
    assert.equal(snap.renderedRuns.some((run) => 'occluded' in run || 'extra' in run), false);
    earlier.push([snap, expected]);
  }
  // Every previously taken snapshot still reads the content committed when it was taken.
  for (const [snap, expected] of earlier) {
    assert.deepEqual(snap.renderedRuns, expected);
  }
});

test('internal entries carry no text key externally when text is absent, and text field placement matches sanitizeRenderedRuns', () => {
  const c = createDiagnosticsCollector();
  const withoutText = [{ kind: 'box', rect: [0, 0, 1, 1], instanceIndex: 0 }];
  c.setCounts({ renderedRuns: SAMPLE_RUNS });
  c.setCounts({ renderedRuns: withoutText });
  const snap = c.snapshot();
  const runs = snap.renderedRuns;
  assert.deepEqual(runs, withoutText);
  assert.equal('text' in runs[0], false);
  assert.deepEqual(Object.keys(runs[0]), ['kind', 'rect', 'instanceIndex']);

  const withText = [{ kind: 'box', rect: [0, 0, 1, 1], text: '', instanceIndex: 0 }];
  c.setCounts({ renderedRuns: withText });
  const withEmptyText = c.snapshot().renderedRuns;
  assert.deepEqual(withEmptyText, withText);
  assert.equal('text' in withEmptyText[0], true);
  assert.equal(withEmptyText[0].text, '');
});

test('frozenSnapshot() materializes a deep-frozen data renderedRuns and mutation attempts throw', () => {
  const c = createDiagnosticsCollector();
  c.setCounts({ drawnBoxes: 2, renderedRuns: SAMPLE_RUNS });
  const frozen = c.frozenSnapshot();

  const descriptor = Object.getOwnPropertyDescriptor(frozen, 'renderedRuns');
  assert.equal('value' in descriptor, true, 'frozen snapshot exposes renderedRuns as a frozen data property');
  assert.equal(descriptor.get, undefined);
  assert.equal(Object.isFrozen(frozen), true);
  assert.equal(Object.isFrozen(frozen.renderedRuns), true);
  assert.equal(Object.isFrozen(frozen.renderedRuns[0]), true);
  assert.equal(Object.isFrozen(frozen.renderedRuns[0].rect), true);
  assert.deepEqual(Object.keys(frozen), SNAPSHOT_KEYS);
  assert.deepEqual(frozen.renderedRuns, SAMPLE_RUNS);
  assert.equal(validateDiagnosticsSnapshot(frozen).ok, true);

  assert.throws(() => {
    frozen.renderedRuns[0].rect[0] = 999;
  }, TypeError);
  assert.throws(() => {
    frozen.renderedRuns.push({ kind: 'box', rect: [0, 0, 1, 1], instanceIndex: 9 });
  }, TypeError);
  assert.throws(() => {
    frozen.renderedRuns = [];
  }, TypeError);
  assert.deepEqual(c.snapshot().renderedRuns, SAMPLE_RUNS, 'frozenSnapshot leaves the collector untouched');
});

test('published snapshots serialize lazily and keep isolation from later setCounts', async () => {
  const published = [];
  const c = createDiagnosticsCollector({ publish: (snap) => published.push(snap) });
  c.setCounts({ drawnBoxes: 1, renderedRuns: SAMPLE_RUNS });
  const snap = c.publish();
  assert.equal(published.length, 1);
  assert.equal(published[0], snap);
  assert.equal(Object.getOwnPropertyDescriptor(snap, 'renderedRuns').get !== undefined, true);

  c.setCounts({ renderedRuns: [{ kind: 'box', rect: [9, 9, 9, 9], instanceIndex: 0 }] });
  assert.deepEqual(snap.renderedRuns, SAMPLE_RUNS);
  assert.deepEqual(c.getLastPublished().renderedRuns, SAMPLE_RUNS);

  published[0].renderedRuns[0].rect[0] = 12345;
  assert.deepEqual(c.snapshot().renderedRuns, [{ kind: 'box', rect: [9, 9, 9, 9], instanceIndex: 0 }]);
});

test('exported sanitizeRenderedRuns stays pure: fresh deep entries per call, no input aliasing, non-array -> []', () => {
  const input = cloneRuns(SAMPLE_RUNS);
  const first = sanitizeRenderedRuns(input);
  const second = sanitizeRenderedRuns(input);
  assert.deepEqual(first, SAMPLE_RUNS);
  assert.deepEqual(second, SAMPLE_RUNS);
  assert.notEqual(first, second);
  assert.notEqual(first[0], second[0]);
  assert.notEqual(first[0].rect, second[0].rect);
  assert.notEqual(first[0].rect, input[0].rect);
  first[0].rect[0] = 999;
  first[1].text = 'mutated';
  assert.deepEqual(input, SAMPLE_RUNS);
  assert.deepEqual(sanitizeRenderedRuns(null), []);
  assert.deepEqual(sanitizeRenderedRuns(undefined), []);
  assert.deepEqual(sanitizeRenderedRuns({ length: 1, 0: SAMPLE_RUNS[0] }), []);
  assert.deepEqual(
    sanitizeRenderedRuns([{ kind: 'text', rect: [1, 2, 3, 4], text: 'x', instanceIndex: 0, occluded: true, extra: 1 }]),
    [{ kind: 'text', rect: [1, 2, 3, 4], text: 'x', instanceIndex: 0 }],
  );
});

test('setCounts with a non-array renderedRuns clears stored runs like sanitizeRenderedRuns', () => {
  const c = createDiagnosticsCollector();
  c.setCounts({ renderedRuns: SAMPLE_RUNS });
  assert.deepEqual(c.snapshot().renderedRuns, SAMPLE_RUNS);
  c.setCounts({ renderedRuns: null });
  assert.deepEqual(c.snapshot().renderedRuns, []);
  c.setCounts({ renderedRuns: { length: 1, 0: SAMPLE_RUNS[0] } });
  assert.deepEqual(c.snapshot().renderedRuns, []);
  c.setCounts({ renderedRuns: SAMPLE_RUNS });
  assert.deepEqual(c.snapshot().renderedRuns, SAMPLE_RUNS);
  // partial setCounts (no renderedRuns key) keeps the committed list
  c.setCounts({ drawnBoxes: 4 });
  assert.deepEqual(c.snapshot().renderedRuns, SAMPLE_RUNS);
  assert.equal(validateDiagnosticsSnapshot(c.snapshot()).ok, true);
});
