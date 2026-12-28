import test from 'node:test';
import assert from 'node:assert/strict';
import * as F from '../../src/ir-loader/format.mjs';
import { SECTION_TYPES as COMPILER_SECTION_TYPES } from '../../tools/compiler/compile-templates.mjs';

test('SECTION_TYPES covers every SEC_* constant exactly once and matches the compiler mirror', () => {
  const secEntries = Object.entries(F).filter(([k, v]) => k.startsWith('SEC_') && typeof v === 'number');
  assert.ok(secEntries.length >= 24, `expected at least 24 SEC_* constants, got ${secEntries.length}`);
  const values = secEntries.map(([, v]) => v);
  assert.equal(new Set(values).size, values.length, 'SEC_* values must be unique');
  for (const [key, value] of secEntries) {
    assert.equal(F.SECTION_TYPES[key], value, `SECTION_TYPES.${key} must equal ${key}`);
  }
  assert.deepEqual(
    Object.keys(F.SECTION_TYPES).sort(),
    Object.keys(COMPILER_SECTION_TYPES).sort(),
    'format SECTION_TYPES keys must match compiler SECTION_TYPES keys',
  );
  for (const [key, value] of Object.entries(COMPILER_SECTION_TYPES)) {
    assert.equal(F.SECTION_TYPES[key], value, `SECTION_TYPES.${key} must match compiler value`);
  }
  // Previously omitted frozen-spec sections:
  assert.equal(F.SECTION_TYPES.SEC_STATE_PATCH_VALUES, 0x0009);
  assert.equal(F.SECTION_TYPES.SEC_VAR_INDEX_DIR, 0x000a);
  assert.equal(F.SECTION_TYPES.SEC_VAR_INDEX_FANOUT, 0x000b);
  assert.equal(F.SECTION_TYPES.SEC_PROP_MAP, 0x000c);
  assert.equal(F.SECTION_TYPES.SEC_MEDIA_VARIANTS, 0x000d);
  assert.equal(F.SECTION_TYPES.SEC_MEDIA_VARIANT_ITEMS, 0x000e);
  assert.equal(F.SECTION_TYPES.SEC_LK2_TEMPLATES, 0x0011);
  assert.equal(F.SECTION_TYPES.SEC_LK2_FRAME_DIR, 0x0012);
  assert.equal(F.SECTION_TYPES.SEC_LK2_VARINT5_SLOTS, 0x0013);
  assert.ok(Object.isFrozen(F.SECTION_TYPES));
});

test('normalize helpers reject Object.prototype keys instead of leaking inherited values', () => {
  const inherited = ['__proto__', 'constructor', 'prototype', 'hasOwnProperty', 'valueOf', 'isPrototypeOf', 'propertyIsEnumerable', 'toString', 'toLocaleString'];
  for (const key of inherited) {
    assert.equal(F.normalizeSlotKind(key), null, `normalizeSlotKind(${JSON.stringify(key)})`);
    assert.equal(F.normalizeTargetTypeCode(key), null, `normalizeTargetTypeCode(${JSON.stringify(key)})`);
    assert.equal(F.normalizePatchValueType(key), null, `normalizePatchValueType(${JSON.stringify(key)})`);
  }
  // Inherited keys on the frozen PATCH_VALUE_SPEC table must not pass as codes either.
  assert.equal(F.normalizePatchValueType('constructor'), null);
  assert.equal(F.normalizePatchValueType('__proto__'), null);
});

test('normalize helpers still accept every documented valid name and code', () => {
  assert.equal(F.normalizeSlotKind('text'), 1);
  assert.equal(F.normalizeSlotKind('TEXT'), 1);
  assert.equal(F.normalizeSlotKind('Visibility'), 5);
  assert.equal(F.normalizeSlotKind(3), 3);
  assert.equal(F.normalizeTargetTypeCode('f32'), 1);
  assert.equal(F.normalizeTargetTypeCode('U16'), 4);
  assert.equal(F.normalizeTargetTypeCode(5), 5);
  assert.equal(F.normalizePatchValueType('float32'), 1);
  assert.equal(F.normalizePatchValueType('uint32'), 2);
  assert.equal(F.normalizePatchValueType('int32'), 3);
  assert.equal(F.normalizePatchValueType('uint16'), 4);
  assert.equal(F.normalizePatchValueType('uint8'), 5);
  assert.equal(F.normalizePatchValueType('byte'), 5);
  assert.equal(F.normalizePatchValueType('int16'), 6);
  assert.equal(F.normalizePatchValueType('I16'), 6);
});

