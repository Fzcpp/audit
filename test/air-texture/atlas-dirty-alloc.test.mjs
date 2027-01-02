// M792: atlas-dirty hot-path allocation cuts (reused scratch normalization and
// tombstone compaction in the coalesce fold) must stay behavior-identical to
// the allocation-heavy reference. Pure Node only (no GL/browser).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeDirtyRect,
  coalesceDirtyRects,
} from '../../src/air-texture/atlas-dirty.mjs';

test('M792 normalizeDirtyRect scratch reuse keeps earlier results intact', () => {
  const first = normalizeDirtyRect({ x: 1, y: 2, w: 3, h: 4 }, 64, 64);
  const second = normalizeDirtyRect({ x: 10, y: 20, w: 5, h: 6 }, 64, 64);
  assert.deepEqual(first, { x: 1, y: 2, w: 3, h: 4, width: 3, height: 4 });
  assert.deepEqual(second, { x: 10, y: 20, w: 5, h: 6, width: 5, height: 6 });
  assert.notEqual(first, second);
});

test('M792 normalizeDirtyRect fractional span ends, clamping and w/width alias', () => {
  assert.deepEqual(normalizeDirtyRect({ x: 1.9, y: 2.2, w: 10.2, h: 3.3 }, 64, 64), {
    x: 1, y: 2, w: 12, h: 4, width: 12, height: 4,
  });
  assert.deepEqual(normalizeDirtyRect({ x: -5, y: -5, w: 10, h: 10 }, 64, 64), {
    x: 0, y: 0, w: 5, h: 5, width: 5, height: 5,
  });
  assert.deepEqual(normalizeDirtyRect({ x: 60, y: 60, w: 100, h: 100 }, 64, 64), {
    x: 60, y: 60, w: 4, h: 4, width: 4, height: 4,
  });
  assert.equal(normalizeDirtyRect({ x: 999, y: 0, w: 10, h: 10 }, 64, 64), null);
  assert.deepEqual(normalizeDirtyRect({ x: 0, y: 0, width: 7, height: 8, w: 5, h: 6 }, 64, 64), {
    x: 0, y: 0, w: 5, h: 6, width: 5, height: 6,
  });
});

test('M792 coalesceDirtyRects restart rescan merges a grown box with earlier survivors', () => {
  const out = coalesceDirtyRects([
    { x: 0, y: 0, w: 3, h: 2 },
    { x: 8, y: 0, w: 3, h: 2 },
    { x: 5, y: 0, w: 2, h: 2 },
  ], { width: 64, height: 64, unionAreaRatio: 1.3 });
  assert.deepEqual(out, [{ x: 0, y: 0, w: 11, h: 2, width: 11, height: 2 }]);
});

test('M792 coalesceDirtyRects tombstone compaction keeps surviving rect order', () => {
  const out = coalesceDirtyRects([
    { x: 0, y: 0, w: 2, h: 2 },
    { x: 10, y: 0, w: 2, h: 2 },
    { x: 20, y: 0, w: 2, h: 2 },
    { x: 40, y: 0, w: 2, h: 2 },
    { x: 9, y: 0, w: 4, h: 2 },
  ], { width: 64, height: 64, maxRects: 4 });
  assert.deepEqual(out, [
    { x: 0, y: 0, w: 2, h: 2, width: 2, height: 2 },
    { x: 20, y: 0, w: 2, h: 2, width: 2, height: 2 },
    { x: 40, y: 0, w: 2, h: 2, width: 2, height: 2 },
    { x: 9, y: 0, w: 4, h: 2, width: 4, height: 2 },
  ]);
});

test('M792 coalesceDirtyRects fractional spans merge exactly and out-of-bounds drop', () => {
  const out = coalesceDirtyRects([
    { x: 1.9, y: 2.2, w: 10.2, h: 3.3 },
    { x: 12.1, y: 2.2, w: 4.4, h: 3.3 },
    { x: 1.9, y: 2.2, w: 2, h: 2 },
  ], { width: 64, height: 64 });
  assert.deepEqual(out, [{ x: 1, y: 2, w: 16, h: 4, width: 16, height: 4 }]);

  const dropped = coalesceDirtyRects([
    { x: -5, y: -5, w: 10, h: 10 },
    { x: 999, y: 999, w: 10, h: 10 },
    { x: 5, y: 5, w: 0, h: 0 },
  ], { width: 100, height: 100 });
  assert.deepEqual(dropped, [{ x: 0, y: 0, w: 5, h: 5, width: 5, height: 5 }]);
});

