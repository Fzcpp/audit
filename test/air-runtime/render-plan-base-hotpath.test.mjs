import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BORDER_STYLE_BY_NAME,
  DISPLAY_BY_NAME,
  OVERFLOW_BY_NAME,
  VISIBILITY_BY_NAME,
  childrenOf,
  enumFrom,
  enumKeyName,
  exactInt,
  intersectScreenClip,
  matrixRecordCoeffs,
  normalizeMatrix,
  normalizeRect,
  normalizeRadius,
  normalizeSides4,
  numericHandle,
  resolveSideRef,
} from '../../src/air-runtime/render-plan-base.mjs';
import {
  BORDER_STYLE,
  DISPLAY,
  OVERFLOW,
  VISIBILITY,
} from '../../src/air-contracts/style-contract.mjs';

test('enumKeyName handles frozen CSS contract tables for string and numeric lookups', () => {
  assert.equal(enumKeyName('inline-block', DISPLAY, 'block'), 'inline-block');
  assert.equal(enumKeyName('INLINE_BLOCK', DISPLAY, 'block'), 'inline-block');
  assert.equal(enumKeyName('flex', DISPLAY, 'block'), 'flex');
  assert.equal(enumKeyName(DISPLAY.GRID, DISPLAY, 'block'), 'grid');
  assert.equal(enumKeyName(DISPLAY.INLINE_FLEX, DISPLAY, 'block'), 'inline-flex');
  assert.equal(enumKeyName('bogus', DISPLAY, 'block'), 'block');
  assert.equal(enumKeyName(9999, DISPLAY, 'block'), 'block');
  assert.equal(enumKeyName('visible', VISIBILITY, 'visible'), 'visible');
  assert.equal(enumKeyName('collapse', VISIBILITY, 'visible'), 'collapse');
  assert.equal(enumKeyName(BORDER_STYLE.DASHED, BORDER_STYLE, 'none'), 'dashed');
  assert.equal(enumKeyName('scroll', OVERFLOW, 'visible'), 'scroll');
  assert.equal(enumKeyName(OVERFLOW.AUTO, OVERFLOW, 'visible'), 'auto');
});

test('enumKeyName respects first-key-wins ordering for frozen tables and falls back for non-frozen ones', () => {
  const custom = Object.freeze({ FLEX_START: 1, ALPHA: 2, 'inline-block': 3 });
  assert.equal(enumKeyName('flex-start', custom, 'x'), 'flex-start');
  assert.equal(enumKeyName('flex_start', custom, 'x'), 'flex-start');
  assert.equal(enumKeyName('inline-block', custom, 'x'), 'inline-block');
  assert.equal(enumKeyName(1, custom, 'x'), 'flex-start');
  assert.equal(enumKeyName(3, custom, 'x'), 'inline-block');
  assert.equal(enumKeyName(7, custom, 'x'), 'x');
  assert.equal(enumKeyName(null, custom, 'x'), 'x');
  // Mutable tables keep the exact uncached scan semantics (no cross-call memo).
  const mutable = { FLEX_START: 1 };
  assert.equal(enumKeyName(1, mutable, 'x'), 'flex-start');
  mutable.LATE_KEY = 5;
  assert.equal(enumKeyName(5, mutable, 'x'), 'late-key');
  assert.equal(enumKeyName('late-key', mutable, 'x'), 'late-key');
});

test('enumFrom / exactInt / numericHandle keep plain semantics', () => {
  assert.equal(enumFrom(' HIDDEN ', OVERFLOW_BY_NAME, -1), OVERFLOW.HIDDEN);
  assert.equal(enumFrom(12, OVERFLOW_BY_NAME, -1), 12);
  assert.equal(enumFrom('nope', OVERFLOW_BY_NAME, -1), -1);
  assert.equal(enumFrom('flex', DISPLAY_BY_NAME, -1), DISPLAY.FLEX);
  assert.equal(enumFrom('collapse', VISIBILITY_BY_NAME, -1), VISIBILITY.COLLAPSE);
  assert.equal(enumFrom('dotted', BORDER_STYLE_BY_NAME, -1), BORDER_STYLE.DOTTED);
  assert.equal(exactInt(3.9, 0), 3);
  assert.equal(exactInt('4', 0), 0);
  assert.equal(numericHandle(0), 0);
  assert.equal(numericHandle(-1), -1);
  assert.equal(numericHandle(1.5), -1);
  assert.equal(numericHandle(0xffffffff), -1);
});

