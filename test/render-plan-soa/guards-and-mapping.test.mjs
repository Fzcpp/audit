import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { VEC_STRIDE, TEX_STRIDE, DEFAULT_SLOT_SPAN } from '../../src/render-plan/order-ib.mjs';
import { unpackBatchKey } from '../../src/render-plan/batch-key.mjs';
import {
  VEC_OFFSETS,
  TEX_OFFSETS,
} from '../../src/scene-assembler/scene-builder.mjs';
import { computeTexelClamp } from '../../src/text-pack/pack-text-slots.mjs';
import {
  AUDIT_OUTPUT_STRIDE,
  AUDIT_OUT_COLUMNS,
} from '../../kernel/session.mjs';
import {
  createKernelSoaRenderBridge,
  writeSoaBoxesToInstancePool,
  buildDrawPlanFromSoa,
  buildPackedSubmissionsForPlan,
  commitSceneBuilderFromSoa,
  readKernelSoa,
  INSTANCE_FIELD_BYTE_OFFSETS,
  DEFAULT_KERNEL_SOA_COLUMNS,
} from '../../src/render-plan/soa/index.mjs';
import {
  makeSyntheticSoa,
  createRecordingMockGL,
  simulateDrawArraysInstanced,
} from './test-utils.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SOA_SRC_DIR = path.resolve(TEST_DIR, '..', '..', 'src', 'render-plan', 'soa');

