// M665: bounded memo for the pure clip-geometry helpers in
// `src/air-assembly/clip-path.mjs`.
//
// `clipShapeBounds` / `clipShapeContainsPoint` run every frame on the same
// resolved shapes; the polygon vertex revalidation + extremes scan dominated
// the CPU profile. The helpers now memoize polygon geometry by the
// `points` array reference and scalar-keyed bounds by shape type + geometry
// scalars, both capped at 256 entries. These tests pin semantics equivalence
// and the anti-pollution contract (returned bounds arrays are copies).
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  clipShapeBounds,
  clipShapeContainsPoint,
} from '../../src/air-assembly/clip-path.mjs';

const BOX = { x: 0, y: 0, w: 100, h: 100 };

test('M665 bounds are stable and deepEqual across repeated calls', () => {
  const polygon = {
    type: 'polygon',
    fillRule: 'nonzero',
    points: [{ x: 20, y: 30 }, { x: 100, y: 30 }, { x: 100, y: 50 }, { x: 20, y: 50 }],
  };
  const inset = { type: 'inset', rect: { x: 30, y: 30, w: 60, h: 20 } };
  const circle = { type: 'circle', center: { x: 50, y: 50 }, radius: 10 };
  const ellipse = { type: 'ellipse', center: { x: 50, y: 50 }, radiusX: 30, radiusY: 10 };

  assert.deepEqual(clipShapeBounds(polygon), { x: 20, y: 30, w: 80, h: 20 });
  assert.deepEqual(clipShapeBounds(polygon), { x: 20, y: 30, w: 80, h: 20 });
  assert.deepEqual(clipShapeBounds(inset), { x: 30, y: 30, w: 60, h: 20 });
  assert.deepEqual(clipShapeBounds(inset), { x: 30, y: 30, w: 60, h: 20 });
  assert.deepEqual(clipShapeBounds(circle), { x: 40, y: 40, w: 20, h: 20 });
  assert.deepEqual(clipShapeBounds(circle), { x: 40, y: 40, w: 20, h: 20 });
  assert.deepEqual(clipShapeBounds(ellipse), { x: 20, y: 40, w: 60, h: 20 });
  assert.deepEqual(clipShapeBounds(ellipse), { x: 20, y: 40, w: 60, h: 20 });
});

test('M665 mutating a returned bounds object never pollutes later calls', () => {
  const circle = { type: 'circle', center: { x: 50, y: 50 }, radius: 10 };
  const polygon = { type: 'polygon', points: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 10 }] };
  const inset = { type: 'inset', rect: { x: 1, y: 2, w: 3, h: 4 } };
  const ellipse = { type: 'ellipse', center: { x: 5, y: 5 }, radiusX: 2, radiusY: 3 };

  for (const shape of [circle, polygon, inset, ellipse]) {
    const first = clipShapeBounds(shape);
    assert.ok(first);
    const snapshot = { ...first };
    first.x = -999; first.y = -999; first.w = 1234; first.h = -1;
    delete first.w;
    assert.deepEqual(clipShapeBounds(shape), snapshot, `polluted result must not leak (${shape.type})`);
    assert.notEqual(clipShapeBounds(shape), clipShapeBounds(shape), 'each call returns a fresh object');
  }
});

test('M665 same shape with different boxes resolves distinct bounds', () => {
  const boxA = { x: 0, y: 0, w: 100, h: 50 };
  const boxB = { x: 10, y: 20, w: 200, h: 80 };

  const circleA = { type: 'circle', center: { x: 50, y: 25 }, radius: 10 };
  const circleB = { type: 'circle', center: { x: 110, y: 60 }, radius: 10 };
  assert.deepEqual(clipShapeBounds(circleA), { x: 40, y: 15, w: 20, h: 20 });
  assert.deepEqual(clipShapeBounds(circleB), { x: 100, y: 50, w: 20, h: 20 });
  assert.notDeepEqual(clipShapeBounds(circleA), clipShapeBounds(circleB));

  const insetA = { type: 'inset', rect: { x: 10, y: 10, w: 80, h: 30 } };
  const insetB = { type: 'inset', rect: { x: 30, y: 40, w: 140, h: 40 } };
  assert.deepEqual(clipShapeBounds(insetA), { x: 10, y: 10, w: 80, h: 30 });
  assert.deepEqual(clipShapeBounds(insetB), { x: 30, y: 40, w: 140, h: 40 });

  const ellipseA = { type: 'ellipse', center: { x: 50, y: 25 }, radiusX: 20, radiusY: 10 };
  const ellipseB = { type: 'ellipse', center: { x: 110, y: 60 }, radiusX: 40, radiusY: 20 };
  assert.deepEqual(clipShapeBounds(ellipseA), { x: 30, y: 15, w: 40, h: 20 });
  assert.deepEqual(clipShapeBounds(ellipseB), { x: 70, y: 40, w: 80, h: 40 });

  // Two polygons with identical coordinates but distinct points arrays both
  // resolve correctly (key is the array reference, not coordinates).
  const polygonA = { type: 'polygon', points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 50 }, { x: 0, y: 50 }] };
  const polygonB = { type: 'polygon', points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 50 }, { x: 0, y: 50 }] };
  assert.deepEqual(clipShapeBounds(polygonA), { x: 0, y: 0, w: 100, h: 50 });
  assert.deepEqual(clipShapeBounds(polygonB), { x: 0, y: 0, w: 100, h: 50 });
  assert.deepEqual(clipShapeBounds(polygonA), clipShapeBounds(polygonB));
});

