import test from 'node:test';
import assert from 'node:assert/strict';
import {
  APPLY_STATE_PATCH,
  PATCH_VALUE_TYPES,
  SET_F32,
  SET_I32,
  SET_U32,
  applySlotOps,
  cloneInstanceBlock,
  mergeDirtyRanges,
} from '../../src/ir/slots.mjs';
import {
  buildTemplatePackage,
  materializeStateOps,
  openTemplatePackage,
} from '../../src/ir-loader/index.mjs';

function buildStateFixture() {
  return buildTemplatePackage({
    templates: [
      {
        templateKeyU32: 0xabc001,
        nodeCount: 4,
        defaultBytes: {
          // f32 字段区：字节偏移 0..16（4 个 f32）
          f32: [1.5, 2.5, 3.5, 4.5, 5.5],
          // u32 字段区：字节偏移 0..16（4 个 u32）
          u32: [10, 20, 30, 40, 50],
          // u16 字段区：字节偏移 0..8（4 个 u16）
          u16: [100, 200, 300, 400],
          // u8 字段区：字节偏移 0..4
          u8: [1, 2, 3, 4],
        },
        slots: [
          { name: '宽度', type: 'progress', targetType: 'f32', byteOffset: 4 },
          { name: '层级', type: 'state', targetType: 'u32', byteOffset: 8 },
          { name: '计数', type: 'state', targetType: 'u16', byteOffset: 2 },
          { name: '字节标志', type: 'state', targetType: 'u8', byteOffset: 1 },
        ],
        states: [
          {
            stateId: 10,
            dirtyClassMask: 4,
            // 混用补丁表三元组对象与 slots.mjs SET_F32 / SET_U32 op 形式，均编码为 16B entry 并在装载时解码为 APPLY_STATE_PATCH
            ops: [
              { op: SET_F32, byteOffset: 0, value: 9.25 },
              [SET_F32, 4, -0.5],
              { byteOffset: 8, valueType: 'f32', value: 16.75 },
              { op: APPLY_STATE_PATCH, patches: [
                [12, 'f32', 0.5],
                [0, 'u32', 0xdeadbeef],
                [4, 'u32', 0xcafebabe],
                [8, 'u32', 123456],
                [12, 'u32', 0xffffffff],
                [0, 'u16', 0x1111],
                [2, 'u16', 0x2222],
                [1, 'u8', 0xab],
                [2, 'u8', 0xcd],
              ] },
            ],
          },
          {
            stateId: 20,
            dirtyClassMask: 2 | 4,
            patches: [
              [0, 'f32', 100.5],
              [4, 'f32', 200.5],
              [8, 'f32', 3.5],
              [12, 'f32', 4.5],
              [0, 'u32', 777],
              [4, 'u32', 888],
              [8, 'u32', 30],
              [12, 'u32', 40],
              [0, 'u16', 100],
              [2, 'u16', 200],
              [1, 'u8', 2],
              [2, 'u8', 3],
            ],
          },
          {
            stateId: 30,
            patches: [],
          },
        ],
      },
      {
        templateKeyU32: 0xabc002,
        nodeCount: 2,
        defaultBytes: { f32: [1, 2, 3, 4], u32: [9, 8] },
        slots: [{ name: 'x', type: 'state', targetType: 'f32', byteOffset: 0 }],
        states: [{ stateId: 1, patches: [[0, 'f32', 42.5], [4, 'f32', 43.5]] }],
      },
    ],
  });
}