function checkBrowserSafeSource(raw, label) {
  assert.equal(raw.includes('\r'), false, `${label} must use pure LF line endings`);
  const checks = [
    [/node:/.test(raw), 'must not contain node: substring'],
    [/\brequire\s*\(/.test(raw), 'must not call require()'],
    [/eval\s*\(/.test(raw), 'must not contain eval pattern'],
    [/new\s+Function/.test(raw), 'must not contain Function constructor pattern'],
    [/\bFunction\s*\(/.test(raw), 'must not construct Function('],
    [raw.includes('TextEncoder'), 'must not reference TextEncoder'],
    [raw.includes('TextDecoder'), 'must not reference TextDecoder'],
    [raw.includes('Math.random'), 'must not use Math.random'],
    [raw.includes('Date.now'), 'must not use Date.now'],
    [/process/.test(raw), 'must not contain process substring'],
    [/window/.test(raw), 'must not contain window substring'],
    [/document/.test(raw), 'must not contain document substring'],
    [/navigator/.test(raw), 'must not contain navigator substring'],
    [/globalThis/.test(raw), 'must not contain globalThis substring'],
    [/performance/.test(raw), 'must not contain performance substring'],
  ];
  for (const [bad, msg] of checks) {
    assert.equal(bad, false, `${label} ${msg}`);
  }
}

test('guards: all src/render-plan/soa/*.mjs files are pure LF and pass full browser-safe ban list (including comments)', () => {
  const files = readdirSync(SOA_SRC_DIR).filter((name) => name.endsWith('.mjs')).sort();
  assert.deepEqual(files, ['draw-plan-from-soa.mjs', 'index.mjs', 'instance-mapping.mjs', 'kernel-soa-bridge.mjs']);
  for (const file of files) {
    const raw = readFileSync(path.join(SOA_SRC_DIR, file), 'utf8');
    checkBrowserSafeSource(raw, `src/render-plan/soa/${file}`);
  }

  // Test files: pure LF and no dynamic code execution literals.
  for (const file of readdirSync(TEST_DIR).filter((n) => n.endsWith('.mjs'))) {
    const raw = readFileSync(path.join(TEST_DIR, file), 'utf8');
    assert.equal(raw.includes('\r'), false, `test/${file} must use LF`);
    assert.equal(/eval\s*\(/.test(raw), false, `test/${file} must not contain eval pattern`);
    assert.equal(/new\s+Function/.test(raw), false, `test/${file} must not contain Function constructor pattern`);
  }
});

test('P2-2: DEFAULT_KERNEL_SOA_COLUMNS uses boxFlags:10 matching AUDIT_OUT_COLUMNS, and real AUDIT_OUT_COLUMNS / raw+stride works', () => {
  assert.equal(DEFAULT_KERNEL_SOA_COLUMNS.boxFlags, AUDIT_OUT_COLUMNS.boxFlags);
  assert.equal(DEFAULT_KERNEL_SOA_COLUMNS.nodeId, AUDIT_OUT_COLUMNS.nodeId);
  assert.equal(DEFAULT_KERNEL_SOA_COLUMNS.lineCount, AUDIT_OUT_COLUMNS.lineCount);

  const count = 2;
  const raw = new Float32Array(count * AUDIT_OUTPUT_STRIDE);
  for (let i = 0; i < count; i += 1) {
    const p = i * AUDIT_OUTPUT_STRIDE;
    raw[p + AUDIT_OUT_COLUMNS.nodeId] = 10 + i;
    raw[p + AUDIT_OUT_COLUMNS.x] = 100 + i * 20;
    raw[p + AUDIT_OUT_COLUMNS.y] = 30;
    raw[p + AUDIT_OUT_COLUMNS.w] = 80;
    raw[p + AUDIT_OUT_COLUMNS.h] = 40;
    raw[p + AUDIT_OUT_COLUMNS.boxFlags] = i === 0 ? 7 : 3;
    raw[p + AUDIT_OUT_COLUMNS.lineCount] = 2;
  }
  const packed = { boxCount: count, stride: AUDIT_OUTPUT_STRIDE, nodeIds: new Uint32Array([10, 11]), nodeKeys: ['a', 'b'], raw };

  const viaRealColumns = readKernelSoa(packed, { columns: AUDIT_OUT_COLUMNS });
  assert.equal(viaRealColumns.flags(0), 7, 'flags read from AUDIT_OUT_COLUMNS.boxFlags, not 0');
  assert.equal(viaRealColumns.flags(1), 3);
  assert.equal(viaRealColumns.x(1), 120);

  const viaDefaultColumns = readKernelSoa(packed);
  assert.equal(viaDefaultColumns.flags(0), 7);
  assert.equal(viaDefaultColumns.flags(1), 3);

  const viaAlias = readKernelSoa(packed, { columns: { ...AUDIT_OUT_COLUMNS, flags: 10 } });
  assert.equal(viaAlias.flags(0), 7);
});

test('writeSoaBoxesToInstancePool writes edge-form rect at VEC_OFFSETS.RECT and content/baseline via configured slots', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'cardA', x: 10, y: 20, w: 100, h: 50, contentX: 14, contentY: 28, contentW: 92, contentH: 34, baselineY: 40 },
    { nodeKey: 'cardB', x: 130, y: 20, w: 80, h: 50 },
  ]);
  const mapping = {
    cardA: {
      instanceSlot: 0,
      colorRgba: [0.25, 0.5, 0.75, 1],
      primKind: 'ring',
      content: {
        byteOffset: VEC_OFFSETS.AUX0,
        baselineByteOffset: VEC_OFFSETS.AUX1,
        lineCountByteOffset: VEC_OFFSETS.PARAM_ROW,
      },
    },
    cardB: { slotIndexInPool: 1, contentOffset: VEC_OFFSETS.AUX2 },
  };
  const result = writeSoaBoxesToInstancePool(soa, mapping, {
    stride: VEC_STRIDE,
    slotSpan: VEC_STRIDE,
    capacitySlots: 4,
    poolByteOffset: 0,
    maxMergeGapBytes: 0,
  });

  assert.equal(result.slotSpan, VEC_STRIDE);
  assert.equal(result.writtenBoxes, 2);
  assert.equal(result.overflowCount, 0);
  const f32 = result.poolF32;
  assert.deepEqual(Array.from(f32.subarray(0, 4)), [10, 20, 110, 70]);
  assert.deepEqual(Array.from(f32.subarray(VEC_OFFSETS.COLOR / 4, VEC_OFFSETS.COLOR / 4 + 4)), [0.25, 0.5, 0.75, 1]);
  assert.equal(f32[VEC_OFFSETS.PRIM_PARAM / 4], 1);
  assert.deepEqual(Array.from(f32.subarray(VEC_OFFSETS.AUX0 / 4, VEC_OFFSETS.AUX0 / 4 + 4)), [14, 28, 106, 62]);
  assert.equal(f32[VEC_OFFSETS.AUX1 / 4], 40);
  assert.equal(f32[VEC_OFFSETS.PARAM_ROW / 4], 1);

  const bBase = 208 / 4;
  assert.deepEqual(Array.from(f32.subarray(bBase, bBase + 4)), [130, 20, 210, 70]);
  assert.deepEqual(
    Array.from(f32.subarray(bBase + VEC_OFFSETS.AUX2 / 4, bBase + VEC_OFFSETS.AUX2 / 4 + 4)),
    [134, 24, 206, 66],
  );

  const rel = writeSoaBoxesToInstancePool(soa, { cardA: { slotIndex: 0, originX: 10, originY: 20, localRect: true } }, {
    stride: VEC_STRIDE,
    slotSpan: VEC_STRIDE,
    capacitySlots: 2,
  });
  assert.deepEqual(Array.from(rel.poolF32.subarray(0, 4)), [0, 0, 100, 50]);
  assert.deepEqual(Array.from(rel.poolF32.subarray(VEC_OFFSETS.MAT_T / 4, VEC_OFFSETS.MAT_T / 4 + 2)), [10, 20]);
});

