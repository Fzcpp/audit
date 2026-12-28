import test from 'node:test';
import assert from 'node:assert/strict';
import {
  APPLY_STATE_PATCH,
  OP_APPLY_STATE_PATCH,
  OP_SET_F32,
  OP_SET_I32,
  OP_SET_U32,
  OP_SET_VISIBLE,
  OPCODES,
  PATCH_VALUE_TYPES,
  SET_F32,
  SET_I32,
  SET_U32,
  SET_VISIBLE,
  SLOT_OPCODES,
  VALUE_TYPES,
  applySlotOps,
  mergeDirtyRanges,
} from '../../src/ir/slots.mjs';
import {
  PATCH_VALUE_SPEC,
  SLOT_FIELDS,
  SLOT_META_EXT_FIELDS,
  SLOT_META_EXT_STRIDE,
  SLOT_META_EXT_U32_FIELDS,
  SLOT_STRIDE,
  SLOT_U32_FIELDS,
  STATE_PATCH_DIR_FIELDS,
  STATE_PATCH_DIR_STRIDE,
  STATE_PATCH_OP_FIELDS,
  STATE_PATCH_OP_STRIDE,
  TARGET_TYPE_BYTES,
  TARGET_TYPE_NAMES,
  VALUE_TYPE_NAMES_BY_CODE,
  normalizePatchValueType,
} from '../../src/ir-loader/format.mjs';
import {
  DIRECTORY_ENTRY_SIZE,
  DIRECTORY_OFFSETS,
  FIXED_HEADER_SIZE,
  HEADER_OFFSETS,
} from '../../src/ir/container.mjs';

// Layout invariants for the slot descriptor space declared by `src/ir/slots.mjs`
// and consumed by the IR patch/codec path (`src/ir-loader/format.mjs`,
// `patch-codec.mjs`). Pure Node; no browser, no fixtures on disk.
//
// `slots.mjs` itself exports no stride/offset table: opcode tags are 1..5 and
// patch value-type tags are 1..6. Widths/alignments/offsets are applied
// implicitly by `applySlotOps`. The declared tables live in `format.mjs`
// (`SLOT_STRIDE` family + `PATCH_VALUE_SPEC`) and `container.mjs` (28B header,
// 20B directory entry). These tests pin the cross-module declaration tables
// against the behavior of `applySlotOps` so a drift in either direction
// (tag renumber, width change, stride change) turns red here.

const CANONICAL_VALUE_TYPES = Object.freeze({
  F32: 1, U32: 2, I32: 3, U16: 4, U8: 5, I16: 6,
});

// Byte width (== alignment here: every patch type is naturally aligned) each
// value type occupies in an instance pool, per `format.mjs` `PATCH_VALUE_SPEC`
// and the `applySlotOps` write paths.
const VALUE_TYPE_BYTES = Object.freeze({ f32: 4, u32: 4, i32: 4, u16: 2, u8: 1, i16: 2 });

function makeTarget() {
  return {
    f32: new Float32Array(32),
    u32: new Uint32Array(32),
    i32: new Int32Array(32),
    u16: new Uint16Array(64),
    i16: new Int16Array(64),
    u8: new Uint8Array(128),
    visible: new Uint16Array(32).fill(1),
  };
}

test('slot layout: opcode tags are positive integers 1..5, unique, frozen, and alias-identical', () => {
  assert.deepEqual({ ...SLOT_OPCODES }, {
    SET_F32: 1, SET_U32: 2, SET_I32: 3, APPLY_STATE_PATCH: 4, SET_VISIBLE: 5,
  });
  assert.ok(Object.isFrozen(SLOT_OPCODES));
  assert.equal(OPCODES, SLOT_OPCODES, 'OPCODES must be the same table object as SLOT_OPCODES');
  const tags = Object.values(SLOT_OPCODES);
  assert.equal(tags.length, 5);
  assert.equal(new Set(tags).size, tags.length, 'no two distinct slot opcodes share a tag number');
  for (const tag of tags) {
    assert.ok(Number.isInteger(tag) && tag > 0, `opcode tag ${tag} must be a positive integer`);
  }
  // Every exported scalar/OP_* alias agrees with the table entry.
  assert.equal(SET_F32, SLOT_OPCODES.SET_F32);
  assert.equal(SET_U32, SLOT_OPCODES.SET_U32);
  assert.equal(SET_I32, SLOT_OPCODES.SET_I32);
  assert.equal(APPLY_STATE_PATCH, SLOT_OPCODES.APPLY_STATE_PATCH);
  assert.equal(SET_VISIBLE, SLOT_OPCODES.SET_VISIBLE);
  assert.equal(OP_SET_F32, SET_F32);
  assert.equal(OP_SET_U32, SET_U32);
  assert.equal(OP_SET_I32, SET_I32);
  assert.equal(OP_APPLY_STATE_PATCH, APPLY_STATE_PATCH);
  assert.equal(OP_SET_VISIBLE, SET_VISIBLE);
});