test('16B statePatch entries decode to applySlotOps ops with exact field writes and merged dirtyRanges', () => {
  const bytes = buildStateFixture();
  const tpl = openTemplatePackage(bytes, { templateIndex: 0 });
  assert.deepEqual(tpl.states.map((s) => s.stateId), [10, 20, 30]);
  assert.equal(tpl.states[0].ops.length, 1);
  assert.equal(tpl.states[0].ops[0].op, APPLY_STATE_PATCH);
  assert.equal(tpl.states[0].dirtyClassMask, 4);
  assert.equal(tpl.states[1].dirtyClassMask, 6);
  assert.equal(tpl.states[2].ops.length, 0);

  // 在真实 f32 视图与 u32 视图（含 i32）上分别执行，断言写入值与 dirtyRanges
  const f32 = new Float32Array(tpl.defaultBytes.f32);
  const u32 = new Uint32Array(tpl.defaultBytes.u32);
  const u16 = new Uint16Array(tpl.defaultBytes.u16);
  const u8 = new Uint8Array(tpl.defaultBytes.u8);

  // materializeStateOps 输出 APPLY_STATE_PATCH op（含补丁 entry 表），跨 f32/u32 物理缓冲按 valueType 分视图调用（对齐 docs/02 §7.2）
  const allOps = materializeStateOps(tpl.states[0]);
  const onlyType = (ops, types) => ops.map((op) => ({
    ...op,
    patches: op.patches.filter((p) => types.includes(p[1])),
  })).filter((op) => op.patches.length > 0);

  f32.set(tpl.defaultBytes.f32);
  u32.set(tpl.defaultBytes.u32);
  u16.set(tpl.defaultBytes.u16);
  u8.set(tpl.defaultBytes.u8);
  const dirtyOnlyF = [];
  applySlotOps({ f32 }, onlyType(allOps, [PATCH_VALUE_TYPES.F32]), dirtyOnlyF);
  assert.deepEqual(Array.from(f32), [9.25, -0.5, 16.75, 0.5, 5.5]);
  assert.deepEqual(mergeDirtyRanges(dirtyOnlyF), [{ start: 0, end: 16 }]);

  const dirtyOnlyU = [];
  applySlotOps({ u32 }, onlyType(allOps, [PATCH_VALUE_TYPES.U32, PATCH_VALUE_TYPES.I32]), dirtyOnlyU);
  assert.deepEqual(Array.from(u32), [0xdeadbeef, 0xcafebabe, 123456, 0xffffffff, 50]);
  assert.deepEqual(mergeDirtyRanges(dirtyOnlyU), [{ start: 0, end: 16 }]);

  const dirtyOnly16 = [];
  applySlotOps({ u16 }, onlyType(allOps, [PATCH_VALUE_TYPES.U16, PATCH_VALUE_TYPES.I16]), dirtyOnly16);
  assert.deepEqual(Array.from(u16), [0x1111, 0x2222, 300, 400]);
  assert.deepEqual(mergeDirtyRanges(dirtyOnly16), [{ start: 0, end: 4 }]);

  const dirtyOnly8 = [];
  applySlotOps({ u8 }, onlyType(allOps, [PATCH_VALUE_TYPES.U8]), dirtyOnly8);
  assert.deepEqual(Array.from(u8), [1, 0xab, 0xcd, 4]);
  assert.deepEqual(mergeDirtyRanges(dirtyOnly8), [{ start: 1, end: 3 }]);

  // 对同时含 f32+u32+u16+u8 视图的单实例块一次执行完整 state 补丁（偏移在各视图范围内且不冲突时）
  const dirtyAll = [];
  applySlotOps({ f32, u32, u16, u8 }, allOps, dirtyAll);
  assert.deepEqual(Array.from(f32), [9.25, -0.5, 16.75, 0.5, 5.5]);
  assert.deepEqual(Array.from(u32), [0xdeadbeef, 0xcafebabe, 123456, 0xffffffff, 50]);
  assert.deepEqual(Array.from(u16), [0x1111, 0x2222, 300, 400]);
  assert.deepEqual(Array.from(u8), [1, 0xab, 0xcd, 4]);
  assert.ok(dirtyAll.length >= 4);
  assert.ok(dirtyAll.every((r) => Number.isInteger(r.start) && Number.isInteger(r.end) && r.end > r.start));

  // 切换到 state 20：覆盖所有可变字段，幂等且顺序无关（先直接 default->20 与 10->20 结果逐字节一致）
  const instDirect20 = cloneInstanceBlock(tpl.defaultBytes.f32, tpl.defaultBytes.u32);
  applySlotOps({ f32: instDirect20.f32, u32: instDirect20.u32 }, onlyType(materializeStateOps(tpl.states[1]), [PATCH_VALUE_TYPES.F32, PATCH_VALUE_TYPES.U32]), []);

  const direct16 = new Uint16Array(tpl.defaultBytes.u16);
  const direct8 = new Uint8Array(tpl.defaultBytes.u8);
  applySlotOps(
    { f32: instDirect20.f32, u32: instDirect20.u32, u16: direct16, u8: direct8 },
    materializeStateOps(tpl.states[1]),
    [],
  );

  const instFrom10 = cloneInstanceBlock(tpl.defaultBytes.f32, tpl.defaultBytes.u32);
  const from10U16 = new Uint16Array(tpl.defaultBytes.u16);
  const from10U8 = new Uint8Array(tpl.defaultBytes.u8);
  applySlotOps({ f32: instFrom10.f32, u32: instFrom10.u32, u16: from10U16, u8: from10U8 }, materializeStateOps(tpl.states[0]), []);
  applySlotOps({ f32: instFrom10.f32, u32: instFrom10.u32, u16: from10U16, u8: from10U8 }, materializeStateOps(tpl.states[1]), []);
  assert.deepEqual(Array.from(instFrom10.f32), Array.from(instDirect20.f32));
  assert.deepEqual(Array.from(instFrom10.u32), Array.from(instDirect20.u32));
  assert.deepEqual(Array.from(from10U16), Array.from(direct16));
  assert.deepEqual(Array.from(from10U8), Array.from(direct8));
  assert.deepEqual(Array.from(instDirect20.f32), [100.5, 200.5, 3.5, 4.5, 5.5]);
  assert.deepEqual(Array.from(instDirect20.u32), [777, 888, 30, 40, 50]);
  assert.deepEqual(Array.from(direct16), [100, 200, 300, 400]);
  assert.deepEqual(Array.from(direct8), [1, 2, 3, 4]);

  // 空 state 0 写入 0 dirty
  const emptyDirty = [];
  applySlotOps({ f32, u32 }, materializeStateOps(tpl.states[2]), emptyDirty);
  assert.deepEqual(emptyDirty, []);

  // 负值/有符号 I32 与 I16 值类型精确往返
  const signedBytes = buildTemplatePackage({
    templates: [{
      templateKeyU32: 7,
      defaultBytes: { u32: [0, 0], u16: [0, 0] },
      states: [{
        stateId: 1,
        ops: [
          [SET_I32, 0, -123456789],
          [SET_U32, 4, 0x7fffffff],
          { byteOffset: 0, valueType: 'i16', value: -32768 },
          { byteOffset: 2, valueType: 'i16', value: 32767 },
        ],
      }],
    }],
  });
  const ts = openTemplatePackage(signedBytes);
  assert.deepEqual(ts.states[0].entries.map((e) => [e[0], e[1], e[2]]), [
    [0, 3, -123456789],
    [4, 2, 0x7fffffff],
    [0, 6, -32768],
    [2, 6, 32767],
  ]);
  const tU32 = new Uint32Array(ts.defaultBytes.u32);
  const tI32 = new Int32Array(tU32.buffer);
  const tU16 = new Uint16Array(ts.defaultBytes.u16);
  applySlotOps({ u32: tU32, i32: tI32, u16: tU16 }, materializeStateOps(ts.states[0]), []);
  assert.equal(tI32[0], -123456789);
  assert.equal(tU32[1], 0x7fffffff);
  const rawU16 = Array.from(tU16);
  assert.deepEqual(rawU16, [(-32768) & 0xffff, 32767]);
});