test('P1-4a: poolByteOffset != 0 keeps CPU slot 0 at poolBytes[0] while poolByteRanges and GPU dst use gpuByteOffset (no double offset)', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'n0', x: 11, y: 22, w: 33, h: 44, colorRgba: [1, 0, 0, 1] },
    { nodeKey: 'n1', x: 111, y: 122, w: 33, h: 44 },
  ]);
  const mapping = {
    n0: { instanceSlot: 0, colorRgba: [1, 0, 0, 1] },
    n1: { instanceSlot: 1, colorRgba: [0, 1, 0, 1] },
  };
  const writeRes = writeSoaBoxesToInstancePool(soa, mapping, {
    capacitySlots: 4,
    slotSpan: 256,
    poolByteOffset: 64,
  });
  assert.deepEqual(Array.from(writeRes.poolF32.subarray(0, 4)), [11, 22, 44, 66], 'CPU pool slot 0 starts at byte 0');
  assert.deepEqual(Array.from(writeRes.poolF32.subarray(64, 68)), [111, 122, 144, 166], 'CPU pool slot 1 starts at byte 256');
  for (const [s, e] of writeRes.poolByteRanges) {
    assert.ok(s >= 64, 'absolute poolByteRanges include poolByteOffset base 64');
    assert.ok(e <= 64 + 4 * 256);
  }

  // Bridge syncGpu with poolByteOffset = 64 (4-slot pool) and gpuByteOffset default (64):
  const gl = createRecordingMockGL();
  const bridge = createKernelSoaRenderBridge({ gl, capacitySlots: 4, slotSpan: 256, poolByteOffset: 64 });
  bridge.update(soa, mapping);
  const sync = bridge.syncGpu();
  assert.equal(sync.drawSubmissions[0].byteOffset, 64, 'draw submissions point at GPU gpuByteOffset base');
  assert.equal(bridge.uploader.orderBufferDataCalls, 0, 'never writes slotId indices to ELEMENT_ARRAY_BUFFER');

  const gpuBytes = bridge.uploader.buffer.gpuBytes;
  const read = simulateDrawArraysInstanced(gpuBytes, sync.drawSubmissions);
  assert.equal(read.instances.length, 2);
  assert.deepEqual(read.instances[0].localRectEdges, [11, 22, 44, 66], 'GPU offset 64 holds exact CPU slot 0 rect');
  assert.deepEqual(read.instances[1].localRectEdges, [111, 122, 144, 166], 'second packed instance holds CPU slot 1 rect');
  assert.deepEqual(read.instances[0].color, [1, 0, 0, 1]);
  assert.deepEqual(read.instances[1].color, [0, 1, 0, 1]);

  // Explicit gpuByteOffset independent of poolByteOffset (packedBaseByteOffset != gpuByteOffset too).
  const gl2 = createRecordingMockGL();
  const bridge2 = createKernelSoaRenderBridge({ gl: gl2, capacitySlots: 4, slotSpan: 256, poolByteOffset: 64, gpuByteOffset: 128 });
  bridge2.update(soa, mapping);
  const sync2 = bridge2.syncGpu();
  assert.equal(sync2.drawSubmissions[0].byteOffset, 128);
  const read2 = simulateDrawArraysInstanced(bridge2.uploader.buffer.gpuBytes, sync2.drawSubmissions);
  assert.deepEqual(read2.instances[0].localRectEdges, [11, 22, 44, 66], 'GPU offset 128 holds exact CPU slot 0 rect');
  assert.deepEqual(read2.instances[1].color, [0, 1, 0, 1]);
});

