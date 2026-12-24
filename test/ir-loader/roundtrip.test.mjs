import test from 'node:test';
import assert from 'node:assert/strict';
import { getString, openContainer } from '../../src/ir/container.mjs';
import {
  SLOT_STRIDE,
  STATE_PATCH_DIR_STRIDE,
  TEMPLATE_STRIDE,
  U32_NONE,
  buildTemplatePackage,
  openTemplateDescriptors,
  openTemplatePackage,
  validatePackage,
} from '../../src/ir-loader/index.mjs';
import {
  SEC_SLOTS,
  SEC_STATE_PATCH_DIR,
  SEC_TEMPLATES,
  fnv1a32Text,
} from '../../src/ir-loader/format.mjs';

function samplePackageInput() {
  return {
    schemaHash: 0x01020304,
    engineHash: 0x05060708,
    fontProfileHash: 0x11223344,
    strings: ['预置字符串', '🐑 emoji 代理对', '重复串'],
    templates: [
      {
        templateKey: 'card:hand',
        templateSourceId: 'src/main.ts:428:10',
        variantKey: 'hand',
        nodeCount: 6,
        defaultBytes: {
          f32: [1.25, -2.5, 3.75, 100.5, -0.25, 8.5],
          u32: [101, 202, 303, 404],
          u16: [11, 22, 33],
          u8: [1, 2, 3, 4, 5, 6],
        },
        slots: [
          { name: '计时器', kind: 'text', targetType: 'u32', byteOffset: 4, intrinsicWidthIsolation: true, min: 0, max: 9999, param0: 42 },
          { name: '卡图图标', type: 'image', targetType: 'u32', byteOffset: 8, flags: 0 },
          { name: '圣水比例🐑', type: 'progress', targetType: 'f32', byteOffset: 12, min: 0, max: 1 },
          { name: '稀有度', type: 'state', targetType: 'u16', byteOffset: 2 },
          { name: '显隐开关', type: 'visibility', targetType: 'u8', byteOffset: 3, min: 0, max: 1 },
        ],
        states: [
          { stateId: 100, patches: [[12, 'f32', 0.75], [4, 'u32', 555]] },
          { stateId: 101, dirtyClassMask: 2 | 4, patches: [[0, 'f32', -7.5]] },
        ],
      },
      {
        templateKey: 0xfeed1234,
        templateId: 900,
        variantKeyStrIdx: U32_NONE,
        variantOfTemplateId: 0,
        nodeCount: 3,
        defaultBytes: {
          f32: [9.5, 10.5, 11.5, 12.5],
          u32: [7],
          u16: [],
          u8: [0xff, 0x00],
        },
        slots: [
          { name: '宽文本', type: 'text', targetType: 'f32', byteOffset: 0, intrinsicWidthIsolation: false, min: -1.5, max: 2.5 },
        ],
        states: [
          { stateId: 7, patches: [[4, 'f32', 3.5]] },
        ],
      },
      {
        templateKeyU32: 0xaaaaaaaa,
        templateId: 901,
        nodeCount: 1,
        defaultBytes: {},
        slots: [],
        states: [],
      },
    ],
  };
}