test('materializeStateOps(state, instanceBaseByteOffset) rebases to pool-absolute dirtyRanges and target views', () => {
  const bytes = buildTemplatePackage({
    templates: [{
      templateKeyU32: 1,
      defaultBytes: { f32: [0, 0, 0, 0], u32: [0, 0, 0, 0] },
      slots: [{ name: 'f', type: 'state', targetType: 'f32', byteOffset: 8 }],
      states: [{
        stateId: 5,
        patches: [[8, 'f32', 99.5], [12, 'f32', 88.25]],
      }],
    }],
  });
  const tpl = openTemplatePackage(bytes);
  const state = tpl.states[0];

  // 实例池按槽位块排布（对齐 docs/02 §5.1/§7.2：实例块在 f32 池中的起始字节偏移 instanceBaseByteOffset）
  const instanceBaseByteOffset = 64; // 第 16 个 f32 元素起（64B 偏移）
  const poolF32 = new Float32Array(64).fill(-7.5);
  const viewF32 = poolF32.subarray(instanceBaseByteOffset / 4, instanceBaseByteOffset / 4 + 16);
  const viewU32 = new Uint32Array(16);

  const dirty = [];
  applySlotOps(
    { f32: viewF32, u32: viewU32, poolByteOffset: instanceBaseByteOffset },
    materializeStateOps(state, instanceBaseByteOffset),
    dirty,
  );
  assert.equal(viewF32[2], 99.5, '相对实例起 8B 处被精确写入');
  assert.equal(viewF32[3], 88.25, '相对实例起 12B 处被精确写入');
  assert.equal(poolF32[0], -7.5, '池首元素未受影响');
  assert.equal(poolF32[instanceBaseByteOffset / 4], -7.5, '实例块首元素未被本补丁覆盖（保持初值 -7.5）');
  assert.deepEqual(mergeDirtyRanges(dirty), [{ start: instanceBaseByteOffset + 8, end: instanceBaseByteOffset + 16 }]);

  // 默认 instanceBaseByteOffset=0 返回缓存引用
  assert.equal(materializeStateOps(state), state.ops);
  assert.ok(Object.isFrozen(materializeStateOps(state)));
  assert.throws(() => materializeStateOps(state, -1), /non-negative/i);
  assert.throws(() => materializeStateOps(null), /templateState/i);

  // 非本模块 state 的普通 { ops } 对象也支持 materialize
  const customOps = [{ op: SET_F32, byteOffset: 4, value: 1.25 }];
  const shifted = materializeStateOps({ ops: customOps }, 32);
  const arr = new Float32Array(16);
  applySlotOps({ f32: arr }, shifted, []);
  assert.equal(arr[9], 1.25); // (4 + 32) / 4 = 9
});

