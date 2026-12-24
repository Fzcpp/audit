import test from 'node:test';
import assert from 'node:assert/strict';
import { VEC_STRIDE, TEX_STRIDE } from '../../src/render-plan/order-ib.mjs';
import { VEC_OFFSETS } from '../../src/scene-assembler/scene-builder.mjs';
import { createAuditKernelSession, AUDIT_STATUS_OK } from '../../kernel/session.mjs';
import {
  createKernelSoaRenderBridge,
  buildDrawPlanFromSoa,
  writeSoaBoxesToInstancePool,
} from '../../src/render-plan/soa/index.mjs';
import {
  wasmBytes,
  createRecordingMockGL,
  simulateDrawArraysInstanced,
  makeHudCardsDescriptor,
  cardStyle,
  makeSyntheticSoa,
  createLcg,
} from './test-utils.mjs';

const RED = [1, 0, 0, 1];
const GREEN = [0, 1, 0, 1];
const BLUE = [0, 0, 1, 1];
const WHITE = [1, 1, 1, 1];

function assertColorApprox(actual, expected, label) {
  for (let i = 0; i < 4; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) < 1e-5, `${label}: color[${i}] ${actual[i]} != ${expected[i]}`);
  }
}

function assertRectApprox(actual, expected, label) {
  for (let i = 0; i < 4; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) < 1e-5, `${label}: rect[${i}] ${actual[i]} != ${expected[i]}`);
  }
}

function rectsEqual(a, b) {
  return Math.abs(a[0] - b[0]) < 1e-5 && Math.abs(a[1] - b[1]) < 1e-5
    && Math.abs(a[2] - b[2]) < 1e-5 && Math.abs(a[3] - b[3]) < 1e-5;
}

function soaRectByKey(soaInput, key) {
  const s = soaInput.boxesSoA || soaInput;
  const i = s.nodeKeys.indexOf(key);
  assert.ok(i >= 0, `nodeKey ${key} exists in SoA`);
  return [s.x[i], s.y[i], s.w[i], s.h[i]];
}

test('P1-1 ①: hidden card1 is never drawn — simulateDrawArraysInstanced from GPU ARRAY_BUFFER draws exactly [red, blue] with blue at instance 1 (pool & scene-builder modes)', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'card0', x: 10, y: 20, w: 80, h: 40 },
    { nodeKey: 'card1', x: 120, y: 20, w: 80, h: 40 },
    { nodeKey: 'card2', x: 230, y: 20, w: 80, h: 40 },
  ]);
  const mapping = {
    card0: { instanceSlot: 0, colorRgba: RED },
    card1: { instanceSlot: 1, colorRgba: GREEN, visible: false },
    card2: { instanceSlot: 2, colorRgba: BLUE },
  };

  for (const mode of ['pool', 'scene-builder']) {
    const gl = createRecordingMockGL();
    const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 16 });
    bridge.update(soa, mapping);
    const sync = bridge.syncGpu();
    const gpuBytes = bridge.uploader.buffer.gpuBytes;

    const sim = simulateDrawArraysInstanced(gpuBytes, sync.drawSubmissions);
    assert.equal(sync.drawCalls, 1, `${mode}: 1 draw call for 2 visible items`);
    assert.equal(sim.instances.length, 2, `${mode}: exactly 2 instances drawn from GPU VBO`);
    assertColorApprox(sim.instances[0].color, RED, `${mode} instance 0`);
    assertColorApprox(sim.instances[1].color, BLUE, `${mode} instance 1 (blue at second drawn instance)`);
    assert.deepEqual(sim.instances[0].screenRect, [10, 20, 80, 40], `${mode} instance 0 rect`);
    assert.deepEqual(sim.instances[1].screenRect, [230, 20, 80, 40], `${mode} blue rect at second drawn instance`);
    assert.ok(!sim.colors.some((c) => c[1] === 1 && c[0] === 0), `${mode}: green hidden color never drawn`);
    assert.equal(bridge.uploader.orderBufferDataCalls, 0, `${mode}: never uses ELEMENT_ARRAY_BUFFER for instance order`);

    // Toggle card1 back to visible -> now draws [red, green, blue].
    bridge.update(soa, {
      card0: { instanceSlot: 0, colorRgba: RED },
      card1: { instanceSlot: 1, colorRgba: GREEN, visible: true },
      card2: { instanceSlot: 2, colorRgba: BLUE },
    });
    const sync2 = bridge.syncGpu();
    const sim2 = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, sync2.drawSubmissions);
    assert.equal(sim2.instances.length, 3);
    assertColorApprox(sim2.instances[1].color, GREEN, `${mode} restored green at index 1`);
    assert.deepEqual(sim2.instances[1].screenRect, [120, 20, 80, 40]);
  }
});

