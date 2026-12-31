import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_TRANSFORM_ORIGIN, IDENTITY_TRANSFORM, TRANSFORM_DETERMINANT_EPSILON,
  composeTransformMatrix, getHitRect, inverseTransform, inverseTransformPoint,
  isIdentityTransform, multiplyTransforms, normalizeTransformMatrix, readStyleTransform,
  resolveTransformOrigin, resolveTransformRef, transformPoint, transformRectAabb,
} from '../../src/air-input/index.mjs';
import { hitTestDocument } from '../../src/air-input/hit-test.mjs';
import {
  AUX_NONE, STYLE_U32, createStyleRecord, writeStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import { ev, makeHarness } from './helpers.mjs';

function assertClose(actual, expected, eps = 1e-9, msg = 'value') {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= eps,
    `${msg}: expected ${expected} (+/-${eps}), got ${actual}`,
  );
}

function assertMatrixClose(actual, expected, eps = 1e-9) {
  assert.ok(actual && typeof actual.length === 'number', 'matrix must be array-like');
  assert.equal(actual.length, 6);
  for (let i = 0; i < 6; i += 1) assertClose(actual[i], expected[i], eps, `m[${i}]`);
}

function assertPointClose(actual, expected, eps = 1e-9) {
  assert.ok(actual, 'point must exist');
  assertClose(actual.x, expected.x, eps, 'point.x');
  assertClose(actual.y, expected.y, eps, 'point.y');
}

function assertRectClose(actual, expected, eps = 1e-9) {
  assert.ok(actual, 'rect must exist');
  assertClose(actual.x, expected.x, eps, 'rect.x');
  assertClose(actual.y, expected.y, eps, 'rect.y');
  assertClose(actual.width, expected.width, eps, 'rect.width');
  assertClose(actual.height, expected.height, eps, 'rect.height');
}

function makeScene() {
  const d = createVirtualDocument();
  const layout = new Map();
  const styles = new Map();
  return {
    d,
    layout,
    styles,
    style(node, value) {
      styles.set(node, value);
      return node;
    },
    set(node, x, y, width, height, extra = {}) {
      layout.set(node, { x, y, width, height, ...extra });
      return node;
    },
    hit(x, y, extra = {}) {
      return hitTestDocument({
        doc: d,
        x,
        y,
        getLayoutOf: (n) => layout.get(n) || null,
        styleOf: (n) => styles.get(n) || n.styleRecord || null,
        ...extra,
      });
    },
  };
}

// ---- transform math helpers ----