test('P1-4b: numeric shorthand slots are reserved before auto allocation; no silent slot overwrite or duplicate slotId', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'b0', x: 10, w: 10, h: 10, y: 0 },
    { nodeKey: 'b1', x: 20, w: 10, h: 10, y: 0 },
    { nodeKey: 'b2', x: 30, w: 10, h: 10, y: 0 },
    { nodeKey: 'b3', x: 40, w: 10, h: 10, y: 0 },
    { nodeKey: 'a3', x: 99, w: 15, h: 15, y: 5 },
  ]);
  const mapping = { b0: {}, b1: {}, b2: {}, b3: {}, a3: 3 };
  const res = writeSoaBoxesToInstancePool(soa, mapping, { capacitySlots: 8 });

  const slotsUsed = [];
  for (const k of Object.keys(mapping)) {
    slotsUsed.push(res.slotMap.get(k));
  }
  assert.equal(new Set(slotsUsed).size, 5, 'all 5 nodeKeys map to 5 distinct pool slots');
  assert.equal(res.slotMap.get('a3'), 3, 'a3 numeric shorthand claims reserved slot 3');
  assert.notEqual(res.slotMap.get('b3'), 3, 'b3 auto claim never takes reserved slot 3');

  // Verify slot 3 bytes belong to a3 (x=99), not b3 (x=40).
  const slot3Float = (3 * res.slotSpan) / 4;
  assert.equal(res.poolF32[slot3Float], 99);

  // commitFrame must succeed without duplicate slotId.
  const bridge = createKernelSoaRenderBridge({ capacitySlots: 8 });
  bridge.update(soa, mapping);
  const frame = bridge.commitFrame();
  assert.equal(frame.stats.instanceCount, 5);
});

test('P1-4b: slotCache reuse never collides with new explicit slot or exceeds capacitySlots (reassigns cleanly)', () => {
  const soaAB = makeSyntheticSoa([
    { nodeKey: 'A', x: 10, y: 0, w: 20, h: 20 },
    { nodeKey: 'B', x: 40, y: 0, w: 20, h: 20 },
  ]);
  const bridge = createKernelSoaRenderBridge({ capacitySlots: 8 });
  bridge.update(soaAB, { A: {}, B: {} });
  assert.equal(bridge.slotMap.get('A'), 0, 'A initially cached at slot 0');
  assert.equal(bridge.slotMap.get('B'), 1);

  // Frame 2: C explicitly claims slot 0 (plus numeric shorthand D: 1 collision with B).
  const soa3 = makeSyntheticSoa([
    { nodeKey: 'C', x: 200, y: 0, w: 30, h: 20 },
    { nodeKey: 'A', x: 10, y: 0, w: 20, h: 20 },
    { nodeKey: 'B', x: 40, y: 0, w: 20, h: 20 },
    { nodeKey: 'D', x: 300, y: 0, w: 25, h: 20 },
  ]);
  bridge.update(soa3, { C: { instanceSlot: 0 }, A: {}, B: {}, D: 1 });
  assert.equal(bridge.slotMap.get('C'), 0, 'C gets explicit slot 0');
  assert.equal(bridge.slotMap.get('D'), 1, 'D numeric shorthand gets reserved slot 1');
  assert.notEqual(bridge.slotMap.get('A'), 0, 'A moved away from colliding cached slot 0');
  assert.notEqual(bridge.slotMap.get('A'), bridge.slotMap.get('D'));
  assert.notEqual(bridge.slotMap.get('A'), bridge.slotMap.get('B'));
  assert.equal(new Set(Array.from(bridge.slotMap.values())).size, 4, 'all 4 pool slots unique');

  const frame = bridge.commitFrame();
  assert.equal(frame.stats.instanceCount, 4);

  // Also verify capacity bound: slotCache never allocates >= capacitySlots for auto claims.
  const smallBridge = createKernelSoaRenderBridge({ capacitySlots: 2 });
  smallBridge.update(makeSyntheticSoa([{ nodeKey: 'x', x: 0, y: 0, w: 5, h: 5 }]), { x: {} });
  assert.equal(smallBridge.slotMap.get('x'), 0);
  smallBridge.update(makeSyntheticSoa([
    { nodeKey: 'x', x: 0, y: 0, w: 5, h: 5 },
    { nodeKey: 'y', x: 10, y: 0, w: 5, h: 5 },
  ]), { x: { instanceSlot: 1 }, y: {} });
  assert.equal(smallBridge.slotMap.get('x'), 1);
  assert.equal(smallBridge.slotMap.get('y'), 0, 'y reuses free slot 0 instead of overflowing capacitySlots=2');
  assert.equal(smallBridge.lastWrite.overflowCount, 0);
});

