import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isArrayLikeSequence,
  requireFiniteNumber,
  requireNonNegativeInt,
  requirePositiveInt,
  resolvePrimMode,
  resolveTexClampValues,
  computeTexelClampValues,
  normalizeInsetsValue,
  computeVecGeometryFields,
  resolveSpecBlendMode,
  resolveSpecProgramFamilyInput,
  computeSoaFieldPatches,
  readKernelSoa,
  resolveSoaMapping,
  buildPoolByteRangesFromSlotRanges,
  writeSoaBoxesToInstancePool,
  resolveSpecEntryStride,
  resolveInstanceFamily,
} from '../../src/render-plan/soa/instance-mapping.mjs';

function makeSoaSource() {
  return {
    boxCount: 1,
    nodeKeys: ['a'],
    nodeIds: [7],
    x: [10], y: [20], w: [30], h: [40],
    contentX: [1], contentY: [2], contentW: [3], contentH: [4],
    baselineY: [5], lineCount: [2],
  };
}

function makeSoa() {
  return readKernelSoa(makeSoaSource());
}

function rangeErrorWith(label) {
  return (err) => err instanceof RangeError && err.message.includes(label);
}

test('invariant: requireFiniteNumber rejects non-number primitives instead of coercing them', () => {
  assert.throws(() => requireFiniteNumber(true, 'v'), rangeErrorWith('v'));
  assert.throws(() => requireFiniteNumber(false, 'v'), rangeErrorWith('v'));
  assert.throws(() => requireFiniteNumber(10n, 'v'), rangeErrorWith('v'));
  assert.throws(() => requireFiniteNumber('', 'v'), rangeErrorWith('v'));
  assert.throws(() => requireFiniteNumber('12', 'v'), rangeErrorWith('v'));
  assert.throws(() => requireFiniteNumber(null, 'v'), rangeErrorWith('v'));
  assert.throws(() => requireFiniteNumber(undefined, 'v'), rangeErrorWith('v'));
  assert.throws(() => requireFiniteNumber(Symbol('x'), 'v'), rangeErrorWith('v'));
  assert.throws(() => requireFiniteNumber({ valueOf() { throw new Error('boom'); } }, 'v'), rangeErrorWith('v'));
  // A boxed number is an object, not a number primitive.
  assert.throws(() => requireFiniteNumber(new Number(3), 'v'), rangeErrorWith('v'));
  assert.equal(requireFiniteNumber(-0, 'v'), 0);
  assert.equal(Object.is(requireFiniteNumber(-0, 'v'), -0), false, '-0 canonicalizes to 0');
  assert.equal(requireFiniteNumber(1.5, 'v'), 1.5);
});

test('invariant: requireNonNegativeInt/requirePositiveInt reject BigInt, strings, -0 misuse and huge integers', () => {
  assert.throws(() => requireNonNegativeInt(1n, 'n'), rangeErrorWith('n'));
  assert.throws(() => requireNonNegativeInt('3', 'n'), rangeErrorWith('n'));
  assert.throws(() => requirePositiveInt(0, 'n'), rangeErrorWith('n'));
  assert.throws(() => requirePositiveInt(-0, 'n'), rangeErrorWith('n'));
  assert.throws(() => requireNonNegativeInt(Infinity, 'n'), rangeErrorWith('n'));
  assert.throws(() => requireNonNegativeInt(Number.MAX_SAFE_INTEGER + 2, 'n'), rangeErrorWith('n'));
  assert.equal(requireNonNegativeInt(-0, 'n'), 0);
  assert.equal(Object.is(requireNonNegativeInt(-0, 'n'), -0), false);
  const evil = { toString() { throw new Error('boom'); } };
  assert.throws(() => requireNonNegativeInt(evil, 'n'), RangeError);
});

test('invariant: isArrayLikeSequence tolerates throwing proxies and getters', () => {
  const proxy = new Proxy([], { get(t, p) { if (p === 'length') throw new Error('boom'); return Reflect.get(t, p); } });
  assert.equal(isArrayLikeSequence(proxy), false);
  const getterObj = {};
  Object.defineProperty(getterObj, 'length', { get() { throw new Error('boom'); } });
  assert.equal(isArrayLikeSequence(getterObj), false);
  assert.equal(isArrayLikeSequence([1, 2]), true);
  assert.equal(isArrayLikeSequence(new Float32Array(2)), true);
  assert.equal(isArrayLikeSequence({ length: 2 }), false);
  assert.equal(isArrayLikeSequence('ab'), false);
  assert.equal(isArrayLikeSequence(null), false);
});