test('normalizeTransformMatrix accepts arrays, typed arrays and matrix-like objects', () => {
  assert.deepEqual(normalizeTransformMatrix([1, 2, 3, 4, 5, 6]), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(normalizeTransformMatrix(new Float32Array([1, 0, 0, 1, 10, 20])), [1, 0, 0, 1, 10, 20]);
  assert.deepEqual(normalizeTransformMatrix({ a: 1, b: 0, c: 0, d: 1, tx: 10, ty: 20 }), [1, 0, 0, 1, 10, 20]);
  assert.deepEqual(normalizeTransformMatrix({ a: 2, b: 0, c: 0, d: 3, e: 4, f: 5 }), [2, 0, 0, 3, 4, 5]);
  assert.deepEqual(normalizeTransformMatrix({ matrix: [1, 0, 0, 1, 7, 8] }), [1, 0, 0, 1, 7, 8]);
  assert.deepEqual(normalizeTransformMatrix({ a: '2', b: '0', c: '0', d: '4', tx: '1', ty: '-2' }), [2, 0, 0, 4, 1, -2]);
  const badInputs = [
    null, undefined, 42, true, {}, [], [1, 2, 3], [1, 0, 0, 1, 0, NaN],
    [1, 0, 0, 1, 0, Infinity], { a: 1 }, { matrix: {} },
  ];
  for (const bad of badInputs) {
    assert.equal(normalizeTransformMatrix(bad), null, JSON.stringify(bad));
  }
  const src = [1, 0, 0, 1, 3, 4];
  const out = normalizeTransformMatrix(src);
  assert.notEqual(out, src);
  assert.deepEqual(src, [1, 0, 0, 1, 3, 4]);
});

test('normalizeTransformMatrix parses CSS transform function lists, units and percentages', () => {
  assert.equal(normalizeTransformMatrix('none'), null);
  assert.equal(normalizeTransformMatrix('  '), null);
  assert.deepEqual(normalizeTransformMatrix('translate(10px, 20px)'), [1, 0, 0, 1, 10, 20]);
  assert.deepEqual(normalizeTransformMatrix('translate(10px 20px)'), [1, 0, 0, 1, 10, 20]);
  assert.deepEqual(normalizeTransformMatrix('translate(50%, 25%)', { boxWidth: 200, boxHeight: 80 }), [1, 0, 0, 1, 100, 20]);
  assert.deepEqual(normalizeTransformMatrix('translateX(5px) translateY(-7px)'), [1, 0, 0, 1, 5, -7]);
  assert.deepEqual(normalizeTransformMatrix('scale(2)'), [2, 0, 0, 2, 0, 0]);
  assert.deepEqual(normalizeTransformMatrix('scale(50%, 25%)'), [0.5, 0, 0, 0.25, 0, 0]);
  assert.deepEqual(normalizeTransformMatrix('scaleX(3) scaleY(-2)'), [3, 0, 0, -2, 0, 0]);
  assert.deepEqual(normalizeTransformMatrix('rotate(90deg)'), [0, 1, -1, 0, 0, 0]);
  assert.deepEqual(normalizeTransformMatrix('rotate(0.25turn)'), [0, 1, -1, 0, 0, 0]);
  assert.deepEqual(normalizeTransformMatrix('rotate(100grad)'), [0, 1, -1, 0, 0, 0]);
  assert.deepEqual(normalizeTransformMatrix('matrix(1, 2, 3, 4, 5, 6)'), [1, 2, 3, 4, 5, 6]);
  assertMatrixClose(normalizeTransformMatrix('skewX(45deg)'), [1, 0, 1, 1, 0, 0]);
  assertMatrixClose(normalizeTransformMatrix('skewY(45deg)'), [1, 1, 0, 1, 0, 0]);
  assertMatrixClose(normalizeTransformMatrix('skew(45deg, 0deg)'), [1, 0, 1, 1, 0, 0]);
  assert.deepEqual(normalizeTransformMatrix('translate(10px) rotate(90deg)'), [0, 1, -1, 0, 10, 0]);
  const badStrings = [
    'rotate(45deg', 'translate()', 'matrix(1,2,3,4,5)', 'bogus(1)',
    'translate(10px) garbage', 'rotate(45foo)', 'translate(1px, 2px, 3px)',
  ];
  for (const bad of badStrings) {
    assert.equal(normalizeTransformMatrix(bad), null, bad);
  }
});

test('multiplyTransforms applies m1 after m2 (CSS function list order)', () => {
  assert.deepEqual(multiplyTransforms([1, 0, 0, 1, 10, 0], [2, 0, 0, 2, 0, 0]), [2, 0, 0, 2, 10, 0]);
  assert.deepEqual(multiplyTransforms([2, 0, 0, 2, 0, 0], [1, 0, 0, 1, 10, 0]), [2, 0, 0, 2, 20, 0]);
  assertPointClose(transformPoint(multiplyTransforms('translate(10px, 0px)', 'scale(2)'), 1, 1), { x: 12, y: 2 });
  assertPointClose(transformPoint(multiplyTransforms('scale(2)', 'translate(10px, 0px)'), 1, 1), { x: 22, y: 2 });
  assert.equal(multiplyTransforms(null, [1, 0, 0, 1, 0, 0]), null);
  assert.equal(multiplyTransforms([1, 0, 0, 1, 0, 0], 'bogus'), null);
});

test('transformPoint applies affine matrices with point objects and rejects invalid input', () => {
  assert.deepEqual(transformPoint([0, 1, -1, 0, 100, 0], 1, 2), { x: 98, y: 1 });
  assert.deepEqual(transformPoint([0, 1, -1, 0, 100, 0], { x: 1, y: 2 }), { x: 98, y: 1 });
  assert.deepEqual(transformPoint('translate(5px, 6px)', 0, 0), { x: 5, y: 6 });
  assert.equal(transformPoint(null, 1, 2), null);
  assert.equal(transformPoint([1, 0, 0, 1, 0, 0], NaN, 2), null);
  assert.equal(transformPoint([1, 0, 0, 1, 0, 0], 1, Infinity), null);
  assert.equal(transformPoint([1, 0, 0, 1, 0, 0], { x: '1', y: 2 }), null);
  const m = [2, 0, 0, 3, 4, 5];
  transformPoint(m, 10, 20);
  assert.deepEqual(m, [2, 0, 0, 3, 4, 5], 'input matrix is not mutated');
});

test('inverseTransform inverts translation, scale, rotation, skew and composed matrices', () => {
  assert.deepEqual(inverseTransform([2, 0, 0, 4, 10, 20]), [0.5, 0, 0, 0.25, -5, -5]);
  assertMatrixClose(inverseTransform('translate(15px, -8px)'), [1, 0, 0, 1, -15, 8]);
  assertMatrixClose(inverseTransform('rotate(90deg)'), [0, -1, 1, 0, 0, 0]);
  const matrices = [
    [1, 0, 0, 1, 15, -8],
    [2, 0, 0, 0.5, 0, 0],
    [0, 1, -1, 0, 0, 0],
    normalizeTransformMatrix('skewX(30deg)'),
    [2, 1, -0.5, 3, 10, -4],
    [1.5, 2, -0.7, 0.8, 12, -9],
  ];
  for (const m of matrices) {
    const inv = inverseTransform(m);
    assert.ok(inv, `invertible ${JSON.stringify(m)}`);
    assertMatrixClose(multiplyTransforms(inv, m), [1, 0, 0, 1, 0, 0]);
    assertMatrixClose(multiplyTransforms(m, inv), [1, 0, 0, 1, 0, 0]);
  }
});

test('inverseTransform returns null for singular or degenerate matrices', () => {
  assert.equal(inverseTransform([0, 0, 0, 0, 10, 20]), null);
  assert.equal(inverseTransform([2, 4, 1, 2, 0, 0]), null);
  assert.equal(inverseTransform('scale(0)'), null);
  assert.equal(inverseTransform([1, 0, 0, TRANSFORM_DETERMINANT_EPSILON / 2, 0, 0]), null);
  assert.notEqual(inverseTransform([1, 0, 0, TRANSFORM_DETERMINANT_EPSILON * 10, 0, 0]), null);
  assert.equal(inverseTransform(null), null);
  assert.equal(inverseTransform('bogus'), null);
});

test('inverseTransformPoint round-trips through transformPoint', () => {
  const m = multiplyTransforms('translate(40px, -15px)', multiplyTransforms('rotate(37deg)', 'scale(1.5, 0.75)'));
  const p = transformPoint(m, 3.5, -2);
  assertPointClose(inverseTransformPoint(m, p), { x: 3.5, y: -2 });
  assertPointClose(inverseTransformPoint(m, { x: p.x, y: p.y }), { x: 3.5, y: -2 });
  assert.equal(inverseTransformPoint('scale(0)', 1, 1), null);
  assert.equal(inverseTransformPoint(null, 1, 1), null);
  assert.equal(inverseTransformPoint(m, NaN, 1), null);
});

test('resolveTransformOrigin defaults to 50% 50% (box center)', () => {
  assert.deepEqual([...DEFAULT_TRANSFORM_ORIGIN], [0.5, 0.5]);
  const box = { x: 100, y: 50, width: 80, height: 40 };
  assert.deepEqual(resolveTransformOrigin(undefined, box), { x: 40, y: 20 });
  assert.deepEqual(resolveTransformOrigin(null, box), { x: 40, y: 20 });
  assert.deepEqual(resolveTransformOrigin('50% 50%', box), { x: 40, y: 20 });
  assert.deepEqual(resolveTransformOrigin('center', box), { x: 40, y: 20 });
  assert.deepEqual(resolveTransformOrigin('center center', box), { x: 40, y: 20 });
  assert.deepEqual(resolveTransformOrigin('', box), { x: 40, y: 20 });
  assert.deepEqual(resolveTransformOrigin(null, { x: 10, y: 20, w: 0, h: 0 }), { x: 0, y: 0 });
});

test('resolveTransformOrigin parses keywords, percentages, lengths and axis-insensitive order', () => {
  const box = { x: 10, y: 20, width: 100, height: 60 };
  assert.deepEqual(resolveTransformOrigin('0 0', box), { x: 0, y: 0 });
  assert.deepEqual(resolveTransformOrigin('left top', box), { x: 0, y: 0 });
  assert.deepEqual(resolveTransformOrigin('top left', box), { x: 0, y: 0 });
  assert.deepEqual(resolveTransformOrigin('right bottom', box), { x: 100, y: 60 });
  assert.deepEqual(resolveTransformOrigin('bottom right', box), { x: 100, y: 60 });
  assert.deepEqual(resolveTransformOrigin('top center', box), { x: 50, y: 0 });
  assert.deepEqual(resolveTransformOrigin('center left', box), { x: 0, y: 30 });
  assert.deepEqual(resolveTransformOrigin('right 25%', box), { x: 100, y: 15 });
  assert.deepEqual(resolveTransformOrigin('10px 20px', box), { x: 10, y: 20 });
  assert.deepEqual(resolveTransformOrigin([10, 20], box), { x: 10, y: 20 });
  assert.deepEqual(resolveTransformOrigin(['right', 'bottom'], box), { x: 100, y: 60 });
  assert.deepEqual(resolveTransformOrigin({ x: '25%', y: '50%' }, box), { x: 25, y: 30 });
  assert.deepEqual(resolveTransformOrigin('top', box), { x: 50, y: 0 });
  assert.deepEqual(resolveTransformOrigin('25%', box), { x: 25, y: 30 });
  assert.deepEqual(resolveTransformOrigin('left', box), { x: 0, y: 30 });
  assert.deepEqual(resolveTransformOrigin('25% 75% 10px', box), { x: 25, y: 45 });
  assert.deepEqual(resolveTransformOrigin('bogus 10px', box), { x: 50, y: 10 });
  assert.deepEqual(resolveTransformOrigin('nonsense', box), { x: 50, y: 30 });
  assert.deepEqual(resolveTransformOrigin({}, box), { x: 50, y: 30 });
});

test('composeTransformMatrix bakes box offset and default center origin into doc-space matrix', () => {
  const box = { x: 100, y: 100, width: 50, height: 50 };
  assert.deepEqual(composeTransformMatrix([1, 0, 0, 1, 0, 0], null, box), [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(composeTransformMatrix([1, 0, 0, 1, 10, 20], null, box), [1, 0, 0, 1, 10, 20]);
  assert.deepEqual(composeTransformMatrix([2, 0, 0, 2, 0, 0], null, box), [2, 0, 0, 2, -125, -125]);
  assert.deepEqual(composeTransformMatrix([2, 0, 0, 2, 0, 0], '0 0', box), [2, 0, 0, 2, -100, -100]);
  assert.deepEqual(transformPoint(composeTransformMatrix([2, 0, 0, 2, 0, 0], '0 0', box), 125, 125), { x: 150, y: 150 });
  assert.deepEqual(transformPoint(composeTransformMatrix([2, 0, 0, 2, 0, 0], null, box), 100, 100), { x: 75, y: 75 });
  const rot = { x: 0, y: 0, width: 100, height: 40 };
  assert.deepEqual(composeTransformMatrix('rotate(90deg)', null, rot), [0, 1, -1, 0, 70, -30]);
  assert.deepEqual(transformPoint(composeTransformMatrix('rotate(90deg)', null, rot), 0, 0), { x: 70, y: -30 });
  assert.equal(composeTransformMatrix('bogus', null, box), null);
});

test('transformRectAabb returns axis-aligned bounds of transformed corners', () => {
  const r = { x: 0, y: 0, width: 50, height: 40 };
  assert.deepEqual(transformRectAabb(r, null), { x: 0, y: 0, width: 50, height: 40 });
  assert.deepEqual(transformRectAabb(r, [1, 0, 0, 1, 10, 20]), { x: 10, y: 20, width: 50, height: 40 });
  assert.deepEqual(transformRectAabb(r, [-1, 0, 0, 1, 100, 0]), { x: 50, y: 0, width: 50, height: 40 });
  const box = { x: 0, y: 0, width: 100, height: 100 };
  const rotated = transformRectAabb(box, composeTransformMatrix('rotate(45deg)', null, box));
  const halfDiag = 50 * Math.SQRT2;
  assertRectClose(rotated, { x: 50 - halfDiag, y: 50 - halfDiag, width: 2 * halfDiag, height: 2 * halfDiag });
  assert.equal(transformRectAabb(null, null), null);
  assert.equal(transformRectAabb(r, 'bogus'), null);
  assert.deepEqual(
    transformRectAabb({ x: 5, y: 6, width: 0, height: 0 }, [2, 0, 0, 2, 1, 1]),
    { x: 11, y: 13, width: 0, height: 0 },
  );
  const src = { x: 0, y: 0, width: 50, height: 40 };
  transformRectAabb(src, [1, 0, 0, 1, 10, 20]);
  assert.deepEqual(src, { x: 0, y: 0, width: 50, height: 40 });
});

test('getHitRect returns normalized box without transform and transformed AABB with matrix or descriptor', () => {
  const box = { x: 10, y: 20, w: 30, h: 40 };
  assert.deepEqual(getHitRect(box, null), { x: 10, y: 20, width: 30, height: 40 });
  assert.deepEqual(getHitRect(box, undefined), { x: 10, y: 20, width: 30, height: 40 });
  assert.deepEqual(getHitRect(box, 'none'), { x: 10, y: 20, width: 30, height: 40 });
  assert.deepEqual(getHitRect(box, [1, 0, 0, 1, 5, -5]), { x: 15, y: 15, width: 30, height: 40 });
  assert.deepEqual(getHitRect({ x: 0, y: 0, width: 100, height: 40 }, 'rotate(90deg)'), { x: 30, y: -30, width: 40, height: 100 });
  assert.deepEqual(
    getHitRect({ x: 0, y: 0, width: 100, height: 40 }, { matrix: 'rotate(90deg)', origin: '0 0' }),
    { x: -40, y: 0, width: 40, height: 100 },
  );
  assert.deepEqual(
    getHitRect({ x: 0, y: 0, width: 100, height: 40 }, { transform: [1, 0, 0, 1, 3, 4], transformOrigin: '0 0' }),
    { x: 3, y: 4, width: 100, height: 40 },
  );
  assert.deepEqual(
    getHitRect({ x: 0, y: 0, width: 100, height: 40 }, { matrix: [2, 0, 0, 2, 0, 0] }, { origin: '0 0' }),
    { x: 0, y: 0, width: 200, height: 80 },
  );
  assert.deepEqual(
    getHitRect({ x: 0, y: 0, width: 100, height: 40 }, [1, 0, 0, 1, 0, 0], { origin: '0 0' }),
    { x: 0, y: 0, width: 100, height: 40 },
  );
  assert.equal(getHitRect(null, null), null);
  assert.equal(getHitRect(box, 'bogus(1)'), null);
  assert.equal(getHitRect(box, [1, 2, 3]), null);
});

test('readStyleTransform reads normalized style.transform, strings and transformOrigin', () => {
  const first = readStyleTransform({ transform: [1, 0, 0, 1, 10, 20], transformOrigin: '0 0' });
  assert.deepEqual(first, { matrix: [1, 0, 0, 1, 10, 20], origin: '0 0' });
  const src = [2, 0, 0, 2, 0, 0];
  const fromArray = readStyleTransform({ transform: src });
  assert.deepEqual(fromArray.matrix, [2, 0, 0, 2, 0, 0]);
  assert.notEqual(fromArray.matrix, src, 'returns a copy');
  assert.equal(fromArray.origin, undefined);
  assert.deepEqual(
    readStyleTransform({ transform: 'translate(10px, 20px) rotate(90deg)' }),
    { matrix: [0, 1, -1, 0, 10, 20], origin: undefined },
  );
  assert.deepEqual(
    readStyleTransform({ transform: 'translate(50%, 0)' }, null, { boxWidth: 80, boxHeight: 30 }),
    { matrix: [1, 0, 0, 1, 40, 0], origin: undefined },
  );
  assert.deepEqual(
    readStyleTransform({ transform: { a: 1, b: 0, c: 0, d: 1, tx: 4, ty: 5 }, 'transform-origin': 'left top' }),
    { matrix: [1, 0, 0, 1, 4, 5], origin: 'left top' },
  );
  assert.deepEqual(readStyleTransform({ transform: null, transformOrigin: '0 0' }), null);
  assert.equal(readStyleTransform(null), null);
  assert.equal(readStyleTransform({}), null);
  assert.equal(readStyleTransform({ transform: 'none' }), null);
  assert.equal(readStyleTransform({ transform: 'bogus(1)' }), null);
  assert.equal(readStyleTransform({ transform: [1, 2, 3] }), null);
});

test('readStyleTransform resolves transformRef through transform/transforms side table forms', () => {
  assert.deepEqual(
    readStyleTransform({ transform: null, transformRef: 1 }, { transforms: [[1, 0, 0, 1, 0, 0], [2, 0, 0, 2, 3, 4]] }),
    { matrix: [2, 0, 0, 2, 3, 4], origin: undefined },
  );
  assert.deepEqual(
    readStyleTransform({ transformRef: 2 }, { transform: [[1, 0, 0, 1, 0, 0], null, [0, 1, -1, 0, 5, 0]] }),
    { matrix: [0, 1, -1, 0, 5, 0], origin: undefined },
  );
  assert.deepEqual(
    readStyleTransform({ transformRef: 3 }, { transforms: new Map([[3, [1, 0, 0, 1, 7, 8]]]) }),
    { matrix: [1, 0, 0, 1, 7, 8], origin: undefined },
  );
  assert.deepEqual(
    readStyleTransform({ transformRef: 4 }, { transforms: { 4: [1, 0, 0, 1, 9, 10] } }),
    { matrix: [1, 0, 0, 1, 9, 10], origin: undefined },
  );
  assert.deepEqual(
    readStyleTransform({ transformRef: 5 }, { transforms: (i) => (i === 5 ? [1, 0, 0, 1, 11, 12] : null) }),
    { matrix: [1, 0, 0, 1, 11, 12], origin: undefined },
  );
  assert.deepEqual(
    readStyleTransform({ transform: 1 }, { transforms: [[1, 0, 0, 1, 1, 1], [1, 0, 0, 1, 2, 2]] }),
    { matrix: [1, 0, 0, 1, 2, 2], origin: undefined },
  );
  assert.equal(readStyleTransform({ transformRef: 9 }, { transforms: [] }), null);
  assert.equal(readStyleTransform({ transformRef: 1 }, null), null);
  assert.equal(readStyleTransform({ transform: 'none', transformRef: 99 }, { transforms: [[1, 0, 0, 1, 0, 0]] }), null);
});

test('readStyleTransform reads StyleRecord TRANSFORM_REF via side tables (record, ArrayBuffer, typed view)', () => {
  const rec = createStyleRecord();
  assert.equal(readStyleTransform(rec, { transforms: [[1, 0, 0, 1, 5, 5]] }), null, 'AUX_NONE default has no transform');
  writeStyleU32(rec, STYLE_U32.TRANSFORM_REF, 0);
  assert.deepEqual(
    readStyleTransform(rec, { transforms: [[1, 0, 0, 1, 5, 5]] }),
    { matrix: [1, 0, 0, 1, 5, 5], origin: undefined },
    'handle 0 is a valid table index',
  );
  assert.deepEqual(
    readStyleTransform(rec.buffer, { transform: [[0, 1, -1, 0, 10, 0]] }),
    { matrix: [0, 1, -1, 0, 10, 0], origin: undefined },
  );
  const view = new Uint32Array(rec.buffer);
  assert.deepEqual(
    readStyleTransform(view, { transforms: [[2, 0, 0, 2, 0, 0]] }),
    { matrix: [2, 0, 0, 2, 0, 0], origin: undefined },
  );
  const rec2 = createStyleRecord();
  writeStyleU32(rec2, STYLE_U32.TRANSFORM_REF, 2);
  assert.deepEqual(
    readStyleTransform(rec2, { transforms: [[1, 0, 0, 1, 0, 0], [1, 0, 0, 1, 1, 1], [3, 0, 0, 3, 4, 4]] }),
    { matrix: [3, 0, 0, 3, 4, 4], origin: undefined },
  );
  const rec3 = createStyleRecord();
  writeStyleU32(rec3, STYLE_U32.TRANSFORM_REF, 7);
  assert.equal(readStyleTransform(rec3, { transforms: [[1, 0, 0, 1, 0, 0]] }), null, 'out-of-range handle');
  const rec4 = createStyleRecord();
  writeStyleU32(rec4, STYLE_U32.TRANSFORM_REF, 0);
  assert.equal(readStyleTransform(rec4), null, 'handle without side tables');
});

test('readStyleTransform supports fake styleRecord transform fallback and honors TRANSFORM_REF priority', () => {
  const fake = { f32: new Float32Array(80), u32: new Uint32Array(80) };
  assert.deepEqual(readStyleTransform(fake, null), null);
  fake.transform = [1, 0, 0, 1, 6, 7];
  fake.transformOrigin = '0 0';
  assert.deepEqual(readStyleTransform(fake, null), { matrix: [1, 0, 0, 1, 6, 7], origin: '0 0' });
  fake.transform = 'scale(2)';
  assert.deepEqual(readStyleTransform(fake, null), { matrix: [2, 0, 0, 2, 0, 0], origin: '0 0' });
  const rec = createStyleRecord();
  writeStyleU32(rec, STYLE_U32.TRANSFORM_REF, 0);
  rec.transform = [9, 0, 0, 9, 0, 0];
  assert.deepEqual(
    readStyleTransform(rec, { transforms: [[1, 0, 0, 1, 2, 3]] }),
    { matrix: [1, 0, 0, 1, 2, 3], origin: undefined },
    'contract TRANSFORM_REF takes precedence over direct .transform',
  );
});

test('resolveTransformRef handles direct matrices, invalid handles and throwing tables safely', () => {
  const direct = [1, 0, 0, 1, 3, 3];
  const resolved = resolveTransformRef(null, direct);
  assert.deepEqual(resolved, [1, 0, 0, 1, 3, 3]);
  assert.notEqual(resolved, direct);
  assert.deepEqual(resolveTransformRef(null, { a: 1, b: 0, c: 0, d: 1, tx: 2, ty: 4 }), [1, 0, 0, 1, 2, 4]);
  assert.equal(resolveTransformRef(null, null), null);
  assert.equal(resolveTransformRef(null, undefined), null);
  assert.equal(resolveTransformRef({ transforms: [[1, 0, 0, 1, 0, 0]] }, AUX_NONE), null);
  assert.equal(resolveTransformRef({ transforms: [[1, 0, 0, 1, 0, 0]] }, -1), null);
  assert.equal(resolveTransformRef({ transforms: [[1, 0, 0, 1, 0, 0]] }, Infinity), null);
  assert.equal(resolveTransformRef({ transforms: [[1, 0, 0, 1, 0, 0]] }, '0'), null);
  assert.equal(resolveTransformRef({ transforms: [[1, 0, 0, 1, 0, 0]] }, 5), null);
  assert.equal(resolveTransformRef({ transforms: () => { throw new Error('table'); } }, 0), null);
  assert.equal(resolveTransformRef({ transforms: [[1, 2]] }, 0), null, 'malformed entry rejected');
  assert.deepEqual(resolveTransformRef({ transforms: [null, 'translate(4px, 5px)'] }, 1), [1, 0, 0, 1, 4, 5]);
  const hostile = { get transform() { throw new Error('getter'); } };
  assert.equal(resolveTransformRef(hostile, 0), null);
});

test('isIdentityTransform and malformed style objects are handled safely', () => {
  assert.equal(isIdentityTransform(IDENTITY_TRANSFORM), true);
  assert.equal(isIdentityTransform([1, 0, 0, 1, 0, 0]), true);
  assert.equal(isIdentityTransform('matrix(1, 0, 0, 1, 0, 0)'), true);
  assert.equal(isIdentityTransform([1, 0, 0, 1, 0.0001, 0]), false);
  assert.equal(isIdentityTransform([2, 0, 0, 2, 0, 0]), false);
  assert.equal(isIdentityTransform('none'), false);
  assert.equal(isIdentityTransform(null), false);
  const throwing = { get transform() { throw new Error('boom'); } };
  assert.equal(readStyleTransform(throwing), null);
  assert.equal(readStyleTransform(42), null);
  assert.equal(readStyleTransform('translate(1px)'), null);
  assert.equal(readStyleTransform([1, 0, 0, 1, 0, 0]), null);
});

// ---- hit-test integration ----

function signature(res) {
  if (!res) return null;
  return {
    target: res.target.id || res.target.tagName || String(res.target.nodeType),
    path: res.path.map((n) => n.id || n.tagName || String(n.nodeType)),
  };
}

function buildParityScene(variant) {
  const s = makeScene();
  s.d.body.innerHTML = [
    '<div id="back"></div>',
    '<div id="overlay"></div>',
    '<div id="clip"><span id="leaf"></span><span id="label">hi</span></div>',
    '<div id="ghost"><span id="ghostKid"></span></div>',
    '<div id="hidden"></div>',
  ].join('');
  const back = s.d.getElementById('back');
  const overlay = s.d.getElementById('overlay');
  const clip = s.d.getElementById('clip');
  const leaf = s.d.getElementById('leaf');
  const label = s.d.getElementById('label');
  const ghost = s.d.getElementById('ghost');
  const ghostKid = s.d.getElementById('ghostKid');
  const hidden = s.d.getElementById('hidden');
  s.set(back, 0, 0, 200, 200);
  s.set(overlay, 50, 50, 100, 100);
  s.set(clip, 0, 0, 300, 300, { clipRect: [0, 0, 120, 120] });
  s.set(leaf, 10, 10, 40, 40);
  s.set(label, 1, 1, 1, 1);
  s.set(label.firstChild, 20, 20, 60, 20);
  s.set(ghost, 0, 0, 100, 100);
  s.set(ghostKid, 10, 10, 50, 50);
  s.set(hidden, 0, 0, 80, 80);
  const baseStyles = new Map([
    [back, { zIndex: '1' }],
    [overlay, { zIndex: '5' }],
    [clip, {}],
    [leaf, {}],
    [label, {}],
    [ghost, { pointerEvents: 'none' }],
    [ghostKid, {}],
    [hidden, { visibility: 'hidden' }],
  ]);
  for (const [node, base] of baseStyles) {
    s.style(node, variant ? { ...base, ...variant } : base);
  }
  return s;
}

test('no-transform parity: none, identity matrix, matrix(1..) and invalid transform keep identical hits', () => {
  const probes = [
    [10, 10], [25, 25], [40, 30], [60, 60], [75, 30], [90, 90], [100, 50],
    [110, 110], [120, 120], [130, 130], [200, 200], [199.9, 199.9], [200, 10],
  ];
  const baseline = buildParityScene(null);
  const baseResults = probes.map(([x, y]) => signature(baseline.hit(x, y)));
  assert.ok(baseResults.some((sig) => sig !== null), 'fixture has hits');
  assert.ok(baseResults.some((sig) => sig === null), 'fixture has misses');
  const variants = [
    null,
    { transform: 'none' },
    { transform: [1, 0, 0, 1, 0, 0] },
    { transform: 'matrix(1, 0, 0, 1, 0, 0)', transformOrigin: '0 0' },
    { transform: 'matrix(1, 0, 0, 1, 0, 0)', transformOrigin: 'right bottom' },
    { transform: 'bogus(1)' },
    { transform: [1, 2, 3] },
  ];
  for (const variant of variants) {
    const s = buildParityScene(variant);
    const results = probes.map(([x, y]) => signature(s.hit(x, y)));
    assert.deepEqual(results, baseResults, `variant ${JSON.stringify(variant)}`);
  }
  const res = baseline.hit(10, 10);
  assert.deepEqual(Object.keys(res), ['target', 'path']);
});

test('translated element hits only at its shifted position while z-order and siblings stay intact', () => {
  for (const transform of [[1, 0, 0, 1, 100, 0], 'translate(100px, 0px)']) {
    const s = makeScene();
    s.d.body.innerHTML = '<div id="bottom"></div><div id="moved"></div>';
    const bottom = s.d.getElementById('bottom');
    const moved = s.d.getElementById('moved');
    s.set(bottom, 0, 0, 50, 50);
    s.set(moved, 0, 0, 50, 50);
    s.style(moved, { transform });
    assert.equal(s.hit(25, 25).target, bottom, `${JSON.stringify(transform)}: original position no longer hits moved`);
    assert.equal(s.hit(125, 25).target, moved);
    assert.equal(s.hit(149.999, 49.999).target, moved);
    assert.equal(s.hit(150, 25), null, 'half-open right edge after transform');
    assert.equal(s.hit(49.9, 25).target, bottom);
    assert.equal(s.hit(50, 25), null);
  }
});

test('StyleRecord TRANSFORM_REF with side tables translates hit box and keeps half-open edges', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="under"></div><div id="rec"></div>';
  const under = s.d.getElementById('under');
  const recNode = s.d.getElementById('rec');
  const rec = createStyleRecord();
  writeStyleU32(rec, STYLE_U32.TRANSFORM_REF, 0);
  recNode.styleRecord = rec;
  s.set(under, 10, 10, 40, 30);
  s.set(recNode, 10, 10, 40, 30);
  const sideTables = { transforms: [[1, 0, 0, 1, 60, 40]] };
  assert.equal(s.hit(20, 20, { sideTables }).target, under, 'original location falls through to under');
  assert.equal(s.hit(80, 50, { sideTables }).target, recNode, 'translated location hits rec (20,20 inverse)');
  assert.equal(s.hit(109.9, 79.9, { sideTables }).target, recNode);
  assert.equal(s.hit(110, 80, { sideTables }), null, 'translated right/bottom edge is half-open');
  assert.equal(
    s.hit(20, 20, { sideTables: { transforms: [[1, 0, 0, 1, 0, 0]] } }).target,
    recNode,
    'identity side table keeps original location with later DOM order winning',
  );
});

test('rotate(90deg) hits rotated region and rejects points inside the untransformed box', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="card"></div>';
  const card = s.d.getElementById('card');
  s.set(card, 100, 100, 100, 40);
  s.style(card, { transform: 'rotate(90deg)' });
  assert.equal(s.hit(150, 75).target, card);
  assert.equal(s.hit(150, 160).target, card);
  assert.equal(s.hit(131, 71).target, card);
  assert.equal(s.hit(150, 68), null);
  assert.equal(s.hit(105, 105), null, 'untransformed box corner no longer hits');
  assert.equal(s.hit(130, 120), null, 'local bottom edge maps to the half-open far x edge');
  assert.equal(s.hit(130.1, 120).target, card);
  assert.equal(s.hit(150, 70).target, card);
  assert.equal(s.hit(150, 170), null, 'half-open far y edge');
  assert.equal(s.hit(170, 120).target, card, 'local top edge maps to the included x edge');
  assert.equal(s.hit(170.1, 120), null);
});

test('rotate(45deg) uses the exact rotated quad rather than its AABB', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="diamond"></div>';
  const diamond = s.d.getElementById('diamond');
  s.set(diamond, 0, 0, 100, 100);
  s.style(diamond, { transform: 'rotate(45deg)' });
  assert.equal(s.hit(50, 50).target, diamond);
  assert.equal(s.hit(50, -10).target, diamond, 'top tip inside diamond but outside original box');
  assert.equal(s.hit(5, 5), null, 'inside original box corner but outside rotated diamond');
  assert.equal(s.hit(-15, -15), null, 'inside rotated AABB corner but outside diamond');
  assert.equal(s.hit(120, 120), null);
  assert.equal(s.hit(50, -21), null, 'beyond top tip');
  const rect = getHitRect({ x: 0, y: 0, width: 100, height: 100 }, 'rotate(45deg)');
  assert.ok(rect.width > 141 && rect.width < 142, 'AABB is larger than the rotated quad');
});

