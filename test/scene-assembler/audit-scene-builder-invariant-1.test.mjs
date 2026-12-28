import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSceneBuilder,
  createNumericClipInterner,
  canonicalClipEntryNumbers,
  normalizeColorValue,
  normalizeColorAlpha,
  normalizeProgressValue,
  packRadiiFlat,
  valuesEqual,
} from '../../src/scene-assembler/scene-builder.mjs';

function mkBuilder() {
  const b = createSceneBuilder();
  b.registerTemplateDrawItems('t', [{ localRect: [0, 0, 100, 10], programFamily: 'vec-a' }]);
  b.addComponent({ componentId: 'c', templateId: 't', originX: 3, originY: 4 });
  b.commitFrame([0, 0, 800, 600]);
  return b;
}

test('invariant: numeric coercion rejects BigInt/boolean without invoking hostile coercions', () => {
  for (const bad of [[10n, 0, 0], [true, 0, 0], { r: 10n, g: 0, b: 0 }]) {
    assert.throws(() => normalizeColorValue(bad), RangeError);
  }
  assert.throws(() => normalizeProgressValue(5n), RangeError);
  assert.throws(() => normalizeProgressValue(true), RangeError);
  assert.throws(() => canonicalClipEntryNumbers({ rect: [10n, 0, 10, 10] }), RangeError);
  assert.throws(() => canonicalClipEntryNumbers({ rect: [0, 0, 10, 10], world: [1n, 0, 0, 1, 0, 0] }), RangeError);
  assert.throws(() => packRadiiFlat([10n, 1]), TypeError);
  assert.throws(() => packRadiiFlat([true, 1]), TypeError);

  let valueOfCalls = 0;
  const hostile = {
    valueOf() { valueOfCalls += 1; return 0.5; },
  };
  assert.throws(() => normalizeProgressValue(hostile), RangeError);
  assert.equal(valueOfCalls, 0, 'progress must not invoke object valueOf');
  const hostilePrim = {
    [Symbol.toPrimitive]() { throw new Error('boom'); },
  };
  assert.throws(() => canonicalClipEntryNumbers({ rect: [hostilePrim, 0, 10, 10] }), RangeError);
  assert.equal(normalizeColorAlpha(hostilePrim), null);
});