test('slot layout: patch value-type tags are positive integers 1..6, unique, frozen, and alias-identical', () => {
  assert.deepEqual({ ...PATCH_VALUE_TYPES }, CANONICAL_VALUE_TYPES);
  assert.ok(Object.isFrozen(PATCH_VALUE_TYPES));
  assert.equal(VALUE_TYPES, PATCH_VALUE_TYPES, 'VALUE_TYPES must alias PATCH_VALUE_TYPES');
  assert.ok(Object.isFrozen(VALUE_TYPES));
  const tags = Object.values(PATCH_VALUE_TYPES);
  assert.equal(tags.length, 6);
  assert.equal(new Set(tags).size, tags.length, 'no two distinct patch value types share a tag number');
  assert.deepEqual([...tags].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6],
    'value-type tags form the contiguous range the codecs decode by switch');
  for (const tag of tags) {
    assert.ok(Number.isInteger(tag) && tag > 0, `value-type tag ${tag} must be a positive integer`);
  }
  // Frozen means frozen: a stray write must not renumber the codec table.
  assert.throws(() => { PATCH_VALUE_TYPES.F32 = 99; }, TypeError);
  assert.equal(PATCH_VALUE_TYPES.F32, 1);
});

test('slot layout: every value type round-trips code <-> name with no undefined entries', () => {
  for (const [name, code] of Object.entries(PATCH_VALUE_TYPES)) {
    const lower = name.toLowerCase();
    // format.mjs name-by-code table (the codec's decode side)
    assert.equal(VALUE_TYPE_NAMES_BY_CODE[code], lower, `VALUE_TYPE_NAMES_BY_CODE[${code}]`);
    // format.mjs normalize (the codec's encode side), numeric and string forms
    assert.equal(normalizePatchValueType(code), code, `normalizePatchValueType(${code})`);
    assert.equal(normalizePatchValueType(lower), code, `normalizePatchValueType('${lower}')`);
    assert.equal(normalizePatchValueType(VALUE_TYPE_NAMES_BY_CODE[code]), code,
      `round-trip ${lower} -> ${code} -> ${VALUE_TYPE_NAMES_BY_CODE[code]} -> ${code}`);
    // PATCH_VALUE_SPEC key, code field, and name all agree with the slots table
    const spec = PATCH_VALUE_SPEC[code];
    assert.ok(spec, `PATCH_VALUE_SPEC must have an entry for ${name} (${code})`);
    assert.equal(spec.code, code, `PATCH_VALUE_SPEC[${code}].code`);
    assert.equal(spec.name, lower, `PATCH_VALUE_SPEC[${code}].name`);
    // undeclared tags must not silently resolve
    assert.equal(normalizePatchValueType(0), null, 'tag 0 is undeclared');
    assert.equal(normalizePatchValueType(7), null, 'tag 7 is undeclared');
  }
  // The codec tables cover exactly the slots value types: no extra, none missing.
  assert.deepEqual(
    Object.keys(PATCH_VALUE_SPEC).map(Number).sort((a, b) => a - b),
    Object.values(PATCH_VALUE_TYPES).sort((a, b) => a - b),
  );
  assert.deepEqual(
    Object.keys(VALUE_TYPE_NAMES_BY_CODE).map(Number).sort((a, b) => a - b),
    Object.values(PATCH_VALUE_TYPES).sort((a, b) => a - b),
  );
});

