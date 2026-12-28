import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTemplatePackage,
  openTemplatePackage,
  packDefaultFields,
} from '../../src/ir-loader/index.mjs';

test('top-level and per-template inputs are mutually exclusive (no silent drop)', () => {
  assert.throws(() => buildTemplatePackage({
    templates: [{ templateKeyU32: 1, slots: [{ name: 'nested' }], defaultBytes: { f32: [1] } }],
    slots: [{ name: 'global' }],
  }), /either per-template slots or top-level slots/i);

  assert.throws(() => buildTemplatePackage({
    templates: [{ templateKeyU32: 1, states: [{ stateId: 3, patches: [[0, 'f32', 1]] }], defaultBytes: { f32: [1] } }],
    states: [{ stateId: 9, patches: [[0, 'f32', 2]] }],
  }), /either per-template states\/statePatches or top-level/i);

  assert.throws(() => buildTemplatePackage({
    templates: [{ templateKeyU32: 1, nodes: [[4294967295, 0, 0, 0, 0, 0, 0, 0]] }],
    nodes: [[4294967295, 0, 0, 0, 0, 0, 0, 0]],
  }), /either per-template nodes or top-level nodes/i);
});

test('non-iterable slot lists and bare-string strings input fail closed', () => {
  assert.throws(() => buildTemplatePackage({
    templates: [{ templateKeyU32: 1, slotCount: 0 }],
    slots: 5,
  }), /slots: expected array or iterable/i);

  assert.throws(() => buildTemplatePackage({
    templates: [{ templateKeyU32: 1, slots: 5, defaultBytes: { f32: [1] } }],
  }), /templates\[0\]\.slots: expected array or iterable/i);

  assert.throws(() => buildTemplatePackage({
    strings: 'abc',
    templates: [{ templateKeyU32: 1 }],
  }), /strings must be an array or iterable/i);

  assert.throws(() => buildTemplatePackage({
    templates: [{ templateKeyU32: 1, nodes: 'x' }],
  }), /per-template nodes must be an array or iterable/i);
});

test('template ranges are bounds-checked at build time', () => {
  assert.throws(() => buildTemplatePackage({
    templates: [{ templateKeyU32: 1, firstSlotIndex: 0, slotCount: 5 }, { templateKeyU32: 2 }],
    slots: [{ name: 'only' }],
  }), /templates\[0\]\.slot range \[0, 5\) exceeds count 1/i);

  assert.throws(() => buildTemplatePackage({
    templates: [{ templateKeyU32: 1, statePatchStart: 0, statePatchCount: 9 }],
    states: [{ stateId: 1, patches: [[0, 'f32', 1]] }],
    defaultF32: [1],
  }), /templates\[0\]\.statePatch range \[0, 9\) exceeds count 1/i);

  assert.throws(() => buildTemplatePackage({
    templates: [{ templateKeyU32: 1, firstNodeIndex: 0, nodeCount: 9 }],
    nodes: [{ tagStrIdx: 0 }],
  }), /templates\[0\]\.node range \[0, 9\) exceeds count 1/i);
});

test('nested slotCount / nodeCount must match the nested list length', () => {
  assert.throws(() => buildTemplatePackage({
    templates: [{ templateKeyU32: 1, slotCount: 2, slots: [{ name: 'a' }], defaultBytes: { f32: [1] } }],
  }), /slotCount 2 does not match nested slots length 1/i);

  assert.throws(() => buildTemplatePackage({
    templates: [{ templateKeyU32: 1, nodeCount: 2, nodes: [[4294967295, 0, 0, 0, 0, 0, 0, 0]] }],
  }), /nodeCount 2 does not match nested nodes length 1/i);
});

test('non-finite f32 defaults are rejected in every input form', () => {
  assert.throws(() => packDefaultFields({ f32: [Infinity] }), /finite/i);
  assert.throws(() => packDefaultFields({ f32: [-Infinity] }), /finite/i);
  assert.throws(() => packDefaultFields({ f32: [1e300] }), /overflow|finite/i);
  assert.throws(() => packDefaultFields({ f32: Float32Array.of(Infinity) }), /finite/i);
  assert.throws(() => packDefaultFields({ f32: Float64Array.of(Infinity) }), /finite/i);
  assert.throws(() => packDefaultFields({ f32: Float64Array.of(1e300) }), /finite|overflow/i);
  assert.throws(() => packDefaultFields({ u32: [Infinity] }), /out of range/i);
  assert.throws(() => packDefaultFields({ u8: [NaN] }), /NaN/i);
});

test('cross-type typed-array defaults are normalized by value, not bytes', () => {
  assert.deepEqual(Array.from(packDefaultFields({ f32: new Uint32Array([0x3f800000]) }).f32), [1065353216]);
  assert.deepEqual(Array.from(packDefaultFields({ u16: new Uint8Array([1, 2, 3, 4]) }).u16), [1, 2, 3, 4]);
  assert.deepEqual(Array.from(packDefaultFields({ u8: new Uint16Array([1, 255]) }).u8), [1, 255]);
  assert.deepEqual(Array.from(packDefaultFields({ u32: new Uint8Array([9]) }).u32), [9]);
  assert.deepEqual(Array.from(packDefaultFields({ f32: new Float64Array([1.5, -2.25]) }).f32), [1.5, -2.25]);
});