test('normalize helpers reject non-integer, padded, and wrong-type inputs without throwing', () => {
  const badNumbers = [1.5, -1.5, NaN, Infinity, -Infinity, 0, -0, 7, 99];
  for (const n of badNumbers) {
    assert.equal(F.normalizePatchValueType(n), null, `patch ${n}`);
    assert.equal(F.normalizeSlotKind(n), null, `slotKind ${n}`);
    assert.equal(F.normalizeTargetTypeCode(n), null, `target ${n}`);
  }
  // Codes outside the slot-target subset stay rejected there even though they are valid patch types.
  assert.equal(F.normalizePatchValueType(3), 3);
  assert.equal(F.normalizePatchValueType(6), 6);
  assert.equal(F.normalizeTargetTypeCode(3), null);
  assert.equal(F.normalizeTargetTypeCode(6), null);
  for (const s of ['', ' f32', 'f32 ', ' f32 ', '1', '0x1', 'f64', 'double', 'long', 'text1']) {
    assert.equal(F.normalizePatchValueType(s), null, `patch ${JSON.stringify(s)}`);
    assert.equal(F.normalizeSlotKind(s), null, `slotKind ${JSON.stringify(s)}`);
    assert.equal(F.normalizeTargetTypeCode(s), null, `target ${JSON.stringify(s)}`);
  }
  for (const v of [null, undefined, true, false, {}, [], [1], Symbol('f32')]) {
    assert.equal(F.normalizePatchValueType(v), null);
    assert.equal(F.normalizeSlotKind(v), null);
    assert.equal(F.normalizeTargetTypeCode(v), null);
  }
});

test('assertU32Value enforces the exact u32 range and normalizes -0 to +0', () => {
  assert.equal(F.assertU32Value(0, 'v'), 0);
  assert.equal(F.assertU32Value(0xffffffff, 'v'), 0xffffffff);
  assert.ok(Object.is(F.assertU32Value(-0, 'v'), 0), '-0 must normalize to +0');
  for (const bad of [-1, 0x100000000, 1.5, NaN, Infinity, -Infinity, '1', null, undefined, true, 1n]) {
    assert.throws(() => F.assertU32Value(bad, 'v'), RangeError, `assertU32Value(${String(bad)})`);
  }
});

test('float32ToBits/bitsToFloat32 round-trip exactly and canonicalize NaN', () => {
  const values = [0, -0, 1, -1, 1.5, -2.75, 3.4028235e38, 1e-45, Infinity, -Infinity, Math.fround(0.1)];
  for (const v of values) {
    const bits = F.float32ToBits(v);
    assert.ok(Number.isInteger(bits) && bits >= 0 && bits <= 0xffffffff, `bits for ${v}`);
    assert.equal(F.float32ToBits(F.bitsToFloat32(bits)), bits, `round-trip bits for ${v}`);
  }
  assert.equal(F.float32ToBits(1), 0x3f800000);
  assert.equal(F.float32ToBits(-0), 0x80000000);
  assert.ok(Object.is(F.bitsToFloat32(0x80000000), -0));
  assert.equal(F.float32ToBits(NaN), 0x7fc00000, 'NaN must encode to the canonical quiet NaN bits');
  assert.ok(Number.isNaN(F.bitsToFloat32(0x7fc00000)));
  assert.ok(Number.isNaN(F.bitsToFloat32(0xffc00000)));
  assert.ok(Number.isNaN(F.bitsToFloat32(0x7f800001)), 'signaling NaN payload decodes to NaN');
  // Sequential interleaved calls must not leak scratch state between conversions.
  const a = F.float32ToBits(2);
  const b = F.bitsToFloat32(a);
  const c = F.float32ToBits(3);
  assert.equal(b, 2);
  assert.equal(F.bitsToFloat32(c), 3);
  assert.equal(F.float32ToBits(b), a);
});

test('float32ToBits and bitsToFloat32 reject wrong-type and out-of-u32 inputs instead of coercing', () => {
  for (const bad of ['1', null, undefined, true, {}, [], 1n]) {
    assert.throws(() => F.float32ToBits(bad), TypeError, `float32ToBits(${String(bad)})`);
  }
  for (const bad of [-1, 0x100000000, 1.5, NaN, Infinity, '1065353216', null, undefined, true]) {
    assert.throws(() => F.bitsToFloat32(bad), RangeError, `bitsToFloat32(${String(bad)})`);
  }
});

