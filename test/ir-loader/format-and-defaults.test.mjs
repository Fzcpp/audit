import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EXPECTED_SCHEMA_HASH,
  SCHEMA_HASH,
  SPEC_VERSION,
  SEC_SLOTS,
  SEC_DRAW_PLAN,
  SEC_STATE_PATCH_DIR,
  SEC_STATE_PATCH_OPS,
  SEC_STRINGS,
  SEC_STYLE_POOL_F32,
  SEC_STYLE_POOL_U16,
  SEC_STYLE_POOL_U32,
  SEC_STYLE_POOL_U8,
  SEC_TEMPLATES,
  SEC_SLOT_META_EXT,
  SEC_TEMPLATE_EXT,
  SECTION_DRAW_PLAN,
  SECTION_DRAW_PLAN_META,
  SECTION_INSTANCES_F32,
  SECTION_INSTANCES_U16,
  SECTION_INSTANCES_U32,
  SECTION_INSTANCES_U8,
  SECTION_SLOTS,
  SECTION_STATE_PATCHES,
  SECTION_STATE_PATCH_DIR,
  SECTION_STATE_PATCH_OPS,
  SECTION_STRINGS,
  SECTION_TEMPLATES,
  SLOT_KIND,
  SLOT_KIND_NAMES,
  SLOT_STRIDE,
  SLOT_TARGET_TYPE,
  STATE_PATCH_DIR_STRIDE,
  STATE_PATCH_OP_STRIDE,
  TEMPLATE_STRIDE,
  buildTemplatePackage,
  openTemplatePackage,
  packDefaultFields,
  unpackDefaultFields,
  validatePackage,
} from '../../src/ir-loader/index.mjs';
import { computeSpecSchemaHash } from '../../src/ir-loader/format.mjs';
import {
  DIRECTORY_ENTRY_SIZE,
  FIXED_HEADER_SIZE,
  FORMAT_VERSION,
  openContainer,
} from '../../src/ir/container.mjs';

test('SPEC_VERSION, sectionType constants, SECTION_* aliases and strides match docs/02 §8.4', () => {
  assert.equal(SPEC_VERSION, 1);
  assert.equal(SEC_STRINGS, 0x0002);
  assert.equal(SEC_TEMPLATES, 0x0003);
  assert.equal(SEC_SLOTS, 0x0005);
  assert.equal(SEC_DRAW_PLAN, 0x0006);
  assert.equal(SECTION_DRAW_PLAN, SECTION_DRAW_PLAN_META);
  assert.equal(SEC_STATE_PATCH_DIR, 0x0007);
  assert.equal(SEC_STATE_PATCH_OPS, 0x0008);
  assert.equal(SEC_STYLE_POOL_F32, 0x000f);
  assert.equal(SEC_STYLE_POOL_U32, 0x0010);
  assert.equal(SEC_STYLE_POOL_U16, 0x0014);
  assert.equal(SEC_STYLE_POOL_U8, 0x0015);
  assert.equal(SEC_TEMPLATE_EXT, 0x0020);
  assert.equal(SEC_SLOT_META_EXT, 0x0021);

  assert.equal(SECTION_STRINGS, SEC_STRINGS);
  assert.equal(SECTION_TEMPLATES, SEC_TEMPLATES);
  assert.equal(SECTION_SLOTS, SEC_SLOTS);
  assert.equal(SECTION_INSTANCES_F32, SEC_STYLE_POOL_F32);
  assert.equal(SECTION_INSTANCES_U32, SEC_STYLE_POOL_U32);
  assert.equal(SECTION_INSTANCES_U16, SEC_STYLE_POOL_U16);
  assert.equal(SECTION_INSTANCES_U8, SEC_STYLE_POOL_U8);
  assert.equal(SECTION_STATE_PATCHES, SEC_STATE_PATCH_DIR);
  assert.equal(SECTION_STATE_PATCH_DIR, SEC_STATE_PATCH_DIR);
  assert.equal(SECTION_STATE_PATCH_OPS, SEC_STATE_PATCH_OPS);

  assert.equal(TEMPLATE_STRIDE, 32);
  assert.equal(SLOT_STRIDE, 32);
  assert.equal(STATE_PATCH_DIR_STRIDE, 16);
  assert.equal(STATE_PATCH_OP_STRIDE, 16);
  assert.equal(EXPECTED_SCHEMA_HASH, computeSpecSchemaHash());
  assert.equal(SCHEMA_HASH, EXPECTED_SCHEMA_HASH);
  assert.ok(EXPECTED_SCHEMA_HASH > 0);

  assert.deepEqual({ ...SLOT_KIND }, { TEXT: 1, IMAGE: 2, PROGRESS: 3, STATE: 4, VISIBILITY: 5 });
  assert.deepEqual(SLOT_KIND_NAMES, { 1: 'text', 2: 'image', 3: 'progress', 4: 'state', 5: 'visibility' });
  assert.deepEqual({ ...SLOT_TARGET_TYPE }, { f32: 1, u32: 2, u16: 4, u8: 5 });
});