test('slot layout: declared widths match the typed-array element sizes applySlotOps writes', () => {
  // PATCH_VALUE_SPEC.alignment is the natural alignment == byte width for
  // every patch type; each equals the BYTES_PER_ELEMENT of its target view.
  const views = {
    f32: new Float32Array(1), u32: new Uint32Array(1), i32: new Int32Array(1),
    u16: new Uint16Array(1), u8: new Uint8Array(1), i16: new Int16Array(1),
  };
  for (const [typeName, bytes] of Object.entries(VALUE_TYPE_BYTES)) {
    const code = PATCH_VALUE_TYPES[typeName.toUpperCase()];
    assert.ok(Number.isInteger(bytes) && bytes > 0);
    assert.equal(views[typeName].BYTES_PER_ELEMENT, bytes, `${typeName} element size`);
    assert.equal(PATCH_VALUE_SPEC[code].alignment, bytes, `${typeName} declared alignment`);
  }
  // The slot-target subset (f32/u32/u16/u8) agrees with TARGET_TYPE_BYTES.
  for (const [typeName, bytes] of Object.entries(TARGET_TYPE_BYTES)) {
    const byName = VALUE_TYPE_NAMES_BY_CODE[typeName];
    assert.equal(VALUE_TYPE_BYTES[byName], bytes, `TARGET_TYPE_BYTES[${typeName}]`);
    assert.equal(TARGET_TYPE_NAMES[typeName], byName, `TARGET_TYPE_NAMES[${typeName}]`);
  }
  // Range declarations in the spec match what applySlotOps accepts (pinned
  // behaviorally below); here just pin the spec constants themselves.
  assert.equal(PATCH_VALUE_SPEC[PATCH_VALUE_TYPES.U32].max, 0xffffffff);
  assert.equal(PATCH_VALUE_SPEC[PATCH_VALUE_TYPES.U8].max, 0xff);
  assert.equal(PATCH_VALUE_SPEC[PATCH_VALUE_TYPES.U16].max, 0xffff);
});

test('slot layout: record strides are positive multiples of their u32 field counts (containers)', () => {
  // slot layout records
  assert.equal(SLOT_STRIDE, SLOT_U32_FIELDS * 4, 'SEC_SLOTS stride = fields * 4B');
  assert.equal(SLOT_META_EXT_STRIDE, SLOT_META_EXT_U32_FIELDS * 4, 'SEC_SLOT_META_EXT stride = fields * 4B');
  assert.equal(STATE_PATCH_DIR_STRIDE, 16);
  assert.equal(STATE_PATCH_OP_STRIDE, 16);
  // every declared field offset lands inside its record, on a 4B boundary,
  // and the largest offset + 4B exactly reaches the stride (no slack/gap).
  const tables = [
    ['SLOT_FIELDS', SLOT_FIELDS, SLOT_STRIDE],
    ['SLOT_META_EXT_FIELDS', SLOT_META_EXT_FIELDS, SLOT_META_EXT_STRIDE],
    ['STATE_PATCH_DIR_FIELDS', STATE_PATCH_DIR_FIELDS, STATE_PATCH_DIR_STRIDE],
    ['STATE_PATCH_OP_FIELDS', STATE_PATCH_OP_FIELDS, STATE_PATCH_OP_STRIDE],
  ];
  for (const [label, fields, stride] of tables) {
    const offsets = Object.values(fields);
    assert.equal(new Set(offsets).size, offsets.length, `${label} field offsets must be distinct`);
    for (const off of offsets) {
      assert.ok(Number.isInteger(off) && off >= 0 && off % 4 === 0, `${label} offset ${off} must be 4B-aligned`);
      assert.ok(off + 4 <= stride, `${label} offset ${off} must fit in stride ${stride}`);
    }
    assert.equal(Math.max(...offsets) + 4, stride, `${label}: max(offset)+4 == stride (contiguous packing)`);
  }
  // container header/directory arithmetic: header = 28B fixed + N * 20B entries.
  assert.equal(FIXED_HEADER_SIZE, 28);
  assert.equal(DIRECTORY_ENTRY_SIZE, 20);
  assert.equal(HEADER_OFFSETS.sectionCount + 2, 26, 'sectionCount u16 ends where reserved begins');
  assert.equal(HEADER_OFFSETS.reserved + 2, FIXED_HEADER_SIZE, 'reserved u16 ends at fixed header size');
  assert.equal(DIRECTORY_OFFSETS.byteLength + 4, DIRECTORY_ENTRY_SIZE, 'last u32 ends at entry size');
  const dirOffsets = [...Object.values(DIRECTORY_OFFSETS)].sort((a, b) => a - b);
  for (let i = 1; i < dirOffsets.length; i += 1) {
    assert.ok(dirOffsets[i] > dirOffsets[i - 1], 'directory offsets strictly increasing');
  }
});