test('P1-1 ②: non-contiguous explicit slots (hud→3, card0→1, card1→0) draw in exact draw plan order with no empty slot drawn', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'hud', x: 0, y: 0, w: 300, h: 40 },
    { nodeKey: 'card0', x: 0, y: 50, w: 60, h: 60 },
    { nodeKey: 'card1', x: 70, y: 50, w: 60, h: 60 },
  ]);
  const mapping = {
    hud: { instanceSlot: 3, colorRgba: [0.5, 0.5, 0.5, 1], zIndex: 1, positioned: true },
    card0: { instanceSlot: 1, colorRgba: BLUE, zIndex: 3, positioned: true },
    card1: { instanceSlot: 0, colorRgba: GREEN, zIndex: 2, positioned: true },
  };

  for (const mode of ['pool', 'scene-builder']) {
    const gl = createRecordingMockGL();
    const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 8 });
    bridge.update(soa, mapping);
    const sync = bridge.syncGpu();
    const sim = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
    assert.equal(sim.instances.length, 3, `${mode}: exactly 3 non-empty slots drawn`);
    assert.deepEqual(sim.instances.map((i) => i.screenRect), [
      [0, 0, 300, 40],
      [70, 50, 60, 60],
      [0, 50, 60, 60],
    ], `${mode}: draw order matches zIndex-sorted draw plan`);
    assertColorApprox(sim.instances[0].color, [0.5, 0.5, 0.5, 1], `${mode} hud`);
    assertColorApprox(sim.instances[1].color, GREEN, `${mode} card1`);
    assertColorApprox(sim.instances[2].color, BLUE, `${mode} card0`);
  }
});

test('P1-1 ③: zIndex reorder across 3 distinct textureSet runs (orderIndex=[2,0,1]) draws each run with its own instance rect/color/texture, never mismatched', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'a', x: 0, y: 0, w: 40, h: 40 },
    { nodeKey: 'b', x: 100, y: 0, w: 40, h: 40 },
    { nodeKey: 'c', x: 200, y: 0, w: 40, h: 40 },
  ]);
  const mappingA = {
    a: { instanceSlot: 0, textureSet: 11, colorRgba: RED, positioned: true, zIndex: 1 },
    b: { instanceSlot: 1, textureSet: 22, colorRgba: GREEN, positioned: true, zIndex: 2 },
    c: { instanceSlot: 2, textureSet: 33, colorRgba: BLUE, positioned: true, zIndex: 3 },
  };

  for (const mode of ['pool', 'scene-builder']) {
    const gl = createRecordingMockGL();
    const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 8 });
    bridge.update(soa, mappingA);
    bridge.syncGpu();

    // Reorder zIndex: c(z1) -> a(z2) -> b(z3), expected draw order [c, a, b].
    const mappingB = {
      a: { ...mappingA.a, zIndex: 2 },
      b: { ...mappingA.b, zIndex: 3 },
      c: { ...mappingA.c, zIndex: 1 },
    };
    bridge.update(soa, mappingB);
    const sync = bridge.syncGpu();
    assert.equal(sync.drawCalls, 3, `${mode}: 3 distinct texture runs`);
    assert.equal(sync.orderIndex.length, 3);

    const sim = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
    assert.equal(sim.byDraw.length, 3);
    // Run 0 must draw c (blue, texture 33, rect x=200), run 1 draws a (red, texture 11, x=0), run 2 draws b (green, texture 22, x=100).
    assert.deepEqual(sim.byDraw[0].instances.map((i) => i.screenRect[0]), [200]);
    assert.deepEqual(sim.byDraw[0].instances[0].textureSet, [33, 0]);
    assertColorApprox(sim.byDraw[0].instances[0].color, BLUE, `${mode} run0 c blue`);

    assert.deepEqual(sim.byDraw[1].instances.map((i) => i.screenRect[0]), [0]);
    assert.deepEqual(sim.byDraw[1].instances[0].textureSet, [11, 0]);
    assertColorApprox(sim.byDraw[1].instances[0].color, RED, `${mode} run1 a red`);

    assert.deepEqual(sim.byDraw[2].instances.map((i) => i.screenRect[0]), [100]);
    assert.deepEqual(sim.byDraw[2].instances[0].textureSet, [22, 0]);
    assertColorApprox(sim.byDraw[2].instances[0].color, GREEN, `${mode} run2 b green`);

    // Now reorder to [b, c, a] and confirm again.
    bridge.update(soa, {
      a: { ...mappingA.a, zIndex: 30 },
      b: { ...mappingA.b, zIndex: 10 },
      c: { ...mappingA.c, zIndex: 20 },
    });
    const sync2 = bridge.syncGpu();
    const sim2 = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, sync2.drawSubmissions);
    assertColorApprox(sim2.byDraw[0].instances[0].color, GREEN, `${mode} 2nd reorder run0 = b green`);
    assert.deepEqual(sim2.byDraw[0].instances[0].textureSet, [22, 0]);
    assertColorApprox(sim2.byDraw[1].instances[0].color, BLUE, `${mode} 2nd reorder run1 = c blue`);
    assert.deepEqual(sim2.byDraw[1].instances[0].textureSet, [33, 0]);
    assertColorApprox(sim2.byDraw[2].instances[0].color, RED, `${mode} 2nd reorder run2 = a red`);
    assert.deepEqual(sim2.byDraw[2].instances[0].textureSet, [11, 0]);
  }
});