test('scale() expands or shrinks hit area around default center origin and honors transformOrigin', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="box"></div>';
  const box = s.d.getElementById('box');
  s.set(box, 100, 100, 50, 50);
  s.style(box, { transform: [2, 0, 0, 2, 0, 0] });
  // default origin 50% 50% = (125,125): covers [75,175] x [75,175]
  assert.equal(s.hit(80, 80).target, box);
  assert.equal(s.hit(170, 170).target, box);
  assert.equal(s.hit(74, 80), null);
  assert.equal(s.hit(180, 125), null);
  assert.equal(s.hit(100, 100).target, box);

  s.style(box, { transform: [2, 0, 0, 2, 0, 0], transformOrigin: '0 0' });
  // origin top-left (100,100): covers [100,200] x [100,200]
  assert.equal(s.hit(170, 170).target, box);
  assert.equal(s.hit(100, 100).target, box);
  assert.equal(s.hit(80, 80), null);
  assert.equal(s.hit(199.9, 199.9).target, box);
  assert.equal(s.hit(200, 200), null);

  s.style(box, { transform: 'scale(2)', 'transform-origin': 'right bottom' });
  // origin bottom-right (150,150): covers [50,150] x [50,150]
  assert.equal(s.hit(60, 60).target, box);
  assert.equal(s.hit(140, 140).target, box);
  assert.equal(s.hit(149.9, 149.9).target, box);
  assert.equal(s.hit(150, 150), null, 'half-open after origin-adjusted scale');
  assert.equal(s.hit(160, 160), null);

  s.style(box, { transform: 'scale(0.5)' });
  // center scale 0.5: covers [112.5,137.5] x [112.5,137.5]
  assert.equal(s.hit(120, 120).target, box);
  assert.equal(s.hit(137.4, 137.4).target, box);
  assert.equal(s.hit(105, 105), null, 'original box area shrinks out of hit region');
  assert.equal(s.hit(138, 125), null);

  s.style(box, { transform: 'scale(0)' });
  assert.equal(s.hit(125, 125), null, 'singular scale(0) is not hittable');
});