test('invariant: computeTexelClampValues requires finite numbers', () => {
  assert.throws(() => computeTexelClampValues(NaN, 0, 1, 1, 128, 128), rangeErrorWith('u0'));
  assert.throws(() => computeTexelClampValues('100', 0, 1, 1, 128, 128), rangeErrorWith('u0'));
  assert.throws(() => computeTexelClampValues(0, 0, 1, 1, 128n, 128), rangeErrorWith('texWidth'));
  assert.throws(() => computeTexelClampValues(0, 0, Infinity, 1, 128, 128), rangeErrorWith('spanU'));
  const v = computeTexelClampValues(0, 0, 1, 1, 128, 128);
  assert.deepEqual(v, [0.5, 0.5, 127.5, 127.5]);
  for (const x of v) assert.ok(Number.isFinite(x));
});

test('invariant: resolveTexClampValues validates clamp arrays and tex sizes', () => {
  const uv = [0, 0, 1, 1];
  assert.throws(() => resolveTexClampValues({ clamp: [1, 2, 3] }, uv), RangeError);
  assert.throws(() => resolveTexClampValues({ clamp: [1, 2, 3, 'x'] }, uv), rangeErrorWith('clamp'));
  assert.throws(() => resolveTexClampValues({ clamp: [1, 2, 3, NaN] }, uv), rangeErrorWith('clamp'));
  assert.throws(() => resolveTexClampValues({ clamp: [1, 2, 3, 4n] }, uv), rangeErrorWith('clamp'));
  assert.throws(() => resolveTexClampValues({ clamp: 'abcd' }, uv), TypeError);
  assert.throws(() => resolveTexClampValues({ clamp: { cx0: NaN } }, uv), rangeErrorWith('clamp'));
  assert.deepEqual(resolveTexClampValues({ clamp: [1, 2, 3, 4, 5] }, uv), [1, 2, 3, 4]);
  // texWidth must be a finite positive number when present; strings are not coerced.
  assert.throws(() => resolveTexClampValues({ texWidth: '128', texHeight: 128 }, uv), rangeErrorWith('texWidth'));
  assert.throws(() => resolveTexClampValues({ texWidth: NaN, texHeight: 128 }, uv), rangeErrorWith('texWidth'));
  assert.throws(() => resolveTexClampValues({ texWidth: -128, texHeight: 128 }, uv), rangeErrorWith('texWidth'));
  assert.throws(() => resolveTexClampValues({ texWidth: 0, texHeight: 128 }, uv), rangeErrorWith('texWidth'));
  assert.throws(() => resolveTexClampValues({ texWidth: 128n, texHeight: 128 }, uv), rangeErrorWith('texWidth'));
  assert.throws(() => resolveTexClampValues({ texSize: [128] }, uv), rangeErrorWith('texSize'));
  assert.throws(() => resolveTexClampValues({ texSize: { width: 128 } }, uv), rangeErrorWith('texSize'));
  // Valid paths still work.
  assert.deepEqual(resolveTexClampValues({ texWidth: 128, texHeight: 128 }, uv), [0.5, 0.5, 127.5, 127.5]);
  assert.deepEqual(resolveTexClampValues({}, uv), [-1000000, -1000000, 1000000, 1000000]);
  assert.deepEqual(resolveTexClampValues({ clamp: { minX: 1, minY: 2, maxX: 3, maxY: 4 } }, uv), [1, 2, 3, 4]);
});

test('invariant: normalizeInsetsValue validates numeric input and object fields', () => {
  assert.throws(() => normalizeInsetsValue('5'), TypeError);
  assert.throws(() => normalizeInsetsValue(true), TypeError);
  assert.throws(() => normalizeInsetsValue({ left: NaN, top: 1, right: 0, bottom: 0 }), rangeErrorWith('insets.left'));
  assert.throws(() => normalizeInsetsValue({ left: '2', top: 0, right: 0, bottom: 0 }), rangeErrorWith('insets.left'));
  assert.throws(() => normalizeInsetsValue({ get left() { throw new Error('boom'); } }), rangeErrorWith('insets.left'));
  assert.throws(() => normalizeInsetsValue([1, 2, '3', 4]), rangeErrorWith('insets'));
  assert.throws(() => normalizeInsetsValue(5n), rangeErrorWith('insets'));
  assert.throws(() => normalizeInsetsValue(Symbol('i')), TypeError);
  assert.throws(() => normalizeInsetsValue([1, 2, 3]), RangeError);
  assert.deepEqual(normalizeInsetsValue(3), [3, 3, 3, 3]);
  assert.deepEqual(normalizeInsetsValue({ left: 1, top: 2 }), [1, 2, 0, 0]);
  const fb = [9, 9, 9, 9];
  const out = normalizeInsetsValue(null, fb);
  assert.deepEqual(out, [9, 9, 9, 9]);
  assert.notEqual(out, fb, 'fallback is copied, not aliased');
});