test('P1-3: tex-b fields (RECT/UV_RECT/CLAMP/TINT/MAT/MAT_T_OP/T_PARAM) and default premult-over blend + 128B stride / 256B slotSpan', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 't0', x: 10, y: 20, w: 64, h: 32 },
    { nodeKey: 't1', x: 100, y: 20, w: 64, h: 32 },
  ]);

  // Explicit clamp, texLayer, filterParamRow, uvRect, texMode.
  const explicit = writeSoaBoxesToInstancePool(soa, {
    t0: {
      uvRect: [0.25, 0.5, 0.125, 0.25],
      clamp: [1, 2, 50, 20],
      texLayer: 3,
      filterParamRow: 7,
      texMode: 1,
      colorRgba: [0.5, 0.6, 0.7, 1],
      opacity: 0.9,
      auxU: 0.3,
      auxV: 0.4,
    },
  }, { defaultProgramFamily: 'tex-b', capacitySlots: 4 });

  assert.equal(explicit.slotSpan, DEFAULT_SLOT_SPAN);
  assert.equal(DEFAULT_SLOT_SPAN, 256);
  assert.equal(explicit.poolByteLength, 4 * 256, '4 slots * 256B span = 1024B');
  const f32 = explicit.poolF32;
  assert.deepEqual(Array.from(f32.slice(0, 4)), [10, 20, 74, 52], 'T_RECT @0');
  assert.deepEqual(Array.from(f32.slice(4, 8)), [0.25, 0.5, 0.125, 0.25], 'T_UV_RECT @16');
  assert.deepEqual(Array.from(f32.slice(8, 12)), [1, 2, 50, 20], 'T_CLAMP @32 respects spec.clamp');
  assert.deepEqual(Array.from(f32.slice(12, 16)), [0.5, Math.fround(0.6), Math.fround(0.7), 1], 'T_TINT @48');
  assert.deepEqual(Array.from(f32.slice(16, 20)), [1, 0, 0, 1], 'T_MAT_LINEAR @64');
  assert.deepEqual(Array.from(f32.slice(20, 24)), [0, 0, Math.fround(0.9), 1], 'T_MAT_T_OP @80 (C_x, C_y, opacity, texModeParam)');
  assert.deepEqual(Array.from(f32.slice(24, 28)), [3, 7, Math.fround(0.3), Math.fround(0.4)], 'T_PARAM @96 [texLayer, filterParamRow, auxU, auxV]');
  for (let i = 32; i < 64; i += 1) assert.equal(f32[i], 0, 'no writes beyond 128B TexInstance inside slot');

  // Default clamp from uvRect + texWidth/texHeight matches baseline computeTexelClamp formula.
  const uv = [0.125, 0.25, 0.25, 0.5];
  const byTexSize = writeSoaBoxesToInstancePool(soa, {
    t0: { uvRect: uv, texWidth: 256, texHeight: 128 },
    t1: { uvRect: [0.5, 0, 0.5, 1], texSize: [128, 64] },
  }, { defaultProgramFamily: 'tex-b', capacitySlots: 2 });
  const exp0 = new Float32Array(4);
  computeTexelClamp(uv[0], uv[1], uv[2], uv[3], 256, 128, exp0, 0);
  for (let k = 0; k < 4; k += 1) assert.equal(byTexSize.poolF32[8 + k], exp0[k]);
  const exp1 = new Float32Array(4);
  computeTexelClamp(0.5, 0, 0.5, 1, 128, 64, exp1, 0);
  for (let k = 0; k < 4; k += 1) assert.equal(byTexSize.poolF32[64 + 8 + k], exp1[k]);

  // Defaults when no texSize given: non-collapsing clamp (never all zeros) + texLayer 0 + filterParamRow -1.
  const defaultTex = writeSoaBoxesToInstancePool(soa, { t0: {} }, { defaultProgramFamily: 'tex-b', capacitySlots: 2 });
  const defClamp = defaultTex.poolF32.slice(8, 12);
  assert.ok(!(defClamp[0] === 0 && defClamp[1] === 0 && defClamp[2] === 0 && defClamp[3] === 0), 'default T_CLAMP must never be all 0 (which locks sampling to texel 0,0)');
  assert.equal(defaultTex.poolF32[24], 0);
  assert.equal(defaultTex.poolF32[25], -1);

  // buildDrawPlanFromSoa pure tex-b: ib stride = TEX_STRIDE (128), slotSpan = 256, blendMode = premult-over.
  const planTex = buildDrawPlanFromSoa(soa, { t0: { programFamily: 'tex-b' }, t1: { programFamily: 'tex-b' } });
  assert.equal(planTex.ib.runs[0].stride, TEX_STRIDE);
  assert.equal(planTex.ib.runs[0].runStride, TEX_STRIDE);
  assert.equal(planTex.ib.runs[0].byteLength, 2 * TEX_STRIDE);
  assert.equal(planTex.slotRange.get(1)[2], TEX_STRIDE);
  assert.equal(planTex.slotRange.get(1)[1], 256, 'slot 1 poolByteOffset = 1 * slotSpan(256)');
  assert.equal(planTex.ib.slotSpan, 256);
  assert.equal(planTex.plan.commands[0].blendMode, 'premult-over');
  const bk = unpackBatchKey(planTex.plan.commands[0].batchKeyWords);
  assert.equal(bk.blendState, 2, 'BLEND_STATE.PREMULT_OVER = 2');

  // vec-a default blendMode stays straight-alpha (blendState 0).
  const planVec = buildDrawPlanFromSoa(soa, { t0: {}, t1: {} });
  assert.equal(planVec.plan.commands[0].blendMode, 'straight-alpha');
});