test('skewX and skewY map hit points through shear matrices', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="sx"></div><div id="sy"></div>';
  const sx = s.d.getElementById('sx');
  const sy = s.d.getElementById('sy');
  s.set(sx, 0, 0, 100, 100);
  s.style(sx, { transform: 'skewX(45deg)' });
  s.set(sy, 300, 0, 100, 100);
  s.style(sy, { transform: 'skewY(45deg)' });
  // skewX about center (50,50): x' = x + y - 50, y' = y
  assert.equal(s.hit(130, 90).target, sx);
  assert.equal(s.hit(145, 90), null);
  assert.equal(s.hit(30, 90), null, 'bottom-left shifts right out of original location');
  assert.equal(s.hit(50, 10).target, sx);
  assert.equal(s.hit(65, 10), null, 'top-right shifts left out of original location');
  // skewY about center (350,50): x' = x, y' = y + x - 350
  assert.equal(s.hit(390, 130).target, sy);
  assert.equal(s.hit(390, 145), null);
  assert.equal(s.hit(310, 130), null, 'right-side lower area shifts down');
  assert.equal(s.hit(310, 20).target, sy);
});

test('matrix() combination with default 50% 50% origin maps hit region exactly', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="m"></div>';
  const m = s.d.getElementById('m');
  s.set(m, 0, 0, 40, 20);
  s.style(m, { transform: 'matrix(0, 1, -1, 0, 100, 0)' });
  // rotate 90 + translate(100,0) about center (20,10) => D(x,y) = (130 - y, x - 10)
  assert.equal(s.hit(120, 20).target, m);
  assert.equal(s.hit(115, -5).target, m);
  assert.equal(s.hit(130, 20).target, m, 'top local edge maps to transformed right edge');
  assert.equal(s.hit(115, -10).target, m);
  assert.equal(s.hit(115, -10.1), null);
  assert.equal(s.hit(120, 35), null);
  assert.equal(s.hit(105, 15), null);
  assert.equal(s.hit(110, 20), null, 'half-open boundary after rotation');
  s.style(m, { transform: 'matrix(0, 1, -1, 0, 100, 0)', transformOrigin: '0 0' });
  // origin top-left: D(x,y) = (100 - y, x): box [0,40)x[0,20) -> x' (80,100], y' [0,40)
  assert.equal(s.hit(90, 20).target, m);
  assert.equal(s.hit(85, 39).target, m);
  assert.equal(s.hit(120, 20), null);
  assert.equal(s.hit(90, 45), null);
});