test('invariant: computeVecGeometryFields tolerates null spec and validates primMode for ring math', () => {
  assert.deepEqual(computeVecGeometryFields(null, 0).r01, [0, 0, 0, 0]);
  assert.deepEqual(computeVecGeometryFields(undefined, 0).r01, [0, 0, 0, 0]);
  assert.throws(() => computeVecGeometryFields({}, '1'), rangeErrorWith('primMode'));
  assert.throws(() => computeVecGeometryFields({}, NaN), rangeErrorWith('primMode'));
  assert.throws(() => computeVecGeometryFields({}, 1.5), rangeErrorWith('primMode'));
  assert.throws(() => computeVecGeometryFields({}, -1), rangeErrorWith('primMode'));
  assert.throws(() => computeVecGeometryFields({}, null), rangeErrorWith('primMode'));
  assert.throws(() => computeVecGeometryFields({}, 10n), rangeErrorWith('primMode'));
  // Ring insets still flow through for a valid primMode.
  const g = computeVecGeometryFields({ radii: [4, 4, 4, 4], insets: [1, 1, 1, 1] }, 1);
  assert.deepEqual(g.insets, [1, 1, 1, 1]);
  assert.deepEqual(g.hr01, [3, 3, 3, 3]);
});

test('invariant: resolvePrimMode does not invoke throwing toString/valueOf on spec kinds', () => {
  const evil = { toString() { throw new Error('boom'); }, valueOf() { throw new Error('boom'); } };
  assert.throws(() => resolvePrimMode({ primKind: evil }), RangeError);
  assert.throws(() => resolvePrimMode({ primKind: Symbol('ring') }), RangeError);
  assert.throws(() => resolvePrimMode({ primKind: 10n }), RangeError);
  assert.throws(() => resolvePrimMode({ primKind: true }), RangeError);
  assert.throws(() => resolvePrimMode({ primKind: ['ring'] }), RangeError);
  assert.throws(() => resolvePrimMode({ primKind: '' }), RangeError);
  assert.throws(() => resolvePrimMode({ primKind: '   ' }), RangeError);
  assert.equal(resolvePrimMode({ primKind: 'ring' }), 1);
  assert.equal(resolvePrimMode({ primKind: 'RING' }), 1);
  assert.equal(resolvePrimMode({ primKind: ' ring ' }), 1);
  // Prototype keys are not valid prim kinds.
  assert.throws(() => resolvePrimMode({ primKind: 'constructor' }), RangeError);
  assert.throws(() => resolvePrimMode({ primKind: '__proto__' }), RangeError);
  assert.throws(() => resolvePrimMode({ primKind: 'toString' }), RangeError);
  // Throwing getter on primKind surfaces as RangeError, not the getter error.
  const spec = {};
  Object.defineProperty(spec, 'primKind', { get() { throw new Error('boom'); } });
  assert.throws(() => resolvePrimMode(spec), RangeError);
});

test('invariant: resolveSpecProgramFamilyInput rejects non-object-convertible specs and throwing getters', () => {
  assert.throws(() => resolveSpecProgramFamilyInput('tex-b'), TypeError);
  assert.throws(() => resolveSpecProgramFamilyInput(3), TypeError);
  assert.throws(() => resolveSpecProgramFamilyInput(() => {}), TypeError);
  assert.equal(resolveSpecProgramFamilyInput(null), 'vec-a');
  assert.equal(resolveSpecProgramFamilyInput(undefined), 'vec-a');
  assert.equal(resolveSpecProgramFamilyInput({ programFamily: 'tex-b' }), 'tex-b');
  assert.equal(resolveSpecProgramFamilyInput({ primKind: 'glyph' }), 'tex-b');
  const spec = {};
  Object.defineProperty(spec, 'programFamily', { get() { throw new Error('boom'); } });
  assert.throws(() => resolveSpecProgramFamilyInput(spec), RangeError);
  const spec2 = {};
  Object.defineProperty(spec2, 'batchKeyFields', { get() { throw new Error('boom'); } });
  assert.throws(() => resolveSpecProgramFamilyInput(spec2), RangeError);
  const bad = { programFamily: { toString() { throw new Error('boom'); } } };
  assert.throws(() => resolveSpecProgramFamilyInput(bad), RangeError);
  assert.throws(() => resolveSpecProgramFamilyInput({ programFamily: 1n }), RangeError);
  assert.throws(() => resolveSpecProgramFamilyInput({ programFamily: 'bogus' }), RangeError);
  assert.throws(() => resolveSpecProgramFamilyInput({}, null), TypeError);
  assert.throws(() => resolveSpecProgramFamilyInput({}, 'opts'), TypeError);
});