test('normalizeRect returns fresh rects and rejects non-finite inputs', () => {
  assert.deepEqual(normalizeRect([1, 2, 3, 4]), { x: 1, y: 2, w: 3, h: 4 });
  assert.deepEqual(normalizeRect(new Float32Array([1, 2, 3, 4])), { x: 1, y: 2, w: 3, h: 4 });
  assert.equal(normalizeRect([1, 2, 3]), null);
  assert.equal(normalizeRect([1, NaN, 3, 4]), null);
  assert.equal(normalizeRect([1, 2, Infinity, 4]), null);
  assert.deepEqual(normalizeRect({ left: 1, top: 2, width: 3, height: 4 }), { x: 1, y: 2, w: 3, h: 4 });
  assert.deepEqual(normalizeRect({ x: 1, y: 2, w: 3, h: 4 }), { x: 1, y: 2, w: 3, h: 4 });
  assert.equal(normalizeRect({ x: 1, y: '2', width: 3, height: 4 }), null);
  assert.equal(normalizeRect({ x: 1, y: 2, width: NaN, height: 4 }), null);
  assert.equal(normalizeRect(null), null);
  const a = normalizeRect([1, 2, 3, 4]);
  const b = normalizeRect([1, 2, 3, 4]);
  assert.notEqual(a, b);
});

test('normalizeSides4 and normalizeRadius do not share returned arrays', () => {
  const fb = [10, 20, 30, 40];
  assert.deepEqual(normalizeSides4(undefined, fb), fb);
  assert.deepEqual(normalizeSides4(5, fb), [5, 5, 5, 5]);
  assert.deepEqual(normalizeSides4([1, 2, 3, 4], fb), [1, 2, 3, 4]);
  assert.deepEqual(normalizeSides4([1, 2], fb), [1, 2, 1, 2]);
  assert.deepEqual(normalizeSides4([7], fb), [7, 7, 7, 7]);
  assert.deepEqual(normalizeSides4([1, NaN], fb), [1, 20, 1, 20]);
  const sideOut = normalizeSides4(undefined, fb);
  assert.notEqual(sideOut, fb);
  sideOut[0] = -1;
  assert.equal(fb[0], 10);
  assert.deepEqual(normalizeRadius(undefined), [0, 0, 0, 0]);
  assert.deepEqual(normalizeRadius(-4), [0, 0, 0, 0]);
  assert.deepEqual(normalizeRadius(3), [3, 3, 3, 3]);
  assert.deepEqual(normalizeRadius([1, -2, 3, NaN]), [1, 0, 3, 0]);
  assert.deepEqual(normalizeRadius(new Float32Array([1, 2])), [1, 2, 1, 2]);
  assert.deepEqual(normalizeRadius([9]), [9, 9, 9, 9]);
  assert.notEqual(normalizeRadius(undefined), normalizeRadius(undefined));
});

test('matrixRecordCoeffs and normalizeMatrix cover percent and literal paths', () => {
  assert.equal(matrixRecordCoeffs(null), false);
  assert.equal(matrixRecordCoeffs({ pctW: [0, 0], pctH: [0, 0] }), false);
  assert.equal(matrixRecordCoeffs({ pctW: [1, 0] }), true);
  assert.equal(matrixRecordCoeffs({ pctX: 0.5 }), true);
  assert.equal(matrixRecordCoeffs({ pctY: 0 }), false);
  assert.equal(matrixRecordCoeffs({ matrix: [1, 0, 0, 1, 0, 0], pctX: 0 }), true);
  assert.equal(matrixRecordCoeffs([1, 0, 0, 1, 0, 0]), false);
  assert.deepEqual(normalizeMatrix([1, 0, 0, 1, 2, 3], 100, 100), [1, 0, 0, 1, 2, 3]);
  assert.deepEqual(normalizeMatrix('matrix(1, 0, 0, 1, 2, 3)', 100, 100), [1, 0, 0, 1, 2, 3]);
  assert.equal(normalizeMatrix('matrix(1, 0)', 100, 100), null);
  assert.equal(normalizeMatrix([1, 0, 0, 1, NaN, 3], 100, 100), null);
  assert.equal(normalizeMatrix(null, 100, 100), null);
  assert.deepEqual(normalizeMatrix({ a: 1, b: 0, c: 0, d: 1, tx: 2, ty: 3 }, 100, 100), [1, 0, 0, 1, 2, 3]);
  assert.deepEqual(normalizeMatrix({ matrix: [2, 0, 0, 2, 0, 0] }, 100, 100), [2, 0, 0, 2, 0, 0]);
  assert.equal(normalizeMatrix({ matrix: [2, 0, 0, 2, 0, 0] }, 100, 100, 17), null);
});