test('transforms preserve z-index stacking, pointer-events pass-through and visibility hiding', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="low"></div><div id="high"></div>';
  const low = s.d.getElementById('low');
  const high = s.d.getElementById('high');
  s.set(low, 0, 0, 100, 100);
  s.set(high, 0, 0, 100, 100);
  s.style(low, { zIndex: 1 });
  s.style(high, { transform: [1, 0, 0, 1, 40, 0], zIndex: 5 });
  assert.equal(s.hit(20, 20).target, low, 'shifted high box no longer covers (20,20)');
  assert.equal(s.hit(60, 20).target, high, 'high z wins in overlap');
  assert.equal(s.hit(130, 20).target, high, 'high only in shifted-only area');

  s.style(low, { zIndex: 10 });
  assert.equal(s.hit(60, 20).target, low, 'higher z on untransformed sibling still wins');
  assert.equal(s.hit(130, 20).target, high);

  s.style(low, { zIndex: 1 });
  s.style(high, { transform: [1, 0, 0, 1, 40, 0], zIndex: 5, pointerEvents: 'none' });
  assert.equal(s.hit(60, 20).target, low, 'pointer-events none passes through transformed high');
  assert.equal(s.hit(130, 20), null);

  s.style(high, { transform: [1, 0, 0, 1, 40, 0], zIndex: 5, visibility: 'hidden' });
  assert.equal(s.hit(60, 20).target, low);
  assert.equal(s.hit(130, 20), null);

  s.style(high, { transform: [1, 0, 0, 1, 40, 0], zIndex: 5 });
  assert.equal(s.hit(60, 20).target, high);
  assert.equal(s.hit(130, 20).target, high);
});

