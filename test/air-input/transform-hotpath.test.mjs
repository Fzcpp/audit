import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from '../../src/air-input/transform.mjs';

const MAT = [2, 0, 0, 2, 4, 6];
const BOX = { x: 10, y: 20, width: 100, height: 50 };

function assertClose(actual, expected, eps = 1e-9) {
  assert.ok(Number.isFinite(actual), `non-finite: ${actual}`);
  assert.ok(Math.abs(actual - expected) <= eps, `${actual} !~= ${expected}`);
}

test('hotpath: export surface and frozen constants', () => {
  assert.ok(Object.isFrozen(T.IDENTITY_TRANSFORM));
  assert.ok(Object.isFrozen(T.DEFAULT_TRANSFORM_ORIGIN));
  assert.deepEqual([...T.IDENTITY_TRANSFORM], [1, 0, 0, 1, 0, 0]);
  assert.deepEqual([...T.DEFAULT_TRANSFORM_ORIGIN], [0.5, 0.5]);
  for (const name of [
    'normalizeTransformMatrix', 'multiplyTransforms', 'isIdentityTransform', 'inverseTransform',
    'transformPoint', 'inverseTransformPoint', 'localToDocumentPoint', 'documentToLocalPoint',
    'localToScreenPoint', 'screenToLocalPoint', 'offsetPointOf', 'resolveTransformOrigin',
    'composeTransformMatrix', 'transformRectAabb', 'getHitRect', 'resolveTransformRef', 'readStyleTransform',
  ]) {
    assert.equal(typeof T[name], 'function', name);
  }
});

test('hotpath: multiplyTransforms plain-array fast path matches affine math bit-for-bit', () => {
  assert.deepEqual(T.multiplyTransforms([1, 0, 0, 1, 10, 20], [2, 0, 0, 3, 4, 5]), [2, 0, 0, 3, 14, 25]);
  assert.deepEqual(T.multiplyTransforms([0, 1, -1, 0, 0, 0], [2, 0, 0, 2, 4, 6]), [0, 2, -2, 0, -6, 4]);
  assert.deepEqual(T.multiplyTransforms([1, 2, 3, 4, 5, 6], [7, 8, 9, 10, 11, 12]), [
    1 * 7 + 3 * 8, 2 * 7 + 4 * 8, 1 * 9 + 3 * 10, 2 * 9 + 4 * 10,
    1 * 11 + 3 * 12 + 5, 2 * 11 + 4 * 12 + 6,
  ]);
  const zero = T.multiplyTransforms([0, 0, 0, 0, 0, 0], [1, 0, 0, 1, 0, 0]);
  for (const v of zero) assert.ok(Object.is(v, 0), `expected +0, got ${v}`);
  assert.equal(T.multiplyTransforms(null, MAT), null);
  assert.equal(T.multiplyTransforms([1, 2, 3], MAT), null);
});

test('hotpath: multiplyTransforms non-plain inputs fall back to normalization identically', () => {
  const pct = [1, 0, 0, 1, 12, -4];
  pct.pctW = 0.5;
  pct.pctH = 0.25;
  assert.deepEqual(T.multiplyTransforms(pct, [2, 0, 0, 2, 0, 0]), T.multiplyTransforms(T.normalizeTransformMatrix(pct), [2, 0, 0, 2, 0, 0]));
  assert.deepEqual(
    T.multiplyTransforms('translate(10px, 20px)', [2, 0, 0, 2, 1, 1]),
    T.multiplyTransforms(T.normalizeTransformMatrix('translate(10px, 20px)'), [2, 0, 0, 2, 1, 1]),
  );
  assert.deepEqual(T.multiplyTransforms(new Float64Array(MAT), MAT), [4, 0, 0, 4, 12, 18]);
  assert.equal(T.multiplyTransforms({ broken: true }, MAT), null);
});

test('hotpath: multiplyTransforms returns fresh arrays and ignores later mutation', () => {
  const a = Object.freeze([2, 0, 0, 2, 1, 1]);
  const b = Object.freeze([1, 0, 0, 1, 3, 4]);
  const first = T.multiplyTransforms(a, b);
  const second = T.multiplyTransforms(a, b);
  assert.notStrictEqual(first, second);
  first[0] = 999;
  first.push(1);
  assert.deepEqual(T.multiplyTransforms(a, b), second);
});

test('hotpath: transformPoint numeric and object forms agree; inputs untouched', () => {
  assert.deepEqual(T.transformPoint(MAT, 5, 7), { x: 14, y: 20 });
  assert.deepEqual(T.transformPoint(MAT, { x: 5, y: 7 }), { x: 14, y: 20 });
  const frozenPoint = Object.freeze({ x: 5, y: 7 });
  assert.deepEqual(T.transformPoint(Object.freeze(MAT), frozenPoint), { x: 14, y: 20 });
  const negZero = T.transformPoint([1, 0, 0, 1, -0, -0], -0, 0);
  assert.ok(Object.is(negZero.x, 0) && Object.is(negZero.y, 0));
  assert.equal(T.transformPoint(MAT, NaN, 1), null);
  assert.equal(T.transformPoint(MAT, 1, Infinity), null);
  assert.equal(T.transformPoint('bogus', 1, 2), null);
  const p1 = T.transformPoint(MAT, 1, 2);
  p1.x = -1;
  assert.deepEqual(T.transformPoint(MAT, 1, 2), { x: 6, y: 10 });
});