test('P1-1 ④: packed GPU upload after single card width delta uploads tiny fraction of packed stream, leaves unaffected packed instances unchanged, and draws exact latest SoA rects', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  const mount = session.mountTree('packed-l1', makeHudCardsDescriptor());
  assert.equal(mount.status, AUDIT_STATUS_OK);

  for (const mode of ['pool', 'scene-builder']) {
    const gl = createRecordingMockGL();
    const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 32, maxMergeGapBytes: 0, uploaderMergeGapBytes: 0 });
    const mapping = {
      hud: { instanceSlot: 0, colorRgba: [0.4, 0.4, 0.4, 1] },
      card0: { instanceSlot: 1, colorRgba: RED },
      card1: { instanceSlot: 2, colorRgba: GREEN },
      card2: { instanceSlot: 3, colorRgba: BLUE },
      card3: { instanceSlot: 4, colorRgba: [1, 1, 0, 1] },
      card4: { instanceSlot: 5, colorRgba: [1, 0, 1, 1] },
    };
    // Session SoA typed arrays are live views into session._soa; mount a fresh session per mode and snapshot initial rects.
    const sessionMode = await createAuditKernelSession(wasmBytes());
    const mountMode = sessionMode.mountTree(`packed-l1-${mode}`, makeHudCardsDescriptor());
    bridge.update(mountMode.boxesSoA, mapping);
    bridge.markAllDirty();
    const initial = bridge.syncGpu({ planResult: bridge.commitFrame() });
    assert.equal(initial.drawSubmissions.reduce((acc, d) => acc + d.count, 0), 6);
    const initialRectsMap = new Map(['hud', 'card0', 'card1', 'card2', 'card3', 'card4'].map((k) => {
      const s = mountMode.boxesSoA;
      const i = s.nodeKeys.indexOf(k);
      return [k, [s.x[i], s.y[i], s.w[i], s.h[i]]];
    }));

    const gpuBuffer = bridge.uploader.buffer.gpuBytes;
    const beforeGpuSnapshot = new Uint8Array(gpuBuffer);

    // Simulate real draw call through mock GL drawArraysInstanced method using each drawSubmissions entry.
    for (const d of initial.drawSubmissions) gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, d.count);
    assert.equal(gl.drawArraysInstancedCalls.length, initial.drawSubmissions.length);
    assert.equal(gl.drawArraysInstancedCalls.reduce((acc, c) => acc + c.instanceCount, 0), 6);

    // Delta on card2 width 120 -> 135.
    const delta = sessionMode.updateDelta(`packed-l1-${mode}`, { nodes: [{ key: 'card2', style: cardStyle(135) }] });
    assert.equal(delta.kind, 'delta');
    bridge.update(delta.boxesSoA, mapping);
    gl.subDataEvents.length = 0;

    const sync = bridge.syncGpu();
    const fullPackedBytes = 6 * VEC_STRIDE; // 1248B for 6 packed instances
    const uploadedBytes = sync.uploadBytes;
    assert.ok(uploadedBytes < fullPackedBytes * 0.25, `${mode}: packed upload ${uploadedBytes}B << 25% of ${fullPackedBytes}B`);
    assert.equal(bridge.uploader.orderBufferDataCalls, 0, `${mode}: 0 ELEMENT_ARRAY_BUFFER writes`);

    // Unaffected packed instances' GPU bytes unchanged: all packed instances except card2's position in draw order are untouched.
    const simBefore = simulateDrawArraysInstanced(beforeGpuSnapshot, initial.drawSubmissions);
    const simAfter = simulateDrawArraysInstanced(gpuBuffer, sync.drawSubmissions);
    assert.equal(simAfter.instances.length, 6);
    for (let idx = 0; idx < simAfter.instances.length; idx += 1) {
      const matchKey = ['hud', 'card0', 'card1', 'card2', 'card3', 'card4'].find((k) => rectsEqual(simBefore.instances[idx].screenRect, initialRectsMap.get(k)));
      assert.ok(matchKey, `${mode}: drawn instance ${idx} matches one of the 6 kernel boxes`);
      assert.ok(rectsEqual(simAfter.instances[idx].screenRect, soaRectByKey(delta, matchKey)), `${mode}: drawn instance ${idx} rect equals latest kernel SoA for ${matchKey}`);
      if (matchKey !== 'card2') {
        assert.deepEqual(simAfter.instances[idx].color, simBefore.instances[idx].color, `${mode}: non-changed instance color unchanged`);
        const b0 = simBefore.instances[idx].byteOffset;
        assert.deepEqual(gpuBuffer.subarray(b0, b0 + VEC_STRIDE), beforeGpuSnapshot.subarray(b0, b0 + VEC_STRIDE), `${mode}: packed GPU bytes for unchanged instance ${idx} untouched`);
      } else {
        assert.notDeepEqual(simAfter.instances[idx].screenRect[2], simBefore.instances[idx].screenRect[2], `${mode}: card2 width changed on GPU`);
        assert.equal(simAfter.instances[idx].screenRect[2], 135);
      }
    }

    const instSubEvents = gl.subDataForBuffer(bridge.uploader.buffer, gl.ARRAY_BUFFER);
    const totalSubBytes = instSubEvents.reduce((acc, ev) => acc + ev.byteLength, 0);
    assert.equal(totalSubBytes, sync.uploadBytes, `${mode}: gl.bufferSubData bytes equal sync.uploadBytes`);
    sessionMode.disposeAll();
  }

  session.disposeAll();
});