test('invariant: resolveSpecBlendMode normalizes blendMode to a canonical name or state', () => {
  assert.equal(resolveSpecBlendMode({ blendMode: 'premult-over' }), 'premult-over');
  assert.equal(resolveSpecBlendMode({ blendMode: 'PREMULT_OVER' }), 'premult-over');
  assert.equal(resolveSpecBlendMode({ blendMode: 'premultiplied-over' }), 'premult-over');
  assert.equal(resolveSpecBlendMode({ blendMode: 2 }), 'premult-over');
  assert.equal(resolveSpecBlendMode({ blendMode: 0 }), 'straight-alpha');
  assert.equal(resolveSpecBlendMode({ blendMode: '2' }), 'premult-over');
  assert.equal(resolveSpecBlendMode({ blendState: 3 }), 3);
  assert.equal(resolveSpecBlendMode({}), 'straight-alpha');
  assert.throws(() => resolveSpecBlendMode({ blendMode: 'bogus' }), RangeError);
  assert.throws(() => resolveSpecBlendMode({ blendMode: 99 }), RangeError);
  assert.throws(() => resolveSpecBlendMode({ blendMode: {} }), RangeError);
  assert.throws(() => resolveSpecBlendMode({ blendMode: 1n }), RangeError);
  assert.throws(() => resolveSpecBlendMode({ blendMode: true }), RangeError);
  assert.throws(() => resolveSpecBlendMode({ blendMode: { toString() { throw new Error('boom'); } } }), RangeError);
  assert.throws(() => resolveSpecBlendMode(null), TypeError);
  assert.throws(() => resolveSpecBlendMode('spec'), TypeError);
  // batchKeyFields.blendMode is normalized as well.
  assert.equal(resolveSpecBlendMode({ batchKeyFields: { blendMode: 'premult-over' } }), 'premult-over');
  assert.throws(() => resolveSpecBlendMode({ batchKeyFields: { blendMode: 'bogus' } }), RangeError);
});

test('invariant: resolveSpecEntryStride and resolveInstanceFamily reject bad stride/family values', () => {
  assert.throws(() => resolveSpecEntryStride({ stride: '208' }), rangeErrorWith('spec.stride'));
  assert.throws(() => resolveSpecEntryStride({ stride: 10n }), rangeErrorWith('spec.stride'));
  assert.throws(() => resolveSpecEntryStride(3), TypeError);
  assert.throws(() => resolveSpecEntryStride({}, { stride: '208' }), rangeErrorWith('options.stride'));
  assert.throws(() => resolveSpecEntryStride({}, null), TypeError);
  assert.throws(() => resolveInstanceFamily(1n), RangeError);
  assert.throws(() => resolveInstanceFamily({}), RangeError);
  assert.throws(() => resolveInstanceFamily({ toString() { throw new Error('boom'); } }), RangeError);
  assert.equal(resolveInstanceFamily(undefined), 'vec');
  assert.equal(resolveInstanceFamily(null), 'vec');
  assert.equal(resolveInstanceFamily('tex-b'), 'tex');
  assert.equal(resolveInstanceFamily(1), 'tex');
});

