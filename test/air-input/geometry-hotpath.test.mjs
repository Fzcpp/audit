import test from 'node:test';
import assert from 'node:assert/strict';

import {
  intersectRects,
  normalizeRect,
  rectContainsPoint,
} from '../../src/air-input/geometry.mjs';

function expectedIntersect(a, b) {
  const fa = normalizeRect(a);
  const fb = normalizeRect(b);
  if (!fa || !fb) return null;
  const left = Math.max(fa.x, fb.x);
  const top = Math.max(fa.y, fb.y);
  const right = Math.min(fa.x + fa.width, fb.x + fb.width);
  const bottom = Math.min(fa.y + fa.height, fb.y + fb.height);
  const width = right - left;
  const height = bottom - top;
  if (!(width > 0) || !(height > 0) || !Number.isFinite(width) || !Number.isFinite(height)) return null;
  return { x: left === 0 ? 0 : left, y: top === 0 ? 0 : top, width, height };
}

const RECT_FORMS = [
  { x: 0, y: 0, width: 10, height: 10 },
  { x: -5.5, y: 2.25, width: 7.75, height: 3.5 },
  { x: 1e300, y: -1e300, width: 1e300, height: 1e300 },
  { x: -0, y: -0, width: 4, height: 4 },
  { x: 0, y: 0, w: 10, h: 10 },
  { x: 2, y: 3, width: 0, height: 5 },
  { x: 2, y: 3, width: 5, height: 0 },
  { x: 2, y: 3, width: -1, height: 5 },
  { x: NaN, y: 0, width: 1, height: 1 },
  { x: 0, y: 0, width: Infinity, height: 1 },
  { left: 1, top: 1, right: 5, bottom: 5 },
  { left: 1, top: 1, width: 4, height: 4 },
  { x: 1, y: 1, width: 4, height: 4, right: 99 },
  { x: 1, y: 1, width: 4, height: 4, left: 99 },
  [1, 1, 4, 4],
  [1, 1, 4],
  null,
  undefined,
  'not-a-rect',
  42,
  {},
];

test('intersectRects fast path is value-equivalent to normalizeRect-based intersection', () => {
  for (const a of RECT_FORMS) {
    for (const b of RECT_FORMS) {
      const aAbsent = a === null || a === undefined;
      const bAbsent = b === null || b === undefined;
      if (aAbsent && bAbsent) {
        assert.equal(intersectRects(a, b), null);
        continue;
      }
      if (aAbsent) {
        assert.equal(intersectRects(a, b), normalizeRect(b) ? b : null);
        continue;
      }
      if (bAbsent) {
        assert.equal(intersectRects(a, b), normalizeRect(a) ? a : null);
        continue;
      }
      assert.deepEqual(intersectRects(a, b), expectedIntersect(a, b), `${JSON.stringify(a)} x ${JSON.stringify(b)}`);
    }
  }
});

test('intersectRects fast path returns a fresh result object on every call', () => {
  const a = { x: 0, y: 0, width: 10, height: 10 };
  const b = { x: 5, y: 5, width: 10, height: 10 };
  const first = intersectRects(a, b);
  assert.deepEqual(first, { x: 5, y: 5, width: 5, height: 5 });
  first.x = -999;
  first.width = 0;
  const second = intersectRects(a, b);
  assert.deepEqual(second, { x: 5, y: 5, width: 5, height: 5 });
  assert.notEqual(first, second);
  assert.deepEqual(a, { x: 0, y: 0, width: 10, height: 10 });
  assert.deepEqual(b, { x: 5, y: 5, width: 10, height: 10 });
});

test('intersectRects fast path normalizes -0 edges and returns null for zero-area contact', () => {
  const neg = intersectRects({ x: -0, y: -0, width: 4, height: 4 }, { x: -0, y: -0, width: 2, height: 2 });
  assert.ok(Object.is(neg.x, 0));
  assert.ok(Object.is(neg.y, 0));
  assert.equal(intersectRects({ x: 0, y: 0, width: 4, height: 4 }, { x: 4, y: 0, width: 4, height: 4 }), null);
  assert.equal(intersectRects({ x: 0, y: 0, width: 4, height: 4 }, { x: 0, y: 4, width: 4, height: 4 }), null);
});

test('intersectRects fast path falls back to full normalization for mixed and edge-only forms', () => {
  const mixed = intersectRects({ x: 0, y: 0, width: 10, height: 10 }, { left: 5, top: 5, right: 15, bottom: 15 });
  assert.deepEqual(mixed, { x: 5, y: 5, width: 5, height: 5 });
  const tuple = intersectRects({ x: 0, y: 0, w: 10, h: 10 }, [5, 5, 10, 10]);
  assert.deepEqual(tuple, { x: 5, y: 5, width: 5, height: 5 });
  const huge = intersectRects({ x: 1e300, y: 0, width: 1e300, height: 1 }, { x: 1e300, y: 0, width: 1e300, height: 1 });
  assert.deepEqual(huge, { x: 1e300, y: 0, width: 1e300, height: 1 });
});

test('rectContainsPoint numeric fast path matches half-open semantics and rejects invalid inputs', () => {
  const rect = { x: 0, y: 0, width: 10, height: 10 };
  assert.equal(rectContainsPoint(rect, 0, 0), true);
  assert.equal(rectContainsPoint(rect, 9.999, 9.999), true);
  assert.equal(rectContainsPoint(rect, 10, 5), false);
  assert.equal(rectContainsPoint(rect, 5, 10), false);
  assert.equal(rectContainsPoint(rect, -1, 5), false);
  assert.equal(rectContainsPoint({ x: 0, y: 0, width: 0, height: 10 }, 0, 5), false);
  assert.equal(rectContainsPoint({ x: 0, y: 0, width: 10, height: 0 }, 5, 0), false);
  assert.equal(rectContainsPoint({ x: 0, y: 0, width: -1, height: 10 }, 0, 5), false);
  assert.equal(rectContainsPoint({ x: 0, y: 0, width: Infinity, height: 10 }, 5, 5), false);
  assert.equal(rectContainsPoint({ x: NaN, y: 0, width: 10, height: 10 }, 5, 5), false);
  assert.equal(rectContainsPoint({ x: '0', y: 0, width: 10, height: 10 }, 5, 5), false);
  assert.equal(rectContainsPoint({ x: 0, y: 0, width: 10, height: 10 }, NaN, 5), false);
  assert.equal(rectContainsPoint({ x: 0, y: 0, width: 10, height: 10 }, 5, Infinity), false);
  assert.equal(rectContainsPoint(null, 5, 5), false);
  assert.equal(rectContainsPoint(rect, '5', 5), false);
  assert.equal(rectContainsPoint({ x: 1e308, y: 0, width: 1e308, height: 10 }, 1e308, 5), false);
  assert.equal(rectContainsPoint({ x: 1e300, y: 0, width: 1e300, height: 10 }, 1e300, 5), true);
  assert.equal(rectContainsPoint({ x: 0, y: 0, width: 10, height: 10 }, 0, 9.999999), true);
  const edge = rectContainsPoint({ x: 0, y: 0, width: 10, height: 10 }, 10, 0);
  assert.equal(edge, false);
});