test('③a original L1 invariant: only changed slot dirty in CPU pool (8B), sibling slots 0 dirty, unrelated kernel patch uploads 0B', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  const mount = session.mountTree('l1-invariant', makeHudCardsDescriptor());
  const mapping = {
    hud: { instanceSlot: 0, contentOffset: VEC_OFFSETS.AUX0 },
    card0: { instanceSlot: 1, contentOffset: VEC_OFFSETS.AUX0 },
    card1: { instanceSlot: 2, contentOffset: VEC_OFFSETS.AUX0 },
    card2: { instanceSlot: 3, contentOffset: VEC_OFFSETS.AUX0 },
    card3: { instanceSlot: 4, contentOffset: VEC_OFFSETS.AUX0 },
    card4: { instanceSlot: 5, contentOffset: VEC_OFFSETS.AUX0 },
  };
  const bridge = createKernelSoaRenderBridge({ capacitySlots: 32, slotSpan: VEC_STRIDE, maxMergeGapBytes: 0 });
  bridge.update(mount.boxesSoA, mapping);
  const beforePool = bridge.poolBytes.slice();

  const delta1 = session.updateDelta('l1-invariant', { nodes: [{ key: 'card2', style: cardStyle(135) }] });
  const w1 = bridge.update(delta1.boxesSoA, mapping);
  assert.deepEqual(w1.dirtySlots, [3]);
  assert.deepEqual(w1.dirtyRangesBySlot.get(3), [[VEC_OFFSETS.RECT + 8, VEC_OFFSETS.RECT + 12], [VEC_OFFSETS.AUX0 + 8, VEC_OFFSETS.AUX0 + 12]]);
  assert.equal(w1.dirtyBytes, 8);
  assert.ok(w1.dirtyBytes / (32 * 256) < 0.01);
  // Verify pool bytes outside [slot3 base, slot3 base+208) are byte-identical to beforePool.
  const s3Base = 3 * bridge.slotSpan;
  for (let i = 0; i < beforePool.length; i += 1) {
    if (i >= s3Base && i < s3Base + 208) continue;
    assert.equal(bridge.poolBytes[i], beforePool[i], `byte ${i} outside card2 slot unchanged`);
  }

  // Unrelated patch to unmapped 'app' -> 0 dirty bytes.
  const delta2 = session.updateDelta('l1-invariant', {
    nodes: [{ key: 'app', style: { display: 'block', boxSizing: 'border-box', width: '800px', height: '640px' } }],
  });
  const w2 = bridge.update(delta2.boxesSoA, mapping);
  assert.equal(w2.dirtyBytes, 0);
  assert.equal(w2.dirtySlots.length, 0);

  session.disposeAll();
});