test('direct statePatch arrays disambiguate slots.mjs opcode tuples from [offset, valueTypeName, value] tuples', () => {
  const bytes = buildTemplatePackage({
    templates: [{
      templateKeyU32: 77,
      defaultBytes: { u32: [1, 2, 3, 4], f32: [0, 0, 0, 0] },
      states: [{
        stateId: 3,
        ops: [
          [SET_U32, 4, 100], // opcode=SET_U32(2), byteOffset=4
          [SET_I32, 8, -5],
          [SET_F32, 0, 1.5],
        ],
      }, {
        stateId: 4,
        patches: [
          [8, 'u32', 42], // 显式 [slotByteOffsetInPool, valueTypeName, value]
          [0, 'u32', 0x7fffffff],
        ],
      }, [
        [4, 2, 100], // 裸数组三元组为 [slotByteOffsetInPool, PATCH_VALUE_TYPES.U32(=2), value]
        [8, 'u32', 77], // 也支持 [offset, 'u32', value]
      ]],
    }],
  });
  const tpl = openTemplatePackage(bytes);
  const u32 = new Uint32Array(tpl.defaultBytes.u32);
  const i32 = new Int32Array(u32.buffer);
  const f32 = new Float32Array(tpl.defaultBytes.f32);

  applySlotOps({ u32, i32, f32 }, materializeStateOps(tpl.states[0]), []);
  assert.equal(u32[0], 1, 'byteOffset 0 未被 SET_U32(4) 误写');
  assert.equal(u32[1], 100, 'byteOffset 4 被 SET_U32 精确写入');
  assert.equal(i32[2], -5, 'byteOffset 8 被 SET_I32 精确写入');
  assert.equal(f32[0], 1.5, 'f32 偏移 0 被 SET_F32 精确写入');

  const u32b = new Uint32Array(tpl.defaultBytes.u32);
  applySlotOps({ u32: u32b }, materializeStateOps(tpl.states[1]), []);
  assert.equal(u32b[2], 42);
  assert.equal(u32b[0], 0x7fffffff);

  const u32c = new Uint32Array(tpl.defaultBytes.u32);
  applySlotOps({ u32: u32c }, materializeStateOps(tpl.states[2]), []);
  assert.equal(u32c[1], 100);
  assert.equal(u32c[2], 77);
  assert.equal(u32c[0], 1, '槽位偏移 4 不会误写偏移 0');
});