test('P1-3: bridge({ programFamily: "tex-b" }) writes real 128B TexInstance layout into packed GPU and simulates draw correctly', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'img0', x: 40, y: 50, w: 80, h: 40 },
    { nodeKey: 'img1', x: 200, y: 60, w: 64, h: 32 },
  ]);
  const gl = createRecordingMockGL();
  const bridge = createKernelSoaRenderBridge({ gl, programFamily: 'tex-b', capacitySlots: 8 });
  bridge.update(soa, {
    img0: { uvRect: [0, 0, 0.5, 0.5], texWidth: 128, texHeight: 128, colorRgba: [1, 0.5, 0.25, 1], opacity: 0.75, texMode: 1, texLayer: 2 },
    img1: { uvRect: [0.5, 0.5, 0.5, 0.5], clamp: [64.5, 64.5, 127.5, 127.5], opacity: 1 },
  });
  const sync = bridge.syncGpu();
  assert.equal(sync.drawCalls, 1);
  assert.equal(sync.drawSubmissions[0].stride, TEX_STRIDE);
  assert.equal(sync.drawSubmissions[0].byteLength, 2 * TEX_STRIDE);
  assert.equal(sync.uploadBytes, 2 * TEX_STRIDE);

  const sim = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
  assert.equal(sim.instances.length, 2);
  const i0 = sim.instances[0];
  assert.equal(i0.programFamily, 'tex-b');
  assert.deepEqual(i0.screenRect, [40, 50, 80, 40]);
  assert.deepEqual(i0.uvRect, [0, 0, 0.5, 0.5]);
  assert.deepEqual(i0.clamp, [0.5, 0.5, Math.fround(0.5 * 128 - 0.5), Math.fround(0.5 * 128 - 0.5)]);
  assert.deepEqual(i0.color, [1, Math.fround(0.5), Math.fround(0.25), 1]);
  assert.ok(Math.abs(i0.opacity - 0.75) < 1e-6);
  assert.equal(i0.texMode, 1);
  assert.equal(i0.texLayer, 2);
  assert.equal(i0.filterParamRow, -1);
  assert.equal(sim.instances[1].color[3], 1);

  // UV texel sampling using shader formula clamp(u*texW, min, max) stays inside [64.5, 127.5] and reaches interior texels.
  const clampedInterior = sim.instances[1].clampTexel(0.75, 0.75, 128, 128);
  assert.deepEqual(clampedInterior, [96, 96]);
  const clampedBoundary = sim.instances[1].clampTexel(0.5, 0.5, 128, 128);
  assert.deepEqual(clampedBoundary, [64.5, 64.5], 'lower clamp clamps to 64.5 boundary, not 0');
  assert.notDeepEqual(clampedInterior, [0, 0], 'interior sampling is not locked to texel (0,0)');

  // Also verify no field patch overflow when stride=128, slotSpan=256 in writeSoaBoxesToInstancePool.
  const res = writeSoaBoxesToInstancePool(soa, { img0: { instanceSlot: 0 }, img1: { instanceSlot: 1 } }, {
    defaultProgramFamily: 'tex-b',
    slotSpan: 256,
    capacitySlots: 2,
  });
  assert.equal(res.stride, 128);
  assert.equal(res.slotSpan, 256);
  assert.ok(res.poolF32[64] !== 0, 'slot 1 img1 data placed at byte 256');
});