test('invariant: computeSoaFieldPatches validates soa, index, spec and options', () => {
  const soa = makeSoa();
  assert.throws(() => computeSoaFieldPatches(soa, -1, {}), rangeErrorWith('i'));
  assert.throws(() => computeSoaFieldPatches(soa, 1, {}), rangeErrorWith('i'));
  assert.throws(() => computeSoaFieldPatches(soa, 0.5, {}), rangeErrorWith('i'));
  assert.throws(() => computeSoaFieldPatches(soa, '0', {}), rangeErrorWith('i'));
  assert.throws(() => computeSoaFieldPatches(soa, 0n, {}), rangeErrorWith('i'));
  assert.throws(() => computeSoaFieldPatches(soa, NaN, {}), rangeErrorWith('i'));
  assert.equal(computeSoaFieldPatches(soa, -0, {}).length > 0, true);
  assert.throws(() => computeSoaFieldPatches(null, 0, {}), TypeError);
  assert.throws(() => computeSoaFieldPatches('soa', 0, {}), TypeError);
  assert.throws(() => computeSoaFieldPatches(soa, 0, null), TypeError);
  assert.throws(() => computeSoaFieldPatches(soa, 0, 3), TypeError);
  assert.throws(() => computeSoaFieldPatches(soa, 0, {} , null), TypeError);
  assert.throws(() => computeSoaFieldPatches(soa, 0, {}, 'opts'), TypeError);
  // A throwing soa reader surfaces as RangeError without the original message leaking structure.
  const evilSoa = {
    boxCount: 1,
    x() { throw new Error('xboom'); }, y: () => 0, w: () => 1, h: () => 1,
    contentX: () => 0, contentY: () => 0, contentW: () => 1, contentH: () => 1,
    baselineY: () => 0, lineCount: () => 0, flags: () => 0, nodeIds: [7],
  };
  assert.throws(() => computeSoaFieldPatches(evilSoa, 0, {}), RangeError);
  // Missing reader functions fail deterministically.
  const bare = { boxCount: 1, x: () => 0 };
  assert.throws(() => computeSoaFieldPatches(bare, 0, {}), TypeError);
  // A spec whose getter throws becomes a RangeError.
  const spec = {};
  Object.defineProperty(spec, 'stride', { get() { throw new Error('boom'); } });
  assert.throws(() => computeSoaFieldPatches(soa, 0, spec), RangeError);
});

test('invariant: computeSoaFieldPatches enforces fixed-width vec4 fields', () => {
  const soa = makeSoa();
  const patchAt = (patches, off) => patches.find((p) => p.byteOffset === off);
  // uvRect must be exactly 4 finite numbers.
  assert.throws(() => computeSoaFieldPatches(soa, 0, { programFamily: 'tex-b', uvRect: [0, 0, 1] }), RangeError);
  assert.throws(() => computeSoaFieldPatches(soa, 0, { programFamily: 'tex-b', uvRect: [0, 0, 1, 1, 1] }), RangeError);
  assert.throws(() => computeSoaFieldPatches(soa, 0, { programFamily: 'tex-b', uvRect: '00' }), TypeError);
  assert.throws(() => computeSoaFieldPatches(soa, 0, { programFamily: 'tex-b', uvRect: [0, 0, 1, 'x'] }), RangeError);
  assert.throws(() => computeSoaFieldPatches(soa, 0, { programFamily: 'tex-b', uvRect: { u0: 0 } }), TypeError);
  // uv object form still produces 4 values.
  const uvPatches = computeSoaFieldPatches(soa, 0, { programFamily: 'tex-b', uv: { u0: 0.1, v0: 0.2, spanU: 0.3, spanV: 0.4 } });
  assert.equal(patchAt(uvPatches, 16).values.length, 4);
  assert.throws(() => computeSoaFieldPatches(soa, 0, { programFamily: 'tex-b', uv: { x: 0 } }), RangeError);
  assert.throws(() => computeSoaFieldPatches(soa, 0, { programFamily: 'tex-b', uv: 5 }), TypeError);
  // matrixLinear accepts variable-length numeric arrays (writes spill past the 4-float
  // record field into following fields when stride allows, per R5-7 oversized-patch behavior);
  // short arrays write only their words. Non-array / non-finite values still fail.
  assert.equal(patchAt(computeSoaFieldPatches(soa, 0, { matrixLinear: [1, 0] }), 16).values.length, 2);
  assert.equal(patchAt(computeSoaFieldPatches(soa, 0, { matrixLinear: [1, 0, 0, 1, 9] }), 16).values.length, 5);
  assert.throws(() => computeSoaFieldPatches(soa, 0, { matrixLinear: '1234' }), TypeError);
  assert.throws(() => computeSoaFieldPatches(soa, 0, { matrixLinear: 5 }), TypeError);
  assert.throws(() => computeSoaFieldPatches(soa, 0, { matrixLinear: [1, 0, 0, 'x'] }), RangeError);
  assert.equal(patchAt(computeSoaFieldPatches(soa, 0, { matrixLinear: [2, 0, 0, 2] }), 16).values.length, 4);
  // auxUv accepts variable-length numeric arrays bounded by stride (R5-7); oversized
  // values that exceed the tex stride still throw RangeError from the patch bounds check.
  assert.equal(patchAt(computeSoaFieldPatches(soa, 0, { programFamily: 'tex-b', auxUv: [0.5, 0.6] }), 112).values.length, 2);
  assert.throws(() => computeSoaFieldPatches(soa, 0, { programFamily: 'tex-b', auxUv: [1, 2, 3, 4, 5] }), RangeError);
  assert.throws(() => computeSoaFieldPatches(soa, 0, { programFamily: 'tex-b', auxUv: 'abcd' }), TypeError);
  assert.throws(() => computeSoaFieldPatches(soa, 0, { programFamily: 'tex-b', auxUv: [1, 2, 3, 'x'] }), RangeError);
  assert.equal(patchAt(computeSoaFieldPatches(soa, 0, { programFamily: 'tex-b', auxUv: [1, 2, 3, 4] }), 112).values.length, 4);
});