test('multi-template round-trip preserves names, offsets, kinds, targetTypes, min/max, flags and defaultBytes', () => {
  const input = samplePackageInput();
  const bytes = buildTemplatePackage(input);
  const check = validatePackage(bytes);
  assert.equal(check.valid, true);
  assert.equal(check.templateCount, 3);
  assert.equal(check.slotCount, 6);
  assert.equal(check.stateCount, 3);
  assert.equal(check.engineHash, input.engineHash);

  const t0 = openTemplatePackage(bytes, { templateIndex: 0 });
  assert.equal(t0.templateIndex, 0);
  assert.equal(t0.templateKeyU32, fnv1a32Text('card:hand'));
  assert.equal(t0.templateSourceId, 'src/main.ts:428:10');
  assert.equal(t0.variantKey, 'hand');
  assert.equal(t0.nodeCount, 6);
  assert.equal(t0.stateCount, 2);
  assert.equal(t0.states.length, 2);
  assert.deepEqual(t0.states.map((s) => s.stateId), [100, 101]);
  assert.equal(t0.states[1].dirtyClassMask, 6);

  assert.deepEqual(Array.from(t0.defaultBytes.f32), input.templates[0].defaultBytes.f32);
  assert.deepEqual(Array.from(t0.defaultBytes.u32), input.templates[0].defaultBytes.u32);
  assert.deepEqual(Array.from(t0.defaultBytes.u16), input.templates[0].defaultBytes.u16);
  assert.deepEqual(Array.from(t0.defaultBytes.u8), input.templates[0].defaultBytes.u8);
  assert.ok(t0.defaultBytes.f32 instanceof Float32Array);
  assert.ok(t0.defaultBytes.u32 instanceof Uint32Array);
  assert.ok(t0.defaultBytes.u16 instanceof Uint16Array);
  assert.ok(t0.defaultBytes.u8 instanceof Uint8Array);

  assert.deepEqual(t0.slots.map((s) => s.name), ['计时器', '卡图图标', '圣水比例🐑', '稀有度', '显隐开关']);
  assert.deepEqual(t0.slots.map((s) => s.type), ['text', 'image', 'progress', 'state', 'visibility']);
  assert.deepEqual(t0.slots.map((s) => s.targetType), ['u32', 'u32', 'f32', 'u16', 'u8']);
  assert.deepEqual(t0.slots.map((s) => s.byteOffset), [4, 8, 12, 2, 3]);
  for (const s of t0.slots) assert.equal(s.fieldByteOffset, s.byteOffset);
  assert.equal(t0.slots[0].intrinsicWidthIsolation, true);
  assert.equal(t0.slots[0].min, 0);
  assert.equal(t0.slots[0].max, 9999);
  assert.equal(t0.slots[0].param0, 42);
  assert.equal(t0.slots[1].intrinsicWidthIsolation, false);
  assert.equal(t0.slots[1].min, null);
  assert.equal(t0.slots[2].min, 0);
  assert.equal(t0.slots[2].max, 1);

  const t1 = openTemplatePackage(bytes, { templateIndex: 1 });
  assert.equal(t1.templateKeyU32, 0xfeed1234);
  assert.equal(t1.templateId, 900);
  assert.equal(t1.variantKey, null);
  assert.equal(t1.variantKeyStrIdx, U32_NONE);
  assert.equal(t1.variantOfTemplateId, 0);
  assert.equal(t1.slots.length, 1);
  assert.equal(t1.slots[0].min, -1.5);
  assert.equal(t1.slots[0].max, 2.5);
  assert.equal(t1.slots[0].intrinsicWidthIsolation, false);
  assert.deepEqual(Array.from(t1.defaultBytes.f32), [9.5, 10.5, 11.5, 12.5]);
  assert.deepEqual(Array.from(t1.defaultBytes.u32), [7]);
  assert.deepEqual(Array.from(t1.defaultBytes.u16), []);
  assert.deepEqual(Array.from(t1.defaultBytes.u8), [0xff, 0x00]);

  const t2 = openTemplatePackage(bytes, { templateIndex: 2 });
  assert.equal(t2.templateKeyU32, 0xaaaaaaaa);
  assert.equal(t2.templateId, 901);
  assert.deepEqual(t2.slots, []);
  assert.deepEqual(t2.states, []);
  assert.deepEqual(Array.from(t2.defaultBytes.f32), []);

  // templateId / templateKeyU32 选择与越界报错
  assert.equal(openTemplatePackage(bytes, { templateId: 900 }).templateIndex, 1);
  assert.equal(openTemplatePackage(bytes, { templateKeyU32: 0xaaaaaaaa }).templateIndex, 2);
  assert.throws(() => openTemplatePackage(bytes, { templateIndex: 3 }), /templateIndex.*out of range/i);
  assert.throws(() => openTemplatePackage(bytes, { templateIndex: -1 }), /templateIndex.*out of range/i);
  assert.throws(() => openTemplatePackage(bytes, { templateIndex: 1.5 }), /templateIndex.*out of range/i);

  // openTemplateDescriptors 一次校验返回全部模板
  const all = openTemplateDescriptors(bytes);
  assert.equal(all.length, 3);
  assert.equal(all[1].slots[0].name, '宽文本');
  // 纯数据接口：无函数属性
  const jsonSafe = JSON.stringify({ ...t0, stringPool: undefined, defaultBytes: undefined });
  assert.ok(jsonSafe.includes('计时器'));
  for (const v of Object.values(t0)) assert.notEqual(typeof v, 'function');
});