test('M792 coalesceDirtyRects clamps atlas bounds to integers like normalizeDirtyRect', () => {
  const rects = [{ x: 0, y: 0, w: 100, h: 10 }];
  assert.deepEqual(coalesceDirtyRects(rects, { width: 63.9, height: 50.2 }), [
    { x: 0, y: 0, w: 63, h: 10, width: 63, height: 10 },
  ]);
  assert.deepEqual(coalesceDirtyRects(rects, { atlasWidth: 32, atlasHeight: 32 }), [
    { x: 0, y: 0, w: 32, h: 10, width: 32, height: 10 },
  ]);
  assert.throws(
    () => coalesceDirtyRects(rects, { width: NaN, height: 64 }),
    (err) => err.code === 'ATLAS_DIRTY_INVALID_DIMENSION',
  );
  assert.deepEqual(coalesceDirtyRects(rects, { width: 0, height: 64 }), []);
});

test('M792 coalesceDirtyRects edge-adjacent merges, corner contact stays separate', () => {
  assert.deepEqual(
    coalesceDirtyRects([{ x: 0, y: 0, w: 4, h: 4 }, { x: 4, y: 0, w: 4, h: 4 }], { width: 64, height: 64 }),
    [{ x: 0, y: 0, w: 8, h: 4, width: 8, height: 4 }],
  );
  assert.deepEqual(
    coalesceDirtyRects([{ x: 0, y: 0, w: 4, h: 4 }, { x: 4, y: 4, w: 4, h: 4 }], { width: 64, height: 64 }),
    [
      { x: 0, y: 0, w: 4, h: 4, width: 4, height: 4 },
      { x: 4, y: 4, w: 4, h: 4, width: 4, height: 4 },
    ],
  );
});

test('M792 coalesceDirtyRects fails closed on unreadable rects and keeps normal coalescing on valid neighbours', () => {
  const cause = new Error('boom');
  const throwing = { get x() { throw cause; }, y: 0, w: 4, h: 4 };
  assert.throws(() => normalizeDirtyRect(throwing, 64, 64), (err) => err.code === 'ATLAS_DIRTY_RECT_INVALID' && err.cause === cause);
  assert.throws(() => coalesceDirtyRects([{ x: 0, y: 0, w: 2, h: 2 }, throwing]), (err) => err.code === 'ATLAS_DIRTY_RECT_INVALID');
  assert.deepEqual(
    coalesceDirtyRects([null, 42, { x: 1, y: 1, w: 2, h: 2 }, { x: 1, y: 1, w: 0, h: 5 }]),
    [{ x: 1, y: 1, w: 2, h: 2, width: 2, height: 2 }],
  );
  assert.deepEqual(coalesceDirtyRects(null), []);
  assert.deepEqual(coalesceDirtyRects(undefined), []);
});

test('M792 coalesceDirtyRects leaves inputs untouched and returns fresh shaped rects', () => {
  const src = { x: 3, y: 4, width: 7, height: 8 };
  const out = coalesceDirtyRects([src], { width: 64, height: 64 });
  assert.deepEqual(out, [{ x: 3, y: 4, w: 7, h: 8, width: 7, height: 8 }]);
  assert.notEqual(out[0], src);
  assert.deepEqual(src, { x: 3, y: 4, width: 7, height: 8 });
  assert.deepEqual(Object.keys(out[0]).sort(), ['h', 'height', 'w', 'width', 'x', 'y']);
});

test('M792 coalesceDirtyRects maxRects fold still picks the minimal extra-area pair', () => {
  const out = coalesceDirtyRects([
    { x: 0, y: 0, w: 2, h: 2 },
    { x: 40, y: 40, w: 2, h: 2 },
    { x: 50, y: 40, w: 2, h: 2 },
    { x: 100, y: 100, w: 2, h: 2 },
  ], { maxRects: 2, unionAreaRatio: 1.01 });
  assert.deepEqual(out, [
    { x: 0, y: 0, w: 52, h: 42, width: 52, height: 42 },
    { x: 100, y: 100, w: 2, h: 2, width: 2, height: 2 },
  ]);
});

test('M792 coalesceDirtyRects repeated calls do not leak scratch state', () => {
  const big = coalesceDirtyRects([
    { x: 0, y: 0, w: 3, h: 2 },
    { x: 8, y: 0, w: 3, h: 2 },
    { x: 5, y: 0, w: 2, h: 2 },
  ], { width: 64, height: 64, unionAreaRatio: 1.3 });
  const small = coalesceDirtyRects([{ x: 2, y: 3, w: 1, h: 1 }], { width: 64, height: 64 });
  const again = coalesceDirtyRects([{ x: 2, y: 3, w: 1, h: 1 }], { width: 64, height: 64 });
  assert.deepEqual(big, [{ x: 0, y: 0, w: 11, h: 2, width: 11, height: 2 }]);
  assert.deepEqual(small, [{ x: 2, y: 3, w: 1, h: 1, width: 1, height: 1 }]);
  assert.deepEqual(again, small);
  assert.notEqual(small, again);
  assert.notEqual(small[0], again[0]);
});