test('invariant: computeSoaFieldPatches rejects non-numeric scalar fields and validates translate fallback', () => {
  const soa = makeSoa();
  const patchAt = (patches, off) => patches.find((p) => p.byteOffset === off);
  assert.throws(() => computeSoaFieldPatches(soa, 0, { opacity: '0.5' }), rangeErrorWith('opacity'));
  assert.throws(() => computeSoaFieldPatches(soa, 0, { opacity: true }), rangeErrorWith('opacity'));
  assert.throws(() => computeSoaFieldPatches(soa, 0, { opacity: 1n }), rangeErrorWith('opacity'));
  assert.throws(() => computeSoaFieldPatches(soa, 0, { rectOffsetX: '1' }), rangeErrorWith('rectOffsetX'));
  assert.throws(() => computeSoaFieldPatches(soa, 0, { programFamily: 'tex-b', texLayer: '2' }), rangeErrorWith('texLayer'));
  assert.throws(() => computeSoaFieldPatches(soa, 0, { programFamily: 'tex-b', filterParamRow: 'x' }), rangeErrorWith('filterParamRow'));
  assert.throws(() => computeSoaFieldPatches(soa, 0, { programFamily: 'tex-b', auxU: 'x' }), rangeErrorWith('auxU'));
  // translateX/Y fallback: explicit 0 must win over a truthy-looking fallback chain,
  // and a present-but-invalid translate must throw instead of silently becoming 0.
  assert.throws(() => computeSoaFieldPatches(soa, 0, { translateX: 'bad', localRect: true }), rangeErrorWith('originX'));
  assert.throws(() => computeSoaFieldPatches(soa, 0, { translateX: null, localRect: true }), rangeErrorWith('originX'));
  // originX present-and-valid wins; translate at 0 is fine.
  const p = computeSoaFieldPatches(soa, 0, { originX: 5, originY: 6, localRect: true });
  assert.deepEqual(patchAt(p, 32).values, [5, 6]);
  // fields/contentFields must be arrays when present; a plain field object is ignored-as-absent
  // in the original but must now fail loudly instead of silently dropping patches.
  assert.throws(() => computeSoaFieldPatches(soa, 0, { fields: { source: 'w', byteOffset: 176 } }), TypeError);
  assert.throws(() => computeSoaFieldPatches(soa, 0, { contentFields: 'nope' }), TypeError);
  // Unknown field source is a RangeError.
  assert.throws(() => computeSoaFieldPatches(soa, 0, { fields: [{ source: 'bogus', byteOffset: 176 }] }), RangeError);
});

test('invariant: readKernelSoa validates options, columns and reader indices', () => {
  const src = makeSoaSource();
  assert.throws(() => readKernelSoa(src, null), TypeError);
  assert.throws(() => readKernelSoa(src, 'opts'), TypeError);
  assert.throws(() => readKernelSoa(src, 42), TypeError);
  const soa = readKernelSoa(src);
  assert.throws(() => soa.x(-1), rangeErrorWith('i'));
  assert.throws(() => soa.x(1), rangeErrorWith('i'));
  assert.throws(() => soa.x(0.5), rangeErrorWith('i'));
  assert.throws(() => soa.x('0'), rangeErrorWith('i'));
  assert.throws(() => soa.x(0n), rangeErrorWith('i'));
  assert.throws(() => soa.x(NaN), rangeErrorWith('i'));
  assert.equal(soa.x(-0), 10);
  assert.throws(() => soa.flags(1), rangeErrorWith('i'));
  assert.throws(() => soa.lineCount('0'), rangeErrorWith('i'));
  // Custom column indices must be non-negative integers within stride, or absent.
  const raw = new Float32Array(12);
  assert.throws(() => readKernelSoa({ boxCount: 1, raw, stride: 12 }, { columns: { x: 99 } }), RangeError);
  assert.throws(() => readKernelSoa({ boxCount: 1, raw, stride: 12 }, { columns: { x: NaN } }), RangeError);
  assert.throws(() => readKernelSoa({ boxCount: 1, raw, stride: 12 }, { columns: { x: -1 } }), RangeError);
  assert.throws(() => readKernelSoa({ boxCount: 1, raw, stride: 12 }, { columns: { x: 1.5 } }), RangeError);
  assert.throws(() => readKernelSoa({ boxCount: 1, raw, stride: 12 }, { columns: { x: '1' } }), RangeError);
  assert.throws(() => readKernelSoa({ boxCount: 1, raw, stride: 12 }, { columns: { x: 1n } }), RangeError);
  // A throwing columns getter becomes a RangeError.
  const srcCols = { boxCount: 1, x: [1], nodeKeys: ['a'], nodeIds: [1] };
  Object.defineProperty(srcCols, 'columns', { get() { throw new Error('boom'); } });
  assert.throws(() => readKernelSoa(srcCols), RangeError);
});