test('rotated clipRect transforms to an AABB that clips node hit region', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="clipped"></div>';
  const node = s.d.getElementById('clipped');
  s.set(node, 0, 0, 100, 100, { clipRect: [0, 0, 100, 50] });
  s.style(node, { transform: 'rotate(90deg)' });
  // D(x,y) = (100 - y, x); box stays [0,100]^2; clipRect transforms to AABB [50,100] x [0,100]
  assert.equal(s.hit(75, 50).target, node);
  assert.equal(s.hit(50, 10).target, node);
  assert.equal(s.hit(49.9, 10), null, 'inside node box but outside transformed clip AABB');
  assert.equal(s.hit(25, 25), null, 'untransformed clipRect region is clipped out after rotation');
  assert.equal(s.hit(99.9, 99.9).target, node);
  assert.equal(s.hit(100, 50), null);
});

test('translated clipRect follows the node transform when clipping hits', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="box"></div>';
  const box = s.d.getElementById('box');
  s.set(box, 0, 0, 100, 100, { clipRect: [0, 0, 50, 50] });
  s.style(box, { transform: [1, 0, 0, 1, 100, 0] });
  // box -> [100,200]x[0,100]; clipRect -> [100,150]x[0,50]
  assert.equal(s.hit(25, 25), null);
  assert.equal(s.hit(110, 10).target, box);
  assert.equal(s.hit(149.9, 49.9).target, box);
  assert.equal(s.hit(160, 10), null, 'inside translated box but outside translated clip');
  assert.equal(s.hit(110, 60), null, 'inside translated box but below translated clip');
  assert.equal(s.hit(150, 10), null, 'clip AABB half-open right edge');
});