test('P2-4: writeSoaBoxesToInstancePool enforces slotSpan >= stride with RangeError instead of silently truncating', () => {
  const vecSoa = makeSyntheticSoa([{ nodeKey: 'v0', x: 0, y: 0, w: 10, h: 10 }]);
  assert.throws(() => writeSoaBoxesToInstancePool(vecSoa, { v0: {} }, {
    slotSpan: 128,
    stride: 208,
  }), RangeError);

  // vec entry in slotSpan 128 even without explicit options.stride must throw, never truncate to 128.
  assert.throws(() => writeSoaBoxesToInstancePool(vecSoa, { v0: {} }, {
    slotSpan: 128,
  }), RangeError);

  // Custom stride=208, slotSpan=256 works and keeps full 208B record per slot.
  const ok = writeSoaBoxesToInstancePool(vecSoa, { v0: {} }, { stride: 208, slotSpan: 256, capacitySlots: 2 });
  assert.equal(ok.stride, 208);
  assert.equal(ok.slotSpan, 256);
});

test('P2-1: buildPackedSubmissionsForPlan forwards coordinateSpace/poolByteOffset opts and defaults to order-ib auto', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'a', x: 0, y: 0, w: 20, h: 20 },
    { nodeKey: 'b', x: 50, y: 0, w: 20, h: 20 },
  ]);
  const built = buildDrawPlanFromSoa(soa, { a: { instanceSlot: 0 }, b: { instanceSlot: 1 } }, { slotSpan: 256 });
  // slotRange for slot 1 is [packIndex=1, slotByteOffsetInPool=256, stride=208].
  assert.deepEqual(Array.from(built.slotRange.get(1)), [1, 256, 208]);

  // coordinateSpace: 'pool' with pool absolute byte range [256, 272) maps to packed byte [208, 224).
  const viaPool = buildPackedSubmissionsForPlan(built.plan, new Map([[1, [[256, 272]]]]), {
    stride: 208,
    slotSpan: 256,
    coordinateSpace: 'pool',
  });
  assert.deepEqual(viaPool.map((s) => [s.byteOffset, s.byteLength]), [[208, 16]]);

  // Default coordinateSpace is 'auto' (order-ib native): instance-relative [0,16) on slot 1 -> [208,224).
  const viaAutoInstance = buildPackedSubmissionsForPlan(built.plan, new Map([[1, [[0, 16]]]]), {
    stride: 208,
    slotSpan: 256,
  });
  assert.deepEqual(viaAutoInstance.map((s) => [s.byteOffset, s.byteLength]), [[208, 16]]);

  // Default 'auto' also handles pool absolute range [256,272) without misreading it as instance-relative.
  const viaAutoPool = buildPackedSubmissionsForPlan(built.plan, new Map([[1, [[256, 272]]]]), {
    stride: 208,
    slotSpan: 256,
  });
  assert.deepEqual(viaAutoPool.map((s) => [s.byteOffset, s.byteLength]), [[208, 16]]);

  // poolByteOffset non-zero passed via opts is respected under explicit coordinateSpace: 'pool'.
  const builtOff = buildDrawPlanFromSoa(soa, { a: { instanceSlot: 0 }, b: { instanceSlot: 1 } }, { slotSpan: 256, poolByteOffset: 512 });
  assert.equal(builtOff.slotRange.get(1)[1], 512 + 256);
  const viaOff = buildPackedSubmissionsForPlan(builtOff.plan, new Map([[1, [[512 + 256, 512 + 272]]]]), {
    stride: 208,
    slotSpan: 256,
    coordinateSpace: 'pool',
    poolByteOffset: 512,
  });
  assert.deepEqual(viaOff.map((s) => [s.byteOffset, s.byteLength]), [[208, 16]]);
});