test('fnv1a32Text matches pinned UTF-16LE FNV-1a vectors and rejects non-strings', () => {
  assert.equal(F.fnv1a32Text(''), 0x811c9dc5);
  assert.equal(F.fnv1a32Text('a'), 0x2b24d044);
  assert.equal(F.fnv1a32Text('card:hand'), F.fnv1a32Text('card:hand'));
  assert.notEqual(F.fnv1a32Text('card:hand'), F.fnv1a32Text('card:han'));
  assert.notEqual(F.fnv1a32Text('ab'), F.fnv1a32Text('ba'));
  for (const bad of [1, null, undefined, {}, [], true]) {
    assert.throws(() => F.fnv1a32Text(bad), TypeError);
  }
});

test('record strides and field-offset maps stay internally consistent', () => {
  const pairs = [
    [F.TEMPLATE_STRIDE, F.TEMPLATE_U32_FIELDS, F.TEMPLATE_FIELDS],
    [F.NODE_STRIDE, F.NODE_U32_FIELDS, null],
    [F.SLOT_STRIDE, F.SLOT_U32_FIELDS, F.SLOT_FIELDS],
    [F.DRAW_PLAN_STRIDE, F.DRAW_PLAN_U32_FIELDS, null],
    [F.STATE_PATCH_DIR_STRIDE, F.STATE_PATCH_DIR_U32_FIELDS, F.STATE_PATCH_DIR_FIELDS],
    [F.STATE_PATCH_OP_STRIDE, 4, F.STATE_PATCH_OP_FIELDS],
    [F.TEMPLATE_EXT_STRIDE, F.TEMPLATE_EXT_U32_FIELDS, F.TEMPLATE_EXT_FIELDS],
    [F.SLOT_META_EXT_STRIDE, F.SLOT_META_EXT_U32_FIELDS, F.SLOT_META_EXT_FIELDS],
    [F.STATE_META_EXT_STRIDE, F.STATE_META_EXT_U32_FIELDS, F.STATE_META_EXT_FIELDS],
  ];
  for (const [stride, fields, offsets] of pairs) {
    assert.equal(stride, fields * 4, `stride ${stride} vs ${fields} u32 fields`);
    if (offsets) {
      const vals = Object.values(offsets);
      assert.equal(Math.max(...vals) + 4, stride, 'last field must end exactly at the stride');
      assert.equal(new Set(vals).size, vals.length, 'field offsets must be unique');
      assert.ok(vals.every((o) => o % 4 === 0 && o >= 0));
    }
  }
  assert.equal(F.STATE_PATCH_STRIDE, F.STATE_PATCH_DIR_STRIDE);
  assert.equal(F.ENV_BIND_STRIDE, 32);
});

test('hash and frozen tables cannot drift or be mutated by callers', () => {
  assert.equal(F.computeSpecSchemaHash(), F.EXPECTED_SCHEMA_HASH);
  assert.equal(F.SCHEMA_HASH, F.EXPECTED_SCHEMA_HASH);
  assert.equal(F.EXPECTED_SCHEMA_HASH, 0xc4e39d7f);
  assert.ok(Object.isFrozen(F.PATCH_VALUE_SPEC));
  assert.ok(Object.isFrozen(F.PATCH_VALUE_SPEC[1]));
  assert.ok(Object.isFrozen(F.SLOT_KIND_NAMES));
  assert.ok(Object.isFrozen(F.SLOT_KIND_BY_NAME));
  assert.ok(Object.isFrozen(F.SLOT_TARGET_TYPE));
  assert.ok(Object.isFrozen(F.TARGET_TYPE_NAMES));
  assert.ok(Object.isFrozen(F.TARGET_TYPE_BYTES));
  assert.ok(Object.isFrozen(F.IR_SCHEMA_OPCODE_VALUES));
  assert.deepEqual([...F.IR_SCHEMA_OPCODE_VALUES], [1, 2, 3, 4, 5]);
  assert.throws(() => { F.SLOT_KIND.TEXT = 99; }, TypeError);
  assert.equal(F.SLOT_KIND.TEXT, 1);
  // Slot target types are only the four pool-backed types.
  assert.deepEqual(Object.keys(F.TARGET_TYPE_BYTES).sort(), ['1', '2', '4', '5']);
  assert.equal(F.TARGET_TYPE_BYTES[3], undefined);
  assert.equal(F.TARGET_TYPE_BYTES[6], undefined);
});