test('P1-2 (a): scene-builder mode writes real opacity (@40) and primParam (@44) to GPU; non-zero draw colors & ring/gradient primModes verified from GPU', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'a', x: 10, y: 20, w: 100, h: 40 },
    { nodeKey: 'b', x: 140, y: 20, w: 100, h: 40 },
    { nodeKey: 'c', x: 270, y: 20, w: 100, h: 40 },
  ]);
  const mapping = {
    a: { primKind: 'ring', subFlags: 2, opacity: 0.8, colorRgba: [1, 0, 0, 1], insets: 3 },
    b: { primKind: 'gradient', subFlags: 0, opacity: 1, colorRgba: [0, 1, 0, 1], paramRow: 5 },
    c: { primKind: 'fill', opacity: 0.5, colorRgba: [0, 0, 1, 1] },
  };
  const gl = createRecordingMockGL();
  const bridge = createKernelSoaRenderBridge({ gl, mode: 'scene-builder', capacitySlots: 16 });
  bridge.update(soa, mapping);
  const sync = bridge.syncGpu();

  const sim = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
  assert.equal(sim.instances.length, 3);
  assert.ok(Math.abs(sim.instances[0].opacity - 0.8) < 1e-5, 'opacity @40 = 0.8 on GPU, not 0');
  assert.equal(sim.instances[0].primMode, 1, 'ring primMode = 1 on GPU');
  assert.equal(sim.instances[0].subFlags, 2, 'subFlags = 2 encoded in primParam high bits');
  assert.ok(Math.abs(sim.instances[1].opacity - 1) < 1e-6);
  assert.equal(sim.instances[1].primMode, 2, 'gradient primMode = 2 on GPU');
  assert.ok(Math.abs(sim.instances[2].opacity - 0.5) < 1e-5);
  assert.equal(sim.instances[2].primMode, 0);

  // Also pool mode produces the exact same opacity/primParam sequence on GPU.
  const bridgePool = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode: 'pool', capacitySlots: 16 });
  bridgePool.update(soa, mapping);
  const syncPool = bridgePool.syncGpu();
  const simPool = simulateDrawArraysInstanced(bridgePool.uploader.buffer.gpuBytes, syncPool.drawSubmissions);
  assert.deepEqual(simPool.instances.map((i) => [Math.round(i.opacity * 1000), i.primParam]), sim.instances.map((i) => [Math.round(i.opacity * 1000), i.primParam]));

  // content { byteOffset, layout: 'xywh' } honored in both modes on GPU.
  const contentMap = {
    a: { content: { byteOffset: VEC_OFFSETS.AUX1, layout: 'xywh' }, opacity: 0.9 },
    b: { content: { byteOffset: VEC_OFFSETS.AUX1, layout: 'edges' }, opacity: 1 },
  };
  for (const mode of ['pool', 'scene-builder']) {
    const b = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode, capacitySlots: 8 });
    b.update(soa, { a: contentMap.a, b: contentMap.b });
    b.syncGpu();
    const simC = simulateDrawArraysInstanced(b.uploader.buffer.gpuBytes, b.syncGpu().drawSubmissions);
    const f32 = b.getPoolF32();
    const slotA = b.getPoolSlotForKey('a');
    const baseF = (slotA * b.slotSpan) / 4;
    // Read from GPU backing store directly:
    const gpuBytes = b.uploader.buffer.gpuBytes;
    const drawBase = b.lastUploadStats.drawSubmissions[0].byteOffset;
    const gf = new DataView(gpuBytes.buffer, gpuBytes.byteOffset + drawBase + VEC_OFFSETS.AUX1, 16);
    const gpuVals = [gf.getFloat32(0, true), gf.getFloat32(4, true), gf.getFloat32(8, true), gf.getFloat32(12, true)];
    assert.deepEqual(gpuVals, [soa.contentX[0], soa.contentY[0], soa.contentW[0], soa.contentH[0]], `${mode}: content xywh layout on GPU`);
    assert.equal(simC.instances.length, 2);
    void f32; void baseF;
  }
});

test('P1-2 (b): pool vs scene-builder drawCalls & barrier parity for clipChain/clipSetId/passIsland/scissorId/fragVariant/barrier/blendState/unbatchable', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'a', x: 0, y: 0, w: 50, h: 40 },
    { nodeKey: 'b', x: 60, y: 0, w: 50, h: 40 },
    { nodeKey: 'c', x: 120, y: 0, w: 50, h: 40 },
    { nodeKey: 'd', x: 180, y: 0, w: 50, h: 40 },
  ]);

  const scenarios = [
    { name: 'same batchKey merges', map: { a: {}, b: {}, c: {}, d: {} }, expectMinDraw: 1, expectExact: 1 },
    { name: 'clipChain differs', map: { a: { clipChain: [{ rect: [0, 0, 200, 200] }] }, b: { clipChain: [{ rect: [0, 0, 100, 100] }] }, c: {}, d: {} }, expectMinDraw: 2 },
    { name: 'clipSetId differs', map: { a: { clipSetId: 7 }, b: { clipSetId: 8 }, c: {}, d: {} }, expectMinDraw: 2 },
    { name: 'passIsland differs', map: { a: { passIsland: { kind: 'group', id: 1 } }, b: { passIsland: { kind: 'group', id: 2 } }, c: {}, d: {} }, expectMinDraw: 2 },
    { name: 'passIsland bare number', map: { a: { passIsland: 1 }, b: { passIsland: 2 }, c: { passIsland: 1 }, d: {} }, expectMinDraw: 2 },
    { name: 'scissorId differs', map: { a: { scissorId: 4 }, b: { scissorId: 5 }, c: {}, d: {} }, expectMinDraw: 2 },
    { name: 'fragVariant differs', map: { a: { fragVariant: 3 }, b: { fragVariant: 4 }, c: {}, d: {} }, expectMinDraw: 2 },
    { name: 'explicit barrier', map: { a: {}, b: { barrier: 'custom', barrierKind: 'custom' }, c: {}, d: {} }, expectMinDraw: 2 },
    { name: 'barrier true + kind', map: { a: {}, b: { barrier: true, barrierKind: 'barrier' }, c: {}, d: {} }, expectMinDraw: 2 },
    { name: 'blendState differs', map: { a: { blendState: 0 }, b: { blendState: 2 }, c: {}, d: {} }, expectMinDraw: 2 },
    { name: 'unbatchable all', map: { a: { unbatchable: true }, b: { unbatchable: true }, c: { unbatchable: true }, d: { unbatchable: true } }, expectMinDraw: 4, expectExact: 4 },
    { name: 'textureSet interleave', map: { a: { textureSet: 1 }, b: { textureSet: 2 }, c: { textureSet: 1 }, d: { textureSet: 2 } }, expectMinDraw: 4 },
  ];

  for (const sc of scenarios) {
    const bp = createKernelSoaRenderBridge({ capacitySlots: 16 });
    bp.update(soa, sc.map);
    const fp = bp.commitFrame();

    const bs = createKernelSoaRenderBridge({ mode: 'scene-builder', capacitySlots: 16 });
    bs.update(soa, sc.map);
    const fs = bs.commitFrame();

    assert.equal(fp.drawCalls, fs.drawCalls, `${sc.name}: drawCalls equal (pool=${fp.drawCalls}, sb=${fs.drawCalls})`);
    assert.ok(fp.drawCalls >= sc.expectMinDraw, `${sc.name}: drawCalls >= ${sc.expectMinDraw}`);
    if (sc.expectExact !== undefined) assert.equal(fp.drawCalls, sc.expectExact);

    const nonBarrierCmds = (plan) => plan.commands.filter((c) => c.kind !== 'barrier');
    assert.deepEqual(nonBarrierCmds(fp.plan).map((c) => c.batchKeyWords), nonBarrierCmds(fs.plan).map((c) => c.batchKeyWords), `${sc.name}: per-run batchKeyWords identical`);
    assert.deepEqual(nonBarrierCmds(fp.plan).map((c) => c.count), nonBarrierCmds(fs.plan).map((c) => c.count), `${sc.name}: per-run counts identical`);

    if (sc.name === 'passIsland differs' || sc.name === 'explicit barrier' || sc.name === 'barrier true + kind') {
      assert.equal(fp.plan.barrierCount, fs.plan.barrierCount, `${sc.name}: barrierCount equal (pool=${fp.plan.barrierCount}, sb=${fs.plan.barrierCount})`);
      assert.ok(fp.plan.barrierCount > 0, `${sc.name}: barrierCount non-zero`);
    }
  }
});