test('hotpath: inverseTransformPoint inverts transformPoint and gates singular/non-finite', () => {
  assert.deepEqual(T.inverseTransformPoint(MAT, 10, 8), { x: 3, y: 1 });
  const pt = { x: 5, y: 7 };
  const fwd = T.transformPoint(MAT, pt);
  const back = T.inverseTransformPoint(MAT, fwd);
  assertClose(back.x, pt.x);
  assertClose(back.y, pt.y);
  assert.equal(T.inverseTransformPoint([0, 0, 0, 0, 0, 0], 1, 1), null);
  assert.equal(T.inverseTransformPoint([1e-12, 0, 0, 1e-12, 0, 0], 1, 1), null);
  assert.equal(T.inverseTransformPoint(MAT, 'x', 1), null);
  const z = T.inverseTransformPoint([1, 0, 0, 1, 0, 0], -0, 0);
  assert.ok(Object.is(z.x, 0) && Object.is(z.y, 0));
});

test('hotpath: local/document point roundtrip with frozen inputs and options', () => {
  const frozenBox = Object.freeze({ ...BOX });
  const frozenMat = Object.freeze([...MAT]);
  const frozenOpts = Object.freeze({ origin: Object.freeze([10, 20]), scroll: Object.freeze({ scrollX: 3, scrollY: 4 }) });
  const doc = T.localToDocumentPoint(frozenBox, frozenMat, 5, 6, frozenOpts);
  assert.ok(doc);
  const back = T.documentToLocalPoint(frozenBox, frozenMat, doc.x, doc.y, frozenOpts);
  assertClose(back.x, 5);
  assertClose(back.y, 6);
  assert.deepEqual([...frozenOpts.origin], [10, 20]);
});

test('hotpath: identity and none transforms reduce to box-origin translation', () => {
  for (const t of [null, undefined, 'none', 'NONE', [1, 0, 0, 1, 0, 0]]) {
    assert.deepEqual(T.localToDocumentPoint(BOX, t, 3, 4), { x: 13, y: 24 });
    assert.deepEqual(T.documentToLocalPoint(BOX, t, 13, 24), { x: 3, y: 4 });
  }
  assert.deepEqual(
    T.localToScreenPoint(BOX, null, 3, 4, { scroll: { scrollX: 1, scrollY: 2 } }),
    { x: 12, y: 22, clientX: 12, clientY: 22 },
  );
  assert.deepEqual(T.screenToLocalPoint(BOX, null, 12, 22, { scroll: { scrollX: 1, scrollY: 2 } }), { x: 3, y: 4 });
  assert.deepEqual(
    T.offsetPointOf(BOX, null, { clientX: 12, clientY: 22 }, { scroll: { scrollX: 1, scrollY: 2 } }),
    { x: 3, y: 4 },
  );
});

test('hotpath: point object + options fourth argument form', () => {
  const opts = { origin: [0, 0], scroll: { x: 0, y: 0 } };
  const a = T.localToDocumentPoint(BOX, MAT, { x: 5, y: 6 }, opts);
  const b = T.localToDocumentPoint(BOX, MAT, 5, 6, opts);
  assert.deepEqual(a, b);
});

test('hotpath: singular doc matrix blocks inverse mappings', () => {
  const singular = [0, 0, 0, 0, 5, 5];
  assert.equal(T.documentToLocalPoint(BOX, singular, 1, 1), null);
  assert.equal(T.screenToLocalPoint(BOX, singular, 1, 1), null);
  assert.equal(T.offsetPointOf(BOX, singular, { clientX: 1, clientY: 1 }), null);
});

test('hotpath: getHitRect returns fresh copies that do not pollute later calls', () => {
  const first = T.getHitRect(BOX, null);
  assert.deepEqual(first, { x: 10, y: 20, width: 100, height: 50 });
  first.x = -999;
  first.width = 1;
  const second = T.getHitRect(BOX, null);
  assert.deepEqual(second, { x: 10, y: 20, width: 100, height: 50 });
  assert.notStrictEqual(first, second);
  const none = T.getHitRect(Object.freeze({ ...BOX }), 'none');
  assert.deepEqual(none, { x: 10, y: 20, width: 100, height: 50 });
  none.height = 0;
  assert.deepEqual(T.getHitRect(BOX, 'none'), { x: 10, y: 20, width: 100, height: 50 });
});

test('hotpath: getHitRect equals transformRectAabb of composed doc matrix', () => {
  const transform = Object.freeze([0, 1, -1, 0, 0, 0]);
  const opts = Object.freeze({ origin: '0 0' });
  const viaHit = T.getHitRect(BOX, transform, opts);
  const docMatrix = T.composeTransformMatrix(transform, '0 0', BOX);
  const viaAabb = T.transformRectAabb(BOX, docMatrix);
  assert.deepEqual(viaHit, viaAabb);
  const desc = T.getHitRect(BOX, { matrix: transform, origin: '0 0' });
  assert.deepEqual(desc, viaHit);
});

test('hotpath: repeated calls do not share mutated results', () => {
  const opts = Object.freeze({ origin: '0 0' });
  const a = T.composeTransformMatrix(MAT, '0 0', BOX);
  a[0] = 12345;
  const b = T.composeTransformMatrix(MAT, '0 0', BOX);
  assert.deepEqual(b, T.composeTransformMatrix(MAT, '0 0', BOX));
  assert.notEqual(b[0], 12345);
  const p = T.localToDocumentPoint(BOX, MAT, 1, 1, opts);
  p.x = 777;
  assert.deepEqual(T.localToDocumentPoint(BOX, MAT, 1, 1, opts), { ...T.localToDocumentPoint(BOX, MAT, 1, 1, opts) });
  assert.notEqual(T.localToDocumentPoint(BOX, MAT, 1, 1, opts).x, 777);
});
