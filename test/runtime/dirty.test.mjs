import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeDirtyRanges } from '../../src/ir/slots.mjs';
import {
  DIRTY_ALL,
  DIRTY_FIELD,
  DIRTY_GEOM,
  DIRTY_LAYOUT,
  DirtyTracker,
  createDirtyTracker,
} from '../../src/runtime/dirty.mjs';

test('DirtyTracker starts clean and mark() updates O(1) channel flags and counts', () => {
  const tracker = createDirtyTracker();
  assert.ok(tracker instanceof DirtyTracker);
  assert.equal(tracker.isEmpty, true);
  assert.deepEqual(tracker.snapshot(), {
    flags: 0,
    layout: false,
    geom: false,
    field: false,
    dirtyRanges: [],
    rawRangeCount: 0,
    counts: { layout: 0, geom: 0, field: 0 },
  });

  tracker.mark(DIRTY_LAYOUT);
  assert.equal(tracker.isEmpty, false);
  assert.equal(tracker.has(DIRTY_LAYOUT), true);
  assert.equal(tracker.has(DIRTY_GEOM), false);
  tracker.mark(DIRTY_GEOM);
  tracker.mark(DIRTY_LAYOUT);
  const snap = tracker.snapshot();
  assert.equal(snap.flags, DIRTY_LAYOUT | DIRTY_GEOM);
  assert.equal(snap.layout, true);
  assert.equal(snap.geom, true);
  assert.equal(snap.field, false);
  assert.deepEqual(snap.counts, { layout: 2, geom: 1, field: 0 });

  tracker.mark(DIRTY_LAYOUT | DIRTY_FIELD);
  assert.equal(tracker.snapshot().counts.layout, 3);
  assert.equal(tracker.snapshot().counts.field, 1);
  assert.equal(tracker.markLayout(), DIRTY_LAYOUT | DIRTY_GEOM | DIRTY_FIELD);
  assert.equal(tracker.markGeom(), DIRTY_ALL);
  assert.equal(tracker.markField(), DIRTY_ALL);
  assert.equal(tracker.has(DIRTY_ALL), true);

  assert.throws(() => tracker.mark(0), /unsupported channel mask 0/);
  assert.throws(() => tracker.mark(8), /unsupported channel mask 8/);
  assert.throws(() => tracker.mark(1.5), /unsupported channel mask 1\.5/);
  assert.throws(() => tracker.has(0), /unsupported channel mask 0/);
});

test('field ranges merge overlaps and adjacent intervals while preserving exact byte endpoints', () => {
  const tracker = new DirtyTracker();
  tracker.addFieldRange(8, 12);
  tracker.addFieldRange(0, 4);
  tracker.addFieldRanges([[4, 8], { start: 16, end: 20 }, [18, 24]]);
  const snap = tracker.snapshot();
  assert.equal(snap.field, true);
  assert.equal(snap.flags, DIRTY_FIELD);
  assert.equal(snap.rawRangeCount, 5);
  assert.equal(snap.counts.field, 5);
  assert.deepEqual(snap.dirtyRanges, [[0, 12], [16, 24]]);
  assert.deepEqual(snap.dirtyRanges, mergeDirtyRanges([[8, 12], [0, 4], [4, 8], [16, 20], [18, 24]]));
  assert.ok(Array.isArray(snap.dirtyRanges[0]));

  tracker.addFieldRange(5, 7);
  assert.deepEqual(tracker.snapshot().dirtyRanges, [[0, 12], [16, 24]]);
  assert.equal(tracker.snapshot().rawRangeCount, 6);

  const zero = new DirtyTracker();
  zero.addFieldRange(4, 4);
  assert.equal(zero.snapshot().field, true);
  assert.deepEqual(zero.snapshot().dirtyRanges, []);
  assert.equal(zero.snapshot().counts.field, 0);

  assert.throws(() => tracker.addFieldRange(-1, 4), /start must be a non-negative integer/);
  assert.throws(() => tracker.addFieldRange(4, 2), /invalid range \[4, 2\)/);
  assert.throws(() => tracker.addFieldRange(1.5, 2), /start must be a non-negative integer/);
  assert.throws(() => tracker.addFieldRange(0, 1.5), /invalid range \[0, 1\.5\)/);
  assert.throws(() => tracker.addFieldRanges(5), /expected an iterable of ranges/);
  assert.equal(tracker.addFieldRanges(null), tracker);
});

test('snapshot() is non-destructive and take() returns merged ranges then resets all state', () => {
  const tracker = new DirtyTracker();
  tracker.mark(DIRTY_GEOM);
  tracker.addFieldRange(4, 8);
  tracker.addFieldRange(0, 4);

  const first = tracker.snapshot();
  const second = tracker.snapshot();
  assert.deepEqual(first, second);
  assert.deepEqual(first.dirtyRanges, [[0, 8]]);
  assert.equal(first.geom, true);
  assert.equal(first.field, true);

  const taken = tracker.take();
  assert.deepEqual(taken, first);
  assert.equal(tracker.isEmpty, true);
  assert.deepEqual(tracker.snapshot(), {
    flags: 0,
    layout: false,
    geom: false,
    field: false,
    dirtyRanges: [],
    rawRangeCount: 0,
    counts: { layout: 0, geom: 0, field: 0 },
  });
  assert.deepEqual(tracker.take().dirtyRanges, []);
});

test('clear() resets flags, ranges and counts', () => {
  const tracker = new DirtyTracker();
  tracker.mark(DIRTY_ALL);
  tracker.addFieldRange(0, 4);
  assert.equal(tracker.isEmpty, false);
  tracker.clear();
  assert.equal(tracker.isEmpty, true);
  assert.deepEqual(tracker.snapshot().counts, { layout: 0, geom: 0, field: 0 });
  assert.deepEqual(tracker.snapshot().dirtyRanges, []);
});