test('invariant: resolveSoaMapping validates normalizedSoa, capacity aliases, firstSlotIndex and slotCache', () => {
  const src = makeSoaSource();
  const soa = readKernelSoa(src);
  // normalizedSoa must look like a readKernelSoa result.
  assert.throws(() => resolveSoaMapping(src, null, { normalizedSoa: {} }), TypeError);
  assert.throws(() => resolveSoaMapping(src, null, { normalizedSoa: { boxCount: 1 } }), TypeError);
  assert.throws(() => resolveSoaMapping(src, null, { normalizedSoa: 'soa' }), TypeError);
  assert.throws(() => resolveSoaMapping(src, null, { normalizedSoa: 42 }), TypeError);
  // capacitySlots and poolSlotCapacity must agree when both present.
  assert.throws(() => resolveSoaMapping(src, null, { capacitySlots: 2, poolSlotCapacity: 3 }), RangeError);
  assert.throws(() => resolveSoaMapping(src, null, { capacitySlots: '2' }), RangeError);
  assert.throws(() => resolveSoaMapping(src, null, { poolSlotCapacity: 'bogus' }), RangeError);
  assert.throws(() => resolveSoaMapping(src, null, { capacitySlots: 1.5 }), RangeError);
  // null aliases mean "absent" (existing behavior preserved).
  assert.equal(resolveSoaMapping(src, null, { capacitySlots: null, poolSlotCapacity: null }).entries.length, 1);
  assert.equal(resolveSoaMapping(src, null, { capacitySlots: 2, poolSlotCapacity: 2 }).entries.length, 1);
  // firstSlotIndex beyond the search window overflows instead of scanning forever.
  const far = resolveSoaMapping(src, null, { firstSlotIndex: 2000000 });
  assert.equal(far.entries[0].overflow, true);
  assert.equal(far.entries[0].overflowReason, 'no-free-slot-in-capacity');
  // A non-Map slotCache is not silently ignored when it was explicitly provided.
  assert.throws(() => resolveSoaMapping(src, null, { slotCache: {} }), TypeError);
  assert.throws(() => resolveSoaMapping(src, null, { slotCache: 'cache' }), TypeError);
  assert.throws(() => resolveSoaMapping(src, null, { slotCache: 42 }), TypeError);
  // Cached values that are not valid in-bounds slots are discarded, not trusted.
  const cache = new Map([['a', 'bogus']]);
  const r = resolveSoaMapping(src, null, { slotCache: cache });
  assert.equal(r.entries[0].slotIndexInPool, 0);
  assert.equal(cache.get('a'), 0);
});

test('invariant: resolveSoaMapping does not mutate caller defaultSpec or specs', () => {
  const src = makeSoaSource();
  const defaultSpec = { programFamily: 'vec-a', primKind: 'rect' };
  const spec = { instanceSlot: 3, colorRgba: [1, 0, 0, 1] };
  const before = JSON.stringify({ defaultSpec, spec });
  const r = resolveSoaMapping(src, { a: spec }, { defaultSpec });
  assert.equal(JSON.stringify({ defaultSpec, spec }), before);
  assert.equal(r.entries[0].slotIndexInPool, 3);
  // Mutating the returned entry spec must not write back into the caller's spec object
  // when a defaultSpec merge happened (mergedSpec is a fresh object).
  r.entries[0].spec.instanceSlot = 99;
  assert.equal(spec.instanceSlot, 3);
});