test('buildDrawPlanFromSoa merges adjacent same batchKey instances and splits on texture/clip/program/interleave', () => {
  const rows = [];
  for (let i = 0; i < 6; i += 1) rows.push({ nodeKey: `c${i}`, x: i * 40, y: 0, w: 30, h: 30 });
  const soa = makeSyntheticSoa(rows);

  const allSame = {};
  for (let i = 0; i < 6; i += 1) allSame[`c${i}`] = { instanceSlot: i, programFamily: 'vec-a', textureSet: 0, blendMode: 'straight-alpha' };
  const planSame = buildDrawPlanFromSoa(soa, allSame, { capacitySlots: 16 });
  assert.equal(planSame.drawCalls, 1);
  assert.equal(planSame.stats.instanceCount, 6);

  const halfTex = { ...allSame };
  for (let i = 3; i < 6; i += 1) halfTex[`c${i}`] = { ...halfTex[`c${i}`], textureSet: 7 };
  const planHalf = buildDrawPlanFromSoa(soa, halfTex, { capacitySlots: 16 });
  assert.equal(planHalf.drawCalls, 2);
  assert.deepEqual(planHalf.stats.commandCounts, [3, 3]);

  const interleave = { ...allSame };
  for (let i = 0; i < 6; i += 1) interleave[`c${i}`] = { ...interleave[`c${i}`], textureSet: i % 2 };
  const planInterleave = buildDrawPlanFromSoa(soa, interleave, { capacitySlots: 16 });
  assert.equal(planInterleave.drawCalls, 6);
});

test('overflow: explicit slots >= capacitySlots and negative slots counted, never corrupt other slot bytes', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'a', x: 0, y: 0, w: 10, h: 10 },
    { nodeKey: 'b', x: 20, y: 0, w: 10, h: 10 },
    { nodeKey: 'c', x: 40, y: 0, w: 10, h: 10 },
    { nodeKey: 'unmapped', x: 60, y: 0, w: 10, h: 10 },
  ]);
  const mapping = {
    a: { instanceSlot: 0 },
    b: { instanceSlot: 7 },
    c: { instanceSlot: -3 },
  };
  const res = writeSoaBoxesToInstancePool(soa, mapping, {
    capacitySlots: 2,
    mapUnmapped: false,
    overflowPolicy: 'count',
  });
  assert.equal(res.overflowCount, 2);
  assert.deepEqual(res.overflowSlots, [7]);
  assert.equal(res.unmappedCount, 1);
  assert.equal(res.writtenBoxes, 1);
  assert.equal(res.slotSpan, 256);
  const slot1Start = 256 / 4;
  for (let i = slot1Start; i < res.poolF32.length; i += 1) {
    assert.equal(res.poolF32[i], 0, 'overflow slots never write into other slot bytes');
  }
});

test('validation: invalid inputs throw deterministic RangeError/TypeError', () => {
  assert.throws(() => writeSoaBoxesToInstancePool(null, {}), TypeError);
  const soa = makeSyntheticSoa([{ nodeKey: 'a', x: 0, y: 0, w: 10, h: 10 }]);
  assert.throws(() => writeSoaBoxesToInstancePool(soa, { a: { slotIndex: 0, fields: [{ source: 'w', byteOffset: 208 }] } }), RangeError);
  assert.throws(() => writeSoaBoxesToInstancePool(soa, { a: { slotIndex: 0, primKind: 'bad-prim' } }), RangeError);
  assert.throws(() => buildDrawPlanFromSoa(soa, { a: { slotIndex: 0, textureSet: 70000 } }), RangeError);

  assert.equal(INSTANCE_FIELD_BYTE_OFFSETS.tex.clamp, TEX_OFFSETS.CLAMP);
  assert.equal(INSTANCE_FIELD_BYTE_OFFSETS.tex.texLayer, TEX_OFFSETS.PARAM);
});

test('smoke: standalone commitSceneBuilderFromSoa writes non-zero opacity & primParam into builder pool', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'k0', x: 5, y: 6, w: 50, h: 30 },
    { nodeKey: 'k1', x: 70, y: 6, w: 50, h: 30 },
  ]);
  const r = commitSceneBuilderFromSoa(soa, {
    k0: { primKind: 'ring', subFlags: 3, opacity: 0.6, colorRgba: [1, 0, 0, 1] },
    k1: { primKind: 'gradient', opacity: 1, colorRgba: [0, 1, 0, 1] },
  });
  const f32 = new Float32Array(r.poolBytes.buffer, r.poolBytes.byteOffset, Math.floor(r.poolBytes.byteLength / 4));
  assert.ok(Math.abs(f32[10] - 0.6) < 1e-5);
  assert.equal(f32[11], 1 + 3 * 256);
  assert.ok(Math.abs(f32[64 + 10] - 1) < 1e-6);
  assert.equal(f32[64 + 11], 2);
});