test('M665 containsPoint boundary semantics unchanged after memoization', () => {
  const square = {
    type: 'polygon',
    fillRule: 'nonzero',
    points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }],
  };
  // Corners and edge midpoints count as inside; beyond the boundary is outside.
  for (const [x, y] of [[0, 0], [100, 0], [100, 100], [0, 100], [50, 0], [50, 50], [50, 100], [0, 50], [100, 50]]) {
    assert.equal(clipShapeContainsPoint(square, x, y), true, `square boundary (${x}, ${y})`);
  }
  for (const [x, y] of [[-1, 50], [101, 50], [50, -1], [50, 101]]) {
    assert.equal(clipShapeContainsPoint(square, x, y), false, `square outside (${x}, ${y})`);
  }

  const circle = { type: 'circle', center: { x: 50, y: 50 }, radius: 10 };
  assert.equal(clipShapeContainsPoint(circle, 60, 50), true, 'circle right edge inside');
  assert.equal(clipShapeContainsPoint(circle, 50, 40), true, 'circle top edge inside');
  assert.equal(clipShapeContainsPoint(circle, 60.001, 50), false, 'circle beyond radius outside');
  // Repeated queries (memo hits) stay identical.
  assert.equal(clipShapeContainsPoint(circle, 60, 50), true);
  assert.equal(clipShapeContainsPoint(circle, 60.001, 50), false);

  const ellipse = { type: 'ellipse', center: { x: 50, y: 50 }, radiusX: 20, radiusY: 10 };
  assert.equal(clipShapeContainsPoint(ellipse, 70, 50), true, 'ellipse right edge inside');
  assert.equal(clipShapeContainsPoint(ellipse, 50, 60), true, 'ellipse top edge inside');
  assert.equal(clipShapeContainsPoint(ellipse, 70.001, 50), false, 'ellipse beyond radius outside');

  const inset = {
    type: 'inset',
    rect: { x: 10, y: 10, w: 80, h: 60 },
    round: { horizontal: [10, 10, 10, 10], vertical: null },
  };
  assert.equal(clipShapeContainsPoint(inset, 10, 40), true, 'inset left edge inside');
  assert.equal(clipShapeContainsPoint(inset, 90, 40), true, 'inset right edge inside');
  assert.equal(clipShapeContainsPoint(inset, 50, 10), true, 'inset top edge inside');
  assert.equal(clipShapeContainsPoint(inset, 50, 70), true, 'inset bottom edge inside');
  assert.equal(clipShapeContainsPoint(inset, 10, 10), false, 'rounded corner outside');
  assert.equal(clipShapeContainsPoint(inset, 50, 50), true, 'inset center inside');

  // Double-wound square: nonzero inside, evenodd hole.
  const wound = {
    type: 'polygon',
    fillRule: 'nonzero',
    points: [
      { x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 },
      { x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 },
    ],
  };
  const woundEvenOdd = { ...wound, fillRule: 'evenodd' };
  assert.equal(clipShapeContainsPoint(wound, 50, 50), true, 'evenodd hole: nonzero inside');
  assert.equal(clipShapeContainsPoint(woundEvenOdd, 50, 50), false, 'evenodd hole: cancelled');
  assert.equal(clipShapeContainsPoint(wound, 0, 50), true, 'nonzero hull boundary inside');
  assert.equal(clipShapeContainsPoint(woundEvenOdd, 0, 50), true, 'evenodd hull boundary inside');
});