test('transformed ancestor clip AABB intersects nested child clipRect', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="outer"><div id="inner"><span id="leaf"></span></div></div>';
  const outer = s.d.getElementById('outer');
  const inner = s.d.getElementById('inner');
  const leaf = s.d.getElementById('leaf');
  s.set(outer, 0, 0, 100, 100, { clipRect: [0, 0, 100, 50] });
  s.style(outer, { transform: 'rotate(90deg)' });
  s.set(inner, 0, 0, 100, 100, { clipRect: [0, 0, 100, 50] });
  s.set(leaf, 0, 0, 100, 100);
  // outer clip AABB [50,100]x[0,100]; inner clip [0,100]x[0,50]; intersection [50,100]x[0,50]
  assert.equal(s.hit(75, 25).target, leaf);
  assert.equal(s.hit(75, 75).target, outer, 'inner clip prunes child; outer still hit');
  assert.equal(s.hit(25, 25), null, 'outer transformed clip excludes original clip area');
  assert.equal(s.hit(95, 49.9).target, leaf);
  assert.equal(s.hit(95, 50).target, outer, 'inner clip edge excludes child; outer still hit');
});

test('overflowing text node follows its parent element transform for hit testing', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="parent">overflow text</div>';
  const parent = s.d.getElementById('parent');
  const text = parent.firstChild;
  s.set(parent, 0, 0, 50, 50);
  s.set(text, 60, 0, 40, 20);
  s.style(parent, { transform: [1, 0, 0, 1, 200, 0] });
  // parent box -> [200,250]x[0,50]; text box -> [260,300]x[0,20]
  assert.equal(s.hit(280, 10).target, parent, 'transformed text box maps to parent');
  assert.equal(s.hit(80, 10), null, 'untransformed text location no longer hits');
  assert.equal(s.hit(220, 10).target, parent, 'parent box hit unaffected');
  assert.equal(s.hit(299.9, 19.9).target, parent);
  assert.equal(s.hit(300, 10), null);
});

test('text node sharing parent style record uses parent box transform, not text box origin', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="parent">txt</div>';
  const parent = s.d.getElementById('parent');
  const text = parent.firstChild;
  const style = { transform: 'scale(2)', transformOrigin: '0 0' };
  s.style(parent, style);
  s.style(text, style);
  s.set(parent, 0, 0, 50, 50); // scaled -> [0,100]^2
  s.set(text, 40, 0, 20, 10); // scaled with parent box transform -> [80,120]x[0,20]
  assert.equal(s.hit(110, 10).target, parent, 'text hit uses parent transform about parent box origin');
  assert.equal(s.hit(105, 15).target, parent);
  assert.equal(s.hit(40, 5).target, parent);
  assert.equal(s.hit(125, 10), null);
});

test('invalid transform matrices fall back to untransformed hit testing without throwing', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="b"></div>';
  const b = s.d.getElementById('b');
  s.set(b, 0, 0, 100, 100);
  for (const bad of ['bogus(1)', [1, 2, 3], { a: 1 }, 'rotate(45deg', 'scale(abc)']) {
    s.style(b, { transform: bad });
    assert.equal(s.hit(10, 10).target, b, JSON.stringify(bad));
    assert.equal(s.hit(110, 10), null, JSON.stringify(bad));
  }
  s.style(b, { get transform() { throw new Error('style boom'); } });
  assert.equal(s.hit(10, 10).target, b);
});

test('singular transforms make node unhittable and fall through to siblings', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="under"></div><div id="flat"></div>';
  const under = s.d.getElementById('under');
  const flat = s.d.getElementById('flat');
  s.set(under, 0, 0, 100, 100);
  s.set(flat, 0, 0, 100, 100);
  for (const transform of ['scale(0)', 'matrix(2, 4, 1, 2, 0, 0)', [1, 0, 0, 1e-15, 0, 0]]) {
    s.style(flat, { transform });
    assert.equal(s.hit(50, 50).target, under, JSON.stringify(transform));
  }
  s.style(flat, { transform: 'translate(20px, 0px)' });
  assert.equal(s.hit(50, 50).target, flat);
});