test('every SEC_* constant has an identical SECTION_* alias exported from index.mjs', async () => {
  const loader = await import('../../src/ir-loader/index.mjs');
  const secKeys = Object.keys(loader).filter((k) => k.startsWith('SEC_') && typeof loader[k] === 'number');
  assert.ok(secKeys.length >= 15);
  for (const key of secKeys) {
    const alias = `SECTION_${key.slice(4)}`;
    assert.equal(loader[alias], loader[key], `${alias} must equal ${key}`);
  }
});

test('packDefaultFields / unpackDefaultFields round-trip exact values and reject out-of-range inputs', () => {
  const input = {
    f32: [0, -1.5, 3.25, 100.75],
    u32: [0, 1, 0xdeadbeef, 0xffffffff],
    u16: [0, 65535, 1234],
    u8: [0, 255, 42],
  };
  const packed = packDefaultFields(input);
  assert.ok(packed.f32 instanceof Float32Array);
  assert.ok(packed.u32 instanceof Uint32Array);
  assert.ok(packed.u16 instanceof Uint16Array);
  assert.ok(packed.u8 instanceof Uint8Array);
  assert.deepEqual(Array.from(packed.f32), input.f32);
  assert.deepEqual(Array.from(packed.u32), input.u32);
  assert.deepEqual(Array.from(packed.u16), input.u16);
  assert.deepEqual(Array.from(packed.u8), input.u8);

  // 自洽往返：unpack -> pack 与原 packed 逐元素相等
  const unpacked = unpackDefaultFields(packed);
  assert.deepEqual(unpacked, input);
  const repacked = packDefaultFields(unpacked);
  assert.deepEqual(repacked, packed);

  const fromTyped = packDefaultFields({ f32: Float32Array.of(1.25, 2.5), u32: Uint32Array.of(7) });
  assert.deepEqual(unpackDefaultFields(fromTyped), { f32: [1.25, 2.5], u32: [7], u16: [], u8: [] });

  assert.throws(() => packDefaultFields({ u32: [-1] }), /out of range/i);
  assert.throws(() => packDefaultFields({ u16: [70000] }), /out of range/i);
  assert.throws(() => packDefaultFields({ u8: [256] }), /out of range/i);
  assert.throws(() => packDefaultFields({ f32: [Number.NaN] }), /NaN/i);
});