test('M665 bounded memo stays correct past its 256-entry cap', () => {
  // Insert > 256 distinct keys to force the half-eviction path, then verify
  // both the recent and the surviving entries still resolve correctly.
  const shapes = [];
  for (let i = 0; i < 600; i += 1) {
    const shape = { type: 'circle', center: { x: i * 2, y: i * 3 }, radius: 5 + (i % 7) };
    shapes.push(shape);
    assert.deepEqual(clipShapeBounds(shape), {
      x: i * 2 - (5 + (i % 7)),
      y: i * 3 - (5 + (i % 7)),
      w: 2 * (5 + (i % 7)),
      h: 2 * (5 + (i % 7)),
    });
  }
  // Re-check a spread of earlier shapes: evicted entries recompute correctly.
  for (const i of [0, 1, 17, 255, 256, 300, 599]) {
    const shape = shapes[i];
    const expected = {
      x: i * 2 - (5 + (i % 7)),
      y: i * 3 - (5 + (i % 7)),
      w: 2 * (5 + (i % 7)),
      h: 2 * (5 + (i % 7)),
    };
    assert.deepEqual(clipShapeBounds(shape), expected);
    assert.equal(clipShapeContainsPoint(shape, i * 2, i * 3), true);
  }
  // Polygons beyond the cap as well (distinct points arrays).
  const polygons = [];
  for (let i = 0; i < 400; i += 1) {
    const polygon = {
      type: 'polygon',
      points: [{ x: i, y: i }, { x: i + 10, y: i }, { x: i + 10, y: i + 4 }, { x: i, y: i + 4 }],
    };
    polygons.push(polygon);
    assert.deepEqual(clipShapeBounds(polygon), { x: i, y: i, w: 10, h: 4 });
  }
  for (const i of [0, 5, 199, 399]) {
    assert.deepEqual(clipShapeBounds(polygons[i]), { x: i, y: i, w: 10, h: 4 });
    assert.equal(clipShapeContainsPoint(polygons[i], i + 5, i + 2), true);
    assert.equal(clipShapeContainsPoint(polygons[i], i + 11, i + 2), false);
  }
});

test('M665 invalid shapes still fail closed to null/false after memoization', () => {
  assert.equal(clipShapeBounds(null), null);
  assert.equal(clipShapeBounds({ type: 'polygon', points: [{ x: 0, y: 0 }] }), null);
  assert.equal(clipShapeBounds({ type: 'polygon', points: [] }), null);
  assert.equal(clipShapeBounds({ type: 'circle', center: { x: 0, y: 0 }, radius: 0 }), null);
  assert.equal(clipShapeBounds({ type: 'circle', center: { x: 0, y: 0 }, radius: 1e308 }), null);
  assert.equal(clipShapeBounds({ type: 'ellipse', center: { x: 1e308, y: -1e308 }, radiusX: 1e308, radiusY: 1e308 }), null);
  assert.equal(clipShapeBounds({ type: 'inset', rect: { x: 0, y: 0, w: 0, h: 10 } }), null);
  assert.equal(clipShapeContainsPoint({ type: 'polygon', points: [{ x: 0, y: 0 }] }, 0, 0), false);
  assert.equal(clipShapeContainsPoint(null, 0, 0), false);
  assert.equal(clipShapeContainsPoint({ type: 'circle', center: { x: 0, y: 0 }, radius: 1 }, NaN, 0), false);

  // Throwing getters fail closed with a typed error and never poison the memo.
  const hostile = {};
  Object.defineProperty(hostile, 'type', { get() { throw new Error('boom'); } });
  assert.throws(
    () => clipShapeBounds(hostile),
    (error) => error.code === 'CLIP_PATH_ERROR' && error.name === 'ClipPathError' && error.cause?.message === 'boom',
  );
  assert.throws(
    () => clipShapeContainsPoint(hostile, 0, 0),
    (error) => error.code === 'CLIP_PATH_ERROR' && error.cause?.message === 'boom',
  );
  assert.deepEqual(
    clipShapeBounds({ type: 'circle', center: { x: 1, y: 2 }, radius: 3 }),
    { x: -2, y: -1, w: 6, h: 6 },
    'memo stays clean after a throwing getter',
  );

  // Huge-but-finite geometry keeps its overflow-safe behavior on memo hits.
  const huge = { type: 'polygon', points: [{ x: -1e200, y: 0 }, { x: 1e200, y: 0 }, { x: 0, y: 1e200 }] };
  assert.equal(clipShapeContainsPoint(huge, 0, -1e200), false);
  assert.equal(clipShapeContainsPoint(huge, 0, 1e180), true);
  assert.equal(clipShapeContainsPoint(huge, 0, -1e200), false);
  assert.deepEqual(clipShapeBounds(huge), { x: -1e200, y: 0, w: 2e200, h: 1e200 });
  const overflowing = { type: 'polygon', points: [{ x: -1e308, y: 0 }, { x: 1e308, y: 0 }, { x: 0, y: 1e308 }] };
  assert.equal(clipShapeBounds(overflowing), null, 'w overflows to Infinity => null');
});

test('M665 memo does not leak across a mutated scalar shape', () => {
  // Scalar-keyed bounds (circle center/radius) recalc when the shape mutates
  // to a new geometry — the key includes every geometry scalar.
  const circle = { type: 'circle', center: { x: 50, y: 50 }, radius: 10 };
  assert.deepEqual(clipShapeBounds(circle), { x: 40, y: 40, w: 20, h: 20 });
  circle.center.x = 200;
  circle.radius = 30;
  assert.deepEqual(clipShapeBounds(circle), { x: 170, y: 20, w: 60, h: 60 });
  assert.equal(clipShapeContainsPoint(circle, 200, 20), true, 'top edge at radius 30');
  assert.equal(clipShapeContainsPoint(circle, 200, 19), false, 'beyond radius 30');
});