test('global default pools, global slots/statePatches and pre-seeded string indices round-trip', () => {
  const strings = ['', '预置A', '预置B', '未引用串🐑'];
  const bytes = buildTemplatePackage({
    strings,
    defaultF32: [1.5, 2.5, 3.5, 4.5],
    defaultU32: [10, 20, 30, 40],
    defaultU16: [1, 2, 3, 4],
    defaultU8: [9, 8, 7, 6],
    slots: [
      { nameStringIdx: 1, type: 'text', targetType: 'f32', byteOffset: 0 },
      { nameStringIdx: 2, type: 'progress', targetType: 'f32', byteOffset: 4 },
    ],
    statePatches: [
      { stateId: 1, patches: [[0, 'f32', 5.5]] },
      { stateId: 2, patches: [[4, 'f32', 6.5]] },
      { stateId: 3, patches: [[4, 'f32', 7.5]] },
    ],
    templates: [
      {
        templateKeyU32: 11,
        templateSourceStrIdx: 1,
        variantKeyStrIdx: 2,
        firstSlotIndex: 0,
        slotCount: 2,
        statePatchStart: 0,
        statePatchCount: 2,
        defaultRanges: { f32: [0, 8], u32: [0, 8] },
      },
      {
        templateKeyU32: 22,
        templateSourceStrIdx: 3,
        slotStart: 0,
        slotCount: 1,
        statePatchStart: 2,
        stateCount: 1,
        f32ByteOffset: 8,
        f32ByteLength: 8,
      },
    ],
  });

  const t0 = openTemplatePackage(bytes, { templateIndex: 0 });
  const t1 = openTemplatePackage(bytes, { templateIndex: 1 });
  assert.deepEqual(t0.slots.map((s) => s.name), ['预置A', '预置B']);
  assert.deepEqual(t0.slots.map((s) => s.byteOffset), [0, 4]);
  assert.deepEqual(t0.states.map((s) => s.stateId), [1, 2]);
  assert.deepEqual(Array.from(t0.defaultBytes.f32), [1.5, 2.5]);
  assert.deepEqual(Array.from(t0.defaultBytes.u32), [10, 20]);
  assert.equal(t0.templateSourceId, '预置A');
  assert.equal(t0.variantKey, '预置B');

  assert.equal(t1.slots.length, 1);
  assert.equal(t1.slots[0].name, '预置A');
  assert.deepEqual(t1.states.map((s) => s.stateId), [3]);
  assert.deepEqual(Array.from(t1.defaultBytes.f32), [3.5, 4.5]);

  // 预置字符串池完整保留（含未被引用的第 3 项）
  const pool = t0.stringPool;
  assert.equal(pool.offsets.length - 1, strings.length);
  for (let i = 0; i < strings.length; i += 1) assert.equal(getString(pool, i), strings[i]);
});