test('matrixRecordCoeffs and normalizeMatrix fail closed on throwing getters instead of returning false/null', () => {
  const cause = new Error('pct getter boom');
  const hostile = Object.create(null, {
    pctW: { get() { throw cause; } },
  });
  assert.throws(() => matrixRecordCoeffs(hostile), (err) => err === cause);
  assert.throws(() => normalizeMatrix(hostile, 100, 100), (err) => err === cause);
  const elemHostile = [1, 0, 0, 1, 2, 3];
  Object.defineProperty(elemHostile, '4', { get() { throw cause; } });
  assert.throws(() => normalizeMatrix(elemHostile, 100, 100), (err) => err === cause);
});

test('resolveSideRef uses per-kind keys, treats unknown kinds as transform, and keeps object-first return', () => {
  const tables = {
    gradient: ['g0'],
    gradients: ['gs0'],
    shadow: (ref) => (ref === 1 ? null : ['sh', ref]),
    transforms: [null, { matrix: [1, 0, 0, 1, 0, 0] }],
    images: { get: (ref) => (ref === 2 ? 'img2' : undefined) },
    bgImage: { 3: 'bg3', 0: null },
  };
  assert.equal(resolveSideRef(tables, 'gradient', 0), 'g0');
  assert.equal(resolveSideRef(tables, 'gradient', 1), null);
  assert.deepEqual(resolveSideRef(tables, 'shadow', 2), ['sh', 2]);
  assert.equal(resolveSideRef(tables, 'shadow', 1), null);
  assert.deepEqual(resolveSideRef(tables, 'transform', 1), { matrix: [1, 0, 0, 1, 0, 0] });
  assert.equal(resolveSideRef(tables, 'transform', 0), null);
  assert.equal(resolveSideRef(tables, 'unknown-kind', 0), null);
  assert.equal(resolveSideRef(tables, 'image', 2), 'img2');
  assert.equal(resolveSideRef(tables, 'image', 3), 'bg3');
  assert.equal(resolveSideRef(tables, 'image', 0), null);
  assert.equal(resolveSideRef(null, 'gradient', 0), null);
  assert.equal(resolveSideRef(tables, 'gradient', null), null);
  assert.equal(resolveSideRef(tables, 'gradient', -1), null);
  assert.equal(resolveSideRef(tables, 'gradient', NaN), null);
  assert.equal(resolveSideRef(tables, 'gradient', 0xffffffff), null);
  const objRef = { matrix: [1, 0, 0, 1, 0, 0] };
  assert.equal(resolveSideRef(null, 'transform', objRef), objRef);
});

test('childrenOf, intersectScreenClip and clone-adjacent helpers keep reference semantics', () => {
  const kids = [{ id: 'a' }];
  assert.equal(childrenOf({ childNodes: kids, children: [{ id: 'b' }] }), kids);
  const kids2 = [{ id: 'b' }];
  assert.equal(childrenOf({ children: kids2 }), kids2);
  const empty1 = childrenOf({});
  assert.deepEqual(empty1, []);
  assert.notEqual(empty1, childrenOf({}));
  assert.deepEqual(childrenOf(null), []);
  assert.deepEqual(childrenOf('x'), []);
  assert.deepEqual(intersectScreenClip([0, 0, 10, 10], [5, 5, 10, 10]), [5, 5, 5, 5]);
  assert.deepEqual(intersectScreenClip([0, 0, 2, 2], [5, 5, 2, 2]), [5, 5, 0, 0]);
});