test('invariant: buildPoolByteRangesFromSlotRanges validates its input map and options', () => {
  assert.throws(() => buildPoolByteRangesFromSlotRanges(null), TypeError);
  assert.throws(() => buildPoolByteRangesFromSlotRanges(42), TypeError);
  assert.throws(() => buildPoolByteRangesFromSlotRanges('map'), TypeError);
  assert.throws(() => buildPoolByteRangesFromSlotRanges(new Map([[0, [[0, 4]]]]), null), TypeError);
  assert.throws(() => buildPoolByteRangesFromSlotRanges(new Map([[0, [[0, 4]]]]), 'opts'), TypeError);
  // Slot keys must be non-negative integers.
  assert.throws(() => buildPoolByteRangesFromSlotRanges(new Map([[-1, [[0, 4]]]])), RangeError);
  assert.throws(() => buildPoolByteRangesFromSlotRanges(new Map([[1.5, [[0, 4]]]])), RangeError);
  assert.throws(() => buildPoolByteRangesFromSlotRanges(new Map([[NaN, [[0, 4]]]])), RangeError);
  assert.throws(() => buildPoolByteRangesFromSlotRanges(new Map([['0', [[0, 4]]]])), RangeError);
  // Ranges must be iterable pairs of non-negative integers with start <= end.
  assert.throws(() => buildPoolByteRangesFromSlotRanges(new Map([[0, 5]])), TypeError);
  assert.throws(() => buildPoolByteRangesFromSlotRanges(new Map([[0, [5]]])), TypeError);
  assert.throws(() => buildPoolByteRangesFromSlotRanges(new Map([[0, [[8, 4]]]])), RangeError);
  assert.throws(() => buildPoolByteRangesFromSlotRanges(new Map([[0, [[0.5, 4]]]])), RangeError);
  assert.throws(() => buildPoolByteRangesFromSlotRanges(new Map([[0, [[-1, 4]]]])), RangeError);
  assert.throws(() => buildPoolByteRangesFromSlotRanges(new Map([[0, [[0, 4n]]]])), RangeError);
  // Empty ranges are dropped, valid ranges still align/merge.
  assert.deepEqual(buildPoolByteRangesFromSlotRanges(new Map([[0, [[4, 4]]]])), []);
  assert.deepEqual(buildPoolByteRangesFromSlotRanges(new Map([[0, [[0, 4]]]])), [[0, 4]]);
  assert.deepEqual(buildPoolByteRangesFromSlotRanges(new Map()), []);
});

test('invariant: writeSoaBoxesToInstancePool validates overflowPolicy, capacity aliases and pool views', () => {
  const src = makeSoaSource();
  assert.throws(() => writeSoaBoxesToInstancePool(src, null, { overflowPolicy: '' }), RangeError);
  assert.throws(() => writeSoaBoxesToInstancePool(src, null, { overflowPolicy: null }), RangeError);
  assert.throws(() => writeSoaBoxesToInstancePool(src, null, { overflowPolicy: 42 }), RangeError);
  assert.throws(() => writeSoaBoxesToInstancePool(src, null, { overflowPolicy: 'GROW' }), RangeError);
  assert.equal(writeSoaBoxesToInstancePool(src, null, { overflowPolicy: 'grow' }).overflowPolicy, 'grow');
  assert.equal(writeSoaBoxesToInstancePool(src, null, {}).overflowPolicy, 'count');
  // capacitySlots vs poolSlotCapacity disagreement is an error, matching resolveSoaMapping.
  assert.throws(() => writeSoaBoxesToInstancePool(src, null, { capacitySlots: 2, poolSlotCapacity: 3 }), RangeError);
  // A pool too small to hold even one slot derives capacity 0 and writes nothing;
  // the mapped entry is skipped by the capacity bound rather than written out of bounds.
  const tinyPool = new Float32Array(2);
  const tiny = writeSoaBoxesToInstancePool(src, null, { poolF32: tinyPool });
  assert.equal(tiny.capacitySlots, 0);
  assert.equal(tiny.writtenBoxes, 0);
  assert.equal(tiny.poolF32.length, 2);
  // Misaligned poolBytes views fail with a module RangeError, not a host TypeError.
  const misaligned = new Uint8Array(new ArrayBuffer(258), 1, 256);
  assert.throws(() => writeSoaBoxesToInstancePool(src, null, { poolBytes: misaligned }), RangeError);
  // DataView poolBytes is accepted as a byte view.
  const dv = writeSoaBoxesToInstancePool(src, null, { poolBytes: new DataView(new ArrayBuffer(256)), capacitySlots: 1 });
  assert.equal(dv.capacitySlots, 1);
});