test('slot layout: index addressing equals header(0) + i*stride for every opcode family', () => {
  // Direct ops carry a stride of one element per target view type. Writing
  // field i by index must land at byteOffset i*bytes and produce the same
  // dirty interval as the explicit byteOffset form (headerSize := 0 here:
  // applySlotOps addresses view-relative pool bytes, not container bytes).
  const families = [
    {
      label: 'SET_F32', op: SET_F32, type: 'f32', bytes: 4,
      target: (t) => t.f32, values: [3.25, -1.5, 0, 42],
    },
    {
      label: 'SET_U32', op: SET_U32, type: 'u32', bytes: 4,
      target: (t) => t.u32, values: [7, 0xffffffff, 0, 0xdeadbeef],
    },
    {
      label: 'SET_I32', op: SET_I32, type: 'i32', bytes: 4,
      target: (t) => t.i32, values: [-1, 0, -2147483648, 2147483647],
    },
  ];
  for (const fam of families) {
    const byIndex = makeTarget();
    const byOffset = makeTarget();
    const dirtyByIndex = [];
    const dirtyByOffset = [];
    const indices = fam.values.map((_, i) => i);
    applySlotOps(byIndex, indices.map((i) => ({ op: fam.op, index: i, value: fam.values[i] })), dirtyByIndex);
    applySlotOps(byOffset, indices.map((i) => ({ op: fam.op, byteOffset: i * fam.bytes, value: fam.values[i] })), dirtyByOffset);
    assert.deepEqual(Array.from(fam.target(byIndex)), Array.from(fam.target(byOffset)),
      `${fam.label}: index form == byteOffset form`);
    const expected = indices.map((i) => ({ start: i * fam.bytes, end: (i + 1) * fam.bytes }));
    assert.deepEqual(mergeDirtyRanges(dirtyByIndex), mergeDirtyRanges(expected),
      `${fam.label}: dirty stride == merged [0, N*bytes)`);
    assert.equal(fam.target(byIndex).byteLength >= indices.length * fam.bytes, true);
  }

  // APPLY_STATE_PATCH: slotByteOffsetInPool values are strides of one element
  // per declared type width; the instance base adds as a plain pool offset.
  const t = makeTarget();
  const dirty = [];
  applySlotOps(t, [{
    op: APPLY_STATE_PATCH,
    patches: [
      [0, 'f32', 1.5], [4, 'f32', 2.5],
      [8, 'u32', 10], [12, 'i32', -10],
      [16, 'u16', 0x1234], [18, 'i16', -2],
      [20, 'u8', 0xab],
    ],
  }], dirty);
  assert.equal(t.f32[0], 1.5);
  assert.equal(t.f32[1], 2.5);
  assert.equal(t.u32[2], 10);
  assert.equal(t.i32[3], -10);
  assert.equal(t.u16[8], 0x1234);
  assert.equal(t.i16[9], -2);
  assert.equal(t.u8[20], 0xab);
  // adjacent strides of width 4,4,4,4,2,2,1 tile [0,21) with no gaps
  assert.deepEqual(mergeDirtyRanges(dirty), [{ start: 0, end: 21 }]);
});

test('slot layout: instance pool base shifts every patch offset by exactly the base (header + i*stride)', () => {
  // offset(i) with a pool base B: slot at table offset i*bytes lands at
  // pool byte B + i*bytes, and dirty ranges report the pool coordinates.
  // The target views are a window into the pool at B: the patch table is
  // pool-absolute, `viewBasePoolOffset` (poolByteOffset) converts it to
  // view-relative bytes, so an instance at pool base B with view base B
  // writes at view offset i*bytes while dirty ranges stay pool-absolute.
  const base = 64;
  const t = { ...makeTarget(), poolByteOffset: base };
  const dirty = [];
  applySlotOps(t, [{
    op: APPLY_STATE_PATCH,
    instanceByteOffset: base,
    patches: [
      [0, 'f32', 9.5], [4, 'f32', 8.5],
      [8, 'u32', 123], [12, 'u16', 77], [14, 'u8', 0x5a],
    ],
  }], dirty);
  // view-relative slots are 0,1 / 2 / 6 / 14 regardless of the pool base;
  // widths 4,4,4,2,1 tile pool bytes [base, base+15) with no gap
  assert.equal(t.f32[0], 9.5);
  assert.equal(t.f32[1], 8.5);
  assert.equal(t.u32[2], 123);
  assert.equal(t.u16[6], 77);
  assert.equal(t.u8[14], 0x5a);
  assert.deepEqual(mergeDirtyRanges(dirty), [{ start: base, end: base + 15 }]);
});

