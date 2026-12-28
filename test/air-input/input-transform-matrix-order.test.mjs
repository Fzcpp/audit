import test from 'node:test';
import assert from 'node:assert/strict';

import {
  documentToLocalPoint,
  inverseTransform,
  inverseTransformPoint,
  localToDocumentPoint,
  localToScreenPoint,
  multiplyTransforms,
  normalizeTransformMatrix,
  offsetPointOf,
  screenToLocalPoint,
  transformPoint,
} from '../../src/air-input/transform.mjs';

// Matrix convention pinned by these tests (verified from transform.mjs):
//   6-tuple [a, b, c, d, tx, ty] === CSS matrix(a, b, c, d, e, f):
//   x' = a*x + c*y + tx,  y' = b*x + d*y + ty.
// Composition is m1 ∘ m2 (m2 applied first), and a CSS transform list
// "f1 f2" composes as f1 ∘ f2 (leftmost function is outermost).

function assertClose(actual, expected, eps = 1e-9, msg = 'value') {
  assert.ok(
    typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${msg}: expected ${expected} (+/-${eps}), got ${actual}`,
  );
}

function assertMatrixClose(actual, expected, eps = 1e-9) {
  assert.ok(actual && actual.length === 6, 'matrix must be a 6-tuple');
  for (let i = 0; i < 6; i += 1) assertClose(actual[i], expected[i], eps, `m[${i}]`);
}

function assertPointClose(actual, expected, eps = 1e-9) {
  assert.ok(actual && typeof actual === 'object', 'point must exist');
  assertClose(actual.x, expected.x, eps, 'point.x');
  assertClose(actual.y, expected.y, eps, 'point.y');
}

const ORIGIN_BOX = { x: 0, y: 0, width: 100, height: 100 };
const OFFSET_BOX = { x: 100, y: 100, width: 50, height: 50 };

test('translate(30px, 40px): local (10,20) maps to screen (40,60), inverse maps back', () => {
  assert.deepEqual(normalizeTransformMatrix('translate(30px, 40px)'), [1, 0, 0, 1, 30, 40]);
  assert.deepEqual(transformPoint('translate(30px, 40px)', 10, 20), { x: 40, y: 60 });
  assert.deepEqual(inverseTransformPoint('translate(30px, 40px)', 40, 60), { x: 10, y: 20 });
  assert.deepEqual(inverseTransformPoint('translate(30px, 40px)', { x: 40, y: 60 }), { x: 10, y: 20 });
  assert.deepEqual(inverseTransform('translate(30px, 40px)'), [1, 0, 0, 1, -30, -40]);

  // Same mapping through the box helpers at the document origin.
  assert.deepEqual(localToDocumentPoint(ORIGIN_BOX, 'translate(30px, 40px)', 10, 20), { x: 40, y: 60 });
  assert.deepEqual(documentToLocalPoint(ORIGIN_BOX, 'translate(30px, 40px)', 40, 60), { x: 10, y: 20 });
  assert.deepEqual(screenToLocalPoint(ORIGIN_BOX, 'translate(30px, 40px)', 40, 60), { x: 10, y: 20 });
  assert.deepEqual(offsetPointOf(ORIGIN_BOX, 'translate(30px, 40px)', { x: 40, y: 60 }), { x: 10, y: 20 });
  assert.deepEqual(
    localToScreenPoint(ORIGIN_BOX, 'translate(30px, 40px)', 10, 20),
    { x: 40, y: 60, clientX: 40, clientY: 60 },
  );
});

test('composition order matches CSS transform-list order (translate∘scale ≠ scale∘translate)', () => {
  // Leftmost function is outermost: "translate(10px, 0px) scale(2)" scales the
  // point first, then translates by unscaled (10, 0).
  assert.deepEqual(normalizeTransformMatrix('translate(10px, 0px) scale(2)'), [2, 0, 0, 2, 10, 0]);
  assert.deepEqual(normalizeTransformMatrix('scale(2) translate(10px, 0px)'), [2, 0, 0, 2, 20, 0]);
  assert.deepEqual(transformPoint('translate(10px, 0px) scale(2)', 10, 20), { x: 30, y: 40 });
  assert.deepEqual(transformPoint('scale(2) translate(10px, 0px)', 10, 20), { x: 40, y: 40 });
  assert.notDeepEqual(
    normalizeTransformMatrix('translate(10px, 0px) scale(2)'),
    normalizeTransformMatrix('scale(2) translate(10px, 0px)'),
    'swapping list order must change the composed matrix',
  );

  // multiplyTransforms(m1, m2) applies m2 first, then m1.
  assert.deepEqual(multiplyTransforms('translate(10px, 0px)', 'scale(2)'), [2, 0, 0, 2, 10, 0]);
  assert.deepEqual(multiplyTransforms('scale(2)', 'translate(10px, 0px)'), [2, 0, 0, 2, 20, 0]);
  assertPointClose(transformPoint(multiplyTransforms('translate(10px, 0px)', 'scale(2)'), 10, 20), { x: 30, y: 40 });
  assertPointClose(transformPoint(multiplyTransforms('scale(2)', 'translate(10px, 0px)'), 10, 20), { x: 40, y: 40 });

  // The inverse direction honors the same order.
  assert.deepEqual(inverseTransformPoint('translate(10px, 0px) scale(2)', 30, 40), { x: 10, y: 20 });
  assert.deepEqual(inverseTransformPoint('scale(2) translate(10px, 0px)', 40, 40), { x: 10, y: 20 });

  // Three-function chain: translate ∘ scale ∘ rotate.
  assertMatrixClose(
    normalizeTransformMatrix('translate(10px, 0px) scale(2) rotate(90deg)'),
    [0, 2, -2, 0, 10, 0],
  );
  assertPointClose(transformPoint('translate(10px, 0px) scale(2) rotate(90deg)', 1, 0), { x: 10, y: 2 });

  // Rotate-then-translate: the translation is rotated into +y.
  assertMatrixClose(normalizeTransformMatrix('rotate(90deg) translate(10px, 0px)'), [0, 1, -1, 0, 0, 10]);
  assertPointClose(transformPoint('rotate(90deg) translate(10px, 0px)', 1, 0), { x: 0, y: 11 });

  // Box-level (origin '0 0' keeps the raw composed matrix visible, no center baking).
  const desc = { transform: 'translate(10px, 0px) scale(2)', origin: '0 0' };
  assert.deepEqual(localToDocumentPoint(ORIGIN_BOX, desc, 10, 20), { x: 30, y: 40 });
  assert.deepEqual(documentToLocalPoint(ORIGIN_BOX, desc, 30, 40), { x: 10, y: 20 });
});

test('skewX(45deg) shifts +x by y*tan(45°) (positive sign in y-down coordinates)', () => {
  // skewX matrix pins c = tan(ax), b = 0 (a b/c swap would put the shear in y).
  assertMatrixClose(normalizeTransformMatrix('skewX(45deg)'), [1, 0, 1, 1, 0, 0]);
  assertPointClose(transformPoint('skewX(45deg)', 0, 10), { x: 10, y: 10 });
  assertPointClose(transformPoint('skewX(45deg)', 0, -10), { x: -10, y: -10 });
  assertPointClose(transformPoint('skewX(-45deg)', 0, 10), { x: -10, y: 10 });
  assertPointClose(inverseTransformPoint('skewX(45deg)', 10, 10), { x: 0, y: 10 });

  // skewY pins b = tan(ay), c = 0.
  assertMatrixClose(normalizeTransformMatrix('skewY(45deg)'), [1, 1, 0, 1, 0, 0]);
  assertPointClose(transformPoint('skewY(45deg)', 10, 0), { x: 10, y: 10 });

  // Two-angle skew() is the single spec matrix (1, tan(ay), tan(ax), 1):
  // (10,10) -> (20,20), not the composed skewX∘skewY value (30,20).
  assertMatrixClose(normalizeTransformMatrix('skew(45deg, 45deg)'), [1, 1, 1, 1, 0, 0]);
  assertPointClose(transformPoint('skew(45deg, 45deg)', 10, 10), { x: 20, y: 20 });

  // Box-level with top-left origin.
  const desc = { transform: 'skewX(45deg)', origin: '0 0' };
  assertPointClose(localToDocumentPoint(ORIGIN_BOX, desc, 0, 10), { x: 10, y: 10 });
  assertPointClose(documentToLocalPoint(ORIGIN_BOX, desc, 10, 10), { x: 0, y: 10 });
});

test('rotate(90deg) is clockwise in y-down space: (1,0) maps to (0,1)', () => {
  // Pins b = sin, c = -sin: a sign swap would rotate counter-clockwise.
  assertMatrixClose(normalizeTransformMatrix('rotate(90deg)'), [0, 1, -1, 0, 0, 0]);
  assertPointClose(transformPoint('rotate(90deg)', 1, 0), { x: 0, y: 1 });
  assertPointClose(transformPoint('rotate(90deg)', 0, 1), { x: -1, y: 0 });
  assertPointClose(transformPoint('rotate(-90deg)', 1, 0), { x: 0, y: -1 });
  assertPointClose(inverseTransformPoint('rotate(90deg)', 0, 1), { x: 1, y: 0 });
  assertMatrixClose(inverseTransform('rotate(90deg)'), [0, -1, 1, 0, 0, 0]);
});

test('matrix(a,b,c,d,e,f) convention: x\' = a*x + c*y + e, y\' = b*x + d*y + f', () => {
  const m = 'matrix(0, 1, -1, 0, 30, 40)';
  assert.deepEqual(transformPoint(m, 1, 0), { x: 30, y: 41 });
  assert.deepEqual(transformPoint(m, 0, 1), { x: 29, y: 40 });
  assert.deepEqual(transformPoint([0, 1, -1, 0, 30, 40], 1, 0), { x: 30, y: 41 });
});

test('inverseTransform matches the analytic 2D inverse (det = a*d - b*c), incl. negative det', () => {
  // m = [2, 1, -1, 3, 10, 20], det = 7; inv = [d, -b, -c, a, c*ty - d*tx, b*tx - a*ty] / det.
  assertMatrixClose(inverseTransform([2, 1, -1, 3, 10, 20]), [3 / 7, -1 / 7, 1 / 7, 2 / 7, -50 / 7, -30 / 7]);
  assert.deepEqual(transformPoint([2, 1, -1, 3, 10, 20], 3, 4), { x: 12, y: 35 });
  assertPointClose(inverseTransformPoint([2, 1, -1, 3, 10, 20], 12, 35), { x: 3, y: 4 });

  // X-flip has negative determinant (-1); the sign must survive inversion.
  assertMatrixClose(inverseTransform([-1, 0, 0, 1, 5, 5]), [-1, 0, 0, 1, 5, -5]);
  assertPointClose(inverseTransformPoint([-1, 0, 0, 1, 5, 5], 2, 9), { x: 3, y: 4 });
});

test('round-trip: point -> matrix -> inverse returns the original point within 1e-6', () => {
  const matrices = [
    'translate(30px, 40px)',
    'translate(10px, 0px) scale(2)',
    'scale(2) translate(10px, 0px)',
    'rotate(90deg)',
    'rotate(37deg)',
    'skewX(45deg)',
    'skew(20deg, -15deg)',
    'translate(30px, 40px) rotate(37deg) scale(1.5, 0.75) skewX(12deg)',
    'scale(-1, 1)',
    [2, 1, -1, 3, 10, 20],
    [-1, 0, 0, 1, 5, 5],
  ];
  const points = [
    { x: 10, y: 20 },
    { x: 3.5, y: -2 },
    { x: 0, y: 0 },
    { x: -7.25, y: 41.5 },
  ];
  for (const m of matrices) {
    const inv = inverseTransform(m);
    assert.ok(inv, `invertible: ${JSON.stringify(m)}`);
    assertMatrixClose(multiplyTransforms(m, inv), [1, 0, 0, 1, 0, 0], 1e-6);
    assertMatrixClose(multiplyTransforms(inv, m), [1, 0, 0, 1, 0, 0], 1e-6);
    for (const p of points) {
      const mapped = transformPoint(m, p);
      assert.ok(mapped, `forward map finite for ${JSON.stringify(m)}`);
      assertPointClose(inverseTransformPoint(m, mapped), p, 1e-6);
    }
  }
});

test('box round-trip: local -> document/screen -> local recovers (10,20) within 1e-6', () => {
  const transforms = [
    'translate(30px, 40px)',
    'translate(10px, 0px) scale(2)',
    'scale(2) translate(10px, 0px)',
    'rotate(90deg)',
    'skewX(45deg)',
    'translate(30px, -10px) rotate(37deg) scale(0.5)',
    { transform: 'rotate(90deg)', origin: '0 0' },
    { transform: 'skewX(45deg)', origin: '0 0' },
  ];
  for (const box of [ORIGIN_BOX, OFFSET_BOX]) {
    for (const t of transforms) {
      const docPt = localToDocumentPoint(box, t, 10, 20);
      assert.ok(docPt, `document point for ${JSON.stringify(t)}`);
      assertPointClose(documentToLocalPoint(box, t, docPt), { x: 10, y: 20 }, 1e-6);
      const screenPt = localToScreenPoint(box, t, 10, 20);
      assert.ok(screenPt, `screen point for ${JSON.stringify(t)}`);
      assertPointClose(screenToLocalPoint(box, t, screenPt), { x: 10, y: 20 }, 1e-6);
      assertPointClose(offsetPointOf(box, t, screenPt), { x: 10, y: 20 }, 1e-6);
    }
  }
});