test('buildTemplatePackage returns Uint8Array AIR1 container with docs/02 directory strides and 4-byte alignment', () => {
  const bytes = buildTemplatePackage({
    engineHash: 0x11223344,
    templates: [
      {
        templateKeyU32: 77,
        nodeCount: 2,
        defaultBytes: { f32: [1, 2, 3], u32: [10], u16: [5], u8: [1, 2, 3, 4, 5] },
        slots: [{ name: 'a', kind: 1, targetType: 'f32', byteOffset: 0 }],
        states: [{ stateId: 9, patches: [[0, 'f32', 2.5]] }],
      },
    ],
    drawPlan: [[0, 1, 0, 0]],
  });
  assert.ok(bytes instanceof Uint8Array);
  assert.equal(bytes[0], 0x41); // 'A'
  assert.equal(bytes[1], 0x49); // 'I'
  assert.equal(bytes[2], 0x52); // 'R'
  assert.equal(bytes[3], 0x31); // '1'

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(dv.getUint16(4, true), FORMAT_VERSION);
  assert.equal(dv.getUint32(12, true), EXPECTED_SCHEMA_HASH);
  assert.equal(dv.getUint32(16, true), 0x11223344);
  const sectionCount = dv.getUint16(24, true);
  const headerSize = dv.getUint16(6, true);
  assert.equal(headerSize, FIXED_HEADER_SIZE + sectionCount * DIRECTORY_ENTRY_SIZE);
  assert.equal(headerSize % 4, 0);

  const c = openContainer(bytes);
  for (const s of c.sections) {
    assert.equal(s.byteOffset % 4, 0);
    assert.ok(s.byteOffset >= headerSize);
    assert.ok(s.byteOffset + s.byteLength <= bytes.byteLength);
  }
  assert.equal(c.sectionByType(SEC_TEMPLATES).elementStride, TEMPLATE_STRIDE);
  assert.equal(c.sectionByType(SEC_SLOTS).elementStride, SLOT_STRIDE);
  assert.equal(c.sectionByType(SEC_STATE_PATCH_DIR).elementStride, STATE_PATCH_DIR_STRIDE);
  assert.equal(c.sectionByType(SEC_STATE_PATCH_OPS).elementStride, STATE_PATCH_OP_STRIDE);
  assert.equal(c.sectionByType(SEC_TEMPLATE_EXT).elementStride, 48);
  assert.equal(c.sectionByType(SEC_SLOT_META_EXT).elementStride, 20);
  assert.equal(c.sectionByType(SEC_STATE_PATCH_OPS).elementCount, 1);
  assert.equal(c.sectionByType(SEC_STATE_PATCH_OPS).byteLength, 16);

  // 16B entry 物理布局核对：word0=offset、word1=valueType、@+8 f32 value、@+12 reserved=0
  const opsSec = c.sectionByType(SEC_STATE_PATCH_OPS);
  const opsU32 = c.viewU32(opsSec.index);
  const opsF32 = c.viewF32(opsSec.index);
  assert.equal(opsU32[0], 0);
  assert.equal(opsU32[1], 1);
  assert.equal(opsF32[2], 2.5);
  assert.equal(opsU32[3], 0);

  const summary = validatePackage(bytes.buffer);
  assert.equal(summary.valid, true);
  assert.equal(summary.templateCount, 1);
  assert.equal(summary.slotCount, 1);
  assert.equal(summary.stateCount, 1);
  assert.equal(summary.engineHash, 0x11223344);

  // 支持 { sections: 逻辑结构 } 包装输入与原始 section 数组透传
  const wrapped = buildTemplatePackage({
    schemaHash: 123,
    sections: { templates: [{ templateKeyU32: 5, defaultBytes: { f32: [9] } }] },
  });
  const tw = openTemplatePackage(wrapped);
  assert.equal(tw.templateKeyU32, 5);
  assert.equal(tw.schemaHash, 123);
  assert.deepEqual(Array.from(tw.defaultBytes.f32), [9]);

  const rawPassthrough = buildTemplatePackage({
    sections: [
      { sectionType: SEC_TEMPLATES, elementStride: 32, elementCount: 0, bytes: new Uint8Array(0) },
      { sectionType: SEC_STRINGS, elementStride: 0, bytes: new Uint8Array(12 + 4) },
    ],
    validate: false,
  });
  assert.ok(rawPassthrough instanceof Uint8Array);
  assert.equal(openContainer(rawPassthrough).sectionCount, 2);
});