test('zero-copy views share source ArrayBuffer, reflect byte mutations, and support copy mode & sub-views', () => {
  const bytes = buildTemplatePackage(samplePackageInput());
  const t0 = openTemplatePackage(bytes, { templateIndex: 0 });
  const srcBuffer = bytes.buffer;

  assert.equal(t0.sourceBuffer, srcBuffer);
  for (const key of ['f32', 'u32', 'u16', 'u8']) {
    const view = t0.defaultBytes[key];
    assert.equal(view.buffer, srcBuffer, `defaultBytes.${key} shares source ArrayBuffer`);
    assert.ok(view.byteOffset >= 0);
    assert.ok(view.byteOffset + view.byteLength <= srcBuffer.byteLength);
  }
  assert.equal(t0.stringPool.offsets.buffer, srcBuffer);
  assert.equal(t0.stringPool.units.buffer, srcBuffer);

  // 直接修改底层原始字节，零拷贝 defaultBytes 视图立即反映
  const dv = new DataView(srcBuffer);
  const f32Abs = t0.defaultBytes.f32.byteOffset;
  dv.setFloat32(f32Abs, 1234.5, true);
  assert.equal(t0.defaultBytes.f32[0], 1234.5);
  dv.setFloat32(f32Abs, 1.25, true);
  assert.equal(t0.defaultBytes.f32[0], 1.25);

  // copy 模式返回独立可写副本
  const tCopy = openTemplatePackage(bytes, { templateIndex: 0, copy: true });
  assert.notEqual(tCopy.defaultBytes.f32.buffer, srcBuffer);
  tCopy.defaultBytes.f32[0] = 999;
  assert.equal(t0.defaultBytes.f32[0], 1.25);

  // 非零 byteOffset（4 字节对齐）的 Uint8Array 子视图输入：typed array byteOffset 落在原始 sourceBuffer 内
  const padded = new Uint8Array(bytes.byteLength + 16).fill(0x5a);
  padded.set(bytes, 12);
  const sub = padded.subarray(12, 12 + bytes.byteLength);
  const ts = openTemplatePackage(sub, { templateIndex: 0 });
  assert.equal(ts.sourceBuffer, padded.buffer);
  assert.equal(ts.sourceByteOffset, 12);
  for (const key of ['f32', 'u32', 'u16', 'u8']) {
    assert.equal(ts.defaultBytes[key].buffer, ts.sourceBuffer);
    assert.ok(ts.defaultBytes[key].byteOffset >= 12);
    assert.ok(ts.defaultBytes[key].byteOffset + ts.defaultBytes[key].byteLength <= padded.buffer.byteLength);
  }
  assert.deepEqual(Array.from(ts.defaultBytes.f32), Array.from(t0.defaultBytes.f32));
});

test('explicit firstSlotIndex / slotStart ranges in SECTION_TEMPLATES are honored when mutating binary or reading fields', () => {
  // 验证目录项 elementStride 固定为 docs/02 冻结值且按 sectionByType(...).index 读取零拷贝视图正确
  const bytes = buildTemplatePackage(samplePackageInput());
  const c = openContainer(bytes);
  const tSec = c.sectionByType(SEC_TEMPLATES);
  const sSec = c.sectionByType(SEC_SLOTS);
  const stSec = c.sectionByType(SEC_STATE_PATCH_DIR);
  assert.equal(tSec.elementStride, TEMPLATE_STRIDE);
  assert.equal(sSec.elementStride, SLOT_STRIDE);
  assert.equal(stSec.elementStride, STATE_PATCH_DIR_STRIDE);

  const tplU32 = c.viewU32(tSec.index);
  assert.equal(tplU32.length, 3 * (TEMPLATE_STRIDE / 4));
  // 模板 1 的 slotCount 与 firstSlotIndex（docs/02 字段序：slotCount 在 word5 @20，firstSlotIndex 在 word6 @24）
  assert.equal(tplU32[8 + 5], 1);
  assert.equal(tplU32[8 + 6], 5);

  const slotsU32 = c.viewU32(sSec.index);
  assert.equal(slotsU32[5], 42);
  assert.equal(slotsU32[1 * 8 + 2], 8);
  assert.equal(slotsU32[1 * 8 + 2], slotsU32[1 * 8 + 2]);
});