test('P2-3: scene-builder mode stable slotMap on repeated color changes, no duplicate componentId on slot reuse/removal, removed slots zeroed & marked dirty, real overflowCount', () => {
  const gl = createRecordingMockGL();
  const bridge = createKernelSoaRenderBridge({ gl, mode: 'scene-builder', capacitySlots: 16, maxMergeGapBytes: 0 });
  const soa = makeSyntheticSoa([
    { nodeKey: 'A', x: 10, y: 10, w: 60, h: 40 },
    { nodeKey: 'B', x: 100, y: 10, w: 60, h: 40 },
  ]);

  // Change A's color 5 times: scene pool slot for A never drifts.
  let firstSlot = null;
  for (let i = 1; i <= 5; i += 1) {
    bridge.update(soa, {
      A: { instanceSlot: 0, colorRgba: [i / 5, 0.1, 0.2, 1] },
      B: { instanceSlot: 1, colorRgba: BLUE },
    });
    bridge.commitFrame();
    const slot = bridge.getPoolSlotForKey('A');
    assert.notEqual(slot, null);
    if (firstSlot === null) firstSlot = slot;
    assert.equal(slot, firstSlot, `color update ${i} keeps scene slot stable at ${firstSlot}`);
  }

  // Remove A, map B to instanceSlot 0, then introduce new C: no duplicate componentId, stable slotMap.
  const soaBC = makeSyntheticSoa([
    { nodeKey: 'B', x: 100, y: 10, w: 60, h: 40 },
    { nodeKey: 'C', x: 200, y: 10, w: 60, h: 40 },
  ]);
  bridge.update(soaBC, { B: { instanceSlot: 0, colorRgba: GREEN } });
  bridge.commitFrame();
  bridge.update(soaBC, {
    B: { instanceSlot: 0, colorRgba: GREEN },
    C: { instanceSlot: 1, colorRgba: RED },
  });
  const frameC = bridge.commitFrame();
  assert.equal(frameC.drawCalls, 1, 'B and C share batchKey -> 1 merged draw');
  assert.equal(frameC.stats.instanceCount, 2, 'exactly 2 instances (B and C) in draw plan');
  assert.deepEqual(Array.from(frameC.orderIndex), [bridge.getSlotIdForKey('B'), bridge.getSlotIdForKey('C')]);

  // Remove B entirely: its pool bytes in builder are zeroed and marked dirty (and absent from draw plan in packed GPU).
  const removedSlotB = bridge.getPoolSlotForKey('B');
  bridge.update(soaBC, { C: { instanceSlot: 0, colorRgba: RED } });
  bridge.commitFrame();
  const pending = bridge.getDirtyByteRanges({ mergeGapBytes: 0 });
  assert.ok(pending.dirtyRangesBySlot.has(removedSlotB), 'removed B slot bytes marked dirty for zeroing');
  const slotBStart = removedSlotB * bridge.slotSpan;
  for (let i = 0; i < bridge.sceneBuilder.slotStride; i += 1) {
    assert.equal(bridge.getPoolBytes()[slotBStart + i], 0, 'removed slot pool byte is zeroed');
  }

  // Overflow count in scene-builder mode reflects real capacity limit rather than hardcoded 0.
  const smallBridge = createKernelSoaRenderBridge({ mode: 'scene-builder', capacitySlots: 1, gl: createRecordingMockGL() });
  const wSmall = smallBridge.update(soa, { A: { colorRgba: RED }, B: { colorRgba: BLUE } });
  assert.equal(wSmall.overflowCount, 1, 'scene-builder overflowCount reflects capacitySlots limit');
  assert.equal(wSmall.unmappedCount, 0);

  // Packed GPU draw only contains C (red), never ghost B.
  smallBridge.markAllDirty();
  const syncSmall = smallBridge.syncGpu();
  const simSmall = simulateDrawArraysInstanced(smallBridge.uploader.buffer.gpuBytes, syncSmall.drawSubmissions);
  assert.equal(simSmall.instances.length, 1);
  assertColorApprox(simSmall.instances[0].color, RED, 'capacity-limited scene-builder draws only included item');
});