test('slot layout: a misaligned (non-stride-multiple) offset is rejected for every width', () => {
  const t = makeTarget();
  // 4-byte types reject offsets that are not multiples of 4
  for (const type of ['f32', 'u32', 'i32']) {
    for (const off of [1, 2, 3, 6]) {
      assert.throws(
        () => applySlotOps(t, [{ op: APPLY_STATE_PATCH, patches: [[off, type, 1]] }], []),
        /aligned/i, `${type} at offset ${off} must be rejected`,
      );
    }
  }
  // 2-byte types reject odd offsets
  for (const type of ['u16', 'i16']) {
    assert.throws(
      () => applySlotOps(t, [{ op: APPLY_STATE_PATCH, patches: [[3, type, 1]] }], []),
      /aligned/i, `${type} at offset 3 must be rejected`,
    );
    applySlotOps(t, [{ op: APPLY_STATE_PATCH, patches: [[2, type, 1]] }], []);
  }
  // 1-byte type accepts any offset (stride 1)
  for (const off of [0, 1, 2, 3, 5, 127]) {
    applySlotOps(t, [{ op: APPLY_STATE_PATCH, patches: [[off, 'u8', 0xff]] }], []);
    assert.equal(t.u8[off], 0xff);
  }
  // direct ops enforce the same alignment as the patch path
  assert.throws(() => applySlotOps(t, [{ op: SET_F32, byteOffset: 2, value: 1 }], []), /aligned/i);
  assert.throws(() => applySlotOps(t, [{ op: SET_U32, byteOffset: 1, value: 1 }], []), /aligned/i);
  assert.throws(() => applySlotOps(t, [[SET_I32, 6, 1]], []), /aligned/i);
});

test('slot layout: SET_VISIBLE stride follows the visible view element size (u16=2B, u32=4B)', () => {
  const u16Target = makeTarget();
  const dirty16 = [];
  applySlotOps(u16Target, [
    { op: SET_VISIBLE, index: 0, value: 0 },
    { op: SET_VISIBLE, index: 1, value: 0 },
    { op: SET_VISIBLE, index: 2, value: 0 },
  ], dirty16);
  assert.deepEqual(Array.from(u16Target.visible.subarray(0, 4)), [0, 0, 0, 1]);
  assert.deepEqual(mergeDirtyRanges(dirty16), [{ start: 0, end: 6 }], '3 indices * 2B stride');
  // byteOffset form with the same stride lands on the same elements
  const byOffset = makeTarget();
  applySlotOps(byOffset, [
    { op: SET_VISIBLE, byteOffset: 0, value: 0 },
    { op: SET_VISIBLE, byteOffset: 2, value: 0 },
    { op: SET_VISIBLE, byteOffset: 4, value: 0 },
  ], []);
  assert.deepEqual(Array.from(byOffset.visible.subarray(0, 4)), [0, 0, 0, 1]);
  // an offset between stride steps is not a valid visible slot
  assert.throws(
    () => applySlotOps(makeTarget(), [{ op: SET_VISIBLE, byteOffset: 1, value: 0 }], []),
    /aligned/i,
  );
});

test('slot layout: every slot opcode dispatches through applySlotOps (no dead/undefined tag)', () => {
  // Each declared opcode tag must be accepted; unknown tags must throw.
  const t = makeTarget();
  const dirty = [];
  applySlotOps(t, [
    { op: SET_F32, byteOffset: 0, value: 1.25 },
    { op: SET_U32, byteOffset: 4, value: 5 },
    { op: SET_I32, byteOffset: 8, value: -5 },
    { op: APPLY_STATE_PATCH, patches: [[12, 'u8', 0x7f]] },
    { op: SET_VISIBLE, byteOffset: 0, value: 0 },
  ], dirty);
  assert.equal(t.f32[0], 1.25);
  assert.equal(t.u32[1], 5);
  assert.equal(t.i32[2], -5);
  assert.equal(t.u8[12], 0x7f);
  assert.equal(t.visible[0], 0);
  assert.deepEqual(mergeDirtyRanges(dirty), [{ start: 0, end: 13 }]);
  for (const bad of [0, 6, 99, -1]) {
    assert.throws(
      () => applySlotOps(makeTarget(), [{ op: bad, byteOffset: 0, value: 1 }], []),
      /unknown slot opcode/i, `opcode ${bad} is undeclared and must throw`,
    );
  }
});