test('hitTestDocument accepts sideTables as function and ignores failing table providers', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="n"></div>';
  const n = s.d.getElementById('n');
  const rec = createStyleRecord();
  writeStyleU32(rec, STYLE_U32.TRANSFORM_REF, 0);
  n.styleRecord = rec;
  s.set(n, 0, 0, 30, 30);
  let calls = 0;
  const provider = () => {
    calls += 1;
    return { transforms: [[1, 0, 0, 1, 20, 0]] };
  };
  assert.equal(s.hit(40, 10, { sideTables: provider }).target, n);
  assert.equal(calls, 1);
  assert.equal(s.hit(10, 10, { sideTables: provider }), null);
  const throwing = () => { throw new Error('side tables unavailable'); };
  assert.equal(s.hit(10, 10, { sideTables: throwing }).target, n, 'falls back to untransformed');
  assert.equal(s.hit(40, 10, { sideTables: throwing }), null);
  assert.equal(
    s.hit(40, 10, { getSideTables: () => ({ transform: [[1, 0, 0, 1, 20, 0]] }) }).target,
    n,
  );
});

// ---- bridge integration ----

test('bridge resolves transforms from getSideTables and keeps event coordinates in document space', () => {
  let tables = { transforms: [[1, 0, 0, 1, 100, 0]] };
  const h = makeHarness({ bridge: { getSideTables: () => tables } });
  h.d.body.innerHTML = '<div id="under"></div><button id="btn">Go</button>';
  const under = h.d.getElementById('under');
  const btn = h.d.getElementById('btn');
  const rec = createStyleRecord();
  writeStyleU32(rec, STYLE_U32.TRANSFORM_REF, 0);
  btn.styleRecord = rec;
  h.setRect(under, { x: 0, y: 0, width: 50, height: 40 });
  h.setRect(btn, { x: 0, y: 0, width: 50, height: 40 });
  const log = [];
  btn.addEventListener('pointerdown', (e) => log.push({ type: e.type, x: e.x, y: e.y }));

  assert.equal(h.bridge.handleInput(ev('pointerdown', 20, 20, { pointerId: 1, buttons: 1 })), true);
  assert.equal(log.length, 0, 'original position is not the button after translation');
  let st = h.bridge.getState();
  assert.equal(st.lastHit.target, under);
  h.bridge.handleInput(ev('pointerup', 20, 20, { pointerId: 1, timeStamp: 1005 }));

  assert.equal(h.bridge.handleInput(ev('pointerdown', 120, 20, { pointerId: 1, buttons: 1, timeStamp: 1010 })), true);
  assert.equal(log.length, 1);
  assert.equal(log[0].x, 120, 'event x stays document-space pointer coordinate');
  assert.equal(log[0].y, 20);
  st = h.bridge.getState();
  assert.equal(st.lastHit.target, btn);
  assert.equal(st.lastHit.x, 120);
  assert.equal(st.activeElement, btn);
  h.bridge.handleInput(ev('pointerup', 120, 20, { pointerId: 1, timeStamp: 1015 }));

  h.bridge.handleInput(ev('pointermove', 20, 20, { pointerId: 1, timeStamp: 1020 }));
  assert.equal(h.bridge.getState().hovered, under, 'before table swap hover follows transformed position');
  h.bridge.handleInput(ev('pointermove', 120, 20, { pointerId: 1, timeStamp: 1021 }));
  assert.equal(h.bridge.getState().hovered, btn);

  tables = { transforms: [[1, 0, 0, 1, 0, 0]] };
  h.bridge.handleInput(ev('pointermove', 120, 20, { pointerId: 1, timeStamp: 1030 }));
  assert.equal(h.bridge.getState().hovered, null, 'after table swap (identity) shifted point no longer hits');
  h.bridge.handleInput(ev('pointermove', 20, 20, { pointerId: 1, timeStamp: 1031 }));
  assert.equal(h.bridge.getState().hovered, btn, 'identity table hits button at original position');
  h.bridge.dispose();
});

test('bridge honors normalized style.transform and transformOrigin through getStyleOf', () => {
  const styles = new Map();
  const h = makeHarness({ bridge: { getStyleOf: (n) => styles.get(n) || null } });
  h.d.body.innerHTML = '<div id="target"></div><div id="lower"></div>';
  const target = h.d.getElementById('target');
  const lower = h.d.getElementById('lower');
  h.setRect(lower, { x: 0, y: 0, width: 50, height: 50 });
  h.setRect(target, { x: 0, y: 0, width: 50, height: 50 });
  styles.set(target, { transform: 'scale(2)', transformOrigin: '0 0' });
  h.bridge.handleInput(ev('pointermove', 80, 80, { pointerId: 1 }));
  assert.equal(h.bridge.getState().hovered, target, 'scaled 2x about top-left covers (80,80)');
  assert.equal(h.bridge.getState().lastHit.target, target);
  h.bridge.handleInput(ev('pointermove', 120, 20, { pointerId: 1 }));
  assert.equal(h.bridge.getState().hovered, null, 'outside scaled box misses');

  styles.set(target, { transform: 'scale(2)' });
  h.bridge.handleInput(ev('pointermove', 80, 80, { pointerId: 1 }));
  assert.equal(h.bridge.getState().hovered, null, 'default center origin does not cover (80,80)');
  h.bridge.handleInput(ev('pointermove', 60, 60, { pointerId: 1 }));
  assert.equal(h.bridge.getState().hovered, target, 'default center origin covers (60,60) outside lower box');
  h.bridge.dispose();
});

test('bridge accepts static sideTables object and ArrayBuffer StyleRecord transform', () => {
  const tables = { transform: [[1, 0, 0, 1, 0, 30]] };
  const h = makeHarness({ bridge: { sideTables: tables } });
  h.d.body.innerHTML = '<div id="node"></div>';
  const node = h.d.getElementById('node');
  const rec = createStyleRecord();
  writeStyleU32(rec, STYLE_U32.TRANSFORM_REF, 0);
  node.styleRecord = rec.buffer;
  h.setRect(node, { x: 0, y: 0, width: 40, height: 40 });
  h.bridge.handleInput(ev('pointermove', 10, 10, { pointerId: 1 }));
  assert.equal(h.bridge.getState().hovered, null, 'original position misses after translate(0,30)');
  h.bridge.handleInput(ev('pointermove', 10, 45, { pointerId: 1 }));
  assert.equal(h.bridge.getState().lastHit.target, node);
  assert.equal(h.bridge.getState().hovered, node);
  h.bridge.dispose();
});

test('bridge isolates failing getSideTables and keeps untransformed hit testing', () => {
  const h = makeHarness({
    bridge: {
      getSideTables: () => { throw new Error('tables boom'); },
    },
  });
  h.d.body.innerHTML = '<div id="node"></div>';
  const node = h.d.getElementById('node');
  const rec = createStyleRecord();
  writeStyleU32(rec, STYLE_U32.TRANSFORM_REF, 0);
  node.styleRecord = rec;
  h.setRect(node, { x: 0, y: 0, width: 40, height: 40 });
  h.bridge.handleInput(ev('pointermove', 10, 10, { pointerId: 1 }));
  assert.equal(h.bridge.getState().hovered, node);
  assert.ok(h.bridge.getState().stats.errors >= 1, 'table provider failure counted');
  h.bridge.dispose();
});