test('③b 30 random kernel layout deltas: simulated GPU draw rects equal kernel SoA in draw order, batch merging & negative controls hold', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  const mount = session.mountTree('fuzz2', makeHudCardsDescriptor());
  assert.equal(mount.status, AUDIT_STATUS_OK);

  const mapping = {
    hud: { instanceSlot: 0, colorRgba: [0.2, 0.2, 0.2, 1] },
    card0: { instanceSlot: 1, colorRgba: [1, 0, 0, 1] },
    card1: { instanceSlot: 2, colorRgba: [0, 1, 0, 1] },
    card2: { instanceSlot: 3, colorRgba: [0, 0, 1, 1] },
    card3: { instanceSlot: 4, colorRgba: [1, 1, 0, 1] },
    card4: { instanceSlot: 5, colorRgba: [1, 0, 1, 1] },
  };
  const gl = createRecordingMockGL();
  const bridge = createKernelSoaRenderBridge({ gl, capacitySlots: 16, maxMergeGapBytes: 0 });
  bridge.update(mount.boxesSoA, mapping);
  bridge.markAllDirty();
  bridge.syncGpu();

  const rand = createLcg(0x20261225);
  const cardWidths = [120, 120, 120, 120, 120];
  const tracksPx = [140, 140, 140, 140, 140];
  let columnGapPx = 16;

  for (let round = 0; round < 30; round += 1) {
    const cardIdx = Math.floor(rand() * 5);
    cardWidths[cardIdx] = 60 + Math.floor(rand() * 70);
    if (rand() > 0.7) tracksPx[cardIdx] = 130 + Math.floor(rand() * 30);
    if (round % 5 === 4) columnGapPx = 8 + Math.floor(rand() * 20);

    const permuteOrder = round % 6 === 5;
    const gridTemplateColumns = tracksPx.map((t) => `${t}px`).join(' ');
    const nodesPatch = [
      {
        key: 'grid',
        style: { display: 'grid', boxSizing: 'border-box', width: '760px', gridTemplateColumns, rowGap: '16px', columnGap: `${columnGapPx}px` },
      },
      ...cardWidths.map((w, i) => {
        const node = { key: `card${i}`, style: cardStyle(w) };
        if (permuteOrder) node.order = (5 - i) % 5;
        return node;
      }),
    ];

    const res = session.updateDelta('fuzz2', { nodes: nodesPatch });
    assert.equal(res.status, AUDIT_STATUS_OK);
    bridge.update(res.boxesSoA, mapping);
    const sync = bridge.syncGpu();

    // Simulate real draw from mock GL backing store and verify every drawn rect exists in kernel SoA and every visible mapped box is drawn exactly once.
    const sim = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
    assert.equal(sim.instances.length, 6, `round ${round}: 6 visible mapped boxes drawn`);
    assert.equal(sync.drawCalls, 1, `round ${round}: same batchKey merges to 1 draw`);
    assert.equal(sync.uploadBytes < 6 * VEC_STRIDE * 0.5 || permuteOrder, true, `round ${round}: non-reorder L1 deltas upload partial packed bytes`);

    const expectedRects = ['hud', 'card0', 'card1', 'card2', 'card3', 'card4'].map((k) => soaRectByKey(res, k));
    for (const expected of expectedRects) {
      const matches = sim.rects.filter((r) => rectsEqual(r, expected)).length;
      assert.equal(matches, 1, `round ${round}: kernel rect [${expected}] drawn exactly once (matches=${matches})`);
    }

    // Negative control on batching: different textureSet for half the cards splits runs.
    const altMapping = { ...mapping };
    altMapping.card1 = { ...mapping.card1, textureSet: 77 };
    altMapping.card3 = { ...mapping.card3, textureSet: 77 };
    const altPlan = buildDrawPlanFromSoa(res.boxesSoA, altMapping, { capacitySlots: 16 });
    assert.ok(altPlan.drawCalls > sync.drawCalls, `round ${round}: texture difference increases drawCalls`);
  }

  session.disposeAll();
});