test('slot layout: numeric and named patch value types write through the identical width', () => {
  // Round-trip through the writer: numeric code, canonical name, and every
  // documented alias must land in the same element with the same value.
  const aliases = {
    f32: ['float32', 'F32'],
    u32: ['uint32', 'U32'],
    i32: ['int32', 'I32'],
    u16: ['uint16', 'U16'],
    u8: ['uint8', 'byte', 'U8'],
    i16: ['int16', 'I16'],
  };
  const sample = { f32: 2.5, u32: 4000000000, i32: -400000000, u16: 0xf00d, u8: 0xab, i16: -12345 };
  for (const [typeName, names] of Object.entries(aliases)) {
    const code = PATCH_VALUE_TYPES[typeName.toUpperCase()];
    const bytes = VALUE_TYPE_BYTES[typeName];
    const forms = [code, typeName, ...names];
    const results = forms.map((form) => {
      const t = makeTarget();
      applySlotOps(t, [{ op: APPLY_STATE_PATCH, patches: [[0, form, sample[typeName]]] }], []);
      // i16 writes through the dedicated i16 view when present (slots.mjs
      // writeU16Value), so read back the signed element; the u16 view is
      // left untouched in that configuration.
      return t[typeName][0];
    });
    for (let i = 1; i < results.length; i += 1) {
      assert.equal(results[i], results[0],
        `${typeName} form ${String(forms[i])} must write the same value as ${String(forms[0])}`);
    }
    // spot-check the stored value equals the sample (i32/i16 stored signed,
    // f32 stored rounded to float32 precision, others unsigned)
    if (typeName === 'f32') assert.equal(results[0], Math.fround(sample.f32));
    else if (typeName === 'i32') assert.equal(results[0], sample.i32 | 0);
    else if (typeName === 'i16') assert.equal(results[0], sample.i16 | 0);
    else assert.equal(results[0], sample[typeName] >>> 0);
    void bytes;
  }
});

test('slot layout: out-of-range values at each declared width are rejected atomically', () => {
  // The declared min/max in PATCH_VALUE_SPEC must match applySlotOps' checks:
  // boundary values pass, one past the boundary throws and writes nothing.
  const cases = [
    { type: 'u8', ok: [0, 255], bad: [256, -1, 1.5] },
    { type: 'u16', ok: [0, 65535], bad: [65536, -1] },
    { type: 'i16', ok: [-32768, 32767], bad: [32768, -32769] },
    { type: 'u32', ok: [0, 0xffffffff], bad: [0x100000000, -1] },
    { type: 'i32', ok: [-2147483648, 2147483647], bad: [2147483648, -2147483649] },
  ];
  for (const c of cases) {
    const spec = PATCH_VALUE_SPEC[PATCH_VALUE_TYPES[c.type.toUpperCase()]];
    assert.equal(Math.min(...c.ok), spec.min, `${c.type} spec min`);
    assert.equal(Math.max(...c.ok), spec.max, `${c.type} spec max`);
    for (const v of c.ok) {
      const t = makeTarget();
      const dirty = [];
      applySlotOps(t, [{ op: APPLY_STATE_PATCH, patches: [[0, c.type, v]] }], dirty);
      assert.equal(dirty.length, 1, `${c.type}=${v} must be accepted`);
    }
    for (const v of c.bad) {
      const t = makeTarget();
      const dirty = [];
      assert.throws(
        () => applySlotOps(t, [{ op: APPLY_STATE_PATCH, patches: [[0, c.type, v]] }], dirty),
        /out of range|u32|i32/i, `${c.type}=${v} must be rejected`,
      );
      assert.deepEqual(dirty, [], `${c.type}=${v} rejected batch writes no dirty ranges`);
    }
  }
  // f32 spec is unbounded magnitude but applySlotOps requires a finite number
  assert.equal(PATCH_VALUE_SPEC[PATCH_VALUE_TYPES.F32].isFloat, true);
  assert.throws(
    () => applySlotOps(makeTarget(), [{ op: APPLY_STATE_PATCH, patches: [[0, 'f32', Infinity]] }], []),
    /finite/i,
  );
});