test('invariant: invalid hex and prototype-adjacent named colors fail as RangeError', () => {
  for (const bad of ['#gggggg', '#ggg', '#12xx', '#12345g', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty']) {
    assert.throws(() => normalizeColorValue(bad), RangeError, bad);
    assert.equal(normalizeColorAlpha(bad), null, bad);
  }
  assert.deepEqual(normalizeColorValue('#ff0000'), [1, 0, 0, 1]);
  assert.deepEqual(normalizeColorValue('#f008'), [1, 0, 0, 0x88 / 255]);
});

test('invariant: named-color lookup uses own properties only', () => {
  // Inherited Object.prototype members must not be mistaken for named colors:
  // before hardening these leaked a raw TypeError from `.slice` on a function.
  assert.throws(() => normalizeColorValue('constructor'), RangeError);
  assert.deepEqual(normalizeColorValue('red'), [1, 0, 0, 1]);
});

test('invariant: canonical translate is finite-checked and overflow is rejected', () => {
  assert.throws(() => canonicalClipEntryNumbers({ rect: [0, 0, 10, 10] }, NaN, 0), RangeError);
  assert.throws(() => canonicalClipEntryNumbers({ rect: [0, 0, 10, 10] }, Infinity, 0), RangeError);
  assert.throws(() => canonicalClipEntryNumbers({ rect: [0, 0, 10, 10] }, 10n, 0), RangeError);
  assert.throws(() => canonicalClipEntryNumbers({ rect: [1e308, 0, 10, 10] }, 1e308, 0), RangeError);
  const ok = canonicalClipEntryNumbers({ rect: [0, 0, 10, 10] }, '5', 0);
  assert.equal(ok[3], 15);
});

test('invariant: cyclic clipPath and slot values terminate deterministically', () => {
  const cyclic = {};
  cyclic.self = cyclic;
  const nums = canonicalClipEntryNumbers({ rect: [0, 0, 10, 10], clipPath: cyclic });
  assert.ok(nums instanceof Float64Array);
  assert.equal(canonicalClipEntryNumbers({ rect: [0, 0, 10, 10], clipPath: cyclic })[19], nums[19]);

  const b = mkBuilder();
  const v = { x: 1 };
  v.self = v;
  assert.equal(b.updateSlot('c', 's', v).changed, true);
  const v2 = { x: 1 };
  v2.self = v2;
  assert.equal(b.updateSlot('c', 's', v2).changed, false, 'isomorphic cyclic value is a no-op');
  const v3 = { x: 2 };
  v3.self = v3;
  assert.equal(b.updateSlot('c', 's', v3).changed, true);
});

test('invariant: valuesEqual is cycle-aware and never throws on hostile reads', () => {
  const a = { x: 1 };
  a.self = a;
  const b = { x: 1 };
  b.self = b;
  assert.equal(valuesEqual(a, b), true);
  const c = { x: 2 };
  c.self = c;
  assert.equal(valuesEqual(a, c), false);
  const arrA = [];
  arrA.push(arrA);
  const arrB = [];
  arrB.push(arrB);
  assert.equal(valuesEqual(arrA, arrB), true);

  const throwingProxy = new Proxy({}, {
    ownKeys() { throw new Error('K'); },
    get() { throw new Error('P'); },
  });
  assert.equal(valuesEqual(throwingProxy, {}), false);
  const getterObj = {};
  Object.defineProperty(getterObj, 'x', {
    enumerable: true,
    get() { throw new Error('G'); },
  });
  assert.equal(valuesEqual(getterObj, { x: 1 }), false);
  assert.equal(valuesEqual(NaN, NaN), true);
  assert.equal(valuesEqual(-0, 0), true);
});

test('invariant: __proto__ keys clone as own data and never pollute Object.prototype', () => {
  const b = mkBuilder();
  const payload = JSON.parse('{"__proto__":{"pollutedInvariant1":"yes"},"a":1}');
  b.updateSlot('c', 's', payload);
  assert.equal({}.pollutedInvariant1, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call({}. pollutedInvariant1 ?? {}, 'x'), false);
  const again = JSON.parse('{"__proto__":{"pollutedInvariant1":"yes"},"a":1}');
  assert.equal(b.updateSlot('c', 's', again).changed, false, 'cloned __proto__ key round-trips as own data');

  const b2 = createSceneBuilder();
  b2.registerTemplateDrawItems('t', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  const entry = { rect: [0, 0, 50, 50] };
  entry.self = entry;
  b2.addComponent({ componentId: 'c', templateId: 't', parentClipChain: [entry] });
  assert.equal(b2.commitFrame([0, 0, 100, 100]).items.length, 1, 'cyclic clip entry clones without stack overflow');
});

test('invariant: internNumericChain validates finiteness, canonicalizes -0, rejects non-arrays', () => {
  const interner = createNumericClipInterner();
  assert.throws(() => interner.internNumericChain([[NaN]]), RangeError);
  assert.throws(() => interner.internNumericChain([[Infinity]]), RangeError);
  assert.throws(() => interner.internNumericChain([[10n]]), RangeError);
  assert.throws(() => interner.internNumericChain(5), TypeError);
  assert.throws(() => interner.internNumericChain('ab'), TypeError);
  assert.equal(interner.internNumericChain(null), 0);
  assert.equal(interner.internNumericChain(undefined), 0);
  assert.equal(interner.shapeCount, 0, 'rejected numeric chains allocate no shapes');

  const a = interner.internNumericChain([[-0, 1]]);
  const c = interner.internNumericChain([[0, 1]]);
  assert.equal(a, c, '-0 and 0 canonicalize to the same shape');
  assert.equal(interner.shapeCount, 1);
  assert.ok(Object.is(interner.getNumbers(a)[0], 0));
  assert.equal(Object.is(interner.getNumbers(a)[0], -0), false);
});

test('invariant: internClipSet/lookup require real array-likes', () => {
  const interner = createNumericClipInterner();
  assert.throws(() => interner.internClipSet('abc'), TypeError);
  assert.throws(() => interner.lookup('abc'), TypeError);
  assert.throws(() => interner.internClipSet({ length: 1, 0: { rect: [0, 0, 10, 10] } }), TypeError);
  assert.equal(interner.internClipSet([]), 0);
  assert.equal(interner.lookup([]), 0);
  assert.equal(interner.lookup(null), 0);
  const id = interner.internClipSet([{ rect: [0, 0, 10, 10] }]);
  assert.equal(interner.lookup([{ rect: [0, 0, 10, 10] }]), id);
});

test('invariant: builder rejects null/custom-broken clipInterner at construction', () => {
  assert.throws(() => createSceneBuilder({ clipInterner: null }), TypeError);
  assert.throws(() => createSceneBuilder({ clipInterner: false }), TypeError);
  assert.throws(() => createSceneBuilder({ clipInterner: {} }), TypeError);
  const hostile = {};
  Object.defineProperty(hostile, 'internClipSet', {
    get() { throw new Error('I'); },
  });
  assert.throws(() => createSceneBuilder({ clipInterner: hostile }), TypeError);
  const b = createSceneBuilder({ clipInterner: createNumericClipInterner() });
  b.registerTemplateDrawItems('t', [{ localRect: [0, 0, 10, 10] }]);
  b.addComponent({ componentId: 'c', templateId: 't', parentClipChain: [{ rect: [0, 0, 50, 50] }] });
  assert.equal(b.commitFrame([0, 0, 100, 100]).items.length, 1);
});

test('invariant: cullMargin is validated at builder construction', () => {
  assert.throws(() => createSceneBuilder({ cullMargin: -5 }), RangeError);
  assert.throws(() => createSceneBuilder({ cullMargin: '5' }), RangeError);
  assert.throws(() => createSceneBuilder({ cullMargin: NaN }), RangeError);
  assert.throws(() => createSceneBuilder({ cullMargin: 5n }), RangeError);
  const b = createSceneBuilder({ cullMargin: 12 });
  assert.equal(b.cullMargin, 12);
  assert.equal(createSceneBuilder().cullMargin, 0);
  assert.equal(createSceneBuilder({ cullMargin: null }).cullMargin, 0);
});

test('invariant: getInstanceBytes bounds-checks slot identity', () => {
  const b = mkBuilder();
  const slot = b.getInstanceSlot('c');
  assert.equal(b.getInstanceBytes(slot).length, 208);
  assert.throws(() => b.getInstanceBytes(-1), RangeError);
  assert.throws(() => b.getInstanceBytes(999), RangeError);
  assert.throws(() => b.getInstanceBytes(0.5), RangeError);
  assert.throws(() => b.getInstanceBytes(0n), RangeError);
  assert.throws(() => b.getInstanceBytes('0'), RangeError);
  assert.throws(() => b.getInstanceBytes(NaN), RangeError);

  const offset = createSceneBuilder({ firstSlotId: 10 });
  offset.registerTemplateDrawItems('t', [{ localRect: [0, 0, 10, 10] }]);
  offset.addComponent({ componentId: 'c', templateId: 't' });
  offset.commitFrame([0, 0, 100, 100]);
  assert.equal(offset.getInstanceBytes(10).length, 208);
  assert.throws(() => offset.getInstanceBytes(0), RangeError);
});

test('invariant: -0 component ids canonicalize to 0', () => {
  const b = createSceneBuilder();
  b.registerTemplateDrawItems('t', [{ localRect: [0, 0, 10, 10] }]);
  b.addComponent({ componentId: -0, templateId: 't' });
  const info = b.getComponentInfo(0);
  assert.ok(info !== null);
  assert.equal(Object.is(info.componentId, -0), false);
  assert.throws(() => b.addComponent({ componentId: 0, templateId: 't' }), /duplicate componentId/);
});

test('invariant: valid documented behaviors are preserved', () => {
  assert.deepEqual(packRadiiFlat([4, 2]), [4, 2, 4, 2, 4, 2, 4, 2]);
  assert.deepEqual(packRadiiFlat(['4', '2']), [4, 2, 4, 2, 4, 2, 4, 2]);
  assert.deepEqual(normalizeColorValue([255, 0, 0]), [255, 0, 0, 1]);
  assert.deepEqual(normalizeColorValue(['255', '0', '0']), [255, 0, 0, 1]);
  assert.equal(normalizeProgressValue('50%'), 0.5);
  assert.equal(normalizeProgressValue(2), 1);
  assert.equal(normalizeProgressValue(-1), 0);
  const interner = createNumericClipInterner();
  const a = interner.internClipSet([{ rect: [0, 0, 10, 10], radii: 4 }]);
  const c = interner.internClipSet([{ rect: [0, 0, 10, 10], radii: [4, 4, 4, 4, 4, 4, 4, 4] }]);
  assert.equal(a, c);
});