test('③c overflow & unmapped new kernel boxes: packed GPU never corrupts existing slots, grow policy expands cleanly', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  const mount = session.mountTree('grow2', makeHudCardsDescriptor());
  const partialMapping = {
    hud: { instanceSlot: 0 },
    card0: { instanceSlot: 1 },
    card1: { instanceSlot: 2 },
    card2: { instanceSlot: 3 },
  };
  const bridge = createKernelSoaRenderBridge({ capacitySlots: 4, overflowPolicy: 'count', gl: createRecordingMockGL() });
  bridge.update(mount.boxesSoA, partialMapping);

  const inserted = session.updateDelta('grow2', {
    ops: [
      { op: 'insertNode', key: 'extra0', parentKey: 'grid', order: 5, style: cardStyle(90) },
      { op: 'insertNode', key: 'extra1', parentKey: 'grid', order: 6, style: cardStyle(70) },
    ],
  });
  const expandedMapping = {
    ...partialMapping,
    extra0: { instanceSlot: 10 },
    extra1: { instanceSlot: 11 },
  };

  const beforePool = bridge.poolF32.slice();
  bridge.update(inserted.boxesSoA, expandedMapping);
  assert.equal(bridge.lastWrite.overflowCount, 2);
  assert.deepEqual(bridge.lastWrite.overflowSlots, [10, 11]);
  assert.deepEqual(bridge.poolF32, beforePool, 'overflow slots do not modify any existing pool bytes');

  // Overflow items still get draw plan items if commitFrame runs? Pool mode draw plan with capacitySlots skips overflow slots -> assert drawn rects only match mapped slots.
  const syncOverflow = bridge.syncGpu({ planResult: bridge.commitFrame() });
  const simOverflow = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, syncOverflow.drawSubmissions);
  for (const inst of simOverflow.instances) {
    assert.ok(!rectsEqual(inst.screenRect, soaRectByKey(inserted, 'extra0')) && !rectsEqual(inst.screenRect, soaRectByKey(inserted, 'extra1')), 'overflow boxes not written into packed VBO');
  }

  // grow policy expands CPU pool and GPU VBO cleanly.
  bridge.overflowPolicy = 'grow';
  bridge.update(inserted.boxesSoA, expandedMapping);
  assert.equal(bridge.lastWrite.overflowCount, 0);
  assert.ok(bridge.capacitySlots >= 12);
  const syncGrow = bridge.syncGpu();
  const simGrow = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, syncGrow.drawSubmissions);
  assert.ok(simGrow.rects.some((r) => rectsEqual(r, soaRectByKey(inserted, 'extra0'))), 'grown GPU VBO draws extra0 at its kernel rect');
  assert.ok(simGrow.rects.some((r) => rectsEqual(r, soaRectByKey(inserted, 'extra1'))), 'grown GPU VBO draws extra1 at its kernel rect');

  // Standalone writeSoaBoxesToInstancePool overflowPolicy grow also works.
  const standalone = writeSoaBoxesToInstancePool(inserted.boxesSoA, expandedMapping, {
    poolF32: new Float32Array(2 * 64),
    capacitySlots: 2,
    overflowPolicy: 'grow',
  });
  assert.equal(standalone.overflowCount, 0);
  assert.ok(standalone.poolF32.length >= 12 * (standalone.slotSpan / 4));

  session.disposeAll();
});

test('tex-b end-to-end via kernel SoA: packed GPU stride is 128B and simulateDrawArraysInstanced reads uv/clamp/tint/texLayer correctly (pool & scene-builder)', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'i0', x: 10, y: 20, w: 50, h: 30 },
    { nodeKey: 'i1', x: 100, y: 20, w: 60, h: 40 },
  ]);
  for (const mode of ['pool', 'scene-builder']) {
    const gl = createRecordingMockGL();
    const bridge = createKernelSoaRenderBridge({ gl, mode, programFamily: 'tex-b', capacitySlots: 8 });
    bridge.update(soa, {
      i0: { uvRect: [0, 0, 0.25, 0.25], texWidth: 256, texHeight: 256, texLayer: 1, filterParamRow: -1, colorRgba: [0.5, 1, 0.5, 1] },
      i1: { uvRect: [0.5, 0.5, 0.25, 0.25], clamp: [128.5, 128.5, 191.5, 191.5], texLayer: 2, opacity: 0.6, texMode: 1 },
    });
    const sync = bridge.syncGpu();
    assert.equal(sync.drawSubmissions[0].stride, TEX_STRIDE, `${mode}: tex-b draw stride 128B`);
    assert.equal(sync.drawSubmissions[0].blendMode, 'premult-over', `${mode}: tex-b default premult-over`);

    const sim = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
    assert.equal(sim.instances.length, 2);
    assert.deepEqual(sim.instances[0].screenRect, [10, 20, 50, 30]);
    assert.deepEqual(sim.instances[1].screenRect, [100, 20, 60, 40]);
    assert.equal(sim.instances[0].texLayer, 1);
    assert.equal(sim.instances[1].texLayer, 2);
    assert.deepEqual(sim.instances[1].clamp, [128.5, 128.5, 191.5, 191.5]);
    assert.ok(Math.abs(sim.instances[1].opacity - 0.6) < 1e-5);
    assert.equal(sim.instances[1].texMode, 1);
    assertColorApprox(sim.instances[0].color, [0.5, 1, 0.5, 1], `${mode} i0 tint`);
  }
});