test('envBind accepts raw byte views and copies them', () => {
  const fromU8 = buildTemplatePackage({ templates: [{ templateKeyU32: 1 }], envBind: new Uint8Array(32) });
  assert.ok(fromU8.length > 0);
  const fromAB = buildTemplatePackage({ templates: [{ templateKeyU32: 1 }], envBind: new ArrayBuffer(32) });
  assert.ok(fromAB.length > 0);
  const fromU8x = buildTemplatePackage({ templates: [{ templateKeyU32: 1 }], envBind: new Uint8Array(32).fill(7) });
  const fromU32x = buildTemplatePackage({ templates: [{ templateKeyU32: 1 }], envBind: new Uint32Array(8).fill(0x07070707) });
  assert.deepEqual(fromU8x, fromU32x);
});

test('string index fields are bounds-checked and null means omitted', () => {
  assert.throws(() => buildTemplatePackage({
    strings: ['only'],
    templates: [{ templateKeyU32: 1, templateSourceStrIdx: 9 }],
  }), /templateSourceStrIdx 9 out of range/i);

  assert.throws(() => buildTemplatePackage({
    strings: ['only'],
    templates: [{ templateKeyU32: 1, variantKeyStrIdx: 9 }],
  }), /variantKeyStrIdx 9 out of range/i);

  const ok = buildTemplatePackage({
    templates: [{ templateKeyU32: 1, variantKeyStrIdx: null }],
  });
  assert.equal(openTemplatePackage(ok).variantKey, null);
});

test('array templates, null options and boolean templateId fail closed', () => {
  assert.throws(() => buildTemplatePackage({ templates: [[]] }), /template must be an object/i);
  assert.throws(() => buildTemplatePackage({}, 5), /options must be an object/i);
  assert.throws(() => buildTemplatePackage({ templates: [{ templateId: true }] }), /templateId.*u32/i);
  assert.doesNotThrow(() => buildTemplatePackage({}, null));
});

test('variantOfTemplateId must be a row index inside the package', () => {
  assert.throws(() => buildTemplatePackage({
    templates: [{ templateKeyU32: 1, variantOf: 7 }],
  }), /variantOfTemplateId 7 out of range/i);
});

test('cross-type integer defaults reject out-of-range values instead of wrapping', () => {
  assert.throws(() => packDefaultFields({ u8: new Uint16Array([300]) }), /out of range/i);
  assert.throws(() => packDefaultFields({ u8: new Float64Array([300]) }), /out of range/i);
  assert.throws(() => packDefaultFields({ u8: new Float64Array([-1]) }), /out of range/i);
  assert.throws(() => packDefaultFields({ u8: new Float64Array([1.5]) }), /out of range/i);
  assert.throws(() => packDefaultFields({ u8: new Float64Array([Infinity]) }), /out of range/i);

  assert.throws(() => packDefaultFields({ u16: new Float64Array([70000]) }), /out of range/i);
  assert.throws(() => packDefaultFields({ u16: new Uint32Array([70000]) }), /out of range/i);
  assert.throws(() => packDefaultFields({ u16: new Float64Array([-1]) }), /out of range/i);
  assert.throws(() => packDefaultFields({ u16: new Float64Array([1.5]) }), /out of range/i);
  assert.throws(() => packDefaultFields({ u16: new Float64Array([Infinity]) }), /out of range/i);

  assert.throws(() => packDefaultFields({ u32: new Float64Array([-1]) }), /out of range/i);
  assert.throws(() => packDefaultFields({ u32: new Float64Array([Infinity]) }), /out of range/i);
  assert.throws(() => packDefaultFields({ u32: new Float64Array([1.5]) }), /out of range/i);
  assert.throws(() => packDefaultFields({ u32: new Float64Array([4294967296]) }), /out of range/i);

  assert.deepEqual(Array.from(packDefaultFields({ u8: new Uint16Array([255]) }).u8), [255]);
  assert.deepEqual(Array.from(packDefaultFields({ u16: new Float64Array([65535]) }).u16), [65535]);
  assert.deepEqual(Array.from(packDefaultFields({ u32: new Float64Array([4294967295]) }).u32), [4294967295]);
});

test('per-template Set nodes conflict with top-level nodes', () => {
  assert.throws(() => buildTemplatePackage({
    templates: [{ templateKeyU32: 1, nodes: new Set([[4294967295, 0, 0, 0, 0, 0, 0, 0]]) }],
    nodes: [[4294967295, 0, 0, 0, 0, 0, 0, 0]],
  }), /either per-template nodes or top-level nodes/i);

  const ok = buildTemplatePackage({
    templates: [{ templateKeyU32: 1, nodes: new Set([[4294967295, 0, 0, 0, 0, 0, 0, 0]]) }],
  });
  assert.ok(ok.length > 0);
});

test('null slot sub-fields fall back to documented defaults', () => {
  const b = buildTemplatePackage({
    templates: [{ templateKeyU32: 1, defaultBytes: { f32: [1] } }],
    slots: [{
      name: null,
      capacity: null,
      targetType: null,
      byteOffset: null,
      slotFlags: null,
    }],
  });
  const slot = openTemplatePackage(b).slots[0];
  assert.equal(slot.capacity, 1);
  assert.equal(slot.byteOffset, 0);
});
